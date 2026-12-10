import Foundation
import Darwin
import os.log

// MARK: - WorkerSessionManager
//
// Owns the demand-launched worker's accept loop and the per-`mcpUuid` session
// map (docs/TCC_RESPONSIBILITY.md §4, plan §0 + §5). The worker binds ONE
// well-known `worker.accept.sock`; each shim connection requests a session by
// sending `{ "mcpUuid": "<crockford>" }`. The manager then atomically brings
// up the §0 quartet — all four objects keyed on the SAME `mcpUuid`:
//
//   1. IPCMailbox        bound at <mcpUuid>.sock        (appex channel)
//   2. MCPSocketListener bound at <mcpUuid>.mcp.sock    (shim JSON-RPC channel)
//   3. ToolDispatcher    constructed with mcpUuid: <thatSameUuid>
//   4. MCPServer         over MailboxTransport(<mcpUuid>.mcp.sock connection)
//
// and replies `{ "ready": true }` on the accept connection (or, when it
// refuses, `{ "ready": false, "reason": … }`: it never closes a handshake
// without a reply; see `WorkerSessionReply`). The shim then
// connects its relay to <mcpUuid>.mcp.sock; the manager accepts that one
// connection and runs MCPServer.run() on a detached thread.
//
// The registry / InputEventBridge / WindowControlBridge are shared singletons
// (stateless w.r.t. routing). Everything in the quartet is PER-SESSION.
//
// ## Idle-exit (plan §5 — the heart of the demand-launch refactor)
//
// The worker is no longer resident (plist RunAtLoad=false / KeepAlive=false,
// File 1). A ref-counted idle timer arms when the LAST session drops and fires
// `onIdleExit` (production: `exit(0)`) after `idleGracePeriod` (default 5 s) if
// `sessions` is still empty. A clean `exit(0)` lets launchd reclaim the job;
// the next shim XPC wakeup demand-relaunches a fresh process that re-binds the
// rendezvous. The timer is DISARMED whenever a new session inserts during the
// grace window. The exit action and the timer are init parameters so idle-exit
// is unit-testable with no wall-clock waiting: inject a flag-flipping
// `onIdleExit` and an `idleScheduler` the test fires by hand, while production
// uses real `exit(0)` and `asyncAfter` on a private serial queue.
// The grace interacts intentionally with the per-session 10 s relay-accept
// bound: a half-built session keeps `sessions` non-empty up to 10 s, correctly
// deferring idle-exit until that session completes or times out.
//
// This file is the worker side only. The stdio shim that connects here lives in
// `MCPShim.swift`; the SMAppService registration that launches the worker lives
// in `WorkerService.swift`; the MachServices XPC wakeup seam that triggers the
// demand-launch lives in `WorkerXPCListener.swift`.

// MARK: - Accept-listener control frames

/// Shim → worker request on the accept connection: which `mcpUuid` to host.
/// Sent as a fragmented message like everything on hop 4 (`MCPShim`).
struct WorkerSessionRequest: Codable {
    let mcpUuid: String
}

/// Worker → shim reply on the accept connection. This build ALWAYS replies
/// to a request it has read: `{"ready": true}` once the quartet is up, or
/// `{"ready": false, "reason": …}` when it refuses. The shim relies on that:
/// handshakes that keep closing without any reply for longer than an older
/// worker's idle grace (`MCPShim.silentCloseOutdatedAfter`) can only be a
/// pre-fragment worker, which refuses the fragment-framed request silently.
struct WorkerSessionReply: Codable {
    let ready: Bool
    /// Why the session was refused (`ready == false` only). For logs.
    var reason: String?

    static let accepted = WorkerSessionReply(ready: true, reason: nil)
    static func refused(_ reason: String) -> WorkerSessionReply { WorkerSessionReply(ready: false, reason: reason) }

    /// The wire bytes for this reply. Sorted keys make them deterministic: a
    /// plain `JSONEncoder` orders keys per process, so anything comparing raw
    /// reply bytes would flake. Every reply goes through here.
    func encodedForWire() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(self)
    }
}

// MARK: - SessionHandle

/// Per-session resources. Owns its four paths and tears them down on its own
/// EOF/fault — NOT routed through the process-global `MCPServerCleanup` (whose
/// single `strdup` pair is for the direct-stdio path). Crash-safety for
/// orphaned session sockets is the startup reaper's job (plan §9).
private final class SessionHandle {
    let mcpUuid: String
    let mailbox: IPCMailbox
    let mcpListener: MCPSocketListener
    // dispatcher + server are retained for the session lifetime via the
    // detached run thread's closure; not referenced after construction here.

    init(mcpUuid: String, mailbox: IPCMailbox, mcpListener: MCPSocketListener) {
        self.mcpUuid = mcpUuid
        self.mailbox = mailbox
        self.mcpListener = mcpListener
    }

    /// Tear down ONLY this session. Stops the appex mailbox (unlinks
    /// `<uuid>.sock` + leaves `.sock.lock` per IPCMailbox policy) and stops the
    /// `.mcp.sock` listener (unlinks it, releases its flock). The startup
    /// reaper sweeps any straggler `.lock` files on the next worker launch.
    func teardown() {
        mailbox.stop()
        mcpListener.stop()
    }

