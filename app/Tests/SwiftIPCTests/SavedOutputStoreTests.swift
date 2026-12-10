import XCTest
import os.log
@testable import ClaudeSafariConnector

/// `SavedOutputStore` under both policies, the full-output side channel in
/// `ToolDispatcher` (strip, save, degrade), session-end deletion and the
/// ended-session guard, the startup sweep, `browser_batch` post-processing
/// and content blocks, and the frame-size bound the extension relies on.
///
/// Screenshot-specific save behaviour (imageId names, malformed dataUrls, the
/// 100-file / 24 h retention through `call()`) is covered in
/// `ToolDispatcherTests`. Everything here is deterministic: temp directories,
/// injected clocks, no sleeps.
final class SavedOutputStoreTests: XCTestCase {

    private var tmpDir: URL!

    override func setUpWithError() throws {
        tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("SavedOutputStoreTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        SavedOutputStore.cachesRootOverrideForTests = nil
        try? FileManager.default.removeItem(at: tmpDir)
    }

    private let fm = FileManager.default
    private let baseTime = Date(timeIntervalSinceReferenceDate: 3_000_000)

    /// A session id no other test uses: the ended-session set is process-wide.
    private func freshSession() -> String {
        "S\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(11))"
    }

    private func store(_ policy: SavedOutputPolicy, now: Date? = nil) -> (SavedOutputStore, URL) {
        let dir = tmpDir.appendingPathComponent(policy.subdirectory, isDirectory: true)
        let s = SavedOutputStore(policy: policy, directoryOverride: dir)
        s.nowOverride = now ?? baseTime
        return (s, dir)
    }

    /// Plant a file with a given modification date and (sparse) size.
    @discardableResult
    private func plant(_ name: String, in dir: URL, modified: Date, bytes: UInt64 = 4) throws -> URL {
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(name)
        try Data("seed".utf8).write(to: url)
        if bytes != 4 {
            let handle = try FileHandle(forWritingTo: url)
            try handle.truncate(atOffset: bytes)  // sparse: no real disk use
            try handle.close()
        }
        try fm.setAttributes([.modificationDate: modified], ofItemAtPath: url.path)
        return url
    }

    private func names(in dir: URL) throws -> Set<String> {
        Set(try fm.contentsOfDirectory(atPath: dir.path))
    }

    private func mode(_ url: URL) throws -> Int16? {
        (try fm.attributesOfItem(atPath: url.path)[.posixPermissions] as? NSNumber)?.int16Value
    }

    // MARK: - Policies

    func testPolicies() {
        let shots = SavedOutputPolicy.screenshots
        XCTAssertEqual(shots.subdirectory, "screenshots")
        XCTAssertEqual(shots.maxAge, 24 * 60 * 60)
        XCTAssertEqual(shots.maxCount, 100)
        XCTAssertNil(shots.maxTotalBytes)
        XCTAssertFalse(shots.sessionScoped)

        let reads = SavedOutputPolicy.pageReads
        XCTAssertEqual(reads.subdirectory, "page-reads")
        XCTAssertEqual(reads.maxAge, 60 * 60)
        XCTAssertEqual(reads.maxCount, 50)
        XCTAssertEqual(reads.maxTotalBytes, 100_000_000)
        XCTAssertEqual(reads.fileExtensions, ["json", "txt"])
        XCTAssertTrue(reads.sessionScoped)
        XCTAssertEqual(SavedOutputPolicy.sessionScopedKinds, [.pageReads])

        for policy in [shots, reads] {
            XCTAssertEqual(policy.filePermissions, 0o600)
            XCTAssertEqual(policy.directoryPermissions, 0o700)
        }
    }

    // MARK: - Save

    func testSave_writesFileWithPermissionsAndBackupExclusion() throws {
        let (s, dir) = store(.pageReads)
        let url = try s.save(Data("hello".utf8), stem: "read_page-1", ext: "json", session: "S1")

        XCTAssertEqual(url.lastPathComponent, "S1-read_page-1.json")
        XCTAssertEqual(try Data(contentsOf: url), Data("hello".utf8))
        XCTAssertEqual(try mode(url), 0o600)
        XCTAssertEqual(try mode(dir), 0o700)
        XCTAssertEqual(try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }

    func testSave_leavesNoTempFileBehind() throws {
        let (s, dir) = store(.pageReads)
        let url = try s.save(Data(repeating: 7, count: 100_000), stem: "read_page-1", ext: "json", session: "S1")
        // `contentsOfDirectory(atPath:)` lists hidden files too.
        XCTAssertEqual(try names(in: dir), [url.lastPathComponent])
    }

    func testSave_fileModeIsExactUnderAPermissiveUmask() throws {
        let previous = umask(0)
        defer { umask(previous) }
        let (s, _) = store(.screenshots)
        let url = try s.save(Data("png".utf8), stem: "img_1", ext: "png")
        XCTAssertEqual(try mode(url), 0o600)
    }

    func testSave_tightensAnExistingDirectoryTo0700() throws {
        let (s, dir) = store(.screenshots)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true,
                               attributes: [.posixPermissions: NSNumber(value: Int16(0o755))])
        XCTAssertEqual(try mode(dir), 0o755)
        _ = try s.save(Data("png".utf8), stem: "img_1", ext: "png")
        XCTAssertEqual(try mode(dir), 0o700)
    }

    func testSave_symlinkAtTargetIsNeverWrittenThrough() throws {
        let (s, dir) = store(.pageReads)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let link = dir.appendingPathComponent("S1-get_page_text-5.txt")
        let target = tmpDir.appendingPathComponent("outside.txt")
        try fm.createSymbolicLink(at: link, withDestinationURL: target)

        let url = try s.save(Data("x".utf8), stem: "get_page_text-5", ext: "txt", session: "S1")

        XCTAssertEqual(url.lastPathComponent, "S1-get_page_text-6.txt")
        XCTAssertFalse(fm.fileExists(atPath: target.path), "must not write through the (dangling) symlink")
        XCTAssertEqual(try fm.destinationOfSymbolicLink(atPath: link.path), target.path)
    }

    func testSave_symlinkToAnExistingFileIsNeverWrittenThrough() throws {
        let (s, dir) = store(.screenshots)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let target = tmpDir.appendingPathComponent("victim.png")
        try Data("original".utf8).write(to: target)
        try fm.createSymbolicLink(at: dir.appendingPathComponent("img_1.png"), withDestinationURL: target)

        let url = try s.save(Data("new".utf8), stem: "img_1", ext: "png")

        XCTAssertEqual(url.lastPathComponent, "img_1-1.png")
        XCTAssertEqual(try Data(contentsOf: target), Data("original".utf8))
    }

    func testSave_collisionIncrementsTrailingCounter() throws {
        let (s, _) = store(.pageReads)
        let first = try s.save(Data("a".utf8), stem: "read_page-100", ext: "json", session: "S1")
        let second = try s.save(Data("b".utf8), stem: "read_page-100", ext: "json", session: "S1")
        XCTAssertEqual(first.lastPathComponent, "S1-read_page-100.json")
        XCTAssertEqual(second.lastPathComponent, "S1-read_page-101.json")
        XCTAssertEqual(try Data(contentsOf: first), Data("a".utf8))
    }

    func testSave_aDirectoryAtTheNameCountsAsTaken() throws {
        let (s, dir) = store(.screenshots)
        try fm.createDirectory(at: dir.appendingPathComponent("img_1.png"), withIntermediateDirectories: true)
        let url = try s.save(Data("png".utf8), stem: "img_1", ext: "png")
        XCTAssertEqual(url.lastPathComponent, "img_1-1.png")
    }

    func testSave_stemThatEscapesTheDirectoryIsRejected() throws {
        let (s, dir) = store(.pageReads)
        XCTAssertThrowsError(try s.save(Data("x".utf8), stem: "x/../../escape", ext: "json", session: "S1")) { error in
            XCTAssertEqual(error as? SavedOutputStore.SaveError,
                           SavedOutputStore.SaveError(message: "resolved file path escapes page-reads directory"))
        }
        XCTAssertFalse(fm.fileExists(atPath: dir.deletingLastPathComponent().appendingPathComponent("escape.json").path))
    }

    func testSave_unwritableDirectoryThrowsSaveError() throws {
        // A regular file where the directory should be: createDirectory fails.
        let blocker = tmpDir.appendingPathComponent("blocked")
        try Data().write(to: blocker)
        let s = SavedOutputStore(policy: .pageReads, directoryOverride: blocker)
        XCTAssertThrowsError(try s.save(Data("x".utf8), stem: "read_page-1", ext: "json", session: "S1")) { error in
            XCTAssertTrue((error as? SavedOutputStore.SaveError)?.message
                .hasPrefix("could not create page-reads directory at") == true)
        }
    }

    func testSave_sessionScopedKindRequiresASessionId() throws {
        let (s, dir) = store(.pageReads)
        for session in [nil, "", "a/b"] as [String?] {
            XCTAssertThrowsError(try s.save(Data("x".utf8), stem: "read_page-1", ext: "json", session: session))
        }
        XCTAssertFalse(fm.fileExists(atPath: dir.path))
    }

    // MARK: - Ended sessions (in-flight calls after cleanup)

    func testEndThenSave_writesNothing() throws {
        let (s, dir) = store(.pageReads)
        let session = freshSession()
        try plant("\(session)-read_page-1.json", in: dir, modified: baseTime)

        XCTAssertEqual(s.deleteFiles(forSession: session), 1)
        XCTAssertThrowsError(try s.save(Data("late".utf8), stem: "read_page-2", ext: "json", session: session)) { error in
            XCTAssertEqual(error as? SavedOutputStore.SaveError,
                           SavedOutputStore.SaveError(message: "session \(session) has ended; not saving"))
        }
        XCTAssertEqual(try names(in: dir), [])
        // Another live session is unaffected.
        let other = try s.save(Data("ok".utf8), stem: "read_page-3", ext: "json", session: freshSession())
        XCTAssertTrue(fm.fileExists(atPath: other.path))
    }

    func testSaveThenEnd_deletesTheFile() throws {
        let (s, dir) = store(.pageReads)
        let session = freshSession()
        let url = try s.save(Data("x".utf8), stem: "read_page-1", ext: "json", session: session)
        XCTAssertTrue(fm.fileExists(atPath: url.path))
        // A different store instance for the same kind (as the production
        // session-end path builds one) sees the same files and set.
        let ender = SavedOutputStore(policy: .pageReads, directoryOverride: dir)
        XCTAssertEqual(ender.deleteFiles(forSession: session), 1)
        XCTAssertFalse(fm.fileExists(atPath: url.path))
    }

    func testDispatcherCallAfterSessionEnded_returnsTruncatedResultWithoutFileFields() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let session = freshSession()
        let d = try dispatcher(returning: .object([
            "text": .string("abc"), "truncated": .bool(true),
            "_fullOutput": fullOutput("everything", ext: "txt")
        ]), readsDir: readsDir, mcpUuid: session)
        SavedOutputStore(policy: .pageReads, directoryOverride: readsDir).deleteFiles(forSession: session)

        let result = try awaitCall(d, name: "get_page_text", params: ["tabId": .int(1)])
        XCTAssertEqual(result, .object(["text": .string("abc"), "truncated": .bool(true)]))
        XCTAssertFalse(fm.fileExists(atPath: readsDir.path))
    }

