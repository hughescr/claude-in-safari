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
//      worker cold launch), sends one frame `{"mcpUuid":"<crockford>"}`, awaits
//      one frame `{"ready":true}`, closes the accept connection, then connects
//      a second `MCPSocketClient` to `<mcpUuid>.mcp.sock` for the JSON-RPC relay.
//      The wakeup→handshake unit is retried on a mid-handshake EOF.
//   3. Thereafter it pumps bidirectionally:
//        - stdin reader thread: each newline-delimited line → one relay frame.
//        - relay reader thread: each worker frame body → fd 1 (serialized).
//   4. On stdin EOF: close the relay write half → worker sees socket EOF and
//      drops this mcpUuid session → exit 0. On relay EOF/fault: exit (0 on
//      clean EOF, 1 on fault), preserving the host honest-EOF(0)-vs-fault(1)
//      contract evaluated against the SHIM as the host-facing process.

final class MCPShim: @unchecked Sendable {

    private let mcpUuid: String
    private let logger: Logger

    /// fd 1 writer is serialized so multi-MiB worker frames (screenshots) and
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
    /// the calling thread in `sendWorkerWakeup`, plus `healAttempted` and
    /// `lastHealOutcome` written from `recoverFromWedgeAndRetryAccept`
    /// (plan §1/§4 — mirrors the `relayLock` NSLock discipline).
    private let wakeupLock = NSLock()

    /// Tracks whether `WorkerService.healWedgedJob` has already run in this shim
    /// process: ONE heal attempt per wedge detection per process (plan §3).
    /// Guarded by `wakeupLock`.
    private var healAttempted = false

    /// Stdin framing buffer (newline-delimited, mirroring MCPServer.run()).
    private var inBuffer = Data()

    /// Bounded retry count for the Step-1 XPC-wakeup + accept handshake. Small
    /// because each attempt already absorbs a full cold-launch via the GENEROUS
    /// accept window (`acceptGenerousAttempts`, ~15 s) and, on a wedge, the heal
    /// + recover window (`acceptRecoverAttempts`, ~12 s); the retry only defends
    /// the narrow idle-exit race where the worker exits between accept() and
    /// {ready} (plan §4c / critique H2). Each retry re-sends the XPC wakeup, so a
    /// worker that idle-exited mid-handshake is re-launched.
    static let handshakeMaxAttempts = 5

    /// Per-wakeup XPC reply timeout. The wakeup is best-effort (it only triggers
    /// the demand-launch; the real readiness signal is the Unix handshake), so a
    /// short bound keeps a wedged Mach service from stalling the relay bring-up.
    static let workerWakeupTimeout: TimeInterval = 5.0

    // MARK: - WakeOutcome — 3-way XPC wakeup result (M3)

    /// 3-way outcome of `sendWorkerWakeup`. Distinguishes the fast wedge signal
    /// (`.invalidated`) from healthy-but-pending (`.replied`, `.timedOut`) so the
    /// caller can apply the right accept window and avoid false-positive heals on
    /// slow but healthy cold launches.
    enum WakeOutcome {
        /// The worker's `wake` reply block ran. launchd demand-launched the
        /// worker and it acknowledged — the worker is up.
        case replied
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

    // MARK: - PROBE → RECOVER → RETRY timing budget (plan §2/§4)
    //
    // The wedge path used to spend its ENTIRE ~30 s budget on a single blind
    // accept backoff BEFORE any recovery, so the MCP client timed out and the
    // late error write EPIPE'd. `ensureRelayConnected` is now phased:
    //
    //   Fast path (`.replied`/`.timedOut`): GENEROUS accept window (~15 s).
    //     A healthy cold demand-launch binds here. If accept binds → success.
    //     If accept misses after the generous window AND `.status == .enabled`
    //     → ack-then-die fallback → heal.
    //
    //   Fast wedge path (`.invalidated` AND `.status == .enabled`): HEAL
    //     IMMEDIATELY. No accept window needed — the Mach port is gone, so no
    //     accept will bind until we re-submit the launchd job. After healing:
    //     re-wake + post-heal GENEROUS recover window (~12 s).
    //
    // This removes the old unconditional 3s-probe-miss→heal trigger, which was
    // a false-positive source: a healthy but slow cold launch (7–15 s, documented)
    // would miss the 3 s probe and trigger an unnecessary heal.
    //
    // Worst-case budget (phased):
    //   generous window + 2×smdCallTimeout + workerWakeupTimeout + recover window
    //   ≈ 15 + 12 + 5 + 12 = ~44 s, well under the 60 s MCP tool-call timeout.
    //   (The 2×smdCallTimeout covers unregister+register inside healWedgedJob.)

