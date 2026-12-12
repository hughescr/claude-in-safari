import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// `ToolDispatcher` re-sends an in-flight request when the background page's
/// startup hello arrives after the send (a loading page can accept
/// `dispatchMessage` without error and still drop it), and waits for a
/// startup hello before the first send when it had to launch Safari.
///
/// Every test drives the public `call()` against a real listening mailbox fed
/// by a `FakeMailboxPeer`; `dispatchMessageOverride` records each send and can
/// hold its completion back. The barriers are mailbox state observers (the
/// parked hello and response waiters, the delivery count), the recorder's send
/// count and test hooks; no deadline fires unless a test fires it, and
/// expectation timeouts are hang guards only.
final class StartupHelloResendTests: XCTestCase {
    typealias FakeMailboxPeer = IPCMailboxTests.FakeMailboxPeer

    private let uuid = "A1B2C3D4E5F6"
    private let timeouts = ManualMailboxTimeouts()

    /// Records every `dispatchMessage` userInfo and completes it with the
    /// queued results (then `nil`, i.e. accepted) — except sends from
    /// `holdFrom` on, whose completions are held until `releaseHeld()`.
    final class DispatchRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var sent: [[String: Any]] = []
        private var results: [Error?]
        private var observers: [(Int, XCTestExpectation)] = []
        private var holdFrom = Int.max
        private var held: [(Error?) -> Void] = []
        /// Runs on the sending task with the 1-based send number, before the
        /// send completes. Set before the call starts.
        var onSend: ((Int) -> Void)?

        init(results: [Error?]) { self.results = results }

        func record(_ userInfo: [String: Any], completion: @escaping (Error?) -> Void) {
            let (number, result, hold, ready): (Int, Error?, Bool, [XCTestExpectation]) = lock.withLock {
                sent.append(userInfo)
                let result = results.isEmpty ? nil : results.removeFirst()
                let hold = sent.count >= holdFrom
                if hold { held.append(completion) }
                let ready = observers.filter { sent.count >= $0.0 }.map(\.1)
                observers.removeAll { sent.count >= $0.0 }
                return (sent.count, result, hold, ready)
            }
            for expectation in ready { expectation.fulfill() }
            onSend?(number)
            if !hold { completion(result) }
        }

        /// Hold the completion of send `number` and of every later send.
        func holdCompletions(fromSend number: Int) { lock.withLock { holdFrom = number } }

        /// Complete every held send (as accepted) and stop holding.
        func releaseHeld() {
            let completions = lock.withLock {
                defer { held = []; holdFrom = Int.max }
                return held
            }
            for completion in completions { completion(nil) }
        }

        var userInfos: [[String: Any]] { lock.withLock { sent } }

