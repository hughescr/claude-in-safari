import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// Readiness is driven by real socket Hello/disconnect events; deadlines are
/// fired explicitly. No assertion depends on the machine's scheduling speed.
final class BgPageReadinessTests: XCTestCase {
    typealias FakeMailboxPeer = IPCMailboxTests.FakeMailboxPeer
    private let timeouts = ManualMailboxTimeouts()

    private func makeMailbox() throws -> IPCMailbox {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-bgready-\(UUID().uuidString.prefix(8)).sock")
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        return mailbox
    }

    private func makeHello() -> Envelope {
        .hello(Hello(
            v: mailboxProtocolVersion, id: UUID().uuidString, kind: "hello",
            extensionVersion: "1.0.0-test", userAgent: "TestAgent/1.0"
        ))
    }

    private func connect(_ mailbox: IPCMailbox) async throws -> FakeMailboxPeer {
        let peer = try FakeMailboxPeer(socketURL: URL(fileURLWithPath: mailbox.socketPath))
        await mailbox.waitForTestState { $0.connected }
        return peer
    }

    private func makeConnectedPair() async throws -> (IPCMailbox, FakeMailboxPeer) {
        let mailbox = try makeMailbox()
        return (mailbox, try await connect(mailbox))
    }

    func testIsBgPageReadyStartsFalse() throws {
        let mailbox = try makeMailbox()
        defer { mailbox.stop() }
        XCTAssertFalse(mailbox.isBgPageReady)
    }

    func testIsBgPageReadyFlipsOnHello() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        XCTAssertFalse(mailbox.isBgPageReady)
        try peer.send(makeHello())
        await mailbox.waitForTestState { $0.ready }
        XCTAssertTrue(mailbox.isBgPageReady)
    }

    func testWaitForBgPageReadyResolvesOnHello() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        let waitTask = Task { try await mailbox.waitForBgPageReady(timeout: 5) }
        await mailbox.waitForTestState { $0.readinessWaiters == 1 }
        try peer.send(makeHello())
        try await waitTask.value
    }

    func testWaitForBgPageReadyTimesOut() async throws {
        let mailbox = try makeMailbox()
        defer { mailbox.stop() }
        let waitTask = Task { try await mailbox.waitForBgPageReady(timeout: 15) }
        await mailbox.waitForTestState { $0.readinessWaiters == 1 }
        await timeouts.waitForCount(1)
        XCTAssertEqual(timeouts.delay(0), 15)
        timeouts.fire(0)
        do {
            try await waitTask.value
            XCTFail("expected ETIMEDOUT")
        } catch let error as POSIXError where error.code == .ETIMEDOUT {
            // Expected only after the test explicitly fires the deadline.
        }
    }

    func testWaitForBgPageReadyReturnsImmediatelyWhenAlreadyReady() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        try peer.send(makeHello())
        await mailbox.waitForTestState { $0.ready }
        // No deadline is fired: this can only complete via the ready fast path.
        try await mailbox.waitForBgPageReady(timeout: 5)
    }

    func testIsBgPageReadyResetOnDisconnect() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop() }
        try peer.send(makeHello())
        await mailbox.waitForTestState { $0.ready }
        peer.close()
        await mailbox.waitForTestState { !$0.connected }
        XCTAssertFalse(mailbox.isBgPageReady)
    }

    func testSubsequentHellosAreIdempotent() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        let waitTask = Task { try await mailbox.waitForBgPageReady(timeout: 5) }
        await mailbox.waitForTestState { $0.readinessWaiters == 1 }
        try peer.send(makeHello())
        try await waitTask.value
        try peer.send(makeHello())
        await mailbox.waitForTestState { $0.deliveries == 2 }
        XCTAssertTrue(mailbox.isBgPageReady)
    }

    func testMultipleConcurrentWaitersAllResolveOnHello() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        async let w1: Void = mailbox.waitForBgPageReady(timeout: 5)
        async let w2: Void = mailbox.waitForBgPageReady(timeout: 5)
        async let w3: Void = mailbox.waitForBgPageReady(timeout: 5)
        await mailbox.waitForTestState { $0.readinessWaiters == 3 }
        try peer.send(makeHello())
        _ = try await (w1, w2, w3)
    }

    func testWaiterSurvivesDisconnectAndResolvesOnNextHello() async throws {
        let mailbox = try makeMailbox()
        defer { mailbox.stop() }
        let waitTask = Task { try await mailbox.waitForBgPageReady(timeout: 5) }
        await mailbox.waitForTestState { $0.readinessWaiters == 1 }
        let peer1 = try await connect(mailbox)
        peer1.close()
        await mailbox.waitForTestState { !$0.connected && $0.readinessWaiters == 1 }
        let peer2 = try await connect(mailbox)
        defer { peer2.close() }
        try peer2.send(makeHello())
        try await waitTask.value
        XCTAssertTrue(mailbox.isBgPageReady)
    }
}