    /// PRIMARY generous accept window: ~15 s (150 × 100 ms). Must exceed the
    /// documented 7–15 s worker cold-launch time so a healthy slow launch is
    /// never false-positively healed. Used for `.replied`/`.timedOut` paths.
    static let acceptGenerousAttempts = 150

    /// GENEROUS post-heal accept window: ~12 s (120 × 100 ms). Absorbs the
    /// `smd` re-submit → launchd re-arm → demand-launch latency after a heal.
    static let acceptRecoverAttempts = 120

    /// Per-attempt accept backoff tick (100 ms), shared by both windows.
    static let acceptBackoffTickMicros: useconds_t = 100_000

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
    }

    /// Idempotently bring up the relay: connect to `worker.accept.sock`,
    /// request the `mcpUuid` session, await ready, then connect the JSON-RPC
    /// relay to `<mcpUuid>.mcp.sock`.
    ///
    /// Detection is keyed on `WakeOutcome` (M3):
    ///   - `.invalidated AND .status == .enabled` → fast wedge → heal immediately
    ///     (the Mach port is gone; no accept attempt is useful before healing).
    ///   - `.replied` or `.timedOut` → generous accept window (~15 s, exceeding
    ///     the documented 7–15 s cold-launch time). If accept binds → success.
    ///     If accept misses the generous window AND `.status == .enabled` → ack-
    ///     then-die fallback → heal.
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
        // idle-exit race) retries the whole unit.
        var handshakeOK = false
        var lastWake: WakeOutcome = .timedOut
        handshakeLoop: for attempt in 0..<Self.handshakeMaxAttempts {
            // (Re-)trigger demand-launch. WakeOutcome distinguishes the fast
            // wedge signal (.invalidated) from healthy paths (.replied/.timedOut).
            let wake = sendWorkerWakeup()
            lastWake = wake

            // Fast wedge detection: .invalidated (unsolicited, pre-reply) means
            // bootstrap_look_up denied the Mach port — the launchd job is gone
            // while BTM still reports .enabled. Heal immediately (no accept
            // window needed — nothing will bind until we re-submit the job).
            let status = WorkerService.service().status
            if wake == .invalidated, status == .enabled {
                logger.error("[shim] WEDGE detected: Mach port gone (wake=.invalidated, status=.enabled, attempt=\(attempt, privacy: .public)); healing immediately")
                if let recovered = recoverFromWedgeAndRetryAccept(
                    acceptURL: acceptURL, wakeOutcome: wake
                ) {
                    if let result = tryHandshakeOnAccepted(recovered, attempt: attempt, phase: "fast-wedge") {
                        if result { handshakeOK = true; break handshakeLoop }
                    }
                }
                return wedgeResultAfterFailedRecovery()
            }

            // Normal path (.replied / .timedOut): try the GENEROUS accept window
            // (~15 s, must exceed documented 7–15 s cold launch). A healthy cold
            // launch binds here; a miss here + .enabled is the ack-then-die
            // fallback wedge.
            guard let accepted = connectAcceptWithBackoff(
                acceptURL: acceptURL, maxAttempts: Self.acceptGenerousAttempts
            ) else {
                // Accept missed the generous window. If .enabled this is the
                // ack-then-die variant of the wedge: the worker replied to the
                // XPC wakeup but died before binding the rendezvous. Heal.
                logger.error("[shim] accept rendezvous not bound within generous window (attempt \(attempt, privacy: .public), wake=\(String(describing: wake), privacy: .public))")
                if let recovered = recoverFromWedgeAndRetryAccept(
                    acceptURL: acceptURL, wakeOutcome: wake
                ) {
                    if let result = tryHandshakeOnAccepted(recovered, attempt: attempt, phase: "fallback-wedge") {
                        if result { handshakeOK = true; break handshakeLoop }
                    }
                }
                // Heal did not yield a usable accept connection.
                return wedgeResultAfterFailedRecovery()
            }

            // Send {mcpUuid}, await {ready:true}.
            do {
                let req = try JSONEncoder().encode(["mcpUuid": mcpUuid])
                try accepted.send(req)
                let readyBody = try accepted.receive()
                accepted.disconnect()
                guard
                    let ready = try? JSONDecoder().decode([String: Bool].self, from: readyBody),
                    ready["ready"] == true
                else {
                    // Connected cleanly but got a non-ready / unparseable reply.
                    // Treat as a transient worker-state miss and retry (re-wakeup).
                    logger.info("[shim] handshake reply not ready (attempt \(attempt, privacy: .public)); re-waking worker")
                    continue handshakeLoop
                }
                handshakeOK = true
                break handshakeLoop
            } catch MCPSocketChannelError.closed {
                // Clean connect, then EOF before {ready} — the idle-exit race.
                // Re-send the XPC wakeup and retry the whole handshake.
                accepted.disconnect()
                logger.info("[shim] handshake EOF after connect (attempt \(attempt, privacy: .public)); re-waking worker")
                continue handshakeLoop
            } catch {
                accepted.disconnect()
                logger.error("[shim] accept handshake I/O failed: \(String(describing: error), privacy: .public)")
                return .transientRecovering
            }
        }
        guard handshakeOK else {
            logger.error("[shim] handshake did not complete after \(Self.handshakeMaxAttempts, privacy: .public) attempts (last wake=\(String(describing: lastWake), privacy: .public)); worker unreachable")
            return .transientRecovering
        }

