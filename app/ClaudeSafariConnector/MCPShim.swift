import Foundation
import Darwin
import os.log

// MARK: - MCPShim — terminal-child stdio relay to the demand-launched worker
//
// The shim (docs/TCC_RESPONSIBILITY.md §4, plan §2 + §8) is the process Claude
// Code actually spawns. It owns real stdin/stdout and relays MCP JSON-RPC to
// the SMAppService worker over the App-Group socket family. It does NOT embed
// an `MCPServer` and does NO TCC-protected work — the worker (a launchd agent,
// ppid==1, AssociatedBundleIdentifiers=our bundle) is the responsible process
// for every protected action, which is the whole point of the re-attribution
// refactor.
//
// ## Demand-launch (MachServices) vs. the old resident model
//
// The worker is no longer resident (plist RunAtLoad=false / KeepAlive=false).
// launchd arms the `WorkerService.machServiceName` Mach port at load and
// demand-launches the worker on the FIRST XPC message to it. So before the shim
// can connect the Unix rendezvous, it sends a one-shot XPC `wake` to that Mach
// service (`sendWorkerWakeup`) — that is what causes launchd to spawn the
// worker. XPC carries ONLY the wakeup signal; NO JSON-RPC rides it. After the
// wakeup, the shim's Unix-socket flow is byte-for-byte unchanged.
//
// Because the worker idle-exits ~5 s after its last session drops, it can also
// vanish BETWEEN sessions (or, narrowly, mid-handshake). The Step-1 handshake
// is therefore wrapped in a bounded retry that re-sends the XPC wakeup and
// re-launches the worker on a clean-connect-then-EOF — making "shim reconnects
// → launchd re-launches" actually true (plan §4c / critique H2).
//
// ## Wire protocol (the worker side is WorkerSessionManager)
//
//   1. The shim answers MCP `initialize` LOCALLY (static serverInfo /
//      protocolVersion) so cold-start never races the initialize timeout
//      (plan §2 / G2). It tracks whether it has connected to the worker yet.
//   2. On the FIRST non-initialize request line, the shim sends an XPC wakeup
//      to the worker's Mach service (demand-launch), then connects an
//      `MCPSocketClient` to `worker.accept.sock` (bounded backoff to absorb
//      worker cold launch), sends one message `{"mcpUuid":"<crockford>"}`,
//      awaits one message `{"ready":true}`, closes the accept connection, then
//      connects a second `MCPSocketClient` to `<mcpUuid>.mcp.sock` for the
//      JSON-RPC relay. The wakeup→handshake unit is retried on a mid-handshake
//      EOF. (Every message on these sockets travels as fragments inside
//      `MCPSocketClient`; the shim only ever sees whole messages.)
//   3. Thereafter it pumps bidirectionally:
//        - stdin reader thread: each newline-delimited line → one relay message.
//        - relay reader thread: each worker message → fd 1 (serialized).
//   4. On stdin EOF: close the relay write half → worker sees socket EOF and
//      drops this mcpUuid session → exit 0. On relay EOF/fault: exit (0 on
//      clean EOF, 1 on fault), preserving the host honest-EOF(0)-vs-fault(1)
//      contract evaluated against the SHIM as the host-facing process.

final class MCPShim: @unchecked Sendable {

    private let mcpUuid: String
    private let logger: Logger

    /// fd 1 writer is serialized so multi-MiB worker messages (screenshots) and
    /// the locally-answered `initialize` reply never interleave.
    private let stdoutQueue = DispatchQueue(label: "com.rungie.claude-in-safari.shim.stdout")

    /// The JSON-RPC relay to `<mcpUuid>.mcp.sock`. Lazily connected on the
    /// first non-initialize frame; nil until then. Guarded by `relayLock`.
    private var relay: MCPSocketClient?
    private let relayLock = NSLock()

    /// Set once we have a live relay so subsequent lines skip the lazy-connect
    /// handshake. Guarded by `relayLock`.
    private var relayReady = false

    /// Guards per-wakeup flags (`replied` / `spontaneousInvalidation` /
    /// `deliberateInvalidate`) written from the XPC reply queue and read by
    /// the calling thread in `sendWorkerWakeup`, plus `lastHealAt` and
    /// `lastHealOutcome` written from `recoverFromWedgeAndRetryAccept`
    /// (plan §1/§4 — mirrors the `relayLock` NSLock discipline).
    private let wakeupLock = NSLock()

    /// When `WorkerService.healWedgedJob` last ran in this shim process; a new
    /// heal is allowed once `healCooldown` has elapsed (plan §3). Guarded by
    /// `wakeupLock`.
    private var lastHealAt: Date?

    /// Stdin framing buffer (newline-delimited, mirroring MCPServer.run()).
    private var inBuffer = Data()

    /// Spin guard on the Step-1 XPC-wakeup + accept handshake loop. The loop is
    /// bounded by the shared `relayConnectBudget` deadline (not by this count);
    /// this only keeps a pathological clock or a zero-length backoff from
    /// spinning. At the 1 s backoff cap the 50 s budget needs ~50 iterations, so
    /// 64 never bites in practice. Each iteration re-sends the XPC wakeup, so a
    /// worker that idle-exited mid-handshake is re-launched (plan §4c / H2).
    static let handshakeMaxIterations = 64

    /// First pause after a transient pre-ready refusal (EOF before `{ready}`, a
    /// non-ready reply, a reset): 100 ms, doubling per consecutive refusal up to
    /// `transientRetryCapMicros`. Without it the refusals of a worker that is
    /// shutting down (or whose sweep briefly holds a reused uuid's sidecar flock)
    /// return in milliseconds and would burn every retry long before the worker
    /// has exited and been relaunched.
    static let transientRetryInitialMicros: useconds_t = 100_000

    /// Cap on the transient-refusal backoff (1 s).
    static let transientRetryCapMicros: useconds_t = 1_000_000

    /// Per-wakeup XPC reply timeout. The wakeup is best-effort (it only triggers
    /// the demand-launch; the real readiness signal is the Unix handshake), so a
    /// short bound keeps a wedged Mach service from stalling the relay bring-up.
    static let workerWakeupTimeout: TimeInterval = 5.0

    /// Max attempts (× `acceptBackoffTickMicros`, ~3 s) for the relay connect to
    /// `<mcpUuid>.mcp.sock` after a successful handshake; also capped to the
    /// call deadline.
    static let relayConnectMaxAttempts = 30

    // MARK: - WakeOutcome — XPC wakeup result (M3)

    /// Outcome of `sendWorkerWakeup`. Distinguishes the fast wedge signal
    /// (`.invalidated`) from a live worker (`.replied` / `.repliedUnbound`) and
    /// the inconclusive `.timedOut`, so the caller can apply the right accept
    /// window and heal ONLY a genuinely missing launchd job — never a worker that
    /// is alive but whose accept loop is down.
    enum WakeOutcome {
        /// The worker's `wake` reply block ran with `ready == true`: launchd
        /// demand-launched the worker and it reports the rendezvous bound.
        case replied
        /// The worker replied but with `ready == false`: it is ALIVE (so the
        /// launchd job is loaded and the Mach port armed) but its rendezvous
        /// accept loop is not running. Healing the SMAppService agent cannot
        /// help; the worker exits and launchd relaunches it, so re-wake after a
        /// short back-off.
        case repliedUnbound
        /// An UNSOLICITED NSXPCConnection invalidation fired before any reply.
        /// Means `bootstrap_look_up` denied the Mach port: the service is absent
        /// (the post-sleep enabled-but-unloaded wedge). Fast wedge signal —
        /// no need for a lengthy accept probe before healing.
        case invalidated
        /// `done.wait` timed out; no reply and no spontaneous invalidation.
        /// Inconclusive: the worker may still be launching. Treat conservatively
        /// (use the generous accept window) rather than triggering a heal.
        case timedOut
    }

