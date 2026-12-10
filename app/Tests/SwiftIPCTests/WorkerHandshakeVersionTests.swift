import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// F2: a new shim meeting an older (pre-fragment) worker, and the reverse,
/// fail fast with a remedy instead of retrying for the 50 s budget. The
/// worker side is driven through a real `MCPSocketListener` in a temp dir
/// standing in for each kind of worker; nothing waits on the clock.
final class WorkerHandshakeVersionTests: XCTestCase {

    private let uuid = "A1B2C3D4E5F6"

    /// A rendezvous whose accepted connection is handled by `worker` on a
    /// background thread; returns the connected shim-side client.
    private func rendezvous(_ worker: @escaping (MCPSocketConnection) -> Void) throws -> (MCPSocketClient, XCTestExpectation, MCPSocketListener) {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-hs-\(UUID().uuidString.prefix(8)).sock")
        let listener = MCPSocketListener(socketURL: url, pollSliceMilliseconds: 10)
        try listener.start(backlog: 1)
        let done = expectation(description: "worker side finished")
        DispatchQueue.global().async {
            if let conn = try? listener.accept(timeoutSeconds: 30) { worker(conn) }
            done.fulfill()
        }
        let client = MCPSocketClient(socketURL: url)
        try client.connect()
        return (client, done, listener)
    }

    private func exchange(_ worker: @escaping (MCPSocketConnection) -> Void) throws -> MCPShim.HandshakeReply {
        let (client, done, listener) = try rendezvous(worker)
        defer { listener.stop() }
        let reply = MCPShim.exchangeHandshake(client, mcpUuid: uuid, timeoutSeconds: 30)
        wait(for: [done], timeout: 30)   // hang guard only
        return reply
    }

    // MARK: - Shim side: classifying the worker's answer

    func testThisBuildsWorkerReadyAndRefusalAreRecognised() throws {
        XCTAssertEqual(try exchange { conn in
            _ = try? conn.receive()
            try? conn.send(JSONEncoder().encode(WorkerSessionReply.accepted))
            conn.close()
        }, .ready)
        XCTAssertEqual(try exchange { conn in
            _ = try? conn.receive()
            try? conn.send(JSONEncoder().encode(WorkerSessionReply.refused("shutting_down")))
            conn.close()
        }, .refused)
    }

    /// A 4187cd8-era worker reads the first fragment frame as its
    /// `{"mcpUuid": …}` request; `local` fails its Crockford check, so it
    /// closes without a word (no phantom session).
    func testOlderWorkerRefusingTheFragmentRequestClosesWithoutReply() throws {
        var seenMcpUuid: String?
        XCTAssertEqual(try exchange { conn in
            struct LegacyRequest: Decodable { let mcpUuid: String }
            if let frame = try? MCPSocketFrameIO.readFrame(fd: conn.testHookFd) {
                seenMcpUuid = (try? JSONDecoder().decode(LegacyRequest.self, from: frame))?.mcpUuid
            }
            conn.close()
        }, .closedWithoutReply)
        XCTAssertEqual(seenMcpUuid, FragmentLimits.localChannelMcpUuid)
        XCTAssertNil(MailboxLocation.mcpSocketURL(appGroupId: "group.invalid", mcpUUID: seenMcpUuid ?? ""))
    }

