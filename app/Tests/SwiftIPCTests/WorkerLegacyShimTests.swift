import XCTest
import Darwin
import os.log
@testable import ClaudeSafariConnector

/// The worker's answer to an older (pre-fragment, 2.4.2-era) shim, driven end
/// to end through the real accept loop in a temp mailboxes directory. The
/// test plays the older shim with raw unfragmented frames, the way its
/// `MCPSocketClient` spoke: request `{mcpUuid}` → read `{ready}` → connect the
/// relay → relay `notifications/initialized`, then the first request. The
/// relay read's deadline runs on an injected clock; the idle-exit timer is a
/// recorder. Waits are event-driven; their timeouts are hang guards only.
final class WorkerLegacyShimTests: XCTestCase {

    private let uuid = "A1B2C3D4E5F6"

    /// Records idle-exit arming; `armed` fulfils on the first schedule call.
    private final class IdleRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var delays: [TimeInterval] = []
        let armed = XCTestExpectation(description: "idle-exit armed")

        var scheduler: WorkerSessionManager.IdleScheduler {
            { [self] delay, _ in
                let first = lock.withLock { () -> Bool in
                    delays.append(delay)
                    return delays.count == 1
                }
                if first { armed.fulfill() }
            }
        }

        var scheduledDelays: [TimeInterval] { lock.withLock { delays } }
    }

    /// Returns the values in `script` one call at a time, then `after`.
    private final class ScriptedClock: @unchecked Sendable {
        private let lock = NSLock()
        private var script: [UInt64]
        private let after: UInt64
        init(_ script: [UInt64], after: UInt64) {
            self.script = script
            self.after = after
        }
        func now() -> UInt64 {
            lock.withLock { script.isEmpty ? after : script.removeFirst() }
        }
    }

    private var directory: URL!
    private var manager: WorkerSessionManager!
    private var idle: IdleRecorder!

    override func tearDownWithError() throws {
        manager?.stopAcceptLoop()
        manager?.waitForTestAcceptLoopExit()
        if let directory { try? FileManager.default.removeItem(at: directory) }
    }

    private func startWorker(clock: @escaping () -> UInt64) throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-legacy-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        idle = IdleRecorder()
        manager = WorkerSessionManager(
            registry: try ToolRegistry(),
            inputBridge: CGEventBridge(),
            windowBridge: AppleScriptBridge(),
            mailboxesDir: directory,
            logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "WorkerLegacyShim"),
            onIdleExit: { XCTFail("the idle timer is a recorder; it never fires") },
            idleScheduler: idle.scheduler,
            acceptPollSliceMilliseconds: 10,
            acceptConnection: { try $0.accept(timeoutSeconds: 1) },
            onAcceptFailure: { XCTFail("the accept loop must not fail") },
            legacyNoticeClock: clock
        )
        try manager.startAcceptLoop(acceptURL: directory.appendingPathComponent(MailboxLocation.acceptSocketFileName))
    }

    private var relayURL: URL { directory.appendingPathComponent("\(uuid).mcp.sock") }

    private func rawFrame(_ json: String) -> Data { Data(json.utf8) }

    /// Play the older shim's handshake: send the raw request, return the raw
    /// reply (nil on EOF).
    private func legacyHandshake() throws -> Data? {
        let accept = MCPSocketClient(socketURL: directory.appendingPathComponent(MailboxLocation.acceptSocketFileName))
        try accept.connect()
        defer { accept.disconnect() }
        try MCPSocketFrameIO.writeFrame(fd: accept.testHookFd, body: rawFrame(#"{"mcpUuid":"\#(uuid)"}"#))
        do {
            return try MCPSocketFrameIO.readFrame(fd: accept.testHookFd)
        } catch MCPSocketChannelError.closed {
            return nil
        }
    }

    private func connectRelay() throws -> MCPSocketClient {
        let relay = MCPSocketClient(socketURL: relayURL)
        try relay.connect()   // bound before {ready} was sent
        return relay
    }

    private func assertEOF(_ relay: MCPSocketClient, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertThrowsError(try MCPSocketFrameIO.readFrame(fd: relay.testHookFd), file: file, line: line) {
            XCTAssertEqual($0 as? MCPSocketChannelError, .closed, file: file, line: line)
        }
    }

    /// The common case: the older shim relays `notifications/initialized`
    /// first, then `tools/list`. The notification is skipped; the request is
    /// answered with the restart notice under ITS id; the relay is closed,
    /// the socket removed, and idle-exit armed.
    func testNotificationIsSkippedAndTheFirstRequestGetsTheNoticeWithItsId() throws {
        try startWorker(clock: { 0 })   // the deadline never passes
        let ready = try XCTUnwrap(try legacyHandshake())
        XCTAssertEqual(try JSONSerialization.jsonObject(with: ready) as? [String: Bool], ["ready": true])

        let relay = try connectRelay()
        defer { relay.disconnect() }
        try MCPSocketFrameIO.writeFrame(fd: relay.testHookFd, body: rawFrame(#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#))
        try MCPSocketFrameIO.writeFrame(fd: relay.testHookFd, body: rawFrame(#"{"jsonrpc":"2.0","id":7,"method":"tools/list"}"#))

        let notice = try MCPSocketFrameIO.readFrame(fd: relay.testHookFd)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: notice) as? [String: Any])
        XCTAssertEqual(object["id"] as? Int, 7)
        let error = try XCTUnwrap(object["error"] as? [String: Any])
        XCTAssertTrue((error["message"] as? String)?.contains("Restart Claude Code") == true)
        assertEOF(relay)

        wait(for: [idle.armed], timeout: 5)   // hang guard; arming is the last step
        XCTAssertEqual(idle.scheduledDelays, [WorkerSessionManager.defaultIdleGracePeriod])
        XCTAssertFalse(FileManager.default.fileExists(atPath: relayURL.path), "listener stopped and socket unlinked")
        XCTAssertEqual(manager.testHookSessionCount, 0, "no session was ever admitted")
    }

    /// A string id is echoed as a string.
    func testStringRequestIdIsEchoed() throws {
        try startWorker(clock: { 0 })
        XCTAssertNotNil(try legacyHandshake())
        let relay = try connectRelay()
        defer { relay.disconnect() }
        try MCPSocketFrameIO.writeFrame(fd: relay.testHookFd, body: rawFrame(#"{"jsonrpc":"2.0","id":"abc","method":"tools/list"}"#))
        let notice = try MCPSocketFrameIO.readFrame(fd: relay.testHookFd)
        XCTAssertEqual((try JSONSerialization.jsonObject(with: notice) as? [String: Any])?["id"] as? String, "abc")
        assertEOF(relay)
        wait(for: [idle.armed], timeout: 5)
    }

    /// A relay that never sends: the read is bounded (here the injected clock
    /// is past the 10 s deadline at once), the relay is closed unanswered,
    /// the socket removed, and idle-exit armed.
    func testSilentRelayTimesOutClosesAndArmsIdleExit() throws {
        let window = UInt64(WorkerSessionManager.legacyRequestReadTimeout * 1_000_000_000)
        let clock = ScriptedClock([0], after: window)   // deadline computed at 0; every wait sees it passed
        try startWorker(clock: clock.now)
        XCTAssertNotNil(try legacyHandshake())
        let relay = try connectRelay()
        defer { relay.disconnect() }
        assertEOF(relay)
        wait(for: [idle.armed], timeout: 5)
        XCTAssertFalse(FileManager.default.fileExists(atPath: relayURL.path))
    }

    /// The 10 s budget spans every skipped notification: one deadline, not
    /// one per frame. Both frames are queued; the notification is read
    /// (prefix + body waits at 1 s) and skipped, and by the request's wait
    /// the clock is past the deadline, so the request is never answered.
    func testOneDeadlineSpansTheSkippedNotifications() throws {
        let window = UInt64(WorkerSessionManager.legacyRequestReadTimeout * 1_000_000_000)
        let clock = ScriptedClock([0, 1_000_000_000, 1_000_000_000], after: window + 1)
        try startWorker(clock: clock.now)
        XCTAssertNotNil(try legacyHandshake())
        let relay = try connectRelay()
        defer { relay.disconnect() }
        try MCPSocketFrameIO.writeFrame(fd: relay.testHookFd, body: rawFrame(#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#))
        try MCPSocketFrameIO.writeFrame(fd: relay.testHookFd, body: rawFrame(#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#))
        assertEOF(relay)
        wait(for: [idle.armed], timeout: 5)
    }

    /// At most `legacyMaxSkippedNotifications` notifications are skipped;
    /// past that the relay is closed unanswered.
    func testSkippedNotificationsAreBounded() throws {
        try startWorker(clock: { 0 })
        XCTAssertNotNil(try legacyHandshake())
        let relay = try connectRelay()
        defer { relay.disconnect() }
        for _ in 0...WorkerSessionManager.legacyMaxSkippedNotifications {
            try MCPSocketFrameIO.writeFrame(fd: relay.testHookFd, body: rawFrame(#"{"jsonrpc":"2.0","method":"notifications/progress"}"#))
        }
        assertEOF(relay)
        wait(for: [idle.armed], timeout: 5)
    }

    /// A uuid with a LIVE session is left untouched: no reply, nothing bound
    /// at its `.mcp.sock`, the session stays, and idle-exit is not armed.
    func testLiveSessionWithTheSameUuidIsLeftUntouched() throws {
        try startWorker(clock: { 0 })
        XCTAssertTrue(manager.testHookInsertSession(mcpUuid: uuid))
        // EOF on the accept connection comes after the handler returned.
        XCTAssertNil(try legacyHandshake(), "refused by closing, as before")
        XCTAssertFalse(FileManager.default.fileExists(atPath: relayURL.path))
        XCTAssertEqual(manager.testHookSessionCount, 1)
        XCTAssertEqual(idle.scheduledDelays, [], "a live session keeps idle-exit disarmed")
    }
}
