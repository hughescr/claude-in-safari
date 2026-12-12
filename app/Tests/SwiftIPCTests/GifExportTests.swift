import XCTest
@testable import ClaudeSafariConnector

/// `gif_creator` `export` delivery (`ToolDispatcher.persistGifExport`): the
/// extension's `_gifData` side channel is always stripped, the GIF is saved
/// through `SavedOutputStore` (`SavedOutputPolicy.recordings`) under the
/// caller's sanitized `filename`, and the result gets `path` / `filename` /
/// `gifSize` — at the top level and as a `browser_batch` step. Deterministic:
/// temp directories, an injected clock, no sleeps.
final class GifExportTests: XCTestCase {

    private var tmpDir: URL!
    private let fm = FileManager.default

    override func setUpWithError() throws {
        tmpDir = fm.temporaryDirectory.appendingPathComponent("GifExportTests-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? fm.removeItem(at: tmpDir)
    }

    /// A 1x1 GIF (42 bytes).
    private static let gifBase64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
    private static var gifBytes: Data { Data(base64Encoded: gifBase64)! }

    private var recordingsDir: URL { tmpDir.appendingPathComponent("recordings", isDirectory: true) }

    private func dispatcher(returning result: JSONValue) throws -> ToolDispatcher {
        try dispatcher(reply: { _ in result })
    }

    /// A dispatcher whose extension answers each request, by tool name, with
    /// `reply` (a `browser_batch` runs in the app, so each step is its own
    /// request).
    private func dispatcher(reply: @escaping (String) -> JSONValue) throws -> ToolDispatcher {
        let mailbox = IPCMailbox(socketURL: tmpDir.appendingPathComponent("t.sock"), timeoutScheduler: { _, _ in })
        let d = ToolDispatcher(mailbox: mailbox, registry: try ToolRegistry(bundle: .main), mcpUuid: "MCPUUID00001")
        d.dispatchViaSafariOverride = { name, _ in reply(name) }
        d.recordingStore.directoryOverride = recordingsDir
        d.recordingStore.nowOverride = Date(timeIntervalSince1970: 1_700_000_000)
        d.pageReadStore.directoryOverride = tmpDir.appendingPathComponent("page-reads")
        d.screenshotStore.directoryOverride = tmpDir.appendingPathComponent("screenshots")
        return d
    }

    /// The extension's `export` result.
    private func exportResult(_ gifData: JSONValue = .string(gifBase64)) -> JSONValue {
        .object([
            "tabId": .int(1), "action": .string("export"), "frameCount": .int(2), "durationMs": .int(400),
            "gifSize": .int(42), "_gifData": gifData
        ])
    }

    private func exportParams(filename: String? = nil) -> [String: JSONValue] {
        var params: [String: JSONValue] = ["action": .string("export"), "tabId": .int(1), "download": .bool(true)]
        if let filename { params["filename"] = .string(filename) }
        return params
    }

    private func awaitCall(_ d: ToolDispatcher, name: String, params: [String: JSONValue]) throws -> JSONValue {
        let done = expectation(description: "call")
        var outcome: Result<JSONValue, Error>?
        Task {
            do { outcome = .success(try await d.call(name: name, params: .object(params))) } catch { outcome = .failure(error) }
            done.fulfill()
        }
        wait(for: [done], timeout: 10)  // hang guard only
        return try XCTUnwrap(outcome).get()
    }

    private func assertSaveFails(_ d: ToolDispatcher, params: [String: JSONValue], message: String,
                                 file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertThrowsError(try awaitCall(d, name: "gif_creator", params: params), file: file, line: line) { error in
            guard case let .internalError(got)? = error as? ToolDispatcher.DispatchError else {
                return XCTFail("expected internalError, got \(error)", file: file, line: line)
            }
            XCTAssertEqual(got, message, file: file, line: line)
        }
    }

    private func names(in dir: URL) -> Set<String> {
        Set((try? fm.contentsOfDirectory(atPath: dir.path)) ?? [])
    }

    // MARK: - Policy

    func testRecordingsPolicy() {
        let policy = SavedOutputPolicy.recordings
        XCTAssertEqual(policy.subdirectory, "recordings")
        XCTAssertEqual(policy.maxAge, 24 * 60 * 60)
        XCTAssertEqual(policy.maxCount, 20)
        XCTAssertEqual(policy.maxTotalBytes, 250_000_000)
        XCTAssertEqual(policy.fileExtensions, ["gif"])
        XCTAssertEqual(policy.filePermissions, 0o600)
        XCTAssertEqual(policy.directoryPermissions, 0o700)
        XCTAssertFalse(policy.sessionScoped)
        XCTAssertEqual(SavedOutputPolicy.allKinds, [.screenshots, .pageReads, .pageDiffs, .recordings])
        XCTAssertEqual(ToolDispatcher.gifExportMaxBytes, 50_000_000)
    }

    // MARK: - Top-level export

    func testExport_savesTheGifUnderTheRequestedNameAndReturnsItsPath() throws {
        let d = try dispatcher(returning: exportResult())
        let result = try awaitCall(d, name: "gif_creator", params: exportParams(filename: "demo.gif"))
        let path = recordingsDir.appendingPathComponent("demo.gif").path
        XCTAssertEqual(result, .object([
            "tabId": .int(1), "action": .string("export"), "frameCount": .int(2), "durationMs": .int(400),
            "gifSize": .int(42), "path": .string(path), "filename": .string("demo.gif")
        ]))
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path)), Self.gifBytes)
        let mode = (try fm.attributesOfItem(atPath: path)[.posixPermissions] as? NSNumber)?.int16Value
        XCTAssertEqual(mode, 0o600)
        XCTAssertEqual(try URL(fileURLWithPath: path).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup,
                       true)
    }

    func testExport_gifBytesNeverReachTheReply() throws {
        let d = try dispatcher(returning: exportResult())
        let result = try awaitCall(d, name: "gif_creator", params: exportParams())
        let blocks = MCPServer.buildContentBlocks(toolName: "gif_creator", result: result) {
            String(decoding: MCPServer.jsonData($0), as: UTF8.self)
        }
        let text = String(decoding: MCPServer.jsonData(.array(blocks)), as: UTF8.self)
        XCTAssertFalse(text.contains(Self.gifBase64))
        XCTAssertFalse(text.contains("_gifData"))
        XCTAssertTrue(text.contains("recording-1700000000000.gif"))
    }

    func testExport_withoutFilenameIsNamedRecordingTimestamp() throws {
        let d = try dispatcher(returning: exportResult())
        let result = try awaitCall(d, name: "gif_creator", params: exportParams())
        guard case let .object(obj) = result else { return XCTFail("expected an object") }
        XCTAssertEqual(obj["filename"], .string("recording-1700000000000.gif"))
        XCTAssertEqual(obj["path"], .string(recordingsDir.appendingPathComponent("recording-1700000000000.gif").path))
    }

    func testExport_aTakenNameGetsASuffix() throws {
        let d = try dispatcher(returning: exportResult())
        _ = try awaitCall(d, name: "gif_creator", params: exportParams(filename: "clip.gif"))
        let second = try awaitCall(d, name: "gif_creator", params: exportParams(filename: "clip.gif"))
        guard case let .object(obj) = second else { return XCTFail("expected an object") }
        XCTAssertEqual(obj["filename"], .string("clip-1.gif"))
        XCTAssertEqual(names(in: recordingsDir), ["clip.gif", "clip-1.gif"])
    }

    func testExport_gifSizeIsTheSavedByteCount() throws {
        // The extension's own count is replaced by what was written.
        guard case var .object(raw) = exportResult() else { return XCTFail("expected an object") }
        raw["gifSize"] = .int(999)
        let d = try dispatcher(returning: .object(raw))
        guard case let .object(obj) = try awaitCall(d, name: "gif_creator", params: exportParams()) else {
            return XCTFail("expected an object")
        }
        XCTAssertEqual(obj["gifSize"], .int(42))
    }

    func testExport_sizeOnlyResultPassesThroughAndSavesNothing() throws {
        let sizeOnly: JSONValue = .object([
            "tabId": .int(1), "action": .string("export"), "frameCount": .int(2), "durationMs": .int(0), "gifSize": .int(42)
        ])
        let d = try dispatcher(returning: sizeOnly)
        var params = exportParams()
        params["download"] = .bool(false)
        XCTAssertEqual(try awaitCall(d, name: "gif_creator", params: params), sizeOnly)
        XCTAssertFalse(fm.fileExists(atPath: recordingsDir.path))
    }

    // MARK: - Reply time limit

    /// The delays of the response timeouts a real-mailbox call to `params`
    /// schedules (the injected scheduler runs each at once, so the call
    /// times out without a wait), and the error it ends with.
    private func timeoutsScheduled(for params: [String: JSONValue]) throws -> (delays: [TimeInterval], message: String) {
        let delays = LockedBox<[TimeInterval]>([])
        let mailbox = IPCMailbox(socketURL: tmpDir.appendingPathComponent("m.sock"), timeoutScheduler: { delay, work in
            delays.mutate { $0.append(delay) }
            work.perform()
        })
        let d = ToolDispatcher(mailbox: mailbox, registry: try ToolRegistry(bundle: .main), mcpUuid: "MCPUUID00002")
        d.isSafariRunning = { true }
        d.dispatchMessageOverride = { _, completion in completion(nil) }
        var message = ""
        XCTAssertThrowsError(try awaitCall(d, name: "gif_creator", params: params)) { error in
            guard let dispatchError = error as? ToolDispatcher.DispatchError else { return XCTFail("\(error)") }
            XCTAssertEqual(dispatchError.code, .mailboxTimeout)
            message = dispatchError.message
        }
        return (delays.value, message)
    }

    /// A stop or an export first waits for the captures still queued for the
    /// encoder, so the app waits for its reply longer than the 30 s of every
    /// other call.
    func testStopAndExport_waitFiveMinutesForTheExtensionsReply() throws {
        XCTAssertEqual(ToolDispatcher.gifDrainTimeout, 300)
        let exported = try timeoutsScheduled(for: exportParams())
        XCTAssertEqual(exported.delays, [300])
        XCTAssertEqual(exported.message, "Tool gif_creator did not respond within 300s")
        let stopped = try timeoutsScheduled(for: ["action": .string("stop_recording"), "tabId": .int(1)])
        XCTAssertEqual(stopped.delays, [300])
    }

    /// A start may first wait for a stop in progress, then open the GIF
    /// worker, so the app waits for its reply longer than 30 s too.
    func testStart_waitsFiftySecondsForTheExtensionsReply() throws {
        XCTAssertEqual(ToolDispatcher.gifStartTimeout, 50)
        let started = try timeoutsScheduled(for: ["action": .string("start_recording"), "tabId": .int(1)])
        XCTAssertEqual(started.delays, [50])
        XCTAssertEqual(started.message, "Tool gif_creator did not respond within 50s")
    }

    func testClearKeepsTheThirtySecondLimit() throws {
        let outcome = try timeoutsScheduled(for: ["action": .string("clear"), "tabId": .int(1)])
        XCTAssertEqual(outcome.delays.last, 30)
        XCTAssertFalse(outcome.delays.contains(300))
        XCTAssertFalse(outcome.delays.contains(50))
    }

    func testResponseTimeout_isLongOnlyForAGifCreatorStartStopOrExport() {
        let export: JSONValue = .object(["action": .string("export"), "tabId": .int(1)])
        XCTAssertEqual(ToolDispatcher.responseTimeout(tool: "gif_creator", params: export), 300)
        XCTAssertEqual(ToolDispatcher.responseTimeout(tool: "gif_creator", params: .object(["action": .string("stop_recording")])), 300)
        XCTAssertEqual(ToolDispatcher.responseTimeout(tool: "gif_creator", params: .object(["action": .string("start_recording")])), 50)
        XCTAssertNil(ToolDispatcher.responseTimeout(tool: "computer", params: export))
        XCTAssertNil(ToolDispatcher.responseTimeout(tool: "gif_creator", params: .object(["action": .string("clear")])))
        XCTAssertNil(ToolDispatcher.responseTimeout(tool: "gif_creator", params: .object([:])))
        XCTAssertNil(ToolDispatcher.responseTimeout(tool: "gif_creator", params: .null))
    }

    // MARK: - Failures

    func testExport_malformedGifDataFailsAndWritesNothing() throws {
        for bad: JSONValue in [.int(1), .string("not base64!"), .string("R0lGODlh=AAA")] {
            let d = try dispatcher(returning: exportResult(bad))
            assertSaveFails(d, params: exportParams(),
                            message: "gif_creator: could not save the GIF: the extension sent a malformed _gifData field")
        }
        XCTAssertFalse(fm.fileExists(atPath: recordingsDir.path))
    }

    func testExport_bytesThatAreNotAGifFailAndWriteNothing() throws {
        let png = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).base64EncodedString()
        let d = try dispatcher(returning: exportResult(.string(png)))
        assertSaveFails(d, params: exportParams(),
                        message: "gif_creator: could not save the GIF: the extension sent data that is not a GIF")
        XCTAssertFalse(fm.fileExists(atPath: recordingsDir.path))
    }

    func testExport_overTheLimitFailsAndWritesNothing() throws {
        let d = try dispatcher(returning: exportResult())
        d.gifExportLimit = 41
        assertSaveFails(d, params: exportParams(),
                        message: "gif_creator: could not save the GIF: the GIF is over the 41-byte export limit")
        XCTAssertFalse(fm.fileExists(atPath: recordingsDir.path))

        // Exactly at the limit is saved.
        let atLimit = try dispatcher(returning: exportResult())
        atLimit.gifExportLimit = 42
        _ = try awaitCall(atLimit, name: "gif_creator", params: exportParams())
        XCTAssertEqual(names(in: recordingsDir).count, 1)
    }

    func testExport_overTheLimitIsRefusedFromTheBase64LengthAlone() throws {
        // Far over the limit and not even valid base64: refused for its size
        // before any decoding.
        let d = try dispatcher(returning: exportResult(.string(String(repeating: "!", count: 400))))
        d.gifExportLimit = 100
        assertSaveFails(d, params: exportParams(),
                        message: "gif_creator: could not save the GIF: the GIF is over the 100-byte export limit")
    }

    func testExport_writeFailureFailsTheCall() throws {
        let d = try dispatcher(returning: exportResult())
        let blocker = tmpDir.appendingPathComponent("blocked")
        try Data().write(to: blocker)
        d.recordingStore.directoryOverride = blocker
        XCTAssertThrowsError(try awaitCall(d, name: "gif_creator", params: exportParams())) { error in
            guard case let .internalError(message)? = error as? ToolDispatcher.DispatchError else {
                return XCTFail("expected internalError, got \(error)")
            }
            XCTAssertTrue(message.hasPrefix("gif_creator: could not save the GIF: could not create recordings directory"), message)
        }
    }

    func testExport_aVanishedFileFailsTheCall() throws {
        let d = try dispatcher(returning: exportResult())
        d.recordingStore.pruneOverrideForTest = { _, written in try? FileManager.default.removeItem(at: written) }
        let path = recordingsDir.appendingPathComponent("gone.gif").path
        assertSaveFails(d, params: exportParams(filename: "gone.gif"),
                        message: "gif_creator: the saved file was removed before the call returned: \(path)")
    }

    func testGifDataOnAnotherToolIsDroppedAndNothingIsSaved() throws {
        let d = try dispatcher(returning: .object(["ok": .bool(true), "_gifData": .string(Self.gifBase64)]))
        let result = try awaitCall(d, name: "tabs_context", params: [:])
        XCTAssertEqual(result, .object(["ok": .bool(true)]))
        XCTAssertFalse(fm.fileExists(atPath: recordingsDir.path))
    }

    // MARK: - browser_batch

    private func action(_ name: String, _ input: [String: JSONValue]) -> JSONValue {
        .object(["name": .string(name), "input": .object(input)])
    }

    private func stepResult(_ result: JSONValue, _ index: Int) -> [String: JSONValue]? {
        guard case let .object(batch) = result, case let .array(items)? = batch["results"],
              index < items.count, case let .object(entry) = items[index],
              case let .object(inner)? = entry["result"] else { return nil }
        return inner
    }

    func testBatch_eachGifStepIsSavedUnderItsOwnFilename() throws {
        let actions: JSONValue = .array([
            action("gif_creator", exportParams(filename: "first.gif")),
            action("gif_creator", exportParams(filename: "second"))
        ])
        let d = try dispatcher(returning: exportResult())
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])
        for (index, name) in [(0, "first.gif"), (1, "second.gif")] {
            let inner = try XCTUnwrap(stepResult(result, index))
            XCTAssertEqual(inner["filename"], .string(name))
            XCTAssertEqual(inner["path"], .string(recordingsDir.appendingPathComponent(name).path))
            XCTAssertNil(inner["_gifData"])
            XCTAssertNil(inner["saveError"])
        }
        XCTAssertEqual(names(in: recordingsDir), ["first.gif", "second.gif"])
    }

    func testBatch_aFailedGifSaveIsReportedOnItsStepOnly() throws {
        let actions: JSONValue = .array([
            action("gif_creator", exportParams(filename: "x.gif")),
            action("navigate", ["url": .string("https://x/"), "tabId": .int(1)])
        ])
        let d = try dispatcher(reply: { name in
            name == "gif_creator" ? self.exportResult(.string("bad!")) : .object(["tabId": .int(1)])
        })
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])
        let gif = try XCTUnwrap(stepResult(result, 0))
        XCTAssertEqual(gif["saveError"], .string(
            "gif_creator: could not save the GIF: the extension sent a malformed _gifData field"))
        XCTAssertNil(gif["path"])
        XCTAssertNil(gif["filename"])
        XCTAssertNil(gif["_gifData"])
        XCTAssertEqual(stepResult(result, 1), ["tabId": .int(1)])
    }

    // MARK: - File names

    func testGifFileStem() {
        let cases: [(String?, String)] = [
            (nil, "recording-7"),
            ("", "recording-7"),
            (".gif", "recording-7"),
            ("demo.gif", "demo"),
            ("Demo.GIF", "Demo"),
            ("demo", "demo"),
            ("my clip 2.gif", "my clip 2"),
            ("a/b\\c:d.gif", "a_b_c_d"),
            ("../../etc/passwd", "_.._etc_passwd"),
            ("...hidden.gif", "hidden"),
            ("  spaced  .gif", "spaced"),
            ("café–1.gif", "café_1"),
            ("nul\u{0}byte", "nul_byte"),
            ("clip.png", "clip.png")
        ]
        for (requested, expected) in cases {
            XCTAssertEqual(ToolDispatcher.gifFileStem(requested: requested, fallbackMilliseconds: 7), expected,
                           "\(String(describing: requested))")
        }
    }

    func testGifFileStem_isCutAtACharacterBoundary() {
        let long = String(repeating: "é", count: 150)  // 300 UTF-8 bytes
        let stem = ToolDispatcher.gifFileStem(requested: long, fallbackMilliseconds: 7)
        XCTAssertEqual(stem, String(repeating: "é", count: 100))
        XCTAssertLessThanOrEqual(stem.utf8.count, ToolDispatcher.gifFilenameStemMaxBytes)
    }
}
