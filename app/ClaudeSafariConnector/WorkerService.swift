import Foundation
import ServiceManagement
import os.log

// MARK: - WorkerService — SMAppService registration helper (TCC re-attribution)
//
// Single source of truth for the SMAppService.agent that re-homes BOTH
// Apple-Events / Automation AND Post-Event / Accessibility TCC attribution to
// our bundle (com.rungie.claude-in-safari) when Claude controls Safari from a
// terminal-spawned shim (docs/TCC_RESPONSIBILITY.md §4, plan §3 + §10).
//
// The original attribution spike (a deleted throwaway branch once named
// `spike/tcc-attribution`, recoverable via `git reflog`) established that an
// SMAppService-registered launchd *agent* whose LaunchAgent plist sets
// AssociatedBundleIdentifiers=com.rungie.claude-in-safari, launched as a direct
// launchd child (ppid==1), causes tccd to attribute the protected actions to our
// bundle rather than the launching terminal/node host. That spike proved
// attribution under `RunAtLoad=true`; it did NOT cover demand-launch or the
// register-on-`.enabled` approval-persistence behaviour that the post-sleep
// self-heal (`healWedgedJob`, §3 below) depends on — those are now covered by the
// on-device probe described in `docs/TCC_RESPONSIBILITY.md` (the sleep-wedge
// section). This enum is the production analogue of the spike's
// `runSpikeRegistration()` switch.
//

// MARK: - SMAppService control seam (injectable for tests)

/// The slice of `SMAppService` that `WorkerService.healWedgedJob` mutates. A
/// protocol so unit tests can drive the heal sequence (unregister → register →
/// re-read status) without touching real launchd / `smd` — `SMAppService`'s
/// methods talk to the system Background-Task-Management daemon, which never
/// answers for the unregistered, ad-hoc-signed `${TMPDIR}` test bundle.
///
/// The production conformance is a thin wrapper over a live `SMAppService`
/// handle (`LiveSMAppServiceControl`); the heal logic itself is seam-agnostic.
protocol SMAppServiceControlling {
    /// The live BTM status (lies `.enabled` while the launchd job is unloaded —
    /// that lying status is precisely the post-sleep wedge this seam heals).
    var status: SMAppService.Status { get }

    /// Force `smd` to drop the registration. Approval-preserving on macOS 26:
    /// a subsequent `register()` returns straight to `.enabled` with no prompt.
    func unregister() throws

    /// Re-submit the (same on-disk) plist to `smd`. Idempotent on an already
    /// `.enabled` agent on macOS 26 (succeeds; does NOT throw
    /// `kSMErrorAlreadyRegistered`).
    func register() throws
}

/// Production `SMAppServiceControlling`: wraps a live `SMAppService` handle.
struct LiveSMAppServiceControl: SMAppServiceControlling {
    let service: SMAppService
    var status: SMAppService.Status { service.status }
    func unregister() throws { try service.unregister() }
    func register() throws { try service.register() }
}

/// Outcome of a `healWedgedJob` attempt, used by the shim to pick the
/// client-facing error text (§6) and decide whether to re-wake.
enum WorkerHealOutcome: Equatable {
    /// `unregister()`+`register()` ran and the post-heal status is `.enabled`:
    /// the launchd job was re-submitted. The shim should re-wake + retry.
    case resubmittedEnabled
    /// The job was re-submitted but the post-heal status is NOT `.enabled`
    /// (`.requiresApproval` / `.notFound` / `.notRegistered`): the user must
    /// approve in Login Items. The shim surfaces the actionable error text.
    case resubmittedNeedsApproval(SMAppService.Status)
    /// The heal could not run to completion (App-Group container unavailable,
    /// flock failure, or an `smd` call timed out). Transient — the shim
    /// surfaces the "re-submitting; retry" text.
    case failed
    /// No heal was attempted and none was needed to be recorded: the call-budget
    /// deadline expired while waiting for the cross-process heal lock, or too
    /// little budget remained to finish an `unregister()`+`register()` pair. The
    /// shim surfaces the same transient text but does NOT start its heal
    /// cooldown (nothing was healed, so the next request should try again).
    case notAttempted
}

// ## The three-place naming invariant
//
// `Label == plist filename == plistName`. All three are encoded below
// (`plistName` / `jobLabel`) and MUST match the on-disk plist
// `com.rungie.claude-in-safari.worker.plist` and its `<key>Label</key>`. A
// drift makes `SMAppService.agent(plistName:)` return `.notFound`.

enum WorkerService {

    /// os.log channel for registration diagnostics. Distinct category so the
    /// SMAppService lifecycle is trivially filterable
    /// (`log stream --predicate 'category == "WorkerService"'`).
    private static let log = Logger(subsystem: "com.rungie.claude-in-safari",
                                    category: "WorkerService")

    /// On-disk LaunchAgent plist filename. MUST equal the source file copied
    /// into `Contents/Library/LaunchAgents/` by the build copy phase
    /// (project.yml §5) AND the plist's `<key>Label</key>` value with `.plist`
    /// appended.
    static let plistName = "com.rungie.claude-in-safari.worker.plist"

    /// launchd job label (== plistName without `.plist`). Used by
    /// `launchctl bootout gui/<uid>/<jobLabel>` in build-and-install.sh.
    static let jobLabel = "com.rungie.claude-in-safari.worker"

    /// CLI flag that routes this same binary into worker mode when launchd
    /// spawns it via `ProgramArguments`. Mirrored in the plist and consumed by
    /// `App.main()`'s discriminator.
    static let workerArg = "--worker"