    // MARK: - Wake classification → accept window → recovery (plan §2/§4)
    //
    // `ensureRelayConnected` classifies each XPC wake and picks the accept
    // window + recovery accordingly. Only a missing launchd job is healed:
    //
    //   `.invalidated` AND `.status == .enabled` (Mach port gone — the post-sleep
    //     enabled-but-unloaded wedge): HEAL IMMEDIATELY (unregister+register),
    //     then re-wake + post-heal recover window (~12 s, budget-capped).
    //
    //   `.timedOut` (inconclusive, no reply in 5 s): GENEROUS accept window
    //     (~15 s, must exceed the documented 7–15 s cold launch). A miss with
    //     `.status == .enabled` is treated as the wedge → heal (budget-gated).
    //
    //   `.replied` (worker says rendezvous bound): SHORT accept window (~5 s).
    //     The worker already finished its cold launch before replying. A miss
    //     means the worker is alive but not accepting (or died right after the
    //     ack): NEVER heal launchd — the job is loaded. Re-wake (bounded), then
    //     report `.workerNotAccepting`.
    //
    //   `.repliedUnbound` (worker alive, rendezvous down): short window (~3 s),
    //     back off ~1 s so the worker can exit and launchd relaunch it, re-wake
    //     (bounded), then `.workerNotAccepting`. NEVER heal launchd.
    //
    // Every accept miss logs the last connect() errno (ENOENT = no socket file,
    // ECONNREFUSED = file exists but nobody accepting / backlog full).
    //
    // Transient pre-ready refusals (EOF before {ready}, a non-ready reply, a
    // reset: the worker is shutting down, or its sweep briefly holds a reused
    // uuid's sidecar flock) are retried by `driveHandshake` with an exponential
    // back-off (100 ms doubling to a 1 s cap, `transientBackoffMicros`) until
    // the shared call deadline, never by a bare attempt count: the worker's wake
    // reply and a refused connect both return in milliseconds, so a count alone
    // is spent long before the old worker has exited and launchd relaunched it.
    // The worker also stops advertising readiness (wake bound=false, accept
    // listener closed) the moment it commits to idle-exit, so a shim that races
    // the shutdown sees `.repliedUnbound` and a refused connect (a live-worker
    // miss, below), not a handshake that parks in EOF.
    //
    // Hard budget: `relayConnectBudget` (50 s) is ONE deadline threaded through
    // EVERY stage of an `ensureRelayConnected` call: the XPC wake reply wait
    // (`wakeTimeout`), each accept window and the relay connect
    // (`connectWithRetry` stops retrying and caps its pause at the deadline),
    // the {ready} receive (`handshakeReceiveTimeout`), the transient-refusal and
    // not-accepting back-offs (`cappedSleepMicros`), and the heal (`WorkerService.healWedgedJob`
    // bounds its heal-lock wait by the deadline and refuses to START an
    // unregister()+register() pair with < `minRemainingToResubmit` left; the shim
    // itself only enters the heal with `minRemainingForHeal` left). The only
    // overshoot is bounded floors on the final step (a 0.5 s wake/receive floor
    // and one non-blocking connect() per window), so the whole call stays well
    // inside the 60 s MCP tool-call timeout. Worst cases:
    //   • invalidated fast wedge: wake 5 + heal (probe 5 + 2×smd 12 + settle 0.75)
    //     + re-wake 5 + recover 12 ≈ 40 s.
    //   • timedOut fallback wedge: wake 5 + generous 15 + heal 17.75 + re-wake 5
    //     = 42.75 s elapsed; recover window capped to the remaining ≈ 7 s → ≈ 50 s.
    //   • not-accepting: ≤ `notAcceptingMaxMisses` (3) × (≤5 s window + 1 s
    //     back-off + wake RTT) ≈ 18 s.
    //   • transient pre-ready refusals (worker shutting down / sweep holding a
    //     sidecar flock): each iteration is wake RTT + the back-off above, the
    //     last pause is capped to the time left, and the loop gives up once < 1 s
    //     remains (or after `handshakeMaxIterations`) with `.transientRecovering`,
    //     so it ends inside the budget like every other stage.
    //   • connected-but-silent listener (connect() lands in a backlog nobody
    //     accepts): the {ready} receive is bounded by `handshakeReceiveTimeout`
    //     (min(5 s, remaining budget), floor 0.5 s). Each such timeout counts as
    //     a live-worker miss (no launchd heal): ≤ 3 × (5 s receive + 1 s
    //     back-off + wake RTT ≤ 5 s) ≤ 33 s. The 0.5 s floor can overshoot the
    //     deadline by at most 0.5 s on the final attempt (attempts > 0 also
    //     require ≥ 1 s left).
    //   • an older (pre-fragment) worker: a raw reply ends the call at once
    //     with `.workerOutdated`. Silent closes are transient refusals until
    //     `silentCloseOutdatedAfter` (8 s) has passed since the first one of
    //     the run (any other outcome ends the run), so an older worker that
    //     idle-exits within its 5 s grace is replaced by this build's worker
    //     and the call succeeds; one that stays gets `.workerOutdated` at the
    //     first silent close at or after 8 s (≈ 8.5 s on the back-off above).
    //   • heal-lock contention (a cohort of shims behind slow heals, or a
    //     suspended lock holder): the wait is capped at the deadline and yields
    //     `.notAttempted` (no cooldown started), so the client gets the transient
    //     "re-submitting; retry" error in budget instead of a hang.
    //   Only the accept handshake is bounded; the long-lived relay reader keeps
    //   the blocking `receive()`. The ~40-byte {mcpUuid} `send` fits in the
    //   socket buffer and cannot block.

    /// PRIMARY generous accept window: ~15 s (150 × 100 ms). Must exceed the
    /// documented 7–15 s worker cold-launch time so a healthy slow launch is
    /// never false-positively healed. Used for the `.timedOut` path.
    static let acceptGenerousAttempts = 150

    /// GENEROUS post-heal accept window: ~12 s (120 × 100 ms). Absorbs the
    /// `smd` re-submit → launchd re-arm → demand-launch latency after a heal.
    static let acceptRecoverAttempts = 120

    /// Accept window after the worker replied bound=true: ~5 s (50 × 100 ms).
    static let acceptRepliedAttempts = 50

    /// Accept window after the worker replied bound=false: ~3 s (30 × 100 ms).
    static let acceptUnboundAttempts = 30

    /// Per-attempt accept backoff tick (100 ms), shared by all windows.
    static let acceptBackoffTickMicros: useconds_t = 100_000

    /// Pause before re-waking a worker that reported bound=false, giving it time
    /// to exit and launchd to relaunch it.
    static let unboundRewakeBackoffMicros: useconds_t = 1_000_000

    /// Max accept misses against a LIVE worker (replied / repliedUnbound) before
    /// giving up with `.workerNotAccepting`.
    static let notAcceptingMaxMisses = 3

    /// Upper bound on the accept-handshake {ready} receive. connect() already
    /// succeeded, so a healthy worker answers in milliseconds; 5 s is generous.
    static let handshakeReceiveMaxSeconds: TimeInterval = 5.0

    /// Floor on the {ready} receive when the budget is nearly spent.
    static let handshakeReceiveMinSeconds: TimeInterval = 0.5

    /// Deadline for one `ensureRelayConnected` call (see budget comment above).
    static let relayConnectBudget: TimeInterval = 50.0

    /// Minimum time that must remain before a launchd heal may start: heal probe
    /// (5) + 2×smd (12) + settle (0.75) + re-wake (5) ≈ 23 s, rounded up.
    static let minRemainingForHeal: TimeInterval = 24.0

    /// Minimum spacing between launchd heals in one shim process. A long-lived
    /// MCP client keeps a single shim, so a permanent one-shot latch would make
    /// one failed recovery fatal forever; after the cooldown another attempt is
    /// allowed. The cross-process flock in `WorkerService.healWedgedJob` still
    /// serializes concurrent shims.
    static let healCooldown: TimeInterval = 60.0

    // MARK: - Pure policy helpers (unit-testable)

    /// Fold the XPC wake observations into a `WakeOutcome`.
    static func classifyWake(replied: Bool, bound: Bool, spontaneousInvalidation: Bool) -> WakeOutcome {
        if replied { return bound ? .replied : .repliedUnbound }
        if spontaneousInvalidation { return .invalidated }
        return .timedOut
    }

    /// What to do when the accept rendezvous could not be connected.
    enum AcceptMissAction: Equatable {
        /// The launchd job may be missing: heal it (subject to `.enabled`,
        /// cooldown and remaining budget).
        case healLaunchdJob
        /// The worker is alive; do NOT heal. Re-wake after a back-off.
        case rewakeLiveWorker
    }

    /// Classify an accept miss from the wake that preceded it. Only outcomes that
    /// leave the job's existence in doubt (`.invalidated`, `.timedOut`) heal.
    static func classifyAcceptMiss(wake: WakeOutcome) -> AcceptMissAction {
        switch wake {
        case .invalidated, .timedOut: return .healLaunchdJob
        case .replied, .repliedUnbound: return .rewakeLiveWorker
        }
    }

    /// Accept window (attempts) for a wake outcome, capped to the time left in
    /// the call budget (always ≥ 1 attempt).
    static func acceptWindowAttempts(for wake: WakeOutcome, remaining: TimeInterval) -> Int {
        let requested: Int
        switch wake {
        case .replied: requested = acceptRepliedAttempts
        case .repliedUnbound: requested = acceptUnboundAttempts
        case .invalidated, .timedOut: requested = acceptGenerousAttempts
        }
        return attemptsFitting(requested: requested, remaining: remaining)
    }

