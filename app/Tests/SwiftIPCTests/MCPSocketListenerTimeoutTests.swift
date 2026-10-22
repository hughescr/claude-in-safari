import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// Timeout behaviour for `MCPSocketListener.accept(timeoutSeconds:)`.
///
/// Coverage:
///   - A bounded `accept()` with no connecting peer throws `.timeout` (not
///     `.closed`/`.io`) after roughly the requested window. This is the guard
///     that stops the worker's per-session relay accept from leaking its
///     thread + bound `.mcp.sock` listener + flock when the shim never
///     connects (WorkerSessionManager.handleAcceptConnection).
///   - The unbounded / non-timed-out path still returns a connection when a
///     peer DOES connect, so the timeout plumbing doesn't regress the happy
///     path.
final class MCPSocketListenerTimeoutTests: XCTestCase {

    /// A unique socket path under the per-test temp dir (kept short — AF_UNIX
    /// `sun_path` is ~104 bytes).
    private func tempSocketURL() -> URL {
        let dir = FileManager.default.temporaryDirectory
        return dir.appendingPathComponent("mcpsock-\(UInt32.random(in: 0...UInt32.max)).sock")
    }

    func testBoundedAcceptThrowsTimeoutWhenNoPeerConnects() throws {
        let url = tempSocketURL()
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }

        let start = Date()
        XCTAssertThrowsError(try listener.accept(timeoutSeconds: 0.02)) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .timeout)
        }
        // Should return near the window, not hang. Generous upper bound to
        // avoid flakiness on a loaded CI host.
        XCTAssertLessThan(Date().timeIntervalSince(start), 5.0)
    }

    func testBoundedAcceptReturnsConnectionWhenPeerConnects() throws {
        let url = tempSocketURL()
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }

        // Connect a client on a background thread; the bounded accept on the
        // main thread should return it well before the timeout.
        let client = MCPSocketClient(socketURL: url)
        let connected = expectation(description: "client connected")
        Thread.detachNewThread {
            // Tiny settle so the main thread is already inside accept()/poll().
            usleep(50_000)
            do {
                try client.connect()
                connected.fulfill()
            } catch {
                XCTFail("client.connect() failed: \(error)")
            }
        }

        let conn = try listener.accept(timeoutSeconds: 5)
        conn.close()
        wait(for: [connected], timeout: 5)
        client.disconnect()
    }

    // MARK: - MCPSocketClient.receive(timeoutSeconds:) — shim accept handshake

    /// The failure class the shim handshake must survive: connect() succeeds
    /// (the kernel parks it in the backlog) but the listener never accept()s, so
    /// no {ready} frame ever arrives. A bounded receive must give up at the
    /// deadline instead of blocking forever. A zero window makes the deadline
    /// already-expired, so the test needs no real waiting yet still goes through
    /// the real socket (a regression to a blocking read would hang it).
    func testClientReceiveTimesOutWhenListenerNeverAccepts() throws {
        let url = tempSocketURL()
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }

        let client = MCPSocketClient(socketURL: url)
        try client.connect()                       // lands in the backlog
        defer { client.disconnect() }
        try client.send(Data("{\"mcpUuid\":\"x\"}".utf8))   // does not block

        XCTAssertThrowsError(try client.receive(timeoutSeconds: 0)) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .timeout)
        }
    }

    func testClientReceiveWithTimeoutReturnsFrameWhenPeerReplies() throws {
        let url = tempSocketURL()
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }

        let client = MCPSocketClient(socketURL: url)
        try client.connect()
        defer { client.disconnect() }

        // The peer's reply is already buffered when the bounded receive starts
        // (no sender thread, no sleeps); the 5 s window is only a hang guard.
        let conn = try listener.accept(timeoutSeconds: 5)
        defer { conn.close() }
        let payload = Data("{\"ready\":true}".utf8)
        try conn.send(payload)
        let got = try client.receive(timeoutSeconds: 5)
        XCTAssertEqual(got, payload)
    }

    /// A peer that sends a partial frame (length prefix promising more bytes
    /// than ever arrive) must still hit the deadline: the budget covers the
    /// whole frame, not each read. Driven through `MCPSocketFrameIO` over a
    /// socketpair so the test can write a raw, deliberately truncated frame, and
    /// with a fake monotonic clock so no real time passes: the clock reads "start"
    /// for the deadline computation and the prefix wait, then jumps past the
    /// deadline before the body wait.
    func testFrameReadTimesOutOnStalledPartialFrame() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[0]); close(fds[1]) }

        // Prefix says 100 bytes; only 3 follow.
        var prefix = UInt32(100).bigEndian
        var raw = Data()
        withUnsafeBytes(of: &prefix) { raw.append(contentsOf: $0) }
        raw.append(contentsOf: [1, 2, 3])
        let written = raw.withUnsafeBytes { Darwin.write(fds[1], $0.baseAddress, raw.count) }
        XCTAssertEqual(written, raw.count)

        var reads = 0
        let clock: () -> UInt64 = {
            defer { reads += 1 }
            return reads < 2 ? 1_000 : 1_000 + 301_000_000   // deadline = start + 300 ms
        }
        XCTAssertThrowsError(try MCPSocketFrameIO.readFrame(fd: fds[0], timeoutSeconds: 0.3, clock: clock)) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .timeout)
        }
        // deadline calc, prefix wait, then the body wait that expires.
        XCTAssertEqual(reads, 3)
    }

    /// A complete frame that is already buffered before the deadline is
    /// returned (the deadline gates waiting, it does not reject ready data).
    func testFrameReadReturnsBufferedFrameWithinDeadline() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[0]); close(fds[1]) }
        try MCPSocketFrameIO.writeFrame(fd: fds[1], body: Data("hi".utf8))
        let body = try MCPSocketFrameIO.readFrame(fd: fds[0], timeoutSeconds: 0.3, clock: { 5 })
        XCTAssertEqual(body, Data("hi".utf8))
    }

    func testClientReceiveWithTimeoutReportsClosedOnPeerEOF() throws {
        let url = tempSocketURL()
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }

        let client = MCPSocketClient(socketURL: url)
        try client.connect()
        defer { client.disconnect() }
        let conn = try listener.accept(timeoutSeconds: 5)
        conn.close()

        // EOF must surface as .closed (not masquerade as .timeout) so the
        // shim's idle-exit-race retry path keeps working.
        XCTAssertThrowsError(try client.receive(timeoutSeconds: 2)) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .closed)
        }
    }

    func testClientReceiveWithTimeoutAfterDisconnectThrowsClosed() throws {
        let url = tempSocketURL()
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }
        let client = MCPSocketClient(socketURL: url)
        try client.connect()
        client.disconnect()
        XCTAssertThrowsError(try client.receive(timeoutSeconds: 1)) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .closed)
        }
    }

    // MARK: - Non-blocking listen fd (poll-readable → peer vanished → accept(2) parks)

    #if DEBUG
    /// The listen fd must be O_NONBLOCK so an accept(2) after a poll-readable
    /// event whose peer vanished returns EAGAIN instead of parking the thread
    /// forever. Calling accept(2) directly on an EMPTY queue is the exact
    /// situation: on a blocking fd this test would hang; on the non-blocking fd
    /// it returns -1/EAGAIN at once.
    func testListenFdIsNonBlockingAndEmptyAcceptReturnsEAGAIN() throws {
        let listener = MCPSocketListener(socketURL: tempSocketURL())
        try listener.start(backlog: 1)
        defer { listener.stop() }
        let lfd = listener.testHookListenFd
        XCTAssertGreaterThanOrEqual(lfd, 0)
        let flags = fcntl(lfd, F_GETFL, 0)
        XCTAssertNotEqual(flags & O_NONBLOCK, 0, "listen fd must be non-blocking")
        let cfd = Darwin.accept(lfd, nil, nil)
        XCTAssertEqual(cfd, -1)
        XCTAssertTrue(errno == EAGAIN || errno == EWOULDBLOCK, "got errno \(errno)")
    }
    #endif

    /// BSD accepted sockets inherit O_NONBLOCK from the listen fd; the channel's
    /// frame I/O is blocking by design, so the accepted fd must be reset. A
    /// non-blocking accepted fd would make `receive()` fail with EAGAIN.
    func testAcceptedConnectionIsBlocking() throws {
        let url = tempSocketURL()
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }
        let client = MCPSocketClient(socketURL: url)
        try client.connect()
        defer { client.disconnect() }
        let conn = try listener.accept(timeoutSeconds: 5)   // already queued; hang guard only
        defer { conn.close() }
        #if DEBUG
        XCTAssertEqual(fcntl(conn.testHookFd, F_GETFL, 0) & O_NONBLOCK, 0,
                       "accepted fd must not inherit O_NONBLOCK")
        #endif
        // Behavioural check too: a frame the client sends is read by a plain
        // blocking receive (a non-blocking fd would throw .io(EAGAIN) if it ran
        // before the bytes arrived; here they are already buffered, so this
        // simply proves the round trip still works end to end).
        try client.send(Data("ping".utf8))
        XCTAssertEqual(try conn.receive(), Data("ping".utf8))
    }

    /// An unbounded accept (`timeoutSeconds == nil`) must notice `stop()` even
    /// though close(2) does not wake a poller: it polls in slices (here 1 ms) and
    /// re-reads the listener state each time, then reports `.closed`.
    func testUnboundedAcceptEndsWithClosedAfterStop() throws {
        let listener = MCPSocketListener(socketURL: tempSocketURL(), pollSliceMilliseconds: 1)
        try listener.start(backlog: 1)
        let outcome = DispatchSemaphore(value: 0)
        var thrown: Error?
        // Same QoS as the waiting test thread (avoids a priority-inversion report).
        DispatchQueue.global(qos: .userInteractive).async {
            do { _ = try listener.accept() } catch { thrown = error }
            outcome.signal()
        }
        listener.stop()
        // Event-based: returns as soon as the accept thread observes the stop.
        XCTAssertEqual(outcome.wait(timeout: .now() + 30), .success, "unbounded accept never noticed stop()")
        XCTAssertEqual(thrown as? MCPSocketChannelError, .closed)
    }
}