    /// Mach service name launchd registers for demand-launch (plan §0 + File 1).
    /// SINGLE SOURCE OF TRUTH for the name shared by three places that must agree:
    ///   1. the `MachServices` dict key in `com.rungie.claude-in-safari.worker.plist`
    ///      (static plist text — copied verbatim by project.yml; this literal IS
    ///      the documented match invariant, same class as `Label`),
    ///   2. the worker's `NSXPCListener(machServiceName:)` (App.runWorkerMode →
    ///      WorkerXPCListener), and
    ///   3. the shim's `NSXPCConnection(machServiceName:)` wakeup (MCPShim).
    /// It is a launchd Mach service NAME, not a filesystem path: no `sun_path`
    /// budget, no per-user path, no signed-bundle-rewrite problem — which is why
    /// MachServices is the viable demand-launch trigger where Unix `Sockets`
    /// (SockPathName) is not.
    ///
    /// IMPORTANT: the name MUST be prefixed by an app-group identifier this
    /// process belongs to (`group.com.rungie.claude-in-safari`). The macOS App
    /// Sandbox only permits a sandboxed process to `bootstrap_look_up` a custom
    /// GLOBAL Mach service when the service name lives inside the app-group
    /// namespace — WITHOUT any `temporary-exception.mach-lookup.global-name`
    /// entitlement. A non-group-prefixed name is silently lookup-denied, so the
    /// shim's `wake` never reaches launchd and the worker never demand-launches.
    /// Do NOT "simplify" this back to a bare `com.rungie.…` name. (The LaunchAgent
    /// `Label` stays `com.rungie.claude-in-safari.worker` — only the MachServices
    /// service name is group-prefixed.)
    static let machServiceName = "group.com.rungie.claude-in-safari.worker.xpc"

    /// The SMAppService handle for our agent. Constructed fresh each call; the
    /// handle is cheap and `.status` is read live from launchd.
    static func service() -> SMAppService {
        SMAppService.agent(plistName: plistName)
    }

    /// Idempotent registration. Reads `.status`; registers if not yet
    /// registered; opens System Settings → Login Items on `.requiresApproval`
    /// so the user can grant the one-time "Allow in Background" toggle (agents
    /// cannot self-enable). Returns the post-operation status. Both `runShim()`
    /// and the onboarding UI button converge here; the UI treats it as
    /// idempotent status display, never the sole registrant.
    ///
    /// Body mirrors the spike's `runSpikeRegistration()` switch.
    @discardableResult
    static func ensureRegistered() -> SMAppService.Status {
        let svc = service()
        let pre = svc.status
        log.info("ensureRegistered: pre-status=\(describe(pre), privacy: .public)")
        switch pre {
        case .enabled:
            // Already registered, approved ("Allow in Background" granted), and
            // armed for MachServices demand-launch. Nothing to do — return as-is.
            //
            // We intentionally do NOT speculatively re-register on every shim
            // startup. This is a single-installer, pre-App-Store tool (Craig is
            // the only person who has ever installed it), so there is no fleet of
            // old resident-KeepAlive registrations to upgrade, and an
            // unconditional `register()` on an already-`.enabled` job does NOT
            // re-submit the launchd job (it just succeeds / no-ops) — so it would
            // be pure churn on the happy path.
            //
            // NOTE (corrected — see `docs/TCC_RESPONSIBILITY.md` sleep-wedge
            // section): the earlier claim here that "re-registering a Login Item
            // DROPS its Allow-in-Background approval" is FALSE. Verified on-device
            // (macOS 26): `unregister()`+`register()` on an approved agent returns
            // straight to `.enabled` with NO new prompt — approval is PRESERVED.
            // That approval-preserving `unregister()`+`register()` is exactly the
            // self-heal `healWedgedJob` performs when the post-sleep
            // enabled-but-unloaded wedge is detected (the launchd job vanished
            // across standby while BTM still reports `.enabled`). The heal is NOT
            // run here — it is driven from the shim only when a wedge is actually
            // detected (accept-rendezvous miss + `.status == .enabled`), so the
            // steady-state `.enabled` path stays a pure no-op.
            log.info("ensureRegistered: already enabled; no action")
            return .enabled
        case .requiresApproval:
            // The user has registered but not yet toggled "Allow in Background".
            // Rate-limited so a cohort of concurrent shims (each running this at
            // startup, App.swift:runShim) opens at most ONE Login Items window
            // within a short window (§5).
            openLoginItemsRateLimited()
            return .requiresApproval
        case .notRegistered, .notFound:
            do {
                try svc.register()
                log.info("ensureRegistered: register() OK; post-status=\(describe(svc.status), privacy: .public)")
            } catch {
                log.error("ensureRegistered: register() failed: \(String(describing: error), privacy: .public)")
            }
            // After a successful register, status often transitions to
            // .requiresApproval (first-ever registration on this machine).
            // Surface the Login Items pane so the user can approve (rate-limited).
            if svc.status == .requiresApproval {
                openLoginItemsRateLimited()
            }
            return svc.status
        @unknown default:
            log.error("ensureRegistered: unknown SMAppService.Status raw=\(svc.status.rawValue, privacy: .public)")
            return svc.status
        }
    }

    // MARK: - Self-heal for the post-sleep "enabled-but-unloaded" wedge (§3)

    /// File name of the cross-process heal mutex inside the App-Group container.
    /// NOT a `*.sock`, so the startup socket reapers (App.reaperSweep) never
    /// touch it. Held `LOCK_EX` across the ENTIRE unregister→register→confirm
    /// sequence so concurrent shims that detect the same wedge serialize behind
    /// one re-submit.
    static let healLockFileName = "worker.heal.lock"