    /// Bound for the accept-handshake {ready} receive: `handshakeReceiveMaxSeconds`
    /// capped to the time left in the call budget, but never below
    /// `handshakeReceiveMinSeconds` (so an almost-spent budget still gives a
    /// healthy worker a fair chance to answer instead of a 0 s poll).
    static func handshakeReceiveTimeout(remaining: TimeInterval) -> TimeInterval {
        min(handshakeReceiveMaxSeconds, max(remaining, handshakeReceiveMinSeconds))
    }

    /// Cap `requested` 100 ms ticks to the `remaining` seconds (min 1 attempt).
    static func attemptsFitting(requested: Int, remaining: TimeInterval) -> Int {
        let tickSecs = Double(acceptBackoffTickMicros) / 1_000_000
        let fit = Int((max(remaining, 0) / tickSecs).rounded(.down))
        return max(1, min(requested, fit))
    }

    /// Verdict of ONE wake→connect→{mcpUuid}→{ready} attempt, as seen by
    /// `driveHandshake`.
    enum HandshakeStep: Equatable {
        /// `{ready:true}` received: the session is up.
        case established
        /// Refused before `{ready}` (EOF, a non-ready reply, a reset): the worker
        /// is shutting down or briefly cannot admit this uuid. Retry after the
        /// exponential `transientBackoffMicros`.
        case transientRefusal
        /// A worker that answered the wake is not accepting (connect miss, or
        /// connected but silent). Counts toward `notAcceptingMaxMisses`; retried
        /// after `unboundRewakeBackoffMicros`. Never heals launchd.
        case liveWorkerMiss
        /// Stop now with this result (wedge heal ran, or a hard I/O failure).
        case finished(RelayConnectResult)
    }

    /// How `driveHandshake` ended.
    enum HandshakeLoopOutcome: Equatable {
        case established
        case finished(RelayConnectResult)
        /// Budget or iterations ran out, or `notAcceptingMaxMisses` was reached.
        case gaveUp(liveWorkerMisses: Int)
    }

    /// What one wake→connect→{mcpUuid}→reply attempt observed, before the
    /// retry policy (`SilentCloseRun`) turns it into a `HandshakeStep`.
    enum HandshakeAttempt: Equatable {
        /// The `{mcpUuid}` exchange ran and produced this reply.
        case replied(HandshakeReply)
        /// A worker that answered the wake was not connectable.
        case acceptMiss
        /// Stop now with this result (a wedge heal ran, or failed).
        case finished(RelayConnectResult)
    }

    /// How long after the FIRST silent close of a run of consecutive silent
    /// closes (`.closedWithoutReply`) a further silent close means an older
    /// worker: the worker's idle grace (`WorkerSessionManager.defaultIdleGracePeriod`,
    /// 5 s) plus 3 s for its exit and launchd's relaunch, so 8 s. A
    /// pre-fragment worker refuses this build's fragment-framed request by
    /// closing silently, and that refusal does not touch its idle timer, so
    /// an older worker whose last session just dropped (the user updated the
    /// app and restarted the MCP client) exits by itself within the grace and
    /// launchd starts this build's worker, which answers. Only a silent close
    /// past this floor is an older worker that is not going away.
    static let silentCloseOutdatedAfter: TimeInterval = WorkerSessionManager.defaultIdleGracePeriod + 3

    /// The retry policy's memory of the current run of consecutive silent
    /// closes. Any other attempt outcome ends the run.
    struct SilentCloseRun: Equatable {
        /// When the first silent close of the current run was observed.
        private(set) var startedAt: Date?

        /// Map one attempt to the retry loop's next step:
        ///   - `.replied(.ready)` → established.
        ///   - `.replied(.olderWorker)` (a raw unfragmented reply) → stop now
        ///     with `.workerOutdated`; retrying cannot help.
        ///   - `.replied(.closedWithoutReply)` → a transient refusal (a worker
        ///     that exited mid-handshake is relaunched by the next wake, and
        ///     an older worker may be about to idle-exit), unless at least
        ///     `silentCloseOutdatedAfter` has passed since the first silent
        ///     close of this run: then `.workerOutdated`.
        ///   - `.replied(.refused / .ioFailure)` (shutting down, duplicate, a
        ///     reset) → transient refusal (exponential back-off, re-wake).
        ///   - `.replied(.timedOut)` (connected but not serviced) and
        ///     `.acceptMiss` → a live-worker miss: never heal launchd.
        ///   - `.finished(result)` → stop with `result`.
        mutating func step(for attempt: HandshakeAttempt, at now: Date) -> HandshakeStep {
            guard attempt == .replied(.closedWithoutReply) else {
                startedAt = nil
                return Self.step(for: attempt)
            }
            guard let startedAt else {
                startedAt = now
                return .transientRefusal
            }
            return now.timeIntervalSince(startedAt) >= MCPShim.silentCloseOutdatedAfter
                ? .finished(.workerOutdated) : .transientRefusal
        }

        private static func step(for attempt: HandshakeAttempt) -> HandshakeStep {
            switch attempt {
            case .replied(.ready):
                return .established
            case .replied(.olderWorker):
                return .finished(.workerOutdated)
            case .replied(.closedWithoutReply), .replied(.refused), .replied(.ioFailure):
                return .transientRefusal
            case .replied(.timedOut), .acceptMiss:
                return .liveWorkerMiss
            case .finished(let result):
                return .finished(result)
            }
        }
    }

    /// Pause before retrying after the `refusal`-th consecutive transient
    /// pre-ready refusal (1-based): 100 ms, doubling, capped at 1 s.
    static func transientBackoffMicros(refusal: Int) -> useconds_t {
        let doublings = min(max(refusal - 1, 0), 20)
        let micros = Int(transientRetryInitialMicros) << doublings
        return useconds_t(min(micros, Int(transientRetryCapMicros)))
    }

    /// The Step-1 retry loop, with the clock and the sleeper injected. Runs
    /// `attempt` (index 0, 1, …) and maps each result through a
    /// `SilentCloseRun` (stamped with `now()`) until it establishes the
    /// session or finishes, pausing between attempts with a deadline-capped
    /// back-off (`transientBackoffMicros` after a transient refusal,
    /// `unboundRewakeBackoffMicros` after a live-worker miss). Gives up when
    /// fewer than 1 s of the call budget remains before a further attempt, after
    /// `notAcceptingMaxMisses` live-worker misses, or after
    /// `handshakeMaxIterations` attempts.
    static func driveHandshake(
        deadline: Date,
        now: () -> Date = Date.init,
        sleep: (useconds_t) -> Void = { usleep($0) },
        attempt: (Int) -> HandshakeAttempt
    ) -> HandshakeLoopOutcome {
        var liveWorkerMisses = 0
        var refusals = 0
        var silentCloses = SilentCloseRun()
        for index in 0..<handshakeMaxIterations {
            if index > 0, deadline.timeIntervalSince(now()) < 1 {
                return .gaveUp(liveWorkerMisses: liveWorkerMisses)
            }
            switch silentCloses.step(for: attempt(index), at: now()) {
            case .established:
                return .established
            case .finished(let result):
                return .finished(result)
            case .liveWorkerMiss:
                liveWorkerMisses += 1
                if liveWorkerMisses >= notAcceptingMaxMisses { return .gaveUp(liveWorkerMisses: liveWorkerMisses) }
                sleep(cappedSleepMicros(unboundRewakeBackoffMicros, remaining: deadline.timeIntervalSince(now())))
            case .transientRefusal:
                refusals += 1
                sleep(cappedSleepMicros(transientBackoffMicros(refusal: refusals), remaining: deadline.timeIntervalSince(now())))
            }
        }
        return .gaveUp(liveWorkerMisses: liveWorkerMisses)
    }

    /// True iff a heal may run now: never run, or the cooldown has elapsed.
    static func healAllowed(lastHealAt: Date?, now: Date, cooldown: TimeInterval = healCooldown) -> Bool {
        guard let lastHealAt else { return true }
        return now.timeIntervalSince(lastHealAt) >= cooldown
    }

    /// Human-readable errno for accept-miss logs.
    static func describeConnectErrno(_ e: Int32?) -> String {
        guard let e else { return "none (no connect attempted)" }
        let name: String
        switch e {
        case ENOENT: name = "ENOENT (no socket file: rendezvous never bound or removed)"
        case ECONNREFUSED: name = "ECONNREFUSED (socket file exists but nothing accepting: dead accept loop or full backlog)"
        case EACCES: name = "EACCES"
        case ETIMEDOUT: name = "ETIMEDOUT"
        case EAGAIN: name = "EAGAIN (backlog full)"
        default: name = String(cString: strerror(e))
        }
        return "\(e) \(name)"
    }

    init(mcpUuid: String, logger: Logger) {
        self.mcpUuid = mcpUuid
        self.logger = logger
    }

    // MARK: - Run loop (blocks; calls exit() itself)