    // MARK: - Prune on write (page-read policy)

    func testPrune_ageRemovesOnlyFilesPastTheHour() throws {
        let (s, dir) = store(.pageReads)
        try plant("old.json", in: dir, modified: baseTime.addingTimeInterval(-3601))
        try plant("edge.txt", in: dir, modified: baseTime.addingTimeInterval(-3600))
        try plant("fresh.txt", in: dir, modified: baseTime.addingTimeInterval(-60))
        try plant("other.png", in: dir, modified: baseTime.addingTimeInterval(-99_999))

        _ = try s.save(Data("n".utf8), stem: "read_page-1", ext: "json", session: "S1")

        XCTAssertEqual(try names(in: dir), ["edge.txt", "fresh.txt", "other.png", "S1-read_page-1.json"],
                       "strictly-older files go; the boundary file and other extensions stay")
    }

    func testPrune_countKeepsFiftyIncludingTheNewFile() throws {
        let (s, dir) = store(.pageReads)
        for i in 0 ..< 50 {
            try plant("f\(i).json", in: dir, modified: baseTime.addingTimeInterval(Double(i) - 100))
        }
        let url = try s.save(Data("n".utf8), stem: "read_page-1", ext: "json", session: "S1")

        let left = try names(in: dir)
        XCTAssertEqual(left.count, 50)
        XCTAssertTrue(left.contains(url.lastPathComponent))
        XCTAssertFalse(left.contains("f0.json"), "the oldest goes first")
        XCTAssertTrue(left.contains("f1.json"))
    }

