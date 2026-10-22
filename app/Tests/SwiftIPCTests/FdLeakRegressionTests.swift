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
/// assert the process-wide open-fd count does not grow. They are deterministic
/// and never wait on wall-clock time: the asynchronous cancel handlers all run
/// on each mailbox's serial `ipcQueue`, which the tests drain explicitly via
/// `IPCMailbox.testHookIPCQueue` before asserting.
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

    /// Run every cancel handler already scheduled on `queues` to completion.
    /// A cancel handler enqueued from inside another queue block lands behind a
    /// `sync {}` submitted in between, so drain a few rounds (chain depth is 2).
    private func drain(_ queues: [DispatchQueue]) {
        for _ in 0..<3 {
            for queue in queues { queue.sync {} }
        }
    }

    private func tempSocketURL(_ tag: String) -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("fdl-\(tag)-\(UInt32.random(in: 0...UInt32.max)).sock")
    }

    private let iterations = 120  // comfortably beyond the 256-fd limit / 2

    /// Warm up first-use lazy fds (logger, dispatch, etc.) so they are not
    /// counted as growth, then return the baseline.
    private func warmedBaseline() throws -> Int {
        let warm = IPCMailbox(socketURL: tempSocketURL("warm"))
        let queue = warm.testHookIPCQueue
        try warm.start()
        warm.stop()
        drain([queue])
        return openFdCount()
    }

    func testIPCMailboxStartStopReleaseDoesNotLeakFds() throws {
        let baseline = try warmedBaseline()
        var queues: [DispatchQueue] = []

        for i in 0..<iterations {
            try autoreleasepool {
                let mailbox = IPCMailbox(socketURL: tempSocketURL("m\(i)"))
                queues.append(mailbox.testHookIPCQueue)
                try mailbox.start()
                mailbox.stop()
                // `mailbox` released at end of scope, before the async
                // cancel handler has necessarily run — the production shape.
            }
        }

        drain(queues)
        let after = openFdCount()
        XCTAssertLessThanOrEqual(
            after, baseline,
            "IPCMailbox leaked \(after - baseline) fd(s) across \(iterations) start/stop/release cycles"
        )
    }

    func testIPCMailboxWithConnectedClientDoesNotLeakFds() throws {
        let baseline = try warmedBaseline()
        var queues: [DispatchQueue] = []

        for i in 0..<40 {
            let url = tempSocketURL("c\(i)")
            let client = MCPSocketClient(socketURL: url)
            try autoreleasepool {
                let mailbox = IPCMailbox(socketURL: url)
                queues.append(mailbox.testHookIPCQueue)
                try mailbox.start()
                try client.connect()
                // No wait for the accept handler: stop() races it by design, and
                // both orders (peer promoted before stop, or still in the
                // backlog) must release every fd.
                mailbox.stop()
            }
            client.disconnect()
        }

        drain(queues)
        let after = openFdCount()
        XCTAssertLessThanOrEqual(after, baseline, "leaked \(after - baseline) fd(s) with connected clients")
    }

    func testIPCMailboxReleasedWithoutStopDoesNotLeakFds() throws {
        let baseline = try warmedBaseline()
        var queues: [DispatchQueue] = []

        for i in 0..<40 {
            try autoreleasepool {
                let mailbox = IPCMailbox(socketURL: tempSocketURL("n\(i)"))
                queues.append(mailbox.testHookIPCQueue)
                try mailbox.start()
                // No stop(): deinit must reclaim listen + lock fds.
            }
        }

        drain(queues)
        let after = openFdCount()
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
                // The connection is already queued in the backlog, so the
                // accept returns immediately; the timeout is only a hang guard.
                let conn = try listener.accept(timeoutSeconds: 2)
                conn.close()
                client.disconnect()
                listener.stop()
            }
        }

        // Listener/client/connection fds close synchronously (stop/deinit), so
        // there is nothing asynchronous to wait for.
        let after = openFdCount()
        XCTAssertLessThanOrEqual(
            after, baseline,
            "MCPSocketListener/Client/Connection leaked \(after - baseline) fd(s)"
        )
    }
}