    func run() {
        let stdin = FileHandle.standardInput
        readLoop: while true {
            let chunk = stdin.availableData
            if chunk.isEmpty {
                // stdin EOF — flush a trailing partial line, then tear down.
                flushResidual()
                logger.info("[shim] stdin EOF; tearing down session")
                teardownAndExit(0)
            }
            inBuffer.append(chunk)
            for line in MCPServer.extractLines(buffer: &inBuffer) {
                handleStdinLine(line)
            }
            // Bound the inter-newline buffer like MCPServer does (16 MiB).
            if inBuffer.count > MCPServer.maxLineBytes {
                FileHandle.standardError.write(Data(
                    "MCPShim: input line exceeded \(MCPServer.maxLineBytes) bytes without newline; aborting\n".utf8
                ))
                teardownAndExit(1)
            }
        }
    }

    private func flushResidual() {
        MCPServer.flushResidualBuffer(&inBuffer, handle: handleStdinLine, logger: logger)
    }

    // MARK: - Per-line handling

    /// Inspect each stdin JSON-RPC line. `initialize` is answered locally;
    /// everything else is relayed to the worker (lazily connecting on first use).
    private func handleStdinLine(_ line: Data) {
        if isInitialize(line) {
            answerInitializeLocally(requestLine: line)
            return
        }
        // Relay everything else. Connect lazily on the first non-initialize line.
        let connectResult = ensureRelayConnected()
        guard connectResult == .connected else {
            // Worker unreachable — synthesize a JSON-RPC error so the client
            // sees a response (within budget) rather than hanging / EPIPE-ing.
            // The text is keyed off the wedge-heal outcome (plan §6): a
            // transient/recovering re-submit asks the client to retry; a
            // post-heal needs-approval state asks the user to approve.
            sendWorkerUnavailableError(forRequestLine: line, result: connectResult)
            return
        }
        let r = relayLock.withLock { relay }
        guard let r else {
            sendWorkerUnavailableError(forRequestLine: line, result: .transientRecovering)
            return
        }
        do {
            try r.send(line)
        } catch {
            logger.error("[shim] relay send failed: \(String(describing: error), privacy: .public)")
            // The relay died mid-session — the worker dropped us. Surface a
            // transient error for this request and tear down: a dead relay is
            // fatal to this shim, but the client's next request reconnects.
            sendWorkerUnavailableError(forRequestLine: line, result: .transientRecovering)
            teardownAndExit(1)
        }
    }

    /// True iff the JSON-RPC line is an `initialize` request. Parsed leniently:
    /// a missing/garbled method is NOT initialize (it'll be relayed, and the
    /// worker's MCPServer produces the proper JSON-RPC error).
    private func isInitialize(_ line: Data) -> Bool {
        guard let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else {
            return false
        }
        return (obj["method"] as? String) == "initialize"
    }

    /// Answer `initialize` from the compile-time constants (plan §2). Mirrors
    /// `MCPServer.handleInitialize` exactly so the wire reply is identical
    /// whether served by the shim or the worker.
    private func answerInitializeLocally(requestLine: Data) {
        let id = Self.extractId(from: requestLine)
        var idFragment = ""
        if let id { idFragment = ",\"id\":\(id)" }
        // Build the result body matching MCPServer.handleInitialize verbatim:
        // protocolVersion "2024-11-05", capabilities.tools.listChanged=false,
        // serverInfo.{name,version}.
        let name = Self.jsonStringLiteral(AppConstants.mcpServerName)
        let version = Self.jsonStringLiteral(MCPServer.serverInfoVersion)
        let body =
            "{\"jsonrpc\":\"2.0\"\(idFragment),\"result\":{" +
            "\"protocolVersion\":\"2024-11-05\"," +
            "\"capabilities\":{\"tools\":{\"listChanged\":false}}," +
            "\"serverInfo\":{\"name\":\(name),\"version\":\(version)}}}"
        writeStdoutLine(body)
        logger.info("[shim] answered initialize locally")
    }

    // MARK: - Lazy worker connect (accept handshake + relay connect)

    /// Outcome of `ensureRelayConnected`, so `handleStdinLine` can pick the right
    /// client-facing error text (plan §6) instead of a single generic message.
    enum RelayConnectResult: Equatable {
        /// A live relay exists; relay the request.
        case connected
        /// The worker is unreachable but the post-sleep wedge heal ran / is in
        /// progress — re-submitting. The next request usually succeeds. Surface
        /// the transient "re-submitting; retry" text (the two-request contract).
        case transientRecovering
        /// The heal re-submitted but the agent now needs the user to approve in
        /// Login Items (post-heal `.requiresApproval`/`.notFound`/`.notRegistered`).
        /// Surface the existing actionable "Approve in Login Items" text.
        case needsApproval
        /// The worker process is alive (it answered the XPC wake) but is not
        /// accepting rendezvous connections — its accept loop is down. launchd
        /// is fine, so no heal was run; the worker is expected to restart on its
        /// own. Surface the "running but not accepting; retry shortly" text.
        case workerNotAccepting
        /// The worker that answered is an older (pre-fragment) build: it
        /// replied with a raw, unfragmented frame, or kept closing the
        /// handshake without a word for `silentCloseOutdatedAfter` (an older
        /// worker refuses the fragment-framed request that way; this build
        /// always replies). Retrying cannot help, so fail with the remedy.
        case workerOutdated
    }

