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

    private let timeouts = ManualMailboxTimeouts()

    // MARK: - Tiny in-test client

    /// Minimal Unix-socket client used to drive the .app-side `IPCMailbox`.
    /// Connects, sends framed envelopes, and exposes the raw fd so tests
    /// can tear down the connection deterministically.
    final class FakeMailboxPeer {
        private(set) var fd: Int32 = -1

        init(socketURL: URL) throws {
            let s = socket(AF_UNIX, SOCK_STREAM, 0)
            guard s >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }

            // SO_NOSIGPIPE on this socket: when the server-side fd is closed
            // (e.g. after mailbox.stop()) a write(2) would ordinarily deliver
            // SIGPIPE. The process-global signal(SIGPIPE, SIG_IGN) installed in
            // App.swift main() suppresses delivery in production; tests that run
            // via XCTest don't go through main(), so we set SO_NOSIGPIPE here as
            // belt-and-braces. This converts SIGPIPE into an EPIPE errno return,
            // which FakeMailboxPeer.send() handles cleanly by throwing
            // POSIXError(.EIO).
            var one: Int32 = 1
            setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))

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

        /// Send one envelope through the fragment layer (every fragment on
        /// this one connection, as the appex never does but the mailbox
        /// must accept).
        func send(_ env: Envelope, sliceBytes: Int = FragmentLimits.sliceBytes) throws {
            for frame in try MailboxFraming.fragmentFrames(for: env, sliceBytes: sliceBytes) {
                try sendRaw(frame)
            }
        }

        /// Write already-framed bytes verbatim.
        func sendRaw(_ bytes: Data) throws {
            var remaining = bytes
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
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()

        // Spin briefly until the listener has bound the path. `start()` is
        // synchronous, so the fd is ready before the call returns.
        let peer = try FakeMailboxPeer(socketURL: url)

        // Wait until IPCMailbox observes the accept (handleAccept is
        // dispatched on the ipc queue and not synchronous to the connect).
        await mailbox.waitForTestState { $0.connected }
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
        await mailbox.waitForTestState { $0.receiveWaiters == 2 }
        await timeouts.waitForCount(2)
        XCTAssertEqual(timeouts.delay(0), 0.5)
        timeouts.fire(1) // trailing waiter first: must not consume the FIFO head
        timeouts.fire(0)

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

        // Prove FIFO order rather than assuming child Task start order.
        let t1 = Task { try await mailbox.receiveAny(timeout: 4.0) }
        await mailbox.waitForTestState { $0.receiveWaiters == 1 }
        await timeouts.waitForCount(1)
        let t2 = Task { try await mailbox.receiveAny(timeout: 0.6) }
        await mailbox.waitForTestState { $0.receiveWaiters == 2 }
        await timeouts.waitForCount(2)

        try peer.send(.toolRequest(ToolRequest(id: UUID().uuidString, mcpUuid: "A1B2C3D4E5F6", tool: "x", params: .null)))

        let env1 = try await t1.value
        switch env1 {
            case .toolRequest:
                break
            default:
                XCTFail("expected toolRequest, got \(env1)")
        }
        timeouts.fire(0) // obsolete t1 timeout must not wake t2
        await mailbox.waitForTestState { $0.receiveWaiters == 1 }
        timeouts.fire(1)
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
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        let receive = Task { try await mailbox.receiveAny(timeout: 0.1) }
        await mailbox.waitForTestState { $0.receiveWaiters == 1 }
        await timeouts.waitForCount(1)
        XCTAssertEqual(timeouts.delay(0), 0.1)
        timeouts.fire(0)
        do {
            _ = try await receive.value
            XCTFail("expected ETIMEDOUT")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok — timed out as expected
        } catch {
            XCTFail("expected ETIMEDOUT, got \(error)")
        }
        XCTAssertEqual(mailbox.pendingResponsesCount, 0)
    }

    /// `awaitResponse` on a mailbox with no peer connected must time out and
    /// throw `ETIMEDOUT` — not fail immediately with ENOTCONN. In the
    /// Phase 1 dispatchMessage flow the tool-response continuation is
    /// registered before the .appex client connects; if the connection never
    /// arrives within the deadline the timeout correctly surfaces as
    /// `mailboxTimeout` at the MCP layer (not `browserUnavailable`).
    func testAwaitResponseTimesOutWhenDisconnected() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        let response = Task { try await mailbox.awaitResponse(id: "missing", timeout: 0.1) }
        await mailbox.waitForTestState { $0.responseWaiters == 1 }
        await timeouts.waitForCount(1)
        XCTAssertEqual(timeouts.delay(0), 0.1)
        timeouts.fire(0)
        do {
            _ = try await response.value
            XCTFail("expected ETIMEDOUT")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok — timed out as expected
        } catch {
            XCTFail("expected ETIMEDOUT, got \(error)")
        }
        XCTAssertEqual(mailbox.pendingResponsesCount, 0)
    }

    /// The cancellation handler runs BEFORE the operation when the task is
    /// already cancelled. Such a response waiter never registers: it throws
    /// `CancellationError` at once, schedules no deadline (it would otherwise
    /// hold its slot for the full request timeout), and still reports
    /// `onRegistered`, so a caller waiting for registration does not hang.
    func testResponseWaiterCancelledBeforeRegisteringNeverParks() async throws {
        let mailbox = IPCMailbox(socketURL: makeSocketURL(), timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }
        let reported = XCTestExpectation(description: "onRegistered called")
        let finished = XCTestExpectation(description: "cancelled waiter returned")
        let waitTask = Task { () async -> Error? in
            withUnsafeCurrentTask { $0?.cancel() }
            defer { finished.fulfill() }
            do {
                _ = try await mailbox.awaitResponse(id: "cancelled", timeout: 5, onRegistered: { reported.fulfill() })
                return nil
            } catch {
                return error
            }
        }
        // Hang guard: a waiter that parked would wait for a deadline nobody fires.
        let returned = await XCTWaiter.fulfillment(of: [finished, reported], timeout: 2)
        XCTAssertEqual(returned, .completed, "the pre-cancelled waiter parked")
        guard returned == .completed else { return }
        let error = await waitTask.value
        XCTAssertTrue(error is CancellationError, "got \(String(describing: error))")
        let afterCancelled = await mailbox.currentTestState()
        XCTAssertEqual(afterCancelled.responseWaiters, 0)
        XCTAssertEqual(timeouts.count, 0, "a waiter that registers always schedules its deadline")

        // Control: the same call on a live task registers and schedules one.
        let live = Task { try await mailbox.awaitResponse(id: "live", timeout: 5) }
        await mailbox.waitForTestState { $0.responseWaiters == 1 }
        await timeouts.waitForCount(1)
        live.cancel()
        do {
            _ = try await live.value
            XCTFail("expected CancellationError")
        } catch is CancellationError {}
        let afterLive = await mailbox.currentTestState()
        XCTAssertEqual(afterLive.responseWaiters, 0)
    }

    /// `handleAccept` drains the backlog on a single readiness edge AND the
    /// `pendingClientFds` queue promotes queued connections when the active
    /// peer disconnects.
    ///
    /// Pre-CRITICAL-1 fix: the second connection was rejected (closed) by the
    /// `isConnected { close(cfd) }` branch. Post-fix: it is queued in
    /// `pendingClientFds` and promoted when peer1 disconnects.
    ///
    /// Observable assertion: after peer1 disconnects, peer2 (which was queued
    /// while peer1 was still active) is promoted to the active slot. The
    /// mailbox should STAY connected (peer2 inherits the slot without a gap).
    func testAcceptDrainsBacklogAndPromotesQueuedPeer() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        // First peer connects and gets accepted.
        let peer1 = try FakeMailboxPeer(socketURL: url)
        await mailbox.waitForTestState { $0.connected }
        XCTAssertTrue(mailbox.isConnected, "first peer should accept")

        // Second peer connects while peer1 is still active. It will be
        // queued in `pendingClientFds` rather than rejected.
        let peer2 = try FakeMailboxPeer(socketURL: url)
        defer { peer2.close() }

        await mailbox.waitForTestState { $0.pendingClients == 1 }

        // First peer disconnects. _closeClientLocked should promote peer2
        // immediately, so the mailbox stays connected.
        peer1.close()

        await mailbox.waitForTestState { $0.connections == 2 && $0.pendingClients == 0 }
        XCTAssertTrue(mailbox.isConnected,
                      "mailbox should be connected to peer2 after peer1 disconnects (queue promotion)")
    }

    /// F6: with the pending queue full the mailbox stops ACCEPTING (it never
    /// accepts-and-closes, which would drop a small frame the sender already
    /// wrote): the next connection waits in the kernel queue, unclosed, and
    /// is accepted once a slot frees.
    func testFullPendingQueuePausesAcceptInsteadOfClosing() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        let active = try FakeMailboxPeer(socketURL: url)
        await mailbox.waitForTestState { $0.connected }
        var queued: [FakeMailboxPeer] = []
        defer { queued.forEach { $0.close() } }
        for _ in 0..<16 { queued.append(try FakeMailboxPeer(socketURL: url)) }
        await mailbox.waitForTestState { $0.pendingClients == 16 }
        let overflow = try FakeMailboxPeer(socketURL: url)
        defer { overflow.close() }
        await mailbox.waitForTestState { $0.acceptPaused }

        // The overflow connection was neither accepted nor closed: no EOF.
        var byte: UInt8 = 0
        let flags = fcntl(overflow.fd, F_GETFL, 0)
        _ = fcntl(overflow.fd, F_SETFL, flags | O_NONBLOCK)
        let n = Darwin.read(overflow.fd, &byte, 1)
        XCTAssertEqual(n, -1, "overflow peer must not see EOF")
        XCTAssertTrue(errno == EAGAIN || errno == EWOULDBLOCK)

        // Freeing a slot (the active peer leaves; the first queued one is
        // promoted) resumes accept; the overflow peer refills the queue, which
        // pauses accept again.
        active.close()
        await mailbox.waitForTestState { $0.pendingClients == 16 && $0.connections == 2 }
    }

    /// Fix-up #12: after `bind(2)` the socket file should be chmod'd to
    /// 0600 so the file's mode bits don't fall back to the process
    /// umask-derived default (typically 0o755). The App Group container
    /// is the primary access control — this is defense-in-depth — but
    /// validating mode bits here gives us a regression guard for free.
    func testSocketFileModeIs0600AfterBind() throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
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
        let mailbox1 = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox1.start()
        defer { mailbox1.stop() }

        // Sanity: the first mailbox's socket file exists.
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path),
                      "first mailbox should have created the socket file")

        // Try to start a second mailbox at the same path. With #14 the
        // bind-error path captures errno before close() and refuses to
        // unlink when errno == EADDRINUSE.
        let mailbox2 = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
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
        await mailbox.waitForTestState { $0.receiveWaiters == 1 }
        await timeouts.waitForCount(1)
        try peer.send(.heartbeat(Heartbeat(v: mailboxProtocolVersion, id: UUID().uuidString, kind: "heartbeat", uptimeMs: 0)))

        await mailbox.waitForTestState { $0.deliveries == 1 }
        timeouts.fire(0)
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
        await mailbox.waitForTestState { $0.receiveWaiters == 1 }
        try peer.send(.toolRequest(ToolRequest(id: id, mcpUuid: "A1B2C3D4E5F6", tool: "x", params: .null)))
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
        try peer.send(.toolResponse(.okResponse(id: orphanId, mcpUuid: "A1B2C3D4E5F6", result: .null)))
        await mailbox.waitForTestState { $0.deliveries == 1 }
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
        await mailbox.waitForTestState { $0.responseWaiters == 1 }
        try peer.send(.toolResponse(.okResponse(id: pendingId, mcpUuid: "A1B2C3D4E5F6", result: .null)))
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

        await mailbox.waitForTestState { $0.receiveWaiters == 1 }

        try peer.send(.toolRequest(ToolRequest(id: id, mcpUuid: "A1B2C3D4E5F6", tool: "tabs_context", params: .object([:]))))

        let env = try await received
        guard case .toolRequest(let req) = env else {
            XCTFail("expected toolRequest, got \(env)")
            return
        }
        XCTAssertEqual(req.id, id)
        XCTAssertEqual(req.tool, "tabs_context")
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
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        // Headline: a fresh client connects through what was the stale path.
        // If recovery failed, the client connect would error (the stale
        // path had no listen queue, so connect would return ECONNREFUSED).
        let peer = try FakeMailboxPeer(socketURL: url)
        defer { peer.close() }
        await mailbox.waitForTestState { $0.connected }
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
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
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

        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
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

        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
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
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        let connection = Task { try await mailbox.waitForFirstConnection(timeout: 0.1) }
        await mailbox.waitForTestState { $0.connectionWaiters == 1 }
        await timeouts.waitForCount(1)
        XCTAssertEqual(timeouts.delay(0), 0.1)
        timeouts.fire(0)
        do {
            try await connection.value
            XCTFail("expected ETIMEDOUT")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // ok — timed out as expected
        } catch {
            XCTFail("expected ETIMEDOUT, got \(error)")
        }
        XCTAssertFalse(mailbox.isConnected)
    }

    /// `waitForFirstConnection` returns immediately when a peer connects before
    /// the timeout fires. This is the happy-path: Safari launched and the
    /// extension background script connected to the mailbox.
    func testWaitForFirstConnectionReturnsWhenPeerConnects() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        // Start the wait concurrently with the delayed connect.
        let waitTask = Task { try await mailbox.waitForFirstConnection(timeout: 5.0) }

        await mailbox.waitForTestState { $0.connectionWaiters == 1 }

        let peer = try FakeMailboxPeer(socketURL: url)
        defer { peer.close() }

        // No deadline is fired: only the connection event can resolve this.
        try await waitTask.value
    }

    /// `waitForFirstConnection` returns immediately when the mailbox is already
    /// connected. Calling it after a peer is up should not park at all.
    func testWaitForFirstConnectionReturnsImmediatelyIfAlreadyConnected() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        // Already connected; completion without firing a timeout proves the fast path.
        try await mailbox.waitForFirstConnection(timeout: 5.0)
    }

    // MARK: - Large-frame round-trip (EAGAIN / chunked-write regression guard)

    /// A 500 KiB envelope must round-trip through the mailbox without
    /// disconnection. Pre-fix, `writeAll` bailed immediately on EAGAIN
    /// when the kernel's ~8 KiB default AF_UNIX send buffer was exceeded;
    /// `MailboxClient.send` caught the throw and called `_disconnectLocked`,
    /// silently dropping the response. The fix is the EAGAIN→poll(POLLOUT)
    /// chunked-write loop — AF_UNIX does not honor SO_SNDBUF (macOS rejects
    /// it with EINVAL), so the poll path is the sole mechanism that makes
    /// large frames work. This test proves that path is sufficient.
    func testLargeFrameRoundTrip500KiB() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        // Build a synthetic tool_response whose `result` string is exactly
        // 500 KiB of repeated base64 alphabet (ASCII, valid JSON string,
        // avoids control characters that would need escaping).
        let targetPayloadBytes = 500 * 1024
        let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        var payload = ""
        payload.reserveCapacity(targetPayloadBytes)
        while payload.utf8.count < targetPayloadBytes {
            payload += alphabet
        }
        // Trim to exactly the target so the total frame is deterministic.
        let excess = payload.utf8.count - targetPayloadBytes
        if excess > 0 {
            payload = String(payload.dropLast(excess))
        }

        let requestId = "large-frame-\(UUID().uuidString)"

        // Register an awaitResponse waiter BEFORE the peer sends, so the
        // continuation is in place when the large frame lands.
        let responseTask = Task { try await mailbox.awaitResponse(id: requestId, timeout: 10.0) }
        await mailbox.waitForTestState { $0.responseWaiters == 1 }

        // The peer sends a large tool_response. With the pre-fix code,
        // writeAll on the non-blocking fd would hit EAGAIN mid-write for
        // any frame > ~8 KiB and throw POSIXError(.EAGAIN) → peer disconnects.
        let largeResponse = ToolResponse.okResponse(
            id: requestId,
            mcpUuid: "A1B2C3D4E5F6",
            result: .string(payload)
        )
        XCTAssertNoThrow(
            try peer.send(.toolResponse(largeResponse)),
            "500 KiB frame must write without error"
        )

        // The mailbox must receive the full frame and deliver it.
        let received = try await responseTask.value
        XCTAssertEqual(received.id, requestId,
                       "received response id must match the request id")
        XCTAssertTrue(received.ok,
                      "large-frame response must be ok")
        XCTAssertEqual(received.result, .string(payload),
                       "500 KiB payload must round-trip byte-for-byte")
        XCTAssertTrue(mailbox.isConnected,
                      "mailbox must still be connected after a 500 KiB frame")
    }

    /// `waitForFirstConnection` with multiple concurrent waiters: all of them
    /// must be resolved when the first connection arrives (not just one).
    func testWaitForFirstConnectionResolvesAllConcurrentWaiters() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        // Launch three concurrent waiters.
        async let w1: Void = mailbox.waitForFirstConnection(timeout: 5.0)
        async let w2: Void = mailbox.waitForFirstConnection(timeout: 5.0)
        async let w3: Void = mailbox.waitForFirstConnection(timeout: 5.0)

        await mailbox.waitForTestState { $0.connectionWaiters == 3 }

        let peer = try FakeMailboxPeer(socketURL: url)
        defer { peer.close() }

        // All three must resolve without firing any deadline.
        _ = try await (w1, w2, w3)
    }

    // MARK: - stop() fd-leak regression (MAJOR-1)

    /// `stop()` must close ALL server-side client fds — both the currently-active
    /// client and any fds waiting in `pendingClientFds`.
    ///
    /// Pre-fix bug: `stop()` called `_closeClientLocked()` before draining
    /// `pendingClientFds`. `_closeClientLocked` promotes the first queued fd
    /// to the active slot, arming a new `readSource`. The subsequent
    /// `for fd in pendingClientFds { close(fd) }` loop then only drains the
    /// REMAINING entries — the promoted fd leaks past `stop()` until process
    /// exit.
    ///
    /// Post-fix: `pendingClientFds` is drained before `_closeClientLocked` is
    /// called, so there is nothing to promote and the active client teardown is
    /// the only cleanup needed.
    ///
    /// Observable assertions (server-side, not client-side):
    ///   1. After `stop()`, `isConnected` is false and `isListening` is false.
    ///   2. The socket path is gone — `connect(2)` fails with ENOENT or
    ///      ECONNREFUSED, confirming the listener fd was closed and unlinked.
    ///   3. Envelopes sent by the queued peer after `stop()` are NOT delivered.
    ///      This is the critical server-side assertion: a leaked server fd would
    ///      keep the read-source alive and deliver envelopes; a properly closed
    ///      fd causes the peer's write to return EPIPE / connection reset, and
    ///      no further envelopes arrive on the mailbox.
    ///
    /// Why assertion 3 proves the fix: with the pre-fix code, the promoted fd
    /// remains open. The `readSource` on that fd stays armed. A write from
    /// peer2 after stop() would land in the read-source handler, increment
    /// `deliveredAfterStop`, and the XCTAssertEqual(0) below would fail.
    /// With the fix, the fd is closed before stop() returns; the read-source
    /// is cancelled; peer2's write hits EPIPE; zero envelopes are delivered.
    func testStopClosesAllPendingAndActiveFds() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        // No `defer mailbox.stop()` — we call stop() explicitly to test it.

        // Wire a delivery counter. Any envelope delivered AFTER stop() is a leak.
        let deliveryCounter = HookCounter()
        mailbox.onEnvelope = { _ in deliveryCounter.increment() }

        // Connect the first peer (becomes the active client).
        let peer1 = try FakeMailboxPeer(socketURL: url)
        await mailbox.waitForTestState { $0.connected }
        XCTAssertTrue(mailbox.isConnected, "peer1 should be the active client")

        // Connect the second peer while peer1 is still active. It lands in
        // `pendingClientFds` (not yet promoted).
        let peer2 = try FakeMailboxPeer(socketURL: url)

        // Require the queued-fd precondition before exercising stop().
        await mailbox.waitForTestState { $0.pendingClients == 1 }
        XCTAssertEqual(mailbox.pendingClientFds.count, 1,
            "peer2 must be queued in pendingClientFds (not yet promoted) before stop() — precondition for testing the drain path")

        // Call stop(). This must close both the active fd (peer1's server side)
        // and the queued fd (peer2's server side). The pre-fix bug was that
        // stop() promoted peer2's fd to the active slot and then skipped it in
        // the drain loop — leaving it open and the readSource armed.
        mailbox.stop()

        // Assertion 1: mailbox state is fully torn down.
        XCTAssertFalse(mailbox.isConnected, "isConnected must be false after stop()")
        XCTAssertFalse(mailbox.isListening, "isListening must be false after stop()")
        XCTAssertTrue(mailbox.pendingClientFds.isEmpty, "pendingClientFds must be empty after stop()")

        // Assertion 2: the socket path is gone — no listener remains.
        // If any server-side listener fd were still open and listening,
        // a new connect would succeed. Expecting it to fail proves the
        // listener fd was properly closed and the path unlinked.
        do {
            let probe = try FakeMailboxPeer(socketURL: url)
            probe.close()
            XCTFail("connect(2) after stop() should fail — socket path should be unlinked")
        } catch {
            // Expected: ENOENT (path unlinked) or ECONNREFUSED (no listener)
        }

        // Assertion 3: after the queued cancel handlers close the server fds,
        // peer2's write MUST fail. A leaked promoted fd would let it succeed.
        // This proves teardown without waiting to see whether a delivery occurs.
        let id = UUID().uuidString
        mailbox.testHookIPCQueue.sync {} // cancel handlers have closed the fds
        XCTAssertThrowsError(try peer2.send(.toolRequest(ToolRequest(
            id: id, mcpUuid: "A1B2C3D4E5F6", tool: "probe", params: .null
        ))))

        XCTAssertEqual(deliveryCounter.value, 0,
            "No envelope should be delivered after stop() — server-side fds must all be closed")

        // Clean up client-side fds (they are owned by us, not by the mailbox).
        peer1.close()
        peer2.close()
    }

    // MARK: - Concurrent-connect regression (CRITICAL-1)

    /// Two clients connect concurrently and each send one envelope. Both
    /// envelopes must be delivered. This is the regression test for the
    /// "reject second connection" bug: the old `isConnected { close(cfd) }`
    /// path silently dropped the second client's envelope, causing a
    /// 30 s timeout for the second parallel tool call under Phase 3.
    ///
    /// The fix (backlog=8 + `pendingClientFds` queue) holds the second
    /// connection and promotes it once the first peer disconnects, so both
    /// `awaitResponse` continuations complete before the test timeout.
    func testConcurrentConnectBothEnvelopesDelivered() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        let id1 = "concurrent-1-\(UUID().uuidString)"
        let id2 = "concurrent-2-\(UUID().uuidString)"

        // Register both awaitResponse waiters before any peer connects.
        let t1 = Task { try await mailbox.awaitResponse(id: id1, timeout: 10.0) }
        let t2 = Task { try await mailbox.awaitResponse(id: id2, timeout: 10.0) }
        await mailbox.waitForTestState { $0.responseWaiters == 2 }

        // Peer A connects, sends its response, disconnects.
        let peerA = try FakeMailboxPeer(socketURL: url)
        // Peer B connects (may land while A is still the active client).
        let peerB = try FakeMailboxPeer(socketURL: url)

        // Both peers have completed the kernel handshake. Send envelopes.
        try peerA.send(.toolResponse(.okResponse(id: id1, mcpUuid: "A1B2C3D4E5F6", result: .string("from-A"))))
        peerA.close()  // disconnect A → mailbox promotes B

        await mailbox.waitForTestState { $0.deliveries == 1 && $0.connections == 2 }

        try peerB.send(.toolResponse(.okResponse(id: id2, mcpUuid: "A1B2C3D4E5F6", result: .string("from-B"))))
        peerB.close()

        // Both awaitResponse calls must complete before the 10s timeout.
        let r1 = try await t1.value
        let r2 = try await t2.value

        XCTAssertEqual(r1.id, id1, "first response id mismatch")
        XCTAssertEqual(r2.id, id2, "second response id mismatch")
        XCTAssertEqual(r1.result, .string("from-A"), "first response payload mismatch")
        XCTAssertEqual(r2.result, .string("from-B"), "second response payload mismatch")
    }
}