    func testPrune_byteCapRemovesOldestUntilUnderOneHundredMegabytes() throws {
        let (s, dir) = store(.pageReads)
        // Sparse files: 3 × 40 MB = 120 MB logical, no real disk use.
        try plant("a.json", in: dir, modified: baseTime.addingTimeInterval(-30), bytes: 40_000_000)
        try plant("b.json", in: dir, modified: baseTime.addingTimeInterval(-20), bytes: 40_000_000)
        try plant("c.txt", in: dir, modified: baseTime.addingTimeInterval(-10), bytes: 40_000_000)

        let url = try s.save(Data("n".utf8), stem: "read_page-1", ext: "json", session: "S1")

        // 120 MB + new > 100 MB → drop "a" (80 MB + new remains).
        XCTAssertEqual(try names(in: dir), ["b.json", "c.txt", url.lastPathComponent])
    }

    func testPrune_byteCapStillCountsAFileItCouldNotDelete() throws {
        let (s, dir) = store(.pageReads)
        let stuck = try plant("a.json", in: dir, modified: baseTime.addingTimeInterval(-30), bytes: 40_000_000)
        try plant("b.json", in: dir, modified: baseTime.addingTimeInterval(-20), bytes: 40_000_000)
        try plant("c.txt", in: dir, modified: baseTime.addingTimeInterval(-10), bytes: 40_000_000)
        // User-immutable: the prune's delete of "a" fails.
        try fm.setAttributes([.immutable: true], ofItemAtPath: stuck.path)
        defer { try? fm.setAttributes([.immutable: false], ofItemAtPath: stuck.path) }

        let url = try s.save(Data("n".utf8), stem: "read_page-1", ext: "json", session: "S1")

        // "a" still holds its 40 MB, so "b" must go too to get under 100 MB.
        XCTAssertEqual(try names(in: dir), ["a.json", "c.txt", url.lastPathComponent])
    }