    /// Idempotently bring up the relay: connect to `worker.accept.sock`,
    /// request the `mcpUuid` session, await ready, then connect the JSON-RPC
    /// relay to `<mcpUuid>.mcp.sock`.
    ///
    /// Classification is keyed on `WakeOutcome` (see the budget comment above):
    ///   - `.invalidated AND .status == .enabled` → Mach port gone → heal at once.
    ///   - `.timedOut` → generous accept window; a miss + `.enabled` → heal.
    ///   - `.replied` / `.repliedUnbound` → worker is alive: short accept window,
    ///     no launchd heal; re-wake (bounded) then `.workerNotAccepting`.
    private func ensureRelayConnected() -> RelayConnectResult {
        relayLock.lock()
        if relayReady, relay != nil {
            relayLock.unlock()
            return .connected
        }
        relayLock.unlock()

        guard
            let acceptURL = MailboxLocation.acceptSocketURL(appGroupId: AppConstants.appGroupId),
            let mcpSockURL = MailboxLocation.mcpSocketURL(appGroupId: AppConstants.appGroupId, mcpUUID: mcpUuid)
        else {
            logger.error("[shim] cannot resolve App-Group socket paths; worker unreachable")
            return .transientRecovering
        }

        // ── Step 1: XPC wakeup + accept handshake, with bounded retry ───────
        // The worker is demand-launched (RunAtLoad=false) and idle-exits, so it
        // may be (a) not running yet, or (b) exiting between accept() and its
        // {ready} reply. Each attempt sends the XPC wakeup (re-launches a stopped
        // worker via launchd) then runs the full connect→{mcpUuid}→{ready}
        // handshake. A clean connect followed by EOF/decode-failure (the
        // idle-exit race) retries the whole unit after a deadline-capped
        // exponential back-off (`driveHandshake`).
        var lastWake: WakeOutcome = .timedOut
        let deadline = Date().addingTimeInterval(Self.relayConnectBudget)
        // Heal-generation baseline, snapshotted BEFORE the first wake / wedge
        // detection. A concurrent shim may heal (and still hold the heal lock
        // through its settle) at any point from here on; snapshotting later,
        // inside healWedgedJob, would miss a heal published before we got there
        // and let us re-heal the job the winner just re-armed.
        let healBaseline = WorkerService.healGenerationBaseline()
        let outcome = Self.driveHandshake(deadline: deadline) { attempt -> HandshakeAttempt in
            // (Re-)trigger demand-launch. WakeOutcome distinguishes the fast
            // wedge signal (.invalidated), a live worker (.replied bound=true,
            // .repliedUnbound bound=false) and the inconclusive .timedOut.
            let wake = sendWorkerWakeup(timeout: Self.wakeTimeout(remaining: deadline.timeIntervalSinceNow))
            lastWake = wake

            // Fast wedge detection: .invalidated (unsolicited, pre-reply) means
            // bootstrap_look_up denied the Mach port — the launchd job is gone
            // while BTM still reports .enabled. Heal immediately (no accept
            // window needed — nothing will bind until we re-submit the job).
            let status = WorkerService.service().status
            if wake == .invalidated, status == .enabled {
                logger.error("[shim] WEDGE detected: Mach port gone (wake=.invalidated, status=.enabled, attempt=\(attempt, privacy: .public)); healing immediately")
                if let recovered = recoverFromWedgeAndRetryAccept(
                    acceptURL: acceptURL, wakeOutcome: wake, deadline: deadline, healBaseline: healBaseline
                ) {
                    let reply = tryHandshakeOnAccepted(recovered, attempt: attempt, phase: "fast-wedge", deadline: deadline)
                    if reply == .ready || reply == .olderWorker { return .replied(reply) }
                }
                return .finished(wedgeResultAfterFailedRecovery())
            }

            // Accept window sized by the wake classification and capped to the
            // remaining call budget. A healthy cold launch binds here.
            let window = Self.acceptWindowAttempts(for: wake, remaining: deadline.timeIntervalSinceNow)
            let acceptResult = connectAcceptWithBackoff(acceptURL: acceptURL, maxAttempts: window, deadline: deadline)
            guard let accepted = acceptResult.client else {
                logger.error("[shim] accept rendezvous not connectable (attempt \(attempt, privacy: .public), wake=\(String(describing: wake), privacy: .public), window=\(window, privacy: .public) ticks, last connect errno=\(Self.describeConnectErrno(acceptResult.lastErrno), privacy: .public))")
                switch Self.classifyAcceptMiss(wake: wake) {
                case .rewakeLiveWorker:
                    // The worker answered the XPC wake, so the launchd job is
                    // loaded: an SMAppService heal cannot help. Back off so a
                    // worker with a dead accept loop (or one that is shutting
                    // down) can exit and be relaunched, then re-wake (bounded).
                    logger.error("[shim] worker alive (wake=\(String(describing: wake), privacy: .public)) but not accepting; NOT healing launchd")
                    return .acceptMiss
                case .healLaunchdJob:
                    // wake == .timedOut (or .invalidated with a non-.enabled
                    // status, which the recovery guard rejects): no worker ever
                    // answered. If .enabled this is the wedge variant where the
                    // lookup hangs rather than failing. Heal.
                    if let recovered = recoverFromWedgeAndRetryAccept(
                        acceptURL: acceptURL, wakeOutcome: wake, deadline: deadline, healBaseline: healBaseline
                    ) {
                        let reply = tryHandshakeOnAccepted(recovered, attempt: attempt, phase: "fallback-wedge", deadline: deadline)
                        if reply == .ready || reply == .olderWorker { return .replied(reply) }
                    }
                    // Heal did not yield a usable accept connection.
                    return .finished(wedgeResultAfterFailedRecovery())
                }
            }

            // Send {mcpUuid}, await the reply — the receive is bounded: a
            // connect() that landed in the backlog of a listener whose accept
            // loop is not servicing it would otherwise block forever.
            let reply = Self.exchangeHandshake(
                accepted, mcpUuid: mcpUuid,
                timeoutSeconds: Self.handshakeReceiveTimeout(remaining: deadline.timeIntervalSinceNow)
            )
            logger.info("[shim] handshake attempt \(attempt, privacy: .public): \(String(describing: reply), privacy: .public) (wake=\(String(describing: wake), privacy: .public))")
            return .replied(reply)
        }
        switch outcome {
        case .established:
            break
        case .finished(let result):
            if result == .workerOutdated {
                logger.error("[shim] the worker is an older build (raw reply, or silent closes for \(Int(Self.silentCloseOutdatedAfter), privacy: .public)s); restart required")
            }
            return result
        case .gaveUp(let liveWorkerMisses):
            logger.error("[shim] handshake did not complete (budget or \(Self.handshakeMaxIterations, privacy: .public) iterations exhausted, last wake=\(String(describing: lastWake), privacy: .public), live-worker accept misses=\(liveWorkerMisses, privacy: .public)); worker unreachable")
            return liveWorkerMisses > 0 ? .workerNotAccepting : .transientRecovering
        }

        // ── Step 2: connect the JSON-RPC relay to <mcpUuid>.mcp.sock ─────────
        // The worker binds this BEFORE replying {ready}, so a short bounded
        // retry covers only the accept→bind→listen settle window.
        let r = MCPSocketClient(socketURL: mcpSockURL)
        guard connectRelayWithBackoff(client: r, deadline: deadline) else {
            logger.error("[shim] relay connect to mcp.sock failed; worker unreachable")
            return .transientRecovering
        }

        relayLock.lock()
        relay = r
        relayReady = true
        relayLock.unlock()

        // Spawn the relay→stdout reader thread now that the relay is live.
        startRelayReader(client: r)
        logger.info("[shim] relay established; pumping session \(self.mcpUuid, privacy: .public)")
        return .connected
    }

    // MARK: - Wedge recovery (plan §1/§3 — PROBE → RECOVER → RETRY phase c/d)

    /// The last heal outcome, so `wedgeResultAfterFailedRecovery` can map a
    /// `.requiresApproval` heal to the actionable `.needsApproval` text and
    /// anything else to `.transientRecovering`. Guarded by `wakeupLock`.
    private var lastHealOutcome: WorkerHealOutcome?

    /// Phase (c/d) RECOVER + re-wake + GENEROUS accept window.
    ///
    /// Confirms the wedge predicate (`.status == .enabled`), runs
    /// `WorkerService.healWedgedJob` (at most once per `healCooldown` per shim
    /// process, and only if `minRemainingForHeal` of the call budget remains),
    /// re-wakes, then connects the accept rendezvous in the post-heal window
    /// (capped to the remaining budget). Returns the connected accept client on
    /// success (caller runs the {mcpUuid} handshake), or nil if no heal was
    /// warranted / the heal didn't yield a live worker.
    ///
    /// Only called for `.invalidated` / `.timedOut` wakes — a worker that
    /// replied (bound or not) is alive and is never healed. For the fast-wedge
    /// path the status check was already done by the caller; for the
    /// `.timedOut` fallback we re-check status here before healing.
    private func recoverFromWedgeAndRetryAccept(
        acceptURL: URL, wakeOutcome: WakeOutcome, deadline: Date, healBaseline: UInt64?
    ) -> MCPSocketClient? {
        // Wedge predicate: `.status == .enabled`. For the .invalidated fast path
        // the caller already confirmed this; re-read for the fallback path.
        let status = WorkerService.service().status
        guard status == .enabled else {
            logger.error("[shim] accept miss but status=\(WorkerService.describe(status), privacy: .public) (not the enabled-but-unloaded wedge); not healing")
            return nil
        }

        // Heal cooldown: a long-lived client keeps ONE shim process, so a
        // permanent per-process latch would make a single failed recovery fatal
        // forever. Allow another attempt once `healCooldown` has elapsed since
        // the last one; within the window don't hammer smd. (Cross-process
        // serialization is the flock inside healWedgedJob.)
        let now = Date()
        let lastHeal: Date? = wakeupLock.withLock { lastHealAt }
        guard Self.healAllowed(lastHealAt: lastHeal, now: now) else {
            let since = lastHeal.map { Int(now.timeIntervalSince($0)) } ?? 0
            logger.error("[shim] wedge persists but last heal was \(since, privacy: .public)s ago (< \(Int(Self.healCooldown), privacy: .public)s cooldown); not retrying heal yet")
            return nil
        }
        // Don't start a heal that cannot finish inside the call budget.
        guard deadline.timeIntervalSinceNow >= Self.minRemainingForHeal else {
            logger.error("[shim] only \(Int(max(deadline.timeIntervalSinceNow, 0)), privacy: .public)s of relay-connect budget left (< \(Int(Self.minRemainingForHeal), privacy: .public)s needed for a heal); not healing")
            return nil
        }

        switch wakeOutcome {
        case .replied, .repliedUnbound:
            // Unreachable by construction (callers only heal for .invalidated /
            // .timedOut). Log loudly and refuse rather than heal a live worker.
            assertionFailure("recoverFromWedgeAndRetryAccept called for a live worker (\(wakeOutcome))")
            logger.error("[shim] refusing to heal: worker replied to wake (\(String(describing: wakeOutcome), privacy: .public)); launchd job is loaded")
            return nil
        case .invalidated:
            logger.error("[shim] WEDGE detected: Mach port gone (wake=.invalidated, status=.enabled, likely post-sleep unload); healing (re-submit launchd job)")
        case .timedOut:
            logger.error("[shim] WEDGE detected: wake timed out + accept miss + status=.enabled; healing (re-submit launchd job)")
        }

        // Pass probeWake so healWedgedJob uses the actual Mach port for the
        // loser-skip decision rather than the lying SMAppService.status. The
        // same call `deadline` bounds the heal-lock wait and the probe.
        let outcome = WorkerService.healWedgedJob(
            probeWake: { [weak self] in
                self?.sendWorkerWakeup(timeout: Self.wakeTimeout(remaining: deadline.timeIntervalSinceNow)) ?? .timedOut
            },
            deadline: deadline,
            generationBaseline: healBaseline
        )
        // Record the attempt time on any outcome that actually reached the heal
        // decision (a real heal or a generation/probe-proven loser-skip); the
        // cooldown above bounds the next one. `.notAttempted` (lock wait or
        // budget ran out) healed nothing, so it must not start a cooldown.
        wakeupLock.withLock {
            if outcome != .notAttempted { lastHealAt = Date() }
            lastHealOutcome = outcome
        }
        switch outcome {
        case .resubmittedEnabled:
            // Phase (d): re-wake + post-heal accept window, capped to the
            // remaining call budget.
            let reWake = sendWorkerWakeup(timeout: Self.wakeTimeout(remaining: deadline.timeIntervalSinceNow))  // N2: capture and include in failure log
            let recoverWindow = Self.attemptsFitting(
                requested: Self.acceptRecoverAttempts, remaining: deadline.timeIntervalSinceNow
            )
            let recoverResult = connectAcceptWithBackoff(acceptURL: acceptURL, maxAttempts: recoverWindow, deadline: deadline)
            guard let accepted = recoverResult.client else {
                logger.error("[shim] re-submitted but accept rendezvous still not connectable after post-heal window (re-wake=\(String(describing: reWake), privacy: .public), window=\(recoverWindow, privacy: .public) ticks, last connect errno=\(Self.describeConnectErrno(recoverResult.lastErrno), privacy: .public)); transient")
                return nil
            }
            logger.info("[shim] worker wakeup SUCCEEDED after heal; rendezvous bound")
            return accepted
        case .resubmittedNeedsApproval(let s):
            logger.error("[shim] heal re-submitted but status=\(WorkerService.describe(s), privacy: .public); needs Login Items approval")
            return nil
        case .failed:
            logger.error("[shim] heal could not complete; transient")
            return nil
        case .notAttempted:
            logger.error("[shim] heal not attempted (heal-lock wait or call budget exhausted); transient, no cooldown started")
            return nil
        }
    }