/// Shared deterministic I/O barrier. The timeout is only a defect/hang guard;
/// success is driven by state transitions on the mailbox queue, never time.
extension IPCMailbox {
    func waitForTestState(
        _ predicate: @escaping (TestState) -> Bool,
        file: StaticString = #filePath, line: UInt = #line
    ) async {
        let reached = XCTestExpectation(description: "mailbox state reached")
        testHookObserveState(predicate) { reached.fulfill() }
        let result = await XCTWaiter.fulfillment(of: [reached], timeout: 2)
        XCTAssertEqual(result, .completed, file: file, line: line)
    }

    /// The state once everything already queued on the I/O queue has run.
    func currentTestState() async -> TestState {
        /// Touched only on the I/O queue (the predicate may run twice).
        final class Snapshot: @unchecked Sendable { var state: TestState? }
        let snapshot = Snapshot()
        return await withCheckedContinuation { (cont: CheckedContinuation<TestState, Never>) in
            testHookObserveState({ state in
                if snapshot.state == nil { snapshot.state = state }
                return true
            }) {
                guard let state = snapshot.state else { return XCTFail("no state captured") }
                cont.resume(returning: state)
            }
        }
    }
}

/// Stores exactly the production timeout work items. Tests explicitly fire
/// them (including obsolete callbacks); registration itself never advances time.
final class ManualMailboxTimeouts: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [(TimeInterval, DispatchWorkItem)] = []
    private var observers: [(Int, XCTestExpectation)] = []

    func schedule(_ delay: TimeInterval, _ work: DispatchWorkItem) {
        lock.lock()
        entries.append((delay, work))
        let ready = observers.filter { entries.count >= $0.0 }
        observers.removeAll { entries.count >= $0.0 }
        lock.unlock()
        for (_, expectation) in ready { expectation.fulfill() }
    }

    func waitForCount(_ count: Int) async {
        let registered = XCTestExpectation(description: "timeout work registered")
        lock.withLock {
            if entries.count >= count { registered.fulfill() }
            else { observers.append((count, registered)) }
        }
        let result = await XCTWaiter.fulfillment(of: [registered], timeout: 2)
        XCTAssertEqual(result, .completed)
    }

    func fire(_ index: Int) {
        let work = lock.withLock { entries[index].1 }
        work.perform()
    }

    func delay(_ index: Int) -> TimeInterval { lock.withLock { entries[index].0 } }

    /// Deadlines scheduled so far.
    var count: Int { lock.withLock { entries.count } }
}
