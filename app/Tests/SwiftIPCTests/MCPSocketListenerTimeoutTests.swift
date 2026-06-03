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
}