    #if DEBUG
    /// A sentinel handle for the WorkerSessionManager idle-exit test seam. Holds
    /// UNBOUND mailbox/listener objects (constructed from a placeholder URL, never
    /// `start()`ed), so it occupies a `sessions[mcpUuid]` slot for the
    /// insert/disarm + drop/arm transitions without binding any socket.
    /// `testHookDropSession` removes it directly from the map without calling
    /// `teardown()`; `testHookEndSession` goes through the production
    /// `removeAndTeardown`, which calls `teardown()` — the unbound mailbox and
    /// listener were never started, so their `stop()`s are no-ops.
    static func testSentinel(mcpUuid: String) -> SessionHandle {
        let placeholder = URL(fileURLWithPath: "/dev/null/csc-test-sentinel-\(mcpUuid).sock")
        return SessionHandle(
            mcpUuid: mcpUuid,
            mailbox: IPCMailbox(socketURL: placeholder),
            mcpListener: MCPSocketListener(
                socketURL: placeholder,
                logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "Sentinel")
            )
        )
    }
    #endif
}

// MARK: - WorkerSessionManager

final class WorkerSessionManager: @unchecked Sendable {
    private let registry: ToolRegistry
    private let inputBridge: InputEventBridge
    private let windowBridge: WindowControlBridge
    private let mailboxesDir: URL
    private let logger: Logger

    /// Live sessions keyed by `mcpUuid`, guarded by `sessionsLock`.
    private var sessions: [String: SessionHandle] = [:]
    private let sessionsLock = NSLock()

    /// Listener identity is also the loop's stop token, guarded by acceptLock.
    private var acceptListener: MCPSocketListener?
    private let acceptLock = NSLock()
    /// Poll slice of the rendezvous listener: how long `stopAcceptLoop()` can
    /// go unnoticed by a parked `accept`. Production 1 s; tests shrink it so a
    /// real bound loop stops without waiting out a slice.
    private let acceptPollSliceMilliseconds: Int32
    private let acceptConnection: (MCPSocketListener) throws -> MCPSocketConnection
    private let onAcceptFailure: () -> Void
    /// Backoff sleeper for transient accept errors. Injectable so tests record
    /// the delay sequence instead of waiting it out in real time.
    private let acceptRetrySleep: (TimeInterval) -> Void
    private let acceptLoopFinished = DispatchGroup()

    // ── Idle-exit state (plan §5) ────────────────────────────────────────────
    /// Pending idle-exit timer; armed when `sessions` empties, cancelled when a
    /// new session inserts. Mutated only under `sessionsLock`.
    private var idleWorkItem: DispatchWorkItem?
    /// One-way latch, set under `sessionsLock` in the same critical section that
    /// observes `sessions` empty and commits to idle-exit. Once set the process
    /// is going to exit, so session admission (`admitSession`) refuses: the
    /// check and the insert share the lock, hence no session can be admitted
    /// after the exit decision, however long `onIdleExit` blocks (it cancels the
    /// startup sweep and waits for its in-flight entry). Never cleared.
    private var shuttingDown = false
    /// Runs a one-shot work item after a delay. Production: `asyncAfter` on a
    /// dedicated serial queue (off the accept threads). Tests inject a fake they
    /// fire by hand, so idle-exit is exercised with zero wall-clock waiting.
    private let idleScheduler: IdleScheduler
    /// Grace period after the last session drops before exiting. Init param so
    /// tests can shrink it; production default `defaultIdleGracePeriod`.
    private let idleGracePeriod: TimeInterval
    /// Production idle grace (5 s). The shim's older-worker floor
    /// (`MCPShim.silentCloseOutdatedAfter`) is derived from it.
    static let defaultIdleGracePeriod: TimeInterval = 5.0
    /// What to do when idle-exit fires. Init param so tests inject a flag-flipper
    /// instead of killing the XCTest host; production default `exit(0)`.
    private let onIdleExit: () -> Void
    /// Optional veto predicate for idle-exit. Returning `false` suppresses the
    /// exit (re-arms the timer instead) so the worker stays alive while the UI
    /// window is open. Called OFF the main thread; must NOT block.
    ///
    /// Production wiring: `runWorkerMode` injects a closure that reads the
    /// `AppDelegate.window` flag via a thread-safe atomic. Tests that exercise
    /// the window-open veto inject a closure that returns a test-controlled
    /// `Bool`.
    ///
    /// Default (`nil`): idle-exit always fires when `sessions` is empty —
    /// preserves prior behavior for every existing test.
    private let mayIdleExit: (() -> Bool)?
    /// Runs once a live session has been removed and torn down, with its
    /// `mcpUuid`. Production default marks the session ended and deletes its
    /// saved page reads (`SavedOutputStore.deleteFiles(forSession:)` for every
    /// session-scoped kind); tests inject a recorder.
    private let onSessionEnded: (String) -> Void
    /// Monotonic nanoseconds for the legacy notice's bounded relay read
    /// (`readFirstLegacyRequest`). Injectable so tests drive its deadline
    /// without waiting.
    private let legacyNoticeClock: () -> UInt64

    /// Production `onSessionEnded` (also called by the `--mcp-stdio` exit
    /// path): for every session-scoped kind, mark the session ended — so a
    /// tool call still in flight can no longer save — and delete its files.
    static let deleteSessionScopedFiles: (String) -> Void = { mcpUuid in
        for policy in SavedOutputPolicy.sessionScopedKinds {
            SavedOutputStore(policy: policy).deleteFiles(forSession: mcpUuid)
        }
    }

