import XCTest
import Darwin
import os.log
@testable import ClaudeSafariConnector

/// Hop-level tests of the fragment transport on the Swift side:
///   - hop 1 (app → extension): a large `tool_request` is split across
///     several `dispatchMessage` calls that reassemble to the request;
///   - hops 2-3 (appex → mailbox): `AppexForwarder` forwards each fragment
///     unchanged on its own connection; the mailbox reassembles out-of-order
///     fragments; undirected fragments are broadcast to every session;
///   - hop 4 (worker ↔ shim): messages larger than any frame cross
///     `MCPSocketConnection` / `MCPSocketClient` intact;
///   - the full chain: a `browser_batch` whose steps' responses (~5 MiB
///     each) travel appex → mailbox → dispatcher, and whose >16 MiB MCP
///     result crosses the worker→shim channel intact.
///
/// The extension's half (hop 2 sending, hop 1 receiving) is covered by the
/// TS tests (`tests/unit/bridge/*`); the golden fixtures keep the two
/// splitters/reassemblers identical.
final class FragmentTransportTests: XCTestCase {

    private let uuid = "A1B2C3D4E5F6"
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari.tests", category: "FragmentTransport")
    private let timeouts = ManualMailboxTimeouts()

    private func tempURL(_ suffix: String) -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-frag-\(UUID().uuidString.prefix(8))\(suffix)")
    }

    /// What the extension would send for `env`, already decoded the way the
    /// appex decodes Safari's Foundation tree.
    private func extensionFragments(_ env: Envelope, sliceBytes: Int = FragmentLimits.sliceBytes) throws -> [Fragment] {
        try MailboxFraming.fragments(for: env, sliceBytes: sliceBytes).map {
            try XCTUnwrap(FragmentCodec.decode(foundationObject: FragmentCodec.foundationObject($0)))
        }
    }

    private func screenshotResult(_ index: Int, base64Bytes: Int) -> JSONValue {
        .object([
            "imageId": .string("img_\(index)"),
            "format": .string("png"),
            "dataUrl": .string("data:image/png;base64,\(String(repeating: "A", count: base64Bytes))")
        ])
    }

    // MARK: - Hops 2-3: appex forwarding into the mailbox

    func testOutOfOrderFragmentsOnSeparateConnectionsReassembleInMailbox() async throws {
        let url = tempURL(".sock")
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }

        let response = ToolResponse.okResponse(
            id: "req-ooo", mcpUuid: uuid, result: .string(String(repeating: "é", count: 900_000))
        )
        let fragments = try extensionFragments(.toolResponse(response))
        XCTAssertGreaterThan(fragments.count, 3)
        let waiter = Task { try await mailbox.awaitResponse(id: "req-ooo", timeout: 30) }
        await mailbox.waitForTestState { $0.responseWaiters == 1 }
        for fragment in fragments.reversed() {
            XCTAssertEqual(AppexForwarder.forward(fragment, to: url, logger: logger), .delivered)
        }
        let received = try await waiter.value
        XCTAssertEqual(received, response)
    }

    func testForwardToEndedSessionIsPeerGone() throws {
        let fragment = try extensionFragments(.toolResponse(.okResponse(id: "x", mcpUuid: uuid, result: .null)))[0]
        XCTAssertEqual(AppexForwarder.forward(fragment, to: tempURL(".sock"), logger: logger), .peerGone)
    }

    func testUndirectedHelloIsBroadcastToEverySessionButNotChannels() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("csc-bc-\(UUID().uuidString.prefix(6))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let first = IPCMailbox(socketURL: dir.appendingPathComponent("A1B2C3D4E5F6.sock"), timeoutScheduler: timeouts.schedule)
        let second = IPCMailbox(socketURL: dir.appendingPathComponent("B1B2C3D4E5F6.sock"), timeoutScheduler: timeouts.schedule)
        try first.start()
        try second.start()
        defer { first.stop(); second.stop() }
        // Non-mailbox sockets that must be skipped.
        let accept = MCPSocketListener(socketURL: dir.appendingPathComponent(MailboxLocation.acceptSocketFileName))
        let channel = MCPSocketListener(socketURL: dir.appendingPathComponent("A1B2C3D4E5F6.mcp.sock"))
        try accept.start()
        try channel.start()
        defer { accept.stop(); channel.stop() }

        let hello = Envelope.hello(Hello(v: 2, id: "boot", kind: "hello", extensionVersion: "1", userAgent: "UA"))
        let fragment = try XCTUnwrap(try extensionFragments(hello).first)
        XCTAssertTrue(AppexForwarder.isUndirected(fragment))
        XCTAssertEqual(try AppexForwarder.sessionMailboxes(in: dir).map(\.lastPathComponent).sorted(),
                       ["A1B2C3D4E5F6.sock", "B1B2C3D4E5F6.sock"])
        // Park the startup-hello waiters first, as the cold-launch path does.
        let firstReady = Task { try await first.waitForStartupHello(after: 0, timeout: 30) }
        let secondReady = Task { try await second.waitForStartupHello(after: 0, timeout: 30) }
        await first.waitForTestState { $0.startupHelloWaiters == 1 }
        await second.waitForTestState { $0.startupHelloWaiters == 1 }
        XCTAssertEqual(AppexForwarder.broadcast(fragment, mailboxesDir: dir, logger: logger), 2)
        _ = try await firstReady.value
        _ = try await secondReady.value
    }

    // MARK: - Mailbox reassembly state

    func testMailboxDropsIncompleteMessageAfterTimeoutWithoutNewFragment() async throws {
        var now: TimeInterval = 0
        let lock = NSLock()
        let url = tempURL(".sock")
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule, clock: { lock.withLock { now } })
        try mailbox.start()
        defer { mailbox.stop() }

        let fragments = try extensionFragments(
            .toolResponse(.okResponse(id: "late", mcpUuid: uuid, result: .string("abcdefghij"))), sliceBytes: 16
        )
        XCTAssertEqual(AppexForwarder.forward(fragments[0], to: url, logger: logger), .delivered)
        await mailbox.waitForTestState { $0.pendingFragmentSets == 1 }
        await timeouts.waitForCount(1)
        XCTAssertEqual(timeouts.delay(0), FragmentLimits.reassemblyTimeout)

        lock.withLock { now = FragmentLimits.reassemblyTimeout }
        timeouts.fire(0)
        await mailbox.waitForTestState { $0.pendingFragmentSets == 0 }
    }

    func testMailboxStopDiscardsIncompleteSets() async throws {
        let url = tempURL(".sock")
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        let fragments = try extensionFragments(
            .toolResponse(.okResponse(id: "cut", mcpUuid: uuid, result: .string("abcdefghij"))), sliceBytes: 16
        )
        XCTAssertEqual(AppexForwarder.forward(fragments[0], to: url, logger: logger), .delivered)
        await mailbox.waitForTestState { $0.pendingFragmentSets == 1 }
        mailbox.stop()
        await mailbox.waitForTestState { $0.pendingFragmentSets == 0 }
    }

    func testBadFragmentIsDroppedAndConnectionSurvives() async throws {
        let url = tempURL(".sock")
        let mailbox = IPCMailbox(socketURL: url, timeoutScheduler: timeouts.schedule)
        try mailbox.start()
        defer { mailbox.stop() }
        let peer = try IPCMailboxTests.FakeMailboxPeer(socketURL: url)
        defer { peer.close() }
        await mailbox.waitForTestState { $0.connected }

        try peer.sendRaw(try MailboxFraming.frame(Data(#"{"kind":"fragment","id":"x"}"#.utf8)))
        await mailbox.waitForTestState { $0.fragments == 1 }
        let waiter = Task { try await mailbox.awaitResponse(id: "after", timeout: 30) }
        await mailbox.waitForTestState { $0.responseWaiters == 1 }
        try peer.send(.toolResponse(.okResponse(id: "after", mcpUuid: uuid, result: .bool(true))))
        let received = try await waiter.value
        XCTAssertEqual(received.result, .bool(true))
        XCTAssertTrue(mailbox.isConnected)
    }

    // MARK: - Hop 1: large tool_request across dispatchMessage calls

    func testLargeToolRequestIsSplitAcrossDispatchMessages() async throws {
        let registry = try ToolRegistry(bundle: .main)
        let mailbox = IPCMailbox(socketURL: tempURL(".sock"), timeoutScheduler: timeouts.schedule)
        let dispatcher = ToolDispatcher(mailbox: mailbox, registry: registry, mcpUuid: uuid)
        dispatcher.pageDiffEnabled = false   // only the request under test is sent
        let captured = LockedBox<[[String: Any]]>([])
        dispatcher.dispatchMessageOverride = { userInfo, completion in
            captured.mutate { $0.append(userInfo) }
            completion(nil)
        }
        let text = String(repeating: "ü", count: FragmentLimits.sliceBytes)   // 2 bytes each
        let call = Task {
            try await dispatcher.call(name: "javascript_tool", params: .object([
                "action": .string("javascript_exec"), "text": .string(text), "tabId": .int(1)
            ]))
        }
        // The startup-hello re-sender parks only after the first send.
        await mailbox.waitForTestState { $0.responseWaiters == 1 && $0.startupHelloWaiters == 1 }

        // Reassemble exactly what Safari would hand the extension.
        let reassembler = FragmentReassembler()
        var request: Envelope?
        let userInfos = captured.value
        XCTAssertGreaterThanOrEqual(userInfos.count, 3)
        for userInfo in userInfos.reversed() {
            let fragment = try XCTUnwrap(FragmentCodec.decode(foundationObject: userInfo))
            XCTAssertEqual(fragment.mcpUuid, uuid)
            if case .complete(_, _, let message) = reassembler.accept(fragment) {
                request = try MailboxFraming.decodeEnvelope(message)
            }
        }
        guard case .toolRequest(let req)? = request else { return XCTFail("request did not reassemble") }
        XCTAssertEqual(req.tool, "javascript_tool")
        guard case .object(let params) = req.params else { return XCTFail("params") }
        XCTAssertEqual(params["text"], .string(text))

        // Answer through the mailbox so the call completes.
        try mailbox.start()
        defer { mailbox.stop() }
        let url = URL(fileURLWithPath: mailbox.socketPath)
        for fragment in try extensionFragments(.toolResponse(.okResponse(id: req.id, mcpUuid: uuid, result: .string("done")))) {
            XCTAssertEqual(AppexForwarder.forward(fragment, to: url, logger: logger), .delivered)
        }
        let result = try await call.value
        XCTAssertEqual(result, .string("done"))
    }

    // MARK: - Hop 4: worker ↔ shim channel

    func testSocketChannelCarriesMessagesLargerThanAnyFrame() throws {
        let url = tempURL(".mcp.sock")
        let listener = MCPSocketListener(socketURL: url)
        try listener.start(backlog: 1)
        defer { listener.stop() }
        let client = MCPSocketClient(socketURL: url)
        try client.connect()
        defer { client.disconnect() }
        let conn = try listener.accept(timeoutSeconds: 5)
        defer { conn.close() }

        let big = Data(String(repeating: "x", count: 17 * 1024 * 1024).utf8) + Data("\n".utf8)
        let writer = Thread { try? conn.send(big) }
        writer.start()
        XCTAssertEqual(try client.receive(timeoutSeconds: 30), big)

        let request = Data(#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#.utf8)
        try client.send(request)
        XCTAssertEqual(try conn.receive(), request)
    }

    /// The whole-message deadline covers every fragment, not each frame.
    func testMessageReadTimesOutWhenLaterFragmentsNeverArrive() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[0]); close(fds[1]) }
        let fragments = try FragmentCodec.split(Data("abcdefgh".utf8), id: "m", mcpUuid: FragmentLimits.localChannelMcpUuid, sliceBytes: 4)
        try MCPSocketFrameIO.writeFrame(fd: fds[1], body: FragmentCodec.encode(fragments[0]))

        var reads = 0
        let clock: () -> UInt64 = {
            defer { reads += 1 }
            return reads < 3 ? 1_000 : 1_000 + 301_000_000   // deadline = start + 300 ms
        }
        XCTAssertThrowsError(
            try MCPSocketFrameIO.readMessage(
                fd: fds[0], reassembler: FragmentReassembler(channel: .local), timeoutSeconds: 0.3, clock: clock
            )
        ) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .timeout)
        }
    }

    /// A frame that is not a fragment at all is what an older (pre-fragment)
    /// peer sends: it surfaces as `.notFragment` with the raw body, so the
    /// shim/worker can tell "older build" apart from a corrupt stream.
    func testNonFragmentFrameOnChannelThrowsNotFragment() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[0]); close(fds[1]) }
        let legacy = Data(#"{"ready":true}"#.utf8)
        try MCPSocketFrameIO.writeFrame(fd: fds[1], body: legacy)
        XCTAssertThrowsError(try MCPSocketFrameIO.readMessage(fd: fds[0], reassembler: FragmentReassembler(channel: .local))) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .notFragment(legacy))
        }
    }

    /// Hop 4 accepts only the `local` mcpUuid: a fragment carrying a session
    /// id (or the undirected sentinel the pre-review build used) is refused.
    func testRefusedFragmentOnChannelThrowsBadFragment() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[0]); close(fds[1]) }
        let routed = try FragmentCodec.split(Data("x".utf8), id: "m", mcpUuid: FragmentLimits.undirectedMcpUuid)[0]
        try MCPSocketFrameIO.writeFrame(fd: fds[1], body: FragmentCodec.encode(routed))
        XCTAssertThrowsError(try MCPSocketFrameIO.readMessage(fd: fds[0], reassembler: FragmentReassembler(channel: .local))) { err in
            XCTAssertEqual(err as? MCPSocketChannelError, .badFragment("malformed"))
        }
    }

    /// Hop-4 fragments carry `local`, which a 4187cd8-era worker's Crockford
    /// check refuses when it reads the first fragment frame as its
    /// `{"mcpUuid": …}` session request (so it never binds a phantom session).
    func testHopFourFragmentsCarryANonCrockfordMcpUuid() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[0]); close(fds[1]) }
        try MCPSocketFrameIO.writeMessage(fd: fds[1], message: Data(#"{"mcpUuid":"A1B2C3D4E5F6"}"#.utf8))
        let firstFrame = try MCPSocketFrameIO.readFrame(fd: fds[0])
        struct LegacyRequest: Decodable { let mcpUuid: String }
        let asLegacy = try JSONDecoder().decode(LegacyRequest.self, from: firstFrame)
        XCTAssertEqual(asLegacy.mcpUuid, FragmentLimits.localChannelMcpUuid)
        XCTAssertFalse(CrockfordId.isValid(asLegacy.mcpUuid))
        XCTAssertNil(MailboxLocation.mcpSocketURL(appGroupId: "group.invalid", mcpUUID: asLegacy.mcpUuid))
    }

    // MARK: - Full chain

    /// A `browser_batch` of four screenshot steps: the app sends each step
    /// as its own request, and each ~5 MiB response travels appex → mailbox
    /// → dispatcher; the batch's MCP result (>16 MiB in all) then crosses
    /// the worker→shim channel and arrives intact.
    func testLargeBatchResponseCrossesEveryHopIntact() async throws {
        let registry = try ToolRegistry(bundle: .main)
        let mailboxURL = tempURL(".sock")
        let mailbox = IPCMailbox(socketURL: mailboxURL, timeoutScheduler: timeouts.schedule)
        let dispatcher = ToolDispatcher(mailbox: mailbox, registry: registry, mcpUuid: uuid)
        dispatcher.pageDiffEnabled = false   // only the batch's own requests are sent
        // This test is about transport, so it lifts the reply's inline image
        // budget (`ToolDispatcher.maxInlineImageBytes`; covered in
        // `SavedOutputStoreTests`) to keep the worker→shim hop over 16 MiB.
        dispatcher.inlineImageLimit = Int.max
        // Steps after the first find the mailbox listening: never launch
        // the real Safari for the cold-launch pre-check.
        dispatcher.isSafariRunning = { true }
        let steps = 4
        let requested = (0..<steps).map { XCTestExpectation(description: "step \($0) tool_request dispatched") }
        // Only tool_request messages count as steps (decoded by content, so
        // any other message the app dispatches, e.g. a hello re-send, cannot
        // shift which request belongs to which step).
        let requests = LockedBox<[ToolRequest]>([])
        dispatcher.dispatchMessageOverride = { userInfo, completion in
            if let fragment = FragmentCodec.decode(foundationObject: userInfo),
               case .complete(_, _, let bytes) = FragmentReassembler().accept(fragment),
               case .toolRequest(let req)? = try? MailboxFraming.decodeEnvelope(bytes) {
                var index = 0
                requests.mutate { $0.append(req); index = $0.count - 1 }
                if index < requested.count { requested[index].fulfill() }
            }
            completion(nil)
        }

        // Worker ↔ shim channel with a real MCPServer on the worker side.
        let channelURL = tempURL(".mcp.sock")
        let listener = MCPSocketListener(socketURL: channelURL)
        try listener.start(backlog: 1)
        defer { listener.stop() }
        let shim = MCPSocketClient(socketURL: channelURL)
        try shim.connect()
        defer { shim.disconnect() }
        let workerSide = try listener.accept(timeoutSeconds: 5)
        let server = MCPServer(registry: registry, dispatcher: dispatcher, transport: MailboxTransport(connection: workerSide))
        server.onWriteFault = { _ in }
        let serverDone = XCTestExpectation(description: "server run loop ended")
        let serverBox = LockedBox(server)
        Thread { serverBox.value.run(); serverDone.fulfill() }.start()

        let call = #"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"browser_batch","arguments":{"actions":["#
            + (0..<steps).map { _ in #"{"name":"computer","input":{"action":"screenshot","tabId":1}}"# }.joined(separator: ",")
            + "]}}}"
        try shim.send(Data(call.utf8))

        // Each step's request is answered by a ~5 MiB screenshot response,
        // delivered fragment by fragment in shuffled order.
        try mailbox.start()
        defer { mailbox.stop() }
        let imageBytes = 5 * 1024 * 1024
        var fragmentCount = 0
        for step in 0..<steps {
            let waited = await XCTWaiter.fulfillment(of: [requested[step]], timeout: 10)  // hang guard only
            guard waited == .completed else { return XCTFail("step \(step): no request") }
            await mailbox.waitForTestState { $0.responseWaiters == 1 }
            guard let req = requests.value.dropFirst(step).first else {
                return XCTFail("step \(step): fulfilled but no tool_request recorded")
            }
            XCTAssertEqual(req.tool, "computer", "the app sends each step, never browser_batch itself")
            let response = ToolResponse.okResponse(id: req.id, mcpUuid: uuid,
                                                   result: screenshotResult(step, base64Bytes: imageBytes))
            let fragments = try extensionFragments(.toolResponse(response))
            fragmentCount += fragments.count
            for fragment in fragments.shuffled() {
                XCTAssertEqual(AppexForwarder.forward(fragment, to: mailboxURL, logger: logger), .delivered)
            }
        }
        XCTAssertGreaterThan(fragmentCount, 32, ">16 MiB of responses must need many fragments")

        // The shim receives the whole JSON-RPC response line.
        let line = try shim.receive(timeoutSeconds: 60)
        XCTAssertGreaterThan(line.count, 16 * 1024 * 1024)
        let rpc = try XCTUnwrap(try JSONSerialization.jsonObject(with: line) as? [String: Any])
        XCTAssertEqual(rpc["id"] as? Int, 7)
        let result = try XCTUnwrap(rpc["result"] as? [String: Any])
        let content = try XCTUnwrap(result["content"] as? [[String: Any]])
        let images = content.filter { $0["type"] as? String == "image" }
        XCTAssertEqual(images.count, steps)
        XCTAssertTrue(images.allSatisfy { ($0["data"] as? String)?.count == imageBytes })

        shim.disconnect()
        let ended = await XCTWaiter.fulfillment(of: [serverDone], timeout: 10)
        XCTAssertEqual(ended, .completed)
        workerSide.close()
    }
}

/// Minimal thread-safe box for values captured in `@Sendable` test seams.
final class LockedBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: T
    init(_ value: T) { stored = value }
    var value: T { lock.withLock { stored } }
    func mutate(_ body: (inout T) -> Void) { lock.withLock { body(&stored) } }
}
