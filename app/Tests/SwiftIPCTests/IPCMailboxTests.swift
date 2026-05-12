import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// Round-trip tests for `IPCMailbox` — the .app-side server counterpart
/// to `MailboxClient`. These tests construct an `IPCMailbox`, point a
/// minimal in-test client at it, and exercise the framing and async
/// receive paths.
///
/// Coverage focuses on the FIFO-corruption regression mirrored from
/// `MailboxClient` in review pass #9: the server-side `receiveAny()`
/// previously popped `nextEnvelopeWaiters.first` on timeout, which meant
/// Call A's timeout could wake Call B's continuation if the FIFO had
/// shifted. With the `EnvelopeWaiter`-by-id fix each timeout removes its
/// own waiter regardless of FIFO position.
final class IPCMailboxTests: XCTestCase {

    // MARK: - Tiny in-test client

    /// Minimal Unix-socket client used to drive the .app-side `IPCMailbox`.
    /// Connects, sends framed envelopes, and exposes the raw fd so tests
    /// can tear down the connection deterministically.
    final class FakeMailboxPeer {
        private(set) var fd: Int32 = -1

        init(socketURL: URL) throws {
            let s = socket(AF_UNIX, SOCK_STREAM, 0)
            guard s >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }

            var addr = sockaddr_un()
            addr.sun_family = sa_family_t(AF_UNIX)
            let path = socketURL.path
            withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
                ptr.withMemoryRebound(to: CChar.self, capacity: path.utf8.count + 1) { cptr in
                    _ = strcpy(cptr, path)
                }
            }
            let sunLen = socklen_t(MemoryLayout<sockaddr_un>.size)
            let result = withUnsafePointer(to: &addr) { ptr -> Int32 in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    Darwin.connect(s, saPtr, sunLen)
                }
            }
            guard result == 0 else {
                let e = errno
                Darwin.close(s)
                throw POSIXError(.init(rawValue: e) ?? .EIO)
            }
            self.fd = s
        }

        deinit {
            if fd >= 0 { Darwin.close(fd); fd = -1 }
        }

        /// Send one framed envelope.
        func send(_ env: Envelope) throws {
            let frame = try MailboxFraming.encode(env)
            var remaining = frame
            while !remaining.isEmpty {
                let n = remaining.withUnsafeBytes { (ptr: UnsafeRawBufferPointer) -> Int in
                    guard let base = ptr.baseAddress else { return 0 }
                    return Darwin.write(self.fd, base, remaining.count)
                }
                if n <= 0 { throw POSIXError(.EIO) }
                remaining = remaining.advanced(by: n)
            }
        }

        func close() {
            if fd >= 0 {
                Darwin.close(fd)
                fd = -1
            }
        }
    }

    // MARK: - Helpers

    private func makeSocketURL() -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-ipcmailbox-\(UUID().uuidString.prefix(8)).sock")
    }

    /// Spin up an `IPCMailbox` and a connected `FakeMailboxPeer`.
    /// Returns both so tests can drive each side.
    private func makeConnectedPair() async throws -> (IPCMailbox, FakeMailboxPeer) {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()

        // Spin briefly until the listener has bound the path. `start()` is
        // synchronous, so the fd is ready before the call returns.
        let peer = try FakeMailboxPeer(socketURL: url)

        // Wait until IPCMailbox observes the accept (handleAccept is
        // dispatched on the ipc queue and not synchronous to the connect).
        for _ in 0 ..< 50 {
            if mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)  // 20ms
        }
        XCTAssertTrue(mailbox.isConnected, "mailbox did not accept the peer in time")
        return (mailbox, peer)
    }

    // MARK: - Tests

    /// Two concurrent `receiveAny(timeout:)` calls must each resume against
    /// their own continuation when their own timeout fires. The pre-fix
    /// implementation popped `nextEnvelopeWaiters.first` on every timeout,
    /// which meant Call A's timeout could wake Call B's waiter — corrupting
    /// both callers' results.
    func testConcurrentReceiveAnyTimeoutIndependently() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        async let r1: Envelope = mailbox.receiveAny(timeout: 0.5)
        async let r2: Envelope = mailbox.receiveAny(timeout: 0.5)

        do {
            _ = try await r1
            XCTFail("expected r1 timeout")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok
        } catch {
            XCTFail("expected r1 ETIMEDOUT, got \(error)")
        }
        do {
            _ = try await r2
            XCTFail("expected r2 timeout")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok
        } catch {
            XCTFail("expected r2 ETIMEDOUT, got \(error)")
        }
    }

    /// With two concurrent `receiveAny()` calls outstanding and one
    /// envelope arriving, the FIFO-head waiter must receive the envelope
    /// and the trailing waiter must time out independently. This guards
    /// against an off-by-one regression where the timeout closure removes
    /// the wrong waiter relative to `deliver()`.
    func testConcurrentReceiveAnyOneEnvelopeOneTimeout() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        // Launch r1 first and give it time to register on `ipcQueue` before
        // launching r2. `async let` does NOT guarantee start order, and the
        // registration is dispatched via `ipcQueue.async`, so two concurrent
        // launches can race and end up appending in either order. We need
        // r1 at the FIFO head deterministically (that's what this test is
        // checking). Sleeping briefly between launches lets r1's
        // `ipcQueue.async { append }` block drain before r2's runs.
        let t1 = Task { try await mailbox.receiveAny(timeout: 4.0) }
        try await Task.sleep(nanoseconds: 50_000_000)  // 50ms — registration drain
        let t2 = Task { try await mailbox.receiveAny(timeout: 0.6) }
        // Give r2 time to register too. Total pre-send delay ~250ms.
        try await Task.sleep(nanoseconds: 200_000_000)

        try peer.send(.toolRequest(ToolRequest(id: UUID().uuidString, tool: "x", params: .null)))

        let env1 = try await t1.value
        switch env1 {
            case .toolRequest:
                break
            default:
                XCTFail("expected toolRequest, got \(env1)")
        }
        do {
            _ = try await t2.value
            XCTFail("expected r2 timeout")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok
        } catch {
            XCTFail("expected r2 ETIMEDOUT, got \(error)")
        }
    }

    /// `receiveAny` on a mailbox with no peer connected must time out and
    /// throw `ETIMEDOUT` — not fail immediately with ENOTCONN. In the
    /// Phase 1 dispatchMessage flow the .appex client connects asynchronously
    /// (after `SFSafariApplication.dispatchMessage` fires and Safari launches
    /// the extension), so `receiveAny` must park its continuation and wait.
    func testReceiveAnyTimesOutWhenDisconnected() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        // No peer connected. The call should park and eventually time out.
        let start = Date()
        do {
            _ = try await mailbox.receiveAny(timeout: 0.1)
            XCTFail("expected ETIMEDOUT")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok — timed out as expected
        } catch {
            XCTFail("expected ETIMEDOUT, got \(error)")
        }
        // Should have waited roughly the timeout, not returned instantly.
        XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(start), 0.05,
                                    "receiveAny returned too quickly — should wait for client")
    }

    /// `awaitResponse` on a mailbox with no peer connected must time out and
    /// throw `ETIMEDOUT` — not fail immediately with ENOTCONN. In the
    /// Phase 1 dispatchMessage flow the tool-response continuation is
    /// registered before the .appex client connects; if the connection never
    /// arrives within the deadline the timeout correctly surfaces as
    /// `mailboxTimeout` at the MCP layer (not `browserUnavailable`).
    func testAwaitResponseTimesOutWhenDisconnected() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        let start = Date()
        do {
            _ = try await mailbox.awaitResponse(id: "missing", timeout: 0.1)
            XCTFail("expected ETIMEDOUT")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok — timed out as expected
        } catch {
            XCTFail("expected ETIMEDOUT, got \(error)")
        }
        // Should have waited roughly the timeout, not returned instantly.
        XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(start), 0.05,
                                    "awaitResponse returned too quickly — should wait for client")
    }

    /// `handleAccept` drains the backlog on a single readiness edge.
    /// Pre-fix, the accept loop processed exactly one accept per dispatch
    /// event despite the comment saying "drain any backlog". With
    /// multiple connections queued under one readiness edge the second
    /// connection had to wait for the next edge — wasted opportunity.
    ///
    /// We can't observe the inner loop directly, but we can verify the
    /// observable behaviour: when the active peer disconnects, a queued
    /// second peer must be accepted promptly. Pre-fix this could stall
    /// arbitrarily until the kernel produced another readiness edge.
    func testAcceptDrainsBacklogAndAcceptsAfterDisconnect() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        // First peer connects and gets accepted.
        let peer1 = try FakeMailboxPeer(socketURL: url)
        for _ in 0 ..< 50 {
            if mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(mailbox.isConnected, "first peer should accept")

        // Second peer queues. With listen backlog=1 it might block, so
        // open it without expecting a slot — it'll either rejected
        // (closed by isConnected branch) or queued behind peer1.
        let peer2 = try FakeMailboxPeer(socketURL: url)

        // First peer disconnects.
        peer1.close()
        for _ in 0 ..< 100 {
            if !mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertFalse(mailbox.isConnected, "should observe peer1 disconnect")

        // Now connect peer3 — it should be accepted promptly.
        let peer3 = try FakeMailboxPeer(socketURL: url)
        defer {
            peer2.close()
            peer3.close()
        }
        for _ in 0 ..< 100 {
            if mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(mailbox.isConnected, "peer3 should be accepted after peer1 disconnect")
    }

    /// `send` tears down the client connection on write failure so
    /// REGISTERED waiters (continuations already in `pendingResponses`) are
    /// resolved immediately with `ENOTCONN` rather than held for the full
    /// timeout against a dead peer. Symmetric with `MailboxClient.send` which
    /// calls `_disconnectLocked()` on the same path.
    ///
    /// Note: the .appex connection is transient — `SafariWebExtensionHandler`
    /// creates a new `MailboxClient` per `beginRequest` call. After a
    /// write-induced teardown the mailbox returns to a "disconnected but may
    /// reconnect" state. New `awaitResponse` calls therefore park (timeout
    /// governs) rather than fast-failing — the next .appex request will
    /// reconnect and deliver the response. The test below verifies:
    ///   1) a PENDING continuation (registered BEFORE the write failure) is
    ///      resolved fast with ENOTCONN via `_closeClientLocked`.
    ///   2) `isConnected` flips back to false after the failure.
    ///   3) a NEW `awaitResponse` call (registered AFTER teardown) parks and
    ///      times out with ETIMEDOUT — it does NOT fast-fail with ENOTCONN.
    func testSendTearsDownOnWriteFailure() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        // Register a pending response BEFORE we trigger the write failure.
        // `_closeClientLocked()` will immediately resume this with ENOTCONN.
        let pendingTask = Task {
            try await mailbox.awaitResponse(id: "pre-teardown", timeout: 5.0)
        }
        // Give the continuation time to land in pendingResponses.
        try await Task.sleep(nanoseconds: 100_000_000)  // 100ms

        // Close the peer side. The server's next `write(2)` will return
        // -1 with errno=EPIPE (or get -1 with errno=ECONNRESET on some
        // kernels). Either path runs the same catch block.
        peer.close()

        // Fire enough sends to be sure at least one hits the dead fd.
        // First write may succeed into the kernel buffer before the
        // close propagates; subsequent writes must throw.
        var sawThrow = false
        for _ in 0 ..< 8 {
            do {
                try mailbox.send(.heartbeat(Heartbeat(
                    v: 1,
                    id: UUID().uuidString,
                    kind: "heartbeat",
                    uptimeMs: 0
                )))
            } catch {
                sawThrow = true
                break
            }
        }
        XCTAssertTrue(sawThrow, "expected at least one send to throw against a dead peer")

        // The pre-registered continuation must resolve fast with ENOTCONN
        // (via _closeClientLocked, which drains pendingResponses immediately).
        let pendingStart = Date()
        do {
            _ = try await pendingTask.value
            XCTFail("expected ENOTCONN for pre-registered waiter")
        } catch let err as POSIXError where err.code == .ENOTCONN {
            // ok — _closeClientLocked resolved this fast
        } catch {
            XCTFail("expected ENOTCONN for pre-registered waiter, got \(error)")
        }
        XCTAssertLessThan(Date().timeIntervalSince(pendingStart), 1.0,
                          "pre-registered awaitResponse must resolve fast on write tear-down")

        // After tear-down `isConnected` must be false. Allow a brief
        // window because `_closeClientLocked` runs on the ipc queue and
        // the cancel handler is async. 200ms is generous.
        for _ in 0 ..< 20 {
            if !mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertFalse(mailbox.isConnected,
                       "send() failure must tear down the connection")

        // A NEW `awaitResponse` call after teardown must PARK (not fast-fail).
        // The .appex may reconnect with a new MailboxClient on the next
        // beginRequest; hard-failing here would prevent that recovery.
        let newStart = Date()
        do {
            _ = try await mailbox.awaitResponse(id: "post-teardown", timeout: 0.2)
            XCTFail("expected ETIMEDOUT for post-teardown waiter (no peer to respond)")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok — parked and timed out as expected
        } catch {
            XCTFail("expected ETIMEDOUT for post-teardown waiter, got \(error)")
        }
        // Must have waited at least the short timeout (not returned instantly).
        XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(newStart), 0.1,
                                    "post-teardown awaitResponse should park, not fast-fail")
    }

    /// Fix-up #12: after `bind(2)` the socket file should be chmod'd to
    /// 0600 so the file's mode bits don't fall back to the process
    /// umask-derived default (typically 0o755). The App Group container
    /// is the primary access control — this is defense-in-depth — but
    /// validating mode bits here gives us a regression guard for free.
    func testSocketFileModeIs0600AfterBind() throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }
        var st = stat()
        let r = stat(url.path, &st)
        XCTAssertEqual(r, 0, "stat() should succeed on a freshly bound socket file")
        // Mask out the file-type bits and compare the permission bits.
        let mode = st.st_mode & 0o777
        XCTAssertEqual(mode, 0o600,
                       "socket file mode should be 0o600 (owner-only) after bind")
    }

    /// Fix-ups #14 / #15: when a second IPCMailbox tries to bind the same
    /// socket path while the first is already listening, the second's
    /// `start()` must throw `EADDRINUSE` and MUST NOT unlink the
    /// socket file out from under the live listener.
    ///
    /// Pre-fix #14, the bind-error path unconditionally called
    /// `removeItem(at: socketURL)`. For AF_UNIX, the kernel keeps the
    /// listener bound to the vnode regardless of unlink, but new
    /// `connect(2)` clients can only find the listener while the path
    /// is still present — so the unlink would self-DoS the original
    /// mailbox. #14 guarded the unlink by `errno != EADDRINUSE`.
    ///
    /// #15 replaced the connect-probe-then-bind sequence with an
    /// advisory `flock(2)` on a sidecar lockfile (`<path>.lock`). The
    /// first mailbox holds the lock; the second's start() fails the
    /// flock with EWOULDBLOCK, which IPCMailbox surfaces as EADDRINUSE.
    /// The headline assertion (path still routes to mailbox1) is
    /// preserved across both fixes — only the underlying mechanism
    /// changed.
    ///
    /// Realistic trigger: a developer accidentally launching two copies
    /// of the .app, a stale signal-handler relaunch, or a misconfigured
    /// launch agent. The macOS App Group / single-instance behaviour
    /// makes this rare but not impossible — and silent self-DoS is much
    /// worse than a clean EADDRINUSE error.
    func testSecondBindFailsWithEADDRINUSEAndDoesNotUnlinkLiveSocket() throws {
        let url = makeSocketURL()
        let mailbox1 = IPCMailbox(socketURL: url)
        try mailbox1.start()
        defer { mailbox1.stop() }

        // Sanity: the first mailbox's socket file exists.
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path),
                      "first mailbox should have created the socket file")

        // Try to start a second mailbox at the same path. With #14 the
        // bind-error path captures errno before close() and refuses to
        // unlink when errno == EADDRINUSE.
        let mailbox2 = IPCMailbox(socketURL: url)
        do {
            try mailbox2.start()
            XCTFail("second IPCMailbox.start() should have thrown EADDRINUSE")
        } catch let err as POSIXError where err.code == .EADDRINUSE {
            // Expected: the path is already bound by mailbox1's listener.
        } catch {
            XCTFail("expected EADDRINUSE from second start(), got \(error)")
        }

        // The headline assertion: mailbox1's socket file is STILL there.
        // Pre-fix this would be false because the second start() unlinked
        // the path on its way out, breaking new clients of mailbox1.
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path),
                      "second mailbox's failed bind must NOT unlink mailbox1's live socket")

        // Stronger assertion: mailbox1 is still actually accessible.
        // A fresh client should be able to connect through the not-unlinked
        // path. If the path were gone the connect would fail with ENOENT.
        // The connect succeeding (FakeMailboxPeer's init throws on connect
        // failure) is sufficient proof that the path still routes to
        // mailbox1's listener.
        let probePeer = try FakeMailboxPeer(socketURL: url)
        probePeer.close()
    }

    /// Fix-up #12 symmetry: when `onEnvelope` is wired, IPCMailbox.deliver
    /// must route to the hook AND NOT also wake a `receiveAny` waiter for
    /// the same envelope. Pre-fix, both got the envelope (dual delivery).
    /// The expected behavior matches `MailboxClient.deliver`: onEnvelope
    /// short-circuits the FIFO path.
    func testDeliverPrefersOnEnvelopeOverFIFOWaiterWhenBothWired() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        // Wire an `onEnvelope` hook that records deliveries. The hook fires
        // on `ipcQueue` (a serial DispatchQueue) so increments are
        // sequential — no extra lock required, but we use an actor-isolated
        // counter to keep the assertion async-safe.
        let counter = HookCounter()
        mailbox.onEnvelope = { _ in
            counter.increment()
        }

        // Register a FIFO waiter with a short timeout. After the fix it
        // MUST time out — the envelope below should land on `onEnvelope`,
        // not on this waiter.
        let receiveTask = Task { try await mailbox.receiveAny(timeout: 0.6) }
        try await Task.sleep(nanoseconds: 100_000_000)  // give the waiter time to register
        try peer.send(.heartbeat(Heartbeat(v: 1, id: UUID().uuidString, kind: "heartbeat", uptimeMs: 0)))

        // The receiveAny waiter should time out; the hook should have fired.
        do {
            _ = try await receiveTask.value
            XCTFail("expected receiveAny to time out — onEnvelope should have consumed the envelope")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok
        } catch {
            XCTFail("expected ETIMEDOUT, got \(error)")
        }
        XCTAssertEqual(counter.value, 1, "onEnvelope should have received the envelope exactly once")
    }

    /// Tiny thread-safe counter used by the `onEnvelope` symmetry test.
    /// Mutations happen on `IPCMailbox.ipcQueue` (a serial dispatch queue),
    /// so the read-after-await assertion sees a fully visible value via
    /// the `os_unfair_lock` happens-before edge.
    final class HookCounter: @unchecked Sendable {
        private var lock = os_unfair_lock_s()
        private var count = 0
        func increment() {
            os_unfair_lock_lock(&lock)
            count += 1
            os_unfair_lock_unlock(&lock)
        }
        var value: Int {
            os_unfair_lock_lock(&lock)
            let v = count
            os_unfair_lock_unlock(&lock)
            return v
        }
    }

    /// Fix-up #12 symmetry: when `onEnvelope` is NOT wired, IPCMailbox.deliver
    /// falls through to the FIFO waiter. This is the path the dispatcher
    /// relies on after the hello/handshake phase.
    func testDeliverFallsThroughToFIFOWaiterWhenOnEnvelopeIsNil() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        // Explicitly leave onEnvelope nil.
        mailbox.onEnvelope = nil

        let id = UUID().uuidString
        async let received: Envelope = mailbox.receiveAny(timeout: 2.0)
        try await Task.sleep(nanoseconds: 50_000_000)
        try peer.send(.toolRequest(ToolRequest(id: id, tool: "x", params: .null)))
        let env = try await received
        guard case .toolRequest(let req) = env else {
            XCTFail("expected toolRequest, got \(env)")
            return
        }
        XCTAssertEqual(req.id, id)
    }

    /// Fix-up #13: an orphan `tool_response` (no matching pending
    /// continuation) must fall through `deliver()` step 1 and hit the
    /// `onEnvelope` hook (step 2) — NOT be silently dropped.
    ///
    /// Why this matters: with the new onEnvelope-or-FIFO routing logic,
    /// it would be easy to regress to "tool_response with no pending → drop"
    /// which would silently lose envelopes that arrive after their
    /// `awaitResponse` timed out (a benign race in production but
    /// observable as ENOTCONN cascade if the routing breaks).
    ///
    /// The test:
    ///   1. Wires an `onEnvelope` hook.
    ///   2. Sends a `tool_response` whose id has NO pending continuation.
    ///   3. Asserts the hook fired with the orphan id.
    ///   4. Registers a real pending continuation and sends a matching
    ///      `tool_response`; asserts the pending wakes and the hook does
    ///      NOT fire for that envelope.
    func testOrphanToolResponseRoutesToOnEnvelopeNotDropped() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        // Orphan tool_response — no awaitResponse pending. With the
        // onEnvelope-or-FIFO routing in `deliver()`, an unmatched
        // tool_response must fall through step 1 (no pending continuation
        // for that id) and hit the hook in step 2 — NOT be silently dropped.
        let hookCounter = HookCounter()
        mailbox.onEnvelope = { _ in hookCounter.increment() }
        let orphanId = "orphan-\(UUID().uuidString)"
        try peer.send(.toolResponse(.okResponse(id: orphanId, result: .null)))
        // Wait briefly for the read source + deliver() to run on ipcQueue.
        for _ in 0 ..< 50 {
            if hookCounter.value >= 1 { break }
            try await Task.sleep(nanoseconds: 20_000_000)  // 20ms
        }
        XCTAssertEqual(hookCounter.value, 1,
                       "orphan tool_response should reach onEnvelope, not be dropped")
    }

    /// Fix-up #13 Phase 2: a tool_response with a MATCHING pending
    /// continuation in `pendingResponses` must wake the pending awaiter
    /// (step 1 of `deliver()`) and NOT also fire the `onEnvelope` hook
    /// (step 2). Pre-fix, dual delivery would cause both code paths to
    /// see the envelope; post-fix, step 1's `return` short-circuits step 2.
    /// Together with `testOrphanToolResponseRoutesToOnEnvelopeNotDropped`,
    /// this locks in the full routing matrix:
    ///   - tool_response + matching pending → step 1 only
    ///   - tool_response + no pending       → step 2 (onEnvelope)
    func testMatchingToolResponseDoesNotAlsoFireOnEnvelope() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        let hookCounter = HookCounter()
        mailbox.onEnvelope = { _ in hookCounter.increment() }

        let pendingId = "match-\(UUID().uuidString)"
        // Register the awaitResponse on a child Task so we can let it run
        // its `queue.async { ... pendingResponses[id] = cont }` block
        // before we send the matching response.
        let respTask = Task { try await mailbox.awaitResponse(id: pendingId, timeout: 2.0) }
        try await Task.sleep(nanoseconds: 100_000_000)  // 100ms — registration drain
        try peer.send(.toolResponse(.okResponse(id: pendingId, result: .null)))
        let received = try await respTask.value
        XCTAssertEqual(received.id, pendingId,
                       "matching tool_response should wake the pending awaiter")
        // Hook count must be 0 — the matching response went to
        // `pendingResponses`, not to `onEnvelope`.
        XCTAssertEqual(hookCounter.value, 0,
                       "matching tool_response must NOT also fire onEnvelope (no dual delivery)")
    }

    /// Sequential `receiveAny()` calls round-trip envelopes correctly and
    /// the buffer is drained in order.
    ///
    /// Note: we register the waiter BEFORE sending the envelope. If we
    /// reverse that, the envelope can be delivered to `onEnvelope` (nil
    /// here) before any waiter is registered, and `deliver()` drops it
    /// silently — there's no inbound queue. That's a deliberate design
    /// choice (the server side has no use for unsolicited envelopes after
    /// the dispatcher is up), but it means tests have to register first.
    func testReceiveAnyRoundTrip() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        let id = UUID().uuidString
        async let received: Envelope = mailbox.receiveAny(timeout: 2.0)

        // Brief pause so the receiver is registered before we push.
        try await Task.sleep(nanoseconds: 50_000_000)  // 50ms

        try peer.send(.toolRequest(ToolRequest(id: id, tool: "tabs_context_mcp", params: .object([:]))))

        let env = try await received
        guard case .toolRequest(let req) = env else {
            XCTFail("expected toolRequest, got \(env)")
            return
        }
        XCTAssertEqual(req.id, id)
        XCTAssertEqual(req.tool, "tabs_context_mcp")
    }

    // MARK: - Fix-up #15 — flock-mediated bind / stale-socket recovery

    /// Fix-up #15: a stale socket file from a crashed previous instance
    /// (path bound but no listener, no lockfile holder) must be cleaned
    /// up by `start()` — the new mailbox should bind successfully and
    /// accept fresh connections.
    ///
    /// We synthesize the stale-file condition by creating an AF_UNIX
    /// socket fd, binding it to the path, and then closing the fd
    /// without listen()ing. That leaves a socket file at the path with
    /// no live listener — exactly the post-crash residue scenario.
    /// Pre-#15, an `EADDRINUSE` from bind was always treated as
    /// "another mailbox is here, refuse"; post-#15 we hold the lock
    /// before bind (no contention since no other mailbox owns it),
    /// `unlinkIfPlausibleStale()` removes the dead socket file, and
    /// bind succeeds on a fresh inode.
    func testStartRecoversFromStaleSocketFile() async throws {
        let url = makeSocketURL()
        // Synthesize a stale socket: bind a path, then close without
        // listen. The directory entry persists with no kernel-side
        // accept queue — exactly what survives a crashed mailbox.
        let staleFd = socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(staleFd, 0, "couldn't create stale socket")
        var staleAddr = sockaddr_un()
        staleAddr.sun_family = sa_family_t(AF_UNIX)
        let stalePath = url.path
        XCTAssertLessThan(stalePath.utf8.count, MemoryLayout.size(ofValue: staleAddr.sun_path),
                          "test path too long for sockaddr_un")
        withUnsafeMutablePointer(to: &staleAddr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: stalePath.utf8.count + 1) { cptr in
                _ = strcpy(cptr, stalePath)
            }
        }
        let staleLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let staleBindResult = withUnsafePointer(to: &staleAddr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.bind(staleFd, saPtr, staleLen)
            }
        }
        XCTAssertEqual(staleBindResult, 0, "couldn't synthesize stale socket file")
        Darwin.close(staleFd)
        // Sanity: the path now exists and is a socket.
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path),
                      "stale socket file should exist before recovery")

        // The new mailbox must clean up the stale file and bind successfully.
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        // Headline: a fresh client connects through what was the stale path.
        // If recovery failed, the client connect would error (the stale
        // path had no listen queue, so connect would return ECONNREFUSED).
        let peer = try FakeMailboxPeer(socketURL: url)
        defer { peer.close() }
        for _ in 0 ..< 50 {
            if mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(mailbox.isConnected,
                      "mailbox should accept the peer after recovering the stale socket")
    }

    /// Fix-up #15: when another process holds the advisory flock on the
    /// sidecar lockfile, `start()` must throw `EADDRINUSE` and the
    /// mailbox must NOT touch the socket path. After the lock is
    /// released, a retry must succeed.
    ///
    /// This test is the pure-flock counterpart to
    /// `testSecondBindFailsWithEADDRINUSEAndDoesNotUnlinkLiveSocket`:
    /// it isolates the flock arbitration from the rest of the bind
    /// pipeline by holding the lock manually rather than spinning up a
    /// second IPCMailbox instance. Together the two tests cover both
    /// the integrated and the stripped-down flock contention paths.
    func testStartFailsEADDRINUSEWhenLockfileHeldByPeer() throws {
        let url = makeSocketURL()
        let lockPath = url.path + ".lock"

        // Manually open + flock the lockfile from outside IPCMailbox.
        // Swift's name lookup for `flock` matches the `struct flock` C
        // type rather than the syscall — disambiguate via dlsym, the
        // same trick IPCMailbox uses internally.
        let flockFn: @convention(c) (Int32, Int32) -> Int32 = {
            let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!
            return unsafeBitCast(sym, to: (@convention(c) (Int32, Int32) -> Int32).self)
        }()
        let externalLock = open(lockPath, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        XCTAssertGreaterThanOrEqual(externalLock, 0, "couldn't open lockfile")
        XCTAssertEqual(flockFn(externalLock, LOCK_EX | LOCK_NB), 0,
                       "couldn't flock test-side lockfile")

        // First start: must throw EADDRINUSE. Lock is contended.
        let mailbox = IPCMailbox(socketURL: url)
        do {
            try mailbox.start()
            XCTFail("start() should have thrown EADDRINUSE while lock is held")
        } catch let err as POSIXError where err.code == .EADDRINUSE {
            // Expected: flock returned EWOULDBLOCK; surfaced as EADDRINUSE.
        } catch {
            XCTFail("expected EADDRINUSE, got \(error)")
        }

        // The socket path itself must NOT have been created or touched
        // by the failed start(). The lockfile may exist (it was opened
        // and flocked by us before mailbox.start ran), but the socket
        // path must be untouched.
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path),
                       "failed start() must not create or touch the socket path")

        // Release the external lock and retry. start() should now succeed.
        Darwin.close(externalLock)
        try mailbox.start()
        defer { mailbox.stop() }
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path),
                      "successful retry should bind the socket path")
    }

    /// Fix-up #15 / Security Minor 1: `unlinkIfPlausibleStale` (invoked
    /// during `start()`'s recovery branch) must refuse to unlink a
    /// symlink at the socket path. A symlink is an attack tell — a
    /// same-team-signed malicious app could plant one to redirect our
    /// bind to a path it controls. The mailbox should fail-closed
    /// rather than paper over the planted symlink.
    func testStartRefusesToUnlinkSymlinkAtSocketPath() throws {
        let url = makeSocketURL()
        // Create a symlink at the socket path pointing to /dev/null
        // (a real, harmless path). lstat will see it as S_IFLNK.
        let target = "/dev/null"
        let r = symlink(target, url.path)
        XCTAssertEqual(r, 0, "couldn't create symlink at socket path")

        let mailbox = IPCMailbox(socketURL: url)
        defer {
            // Clean up the symlink we planted, regardless of test outcome.
            // start() must NOT have removed it; stop() likewise leaves it
            // alone (it only removes if mailbox owns the bind).
            unlink(url.path)
        }
        do {
            try mailbox.start()
            XCTFail("start() should have refused to bind through a planted symlink")
        } catch let err as POSIXError where err.code == .EACCES {
            // Expected: unlinkIfPlausibleStale throws EACCES on symlinks
            // (Fix-up #16 changed this from EPERM to EACCES to better
            // reflect the policy-refusal semantic).
        } catch {
            XCTFail("expected POSIXError(EACCES), got \(error)")
        }

        // The symlink must still be present — start() did NOT remove it.
        var st = stat()
        XCTAssertEqual(lstat(url.path, &st), 0,
                       "symlink should still exist after refused start()")
        XCTAssertEqual(st.st_mode & S_IFMT, S_IFLNK,
                       "path should still be a symlink (not unlinked, not replaced)")
    }

    /// Fix-up #16 (Security Major / O_NOFOLLOW): `start()` must refuse to
    /// open the lockfile if a symlink has been planted at the lockfile
    /// path (`<socket>.lock`). Without `O_NOFOLLOW`, a same-team-signed
    /// local app with App-Group write access could plant the lockfile as
    /// a symlink to an unrelated file, and the subsequent
    /// `flock(LOCK_EX|LOCK_NB)` would acquire a kernel-level advisory
    /// lock on the symlink target — affecting unrelated processes.
    ///
    /// The fix: `open(..., O_NOFOLLOW)` returns ELOOP on a symlink path
    /// (Darwin semantics, per `man 2 open`); we surface that as a
    /// descriptive `POSIXError(.ELOOP)` and do NOT touch the symlink
    /// target.
    ///
    /// Test plan:
    ///   1. Plant a symlink at `<socket>.lock` pointing to a TMPDIR file
    ///      with known contents.
    ///   2. Call `IPCMailbox.start()`.
    ///   3. Assert the start throws POSIXError(.ELOOP).
    ///   4. Assert the symlink target's contents are unchanged (we
    ///      didn't follow the symlink and write into the target).
    ///   5. Assert the symlink itself still exists at the lockfile path
    ///      (we didn't unlink it, replace it, or follow it).
    func testStartRefusesSymlinkAtLockfilePath() throws {
        let url = makeSocketURL()
        let lockPath = url.path + ".lock"

        // Create a target file in TMPDIR with known contents. After the
        // failed start() we re-read this file to assert it was not
        // touched (which would be the case if O_NOFOLLOW were missing
        // and our open then flock landed on this file).
        let targetURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-lockfile-target-\(UUID().uuidString.prefix(8)).txt")
        let originalContents = "do-not-touch-\(UUID().uuidString)"
        try originalContents.write(to: targetURL, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: targetURL) }

        // Plant the symlink at the lockfile path.
        let r = symlink(targetURL.path, lockPath)
        XCTAssertEqual(r, 0, "couldn't plant symlink at lockfile path")
        defer {
            // Best-effort cleanup of the planted symlink. start() must
            // NOT have removed or replaced it.
            unlink(lockPath)
        }

        let mailbox = IPCMailbox(socketURL: url)
        do {
            try mailbox.start()
            XCTFail("start() should have refused to open a symlinked lockfile")
        } catch let err as POSIXError where err.code == .ELOOP {
            // Expected: O_NOFOLLOW + symlink at lockfile path = ELOOP.
        } catch {
            XCTFail("expected POSIXError(ELOOP), got \(error)")
        }

        // The symlink target must NOT have been touched by start(). If
        // O_NOFOLLOW were missing, the open would have followed the
        // symlink (no truncation thanks to no O_TRUNC, but the file
        // would have been opened RW and `flock`'d). The contents being
        // exactly `originalContents` confirms we didn't open it.
        let afterContents = try String(contentsOf: targetURL, encoding: .utf8)
        XCTAssertEqual(afterContents, originalContents,
                       "lockfile symlink target must not be modified by start()")

        // The symlink itself must still be present at the lockfile path
        // (we did not replace it with a regular file, did not unlink it).
        var st = stat()
        XCTAssertEqual(lstat(lockPath, &st), 0,
                       "symlink should still exist at lockfile path after refused start()")
        XCTAssertEqual(st.st_mode & S_IFMT, S_IFLNK,
                       "lockfile path should still be a symlink (not replaced)")
    }

    // MARK: - waitForFirstConnection tests

    /// `waitForFirstConnection` on a mailbox with no peer must time out with
    /// ETIMEDOUT rather than returning immediately — it should park until a
    /// client actually connects or the deadline fires.
    func testWaitForFirstConnectionTimesOutWhenNoPeer() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        let start = Date()
        do {
            try await mailbox.waitForFirstConnection(timeout: 0.1)
            XCTFail("expected ETIMEDOUT")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok — timed out as expected
        } catch {
            XCTFail("expected ETIMEDOUT, got \(error)")
        }
        XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(start), 0.05,
                                    "waitForFirstConnection returned too quickly — should wait for client")
    }

    /// `waitForFirstConnection` returns immediately when a peer connects before
    /// the timeout fires. This is the happy-path: Safari launched and the
    /// extension background script connected to the mailbox.
    func testWaitForFirstConnectionReturnsWhenPeerConnects() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        // Start the wait concurrently with the delayed connect.
        let waitTask = Task { try await mailbox.waitForFirstConnection(timeout: 5.0) }

        // Pause briefly so the waiter is parked before we connect.
        try await Task.sleep(nanoseconds: 50_000_000)

        let peer = try FakeMailboxPeer(socketURL: url)
        defer { peer.close() }

        // The wait should resolve within a reasonable window after the connect.
        let start = Date()
        try await waitTask.value
        XCTAssertLessThan(Date().timeIntervalSince(start), 2.0,
                          "waitForFirstConnection should return promptly after peer connects")
    }

    /// `waitForFirstConnection` returns immediately when the mailbox is already
    /// connected. Calling it after a peer is up should not park at all.
    func testWaitForFirstConnectionReturnsImmediatelyIfAlreadyConnected() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        // Already connected — should return without delay.
        let start = Date()
        try await mailbox.waitForFirstConnection(timeout: 5.0)
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.5,
                          "waitForFirstConnection should return immediately when already connected")
    }

    /// `waitForFirstConnection` with multiple concurrent waiters: all of them
    /// must be resolved when the first connection arrives (not just one).
    func testWaitForFirstConnectionResolvesAllConcurrentWaiters() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        // Launch three concurrent waiters.
        async let w1: Void = mailbox.waitForFirstConnection(timeout: 5.0)
        async let w2: Void = mailbox.waitForFirstConnection(timeout: 5.0)
        async let w3: Void = mailbox.waitForFirstConnection(timeout: 5.0)

        try await Task.sleep(nanoseconds: 50_000_000)

        let peer = try FakeMailboxPeer(socketURL: url)
        defer { peer.close() }

        // All three must resolve without throwing.
        let start = Date()
        _ = try await (w1, w2, w3)
        XCTAssertLessThan(Date().timeIntervalSince(start), 2.0,
                          "all waiters should be resolved once the first connection arrives")
    }
}
