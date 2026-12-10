import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// Bg-page readiness is the mailbox's startup-hello generation, driven by real
/// socket Hello/disconnect events; deadlines are fired explicitly. No
/// assertion depends on the machine's scheduling speed.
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

    private func makeHello(mcpUuid: String? = nil) -> Envelope {
        .hello(Hello(
            v: mailboxProtocolVersion, id: UUID().uuidString, kind: "hello",
            extensionVersion: "1.0.0-test", userAgent: "TestAgent/1.0", mcpUuid: mcpUuid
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

    func testGenerationStartsAtZero() throws {
        let mailbox = try makeMailbox()
        defer { mailbox.stop() }
        XCTAssertEqual(mailbox.startupHelloGeneration, 0)
    }

    func testUndirectedHelloAdvancesGeneration() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        try peer.send(makeHello())
        await mailbox.waitForTestState { $0.startupHellos == 1 }
        XCTAssertEqual(mailbox.startupHelloGeneration, 1)
    }

    /// Only the page's startup hello counts: a directed hello answers one of
    /// our requests, and a heartbeat is periodic liveness.
    func testDirectedHelloAndHeartbeatDoNotAdvanceGeneration() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        try peer.send(makeHello(mcpUuid: "A1B2C3D4E5F6"))
        try peer.send(.heartbeat(Heartbeat(v: mailboxProtocolVersion, id: "hb", kind: "heartbeat", uptimeMs: 1)))
        await mailbox.waitForTestState { $0.deliveries == 2 }
        XCTAssertEqual(mailbox.startupHelloGeneration, 0)
    }

    func testWaitResolvesOnStartupHello() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        let waitTask = Task { try await mailbox.waitForStartupHello(after: 0, timeout: 5) }
        await mailbox.waitForTestState { $0.startupHelloWaiters == 1 }
        try peer.send(makeHello())
        let generation = try await waitTask.value
        XCTAssertEqual(generation, 1)
    }

    func testWaitTimesOut() async throws {
        let mailbox = try makeMailbox()
        defer { mailbox.stop() }
        let waitTask = Task { try await mailbox.waitForStartupHello(after: 0, timeout: 15) }
        await mailbox.waitForTestState { $0.startupHelloWaiters == 1 }
        await timeouts.waitForCount(1)
        XCTAssertEqual(timeouts.delay(0), 15)
        timeouts.fire(0)
        do {
            _ = try await waitTask.value
            XCTFail("expected ETIMEDOUT")
        } catch let error as POSIXError where error.code == .ETIMEDOUT {
            // Expected only after the test explicitly fires the deadline.
        }
        await mailbox.waitForTestState { $0.startupHelloWaiters == 0 }
    }

    /// A hello delivered (and its transient connection closed) before the
    /// caller parks is not missed: the generation outlives the connection.
    func testWaitReturnsImmediatelyForHelloThatAlreadyArrived() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop() }
        try peer.send(makeHello())
        await mailbox.waitForTestState { $0.startupHellos == 1 }
        peer.close()
        await mailbox.waitForTestState { !$0.connected }
        XCTAssertEqual(mailbox.startupHelloGeneration, 1, "a disconnect does not reset the generation")
        // No deadline is fired: this can only complete via the fast path.
        let generation = try await mailbox.waitForStartupHello(after: 0, timeout: 5)
        XCTAssertEqual(generation, 1)
    }

    func testEachStartupHelloAdvancesGeneration() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        let waitTask = Task { try await mailbox.waitForStartupHello(after: 0, timeout: 5) }
        await mailbox.waitForTestState { $0.startupHelloWaiters == 1 }
        try peer.send(makeHello())
        _ = try await waitTask.value
        let second = Task { try await mailbox.waitForStartupHello(after: 1, timeout: 5) }
        await mailbox.waitForTestState { $0.startupHelloWaiters == 1 }
        try peer.send(makeHello())
        let generation = try await second.value
        XCTAssertEqual(generation, 2)
    }

    func testMultipleConcurrentWaitersAllResolveOnHello() async throws {
        let (mailbox, peer) = try await makeConnectedPair()
        defer { mailbox.stop(); peer.close() }
        async let w1 = mailbox.waitForStartupHello(after: 0, timeout: 5)
        async let w2 = mailbox.waitForStartupHello(after: 0, timeout: 5)
        async let w3 = mailbox.waitForStartupHello(after: 0, timeout: 5)
        await mailbox.waitForTestState { $0.startupHelloWaiters == 3 }
        try peer.send(makeHello())
        let generations = try await [w1, w2, w3]
        XCTAssertEqual(generations, [1, 1, 1])
    }

    func testWaiterSurvivesDisconnectAndResolvesOnNextHello() async throws {
        let mailbox = try makeMailbox()
        defer { mailbox.stop() }
        let waitTask = Task { try await mailbox.waitForStartupHello(after: 0, timeout: 5) }
        await mailbox.waitForTestState { $0.startupHelloWaiters == 1 }
        let peer1 = try await connect(mailbox)
        peer1.close()
        await mailbox.waitForTestState { !$0.connected && $0.startupHelloWaiters == 1 }
        let peer2 = try await connect(mailbox)
        defer { peer2.close() }
        try peer2.send(makeHello())
        let generation = try await waitTask.value
        XCTAssertEqual(generation, 1)
    }

    func testCancelledWaiterIsRemoved() async throws {
        let mailbox = try makeMailbox()
        defer { mailbox.stop() }
        let waitTask = Task { try await mailbox.waitForStartupHello(after: 0, timeout: nil) }
        await mailbox.waitForTestState { $0.startupHelloWaiters == 1 }
        waitTask.cancel()
        do {
            _ = try await waitTask.value
            XCTFail("expected CancellationError")
        } catch is CancellationError {}
        await mailbox.waitForTestState { $0.startupHelloWaiters == 0 }
    }

    /// The cancellation handler runs BEFORE the operation when the task is
    /// already cancelled; the waiter must then never park (with no timeout it
    /// would otherwise stay registered forever).
    func testWaiterCancelledBeforeRegisteringNeverParks() async throws {
        let mailbox = try makeMailbox()
        defer { mailbox.stop() }
        let finished = XCTestExpectation(description: "cancelled waiter returned")
        let waitTask = Task { () async -> Error? in
            withUnsafeCurrentTask { $0?.cancel() }
            defer { finished.fulfill() }
            do {
                _ = try await mailbox.waitForStartupHello(after: 0, timeout: nil)
                return nil
            } catch {
                return error
            }
        }
        // Hang guard: a waiter that parked would never return.
        let returned = await XCTWaiter.fulfillment(of: [finished], timeout: 2)
        XCTAssertEqual(returned, .completed, "the pre-cancelled waiter parked")
        guard returned == .completed else { return }
        let error = await waitTask.value
        XCTAssertTrue(error is CancellationError, "got \(String(describing: error))")

        // Any registration it had queued has run by now; none is parked.
        let afterCancelled = await mailbox.currentTestState()
        XCTAssertEqual(afterCancelled.startupHelloWaiters, 0)

        // Control: the same snapshot does see a waiter that registers.
        let live = Task { try await mailbox.waitForStartupHello(after: 0, timeout: nil) }
        await mailbox.waitForTestState { $0.startupHelloWaiters == 1 }
        let withLive = await mailbox.currentTestState()
        XCTAssertEqual(withLive.startupHelloWaiters, 1)
        live.cancel()
        do {
            _ = try await live.value
            XCTFail("expected CancellationError")
        } catch is CancellationError {}
        let afterLive = await mailbox.currentTestState()
        XCTAssertEqual(afterLive.startupHelloWaiters, 0)
    }
}