    /// Run the {mcpUuid}→{ready} handshake on an already-connected accept client.
    /// Returns true on success, false if the reply was non-ready (retry loop),
    /// nil on a fatal I/O error (caller should surface transient error).
    /// The {ready} receive is bounded by `handshakeReceiveTimeout` (capped to the
    /// time left in `deadline`). Only `.ready` establishes the session.
    private func tryHandshakeOnAccepted(
        _ accepted: MCPSocketClient, attempt: Int, phase: String, deadline: Date
    ) -> HandshakeReply {
        let reply = Self.exchangeHandshake(
            accepted, mcpUuid: mcpUuid,
            timeoutSeconds: Self.handshakeReceiveTimeout(remaining: deadline.timeIntervalSinceNow)
        )
        if reply != .ready {
            logger.info("[shim] \(phase, privacy: .public) handshake did not complete (attempt \(attempt, privacy: .public)): \(String(describing: reply), privacy: .public)")
        }
        return reply
    }

    /// What one `{mcpUuid}` → reply exchange on the accept connection produced.
    enum HandshakeReply: Equatable {
        /// `{"ready": true}`: the session is up.
        case ready
        /// The worker refused in words (`{"ready": false, "reason": …}`), or
        /// its fragment-framed reply was not a usable reply object.
        case refused
        /// EOF before any reply. This build's worker always answers, so this
        /// is either an older worker refusing the request or a worker that
        /// exited mid-handshake (idle-exit, crash).
        case closedWithoutReply
        /// A raw, unfragmented frame: the worker is an older build.
        case olderWorker
        /// No reply within the timeout (connected, but not being serviced).
        case timedOut
        /// A reset/EPIPE or another I/O failure.
        case ioFailure
    }

    /// Send this shim's `{mcpUuid}` session request on `accepted`, read the
    /// reply (bounded by `timeoutSeconds`), disconnect, and classify it.
    static func exchangeHandshake(
        _ accepted: MCPSocketClient, mcpUuid: String, timeoutSeconds: Double
    ) -> HandshakeReply {
        defer { accepted.disconnect() }
        do {
            try accepted.send(try JSONEncoder().encode(WorkerSessionRequest(mcpUuid: mcpUuid)))
        } catch {
            // The request never fully went out (a listener torn down with
            // this connection still queued): not evidence about the version.
            return .ioFailure
        }
        do {
            let body = try accepted.receive(timeoutSeconds: timeoutSeconds)
            guard let reply = try? JSONDecoder().decode(WorkerSessionReply.self, from: body) else { return .refused }
            return reply.ready ? .ready : .refused
        } catch MCPSocketChannelError.notFragment {
            return .olderWorker
        } catch MCPSocketChannelError.closed {
            return .closedWithoutReply
        } catch MCPSocketChannelError.timeout {
            return .timedOut
        } catch {
            return .ioFailure
        }
    }

    /// Map a failed/needs-approval recovery to the client-facing result text.
    private func wedgeResultAfterFailedRecovery() -> RelayConnectResult {
        let outcome = wakeupLock.withLock { lastHealOutcome }
        if case .resubmittedNeedsApproval = outcome {
            return .needsApproval
        }
        return .transientRecovering
    }

    // MARK: - Invalidation log-gating (N4 — pure helper, unit-testable)

    /// Decide whether an NSXPCConnection `invalidationHandler` firing represents
    /// a true fault (error-level log) or a normal post-reply teardown (info).
    ///
    /// - Parameters:
    ///   - replied: the reply block ran before the invalidation.
    ///   - deliberateInvalidate: the calling thread called `connection.invalidate()`
    ///     after getting a reply (normal teardown — not a fault).
    /// - Returns: `(isError, message)` where `isError` selects `.error` vs `.info`
    ///   log level and `message` is the human-readable explanation.
    static func wakeInvalidationLogLevel(replied: Bool, deliberateInvalidate: Bool) -> (isError: Bool, message: String) {
        if replied || deliberateInvalidate {
            return (false, "connection invalidated (normal teardown)")
        } else {
            return (true, "INVALIDATED (mach-lookup denied or service absent?)")
        }
    }

    // MARK: - Static Mach-port liveness probe for WorkerService.healWedgedJob

    /// Probe the worker Mach port for liveness without capturing `self`. Called
    /// as the DEFAULT `probeWake` implementation in `WorkerService.healWedgedJob`
    /// so the flock-loser can ask "is the port now reachable?" without needing
    /// a shim instance. Creates a transient NSXPCConnection, attempts a wake,
    /// and returns the outcome — identical semantics to `sendWorkerWakeup()`.
    ///
    /// In production the shim call site passes `probeWake: { [weak self] in
    /// self?.sendWorkerWakeup() ?? .timedOut }` (same connection pool, same
    /// timeout), so this static is used only by unit tests and the bare
    /// `healWedgedJob()` default-parameter call path.
    static func probeWakeForHeal(timeout: TimeInterval = MCPShim.workerWakeupTimeout) -> WakeOutcome {
        let connection = NSXPCConnection(machServiceName: WorkerService.machServiceName)
        connection.remoteObjectInterface = NSXPCInterface(with: WorkerWakeProtocol.self)
        var replied = false
        var bound = false
        var spontaneous = false
        var deliberate = false
        let done = DispatchSemaphore(value: 0)
        connection.interruptionHandler = { done.signal() }
        connection.invalidationHandler = {
            let isDeliberate = deliberate
            let isReplied = replied
            if !isDeliberate && !isReplied { spontaneous = true }
            done.signal()
        }
        connection.resume()
        let proxy = connection.remoteObjectProxyWithErrorHandler { _ in done.signal() } as? WorkerWakeProtocol
        if let proxy {
            proxy.wake { ready in bound = ready; replied = true; done.signal() }
        } else {
            done.signal()
        }
        _ = done.wait(timeout: .now() + timeout)
        deliberate = true
        connection.invalidate()
        return classifyWake(replied: replied, bound: bound, spontaneousInvalidation: spontaneous)
    }

    // MARK: - XPC demand-launch wakeup