    /// Per-`smd`-call timeout: bound each `unregister()` / `register()` round
    /// trip so a wedged Background-Task-Management daemon cannot stall the heal
    /// past the shim's relay-connect budget (§2/§4). On overrun the heal returns
    /// `.failed` (transient) and the shim emits the within-budget "re-submitting;
    /// retry" error rather than running long and EPIPE-ing the client (§6).
    static let smdCallTimeout: TimeInterval = 6.0

    /// Heal the post-sleep wedge: the launchd job was unloaded across standby
    /// (its Mach port is gone) while BTM still reports `.status == .enabled`, so
    /// `ensureRegistered()`'s `.enabled` no-op never re-submits it and the wedge
    /// persists for hours until the user manually toggles Login Items. This is
    /// the programmatic equivalent of that manual toggle: `unregister()` then
    /// `register()` forces `smd` to re-submit the absent job, re-arming the Mach
    /// port so the shim's next XPC wake demand-launches the worker.
    ///
    /// Caller contract: invoke ONLY when the shim has CONFIRMED the wedge — the
    /// accept-rendezvous never bound AND `.status == .enabled` (MCPShim's wedge
    /// predicate, §1). One attempt per wedge detection per shim process.
    ///
    /// Concurrency: acquires a `LOCK_EX` flock at `worker.heal.lock` in the
    /// App-Group container and holds it across `probeWake()` → `unregister()` →
    /// `register()`. The wait for the lock is BOUNDED by `deadline` (a poll loop
    /// over `LOCK_EX|LOCK_NB`, never an unbounded blocking `flock`), so a cohort
    /// of shims queued behind slow heals, or a suspended lock holder, cannot push
    /// the shim past its call budget; on expiry the result is `.notAttempted`.
    ///
    /// A loser decides whether a concurrent winner already healed using REAL
    /// evidence, in this order:
    ///   1. HEAL RECORD. The winner stores a monotonic generation plus its
    ///      completion time in the lock file after each completed
    ///      `unregister()`+`register()` that was effective (register() returned
    ///      without error and the job is `.enabled`; an ineffective heal
    ///      publishes nothing, so it cannot defer other shims). The caller's
    ///      baseline generation is
    ///      snapshotted EARLY (before its first wake, so a winner that finished
    ///      before the caller even reached this function is still seen); once
    ///      the lock is held, a generation that differs from the baseline, or a
    ///      heal completed within `healRecentWindow` (its worker may still be
    ///      cold-launching, 7–15 s), → skip and return `.resubmittedEnabled`.
    ///      Malformed contents (one strict decoder for every read) and a
    ///      record stamped in the future are NO evidence for either test and
    ///      never cause a skip.
    ///   2. PORT PROBE (`probeWake()`), only when the generation did not move:
    ///      `.replied` / `.repliedUnbound` → the port is armed and a worker
    ///      answered (healed by someone else, or never wedged) → skip.
    ///      `.invalidated` or `.timedOut` → NO proof of a heal. A timeout is
    ///      INCONCLUSIVE (the lookup can hang rather than fail in the wedge), so
    ///      it must not be mistaken for "a winner healed": run our own
    ///      unregister()+register().
    ///
    /// Budget: after the lock is held, and again after the probe, at least
    /// `minRemainingToResubmit` must remain before `deadline` or the heal is
    /// skipped with `.notAttempted` (never unregister without time to register).
    ///
    /// IMPORTANT: `SMAppService.status == .enabled` is NEVER used as a proxy for
    /// "the launchd job is loaded / the Mach port is armed" inside this function.
    /// `.enabled` is the WEDGE STATE — it lies `.enabled` regardless of whether
    /// the job is actually loaded. The only authoritative "is the port now armed?"
    /// signal is a live Mach-port probe via `probeWake()`.
    ///
    /// Approval-preserving (verified on-device, macOS 26): `unregister()` then
    /// `register()` on an approved agent returns to `.enabled` with no new
    /// prompt. This path MUST NOT open System Settings — even on a post-heal
    /// `.requiresApproval`, the actionable text is surfaced by the shim's
    /// client-facing error (§6), never a spontaneous window during a tool call.
    ///
    /// - Parameters:
    ///   - control: injectable SMAppService seam (defaults to the live agent);
    ///     tests pass a fake to drive the sequence without touching launchd.
    ///   - probeWake: injectable Mach-port liveness probe — calls
    ///     `MCPShim.sendWorkerWakeup()` in production; tests inject a closure
    ///     that returns a scripted `WakeOutcome`. Used ONLY for the loser-skip
    ///     decision under the flock (NEVER to gate whether the wedge exists —
    ///     the caller already confirmed that before invoking this function).
    ///   - appGroupId: App-Group id whose container hosts the heal lock.
    ///   - resolveMailboxesDir: injectable container resolver (defaults to the
    ///     real `MailboxLocation.mailboxesDir`). Tests pass `{ _ in nil }` to
    ///     drive the hard-gate deterministically — on a unit-test host
    ///     `containerURL(forSecurityApplicationGroupIdentifier:)` constructs a
    ///     path even for unentitled group ids, so a fabricated id does NOT yield
    ///     nil; the seam lets the test exercise the refuse-path directly.
    ///   - runWithTimeout: injectable for deterministic tests.
    ///   - deadline: the caller's call-budget deadline. Bounds the heal-lock
    ///     wait and gates starting the `unregister()`+`register()` pair (see
    ///     "Budget" above). The default is a fresh `MCPShim.relayConnectBudget`
    ///     from now, so even a bare call can never wait unboundedly.
    ///   - generationBaseline: the heal generation the caller snapshotted
    ///     (`healGenerationBaseline`) BEFORE its first wake / wedge detection.
    ///     Under the lock, a different current generation proves a heal
    ///     completed since then. nil ⇒ snapshot on entry (a later, weaker
    ///     baseline; the recency check below is the backstop). A malformed
    ///     file, or one a writer currently holds exclusively, yields a nil
    ///     generation, i.e. no generation-based skip.
    ///   - now / sleep: injectable clock and sleeper (lock-poll wait, heal
    ///     recency, record timestamp and the post-register settle) so the
    ///     deadline plumbing is testable without real waiting.
    ///   - onWaitingForLock: test seam fired after the baseline is resolved
    ///     and before the first lock attempt.
    /// - Returns: the heal outcome the shim maps to its re-wake / error-text
    ///   decision.
    @discardableResult
    static func healWedgedJob(
        control: SMAppServiceControlling = LiveSMAppServiceControl(service: service()),
        probeWake: () -> MCPShim.WakeOutcome = { MCPShim.probeWakeForHeal() },
        appGroupId: String = AppConstants.appGroupId,
        resolveMailboxesDir: (String) -> URL? = MailboxLocation.mailboxesDir(appGroupId:),
        runWithTimeout: (TimeInterval, @escaping () -> Void) -> Bool = WorkerService.runBoundedOnUtilityQueue,
        deadline: Date = Date().addingTimeInterval(MCPShim.relayConnectBudget),
        generationBaseline: UInt64? = nil,
        now: () -> Date = Date.init,
        sleep: (useconds_t) -> Void = { usleep($0) },
        onWaitingForLock: () -> Void = {}
    ) -> WorkerHealOutcome {
        // HARD-GATE on the App-Group container (mirrors App.swift:441-447): the
        // heal lock MUST live beside the worker sockets in the shared container.
        // A socket/lock bridging the non-sandboxed shim to the sandboxed worker
        // is only sandbox-permitted there — NEVER a $TMPDIR fallback.
        guard let mailboxesDir = resolveMailboxesDir(appGroupId) else {
            log.error("heal: App Group container unavailable; refusing $TMPDIR fallback; cannot heal")
            return .failed
        }
        // The mailboxes dir may not exist yet on a cold shim (the worker creates
        // it). Create it so the lockfile open below succeeds; failure to create
        // is a hard container/identity fault → cannot heal.
        do {
            try FileManager.default.createDirectory(
                at: mailboxesDir, withIntermediateDirectories: true, attributes: nil
            )
        } catch {
            log.error("heal: cannot create mailboxes dir: \(String(describing: error), privacy: .public)")
            return .failed
        }
        let lockURL = mailboxesDir.appendingPathComponent(healLockFileName)

        // Baseline: the caller's EARLY snapshot when it supplied one (taken before
        // its first wake / wedge detection, so a heal published at any point
        // since is seen as an advance). Only a bare call falls back to
        // snapshotting here. nil ⇒ malformed/unknown ⇒ no generation-based skip.
        let generationBefore = generationBaseline ?? readHealRecord(atPath: lockURL.path).generation
        onWaitingForLock()

        // Acquire the heal flock (LOCK_EX|LOCK_NB polled until `deadline` —
        // losers wait for the winner to finish, but never past the call budget).
        let lockFd: Int32
        switch acquireFlock(at: lockURL.path, deadline: deadline, now: now, sleep: sleep) {
        case .acquired(let fd):
            lockFd = fd
        case .timedOut:
            log.error("heal: heal-lock wait hit the call-budget deadline; not healing (transient)")
            return .notAttempted
        case .failed:
            log.error("heal: could not acquire heal lock at \(lockURL.path, privacy: .public); treating as transient")
            return .failed
        }
        defer { releaseFlock(lockFd) }

        // Loser idempotency check #1 — prior-heal evidence from the lock file
        // (real evidence): the generation moved past the early baseline, or the
        // last completed heal is recent enough to still be cold-launching.
        // Malformed contents are NO evidence (see `priorHealEvidence`).
        let current = readHealRecord(fd: lockFd)
        switch priorHealEvidence(baseline: generationBefore, current: current, now: now()) {
        case .generationAdvanced(let from, let to):
            log.info("heal: lock acquired; heal generation advanced \(from, privacy: .public) → \(to, privacy: .public) since baseline; winner already healed; skipping re-submit")
            return .resubmittedEnabled
        case .recentHeal(let age):
            log.info("heal: lock acquired; last heal completed \(age, privacy: .public)s ago (< \(healRecentWindow, privacy: .public)s, worker may still be cold-launching); skipping re-submit")
            return .resubmittedEnabled
        case .none:
            break
        }
        if current == .malformed {
            log.error("heal: lock-file contents malformed; ignoring as heal evidence (will be rewritten after the heal)")
        }

        guard hasBudgetToResubmit(deadline: deadline, now: now) else {
            log.error("heal: lock acquired but < \(minRemainingToResubmit, privacy: .public)s of call budget left; not healing (transient)")
            return .notAttempted
        }

        // Loser idempotency check #2 — probe the ACTUAL Mach-port reachability.
        //
        // SMAppService.status CANNOT distinguish "winner already healed" from
        // "still wedged": both read .enabled (that is the entire bug premise).
        // Instead we probe the Mach port via probeWake():
        //   .replied / .repliedUnbound → a worker answered: the port is armed
        //     (healed by someone else, or never wedged) → skip our heal to
        //     avoid a bootout, return .resubmittedEnabled so the shim re-wakes.
        //   .invalidated → port still absent → proceed with our heal.
        //   .timedOut → INCONCLUSIVE. With no generation advance there is no
        //     evidence anyone healed; treating it as proof left a hung-lookup
        //     wedge permanently unhealed. Proceed with our heal.
        let portProbe = probeWake()
        switch portProbe {
        case .replied, .repliedUnbound:
            log.info("heal: lock acquired; port reachable (probe=\(String(describing: portProbe), privacy: .public)); skipping re-submit")
            return .resubmittedEnabled
        case .invalidated, .timedOut:
            log.info("heal: lock acquired; no heal evidence (probe=\(String(describing: portProbe), privacy: .public), generation unchanged); re-submitting job")
        }

        // The probe may have consumed budget; never start unregister() without
        // the time to finish register() as well.
        guard hasBudgetToResubmit(deadline: deadline, now: now) else {
            log.error("heal: < \(minRemainingToResubmit, privacy: .public)s of call budget left after probe; not healing (transient)")
            return .notAttempted
        }

        log.info("heal: re-submitting job (unregister → register)")

        // unregister() then register() — bound each smd round-trip.
        var unregisterErr: Error?
        let unregistered = runWithTimeout(smdCallTimeout) {
            do { try control.unregister() }
            catch { unregisterErr = error }
        }
        if !unregistered {
            log.error("heal: unregister() timed out after \(smdCallTimeout, privacy: .public)s; transient")
            return .failed
        }
        if let unregisterErr {
            // Benign: e.g. the job was already gone. Log and proceed to register.
            log.info("heal: unregister() returned \(String(describing: unregisterErr), privacy: .public) (benign; proceeding to register)")
        }

        var registerErr: Error?
        let registered = runWithTimeout(smdCallTimeout) {
            do { try control.register() }
            catch { registerErr = error }
        }
        if !registered {
            log.error("heal: register() timed out after \(smdCallTimeout, privacy: .public)s; transient")
            return .failed
        }
        if let registerErr {
            // kSMErrorAlreadyRegistered (and similar) are benign — the job is
            // re-submitted regardless. Swallow and fall through to the status read.
            log.info("heal: register() returned \(String(describing: registerErr), privacy: .public) (benign; confirming status)")
        }

        // S1: Short settle after register() so smd can arm the Mach port before
        // the shim sends the XPC re-wake. Without this, a very fast re-wake can
        // arrive before launchd has re-registered the MachServices entry and miss
        // the demand-launch. 750 ms is well within the generous accept window.
        sleep(healSettleMicros)  // 750 ms

        // Confirm via the live status (still under the flock so a loser can't
        // observe a torn-down mid-window). Success == .enabled.
        let post = control.status
        log.info("heal: re-submit complete; post-status=\(describe(post), privacy: .public)")

        // Publish the next generation + completion time (still under the flock)
        // ONLY for an effective heal: register() returned without error AND the
        // job is `.enabled`. A register() that threw (e.g. AlreadyRegistered ⇒
        // unregister() did not take effect) or a post-status that is not
        // `.enabled` re-armed nothing, and recording it would make every other
        // shim skip its own heal for `healRecentWindow`. A benign unregister()
        // error does not matter: register() succeeding means the job was absent
        // and has now been re-submitted.
        if registerErr == nil, post == .enabled {
            var nextGeneration: UInt64 = 1
            if case .record(let r) = current { nextGeneration = r.generation &+ 1 }
            writeHealRecord(fd: lockFd, HealRecord(generation: nextGeneration, completedAtMillis: epochMillis(now())))
        } else {
            log.error("heal: heal was not effective (register error=\(registerErr != nil, privacy: .public), status=\(describe(post), privacy: .public)); not publishing a heal record")
        }
        switch post {
        case .enabled:
            return .resubmittedEnabled
        case .requiresApproval, .notFound, .notRegistered:
            // Re-submitted but not enabled — the user must approve. The shim
            // surfaces the actionable text; the heal path NEVER opens Settings.
            return .resubmittedNeedsApproval(post)
        @unknown default:
            return .resubmittedNeedsApproval(post)
        }
    }

