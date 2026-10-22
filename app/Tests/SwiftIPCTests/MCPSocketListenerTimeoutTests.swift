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
        XCTAssertThrowsError(try listener.accept(timeoutSeconds: 0.3)) { err in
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
    /// no {ready} frame ever arrives. A bounded receive must give up near the
    /// timeout instead of blocking forever.
    func testClientReceiveTimesOutWhenListenerNeverAccepts() throws {
        let url = tempSocketURL()
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }

        let client = MCPSocketClient(socketURL: url)
        try client.connect()                       // lands in the backlog
        defer { client.disconnect() }
        try client.send(Data("{\"mcpUuid\":\"x\"}".utf8))   // does not block

        let start = Date()
        XCTAssertThrowsError(try client.receive(timeoutSeconds: 0.3)) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .timeout)
        }
        let elapsed = Date().timeIntervalSince(start)
        XCTAssertGreaterThanOrEqual(elapsed, 0.25)
        XCTAssertLessThan(elapsed, 3.0)
    }

    func testClientReceiveWithTimeoutReturnsFrameWhenPeerReplies() throws {
        let url = tempSocketURL()
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }

        let client = MCPSocketClient(socketURL: url)
        try client.connect()
        defer { client.disconnect() }

        let conn = try listener.accept(timeoutSeconds: 5)
        defer { conn.close() }
        let payload = Data("{\"ready\":true}".utf8)
        Thread.detachNewThread {
            usleep(50_000)
            try? conn.send(payload)
        }
        let got = try client.receive(timeoutSeconds: 5)
        XCTAssertEqual(got, payload)
    }

    /// A peer that sends a partial frame (length prefix promising more bytes
    /// than ever arrive) must still hit the deadline: the budget covers the
    /// whole frame, not each read. Driven through `MCPSocketFrameIO` over a
    /// socketpair so the test can write a raw, deliberately truncated frame.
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

        let start = Date()
        XCTAssertThrowsError(try MCPSocketFrameIO.readFrame(fd: fds[0], timeoutSeconds: 0.3)) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .timeout)
        }
        let elapsed = Date().timeIntervalSince(start)
        XCTAssertGreaterThanOrEqual(elapsed, 0.25)
        XCTAssertLessThan(elapsed, 3.0)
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
}