    func testRawUnfragmentedReplyMeansOlderWorker() throws {
        XCTAssertEqual(try exchange { conn in
            _ = try? MCPSocketFrameIO.readFrame(fd: conn.testHookFd)
            try? conn.sendUnfragmentedToOlderPeer(Data(#"{"ready":true}"#.utf8))
            conn.close()
        }, .olderWorker)
    }

    // MARK: - Shim side: the production retry state machine (injected clock)

    /// Injected clock + sleeper for `driveHandshake`: sleeping advances the
    /// clock, nothing waits.
    private final class FakeClock {
        let start = Date(timeIntervalSinceReferenceDate: 1_000)
        lazy var current = start
        var sleeps: [useconds_t] = []
        func now() -> Date { current }
        func sleep(_ micros: useconds_t) {
            sleeps.append(micros)
            current = current.addingTimeInterval(Double(micros) / 1_000_000)
        }
        var elapsed: TimeInterval { current.timeIntervalSince(start) }
    }

    private func drive(_ fake: FakeClock, attempt: (Int) -> MCPShim.HandshakeAttempt) -> MCPShim.HandshakeLoopOutcome {
        MCPShim.driveHandshake(
            deadline: fake.start.addingTimeInterval(MCPShim.relayConnectBudget),
            now: fake.now, sleep: fake.sleep, attempt: attempt
        )
    }

    func testOlderWorkerFloorIsDerivedFromTheWorkerIdleGrace() {
        XCTAssertEqual(MCPShim.silentCloseOutdatedAfter, WorkerSessionManager.defaultIdleGracePeriod + 3)
        XCTAssertEqual(MCPShim.silentCloseOutdatedAfter, 8)
    }

    func testSilentCloseRunMapsEachAttempt() {
        let t0 = Date(timeIntervalSinceReferenceDate: 0)
        var run = MCPShim.SilentCloseRun()
        XCTAssertEqual(run.step(for: .replied(.ready), at: t0), .established)
        XCTAssertEqual(run.step(for: .replied(.olderWorker), at: t0), .finished(.workerOutdated))
        XCTAssertEqual(run.step(for: .replied(.refused), at: t0), .transientRefusal)
        XCTAssertEqual(run.step(for: .replied(.ioFailure), at: t0), .transientRefusal)
        XCTAssertEqual(run.step(for: .replied(.timedOut), at: t0), .liveWorkerMiss)
        XCTAssertEqual(run.step(for: .acceptMiss, at: t0), .liveWorkerMiss)
        XCTAssertEqual(run.step(for: .finished(.needsApproval), at: t0), .finished(.needsApproval))
        XCTAssertNil(run.startedAt)

        let floor = MCPShim.silentCloseOutdatedAfter
        XCTAssertEqual(run.step(for: .replied(.closedWithoutReply), at: t0), .transientRefusal)
        XCTAssertEqual(run.startedAt, t0)
        XCTAssertEqual(run.step(for: .replied(.closedWithoutReply), at: t0.addingTimeInterval(floor - 0.001)), .transientRefusal)
        XCTAssertEqual(run.startedAt, t0, "the run is timed from its FIRST silent close")
        XCTAssertEqual(run.step(for: .replied(.closedWithoutReply), at: t0.addingTimeInterval(floor)), .finished(.workerOutdated))
    }

    /// A raw (unfragmented) reply is an older worker at once: no back-off.
    func testRawReplyEndsTheLoopAtOnce() {
        let fake = FakeClock()
        var attempts = 0
        let outcome = drive(fake) { _ in
            attempts += 1
            return .replied(.olderWorker)
        }
        XCTAssertEqual(outcome, .finished(.workerOutdated))
        XCTAssertEqual(attempts, 1)
        XCTAssertEqual(fake.sleeps, [])
    }

    /// The update-then-restart flow: an older worker whose last session just
    /// dropped keeps refusing silently (real `exchangeHandshake` against a
    /// worker that closes without a word) until it idle-exits 5 s later;
    /// then launchd's relaunch (this build) answers. The call succeeds with
    /// no error, on the unchanged back-off schedule.
    func testOlderWorkerThatIdleExitsIsReplacedAndTheCallSucceeds() {
        let fake = FakeClock()
        var replies: [MCPShim.HandshakeReply] = []
        let outcome = drive(fake) { _ in
            let olderWorkerAlive = fake.elapsed < WorkerSessionManager.defaultIdleGracePeriod
            let reply = (try? self.exchange { conn in
                _ = try? MCPSocketFrameIO.readFrame(fd: conn.testHookFd)
                if !olderWorkerAlive {
                    try? conn.send(JSONEncoder().encode(WorkerSessionReply.accepted))
                }
                conn.close()
            }) ?? .ioFailure
            replies.append(reply)
            return .replied(reply)
        }
        XCTAssertEqual(outcome, .established)
        XCTAssertEqual(replies.last, .ready)
        XCTAssertEqual(replies.dropLast().count, 8, "silent closes at 0, 0.1, 0.3, 0.7, 1.5, 2.5, 3.5, 4.5 s")
        XCTAssertTrue(replies.dropLast().allSatisfy { $0 == .closedWithoutReply })
        XCTAssertEqual(fake.sleeps, [100_000, 200_000, 400_000, 800_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000])
    }

    /// An older worker that never exits: `.workerOutdated` only at the first
    /// silent close at or after the 8 s floor (8.5 s on the back-off), not
    /// after two closes and not at the 50 s budget.
    func testOlderWorkerThatStaysIsOutdatedOnlyAfterTheFloor() {
        let fake = FakeClock()
        var closesAt: [TimeInterval] = []
        let outcome = drive(fake) { _ in
            closesAt.append(fake.elapsed)
            return .replied(.closedWithoutReply)
        }
        XCTAssertEqual(outcome, .finished(.workerOutdated))
        XCTAssertEqual(closesAt.count, 12)
        XCTAssertLessThan(closesAt.dropLast().last ?? .infinity, MCPShim.silentCloseOutdatedAfter)
        XCTAssertGreaterThanOrEqual(closesAt.last ?? 0, MCPShim.silentCloseOutdatedAfter)
        XCTAssertEqual(fake.elapsed, 8.5, accuracy: 0.001)
        XCTAssertEqual(fake.sleeps, [100_000, 200_000, 400_000, 800_000] + Array(repeating: 1_000_000, count: 7))
    }

    /// Any other outcome between silent closes ends the run, so EOF, miss,
    /// EOF never adds up to an older worker, however much time the miss took.
    func testAnInterveningOutcomeRestartsTheSilentCloseRun() {
        let interveners: [MCPShim.HandshakeAttempt] = [.acceptMiss, .replied(.timedOut), .replied(.refused), .replied(.ioFailure)]
        for intervener in interveners {
            let fake = FakeClock()
            var script: [MCPShim.HandshakeAttempt] = [.replied(.closedWithoutReply), intervener, .replied(.closedWithoutReply), .replied(.ready)]
            let outcome = drive(fake) { index in
                // The intervening attempt (say a long accept window) runs
                // the clock past the floor measured from the first close.
                if index == 1 { fake.current = fake.current.addingTimeInterval(MCPShim.silentCloseOutdatedAfter + 1) }
                return script.removeFirst()
            }
            XCTAssertEqual(outcome, .established, "\(intervener) must restart the run")
            XCTAssertEqual(script, [])
        }
    }

    // MARK: - Worker side: the notice an older shim relays

    func testOlderShimNoticeIsKeyedToTheRequestIdAndNamesTheRemedy() throws {
        let line = Data(#"{"jsonrpc":"2.0","id":7,"method":"tools/list"}"#.utf8)
        let notice = WorkerSessionManager.olderShimNotice(requestLine: line)
        XCTAssertEqual(notice.last, 0x0A)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: notice) as? [String: Any])
        XCTAssertEqual(object["id"] as? Int, 7)
        let error = try XCTUnwrap(object["error"] as? [String: Any])
        XCTAssertEqual(error["code"] as? Int, -32603)
        XCTAssertTrue((error["message"] as? String)?.contains("Restart Claude Code") == true)

        let unknown = WorkerSessionManager.olderShimNotice(requestLine: Data("not json".utf8))
        let fallback = try XCTUnwrap(try JSONSerialization.jsonObject(with: unknown) as? [String: Any])
        XCTAssertTrue(fallback["id"] is NSNull)
    }
}
