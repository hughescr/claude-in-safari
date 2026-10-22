import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// Regression tests for the long-lived worker's per-session fd leak.
///
/// The `--worker` process creates one `IPCMailbox` per MCP session and drops
/// the last reference right after `stop()`. The listen DispatchSource's cancel
/// handler used to capture `[weak self]` and close `self.listenFd`; it runs
/// asynchronously AFTER the mailbox is deallocated, so `self` was nil and the
/// listen socket leaked — one fd per finished session, until the launchd soft
/// limit (256) was hit and `accept()` failed.
///
/// These tests start/stop/release many mailboxes (and socket listeners) and
/// assert the process-wide open-fd count does not grow.
final class FdLeakRegressionTests: XCTestCase {

    /// Number of currently open fds in this process.
    private func openFdCount() -> Int {
        let limit = min(Int(getdtablesize()), 16_384)
        var n = 0
        for fd in 0..<limit where fcntl(Int32(fd), F_GETFD) != -1 {
            n += 1
        }
        return n
    }

    /// Wait (bounded) for the fd count to settle at or below `ceiling`.
    /// Cancel handlers run asynchronously on the mailbox's queue, so the
    /// count converges shortly after release rather than instantly.
    private func settledFdCount(atMost ceiling: Int, timeout: TimeInterval = 5) -> Int {
        let deadline = Date().addingTimeInterval(timeout)
        var count = openFdCount()
        while count > ceiling && Date() < deadline {
            usleep(20_000)
            count = openFdCount()
        }
        return count
    }

    private func tempSocketURL(_ tag: String) -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("fdl-\(tag)-\(UInt32.random(in: 0...UInt32.max)).sock")
    }

    private let iterations = 120  // comfortably beyond the 256-fd limit / 2

    func testIPCMailboxStartStopReleaseDoesNotLeakFds() throws {
        // Warm up: first-use lazy fds (logger, dispatch, etc.) must not be
        // counted as growth.
        do {
            let warm = IPCMailbox(socketURL: tempSocketURL("warm"))
            try warm.start()
            warm.stop()
        }
        _ = settledFdCount(atMost: 0, timeout: 0.5)
        let baseline = openFdCount()

        for i in 0..<iterations {
            try autoreleasepool {
                let mailbox = IPCMailbox(socketURL: tempSocketURL("m\(i)"))
                try mailbox.start()
                mailbox.stop()
                // `mailbox` released at end of scope, before the async
                // cancel handler has necessarily run — the production shape.
            }
        }

        let after = settledFdCount(atMost: baseline)
        XCTAssertLessThanOrEqual(
            after, baseline,
            "IPCMailbox leaked \(after - baseline) fd(s) across \(iterations) start/stop/release cycles"
        )
    }

    func testIPCMailboxWithConnectedClientDoesNotLeakFds() throws {
        do {
            let warm = IPCMailbox(socketURL: tempSocketURL("warm"))
            try warm.start()
            warm.stop()
        }
        _ = settledFdCount(atMost: 0, timeout: 0.5)
        let baseline = openFdCount()

        for i in 0..<40 {
            let url = tempSocketURL("c\(i)")
            let client = MCPSocketClient(socketURL: url)
            try autoreleasepool {
                let mailbox = IPCMailbox(socketURL: url)
                try mailbox.start()
                try client.connect()
                // Give the accept handler a moment to promote the peer so the
                // client read source exists when we stop.
                usleep(5_000)
                mailbox.stop()
            }
            client.disconnect()
        }

        let after = settledFdCount(atMost: baseline)
        XCTAssertLessThanOrEqual(after, baseline, "leaked \(after - baseline) fd(s) with connected clients")
    }

    func testIPCMailboxReleasedWithoutStopDoesNotLeakFds() throws {
        do {
            let warm = IPCMailbox(socketURL: tempSocketURL("warm"))
            try warm.start()
            warm.stop()
        }
        _ = settledFdCount(atMost: 0, timeout: 0.5)
        let baseline = openFdCount()

        for i in 0..<40 {
            try autoreleasepool {
                let mailbox = IPCMailbox(socketURL: tempSocketURL("n\(i)"))
                try mailbox.start()
                // No stop(): deinit must reclaim listen + lock fds.
            }
        }

        let after = settledFdCount(atMost: baseline)
        XCTAssertLessThanOrEqual(after, baseline, "leaked \(after - baseline) fd(s) without stop()")
    }

    func testMCPSocketListenerStartStopReleaseDoesNotLeakFds() throws {
        do {
            let warm = MCPSocketListener(socketURL: tempSocketURL("warm"))
            try warm.start(backlog: 1)
            warm.stop()
        }
        let baseline = openFdCount()

        for i in 0..<iterations {
            try autoreleasepool {
                let url = tempSocketURL("l\(i)")
                let listener = MCPSocketListener(socketURL: url)
                try listener.start(backlog: 1)
                let client = MCPSocketClient(socketURL: url)
                try client.connect()
                let conn = try listener.accept(timeoutSeconds: 2)
                conn.close()
                client.disconnect()
                listener.stop()
            }
        }

        let after = settledFdCount(atMost: baseline, timeout: 2)
        XCTAssertLessThanOrEqual(
            after, baseline,
            "MCPSocketListener/Client/Connection leaked \(after - baseline) fd(s)"
        )
    }
}