    init(
        registry: ToolRegistry,
        inputBridge: InputEventBridge,
        windowBridge: WindowControlBridge,
        mailboxesDir: URL,
        logger: Logger,
        idleGracePeriod: TimeInterval = WorkerSessionManager.defaultIdleGracePeriod,
        onIdleExit: @escaping () -> Void = { exit(0) },
        mayIdleExit: (() -> Bool)? = nil,
        idleScheduler: @escaping IdleScheduler = WorkerSessionManager.dispatchQueueIdleScheduler(),
        acceptPollSliceMilliseconds: Int32 = 1000,
        acceptConnection: @escaping (MCPSocketListener) throws -> MCPSocketConnection = {
            try $0.accept(timeoutSeconds: 1)
        },
        onAcceptFailure: @escaping () -> Void = { exit(EXIT_FAILURE) },
        acceptRetrySleep: @escaping (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
        onSessionEnded: @escaping (String) -> Void = WorkerSessionManager.deleteSessionScopedFiles,
        legacyNoticeClock: @escaping () -> UInt64 = MCPSocketFrameIO.monotonicNanos
    ) {
        self.legacyNoticeClock = legacyNoticeClock
        self.acceptRetrySleep = acceptRetrySleep
        self.onSessionEnded = onSessionEnded
        self.registry = registry
        self.inputBridge = inputBridge
        self.windowBridge = windowBridge
        self.mailboxesDir = mailboxesDir
        self.logger = logger
        self.idleGracePeriod = idleGracePeriod
        self.onIdleExit = onIdleExit
        self.mayIdleExit = mayIdleExit
        self.idleScheduler = idleScheduler
        self.acceptPollSliceMilliseconds = acceptPollSliceMilliseconds
        self.acceptConnection = acceptConnection
        self.onAcceptFailure = onAcceptFailure
    }

    /// Schedules `work` to run once, `delay` seconds from now. The returned
    /// item may be cancelled via `DispatchWorkItem.cancel()` before it runs.
    typealias IdleScheduler = (_ delay: TimeInterval, _ work: DispatchWorkItem) -> Void

    /// Production scheduler: `asyncAfter` on its own serial queue so the idle
    /// timer never runs on (or blocks) an accept thread.
    static func dispatchQueueIdleScheduler() -> IdleScheduler {
        let queue = DispatchQueue(label: "com.rungie.claude-in-safari.worker.idle")
        return { delay, work in
            queue.asyncAfter(deadline: .now() + delay, execute: work)
        }
    }

    /// Readiness acknowledged by WorkerXPCListener. A bound socket alone is
    /// insufficient: the loop must still own it and be accepting/retrying, and
    /// the worker must not have committed to idle-exit (a process that is about
    /// to exit must not tell the shim the rendezvous is up).
    var isAcceptListenerBound: Bool {
        acceptLock.withLock { acceptListener != nil } && !isShuttingDown
    }

    /// Bind the accept listener and run its accept loop on a detached thread.
    /// Throws synchronously if the bind fails (so the caller can exit).
    func startAcceptLoop(acceptURL: URL) throws {
        try acceptLock.withLock {
            guard acceptListener == nil else { return }
            let listener = MCPSocketListener(
                socketURL: acceptURL,
                logger: Logger(subsystem: "com.rungie.claude-in-safari", category: "WorkerAccept"),
                pollSliceMilliseconds: acceptPollSliceMilliseconds
            )
            try listener.start()
            acceptListener = listener
            acceptLoopFinished.enter()
            Thread.detachNewThread { [self] in
                defer { acceptLoopFinished.leave() }
                acceptLoop(listener: listener)
            }
        }
    }

    /// Explicit stop token: clear readiness before closing the socket. The
    /// finite accept poll also bounds stop detection if close doesn't wake it.
    func stopAcceptLoop() {
        acceptLock.withLock {
            let listener = acceptListener
            acceptListener = nil
            listener?.stop()
        }
    }

    private func ownsAcceptListener(_ listener: MCPSocketListener) -> Bool {
        acceptLock.withLock { acceptListener === listener }
    }

    #if DEBUG
    /// Notify tests without blocking a high-QoS XCTest thread on the default-
    /// QoS production accept thread. Production thread scheduling is unchanged.
    func testHookNotifyAcceptLoopExit(_ done: @escaping () -> Void) {
        acceptLoopFinished.notify(queue: .global(qos: .userInteractive), execute: done)
    }
    #endif

    /// Read the `{mcpUuid}` request, bring up the quartet, reply `{ready:true}`,
    /// then close the accept connection (its job is done; the JSON-RPC relay
    /// rides the separate `<mcpUuid>.mcp.sock`).
    private func handleAcceptConnection(_ conn: MCPSocketConnection) {
        defer { conn.close() }

        let requestBody: Data
        do {
            requestBody = try conn.receive()
        } catch MCPSocketChannelError.notFragment(let raw) {
            // A pre-fragment shim (started before the app was updated).
            answerOlderShim(conn, rawRequest: raw)
            return
        } catch {
            logger.error("[worker] accept-conn read failed: \(String(describing: error), privacy: .public)")
            return
        }

        // From here on every refusal is SAID (`refuse`), never a silent close:
        // the shim reads a silent close as "older worker" (WorkerSessionReply).
        guard let request = try? JSONDecoder().decode(WorkerSessionRequest.self, from: requestBody) else {
            logger.error("[worker] malformed session request; rejecting")
            refuse(conn, "malformed_request")
            return
        }
        let mcpUuid = request.mcpUuid

        // The worker has committed to idle-exit: refuse before binding anything.
        // The shim treats the refusal as the idle-exit race: re-wake (launchd
        // relaunches the exited worker) and retry the handshake.
        if isShuttingDown {
            logger.info("[worker] shutting down; refusing session \(mcpUuid, privacy: .public)")
            refuse(conn, "shutting_down")
            return
        }

        // Crockford-validate via the canonical resolvers: a bad uuid yields
        // nil socket URLs and we reject without binding anything.
        guard
            let sockURL = MailboxLocation.socketURL(appGroupId: AppConstants.appGroupId, mcpUUID: mcpUuid),
            let mcpSockURL = MailboxLocation.mcpSocketURL(appGroupId: AppConstants.appGroupId, mcpUUID: mcpUuid)
        else {
            logger.error("[worker] invalid mcpUuid in session request; rejecting")
            refuse(conn, "invalid_mcp_uuid")
            return
        }

        // Idempotency: if a session for this uuid already exists (a shim
        // reconnect before teardown completed), reject this duplicate rather
        // than double-bind. The shim treats the refusal as a retry.
        let isDuplicate: Bool = sessionsLock.withLock { sessions[mcpUuid] != nil }
        if isDuplicate {
            logger.error("[worker] session already live for \(mcpUuid, privacy: .public); rejecting duplicate")
            refuse(conn, "duplicate_session")
            return
        }

        // ── Bring up the §0 quartet, all keyed on the SAME mcpUuid ──────────
        // 1. appex mailbox at <mcpUuid>.sock
        let mailbox = IPCMailbox(socketURL: sockURL)
        do {
            try mailbox.start()
        } catch {
            logger.error("[worker] mailbox.start() failed for \(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)")
            refuse(conn, "mailbox_unavailable")
            return
        }

        // 2. shim JSON-RPC listener at <mcpUuid>.mcp.sock — bound BEFORE we
        //    reply {ready:true} so the shim's connect cannot race an
        //    unbound socket.
        let mcpListener = MCPSocketListener(
            socketURL: mcpSockURL,
            logger: Logger(subsystem: "com.rungie.claude-in-safari", category: "WorkerMcpChannel")
        )
        do {
            try mcpListener.start(backlog: 1)   // exactly one shim relay per session
        } catch {
            logger.error("[worker] mcp listener bind failed for \(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)")
            mailbox.stop()
            refuse(conn, "channel_unavailable")
            return
        }

        let handle = SessionHandle(mcpUuid: mcpUuid, mailbox: mailbox, mcpListener: mcpListener)
        // Insert AND disarm any pending idle-exit atomically under the lock: a
        // new session means the worker is no longer idle, so cancel the timer
        // armed by a prior last-session drop (plan §5). The same critical
        // section checks `shuttingDown`: if idle-exit committed first, this
        // session is refused (resources torn down, a refusal sent, accept
        // connection closed by the defer above) and the shim retries.
        guard admitSession(handle) else {
            logger.info("[worker] shutting down; refusing session \(mcpUuid, privacy: .public) at admission")
            handle.teardown()
            refuse(conn, "shutting_down")
            return
        }

        // Reply {ready:true} on the accept connection.
        do {
            try conn.send(try WorkerSessionReply.accepted.encodedForWire())
        } catch {
            logger.error("[worker] failed to send ready for \(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)")
            removeAndTeardown(mcpUuid: mcpUuid, sessionRan: false)
            return
        }

        logger.info("[worker] session \(mcpUuid, privacy: .public) ready; awaiting relay connection")

        // ── Accept the shim's JSON-RPC relay on <mcpUuid>.mcp.sock ──────────
        // The shim connects immediately after reading {ready:true}, so this
        // normally returns at once. But it is BOUNDED (not a forever-block): if
        // the shim dies between reading {ready} and connecting, or its relay
        // backoff (MCPShim.connectRelayWithBackoff, ~3 s) gives up, an unbounded
        // accept() would leak this detached thread plus the bound `.mcp.sock`
        // listener fd, its flock, and the on-disk socket — the session would
        // count as non-empty forever, so the worker would never idle-exit and
        // reclaim them. Bounding the accept caps that leak: a dead/slow shim
        // tears down its session, sessions drain, and the worker idle-exits.
        // 10 s sits comfortably above the shim's ~3 s relay backoff, so the
        // happy path is never affected; on timeout we tear the session down. We
        // are already on a detached thread, so blocking up to the timeout is
        // fine — one thread per session.
        //
        // INTERACTION WITH IDLE-EXIT (plan §5, M3): this 10 s relay-accept bound
        // intentionally dominates the 5 s idle grace. A half-built session is
        // already in `sessions` (inserted above before {ready}), so it keeps the
        // map non-empty for up to 10 s — correctly DEFERRING idle-exit until the
        // session either completes (relay connects, runs, then drains) or times
        // out here (removeAndTeardown arms the timer on the now-empty map). The
        // worker never idle-exits out from under a session that is still settling.
        let relayConn: MCPSocketConnection
        do {
            relayConn = try mcpListener.accept(timeoutSeconds: 10)
        } catch MCPSocketChannelError.timeout {
            logger.error("[worker] relay accept timed out for \(mcpUuid, privacy: .public); tearing down orphaned session")
            removeAndTeardown(mcpUuid: mcpUuid, sessionRan: false)
            return
        } catch {
            logger.error("[worker] relay accept failed for \(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)")
            removeAndTeardown(mcpUuid: mcpUuid, sessionRan: false)
            return
        }

        runSession(handle: handle, relayConn: relayConn)
    }

    /// Say why a session request was refused (a fragmented
    /// `{"ready": false, "reason": …}`), best effort.
    private func refuse(_ conn: MCPSocketConnection, _ reason: String) {
        do {
            try conn.send(try WorkerSessionReply.refused(reason).encodedForWire())
        } catch {
            logger.error("[worker] could not send refusal (\(reason, privacy: .public)): \(String(describing: error), privacy: .public)")
        }
    }

    // MARK: - Older shim (pre-fragment build)

    /// How long the legacy notice waits for an older shim's relay connection.
    static let legacyRelayAcceptTimeout: TimeInterval = 10

    /// How long, in total, the legacy notice waits on the relay for the older
    /// shim's first request, across every notification it skips.
    static let legacyRequestReadTimeout: TimeInterval = 10

    /// Most notification frames (no `id`) skipped while waiting for the
    /// older shim's first request.
    static let legacyMaxSkippedNotifications = 8

    /// An older shim (started before the app was updated) sent its session
    /// request as a raw, unfragmented frame. It cannot be served, and left
    /// alone it retries the handshake for its whole 50 s budget on every
    /// request. Instead, speak its old protocol just long enough to fail fast
    /// with the remedy: reply `{"ready": true}` raw; accept its relay on
    /// `<mcpUuid>.mcp.sock`; skip the notifications it relays first (a fresh
    /// older shim connects its relay lazily on `notifications/initialized`),
    /// answer its first request (a line with an `id`) with a JSON-RPC error
    /// keyed to that id saying to restart the MCP client; close. The older
    /// shim writes that error to its client, then exits on the EOF, so the
    /// client's restart runs this build. The relay read is bounded
    /// (`legacyRequestReadTimeout` in total, `legacyMaxSkippedNotifications`
    /// notifications); on any failure the relay is closed unanswered and the
    /// older shim exits on the EOF. Nothing else is bound (no mailbox, no
    /// session), a uuid with a live session is left alone, and on every exit
    /// path the idle-exit timer is re-armed (if no session is live), so a
    /// worker that only ever answered older shims still exits.
    ///
    /// The relay socket is `<mailboxesDir>/<mcpUuid>.mcp.sock`; in production
    /// `mailboxesDir` is the App-Group mailboxes directory, so that is the
    /// path `MailboxLocation.mcpSocketURL` resolves (and tests can drive this
    /// path in a temp directory).
    private func answerOlderShim(_ conn: MCPSocketConnection, rawRequest: Data) {
        defer { rearmIdleExitIfNeeded() }
        guard
            let request = try? JSONDecoder().decode(WorkerSessionRequest.self, from: rawRequest),
            CrockfordId.isValid(request.mcpUuid),
            !sessionsLock.withLock({ sessions[request.mcpUuid] != nil })
        else {
            logger.error("[worker] unframed session request that is not a usable legacy request; closing")
            return
        }
        logger.error("[worker] shim for \(request.mcpUuid, privacy: .public) is an older build; sending the restart notice")
        let listener = MCPSocketListener(
            socketURL: mailboxesDir.appendingPathComponent("\(request.mcpUuid).mcp.sock"),
            logger: Logger(subsystem: "com.rungie.claude-in-safari", category: "WorkerLegacyNotice")
        )
        do {
            try listener.start(backlog: 1)
            defer { listener.stop() }
            try conn.sendUnfragmentedToOlderPeer(Data(#"{"ready":true}"#.utf8))
            conn.close()
            let relay = try listener.accept(timeoutSeconds: Self.legacyRelayAcceptTimeout)
            defer { relay.close() }
            guard let requestLine = try readFirstLegacyRequest(relay) else {
                logger.error("[worker] older shim \(request.mcpUuid, privacy: .public) sent only notifications; closing without the notice")
                return
            }
            try relay.sendUnfragmentedToOlderPeer(Self.olderShimNotice(requestLine: requestLine))
        } catch {
            logger.error("[worker] legacy notice for \(request.mcpUuid, privacy: .public) failed: \(String(describing: error), privacy: .public)")
        }
    }

    /// The older shim's first request line on `relay`, skipping at most
    /// `legacyMaxSkippedNotifications` frames that carry no `id`, all within
    /// one `legacyRequestReadTimeout` deadline (on `legacyNoticeClock`).
    /// nil when only notifications came (or a fragment, which an older shim
    /// never sends). Throws `.timeout` when the deadline passes first.
    private func readFirstLegacyRequest(_ relay: MCPSocketConnection) throws -> Data? {
        let window = UInt64(Self.legacyRequestReadTimeout * 1_000_000_000)
        let (deadline, overflow) = legacyNoticeClock().addingReportingOverflow(window)
        for _ in 0...Self.legacyMaxSkippedNotifications {
            let line: Data
            do {
                _ = try relay.receive(deadlineNanos: overflow ? UInt64.max : deadline, clock: legacyNoticeClock)
                return nil
            } catch MCPSocketChannelError.notFragment(let raw) {
                line = raw
            }
            if Self.jsonRPCId(in: line) != nil { return line }
        }
        return nil
    }

    /// The `id` of a JSON-RPC line (a string or a number), nil for a
    /// notification or a line that is not a JSON object.
    private static func jsonRPCId(in line: Data) -> Any? {
        guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              let id = object["id"], id is String || id is NSNumber else { return nil }
        return id
    }

    /// The JSON-RPC error line an older shim relays to its client, keyed to
    /// the request's `id` (`null` when there is none).
    static func olderShimNotice(requestLine: Data) -> Data {
        let notice: [String: Any] = [
            "jsonrpc": "2.0",
            "id": jsonRPCId(in: requestLine) ?? NSNull(),
            "error": [
                "code": -32603,
                "message": "MCP Connector was updated, but this MCP server process is still the older version. "
                    + "Restart Claude Code (or Claude Desktop) to pick up the new MCP server."
            ] as [String: Any]
        ]
        let body = (try? JSONSerialization.data(withJSONObject: notice, options: [.sortedKeys])) ?? Data()
        return body + Data("\n".utf8)
    }

    /// Construct the dispatcher + server for the session and drive
    /// `MCPServer.run()` to completion (blocks on this thread). On return
    /// (EOF/fault) tear down the session; the worker process stays alive.
    private func runSession(handle: SessionHandle, relayConn: MCPSocketConnection) {
        let mcpUuid = handle.mcpUuid

        // 3. dispatcher keyed on the SAME mcpUuid (load-bearing: appex routes
        //    responses to <mcpUuid>.sock and the dispatcher hard-rejects a
        //    mismatched mcpUuid).
        let dispatcher = ToolDispatcher(
            mailbox: handle.mailbox,
            registry: registry,
            inputBridge: inputBridge,
            windowBridge: windowBridge,
            mcpUuid: mcpUuid
        )

        // 4. MCPServer over the mailbox transport.
        let transport = MailboxTransport(connection: relayConn)
        let server = MCPServer(registry: registry, dispatcher: dispatcher, transport: transport)

        // Per-session (NOT fatal) write-fault handling: closing the relay makes
        // the next transport.read() return EOF, unwinding run() — the worker
        // process is untouched.
        server.onWriteFault = { [weak self] _ in
            self?.logger.error("[worker] session \(mcpUuid, privacy: .public) write fault; tearing down session")
            relayConn.close()
        }

        logger.info("[worker] session \(mcpUuid, privacy: .public) MCPServer running")

        // Blocks until relay EOF / fault. extractLines/overflow guards inside
        // run() are untouched; the overflow guard breaks the loop (not exit)
        // because onWriteFault is set.
        server.run()

        // EOF teardown — close the relay and unlink this session's sockets. If
        // this was the last live session, removeAndTeardown arms the idle-exit
        // timer (plan §5): the worker stays alive for the grace period to serve
        // any imminent reconnect, then exit(0)s for launchd to reclaim.
        relayConn.close()
        removeAndTeardown(mcpUuid: mcpUuid, sessionRan: true)
        logger.info("[worker] session \(mcpUuid, privacy: .public) ended; worker alive pending idle-exit")
    }

    /// Remove a session from the map and tear down its resources. Idempotent.
    /// When this drains the LAST session, arm the idle-exit timer (plan §5) so
    /// the demand-launched worker exits cleanly and launchd reclaims it.
    ///
    /// `sessionRan` is true only from `runSession` (the session's MCPServer
    /// ran): only then does the session also get `onSessionEnded` (marked
    /// ended, so it can never save again, and its saved files deleted), after
    /// its sockets are gone. A session torn down before it ran (the {ready}
    /// reply or the relay accept failed) wrote nothing, and the shim keeps
    /// one `mcpUuid` for its whole life and retries the handshake with it, so
    /// marking it ended would refuse every save of the retried, live session.
    private func removeAndTeardown(mcpUuid: String, sessionRan: Bool) {
        let handle: SessionHandle? = sessionsLock.withLock {
            let h = sessions[mcpUuid]
            sessions[mcpUuid] = nil
            if sessions.isEmpty { armIdleExitLocked() }
            return h
        }
        guard let handle else { return }
        handle.teardown()
        if sessionRan { onSessionEnded(mcpUuid) }
    }

    /// Arm (or re-arm) the idle-exit timer. CALLER MUST HOLD `sessionsLock`.
    /// After `idleGracePeriod`, if `sessions` is STILL empty AND `mayIdleExit`
    /// returns `true` (or is nil), fire `onIdleExit` (production `exit(0)`;
    /// launchd re-launches on the next XPC wakeup, and a fresh process re-binds
    /// the rendezvous). The re-check under the lock closes the race where a
    /// session inserted during the grace window without cancelling cleanly.
    ///
    /// If `mayIdleExit` returns `false` (the UI window is open), the timer is
    /// re-armed so the worker still exits eventually once the window closes and
    /// the AppDelegate calls `rearmIdleExitIfNeeded()`.
    ///
    /// The exit decision is made under `sessionsLock`: the timer re-checks that
    /// `sessions` is empty and latches `shuttingDown` in ONE critical section, and
    /// `admitSession` checks the latch and inserts in one critical section. So a
    /// session is either in the map when the decision is made (no exit) or is
    /// refused afterwards, and `onIdleExit` may block (it cancels the startup
    /// sweep and waits for its in-flight entry) with no admission window.
    ///
    /// Committing also stops advertising readiness at once (`stopAcceptLoop`,
    /// before `onIdleExit` can block): the XPC wake reports bound=false and the
    /// rendezvous stops accepting, so a shim that arrives after the commit sees
    /// `.repliedUnbound` and a refused connect rather than a handshake into EOF.
    ///
    /// What remains is the accept→insert gap on the OTHER side of the latch: a
    /// connection accepted before the latch whose quartet is still being built
    /// is refused at `admitSession` (resources torn down, a `shutting_down`
    /// refusal sent), and one already in flight is refused up front. Either
    /// way the shim sees a refusal (or, if `exit` wins the race, an EOF or
    /// reset) before {ready}, which MCPShim treats as a transient pre-ready
    /// refusal: it re-sends the XPC wakeup, so launchd relaunches the worker,
    /// and repeats the handshake under an exponential back-off bounded by the
    /// call deadline (`MCPShim.driveHandshake`, plan §4c).
    private func armIdleExitLocked() {
        idleWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let stillEmpty = self.sessionsLock.withLock { self.sessions.isEmpty && !self.shuttingDown }
            guard stillEmpty else { return }
            // Check the UI-window veto (never on main thread — the predicate
            // reads an atomic flag maintained by AppDelegate).
            if let veto = self.mayIdleExit, !veto() {
                // UI window is open — re-arm so we try again after another grace
                // period. The AppDelegate also calls rearmIdleExitIfNeeded() when
                // the window closes, which covers the window-close→no-sessions path
                // without waiting for this secondary arm to fire.
                self.logger.info("[worker] idle timer fired but UI window open; re-arming")
                self.sessionsLock.withLock { self.armIdleExitLocked() }
                return
            }
            // Commit. The veto above ran outside the lock, so a session may have
            // been admitted since the check; re-verify and latch atomically.
            let committed = self.sessionsLock.withLock { () -> Bool in
                guard self.sessions.isEmpty, !self.shuttingDown else { return false }
                self.shuttingDown = true
                return true
            }
            guard committed else { return }
            // Stop advertising readiness BEFORE `onIdleExit` can block (it
            // cancels the startup sweep and waits for its in-flight entry): the
            // wake reply now says bound=false and new connects to the
            // rendezvous fail fast, so a racing shim backs off and waits for the
            // relaunch instead of handshaking into EOF. `stopAcceptLoop` clears
            // the ownership token first, so the accept loop ends as a requested
            // stop, never as the fatal "unexpected" exit.
            self.stopAcceptLoop()
            self.logger.info("[worker] idle \(self.idleGracePeriod, privacy: .public)s; exiting for launchd re-launch")
            self.onIdleExit()
        }
        idleWorkItem = item
        idleScheduler(idleGracePeriod, item)
    }

    private var isShuttingDown: Bool {
        sessionsLock.withLock { shuttingDown }
    }

    /// Admission gate: insert `handle` and disarm any pending idle-exit unless
    /// idle-exit has already committed. Returns false (nothing inserted) when
    /// the worker is shutting down; the caller refuses the session.
    private func admitSession(_ handle: SessionHandle) -> Bool {
        sessionsLock.withLock {
            guard !shuttingDown else { return false }
            sessions[handle.mcpUuid] = handle
            admittedSessionIds.insert(handle.mcpUuid)
            idleWorkItem?.cancel()
            idleWorkItem = nil
            return true
        }
    }

    /// Every `mcpUuid` this worker process has ever admitted (live or ended),
    /// guarded by `sessionsLock`. One short string per session over the
    /// process's life, so it stays small.
    private var admittedSessionIds = Set<String>()

    /// True iff this worker process has admitted a session for `mcpUuid` at
    /// any point (it may since have ended). The startup sweep of saved files
    /// skips such sessions' files whatever their modification dates. Safe from
    /// any thread.
    func hasAdmittedSession(_ mcpUuid: String) -> Bool {
        sessionsLock.withLock { admittedSessionIds.contains(mcpUuid) }
    }

    /// Re-arm the idle-exit timer if sessions are empty. Called by the
    /// AppDelegate when the UI window closes, so the worker exits promptly
    /// once there are no open sessions AND no open window.
    ///
    /// No-op if sessions are non-empty (idle-exit will arm when the last
    /// session drops via `removeAndTeardown`).
    func rearmIdleExitIfNeeded() {
        sessionsLock.withLock {
            if sessions.isEmpty {
                armIdleExitLocked()
            }
        }
    }

    // MARK: - Test seam (idle-exit transitions)
    //
    // The idle-exit arm/disarm logic (`armIdleExitLocked`, the
    // insert-under-lock disarm) is normally driven only through the full
    // App-Group socket quartet in `handleAcceptConnection` / `removeAndTeardown`,
    // which a unit test cannot stand up (the worker resolves `<uuid>.sock` /
    // `<uuid>.mcp.sock` through the real App-Group container, not a tmp dir, and
    // the test host has no App-Group entitlement). These seams reproduce the
    // EXACT session-map transitions — a `mcpUuid` insert disarms any pending
    // timer; the matching drop re-arms it when the map empties — using a sentinel
    // handle, so idle-exit is deterministically testable against the production
    // `armIdleExitLocked` (plan §5 / File 10, critique H3). Not used in
    // production; only `@testable` callers reach them.
    #if DEBUG
    /// Simulate a session admission through the production `admitSession` gate
    /// (insert + disarm under the lock, refused once idle-exit committed). Uses
    /// a sentinel handle so no sockets are bound. Returns whether it was admitted.
    @discardableResult
    func testHookInsertSession(mcpUuid: String) -> Bool {
        admitSession(SessionHandle.testSentinel(mcpUuid: mcpUuid))
    }

    /// Whether idle-exit has committed (the `shuttingDown` latch).
    var testHookIsShuttingDown: Bool { isShuttingDown }

    /// Number of live sessions in the map.
    var testHookSessionCount: Int { sessionsLock.withLock { sessions.count } }

    /// Simulate a session drop (mirrors `removeAndTeardown`'s arm-on-empty),
    /// without the real teardown (the sentinel owns no resources).
    func testHookDropSession(mcpUuid: String) {
        sessionsLock.withLock {
            sessions[mcpUuid] = nil
            if sessions.isEmpty { armIdleExitLocked() }
        }
    }

    /// End a session through the production `removeAndTeardown` path (the
    /// sentinel's mailbox/listener were never started, so their `stop()`s are
    /// no-ops), including `onSessionEnded`.
    func testHookEndSession(mcpUuid: String) {
        removeAndTeardown(mcpUuid: mcpUuid, sessionRan: true)
    }

    /// Tear a session down through the production `removeAndTeardown` path
    /// the way a failed {ready} reply or relay accept does: before it ran, so
    /// without `onSessionEnded`.
    func testHookAbortSessionBeforeRun(mcpUuid: String) {
        removeAndTeardown(mcpUuid: mcpUuid, sessionRan: false)
    }
    #endif
}

// MARK: - Accept-loop resilience

private extension WorkerSessionManager {
    /// Resource pressure must not strand a bound-but-unserviced rendezvous.
    /// Retry with bounded backoff and at most one error log per five seconds.
    func acceptLoop(listener: MCPSocketListener) {
        var retryDelay: TimeInterval = 0.1
        var nextErrorLog = DispatchTime.now().uptimeNanoseconds
        var failure: Error?
        defer { acceptLoopEnded(listener: listener, failure: failure) }
        while ownsAcceptListener(listener) {
            do {
                let conn = try acceptConnection(listener)
                retryDelay = 0.1
                guard ownsAcceptListener(listener) else {
                    conn.close()
                    return
                }
                Thread.detachNewThread { [weak self] in
                    self?.handleAcceptConnection(conn)
                }
            } catch {
                guard ownsAcceptListener(listener) else { return }
                if (error as? MCPSocketChannelError) == .timeout { continue }
                guard case let MCPSocketChannelError.io(code) = error,
                      code != EBADF, code != EINVAL, code != ENOTSOCK else {
                    failure = error
                    return
                }
                let now = DispatchTime.now().uptimeNanoseconds
                if now >= nextErrorLog {
                    logger.error("[worker] accept failed errno=\(code, privacy: .public); retrying in \(retryDelay, privacy: .public)s (errors limited to one per 5s)")
                    nextErrorLog = now + 5_000_000_000
                }
                acceptRetrySleep(retryDelay)
                retryDelay = min(retryDelay * 2, 1)
            }
        }
    }

    func acceptLoopEnded(listener: MCPSocketListener, failure: Error?) {
        let unexpected = acceptLock.withLock {
            guard acceptListener === listener else { return false }
            acceptListener = nil
            listener.stop()
            return true
        }
        guard unexpected else { return }
        // An invalid/closed listener without our stop token indicates broken
        // lifecycle state, not transient resource pressure. Prefer a fresh
        // launchd process over rebinding inside potentially corrupted fd state.
        // This deliberately drops live sessions, but only on fatal failure;
        // EMFILE/ENFILE/etc. keep the listener AND existing sessions alive.
        // The same process also hosts the SwiftUI window when the UI role runs
        // in the worker, so exiting here closes that window too (deliberate:
        // rebinding in a process with corrupted fd state is the worse failure).
        // A non-zero exit also engages launchd's ThrottleInterval (default
        // 10 s), so the relaunch on the next wake can be delayed by up to ~10 s;
        // the shim's not-accepting back-off/retry budget covers that.
        // Clear readiness/close first, then exit non-zero so the next XPC wake
        // demand-launches a healthy worker. Injectable to spare the XCTest host.
        logger.error("[worker] accept loop unexpectedly ended: \(String(describing: failure), privacy: .public); exiting for launchd recovery")
        onAcceptFailure()
    }
}

// MARK: - NSLock convenience

private extension NSLock {
    func withLock<T>(_ body: () throws -> T) rethrows -> T {
        lock()
        defer { unlock() }
        return try body()
    }
}