    // MARK: - Login Items popup rate-limit (§5)

    /// File name of the timestamp marker that rate-limits Login Items popups
    /// across concurrent shims. Lives in the App-Group container beside the
    /// heal lock; NOT a `*.sock` so the reapers ignore it.
    static let popupMarkerFileName = "worker.loginitems-popup.marker"

    /// Minimum interval between Login Items windows opened by ANY shim path. A
    /// cohort of shims started together (the field case: several MCP sessions
    /// spawning at once) thus opens at most one window per interval instead of
    /// N windows.
    static let popupRateLimitInterval: TimeInterval = 10.0

    /// Open System Settings → Login Items, but only if no other shim opened it
    /// within `popupRateLimitInterval`. Coordination is a flock-guarded
    /// timestamp marker in the App-Group container. Best-effort: if the marker
    /// can't be resolved/locked we fall back to opening (correctness over
    /// de-dup — the worst case is the pre-existing un-coordinated behaviour).
    static func openLoginItemsRateLimited(
        appGroupId: String = AppConstants.appGroupId,
        resolveMailboxesDir: (String) -> URL? = MailboxLocation.mailboxesDir(appGroupId:),
        now: () -> Date = Date.init
    ) {
        guard shouldOpenLoginItemsNow(appGroupId: appGroupId, resolveMailboxesDir: resolveMailboxesDir, now: now) else {
            log.info("loginitems-popup: suppressed (another shim opened it within the rate-limit window)")
            return
        }
        SMAppService.openSystemSettingsLoginItems()
    }