    /// Send a one-shot XPC `wake` to the worker's launchd-registered Mach
    /// service (`WorkerService.machServiceName`). This is what causes launchd to
    /// demand-launch the worker (RunAtLoad=false): a reachable Mach service +
    /// an inbound message triggers the spawn. XPC carries ONLY the wakeup — no
    /// JSON-RPC — so the shim does not depend on the reply payload beyond its
    /// arrival; the load-bearing readiness signal is the subsequent Unix-socket
    /// handshake, which has its own backoff. Best-effort and bounded: we wait up
    /// to `workerWakeupTimeout` for the reply (or an `interruptionHandler` /
    /// `invalidationHandler` fault) and return regardless, so a wedged Mach
    /// service cannot stall relay bring-up. Tears the connection down before
    /// returning (a fresh wakeup is created per retry attempt).
    /// - Returns: A `WakeOutcome` indicating what happened:
    ///   - `.replied`: the worker acked with `ready == true` (rendezvous bound).
    ///   - `.repliedUnbound`: the worker acked with `ready == false` — alive, but
    ///     its accept loop is down; do not heal launchd.
    ///   - `.invalidated`: unsolicited invalidation before any reply — the Mach
    ///     port is gone (the fast wedge signal: do not wait for accept, heal now).
    ///   - `.timedOut`: wait timed out without reply or invalidation — inconclusive
    ///     (worker may still be launching; use generous accept window).
    @discardableResult
    private func sendWorkerWakeup(timeout: TimeInterval = MCPShim.workerWakeupTimeout) -> WakeOutcome {
        let connection = NSXPCConnection(machServiceName: WorkerService.machServiceName)
        connection.remoteObjectInterface = NSXPCInterface(with: WorkerWakeProtocol.self)

        // `replied`: the reply block ran (success). `spontaneousInvalidation`:
        // the invalidationHandler fired WITHOUT a prior reply and WITHOUT being
        // triggered by our own explicit `connection.invalidate()` (below). Both
        // are written from the XPC reply queue / calling thread, so they are
        // guarded by `wakeupLock` (plan §4 / §1).
        // `deliberateInvalidate`: set by the calling thread BEFORE
        // `connection.invalidate()` so the handler can tell the two apart.
        var replied = false
        var workerBound = false   // the reply's `ready` flag (rendezvous bound)
        var spontaneousInvalidation = false
        var deliberateInvalidate = false

        let done = DispatchSemaphore(value: 0)
        // Diagnostic handlers: each XPC fault path logs distinctly so an
        // on-device failure (e.g. a sandbox mach-lookup denial because the
        // service name is not app-group-prefixed) is conclusively diagnosable
        // from Console under subsystem com.rungie.claude-in-safari / Shim.
        connection.interruptionHandler = { [weak self] in
            self?.logger.error("[shim] worker wakeup connection INTERRUPTED on \(WorkerService.machServiceName, privacy: .public)")
            done.signal()
        }
        connection.invalidationHandler = { [weak self] in
            guard let self else { return }
            let (didReply, wasDeliberate) = self.wakeupLock.withLock { (replied, deliberateInvalidate) }
            if didReply || wasDeliberate {
                // Normal teardown after a successful reply (or our explicit
                // invalidate()) — NOT a fault. Quiet so the success path stops
                // crying wolf (plan §4).
                self.logger.info("[shim] worker wakeup connection invalidated (normal teardown) on \(WorkerService.machServiceName, privacy: .public)")
            } else {
                // Unsolicited invalidation before any reply = the fast wedge
                // signal: launchd never demand-launched the worker
                // (mach-lookup denied / service absent — the post-sleep
                // enabled-but-unloaded case). Record so the caller can detect
                // the wedge without waiting for the accept window.
                self.logger.error("[shim] worker wakeup connection INVALIDATED on \(WorkerService.machServiceName, privacy: .public) (mach-lookup denied or service absent?)")
                self.wakeupLock.withLock { spontaneousInvalidation = true }
            }
            done.signal()
        }
        connection.resume()

        let proxy = connection.remoteObjectProxyWithErrorHandler { [weak self] error in
            self?.logger.error("[shim] worker wakeup proxy error on \(WorkerService.machServiceName, privacy: .public): \(String(describing: error), privacy: .public)")
            done.signal()
        } as? WorkerWakeProtocol

        if let proxy {
            proxy.wake { [weak self] ready in
                guard let self else { done.signal(); return }
                self.wakeupLock.withLock { workerBound = ready; replied = true }
                if ready {
                    self.logger.info("[shim] worker wakeup SUCCEEDED on \(WorkerService.machServiceName, privacy: .public) (rendezvous bound=true)")
                } else {
                    self.logger.error("[shim] worker wakeup answered on \(WorkerService.machServiceName, privacy: .public) but rendezvous bound=false (worker alive, accept loop down)")
                }
                done.signal()
            }
        } else {
            // Interface mismatch — should never happen (compile-time protocol).
            logger.error("[shim] worker wakeup proxy cast failed")
            done.signal()
        }

        // Bounded wait so a never-answering Mach service does not stall us. The
        // Unix handshake retry is the real correctness net, not this reply.
        _ = done.wait(timeout: .now() + timeout)
        // Mark the teardown deliberate BEFORE invalidating so the handler
        // (which re-enters on invalidate()) classifies it as a normal teardown.
        wakeupLock.withLock { deliberateInvalidate = true }
        connection.invalidate()

        let (didReply, didBind, wasSpontaneousInvalidation) = wakeupLock.withLock {
            (replied, workerBound, spontaneousInvalidation)
        }
        // interrupted / proxy-cast-failure / wait timeout all fold to .timedOut
        // (inconclusive).
        return Self.classifyWake(
            replied: didReply, bound: didBind, spontaneousInvalidation: wasSpontaneousInvalidation
        )
    }

    /// Result of `connectAcceptWithBackoff`: the connected client, or nil plus the
    /// errno of the LAST failed `connect()` (nil if no connect was attempted)
    /// so the caller's miss log can tell ENOENT (no socket file) from
    /// ECONNREFUSED (file present, nothing accepting / backlog full).
    struct AcceptConnectResult {
        let client: MCPSocketClient?
        let lastErrno: Int32?
    }

    /// Connect to `worker.accept.sock` with bounded backoff.
    /// `.connectFailed(ENOENT/ECONNREFUSED)` means the worker hasn't bound yet
    /// (or isn't accepting) — keep retrying. Other errors abort immediately.
    ///
    /// `maxAttempts × 100 ms` is the window; callers size it from the wake
    /// classification (`acceptWindowAttempts(for:remaining:)`) and the post-heal
    /// `acceptRecoverAttempts`. The classification of a miss (heal vs. leave the
    /// launchd job alone) is `classifyAcceptMiss`.
    private func connectAcceptWithBackoff(
        acceptURL: URL, maxAttempts: Int, deadline: Date
    ) -> AcceptConnectResult {
        let client = MCPSocketClient(socketURL: acceptURL)
        var loggedFirstMiss = false
        let result = Self.connectWithRetry(
            maxAttempts: maxAttempts, deadline: deadline,
            connect: {
                do { try client.connect() } catch {
                    // Worker not up yet / mid-rebind / not accepting — the
                    // helper backs off and retries; log the first miss only.
                    if !loggedFirstMiss, case MCPSocketChannelError.connectFailed(let e) = error {
                        loggedFirstMiss = true
                        logger.info("[shim] accept connect failed errno=\(Self.describeConnectErrno(e), privacy: .public); backing off")
                    }
                    throw error
                }
            }
        )
        switch result {
        case .connected:
            return AcceptConnectResult(client: client, lastErrno: nil)
        case .exhausted(let lastErrno):
            return AcceptConnectResult(client: nil, lastErrno: lastErrno)
        case .fatal(let error):
            if case MCPSocketChannelError.connectFailed(let e) = error {
                logger.error("[shim] accept connect fatal errno=\(Self.describeConnectErrno(e), privacy: .public)")
                return AcceptConnectResult(client: nil, lastErrno: e)
            }
            logger.error("[shim] accept connect fatal: \(String(describing: error), privacy: .public)")
            return AcceptConnectResult(client: nil, lastErrno: nil)
        }
    }

    /// Connect the relay to `<mcpUuid>.mcp.sock` with a short bounded retry
    /// (the worker binds it before replying ready, so only the settle window
    /// needs covering): at most `relayConnectMaxAttempts` × 100 ms (~3 s) AND
    /// never past the call `deadline` (one attempt is always made).
    private func connectRelayWithBackoff(client: MCPSocketClient, deadline: Date) -> Bool {
        let result = Self.connectWithRetry(
            maxAttempts: Self.relayConnectMaxAttempts, deadline: deadline,
            connect: { try client.connect() }
        )
        switch result {
        case .connected:
            return true
        case .exhausted:
            return false
        case .fatal(let error):
            logger.error("[shim] relay connect fatal: \(String(describing: error), privacy: .public)")
            return false
        }
    }

    // MARK: - Deadline-bounded connect retry (pure policy, unit-testable)

    enum RetryConnectResult {
        case connected
        /// Every attempt hit a retryable miss (ENOENT / ECONNREFUSED), or the
        /// deadline expired first; carries the LAST miss errno.
        case exhausted(lastErrno: Int32?)
        /// A non-retryable error; abort immediately.
        case fatal(Error)
    }

    /// Retry `connect` on ENOENT / ECONNREFUSED up to `maxAttempts` times with a
    /// `acceptBackoffTickMicros` pause between attempts, but never past
    /// `deadline`: the pause is capped to the time left, and no further attempt
    /// starts once the deadline has passed. The first attempt always runs (a
    /// connect(2) to a Unix socket does not block). `now` / `sleep` are
    /// injectable so tests drive the policy with a fake clock.
    static func connectWithRetry(
        maxAttempts: Int,
        deadline: Date,
        now: () -> Date = Date.init,
        sleep: (useconds_t) -> Void = { usleep($0) },
        connect: () throws -> Void
    ) -> RetryConnectResult {
        var lastErrno: Int32?
        for attempt in 0..<maxAttempts {
            do {
                try connect()
                return .connected
            } catch MCPSocketChannelError.connectFailed(let e) where e == ENOENT || e == ECONNREFUSED {
                lastErrno = e
                guard attempt + 1 < maxAttempts else { break }
                // A pause that rounds to 0 µs means the deadline is spent.
                let pause = cappedSleepMicros(acceptBackoffTickMicros, remaining: deadline.timeIntervalSince(now()))
                guard pause > 0 else { break }
                sleep(pause)
            } catch {
                return .fatal(error)
            }
        }
        return .exhausted(lastErrno: lastErrno)
    }

