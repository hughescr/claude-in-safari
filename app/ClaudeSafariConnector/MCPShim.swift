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

    /// Stdin framing buffer (newline-delimited, mirroring MCPServer.run()).
    private var inBuffer = Data()

    /// Bounded retry count for the Step-1 XPC-wakeup + accept handshake. Small
    /// because each attempt already absorbs a full cold-launch via
    /// `connectAcceptWithBackoff` (~30 s); the retry only defends the narrow
    /// idle-exit race where the worker exits between accept() and {ready}
    /// (plan §4c / critique H2). Each retry re-sends the XPC wakeup, so a worker
    /// that idle-exited mid-handshake is re-launched.
    static let handshakeMaxAttempts = 5

    /// Per-wakeup XPC reply timeout. The wakeup is best-effort (it only triggers
    /// the demand-launch; the real readiness signal is the Unix handshake), so a
    /// short bound keeps a wedged Mach service from stalling the relay bring-up.
    static let workerWakeupTimeout: TimeInterval = 5.0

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
        guard ensureRelayConnected() else {
            // Worker unreachable — synthesize a JSON-RPC error so the client
            // sees a response rather than hanging. Best-effort id extraction.
            sendWorkerUnavailableError(forRequestLine: line)
            return
        }
        let r = relayLock.withLock { relay }
        guard let r else {
            sendWorkerUnavailableError(forRequestLine: line)
            return
        }
        do {
            try r.send(line)
        } catch {
            logger.error("[shim] relay send failed: \(String(describing: error), privacy: .public)")
            // The relay died mid-session — the worker dropped us. Surface an
            // error for this request and tear down: a dead relay is fatal to
            // the shim's usefulness.
            sendWorkerUnavailableError(forRequestLine: line)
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

    /// Idempotently bring up the relay: connect to `worker.accept.sock`,
    /// request the `mcpUuid` session, await ready, then connect the JSON-RPC
    /// relay to `<mcpUuid>.mcp.sock`. Returns true once a live relay exists.
    private func ensureRelayConnected() -> Bool {
        relayLock.lock()
        if relayReady, relay != nil {
            relayLock.unlock()
            return true
        }
        relayLock.unlock()

        guard
            let acceptURL = MailboxLocation.acceptSocketURL(appGroupId: AppConstants.appGroupId),
            let mcpSockURL = MailboxLocation.mcpSocketURL(appGroupId: AppConstants.appGroupId, mcpUUID: mcpUuid)
        else {
            logger.error("[shim] cannot resolve App-Group socket paths; worker unreachable")
            return false
        }

        // ── Step 1: XPC wakeup + accept handshake, with bounded retry ───────
        // The worker is demand-launched (RunAtLoad=false) and idle-exits, so it
        // may be (a) not running yet, or (b) exiting between accept() and its
        // {ready} reply. Each attempt sends the XPC wakeup (re-launches a stopped
        // worker via launchd) then runs the full connect→{mcpUuid}→{ready}
        // handshake. A clean connect followed by EOF/decode-failure (the
        // idle-exit race) retries the whole unit; only after the bound exhausts
        // do we give up (plan §4c / critique H2).
        var handshakeOK = false
        handshakeLoop: for attempt in 0..<Self.handshakeMaxAttempts {
            // (Re-)trigger demand-launch. Best-effort: a failed/unreachable Mach
            // service still lets the connectAcceptWithBackoff below surface the
            // real error, and a launchd-already-running worker ignores the dup.
            sendWorkerWakeup()

            guard let accepted = connectAcceptWithBackoff(acceptURL: acceptURL) else {
                // Could not even connect the rendezvous within the backoff —
                // worker never came up. Retrying won't help; abort.
                logger.error("[shim] accept connect failed after backoff (attempt \(attempt, privacy: .public)); worker unreachable")
                return false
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
                return false
            }
        }
        guard handshakeOK else {
            logger.error("[shim] handshake did not complete after \(Self.handshakeMaxAttempts, privacy: .public) attempts; worker unreachable")
            return false
        }

        // ── Step 2: connect the JSON-RPC relay to <mcpUuid>.mcp.sock ─────────
        // The worker binds this BEFORE replying {ready}, so a short bounded
        // retry covers only the accept→bind→listen settle window.
        let r = MCPSocketClient(socketURL: mcpSockURL)
        guard connectRelayWithBackoff(client: r) else {
            logger.error("[shim] relay connect to mcp.sock failed; worker unreachable")
            return false
        }

        relayLock.lock()
        relay = r
        relayReady = true
        relayLock.unlock()

        // Spawn the relay→stdout reader thread now that the relay is live.
        startRelayReader(client: r)
        logger.info("[shim] relay established; pumping session \(self.mcpUuid, privacy: .public)")
        return true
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
    private func sendWorkerWakeup() {
        let connection = NSXPCConnection(machServiceName: WorkerService.machServiceName)
        connection.remoteObjectInterface = NSXPCInterface(with: WorkerWakeProtocol.self)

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
            self?.logger.error("[shim] worker wakeup connection INVALIDATED on \(WorkerService.machServiceName, privacy: .public) (mach-lookup denied or service absent?)")
            done.signal()
        }
        connection.resume()

        let proxy = connection.remoteObjectProxyWithErrorHandler { [weak self] error in
            self?.logger.error("[shim] worker wakeup proxy error on \(WorkerService.machServiceName, privacy: .public): \(String(describing: error), privacy: .public)")
            done.signal()
        } as? WorkerWakeProtocol

        if let proxy {
            proxy.wake { [weak self] ready in
                self?.logger.info("[shim] worker wakeup SUCCEEDED on \(WorkerService.machServiceName, privacy: .public) (rendezvous bound=\(ready, privacy: .public))")
                done.signal()
            }
        } else {
            // Interface mismatch — should never happen (compile-time protocol).
            logger.error("[shim] worker wakeup proxy cast failed")
            done.signal()
        }

        // Bounded wait so a never-answering Mach service does not stall us. The
        // Unix handshake retry is the real correctness net, not this reply.
        _ = done.wait(timeout: .now() + Self.workerWakeupTimeout)
        connection.invalidate()
    }

    /// Connect to `worker.accept.sock` with bounded backoff (~30 s total).
    /// `.connectFailed(ENOENT)` means the worker hasn't bound yet — keep
    /// retrying. Other errors abort immediately.
    private func connectAcceptWithBackoff(acceptURL: URL) -> MCPSocketClient? {
        let client = MCPSocketClient(socketURL: acceptURL)
        // ~30 s: 300 attempts × 100 ms. Bounded so a never-launching worker
        // surfaces an error rather than hanging the client forever.
        for attempt in 0..<300 {
            do {
                try client.connect()
                return client
            } catch MCPSocketChannelError.connectFailed(let e) where e == ENOENT || e == ECONNREFUSED {
                // Worker not up yet / mid-rebind — back off and retry.
                if attempt == 0 {
                    logger.info("[shim] worker not up yet; backing off (cold launch)")
                }
                usleep(100_000)  // 100 ms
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

    /// Emit a JSON-RPC error response for `requestLine` when the worker is
    /// unreachable, so the MCP client sees a response instead of hanging.
    private func sendWorkerUnavailableError(forRequestLine line: Data) {
        guard let id = Self.extractId(from: line) else {
            // A notification (no id) gets no response.
            return
        }
        let body =
            "{\"jsonrpc\":\"2.0\",\"id\":\(id),\"error\":{" +
            "\"code\":-32603,\"message\":\"Background helper unavailable. " +
            "Approve \\\"MCP Connector\\\" in System Settings → Login Items (Allow in Background).\"}}"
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