    /// The flock-guarded read-modify-write of the popup timestamp marker. Split
    /// out (returns the decision) so tests can exercise the rate-limit logic
    /// without actually opening System Settings. Returns true iff the caller
    /// should open the window now (and records the timestamp before returning).
    ///
    /// - Parameters:
    ///   - appGroupId: App-Group id to resolve the container. Forwarded to
    ///     `resolveMailboxesDir`.
    ///   - resolveMailboxesDir: injectable container resolver so tests can
    ///     drive the rate-limit logic against a per-test temp dir without
    ///     touching the real App-Group container.
    ///   - now: injectable clock for deterministic tests.
    @discardableResult
    static func shouldOpenLoginItemsNow(
        appGroupId: String = AppConstants.appGroupId,
        resolveMailboxesDir: (String) -> URL? = MailboxLocation.mailboxesDir(appGroupId:),
        now: () -> Date = Date.init
    ) -> Bool {
        guard let mailboxesDir = resolveMailboxesDir(appGroupId) else {
            // No container → cannot coordinate; default to opening.
            return true
        }
        try? FileManager.default.createDirectory(
            at: mailboxesDir, withIntermediateDirectories: true, attributes: nil
        )
        let markerURL = mailboxesDir.appendingPathComponent(popupMarkerFileName)
        // Serialize the read-modify-write with a short blocking flock on the
        // marker itself (the marker IS the lock file — it holds the timestamp).
        guard let fd = acquireBlockingFlock(at: markerURL.path) else {
            return true
        }
        defer { releaseFlock(fd) }

        let nowDate = now()
        // Read the last-open timestamp (epoch seconds as text).
        if let data = try? Data(contentsOf: markerURL),
           let text = String(data: data, encoding: .utf8),
           let last = TimeInterval(text.trimmingCharacters(in: .whitespacesAndNewlines)) {
            let elapsed = nowDate.timeIntervalSince1970 - last
            if elapsed >= 0, elapsed < popupRateLimitInterval {
                return false  // within the window — suppress.
            }
        }
        // Record this open and allow it.
        let stamp = String(nowDate.timeIntervalSince1970)
        try? Data(stamp.utf8).write(to: markerURL)
        return true
    }