        // ── Step 2: connect the JSON-RPC relay to <mcpUuid>.mcp.sock ─────────
        // The worker binds this BEFORE replying {ready}, so a short bounded
        // retry covers only the accept→bind→listen settle window.
        let r = MCPSocketClient(socketURL: mcpSockURL)
        guard connectRelayWithBackoff(client: r) else {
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
    /// Confirms the wedge predicate (`.status == .enabled`), runs ONE
    /// `WorkerService.healWedgedJob` per shim process, re-wakes, then connects
    /// the accept rendezvous in the post-heal generous window. Returns the
    /// connected accept client on success (caller runs the {mcpUuid} handshake),
    /// or nil if no heal was warranted / the heal didn't yield a live worker.
    ///
    /// For the fast-wedge path (`wakeOutcome == .invalidated`) the status check
    /// was already done by the caller; for the fallback path (`.replied`/
    /// `.timedOut` + accept-miss) we re-check status here before healing.
    private func recoverFromWedgeAndRetryAccept(
        acceptURL: URL, wakeOutcome: WakeOutcome
    ) -> MCPSocketClient? {
        // Wedge predicate: `.status == .enabled`. For the .invalidated fast path
        // the caller already confirmed this; re-read for the fallback path.
        let status = WorkerService.service().status
        guard status == .enabled else {
            logger.error("[shim] accept miss but status=\(WorkerService.describe(status), privacy: .public) (not the enabled-but-unloaded wedge); not healing")
            return nil
        }

        // One ACTUAL heal attempt per wedge detection per shim process. A SKIP
        // (healWedgedJob returns .resubmittedEnabled because the loser's probe
        // saw the port as reachable) does NOT count against this budget — only
        // an actual unregister()+register() attempt consumes it. We distinguish
        // via the outcome: .resubmittedEnabled from a SKIP never sets healAttempted.
        // If healWedgedJob ran the real heal and returned anything (including
        // .resubmittedEnabled from a successful heal), we mark healAttempted.
        // To handle this properly, we check BEFORE calling (to avoid a race where
        // two shims both attempt) but only mark AFTER confirming a real heal ran
        // (probeWake inside healWedgedJob confirms the port was absent).
        let alreadyAttempted: Bool = wakeupLock.withLock { healAttempted }
        if alreadyAttempted {
            logger.error("[shim] wedge persists after a prior heal this process; not retrying heal")
            return nil
        }

        switch wakeOutcome {
        case .replied:
            logger.error("[shim] WEDGE detected: worker acked wake then died before binding rendezvous (status enabled); healing (re-submit launchd job)")
        case .invalidated:
            logger.error("[shim] WEDGE detected: Mach port gone (wake=.invalidated, status=.enabled, likely post-sleep unload); healing (re-submit launchd job)")
        case .timedOut:
            logger.error("[shim] WEDGE detected: wake timed out + accept miss + status=.enabled; healing (re-submit launchd job)")
        }

        // Pass probeWake so healWedgedJob uses the actual Mach port for the
        // loser-skip decision rather than the lying SMAppService.status.
        let outcome = WorkerService.healWedgedJob(
            probeWake: { [weak self] in self?.sendWorkerWakeup() ?? .timedOut }
        )
        // Mark healAttempted only when a REAL heal ran (probe was .invalidated →
        // unregister+register attempted). If the probe returned .replied/.timedOut
        // (loser skip path), healWedgedJob returns .resubmittedEnabled immediately
        // without calling unregister/register. We can't distinguish "heal ran" vs
        // "skipped" from the outside here, so we mark healAttempted on ANY
        // outcome to avoid a second bootout attempt from this shim process.
        // (A fresh shim process — a new MCP connection — can retry if needed.)
        wakeupLock.withLock {
            healAttempted = true
            lastHealOutcome = outcome
        }
        switch outcome {
        case .resubmittedEnabled:
            // Phase (d): re-wake + post-heal GENEROUS accept window.
            let reWake = sendWorkerWakeup()  // N2: capture and include in failure log
            guard let accepted = connectAcceptWithBackoff(
                acceptURL: acceptURL, maxAttempts: Self.acceptRecoverAttempts
            ) else {
                logger.error("[shim] re-submitted but Mach port still absent after post-heal accept window (re-wake=\(String(describing: reWake), privacy: .public)); transient")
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
        }
    }

    /// Run the {mcpUuid}→{ready} handshake on an already-connected accept client.
    /// Returns true on success, false if the reply was non-ready (retry loop),
    /// nil on a fatal I/O error (caller should surface transient error).
    private func tryHandshakeOnAccepted(_ accepted: MCPSocketClient, attempt: Int, phase: String) -> Bool? {
        do {
            let req = try JSONEncoder().encode(["mcpUuid": mcpUuid])
            try accepted.send(req)
            let readyBody = try accepted.receive()
            accepted.disconnect()
            guard
                let ready = try? JSONDecoder().decode([String: Bool].self, from: readyBody),
                ready["ready"] == true
            else {
                logger.info("[shim] \(phase, privacy: .public) handshake reply not ready (attempt \(attempt, privacy: .public)); transient")
                return false
            }
            return true
        } catch {
            accepted.disconnect()
            logger.info("[shim] \(phase, privacy: .public) handshake I/O failed: \(String(describing: error), privacy: .public); transient")
            return nil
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
    static func probeWakeForHeal() -> WakeOutcome {
        let connection = NSXPCConnection(machServiceName: WorkerService.machServiceName)
        connection.remoteObjectInterface = NSXPCInterface(with: WorkerWakeProtocol.self)
        var replied = false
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
            proxy.wake { _ in replied = true; done.signal() }
        } else {
            done.signal()
        }
        _ = done.wait(timeout: .now() + workerWakeupTimeout)
        deliberate = true
        connection.invalidate()
        if replied { return .replied }
        if spontaneous { return .invalidated }
        return .timedOut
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
    ///   - `.replied`: the worker acked — launchd demand-launched it successfully.
    ///   - `.invalidated`: unsolicited invalidation before any reply — the Mach
    ///     port is gone (the fast wedge signal: do not wait for accept, heal now).
    ///   - `.timedOut`: wait timed out without reply or invalidation — inconclusive
    ///     (worker may still be launching; use generous accept window).
    @discardableResult
    private func sendWorkerWakeup() -> WakeOutcome {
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
                self.wakeupLock.withLock { replied = true }
                self.logger.info("[shim] worker wakeup SUCCEEDED on \(WorkerService.machServiceName, privacy: .public) (rendezvous bound=\(ready, privacy: .public))")
                done.signal()
            }
        } else {
            // Interface mismatch — should never happen (compile-time protocol).
            logger.error("[shim] worker wakeup proxy cast failed")
            done.signal()
        }

        // Bounded wait so a never-answering Mach service does not stall us. The
        // Unix handshake retry is the real correctness net, not this reply.
        let waitResult = done.wait(timeout: .now() + Self.workerWakeupTimeout)
        // Mark the teardown deliberate BEFORE invalidating so the handler
        // (which re-enters on invalidate()) classifies it as a normal teardown.
        wakeupLock.withLock { deliberateInvalidate = true }
        connection.invalidate()

        let (didReply, wasSpontaneousInvalidation) = wakeupLock.withLock { (replied, spontaneousInvalidation) }
        if didReply {
            return .replied
        } else if wasSpontaneousInvalidation {
            return .invalidated
        } else if waitResult == .timedOut {
            return .timedOut
        } else {
            // interrupted or proxy-cast-failure: treat as timedOut (inconclusive)
            return .timedOut
        }
    }

    /// Connect to `worker.accept.sock` with bounded backoff.
    /// `.connectFailed(ENOENT)` means the worker hasn't bound yet — keep
    /// retrying. Other errors abort immediately.
    ///
    /// `maxAttempts × 100 ms` is the window: `acceptGenerousAttempts` (~15 s)
    /// for the primary generous window (must exceed the documented 7–15 s cold
    /// launch) and `acceptRecoverAttempts` (~12 s) for the post-heal window.
    /// A miss after the generous window with `.status == .enabled` is the
    /// fallback wedge signal (plan §1/§2).
    private func connectAcceptWithBackoff(acceptURL: URL, maxAttempts: Int) -> MCPSocketClient? {
        let client = MCPSocketClient(socketURL: acceptURL)
        for attempt in 0..<maxAttempts {
            do {
                try client.connect()
                return client
            } catch MCPSocketChannelError.connectFailed(let e) where e == ENOENT || e == ECONNREFUSED {
                // Worker not up yet / mid-rebind — back off and retry.
                if attempt == 0 {
                    logger.info("[shim] worker not up yet; backing off (cold launch)")
                }
                usleep(Self.acceptBackoffTickMicros)  // 100 ms
                continue
            } catch {
                logger.error("[shim] accept connect fatal: \(String(describing: error), privacy: .public)")
                return nil
            }
        }
        return nil
    }

    /// Connect the relay to `<mcpUuid>.mcp.sock` with a short bounded retry
    /// (the worker binds it before replying ready, so only the settle window
    /// needs covering). ~3 s: 30 × 100 ms.
    private func connectRelayWithBackoff(client: MCPSocketClient) -> Bool {
        for _ in 0..<30 {
            do {
                try client.connect()
                return true
            } catch MCPSocketChannelError.connectFailed(let e) where e == ENOENT || e == ECONNREFUSED {
                usleep(100_000)
                continue
            } catch {
                logger.error("[shim] relay connect fatal: \(String(describing: error), privacy: .public)")
                return false
            }
        }
        return false
    }

    // MARK: - Relay → stdout pump

    /// Dedicated reader thread: drain worker frames and write each to fd 1.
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
                // Worker frames carry the response line (trailing \n rides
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