        func waitForCount(_ count: Int, file: StaticString = #filePath, line: UInt = #line) async {
            let reached = XCTestExpectation(description: "\(count) dispatchMessage calls")
            lock.withLock {
                if sent.count >= count { reached.fulfill() } else { observers.append((count, reached)) }
            }
            let result = await XCTWaiter.fulfillment(of: [reached], timeout: 2)
            XCTAssertEqual(result, .completed, file: file, line: line)
        }
    }

    private struct Harness {
        let mailbox: IPCMailbox
        let peer: FakeMailboxPeer
        let dispatcher: ToolDispatcher
        let recorder: DispatchRecorder

        func stop() {
            peer.close()
            mailbox.stop()
        }
    }

    private func makeHarness(results: [Error?] = []) async throws -> Harness {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-resend-\(UUID().uuidString.prefix(8)).sock")
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        let peer = try FakeMailboxPeer(socketURL: url)
        await mailbox.waitForTestState { $0.connected }
        let dispatcher = ToolDispatcher(mailbox: mailbox, registry: try ToolRegistry(bundle: .main), mcpUuid: uuid)
        dispatcher.pageDiffEnabled = false   // one request per call: the sends under test
        let recorder = DispatchRecorder(results: results)
        dispatcher.isSafariRunning = { true }   // no cold-launch pre-check unless a test asks
        dispatcher.openApplicationOverride = { nil }
        dispatcher.retrySleep = { _ in }
        dispatcher.dispatchMessageOverride = { recorder.record($0, completion: $1) }
        return Harness(mailbox: mailbox, peer: peer, dispatcher: dispatcher, recorder: recorder)
    }

    private func startCall(_ dispatcher: ToolDispatcher) -> Task<JSONValue, Error> {
        Task {
            try await dispatcher.call(name: "navigate", params: .object(["url": .string("https://example.com")]))
        }
    }

    /// A request big enough to travel as several fragments.
    private func startLargeCall(_ dispatcher: ToolDispatcher) -> Task<JSONValue, Error> {
        let text = String(repeating: "ü", count: FragmentLimits.sliceBytes)   // 2 bytes each
        return Task {
            try await dispatcher.call(name: "javascript_tool", params: .object([
                "action": .string("javascript_exec"), "text": .string(text), "tabId": .int(1)
            ]))
        }
    }

    /// The call's outcome once it settles, or nil (after a failed hang guard)
    /// if it does not settle without help.
    private func settled(
        _ call: Task<JSONValue, Error>, file: StaticString = #filePath, line: UInt = #line
    ) async -> Result<JSONValue, Error>? {
        let done = XCTestExpectation(description: "call settled")
        let watcher = Task { () -> Result<JSONValue, Error> in
            let result = await call.result
            done.fulfill()
            return result
        }
        let outcome = await XCTWaiter.fulfillment(of: [done], timeout: 2)
        XCTAssertEqual(outcome, .completed, "hang guard: the call did not settle", file: file, line: line)
        guard outcome == .completed else { return nil }
        return await watcher.value
    }

    private func startupHello() -> Envelope {
        .hello(Hello(v: mailboxProtocolVersion, id: UUID().uuidString, kind: "hello",
                     extensionVersion: "1.0.0-test", userAgent: "TestAgent/1.0"))
    }

    /// Deliver a startup hello from a synchronous seam and block until the
    /// mailbox counted it (hang guard only).
    private func deliverHelloAndWait(_ harness: Harness, count: UInt64) {
        let counted = DispatchSemaphore(value: 0)
        harness.mailbox.testHookObserveState({ $0.startupHellos == count }) { counted.signal() }
        do { try harness.peer.send(startupHello()) } catch { XCTFail("hello send: \(error)") }
        XCTAssertEqual(counted.wait(timeout: .now() + 2), .success)
    }

    /// The request id carried by the first fragment sequence that was sent.
    private func requestId(_ harness: Harness) throws -> String {
        let reassembler = FragmentReassembler()
        for userInfo in harness.recorder.userInfos {
            let fragment = try XCTUnwrap(FragmentCodec.decode(foundationObject: userInfo))
            guard case .complete(_, _, let message) = reassembler.accept(fragment) else { continue }
            guard case .toolRequest(let request) = try MailboxFraming.decodeEnvelope(message) else { break }
            return request.id
        }
        XCTFail("request did not reassemble")
        throw POSIXError(.EINVAL)
    }

    private func respond(_ harness: Harness, result: JSONValue = .string("done")) throws {
        try harness.peer.send(.toolResponse(.okResponse(id: try requestId(harness), mcpUuid: uuid, result: result)))
    }

    private func sameSends(_ lhs: [String: Any]?, _ rhs: [String: Any]?) -> Bool {
        guard let lhs, let rhs else { return false }
        return NSDictionary(dictionary: lhs).isEqual(to: rhs)
    }

    // MARK: - (a) accepted-but-dropped request is re-sent on the startup hello

    func testStartupHelloAfterAcceptedSendResendsOnceAndCallCompletes() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = startCall(harness.dispatcher)
        // The re-sender parks only after the first send completed.
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }
        XCTAssertEqual(harness.recorder.userInfos.count, 1)

        try harness.peer.send(startupHello())
        await harness.recorder.waitForCount(2)
        let sends = harness.recorder.userInfos
        XCTAssertTrue(sameSends(sends[0], sends[1]), "the re-send is the identical fragment sequence")

        try respond(harness)
        let result = try await call.value
        XCTAssertEqual(result, .string("done"))
        XCTAssertEqual(harness.recorder.userInfos.count, 2, "exactly one re-send")
        XCTAssertEqual(timeouts.count, 1, "only the response deadline was scheduled")
        await harness.mailbox.waitForTestState { $0.startupHelloWaiters == 0 && $0.responseWaiters == 0 }
    }

    // MARK: - mayLaunch: false (the diagnostic hop after a failed action)

    /// Safari not running: nothing is sent (`dispatchMessage` would launch
    /// it), nothing is launched, no hello is awaited.
    func testNoLaunchHop_safariNotRunning_sendsNothing() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        harness.dispatcher.isSafariRunning = { false }
        harness.dispatcher.openApplicationOverride = { XCTFail("Safari was launched"); return nil }
        do {
            _ = try await harness.dispatcher.dispatchViaSafari(name: "read_page", params: .object(["tabId": .int(1)]),
                                                               timeout: 3, mayLaunch: false)
            XCTFail("expected browser_unavailable")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.code, .browserUnavailable)
        }
        XCTAssertEqual(harness.recorder.userInfos.count, 0)
        XCTAssertEqual(timeouts.count, 0, "no response deadline and no hello wait")
    }

    /// A failed send is not retried and launches nothing; a startup hello
    /// that arrives while the response is awaited re-sends nothing; the
    /// response wait is the hop's own timeout.
    func testNoLaunchHop_failedSendIsNotRetried_andHelloDoesNotResend() async throws {
        let failing = try await makeHarness(results: [NSError(domain: "SFErrorDomain", code: 1)])
        defer { failing.stop() }
        failing.dispatcher.openApplicationOverride = { XCTFail("Safari was launched"); return nil }
        do {
            _ = try await failing.dispatcher.dispatchViaSafari(name: "read_page", params: .object(["tabId": .int(1)]),
                                                               timeout: 3, mayLaunch: false)
            XCTFail("expected browser_unavailable")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.code, .browserUnavailable)
        }
        XCTAssertEqual(failing.recorder.userInfos.count, 1, "one send, no retry")

        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = Task {
            try await harness.dispatcher.dispatchViaSafari(name: "read_page", params: .object(["tabId": .int(1)]),
                                                           timeout: 3, mayLaunch: false)
        }
        await harness.recorder.waitForCount(1)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 }
        XCTAssertEqual((0..<timeouts.count).map { timeouts.delay($0) }, [3, 3], "each hop's own deadline, nothing else")
        deliverHelloAndWait(harness, count: 1)
        XCTAssertEqual(harness.recorder.userInfos.count, 1, "no re-send on the hello")
        try respond(harness)
        _ = try await call.value
        XCTAssertEqual(harness.recorder.userInfos.count, 1)
        await harness.mailbox.waitForTestState { $0.startupHelloWaiters == 0 && $0.responseWaiters == 0 }
    }

    // MARK: - (b) directed hellos and heartbeats never trigger a re-send

    func testDirectedHelloAndHeartbeatDoNotResend() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = startCall(harness.dispatcher)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }

        try harness.peer.send(.hello(Hello(v: mailboxProtocolVersion, id: "directed", kind: "hello",
                                           extensionVersion: "1", userAgent: "UA", mcpUuid: uuid)))
        try harness.peer.send(.heartbeat(Heartbeat(v: mailboxProtocolVersion, id: "hb", kind: "heartbeat", uptimeMs: 1)))
        // Both delivered, and the re-sender's waiter was never woken.
        await harness.mailbox.waitForTestState {
            $0.deliveries == 2 && $0.startupHellos == 0 && $0.startupHelloWaiters == 1
        }

        try respond(harness)
        _ = try await call.value
        XCTAssertEqual(harness.recorder.userInfos.count, 1)
    }

    // MARK: - (c) a hello that arrived before the call is not a reason to re-send

    func testHelloBeforeCallDoesNotResend() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        try harness.peer.send(startupHello())
        await harness.mailbox.waitForTestState { $0.startupHellos == 1 }

        let call = startCall(harness.dispatcher)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }
        XCTAssertEqual(harness.recorder.userInfos.count, 1)

        try respond(harness)
        _ = try await call.value
        XCTAssertEqual(harness.recorder.userInfos.count, 1)
    }

    // MARK: - (d) at most `maxStartupHelloResends` re-sends per call

    func testResendCapHoldsAfterThreeHellos() async throws {
        XCTAssertEqual(ToolDispatcher.maxStartupHelloResends, 2)
        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = startCall(harness.dispatcher)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }

        try harness.peer.send(startupHello())
        await harness.recorder.waitForCount(2)
        // Re-parked for the next hello.
        await harness.mailbox.waitForTestState { $0.startupHellos == 1 && $0.startupHelloWaiters == 1 }

        try harness.peer.send(startupHello())
        await harness.recorder.waitForCount(3)

        // Cap reached: the re-sender returned without parking again, so this
        // hello has no waiter to wake.
        try harness.peer.send(startupHello())
        await harness.mailbox.waitForTestState { $0.startupHellos == 3 && $0.startupHelloWaiters == 0 }

        try respond(harness)
        _ = try await call.value
        XCTAssertEqual(harness.recorder.userInfos.count, 3, "first send + 2 re-sends")
    }

    // MARK: - (e) a response that arrives first leaves no hello waiter

    func testResponseFirstLeavesNoHelloWaiterAndLaterHelloDoesNotResend() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = startCall(harness.dispatcher)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }

        try respond(harness)
        _ = try await call.value
        await harness.mailbox.waitForTestState { $0.startupHelloWaiters == 0 && $0.responseWaiters == 0 }

        try harness.peer.send(startupHello())
        await harness.mailbox.waitForTestState { $0.startupHellos == 1 }
        XCTAssertEqual(harness.recorder.userInfos.count, 1)
    }

    // MARK: - (f) the timeout path leaves no waiter

    func testTimeoutLeavesNoWaiters() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = startCall(harness.dispatcher)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }
        await timeouts.waitForCount(1)
        XCTAssertEqual(timeouts.delay(0), 30, "the response deadline")
        timeouts.fire(0)

        do {
            _ = try await call.value
            XCTFail("expected mailboxTimeout")
        } catch ToolDispatcher.DispatchError.mailboxTimeout {
            // Expected only after the test fired the deadline.
        }
        await harness.mailbox.waitForTestState { $0.startupHelloWaiters == 0 && $0.responseWaiters == 0 }
        XCTAssertEqual(harness.recorder.userInfos.count, 1)
    }

    // MARK: - (g) a re-send whose completion never fires does not hold the call

    /// The response arrives while a multi-fragment re-send's first fragment
    /// is still in flight (its completion held back): the call returns the
    /// response without waiting for that completion, and the re-send sends
    /// no further fragment.
    func testResponseDuringWithheldResendReturnsWithoutWaitingForIt() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = startLargeCall(harness.dispatcher)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }
        let fragments = harness.recorder.userInfos.count
        XCTAssertGreaterThan(fragments, 1, "the request must span several fragments")

        harness.recorder.holdCompletions(fromSend: fragments + 1)
        try harness.peer.send(startupHello())
        await harness.recorder.waitForCount(fragments + 1)

        try respond(harness)
        guard let outcome = await settled(call) else { return }
        XCTAssertEqual(try outcome.get(), .string("done"))
        let state = await harness.mailbox.currentTestState()
        XCTAssertEqual(state.startupHelloWaiters, 0)
        XCTAssertEqual(state.responseWaiters, 0)

        // The late completion is ignored, and nothing more was sent.
        harness.recorder.releaseHeld()
        XCTAssertEqual(harness.recorder.userInfos.count, fragments + 1, "no fragment after the cancelled one")
    }

    /// Same, but the response deadline fires instead: the call times out at
    /// once rather than waiting for the held completion.
    func testDeadlineDuringWithheldResendTimesOutWithoutWaitingForIt() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = startCall(harness.dispatcher)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }
        harness.recorder.holdCompletions(fromSend: 2)
        try harness.peer.send(startupHello())
        await harness.recorder.waitForCount(2)

        await timeouts.waitForCount(1)
        timeouts.fire(0)
        guard let outcome = await settled(call) else { return }
        XCTAssertThrowsError(try outcome.get()) { error in
            guard case ToolDispatcher.DispatchError.mailboxTimeout = error else {
                return XCTFail("expected mailboxTimeout, got \(error)")
            }
        }
        let state = await harness.mailbox.currentTestState()
        XCTAssertEqual(state.startupHelloWaiters, 0)
        XCTAssertEqual(state.responseWaiters, 0)
        harness.recorder.releaseHeld()
    }

    // MARK: - (h) cancelling the call ends it promptly and leaves no waiter

    /// Cancelled while the re-sender is parked on its hello wait. `call()`
    /// returning is what releases the MCP server's tools-call limiter slot
    /// (`MCPServer.handleToolsCall` holds it for exactly that long).
    func testCancelWhileResenderParkedEndsCallAndLeavesNoWaiter() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = startCall(harness.dispatcher)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }

        call.cancel()
        guard let outcome = await settled(call) else { return }
        XCTAssertThrowsError(try outcome.get()) { XCTAssertTrue($0 is CancellationError, "got \($0)") }
        let state = await harness.mailbox.currentTestState()
        XCTAssertEqual(state.startupHelloWaiters, 0)
        XCTAssertEqual(state.responseWaiters, 0)
        XCTAssertEqual(harness.recorder.userInfos.count, 1)
    }

    /// Cancelled while a re-send is in flight with its completion held back.
    func testCancelDuringWithheldResendEndsCallAndLeavesNoWaiter() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let call = startCall(harness.dispatcher)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }
        harness.recorder.holdCompletions(fromSend: 2)
        try harness.peer.send(startupHello())
        await harness.recorder.waitForCount(2)

        call.cancel()
        guard let outcome = await settled(call) else { return }
        XCTAssertThrowsError(try outcome.get()) { XCTAssertTrue($0 is CancellationError, "got \($0)") }
        let state = await harness.mailbox.currentTestState()
        XCTAssertEqual(state.startupHelloWaiters, 0)
        XCTAssertEqual(state.responseWaiters, 0)
        harness.recorder.releaseHeld()
        XCTAssertEqual(harness.recorder.userInfos.count, 2)
    }

    // MARK: - (i) the response waiter registers before the first send

    /// With the response waiter's registration held back, nothing is sent;
    /// once it registers, a startup hello that lands during the first send
    /// (after the generation read, before the re-sender looks) is re-sent
    /// for, because the re-sender never mistakes "not yet registered" for
    /// "settled".
    func testHelloDuringFirstSendResendsBecauseWaiterRegisteredFirst() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let reached = XCTestExpectation(description: "response registration reached")
        let (latch, release) = AsyncStream<Never>.makeStream()
        harness.mailbox.testHookBeforeResponseRegistration = {
            reached.fulfill()
            for await _ in latch {}
        }
        let mailbox = harness.mailbox
        harness.recorder.onSend = { [self] number in
            guard number == 1 else { return }
            XCTAssertEqual(mailbox.pendingResponsesCount, 1, "registered before the first send")
            deliverHelloAndWait(harness, count: 1)
        }

        let call = startCall(harness.dispatcher)
        let atRegistration = await XCTWaiter.fulfillment(of: [reached], timeout: 2)
        XCTAssertEqual(atRegistration, .completed)
        // A full socket round trip while registration is held: still no send.
        try harness.peer.send(.heartbeat(Heartbeat(v: mailboxProtocolVersion, id: "hb", kind: "heartbeat", uptimeMs: 1)))
        await harness.mailbox.waitForTestState { $0.deliveries == 1 }
        XCTAssertTrue(harness.recorder.userInfos.isEmpty, "nothing is sent before the response waiter registers")

        release.finish()
        await harness.recorder.waitForCount(2)
        try respond(harness)
        _ = try await call.value
        XCTAssertEqual(harness.recorder.userInfos.count, 2, "first send + one re-send")
    }

    // MARK: - (j) cold-launch pre-check

    /// Safari is not running: the dispatcher launches it, waits for a startup
    /// hello newer than the one it read first, and only then sends. That
    /// hello came before the send, so it is no reason to re-send.
    func testColdLaunchPreCheckWaitsForStartupHelloThenSends() async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        let launched = XCTestExpectation(description: "Safari launched")
        harness.dispatcher.isSafariRunning = { false }
        harness.dispatcher.openApplicationOverride = { launched.fulfill(); return nil }

        let call = startCall(harness.dispatcher)
        await fulfillment(of: [launched], timeout: 2)
        await harness.mailbox.waitForTestState { $0.startupHelloWaiters == 1 && $0.responseWaiters == 0 }
        await timeouts.waitForCount(1)
        XCTAssertEqual(timeouts.delay(0), 25, "the pre-check's hello wait")
        XCTAssertTrue(harness.recorder.userInfos.isEmpty, "no send before the hello")

        try harness.peer.send(startupHello())
        await harness.recorder.waitForCount(1)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }
        try respond(harness)
        _ = try await call.value
        XCTAssertEqual(harness.recorder.userInfos.count, 1)
    }

    /// A startup hello that lands after the generation read but before the
    /// pre-check parks (here: while Safari's running state is being checked,
    /// and while Safari is being launched) is not missed: no deadline is
    /// fired, and the call still proceeds to send.
    func testColdLaunchHelloBeforePreCheckParksDoesNotStall() async throws {
        for during in ["isSafariRunning", "openApplication"] {
            let harness = try await makeHarness()
            defer { harness.stop() }
            harness.dispatcher.isSafariRunning = { [self] in
                if during == "isSafariRunning" { deliverHelloAndWait(harness, count: 1) }
                return false
            }
            harness.dispatcher.openApplicationOverride = { [self] in
                if during == "openApplication" { deliverHelloAndWait(harness, count: 1) }
                return nil
            }

            let call = startCall(harness.dispatcher)
            await harness.recorder.waitForCount(1)
            await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }
            try respond(harness)
            guard let outcome = await settled(call) else { return }
            XCTAssertEqual(try outcome.get(), .string("done"), "hello during \(during)")
            XCTAssertEqual(harness.recorder.userInfos.count, 1, "hello during \(during)")
        }
    }

    /// Safari is running, but the running-application list leaves it out on
    /// the read that decides the cold-launch wait (as the real list does for a
    /// moment while another process checks out of Launch Services). Safari's
    /// process was seen on an earlier read and has not exited, so it counts as
    /// running: the call sends at once, with no Safari launch and no 25 s wait
    /// for a startup hello that a running page never sends.
    func testMomentarilyUnlistedSafariSendsWithoutColdLaunchWait() async throws {
        final class FlickeringList: @unchecked Sendable {
            private let lock = NSLock()
            private var listsSafari = true
            func read() -> [pid_t] { lock.withLock { listsSafari ? [4242] : [] } }
            func dropSafari() { lock.withLock { listsSafari = false } }
        }
        let list = FlickeringList()
        let probe = RunningApplicationProbe(
            name: "Safari",
            executableName: "Safari",
            list: { list.read() },
            pidState: { _ in .alive(name: "Safari") },
            kernelTable: { .denied(errno: EPERM) },
            log: { _ in }
        )
        XCTAssertEqual(probe.read(), .listed(pid: 4242), "an earlier call saw Safari")
        list.dropSafari()
        try await assertSendsWithoutColdLaunchWait(probe: probe)
    }

    /// The same, for a worker whose first read is already a miss: nothing was
    /// seen earlier, and the kernel's process table has Safari.
    func testFirstReadMissWithSafariInTheKernelTableSendsWithoutColdLaunchWait() async throws {
        let probe = RunningApplicationProbe(
            name: "Safari",
            executableName: "Safari",
            list: { [] },
            pidState: { _ in .gone },
            kernelTable: { .processes([.init(pid: 4242, name: "Safari")]) },
            log: { _ in }
        )
        try await assertSendsWithoutColdLaunchWait(probe: probe)
    }

    /// With `probe` answering whether Safari is running, a call sends at once:
    /// Safari is not launched and no 25 s startup-hello wait is scheduled.
    private func assertSendsWithoutColdLaunchWait(probe: RunningApplicationProbe) async throws {
        let harness = try await makeHarness()
        defer { harness.stop() }
        harness.dispatcher.isSafariRunning = { probe.read().isRunning }
        harness.dispatcher.openApplicationOverride = { XCTFail("Safari was launched"); return nil }

        let call = startCall(harness.dispatcher)
        await harness.recorder.waitForCount(1)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 }
        XCTAssertFalse(
            (0..<timeouts.count).contains { timeouts.delay($0) == 25 },
            "no cold-launch hello wait was scheduled"
        )
        try respond(harness)
        _ = try await call.value
        XCTAssertEqual(harness.recorder.userInfos.count, 1)
    }

    // MARK: - Error-retry path and the hello re-send share one hello

    /// The first send fails; the startup hello lands BEFORE the retry path
    /// starts waiting for it. The retry path must not miss it (no deadline is
    /// ever fired here), and the hello re-sender must not re-send for the
    /// hello the retry path already acted on.
    func testRetryPathUsesEarlierHelloAndResenderDoesNotRepeatIt() async throws {
        let harness = try await makeHarness(results: [
            NSError(domain: "SFErrorDomain", code: 1, userInfo: [NSLocalizedDescriptionKey: "simulated"])
        ])
        defer { harness.stop() }
        harness.dispatcher.openApplicationOverride = { [self] in
            // Deliver the hello, and wait until the mailbox counted it, before
            // the retry path parks.
            deliverHelloAndWait(harness, count: 1)
            return nil
        }

        let call = startCall(harness.dispatcher)
        await harness.recorder.waitForCount(2)
        await harness.mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }
        XCTAssertEqual(harness.recorder.userInfos.count, 2, "failed send + one retry, no hello re-send")

        try respond(harness)
        _ = try await call.value
        XCTAssertEqual(harness.recorder.userInfos.count, 2)
    }
}