    // MARK: - flock helpers (shared by heal lock + popup marker)

    /// `flock(2)` resolved via dlsym so its name can't collide with the
    /// `struct flock` C type (mirrors IPCMailbox.flockSyscall). Resolved once.
    private static let flockSyscall: @convention(c) (Int32, Int32) -> Int32 = {
        let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!
        return unsafeBitCast(sym, to: (@convention(c) (Int32, Int32) -> Int32).self)
    }()

    /// lstat type-guard + open of a lock file (O_CREAT|O_NOFOLLOW|O_CLOEXEC);
    /// nil (logged) on a symlink or open failure.
    private static func openLockFile(at path: String) -> Int32? {
        // lstat type-guard: a symlink at the lock path is an attack tell —
        // refuse rather than follow (mirrors IPCMailbox / App.reaperSweep).
        var st = stat()
        if lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFLNK {
            log.error("flock: symlink at lock path \(path, privacy: .public); refusing (attack tell)")
            return nil
        }
        let fd = Darwin.open(path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else {
            log.error("flock: open failed errno=\(errno, privacy: .public) at \(path, privacy: .public)")
            return nil
        }
        return fd
    }

    /// Open `path` (O_CREAT|O_NOFOLLOW|O_CLOEXEC, mirroring IPCMailbox lockfile
    /// hardening) and take a BLOCKING `LOCK_EX` flock. Returns the held fd (the
    /// caller MUST `releaseFlock` it) or nil on failure. Blocking is deliberate
    /// (§3): a loser waits for the winner rather than running its own heal.
    static func acquireBlockingFlock(at path: String) -> Int32? {
        guard let fd = openLockFile(at: path) else { return nil }
        if flockSyscall(fd, LOCK_EX) != 0 {
            let e = errno
            log.error("flock: LOCK_EX failed errno=\(e, privacy: .public) at \(path, privacy: .public)")
            Darwin.close(fd)
            return nil
        }
        return fd
    }

    /// Result of a deadline-bounded flock attempt.
    enum FlockAcquire: Equatable {
        case acquired(Int32)
        /// The deadline passed while another holder kept the lock.
        case timedOut
        /// Open/flock failed for a reason other than contention (symlink at
        /// the path, EACCES, ...).
        case failed
    }

    /// Poll interval while waiting for a contended heal lock.
    static let lockPollMicros: useconds_t = 50_000

    /// Like `acquireBlockingFlock`, but the wait is bounded by `deadline`: it
    /// polls `LOCK_EX|LOCK_NB`, sleeping `lockPollMicros` (capped to the time
    /// left) between attempts, and returns `.timedOut` once `deadline` passes.
    /// At least one attempt is always made. `now` / `sleep` are injectable so
    /// tests can drive the wait with a fake clock instead of real time.
    static func acquireFlock(
        at path: String,
        deadline: Date,
        now: () -> Date = Date.init,
        sleep: (useconds_t) -> Void = { usleep($0) }
    ) -> FlockAcquire {
        guard let fd = openLockFile(at: path) else { return .failed }
        while true {
            if flockSyscall(fd, LOCK_EX | LOCK_NB) == 0 { return .acquired(fd) }
            let e = errno
            if e == EINTR { continue }
            if e != EWOULDBLOCK {
                log.error("flock: LOCK_EX|LOCK_NB failed errno=\(e, privacy: .public) at \(path, privacy: .public)")
                Darwin.close(fd)
                return .failed
            }
            // A pause that rounds to 0 µs means the deadline is spent.
            let pause = MCPShim.cappedSleepMicros(lockPollMicros, remaining: deadline.timeIntervalSince(now()))
            if pause == 0 {
                Darwin.close(fd)
                return .timedOut
            }
            sleep(pause)
        }
    }

    // MARK: - Heal record (loser-skip evidence)
    //
    // The heal lock file doubles as a tiny record of the last EFFECTIVE heal:
    // exactly `healRecordLength` ASCII bytes, `GGGGGGGGGGGGGGGGGGGG TTTTTTTTTTTTTTTTTTTT`
    // (20-digit zero-padded generation, one space, 20-digit zero-padded epoch
    // milliseconds of completion). ONE bounded, strictly validated decoder
    // serves every read (pre-lock baseline under a non-blocking shared flock,
    // and the under-lock read), so the two can never disagree about what a
    // given file means. Anything that
    // is not exactly an empty file or a well-formed record is `.malformed`,
    // which callers treat as "NO evidence of another heal" — never as a skip.

    /// A completed heal: monotonic generation + wall-clock completion time.
    struct HealRecord: Equatable {
        var generation: UInt64
        var completedAtMillis: UInt64
    }

    /// Result of decoding the lock file's contents.
    enum HealRecordRead: Equatable {
        /// Absent or empty: no heal has ever completed (generation 0).
        case none
        case record(HealRecord)
        /// Wrong length (short / trailing junk / oversized), non-digit bytes,
        /// numeric overflow, or an unreadable / non-regular file.
        case malformed
        /// A writer holds the exclusive heal lock, so a lock-free reader cannot
        /// trust what it would see (only `readHealRecord(atPath:)` returns this).
        case unavailable

        /// The generation a baseline may be compared against; nil when the
        /// contents are not trustworthy (so no comparison can ever "advance").
        var generation: UInt64? {
            switch self {
            case .none: return 0
            case .record(let r): return r.generation
            case .malformed, .unavailable: return nil
            }
        }
    }

    private static let healFieldWidth = 20

    /// `<20-digit generation> <20-digit epoch ms>`.
    static let healRecordLength = healFieldWidth * 2 + 1

    /// Strict, bounded decode of lock-file bytes. Callers read at most
    /// `healRecordLength + 1` bytes, so an oversized file arrives here as
    /// `healRecordLength + 1` bytes and is rejected on length.
    static func decodeHealRecord(_ bytes: [UInt8]) -> HealRecordRead {
        if bytes.isEmpty { return .none }
        guard bytes.count == healRecordLength, bytes[healFieldWidth] == UInt8(ascii: " ") else {
            return .malformed
        }
        let genBytes = bytes[0..<healFieldWidth]
        let timeBytes = bytes[(healFieldWidth + 1)...]
        let isDigit: (UInt8) -> Bool = { $0 >= UInt8(ascii: "0") && $0 <= UInt8(ascii: "9") }
        guard genBytes.allSatisfy(isDigit), timeBytes.allSatisfy(isDigit),
              let generation = UInt64(String(decoding: genBytes, as: UTF8.self)),
              let millis = UInt64(String(decoding: timeBytes, as: UTF8.self))
        else { return .malformed }
        return .record(HealRecord(generation: generation, completedAtMillis: millis))
    }

    static func encodeHealRecord(_ record: HealRecord) -> [UInt8] {
        func padded(_ v: UInt64) -> String {
            let digits = String(v)
            return String(repeating: "0", count: max(0, healFieldWidth - digits.count)) + digits
        }
        return Array("\(padded(record.generation)) \(padded(record.completedAtMillis))".utf8)
    }

    /// Epoch milliseconds for `date`, clamped at 0.
    static func epochMillis(_ date: Date) -> UInt64 {
        let ms = (date.timeIntervalSince1970 * 1000).rounded()
        guard ms.isFinite, ms > 0 else { return 0 }
        return ms >= Double(UInt64.max) ? UInt64.max : UInt64(ms)
    }

    /// Read the record through an open fd (bounded to `healRecordLength + 1`).
    static func readHealRecord(fd: Int32) -> HealRecordRead {
        var buf = [UInt8](repeating: 0, count: healRecordLength + 1)
        let n = pread(fd, &buf, buf.count, 0)
        guard n >= 0 else { return .malformed }
        return decodeHealRecord(Array(buf.prefix(n)))
    }

    /// Non-blocking read by path (the pre-lock baseline), taken under a SHARED
    /// flock (`LOCK_SH|LOCK_NB`) so it can never observe a writer's
    /// intermediate image (the `ftruncate` → `pwrite` gap can expose a valid
    /// prefix of the OLD record, e.g. generation 19 after truncating
    /// `19 + junk` to 41 bytes, just before the new generation lands). If a
    /// writer holds `LOCK_EX` the result is `.unavailable` (no generation, so
    /// the caller falls back to its entry snapshot plus the recency check).
    ///
    /// Opened read-only WITHOUT `O_CREAT` (a missing file is `.none` and this
    /// read never creates a file with the wrong mode/owner), `O_NOFOLLOW` (a
    /// symlink is `.malformed`), `O_NONBLOCK` (a planted FIFO cannot hang the
    /// reader) and must `fstat` as a regular file. The fd is always closed,
    /// which also drops the shared lock.
    static func readHealRecord(atPath path: String) -> HealRecordRead {
        let fd = Darwin.open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        if fd < 0 { return errno == ENOENT ? .none : .malformed }
        defer { Darwin.close(fd) }
        var st = stat()
        guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return .malformed }
        while flockSyscall(fd, LOCK_SH | LOCK_NB) != 0 {
            let e = errno
            if e == EINTR { continue }
            return e == EWOULDBLOCK ? .unavailable : .malformed
        }
        return readHealRecord(fd: fd)
    }