    func testPrune_neverDeletesTheJustWrittenFileEvenWhenItAloneExceedsTheCap() throws {
        let tiny = SavedOutputPolicy(
            subdirectory: "tiny", maxAge: 60, maxCount: 1, maxTotalBytes: 1,
            fileExtensions: ["txt"], filePermissions: 0o600, directoryPermissions: 0o700, sessionScoped: true
        )
        let (s, dir) = store(tiny)
        try plant("older.txt", in: dir, modified: baseTime)
        let url = try s.save(Data("bigger than one byte".utf8), stem: "x-1", ext: "txt", session: "S1")
        XCTAssertEqual(try names(in: dir), [url.lastPathComponent])
    }

    func testPruneOverrideReplacesThePrune() throws {
        let (s, dir) = store(.pageReads)
        try plant("old.json", in: dir, modified: baseTime.addingTimeInterval(-99_999))
        var seen: (URL, URL)?
        s.pruneOverrideForTest = { seen = ($0, $1) }
        let url = try s.save(Data("n".utf8), stem: "read_page-1", ext: "json", session: "S1")
        XCTAssertEqual(seen?.0, dir)
        XCTAssertEqual(seen?.1, url)
        XCTAssertTrue(fm.fileExists(atPath: dir.appendingPathComponent("old.json").path))
    }

    // MARK: - Session deletion

    func testDeleteFilesForSession_removesOnlyThatSessionsFiles() throws {
        let (s, dir) = store(.pageReads)
        let a = freshSession()
        try plant("\(a)-read_page-1.json", in: dir, modified: baseTime)
        try plant("\(a)-get_page_text-2.txt", in: dir, modified: baseTime)
        try plant("\(a)B-read_page-3.json", in: dir, modified: baseTime)
        try plant("BBBB-read_page-4.json", in: dir, modified: baseTime)
        try plant("\(a)-notes.png", in: dir, modified: baseTime)

        XCTAssertEqual(s.deleteFiles(forSession: a), 2)
        XCTAssertEqual(try names(in: dir), ["\(a)B-read_page-3.json", "BBBB-read_page-4.json", "\(a)-notes.png"])
    }

    func testDeleteFilesForSession_isANoOpForScreenshotsAndBadIds() throws {
        let (shots, shotsDir) = store(.screenshots)
        try plant("AAAA-1.png", in: shotsDir, modified: baseTime)
        XCTAssertEqual(shots.deleteFiles(forSession: "AAAA"), 0)
        XCTAssertTrue(fm.fileExists(atPath: shotsDir.appendingPathComponent("AAAA-1.png").path))

        let (reads, readsDir) = store(.pageReads)
        try plant("-read_page-1.json", in: readsDir, modified: baseTime)
        XCTAssertEqual(reads.deleteFiles(forSession: ""), 0)
        XCTAssertEqual(reads.deleteFiles(forSession: "../x"), 0)
    }

    func testDeleteFilesForSession_missingDirectoryIsFine() {
        let s = SavedOutputStore(policy: .pageReads, directoryOverride: tmpDir.appendingPathComponent("nope"))
        XCTAssertEqual(s.deleteFiles(forSession: freshSession()), 0)
    }

