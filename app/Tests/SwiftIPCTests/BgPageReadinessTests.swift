import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// Tests for the bg-page readiness tracking added in the cold-launch fix.
///
/// Coverage:
///   - `isBgPageReady` starts `false` and flips to `true` when a Hello arrives.
///   - `waitForBgPageReady` resolves when Hello is delivered.
///   - `waitForBgPageReady` times out when no Hello arrives.
///   - `isBgPageReady` resets to `false` on .appex disconnect.
///   - Subsequent Hello receipts are idempotent (flag stays `true`; waiters
///     already woken don't re-fire).
///   - Multiple concurrent `waitForBgPageReady` waiters are all resolved
///     by a single Hello.
final class BgPageReadinessTests: XCTestCase {

    // MARK: - Helpers (mirrors IPCMailboxTests.FakeMailboxPeer)

    /// Minimal in-test Unix-socket client.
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

    private func makeSocketURL() -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-bgready-\(UUID().uuidString.prefix(8)).sock")
    }

    private func makeHello() -> Envelope {
        .hello(Hello(
            v: mailboxProtocolVersion,
            id: UUID().uuidString,
            kind: "hello",
            extensionVersion: "1.0.0-test",
            userAgent: "TestAgent/1.0"
        ))
    }

    /// Spin up an `IPCMailbox` and a connected `FakeMailboxPeer`.
    private func makeConnectedPair() async throws -> (IPCMailbox, FakeMailboxPeer) {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()

        let peer = try FakeMailboxPeer(socketURL: url)

        for _ in 0 ..< 50 {
            if mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)  // 20ms
        }
        XCTAssertTrue(mailbox.isConnected, "mailbox did not accept the peer in time")
        return (mailbox, peer)
    }

    // MARK: - Tests

    /// `isBgPageReady` starts `false` before any Hello has been received.
    func testIsBgPageReadyStartsFalse() throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        XCTAssertFalse(mailbox.isBgPageReady,
                       "isBgPageReady should be false before any Hello is received")
    }

    /// `isBgPageReady` becomes `true` when the peer sends a Hello envelope.
    func testIsBgPageReadyFlipsOnHello() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        XCTAssertFalse(mailbox.isBgPageReady, "should be false before Hello")

        try peer.send(makeHello())

        // Give the read source + deliver() time to run on ipcQueue.
        for _ in 0 ..< 50 {
            if mailbox.isBgPageReady { break }
            try await Task.sleep(nanoseconds: 20_000_000)  // 20ms
        }
        XCTAssertTrue(mailbox.isBgPageReady, "isBgPageReady should be true after Hello")
    }

    /// `waitForBgPageReady` resolves promptly when a Hello envelope is sent.
    func testWaitForBgPageReadyResolvesOnHello() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        let waitTask = Task { try await mailbox.waitForBgPageReady(timeout: 5.0) }

        // Let the waiter register before we send Hello.
        try await Task.sleep(nanoseconds: 50_000_000)  // 50ms

        try peer.send(makeHello())

        let start = Date()
        try await waitTask.value
        XCTAssertLessThan(Date().timeIntervalSince(start), 2.0,
                          "waitForBgPageReady should resolve promptly after Hello")
    }

    /// `waitForBgPageReady` times out with `ETIMEDOUT` when no Hello arrives.
    func testWaitForBgPageReadyTimesOut() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        let start = Date()
        do {
            try await mailbox.waitForBgPageReady(timeout: 0.15)
            XCTFail("expected ETIMEDOUT")
        } catch let err as POSIXError where err.code == .ETIMEDOUT {
            // Expected.
        } catch {
            XCTFail("expected ETIMEDOUT, got \(error)")
        }
        XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(start), 0.05,
                                    "waitForBgPageReady returned too quickly — should wait")
    }

    /// `waitForBgPageReady` returns immediately when `isBgPageReady` is
    /// already `true` (Hello was received before the call).
    func testWaitForBgPageReadyReturnsImmediatelyWhenAlreadyReady() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        // Send Hello and let it be processed.
        try peer.send(makeHello())
        for _ in 0 ..< 50 {
            if mailbox.isBgPageReady { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(mailbox.isBgPageReady, "prerequisite: Hello must be processed")

        // Now call waitForBgPageReady — it must return immediately.
        let start = Date()
        try await mailbox.waitForBgPageReady(timeout: 5.0)
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.5,
                          "waitForBgPageReady should return immediately when already ready")
    }

    /// `isBgPageReady` resets to `false` when the .appex disconnects.
    func testIsBgPageReadyResetOnDisconnect() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop() }

        // Bring bg page to ready state.
        try peer.send(makeHello())
        for _ in 0 ..< 50 {
            if mailbox.isBgPageReady { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(mailbox.isBgPageReady, "prerequisite: should be ready after Hello")

        // Disconnect the peer — simulates .appex disconnect.
        peer.close()
        for _ in 0 ..< 100 {
            if !mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertFalse(mailbox.isConnected, "prerequisite: mailbox should see disconnect")

        // isBgPageReady must be reset.
        XCTAssertFalse(mailbox.isBgPageReady,
                       "isBgPageReady should be false after .appex disconnect")
    }

    /// Receiving multiple Hello envelopes is idempotent: `isBgPageReady`
    /// stays `true` and no duplicate waiter wakeups occur.
    func testSubsequentHellosAreIdempotent() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        // First Hello → flips to true, resolves waiters.
        let waitTask = Task { try await mailbox.waitForBgPageReady(timeout: 5.0) }
        try await Task.sleep(nanoseconds: 50_000_000)
        try peer.send(makeHello())
        try await waitTask.value  // must succeed

        XCTAssertTrue(mailbox.isBgPageReady, "should be ready after first Hello")

        // Second Hello — must not throw or crash; flag stays true.
        try peer.send(makeHello())
        try await Task.sleep(nanoseconds: 100_000_000)  // give deliver() time to run
        XCTAssertTrue(mailbox.isBgPageReady,
                      "isBgPageReady should remain true after a second Hello")
    }

    /// Multiple concurrent `waitForBgPageReady` waiters must all be resolved
    /// when a single Hello arrives.
    func testMultipleConcurrentWaitersAllResolveOnHello() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }

        async let w1: Void = mailbox.waitForBgPageReady(timeout: 5.0)
        async let w2: Void = mailbox.waitForBgPageReady(timeout: 5.0)
        async let w3: Void = mailbox.waitForBgPageReady(timeout: 5.0)

        try await Task.sleep(nanoseconds: 50_000_000)  // let waiters register

        try peer.send(makeHello())

        let start = Date()
        _ = try await (w1, w2, w3)
        XCTAssertLessThan(Date().timeIntervalSince(start), 2.0,
                          "all waiters should resolve promptly after Hello")
    }

    /// A `waitForBgPageReady` waiter that is parked when the .appex disconnects
    /// should NOT be failed — it should keep waiting for the next Hello.
    /// This mirrors the `awaitResponse` / `receiveAny` design: the .appex
    /// connection is transient; a disconnect does not mean no Hello is coming.
    func testWaiterSurvivesDisconnectAndResolvesOnNextHello() async throws {
        let url = makeSocketURL()
        let mailbox = IPCMailbox(socketURL: url)
        try mailbox.start()
        defer { mailbox.stop() }

        // Start waiting before any peer connects.
        let waitTask = Task { try await mailbox.waitForBgPageReady(timeout: 5.0) }
        try await Task.sleep(nanoseconds: 50_000_000)

        // Connect peer1, disconnect immediately without sending Hello.
        let peer1 = try FakeMailboxPeer(socketURL: url)
        for _ in 0 ..< 50 {
            if mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        peer1.close()
        for _ in 0 ..< 100 {
            if !mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        // waitTask should still be alive (not failed by the disconnect).
        XCTAssertFalse(waitTask.isCancelled, "waitTask should not have been cancelled")

        // Connect peer2, this time send Hello.
        let peer2 = try FakeMailboxPeer(socketURL: url)
        defer { peer2.close() }
        for _ in 0 ..< 50 {
            if mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        try peer2.send(makeHello())

        // The waiter must resolve.
        let start = Date()
        try await waitTask.value
        XCTAssertLessThan(Date().timeIntervalSince(start), 2.0,
                          "waiter should resolve after Hello from peer2")
    }
}