    /// The generation to use as the loser baseline: `nil` when the lock file is
    /// malformed or its container cannot be resolved (⇒ no generation-based
    /// skip is possible). Callers snapshot this BEFORE their first wake /
    /// wedge detection so a heal published while they were still detecting is
    /// seen as an advance once they hold the lock.
    static func healGenerationBaseline(
        appGroupId: String = AppConstants.appGroupId,
        resolveMailboxesDir: (String) -> URL? = MailboxLocation.mailboxesDir(appGroupId:)
    ) -> UInt64? {
        guard let dir = resolveMailboxesDir(appGroupId) else { return nil }
        return readHealRecord(atPath: dir.appendingPathComponent(healLockFileName).path).generation
    }

    /// Persist `record` through the held lock fd: `ftruncate` to exactly the
    /// record length (drops any trailing junk), then one fixed-width `pwrite`.
    /// The caller holds `LOCK_EX`; the intermediate images (a truncated VALID
    /// prefix of the old record, then a zero-extended one) are never visible to
    /// `readHealRecord(atPath:)`, which takes `LOCK_SH|LOCK_NB` and reports
    /// `.unavailable` while the writer is in progress.
    @discardableResult
    static func writeHealRecord(fd: Int32, _ record: HealRecord) -> Bool {
        let bytes = encodeHealRecord(record)
        guard ftruncate(fd, off_t(bytes.count)) == 0,
              pwrite(fd, bytes, bytes.count, 0) == bytes.count
        else {
            log.error("heal: could not persist heal record errno=\(errno, privacy: .public)")
            return false
        }
        return true
    }