    private func makeManager(onSessionEnded: ((String) -> Void)? = nil) throws -> WorkerSessionManager {
        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "SavedOutputStore")
        guard let onSessionEnded else {
            // The production default `onSessionEnded`.
            return WorkerSessionManager(registry: try ToolRegistry(), inputBridge: CGEventBridge(),
                                        windowBridge: AppleScriptBridge(), mailboxesDir: tmpDir, logger: logger,
                                        onIdleExit: {}, idleScheduler: { _, _ in })
        }
        return WorkerSessionManager(registry: try ToolRegistry(), inputBridge: CGEventBridge(),
                                    windowBridge: AppleScriptBridge(), mailboxesDir: tmpDir, logger: logger,
                                    onIdleExit: {}, idleScheduler: { _, _ in }, onSessionEnded: onSessionEnded)
    }

    func testWorkerSessionEndCallsOnSessionEnded() throws {
        var ended: [String] = []
        let manager = try makeManager(onSessionEnded: { ended.append($0) })
        manager.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        manager.testHookEndSession(mcpUuid: "A1B2C3D4E5F6")
        manager.testHookEndSession(mcpUuid: "A1B2C3D4E5F6")  // already gone: no second call
        XCTAssertEqual(ended, ["A1B2C3D4E5F6"])
    }

    /// The production default `onSessionEnded`
    /// (`WorkerSessionManager.deleteSessionScopedFiles`, also what the
    /// `--mcp-stdio` exit path calls) deletes the session's files and blocks
    /// later saves for it.
    func testWorkerSessionEnd_productionDefaultDeletesTheSessionsFiles() throws {
        SavedOutputStore.cachesRootOverrideForTests = tmpDir
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let session = freshSession()
        try plant("\(session)-read_page-1.json", in: readsDir, modified: baseTime)
        try plant("OTHER-read_page-2.json", in: readsDir, modified: baseTime)

        let manager = try makeManager()
        manager.testHookInsertSession(mcpUuid: session)
        manager.testHookEndSession(mcpUuid: session)

        XCTAssertEqual(try names(in: readsDir), ["OTHER-read_page-2.json"])
        XCTAssertThrowsError(try SavedOutputStore(policy: .pageReads)
            .save(Data("late".utf8), stem: "read_page-3", ext: "json", session: session))
    }

    // MARK: - Startup sweep

    func testSweepFiles_removesEverythingModifiedBeforeTheCutoff() throws {
        let (s, dir) = store(.pageReads)
        let workerStart = baseTime
        try plant("DEAD-read_page-1.json", in: dir, modified: workerStart.addingTimeInterval(-7200))
        // A crash orphan only a minute old: still before this worker started.
        try plant("RECENT-read_page-2.json", in: dir, modified: workerStart.addingTimeInterval(-60))
        try plant("LIVE-read_page-3.json", in: dir, modified: workerStart)
        try plant("LIVE-read_page-4.txt", in: dir, modified: workerStart.addingTimeInterval(5))
        XCTAssertEqual(s.sweepFiles(modifiedBefore: workerStart), 2)
        XCTAssertEqual(try names(in: dir), ["LIVE-read_page-3.json", "LIVE-read_page-4.txt"])
    }

    func testSweepSessionScopedKinds_sweepsPageReadsOnlyBeforeTheWorkerStart() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let workerStart = baseTime
        try plant("DEAD-read_page-1.json", in: readsDir, modified: workerStart.addingTimeInterval(-30))
        try plant("LIVE-read_page-2.txt", in: readsDir, modified: workerStart.addingTimeInterval(30))
        var asked: [String] = []
        SavedOutputStore.sweepSessionScopedKinds(workerStartedAt: workerStart) { policy in
            asked.append(policy.subdirectory)
            return self.tmpDir.appendingPathComponent(policy.subdirectory)
        }
        XCTAssertEqual(asked, ["page-reads"])
        XCTAssertEqual(try names(in: readsDir), ["LIVE-read_page-2.txt"])
    }

    // MARK: - ToolDispatcher full-output side channel

    private func dispatcher(returning result: JSONValue, readsDir: URL? = nil,
                            mcpUuid: String = "MCPUUID00001") throws -> ToolDispatcher {
        let mailbox = IPCMailbox(socketURL: tmpDir.appendingPathComponent("t.sock"), timeoutScheduler: { _, _ in })
        let d = ToolDispatcher(mailbox: mailbox, registry: try ToolRegistry(bundle: .main), mcpUuid: mcpUuid)
        d.dispatchViaSafariOverride = { _, _ in result }
        d.pageReadStore.directoryOverride = readsDir ?? tmpDir.appendingPathComponent("page-reads")
        d.pageReadStore.nowOverride = Date(timeIntervalSince1970: 1_700_000_000)
        d.screenshotStore.directoryOverride = tmpDir.appendingPathComponent("screenshots")
        return d
    }

    private func fullOutput(_ content: String, ext: String, truncated: Bool = false) -> JSONValue {
        .object(["content": .string(content), "ext": .string(ext), "truncated": .bool(truncated)])
    }

    func testReadPage_fullOutputIsStrippedSavedAndDescribed() throws {
        let tree = #"{"tagName":"BODY","role":"body","name":"","attributes":{},"children":[]}"#
        let d = try dispatcher(returning: .object([
            "root": .null, "truncated": .bool(true), "chars": .int(10),
            "url": .string("https://x/"), "title": .string("X"),
            "_fullOutput": fullOutput(tree, ext: "json", truncated: true)
        ]))

        let result = try awaitCall(d, name: "read_page", params: ["tabId": .int(1)])
        guard case let .object(obj) = result, case let .string(path)? = obj["fullOutputPath"] else {
            return XCTFail("expected fullOutputPath, got \(result)")
        }
        XCTAssertNil(obj["_fullOutput"])
        XCTAssertEqual(URL(fileURLWithPath: path).lastPathComponent, "MCPUUID00001-read_page-1700000000000.json")
        XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), tree)
        XCTAssertEqual(obj["fullOutputBytes"], .int(Int64(tree.utf8.count)))
        XCTAssertEqual(obj["fullOutputTruncated"], .bool(true))
        XCTAssertEqual(obj["fullOutputNote"], .string(ToolDispatcher.fullOutputNotes["read_page"]!))
        XCTAssertEqual(obj["truncated"], .bool(true))
        XCTAssertEqual(obj["title"], .string("X"))
    }

    func testGetPageText_fullOutputSavedAsTxt() throws {
        let d = try dispatcher(returning: .object([
            "text": .string("abc"), "url": .string(""), "title": .string(""), "truncated": .bool(true),
            "_fullOutput": fullOutput("abc and the rest — ünïcode", ext: "txt")
        ]))
        let result = try awaitCall(d, name: "get_page_text", params: ["tabId": .int(1)])
        guard case let .object(obj) = result, case let .string(path)? = obj["fullOutputPath"] else {
            return XCTFail("expected fullOutputPath")
        }
        XCTAssertTrue(path.hasSuffix("MCPUUID00001-get_page_text-1700000000000.txt"))
        XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), "abc and the rest — ünïcode")
        XCTAssertEqual(obj["fullOutputTruncated"], .bool(false))
        XCTAssertEqual(obj["fullOutputNote"], .string(
            "The complete page text was saved to fullOutputPath. To act on something you find there, "
                + "call `find` with its text, or `read_page` to get element refs."))
        XCTAssertNil(obj["_fullOutput"])
    }

    func testFullOutputWriteFailure_returnsTruncatedResultWithoutFileFields() throws {
        let blocker = tmpDir.appendingPathComponent("blocked")
        try Data().write(to: blocker)
        let d = try dispatcher(returning: .object([
            "text": .string("abc"), "truncated": .bool(true),
            "_fullOutput": fullOutput("everything", ext: "txt")
        ]), readsDir: blocker)

        let result = try awaitCall(d, name: "get_page_text", params: ["tabId": .int(1)])
        XCTAssertEqual(result, .object(["text": .string("abc"), "truncated": .bool(true)]))
    }

    func testMalformedOrUnexpectedFullOutputIsAlwaysStripped() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        for (tool, side) in [
            ("get_page_text", JSONValue.string("not an object")),
            ("get_page_text", fullOutput("x", ext: "sh")),
            ("find", fullOutput("x", ext: "txt"))
        ] {
            let d = try dispatcher(returning: .object(["ok": .bool(true), "_fullOutput": side]), readsDir: readsDir)
            let result = try awaitCall(d, name: tool, params: ["tabId": .int(1), "query": .string("q")])
            XCTAssertEqual(result, .object(["ok": .bool(true)]), "\(tool): \(side)")
        }
        XCTAssertFalse(fm.fileExists(atPath: readsDir.path), "nothing may be written for these")
    }

    func testSmallResultIsUntouched() throws {
        let plain: JSONValue = .object(["text": .string("hi"), "truncated": .bool(false)])
        let d = try dispatcher(returning: plain)
        XCTAssertEqual(try awaitCall(d, name: "get_page_text", params: ["tabId": .int(1)]), plain)
    }

    func testBatch_nestedFullOutputGoesThroughTheSamePath() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let d = try dispatcher(returning: .object([
            "results": .array([
                .object(["ok": .bool(true), "name": .string("navigate"), "result": .object(["tabId": .int(1)])]),
                .object(["ok": .bool(true), "name": .string("read_page"), "result": .object([
                    "truncated": .bool(true), "_fullOutput": fullOutput("{}", ext: "json")
                ])]),
                .object(["ok": .bool(true), "name": .string("get_page_text"), "result": .object([
                    "truncated": .bool(true), "_fullOutput": fullOutput(String(repeating: "z", count: 1000), ext: "txt")
                ])]),
                .object(["ok": .bool(false), "name": .string("find"), "error": .object(["code": .string("x")])])
            ])
        ]), readsDir: readsDir)

        let result = try awaitCall(d, name: "browser_batch", params: ["actions": .array([])])
        guard case let .object(batch) = result, case let .array(items)? = batch["results"], items.count == 4 else {
            return XCTFail("unexpected batch shape \(result)")
        }
        XCTAssertEqual(items[0], .object(["ok": .bool(true), "name": .string("navigate"), "result": .object(["tabId": .int(1)])]))
        for index in [1, 2] {
            guard case let .object(item) = items[index], case let .object(inner)? = item["result"],
                  case let .string(path)? = inner["fullOutputPath"] else {
                return XCTFail("item \(index) missing fullOutputPath")
            }
            XCTAssertNil(inner["_fullOutput"])
            XCTAssertTrue(fm.fileExists(atPath: path))
            XCTAssertNotNil(inner["fullOutputNote"])
        }
        XCTAssertEqual(try names(in: readsDir).count, 2)
        // Nothing multi-kilobyte left anywhere in the batch result.
        let encoded = try JSONEncoder().encode(result)
        XCTAssertFalse(String(decoding: encoded, as: UTF8.self).contains("zzzzzzzzzz"))
    }

    // MARK: - browser_batch: screenshots and page reads, end to end to MCP content blocks

    /// Valid, long base64 (strict-decodable), so "no long base64 run in text"
    /// is a meaningful check.
    private static let imageBase64 = String(repeating: "iVBORw0KGgoAAAAN", count: 250)
    private static let imageDataUrl = "data:image/png;base64,\(imageBase64)"

    private func screenshotResult(_ imageId: String, saveRequested: Bool) -> JSONValue {
        var obj: [String: JSONValue] = [
            "action": .string("screenshot"), "tabId": .int(1), "imageId": .string(imageId),
            "format": .string("png"), "dataUrl": .string(Self.imageDataUrl)
        ]
        if saveRequested { obj["saveToDiskRequested"] = .bool(true) }
        return .object(obj)
    }

    private func step(_ name: String, _ result: JSONValue) -> JSONValue {
        .object(["ok": .bool(true), "name": .string(name), "result": result])
    }

    private func action(_ name: String, _ input: [String: JSONValue]) -> JSONValue {
        .object(["name": .string(name), "input": .object(input)])
    }

    private func mixedBatch() -> (result: JSONValue, actions: JSONValue) {
        let result: JSONValue = .object([
            "results": .array([
                step("navigate", .object(["tabId": .int(1)])),
                step("computer", screenshotResult("img_saved1", saveRequested: true)),
                step("read_page", .object(["root": .null, "truncated": .bool(true),
                                           "_fullOutput": fullOutput(#"{"tagName":"BODY"}"#, ext: "json")])),
                step("computer", screenshotResult("img_unsaved", saveRequested: false)),
                step("get_page_text", .object(["text": .string("t"), "truncated": .bool(true),
                                               "_fullOutput": fullOutput("the whole text", ext: "txt")])),
                step("computer", .object(["action": .string("zoom"), "imageId": .string("img_zoom2"),
                                          "format": .string("png"), "dataUrl": .string(Self.imageDataUrl),
                                          "saveToDiskRequested": .bool(true)]))
            ])
        ])
        let actions: JSONValue = .array([
            action("navigate", ["url": .string("https://x/"), "tabId": .int(1)]),
            action("computer", ["action": .string("screenshot"), "tabId": .int(1), "save_to_disk": .bool(true)]),
            action("read_page", ["tabId": .int(1)]),
            action("computer", ["action": .string("screenshot"), "tabId": .int(1)]),
            action("get_page_text", ["tabId": .int(1)]),
            action("computer", ["action": .string("zoom"), "tabId": .int(1),
                                "region": .array([.int(0), .int(0), .int(10), .int(10)]), "save_to_disk": .bool(true)])
        ])
        return (result, actions)
    }

    private func jsonText(_ value: JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
        return String(decoding: (try? encoder.encode(value)) ?? Data(), as: UTF8.self)
    }

    private func stepResult(_ result: JSONValue, _ index: Int) -> [String: JSONValue]? {
        guard case let .object(batch) = result, case let .array(items)? = batch["results"],
              index < items.count, case let .object(entry) = items[index],
              case let .object(inner)? = entry["result"] else { return nil }
        return inner
    }

    func testBatch_screenshotsAreSavedWhenAskedAndPageReadsGetFiles() throws {
        let (raw, actions) = mixedBatch()
        let d = try dispatcher(returning: raw)
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])
        let shotsDir = tmpDir.appendingPathComponent("screenshots")

        // Screenshot and zoom with save_to_disk: saved, `path` added, image kept.
        for (index, file) in [(1, "img_saved1.png"), (5, "img_zoom2.png")] {
            let inner = try XCTUnwrap(stepResult(result, index))
            XCTAssertEqual(inner["path"], .string(shotsDir.appendingPathComponent(file).path))
            XCTAssertEqual(inner["dataUrl"], .string(Self.imageDataUrl))
            XCTAssertNil(inner["saveError"])
        }
        XCTAssertEqual(try Data(contentsOf: shotsDir.appendingPathComponent("img_saved1.png")),
                       Data(base64Encoded: Self.imageBase64))
        // Without save_to_disk: no file, no path.
        XCTAssertNil(try XCTUnwrap(stepResult(result, 3))["path"])
        XCTAssertEqual(try names(in: shotsDir), ["img_saved1.png", "img_zoom2.png"])

        // Page reads in the same batch get their files.
        for index in [2, 4] {
            let inner = try XCTUnwrap(stepResult(result, index))
            guard case let .string(path)? = inner["fullOutputPath"] else { return XCTFail("step \(index): no file") }
            XCTAssertTrue(fm.fileExists(atPath: path))
            XCTAssertNotNil(inner["fullOutputBytes"])
            XCTAssertNotNil(inner["fullOutputNote"])
            XCTAssertNil(inner["_fullOutput"])
        }
    }

    func testBatch_screenshotSaveFailureIsReportedOnTheStepAndKeepsTheImage() throws {
        let (raw, actions) = mixedBatch()
        let d = try dispatcher(returning: raw)
        let blocker = tmpDir.appendingPathComponent("shots-blocked")
        try Data().write(to: blocker)
        d.screenshotStore.directoryOverride = blocker

        // The batch itself succeeds: the extension already ran every step.
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])
        let inner = try XCTUnwrap(stepResult(result, 1))
        guard case let .string(message)? = inner["saveError"] else { return XCTFail("no saveError") }
        XCTAssertTrue(message.hasPrefix("computer.screenshot: could not create screenshots directory"), message)
        XCTAssertNil(inner["path"])
        XCTAssertEqual(inner["dataUrl"], .string(Self.imageDataUrl))
        // Other steps are unaffected.
        XCTAssertNotNil(try XCTUnwrap(stepResult(result, 2))["fullOutputPath"])
        XCTAssertNil(try XCTUnwrap(stepResult(result, 3))["saveError"])
    }

    func testBatch_contentBlocksInterleaveEachImageAfterItsStepWithNoBase64InText() throws {
        let (raw, actions) = mixedBatch()
        let d = try dispatcher(returning: raw)
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])

        let blocks = MCPServer.buildContentBlocks(toolName: "browser_batch", result: result, jsonString: jsonText)

        // Steps 0..5 as text; images right after steps 1, 3 and 5.
        let kinds: [String] = blocks.map { block in
            guard case let .object(b) = block, case let .string(type)? = b["type"] else { return "?" }
            return type
        }
        XCTAssertEqual(kinds, ["text", "text", "image", "text", "text", "image", "text", "text", "image"])
        let base64Run = try NSRegularExpression(pattern: "[A-Za-z0-9+/=]{200,}")
        var stepIndexes: [Int64] = []
        for block in blocks {
            guard case let .object(b) = block else { return XCTFail("block not an object") }
            if case let .string(text)? = b["text"] {
                XCTAssertFalse(text.contains("data:image"), text)
                XCTAssertNil(base64Run.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)), text)
                let decoded = try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
                if case let .object(obj) = decoded, case let .int(i)? = obj["step"] { stepIndexes.append(i) }
            } else {
                XCTAssertEqual(b["mimeType"], .string("image/png"))
                XCTAssertEqual(b["data"], .string(Self.imageBase64))
            }
        }
        XCTAssertEqual(stepIndexes, [0, 1, 2, 3, 4, 5])
        // The text block before each image is that image's step, and it names the saved file.
        guard case let .object(b1) = blocks[1], case let .string(t1)? = b1["text"] else { return XCTFail() }
        XCTAssertTrue(t1.contains(#""step":1"#) && t1.contains("img_saved1.png"), t1)
    }

    func testBatch_batchLevelFieldsFollowInALastTextBlock() throws {
        let result: JSONValue = .object([
            "results": .array([
                step("computer", screenshotResult("img_a", saveRequested: false)),
                .object(["ok": .bool(false), "name": .string("find"), "error": .object(["code": .string("x")])])
            ]),
            "stoppedAt": .int(1)
        ])
        let blocks = MCPServer.buildContentBlocks(toolName: "browser_batch", result: result, jsonString: jsonText)
        XCTAssertEqual(blocks.count, 4)
        guard case let .object(last) = blocks[3], case let .string(text)? = last["text"] else { return XCTFail() }
        XCTAssertEqual(text, #"{"stoppedAt":1}"#)
    }

    func testBatch_withoutImagesIsOneTextBlockAsForAnyResult() {
        let result: JSONValue = .object(["results": .array([step("navigate", .object(["tabId": .int(1)]))])])
        let blocks = MCPServer.buildContentBlocks(toolName: "browser_batch", result: result, jsonString: jsonText)
        XCTAssertEqual(blocks, [.object(["type": .string("text"), "text": .string(jsonText(result))])])
    }

    // MARK: - Frame bound

    /// The extension budgets inline + full output in worst-case bytes per
    /// UTF-16 unit (`wireWeight` in `src/shared/wire-budget.ts`). This pins
    /// that Swift's `JSONEncoder` (which writes the appex → worker frame)
    /// never exceeds those weights, and that the five short-escape controls
    /// really are 2 bytes.
    func testJSONEncoderStaysWithinTheExtensionsWireWeights() throws {
        let cases: [(String, Int)] = [
            ("\u{00}", 6), ("\u{1F}", 6), ("\u{0B}", 6), ("\u{7F}", 6), ("\"", 2), ("\\", 2), ("/", 2),
            ("\u{08}", 2), ("\t", 2), ("\n", 2), ("\u{0C}", 2), ("\r", 2),
            ("\u{2028}", 6), ("\u{2029}", 6), ("a", 1), ("é", 2), ("中", 3), ("🚀", 12)
        ]
        for (s, weight) in cases {
            let bytes = try JSONEncoder().encode([s]).count - 4  // minus `["` and `"]`
            XCTAssertLessThanOrEqual(bytes, weight, "U+\(String(s.unicodeScalars.first!.value, radix: 16))")
        }
        for s in ["\u{08}", "\t", "\n", "\u{0C}", "\r"] {
            XCTAssertEqual(try JSONEncoder().encode([s]).count - 4, 2, "short escape for U+\(String(s.unicodeScalars.first!.value, radix: 16))")
        }
    }

    /// Worst case the budget allows — inline near its limit plus a full
    /// output sized to the remaining budget — still frames under 16 MiB.
    func testWorstCaseInlinePlusFullOutputFitsInOneFrame() throws {
        // Mirror of fullOutputBudget: 16 MiB − 512 KiB headroom − inline weight.
        let inlineName = String(repeating: "中", count: 4_000_000)                 // weight 12,000,000
        let inline: JSONValue = .object(["root": .object(["name": .string(inlineName)]), "truncated": .bool(true)])
        let budget = 16 * 1024 * 1024 - 512 * 1024 - 12_000_000 - 64
        let content = String(repeating: "\u{01}", count: budget / 6)               // 6 bytes each
        guard case var .object(obj) = inline else { return XCTFail() }
        obj["_fullOutput"] = fullOutput(content, ext: "json", truncated: true)
        let response = ToolResponse.okResponse(id: UUID().uuidString, mcpUuid: "A1B2C3D4E5F6", result: .object(obj))

        let frame = try MailboxFraming.encode(.toolResponse(response))
        XCTAssertLessThanOrEqual(frame.count - 4, MailboxFraming.maxFrameBytes)
    }

    // MARK: - Helpers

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
}