    /// `requested` microseconds capped to `remaining` seconds (never negative;
    /// 0 once the remainder rounds to under half a microsecond).
    static func cappedSleepMicros(_ requested: useconds_t, remaining: TimeInterval) -> useconds_t {
        guard remaining > 0 else { return 0 }
        let micros = min((remaining * 1_000_000).rounded(), Double(useconds_t.max))
        return min(requested, useconds_t(micros))
    }

    /// XPC wake reply bound: `workerWakeupTimeout` capped to the time left in the
    /// call budget, never below `handshakeReceiveMinSeconds` (a wake with ~0 s
    /// left would otherwise always read as an inconclusive `.timedOut`).
    static func wakeTimeout(remaining: TimeInterval) -> TimeInterval {
        min(workerWakeupTimeout, max(remaining, handshakeReceiveMinSeconds))
    }

    // MARK: - Relay → stdout pump

    /// Dedicated reader thread: drain worker messages and write each to fd 1.
    private func startRelayReader(client: MCPSocketClient) {
        Thread.detachNewThread { [weak self] in
            guard let self else { return }
            while true {
                let body: Data
                do {
                    body = try client.receive()
                } catch MCPSocketChannelError.closed {
                    // Worker closed the relay — the session ended on its side.
                    self.logger.info("[shim] relay EOF from worker; exiting")
                    self.teardownAndExit(0)
                } catch {
                    self.logger.error("[shim] relay read fault: \(String(describing: error), privacy: .public)")
                    self.teardownAndExit(1)
                }
                // Worker messages carry the response line (trailing \n rides
                // along; MailboxTransport appends one if absent). Write verbatim
                // to fd 1; ensure exactly one trailing newline for MCP stdio.
                self.writeStdoutData(Self.ensureTrailingNewline(body))
            }
        }
    }

    // MARK: - stdout writers (serialized)

    private func writeStdoutLine(_ line: String) {
        var data = Data(line.utf8)
        if data.last != 0x0A { data.append(0x0A) }
        writeStdoutData(data)
    }

    private func writeStdoutData(_ data: Data) {
        stdoutQueue.sync {
            Self.writeAll(fd: 1, data: data, logger: logger) { [weak self] in
                // Fatal stdout fault — the host is gone. Tear down + exit 1.
                self?.teardownAndExit(1)
            }
        }
    }

    /// Partial-write/EINTR loop writing all of `data` to `fd`. On a hard write
    /// error invokes `onFatal` (which does not return).
    private static func writeAll(fd: Int32, data: Data, logger: Logger, onFatal: () -> Void) {
        data.withUnsafeBytes { (ptr: UnsafeRawBufferPointer) in
            guard let base = ptr.baseAddress else { return }
            var written = 0
            while written < data.count {
                let n = Darwin.write(fd, base.advanced(by: written), data.count - written)
                if n < 0 {
                    if errno == EINTR { continue }
                    logger.error("[shim] stdout write failed errno=\(errno, privacy: .public)")
                    onFatal()
                    return
                }
                if n == 0 {
                    logger.error("[shim] stdout closed (0-byte write)")
                    onFatal()
                    return
                }
                written += n
            }
        }
    }

    // MARK: - Error synthesis

    /// The client-facing message text for a given relay-connect failure (plan
    /// §6). Split out so tests can assert text selection without stdout. JSON
    /// string-escaped (no embedded quotes) so it splices into the error body.
    static func workerUnavailableMessage(for result: RelayConnectResult) -> String {
        switch result {
        case .needsApproval:
            // Genuinely user-actionable: the heal re-submitted but the agent is
            // not approved. (The heal path itself NEVER opens Settings — this
            // text is the only surface.)
            return "Background helper unavailable. " +
                "Approve \\\"MCP Connector\\\" in System Settings → Login Items (Allow in Background)."
        case .transientRecovering:
            // Transient: the post-sleep wedge was detected and the launchd job
            // is being re-submitted. The next request usually succeeds (the
            // two-request recovery contract, plan §6).
            return "Background helper was unloaded (likely after sleep); re-submitting — retry the request."
        case .workerNotAccepting:
            // The worker process answered the XPC wake (launchd is fine, no heal
            // was run) but its rendezvous is not accepting connections. It is
            // expected to restart on its own; the escape hatch is quitting the
            // helper or toggling it in Login Items.
            return "Background helper is running but not accepting connections; " +
                "it will restart automatically — retry shortly. " +
                "If this persists, quit MCP Connector's background helper (Activity Monitor) " +
                "or toggle it in System Settings → Login Items."
        case .workerOutdated:
            // The running worker is a build from before the fragment layer
            // (an MCP client started before the app was updated keeps it
            // alive). It will not exit on its own while that session lives;
            // the same escape hatch as above replaces it with this build.
            return "MCP Connector's background helper is still running an older version of the app, " +
                "so this MCP server cannot use it. " +
                "Quit MCP Connector's background helper (Activity Monitor) " +
                "or toggle it in System Settings → Login Items, then retry."
        case .connected:
            // This case is unreachable: workerUnavailableMessage is only called
            // when connectResult != .connected. Assert in debug; return the
            // transient text in release as a safe fallback.
            assertionFailure("workerUnavailableMessage called with .connected (unreachable)")
            return "Background helper was unloaded (likely after sleep); re-submitting — retry the request."
        }
    }

    /// Emit a JSON-RPC error response for `requestLine` when the worker is
    /// unreachable, so the MCP client sees a response (within budget) instead of
    /// hanging. The message is keyed off the relay-connect outcome (plan §6).
    private func sendWorkerUnavailableError(forRequestLine line: Data, result: RelayConnectResult) {
        guard let id = Self.extractId(from: line) else {
            // A notification (no id) gets no response.
            return
        }
        let message = Self.workerUnavailableMessage(for: result)
        let body =
            "{\"jsonrpc\":\"2.0\",\"id\":\(id),\"error\":{" +
            "\"code\":-32603,\"message\":\"\(message)\"}}"
        writeStdoutLine(body)
    }

    // MARK: - Teardown

    /// Close the relay (the worker sees socket EOF → drops this mcpUuid
    /// session), then exit. Idempotent-ish: exit() makes re-entry moot.
    private func teardownAndExit(_ code: Int32) -> Never {
        let r = relayLock.withLock { () -> MCPSocketClient? in
            let cur = relay
            relay = nil
            relayReady = false
            return cur
        }
        r?.disconnect()
        Darwin.exit(code)
    }

    // MARK: - JSON helpers

    /// Best-effort extraction of the raw JSON-RPC `id` token from a request
    /// line, re-serialized so it can be spliced verbatim into a response. MCP
    /// ids may be strings or numbers; both round-trip through this.
    static func extractId(from line: Data) -> String? {
        guard
            let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
            obj.keys.contains("id"),
            let idValue = obj["id"]
        else {
            return nil
        }
        if idValue is NSNull { return "null" }
        // Re-serialize just the id so numbers stay numbers and strings stay
        // quoted JSON strings.
        guard
            let data = try? JSONSerialization.data(withJSONObject: ["id": idValue]),
            let s = String(data: data, encoding: .utf8)
        else {
            return nil
        }
        // s == {"id":<value>} — peel the wrapper to get <value>.
        guard let colon = s.firstIndex(of: ":") else { return nil }
        let after = s.index(after: colon)
        var value = String(s[after...])
        if value.hasSuffix("}") { value.removeLast() }
        return value.trimmingCharacters(in: .whitespaces)
    }

    /// Encode `s` as a JSON string literal (with surrounding quotes), so it can
    /// be spliced into a hand-built JSON object safely.
    static func jsonStringLiteral(_ s: String) -> String {
        guard
            let data = try? JSONSerialization.data(withJSONObject: [s]),
            let arr = String(data: data, encoding: .utf8)
        else {
            return "\"\""
        }
        // arr == ["..."] — peel the brackets to get the bare quoted literal.
        var inner = arr
        if inner.hasPrefix("[") { inner.removeFirst() }
        if inner.hasSuffix("]") { inner.removeLast() }
        return inner.trimmingCharacters(in: .whitespaces)
    }

    private static func ensureTrailingNewline(_ data: Data) -> Data {
        guard data.last != 0x0A else { return data }
        var out = data
        out.append(0x0A)
        return out
    }
}

// MARK: - NSLock convenience

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