    /// A heal completed this recently may still be cold-launching its worker:
    /// the documented cold launch is 7–15 s (`MCPShim.acceptGenerousAttempts`
    /// ≈ 15 s ceiling) plus up to one 5 s XPC-wake slack
    /// (`MCPShim.workerWakeupTimeout`). Re-healing inside that window would
    /// unregister the job the winner just re-armed.
    static let healRecentWindow: TimeInterval = 20.0

    /// Why a caller holding the lock should skip its own re-submit.
    enum PriorHealEvidence: Equatable {
        /// The generation differs from the caller's early baseline.
        case generationAdvanced(from: UInt64, to: UInt64)
        /// The last completed heal is younger than `healRecentWindow`.
        case recentHeal(ageSeconds: TimeInterval)
        case none
    }

    /// Pure decision from the under-lock record. The record is validated
    /// (well-formed AND not stamped in the future) before EITHER evidence
    /// branch: malformed / absent contents and a future-dated record (wall
    /// clock moved back) yield `.none` whatever the generation, because
    /// unreadable or untrustworthy state must never suppress a heal. An unknown
    /// baseline only disables the generation comparison.
    static func priorHealEvidence(baseline: UInt64?, current: HealRecordRead, now: Date) -> PriorHealEvidence {
        let nowMs = epochMillis(now)
        guard case .record(let r) = current, nowMs >= r.completedAtMillis else { return .none }
        if let baseline, baseline != r.generation {
            return .generationAdvanced(from: baseline, to: r.generation)
        }
        let age = Double(nowMs - r.completedAtMillis) / 1000
        if r.generation > 0, age < healRecentWindow { return .recentHeal(ageSeconds: age) }
        return .none
    }

    /// Settle sleep after `register()` (S1) in microseconds.
    static let healSettleMicros: useconds_t = 750_000

    /// Minimum call budget needed to START a re-submit: both `smd` round trips
    /// at their timeout plus the settle sleep. Never `unregister()` without the
    /// time to `register()` again.
    static let minRemainingToResubmit: TimeInterval = 2 * smdCallTimeout + Double(healSettleMicros) / 1_000_000

    static func hasBudgetToResubmit(deadline: Date, now: () -> Date) -> Bool {
        deadline.timeIntervalSince(now()) >= minRemainingToResubmit
    }

    /// Release a flock acquired by `acquireBlockingFlock` and close the fd.
    static func releaseFlock(_ fd: Int32) {
        _ = flockSyscall(fd, LOCK_UN)
        Darwin.close(fd)
    }

    /// Run `body` on a utility queue and wait up to `timeout` for it to finish.
    /// Returns true if it completed within the bound, false on overrun. Used to
    /// bound each `smd` round-trip in `healWedgedJob`. The runaway closure is
    /// abandoned (not cancelled — `smd` calls aren't cancellable) on overrun;
    /// the heal returns `.failed` and the shim retries on the next request.
    static func runBoundedOnUtilityQueue(_ timeout: TimeInterval, _ body: @escaping () -> Void) -> Bool {
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .utility).async {
            body()
            done.signal()
        }
        return done.wait(timeout: .now() + timeout) == .success
    }

    /// Human-readable name for an `SMAppService.Status`, used in logs and the
    /// onboarding UI.
    static func describe(_ status: SMAppService.Status) -> String {
        switch status {
        case .notRegistered:   return "notRegistered"
        case .enabled:         return "enabled"
        case .requiresApproval: return "requiresApproval"
        case .notFound:        return "notFound"
        @unknown default:      return "unknown(\(status.rawValue))"
        }
    }
}
