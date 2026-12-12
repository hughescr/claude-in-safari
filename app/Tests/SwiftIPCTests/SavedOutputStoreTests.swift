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

        let diffs = SavedOutputPolicy.pageDiffs
        XCTAssertEqual(diffs.subdirectory, "page-diffs")
        XCTAssertEqual(diffs.maxAge, 60 * 60)
        XCTAssertEqual(diffs.maxCount, 20)
        XCTAssertEqual(diffs.maxTotalBytes, 50_000_000)
        XCTAssertEqual(diffs.fileExtensions, ["txt"])
        XCTAssertTrue(diffs.sessionScoped)
        XCTAssertEqual(SavedOutputPolicy.sessionScopedKinds, [.pageReads, .pageDiffs])

        for policy in [shots, reads, diffs] {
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

    func testDispatcherCallAfterSessionEnded_writesNothing() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let session = freshSession()
        SavedOutputStore(policy: .pageReads, directoryOverride: readsDir).deleteFiles(forSession: session)

        // An over-limit read_page or get_page_text has no inline content: it
        // reports the failure.
        for (tool, ext) in [("read_page", "json"), ("get_page_text", "txt")] {
            let d = try dispatcher(returning: .object([
                "url": .string("https://x/"), "truncated": .bool(true),
                "_fullOutput": fullOutput("everything", ext: ext)
            ]), readsDir: readsDir, mcpUuid: session)
            guard case let .object(obj) = try awaitCall(d, name: tool, params: ["tabId": .int(1)]) else {
                return XCTFail("\(tool): expected an object")
            }
            XCTAssertEqual(obj["saveError"], .string("\(tool): could not save the result: session \(session) has ended; not saving"))
            XCTAssertEqual(obj["fullOutputNote"], .string(ToolDispatcher.overLimitUnsavedNote(for: tool)))
            XCTAssertNil(obj["fullOutputPath"])
        }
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

    func testPrune_countKeepsFiftyOfTheSessionIncludingTheNewFile() throws {
        let (s, dir) = store(.pageReads)
        for i in 0 ..< 50 {
            try plant("S1-f\(i).json", in: dir, modified: baseTime.addingTimeInterval(Double(i) - 100))
        }
        let url = try s.save(Data("n".utf8), stem: "read_page-1", ext: "json", session: "S1")

        let left = try names(in: dir)
        XCTAssertEqual(left.count, 50)
        XCTAssertTrue(left.contains(url.lastPathComponent))
        XCTAssertFalse(left.contains("S1-f0.json"), "the oldest goes first")
        XCTAssertTrue(left.contains("S1-f1.json"))
    }

    func testPrune_countCapIsPerSession_byteCapIsAcrossSessions() throws {
        let (s, dir) = store(.pageReads)
        // Another session's 60 files, newer than this session's 49: none is
        // pushed out by this session's saves, and they do not count here.
        for i in 0 ..< 49 {
            try plant("S1-mine\(i).json", in: dir, modified: baseTime.addingTimeInterval(Double(i) - 200))
        }
        for i in 0 ..< 60 {
            try plant("S2-theirs\(i).json", in: dir, modified: baseTime.addingTimeInterval(Double(i) - 100))
        }
        let first = try s.save(Data("n".utf8), stem: "read_page-1", ext: "json", session: "S1")
        XCTAssertEqual(try names(in: dir).count, 110, "50 of S1 (the cap, not exceeded) + 60 of S2")
        let second = try s.save(Data("n".utf8), stem: "read_page-2", ext: "json", session: "S1")
        var left = try names(in: dir)
        XCTAssertEqual(left.filter { $0.hasPrefix("S1-") }.count, 50)
        XCTAssertEqual(left.filter { $0.hasPrefix("S2-") }.count, 60, "the other session's files untouched")
        XCTAssertFalse(left.contains("S1-mine0.json"), "only this session's oldest goes")
        XCTAssertTrue(left.isSuperset(of: [first.lastPathComponent, second.lastPathComponent]))

        // The byte cap still counts every session's files, oldest first.
        try plant("S2-big.json", in: dir, modified: baseTime.addingTimeInterval(-500), bytes: 100_000_000)
        _ = try s.save(Data("n".utf8), stem: "read_page-3", ext: "json", session: "S1")
        left = try names(in: dir)
        XCTAssertFalse(left.contains("S2-big.json"), "another session's file goes by total size")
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
        let diffsDir = tmpDir.appendingPathComponent("page-diffs")
        try plant("\(session)-pageDiff-1.txt", in: diffsDir, modified: baseTime)
        try plant("OTHER-pageDiff-2.txt", in: diffsDir, modified: baseTime)

        let manager = try makeManager()
        manager.testHookInsertSession(mcpUuid: session)
        manager.testHookEndSession(mcpUuid: session)

        XCTAssertEqual(try names(in: readsDir), ["OTHER-read_page-2.json"])
        XCTAssertEqual(try names(in: diffsDir), ["OTHER-pageDiff-2.txt"])
        XCTAssertThrowsError(try SavedOutputStore(policy: .pageReads)
            .save(Data("late".utf8), stem: "read_page-3", ext: "json", session: session))
        XCTAssertThrowsError(try SavedOutputStore(policy: .pageDiffs)
            .save(Data("late".utf8), stem: "pageDiff-3", ext: "txt", session: session))
    }

    /// S1: a session torn down before it ran (failed {ready} reply or relay
    /// accept) is NOT marked ended. The shim keeps one mcpUuid for its life
    /// and retries with it, so the retried, live session must still save; it
    /// is marked ended only when a session that ran ends.
    func testSessionTornDownBeforeItRanIsNotMarkedEnded() throws {
        SavedOutputStore.cachesRootOverrideForTests = tmpDir
        let session = freshSession()
        let manager = try makeManager()   // production onSessionEnded
        manager.testHookInsertSession(mcpUuid: session)
        manager.testHookAbortSessionBeforeRun(mcpUuid: session)

        // The shim retries with the same id; that session runs and saves.
        manager.testHookInsertSession(mcpUuid: session)
        let saved = try SavedOutputStore(policy: .pageReads)
            .save(Data("ok".utf8), stem: "read_page-1", ext: "json", session: session)
        XCTAssertTrue(FileManager.default.fileExists(atPath: saved.path))

        manager.testHookEndSession(mcpUuid: session)
        XCTAssertFalse(FileManager.default.fileExists(atPath: saved.path))
        XCTAssertThrowsError(try SavedOutputStore(policy: .pageReads)
            .save(Data("late".utf8), stem: "read_page-2", ext: "json", session: session))
    }

    func testPreRunTeardownDoesNotCallOnSessionEnded() throws {
        var ended: [String] = []
        let manager = try makeManager(onSessionEnded: { ended.append($0) })
        manager.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        manager.testHookAbortSessionBeforeRun(mcpUuid: "A1B2C3D4E5F6")
        XCTAssertEqual(ended, [])
        XCTAssertTrue(manager.hasAdmittedSession("A1B2C3D4E5F6"))
        XCTAssertFalse(manager.hasAdmittedSession("B1B2C3D4E5F6"))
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
        XCTAssertEqual(s.sweepFiles(modifiedBefore: workerStart, sparing: { _ in false }), 2)
        XCTAssertEqual(try names(in: dir), ["LIVE-read_page-3.json", "LIVE-read_page-4.txt"])
    }

    func testSweepAtWorkerStart_sweepsPageReadsOnlyBeforeTheWorkerStart() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let workerStart = baseTime
        try plant("DEAD-read_page-1.json", in: readsDir, modified: workerStart.addingTimeInterval(-30))
        try plant("LIVE-read_page-2.txt", in: readsDir, modified: workerStart.addingTimeInterval(30))
        var asked: [String] = []
        SavedOutputStore.sweepAtWorkerStart(workerStartedAt: workerStart, isAdmittedSession: { _ in false }) { policy in
            asked.append(policy.subdirectory)
            return self.tmpDir.appendingPathComponent(policy.subdirectory)
        }
        XCTAssertEqual(asked, ["screenshots", "page-reads", "page-diffs", "recordings"])
        XCTAssertEqual(try names(in: readsDir), ["LIVE-read_page-2.txt"])
    }

    /// A temp file left by a SIGKILL between write and rename (holding full
    /// page text) is removed at the next worker start, whatever its age, for
    /// every kind; a temp file from after the (injected) start is not, and
    /// real screenshot files keep their 24 h / 100-file retention.
    func testSweepAtWorkerStart_removesTempFilesFromBeforeTheWorkerStart() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let shotsDir = tmpDir.appendingPathComponent("screenshots")
        let workerStart = baseTime
        let killed = "\(SavedOutputStore.tempFilePrefix)\(UUID().uuidString)"
        let newer = "\(SavedOutputStore.tempFilePrefix)\(UUID().uuidString)"
        try plant(killed, in: readsDir, modified: workerStart.addingTimeInterval(-60))   // well under maxAge
        try plant(newer, in: readsDir, modified: workerStart.addingTimeInterval(1))
        try plant(killed, in: shotsDir, modified: workerStart.addingTimeInterval(-60))
        try plant("img_old.png", in: shotsDir, modified: workerStart.addingTimeInterval(-3600))
        try plant("LIVE-read_page-1.json", in: readsDir, modified: workerStart.addingTimeInterval(5))
        let gifsDir = tmpDir.appendingPathComponent("recordings")
        try plant(killed, in: gifsDir, modified: workerStart.addingTimeInterval(-60))
        try plant("clip.gif", in: gifsDir, modified: workerStart.addingTimeInterval(-3600))

        SavedOutputStore.sweepAtWorkerStart(workerStartedAt: workerStart, isAdmittedSession: { _ in false }) { policy in
            self.tmpDir.appendingPathComponent(policy.subdirectory)
        }

        XCTAssertEqual(try names(in: readsDir), [newer, "LIVE-read_page-1.json"])
        XCTAssertEqual(try names(in: shotsDir), ["img_old.png"], "only the temp file goes; the PNG keeps its retention")
        XCTAssertEqual(try names(in: gifsDir), ["clip.gif"], "only the temp file goes; the GIF keeps its retention")
    }

    /// S3: a file of a session this worker admitted survives the sweep even
    /// when its modification date is before the worker start (the clock
    /// stepped back, or the sweep ran late); another session's is removed.
    /// The predicate is the production one, `WorkerSessionManager.hasAdmittedSession`.
    func testSweep_sparesFilesOfAnAdmittedSessionWhateverTheirDate() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let workerStart = baseTime
        let live = freshSession()
        let manager = try makeManager(onSessionEnded: { _ in })
        manager.testHookInsertSession(mcpUuid: live)
        XCTAssertTrue(manager.hasAdmittedSession(live))
        try plant("\(live)-read_page-1.json", in: readsDir, modified: workerStart.addingTimeInterval(-7200))
        try plant("DEADDEADDEAD-read_page-2.json", in: readsDir, modified: workerStart.addingTimeInterval(-7200))
        try plant("nodash.txt", in: readsDir, modified: workerStart.addingTimeInterval(-7200))

        SavedOutputStore.sweepAtWorkerStart(workerStartedAt: workerStart,
                                            isAdmittedSession: manager.hasAdmittedSession) { _ in readsDir }

        XCTAssertEqual(try names(in: readsDir), ["\(live)-read_page-1.json"])
    }

    // MARK: - ToolDispatcher full-output side channel

    /// A dispatcher whose extension answers every request with `result` (one
    /// entry per step for a batch-shaped one). With `pageDiffs`, acting calls
    /// take snapshots too: each tab's snapshot hops answer, in turn, a page of
    /// one line and the same page with a second line added (`snapshotAnswers`).
    private func dispatcher(returning result: JSONValue, readsDir: URL? = nil,
                            mcpUuid: String = "MCPUUID00001", pageDiffs: Bool = false) throws -> ToolDispatcher {
        let mailbox = IPCMailbox(socketURL: tmpDir.appendingPathComponent("t.sock"), timeoutScheduler: { _, _ in })
        let d = ToolDispatcher(mailbox: mailbox, registry: try ToolRegistry(bundle: .main), mcpUuid: mcpUuid)
        d.pageDiffEnabled = pageDiffs
        let answer = stepAnswers(result) ?? { _, _ in result }
        let snapshot = snapshotAnswers()
        d.dispatchViaSafariOverride = { name, params in
            if case let .object(obj) = params, obj["_snapshot"] == .bool(true) { return snapshot(obj) }
            return try await answer(name, params)
        }
        d.pageReadStore.directoryOverride = readsDir ?? tmpDir.appendingPathComponent("page-reads")
        d.pageReadStore.nowOverride = Date(timeIntervalSince1970: 1_700_000_000)
        d.pageDiffStore.directoryOverride = tmpDir.appendingPathComponent("page-diffs")
        d.pageDiffStore.nowOverride = Date(timeIntervalSince1970: 1_700_000_000)
        d.screenshotStore.directoryOverride = tmpDir.appendingPathComponent("screenshots")
        return d
    }

    /// Answers to page-diff snapshot hops: a "before" hop (no `_since`) gets
    /// a one-line page, an "after" hop that page plus a 300-byte line, so
    /// every acting call has a small diff.
    private func snapshotAnswers() -> ([String: JSONValue]) -> JSONValue {
        { obj in
            let first = #"{"refId":"ref_1","tagName":"BODY","role":"body","name":"","attributes":{}}"#
            let added = #"  {"refId":"ref_2","tagName":"P","role":"p","name":""# + String(repeating: "a", count: 300)
                + #"","attributes":{}}"#
            let text = obj["_since"] == nil ? first : first + "\n" + added
            return .object([
                "lines": .string(text), "lineCount": .int(text == first ? 1 : 2), "truncated": .bool(false),
                "url": .string("https://page.test/"), "title": .string("Page"), "documentId": .int(1),
                "hash": .string(text), "loading": .bool(false), "tabUrl": .string("https://page.test/")
            ])
        }
    }

    /// For a batch-shaped `{results: [...]}`: the extension's answers to the
    /// batch's steps, which the app sends one request per step, in order.
    /// Request i gets entry i's `result`, or its `error` thrown as the tool
    /// error the extension would have sent. `nil` for any other result.
    private func stepAnswers(_ batch: JSONValue) -> ((String, JSONValue) async throws -> JSONValue)? {
        guard case let .object(obj) = batch, case let .array(entries)? = obj["results"] else { return nil }
        let next = LockedBox(0)
        return { _, _ in
            var index = 0
            next.mutate { index = $0; $0 += 1 }
            guard index < entries.count, case let .object(entry) = entries[index] else {
                throw ToolDispatcher.DispatchError.internalError("no answer for step \(index)")
            }
            if let result = entry["result"] { return result }
            guard case let .object(error)? = entry["error"], case let .string(code)? = error["code"],
                  let errorCode = MailboxErrorCode(rawValue: code), case let .string(message)? = error["message"] else {
                throw ToolDispatcher.DispatchError.internalError("step \(index): malformed error entry")
            }
            var requires: String?
            if case let .string(r)? = error["requires"] { requires = r }
            throw ToolDispatcher.DispatchError.toolError(errorCode, message, requires, error["data"])
        }
    }

    /// Valid inputs for the steps of a batch-shaped `{results: [...]}`, one
    /// action per entry, for tests whose steps' params do not matter.
    private func stepActions(_ batch: JSONValue) -> JSONValue {
        guard case let .object(obj) = batch, case let .array(entries)? = obj["results"] else { return .array([]) }
        return .array(entries.map { entry in
            guard case let .object(e) = entry, case let .string(name)? = e["name"] else { return .null }
            return action(name, Self.minimalInputs[name] ?? ["tabId": .int(1)])
        })
    }

    private static let minimalInputs: [String: [String: JSONValue]] = [
        "navigate": ["url": .string("https://x/"), "tabId": .int(1)],
        "find": ["query": .string("q"), "tabId": .int(1)],
        "javascript_tool": ["action": .string("javascript_exec"), "text": .string("x"), "tabId": .int(1)],
        "computer": ["action": .string("screenshot"), "tabId": .int(1)]
    ]

    private func fullOutput(_ content: String, ext: String, truncated: Bool = false) -> JSONValue {
        .object(["content": .string(content), "ext": .string(ext), "truncated": .bool(truncated)])
    }

    func testReadPage_fullOutputIsStrippedSavedWithItsRefsAndDescribed() throws {
        // The extension's over-limit shape: no `root`, the complete tree
        // (with every refId) in `_fullOutput`.
        let tree = #"{"refId":"ref_1","tagName":"BODY","role":"body","name":"","attributes":{},"#
            + #""children":[{"refId":"ref_7","tagName":"BUTTON","role":"button","name":"Go","attributes":{},"children":[]}]}"#
        let d = try dispatcher(returning: .object([
            "truncated": .bool(true), "chars": .int(Int64(tree.utf16.count)),
            "url": .string("https://x/"), "title": .string("X"),
            "_fullOutput": fullOutput(tree, ext: "json", truncated: true)
        ]))

        let result = try awaitCall(d, name: "read_page", params: ["tabId": .int(1)])
        guard case let .object(obj) = result, case let .string(path)? = obj["fullOutputPath"] else {
            return XCTFail("expected fullOutputPath, got \(result)")
        }
        XCTAssertEqual(Set(obj.keys), ["truncated", "chars", "url", "title", "fullOutputPath", "fullOutputBytes",
                                       "fullOutputTruncated", "fullOutputNote"])
        XCTAssertEqual(URL(fileURLWithPath: path).lastPathComponent, "MCPUUID00001-read_page-1700000000000.json")
        XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), tree, "saved as sent, refIds included")
        XCTAssertEqual(obj["fullOutputBytes"], .int(Int64(tree.utf8.count)))
        XCTAssertEqual(obj["fullOutputTruncated"], .bool(true))
        XCTAssertEqual(obj["fullOutputNote"], .string(ToolDispatcher.overLimitSavedNote(for: "read_page")))
        XCTAssertEqual(obj["fullOutputNote"], .string(
            "The accessibility tree is not in this reply; it was saved to fullOutputPath, a temporary file. "
                + "Its refIds are valid: "
                + "pass one as `ref` or `ref_id`. For a smaller tree, call `find`, or `read_page` with `ref_id`, "
                + "a smaller `depth`, or `filter: \"interactive\"`."))
        XCTAssertEqual(obj["truncated"], .bool(true))
        XCTAssertEqual(obj["title"], .string("X"))
    }

    func testGetPageText_fullOutputSavedAsTxt() throws {
        // The extension's over-limit shape: no inline text, the text in `_fullOutput`.
        let d = try dispatcher(returning: .object([
            "url": .string(""), "title": .string(""), "truncated": .bool(true),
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
            "The result exceeded the inline size limit and was saved to fullOutputPath, a temporary file. "
                + "To act on something you "
                + "find there, call `find` with its text, or `read_page` to get element refs."))
        XCTAssertNil(obj["_fullOutput"])
        XCTAssertNil(obj["text"])
    }

    func testJavascriptTool_fullOutputIsStrippedSavedAndDescribed() throws {
        let sentinel: JSONValue = .object(["_truncated": .bool(true), "originalSize": .int(300_002)])
        let d = try dispatcher(returning: .object([
            "result": sentinel, "method": .string("eval"),
            "_fullOutput": fullOutput("<html> and the rest — ünïcode", ext: "txt", truncated: true)
        ]))
        let result = try awaitCall(d, name: "javascript_tool",
                                   params: ["action": .string("javascript_exec"), "text": .string("x"), "tabId": .int(1)])
        guard case let .object(obj) = result, case let .string(path)? = obj["fullOutputPath"] else {
            return XCTFail("expected fullOutputPath, got \(result)")
        }
        XCTAssertNil(obj["_fullOutput"])
        XCTAssertEqual(URL(fileURLWithPath: path).lastPathComponent, "MCPUUID00001-javascript_tool-1700000000000.txt")
        XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), "<html> and the rest — ünïcode")
        XCTAssertEqual(obj["fullOutputBytes"], .int(Int64("<html> and the rest — ünïcode".utf8.count)))
        XCTAssertEqual(obj["fullOutputTruncated"], .bool(true))
        XCTAssertEqual(obj["fullOutputNote"], .string(
            "The result exceeded the inline size limit and was saved to fullOutputPath, a temporary file. "
                + "Read that file for the "
                + "value, or re-run with an expression that returns only the part you need."))
        XCTAssertEqual(obj["result"], sentinel, "only the sentinel, no part of the value")
        XCTAssertEqual(obj["method"], .string("eval"))
    }

    func testJavascriptTool_jsonFullOutputSavedAsJson() throws {
        let json = #"{"rows":[1,2,3]}"#
        let d = try dispatcher(returning: .object([
            "result": .object(["_truncated": .bool(true), "originalSize": .int(300_000)]),
            "method": .string("csp_fallback"),
            "_fullOutput": fullOutput(json, ext: "json")
        ]))
        let result = try awaitCall(d, name: "javascript_tool",
                                   params: ["action": .string("javascript_exec"), "text": .string("x"), "tabId": .int(1)])
        guard case let .object(obj) = result, case let .string(path)? = obj["fullOutputPath"] else {
            return XCTFail("expected fullOutputPath")
        }
        XCTAssertTrue(path.hasSuffix("MCPUUID00001-javascript_tool-1700000000000.json"))
        XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), json)
        XCTAssertEqual(obj["fullOutputTruncated"], .bool(false))
    }

    func testFullOutputWriteFailure_reportsSaveError() throws {
        let blocker = tmpDir.appendingPathComponent("blocked")
        try Data().write(to: blocker)
        for tool in ["read_page", "get_page_text", "javascript_tool"] {
            let d = try dispatcher(returning: .object([
                "truncated": .bool(true), "_fullOutput": fullOutput("everything", ext: "txt")
            ]), readsDir: blocker)
            guard case let .object(obj) = try awaitCall(d, name: tool, params: ["tabId": .int(1)]) else {
                return XCTFail("\(tool): expected an object")
            }
            guard case let .string(message)? = obj["saveError"] else { return XCTFail("\(tool): no saveError") }
            XCTAssertTrue(message.hasPrefix("\(tool): could not save the result: could not create page-reads directory"), message)
            XCTAssertEqual(obj["fullOutputNote"], .string(ToolDispatcher.overLimitUnsavedNote(for: tool)))
            XCTAssertNil(obj["fullOutputPath"])
            XCTAssertEqual(obj["truncated"], .bool(true))
        }
    }

    func testMalformedOrUnexpectedFullOutputIsAlwaysStripped() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        // On a tool that never carries one: dropped silently.
        let unexpected = try dispatcher(returning: .object(["ok": .bool(true), "_fullOutput": fullOutput("x", ext: "txt")]),
                                        readsDir: readsDir)
        XCTAssertEqual(try awaitCall(unexpected, name: "find", params: ["tabId": .int(1), "query": .string("q")]),
                       .object(["ok": .bool(true)]))
        // On a tool whose content is only in the side channel: the loss is
        // reported, never an empty-looking success.
        for (tool, side) in [
            ("read_page", JSONValue.string("not an object")),
            ("read_page", fullOutput("x", ext: "sh")),
            ("get_page_text", JSONValue.string("not an object")),
            ("get_page_text", fullOutput("x", ext: "sh")),
            ("javascript_tool", .object(["content": .int(1), "ext": .string("txt")])),
            ("javascript_tool", .object(["ext": .string("json")]))
        ] {
            let d = try dispatcher(returning: .object(["truncated": .bool(true), "_fullOutput": side]), readsDir: readsDir)
            let result = try awaitCall(d, name: tool, params: ["tabId": .int(1)])
            XCTAssertEqual(result, .object([
                "truncated": .bool(true),
                "saveError": .string("\(tool): could not save the result: the extension sent a malformed _fullOutput field"),
                "fullOutputNote": .string(ToolDispatcher.overLimitUnsavedNote(for: tool))
            ]), "\(tool): \(side)")
        }
        XCTAssertFalse(fm.fileExists(atPath: readsDir.path), "nothing may be written for these")
    }

    func testOversizedFullOutputIsCutByTheApp() throws {
        // A forged side channel larger than FULL_OUTPUT_MAX is cut at a
        // code-point boundary: UTF-8 bytes for text, and a cut JSON text is
        // saved as .txt (no longer JSON).
        let d = try dispatcher(returning: .object([
            "result": .object(["_truncated": .bool(true), "originalSize": .int(1)]), "method": .string("eval"),
            "_fullOutput": fullOutput("ab€€", ext: "json")
        ]))
        d.fullOutputLimit = 4  // "ab" + 2 of the 3 bytes of "€": cut back to "ab"
        guard case let .object(obj) = try awaitCall(d, name: "javascript_tool", params: ["tabId": .int(1)]),
              case let .string(path)? = obj["fullOutputPath"] else { return XCTFail("expected a file") }
        XCTAssertTrue(path.hasSuffix(".txt"), path)
        XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), "ab")
        XCTAssertEqual(obj["fullOutputBytes"], .int(2))
        XCTAssertEqual(obj["fullOutputTruncated"], .bool(true))

        // read_page is bounded in UTF-16 code units (JS string length), as
        // the extension bounds it: a surrogate pair is never split.
        let read = try dispatcher(returning: .object([
            "truncated": .bool(true), "_fullOutput": fullOutput("a😀😀", ext: "json")
        ]), readsDir: tmpDir.appendingPathComponent("reads2"))
        read.fullOutputLimit = 4  // "a" + one pair (3 units), the next pair would make 5
        guard case let .object(robj) = try awaitCall(read, name: "read_page", params: ["tabId": .int(1)]),
              case let .string(rpath)? = robj["fullOutputPath"] else { return XCTFail("expected a file") }
        XCTAssertEqual(try String(contentsOfFile: rpath, encoding: .utf8), "a😀")
        XCTAssertTrue(rpath.hasSuffix(".txt"), "a cut tree is no longer JSON: \(rpath)")
        XCTAssertEqual(robj["fullOutputTruncated"], .bool(true))

        // Content within the cap is saved whole, its ext kept.
        let whole = try dispatcher(returning: .object([
            "truncated": .bool(true), "_fullOutput": fullOutput("a😀😀", ext: "json")
        ]), readsDir: tmpDir.appendingPathComponent("reads3"))
        whole.fullOutputLimit = 5
        guard case let .object(wobj) = try awaitCall(whole, name: "read_page", params: ["tabId": .int(1)]),
              case let .string(wpath)? = wobj["fullOutputPath"] else { return XCTFail("expected a file") }
        XCTAssertTrue(wpath.hasSuffix(".json"), wpath)
        XCTAssertEqual(wobj["fullOutputTruncated"], .bool(false))
        XCTAssertEqual(ToolDispatcher.fullOutputMax, 5_000_000)
    }

    func testSmallResultIsUntouched() throws {
        let plain: JSONValue = .object(["text": .string("hi"), "truncated": .bool(false)])
        let d = try dispatcher(returning: plain)
        XCTAssertEqual(try awaitCall(d, name: "get_page_text", params: ["tabId": .int(1)]), plain)
    }

    func testBatch_nestedFullOutputGoesThroughTheSamePath() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let raw: JSONValue = .object([
            "results": .array([
                .object(["ok": .bool(true), "name": .string("navigate"), "result": .object(["tabId": .int(1)])]),
                .object(["ok": .bool(true), "name": .string("read_page"), "result": .object([
                    "truncated": .bool(true), "_fullOutput": fullOutput("{}", ext: "json")
                ])]),
                .object(["ok": .bool(true), "name": .string("get_page_text"), "result": .object([
                    "truncated": .bool(true), "_fullOutput": fullOutput(String(repeating: "z", count: 1000), ext: "txt")
                ])]),
                .object(["ok": .bool(true), "name": .string("javascript_tool"), "result": .object([
                    "result": .object(["_truncated": .bool(true), "originalSize": .int(2002)]),
                    "method": .string("eval"),
                    "_fullOutput": fullOutput(String(repeating: "q", count: 2000), ext: "txt")
                ])]),
                .object(["ok": .bool(false), "name": .string("find"),
                         "error": .object(["code": .string("tab_not_found"), "message": .string("m")])])
            ])
        ])
        let d = try dispatcher(returning: raw, readsDir: readsDir)

        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])
        guard case let .object(batch) = result, case let .array(items)? = batch["results"], items.count == 5 else {
            return XCTFail("unexpected batch shape \(result)")
        }
        XCTAssertEqual(items[0], .object(["ok": .bool(true), "name": .string("navigate"), "result": .object(["tabId": .int(1)])]))
        for index in [1, 2, 3] {
            guard case let .object(item) = items[index], case let .object(inner)? = item["result"],
                  case let .string(path)? = inner["fullOutputPath"] else {
                return XCTFail("item \(index) missing fullOutputPath")
            }
            XCTAssertNil(inner["_fullOutput"])
            XCTAssertTrue(fm.fileExists(atPath: path))
            XCTAssertNotNil(inner["fullOutputNote"])
        }
        let jsStep = try XCTUnwrap(stepResult(result, 3))
        XCTAssertEqual(jsStep["fullOutputNote"], .string(ToolDispatcher.overLimitSavedNote(for: "javascript_tool")))
        guard case let .string(jsPath)? = jsStep["fullOutputPath"] else { return XCTFail("javascript_tool step: no file") }
        XCTAssertTrue(jsPath.hasSuffix("-javascript_tool-1700000000000.txt"))
        XCTAssertEqual(try String(contentsOfFile: jsPath, encoding: .utf8), String(repeating: "q", count: 2000))
        XCTAssertEqual(try names(in: readsDir).count, 3)
        // Nothing multi-kilobyte left anywhere in the batch result.
        let encoded = try JSONEncoder().encode(result)
        XCTAssertFalse(String(decoding: encoded, as: UTF8.self).contains("zzzzzzzzzz"))
        XCTAssertFalse(String(decoding: encoded, as: UTF8.self).contains("qqqqqqqqqq"))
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

        // The batch itself succeeds: every step has already run.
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

    // MARK: - Inline image budget (one reply carries at most `inlineImageLimit` image bytes inline)

    /// A PNG-typed result image of exactly `bytes` decoded bytes.
    private func image(_ bytes: Int) -> (base64: String, data: Data) {
        let data = Data((0 ..< bytes).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ 7) })
        return (data.base64EncodedString(), data)
    }

    private func shot(_ imageId: String, _ base64: String, action: String = "screenshot",
                      saveRequested: Bool = false) -> JSONValue {
        var obj: [String: JSONValue] = [
            "action": .string(action), "tabId": .int(1), "imageId": .string(imageId),
            "format": .string("png"), "dataUrl": .string("data:image/png;base64,\(base64)")
        ]
        if saveRequested { obj["saveToDiskRequested"] = .bool(true) }
        return .object(obj)
    }

    private func shotParams(saveToDisk: Bool = false, action: String = "screenshot") -> [String: JSONValue] {
        var params: [String: JSONValue] = ["action": .string(action), "tabId": .int(1)]
        if action == "zoom" { params["region"] = .array([.int(0), .int(0), .int(10), .int(10)]) }
        if saveToDisk { params["save_to_disk"] = .bool(true) }
        return params
    }

    private func blockTypes(_ blocks: [JSONValue]) -> [String] {
        blocks.map { block in
            guard case let .object(b) = block, case let .string(type)? = b["type"] else { return "?" }
            return type
        }
    }

    /// No data URL and no long base64 run in any text block of the reply.
    private func assertNoImageDataInText(_ blocks: [JSONValue], file: StaticString = #filePath, line: UInt = #line) throws {
        let base64Run = try NSRegularExpression(pattern: "[A-Za-z0-9+/=]{200,}")
        for case let .object(b) in blocks {
            guard case let .string(text)? = b["text"] else { continue }
            XCTAssertFalse(text.contains("data:image"), text, file: file, line: line)
            XCTAssertFalse(text.contains("dataUrl"), text, file: file, line: line)
            XCTAssertNil(base64Run.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)), text,
                         file: file, line: line)
        }
    }

    func testInlineImageBudget_productionLimitIsFiveMillionDecodedBytes() throws {
        XCTAssertEqual(ToolDispatcher.maxInlineImageBytes, 5_000_000)
        XCTAssertEqual(try dispatcher(returning: .null).inlineImageLimit, 5_000_000)
    }

    func testInlineImage_decodedSizeAndParsingMatchTheLifter() {
        for count in [1, 2, 3, 4, 299, 300, 301] {
            let b64 = image(count).base64
            XCTAssertEqual(InlineImage(result: shot("i", b64))?.decodedByteCount, count, "padded, \(count) bytes")
            let unpadded = b64.replacingOccurrences(of: "=", with: "")
            XCTAssertEqual(InlineImage(result: shot("i", unpadded))?.decodedByteCount, count, "unpadded, \(count) bytes")
        }
        let svg = InlineImage(result: .object(["dataUrl": .string("data:image/svg+xml;base64,PHN2Zz4=")]))
        XCTAssertEqual(svg?.mimeType, "image/svg+xml")
        XCTAssertEqual(svg.map { String($0.base64) }, "PHN2Zz4=")
        for notAnImage in ["data:image/;base64,AAAA", "data:image/png;base64,", "data:image/png;utf8,AAAA",
                           "data:image/p g;base64,AAAA", "data:application/pdf;base64,JVBERi0", "AAAA"] {
            XCTAssertNil(InlineImage(result: .object(["dataUrl": .string(notAnImage)])), notAnImage)
        }
        XCTAssertNil(InlineImage(result: .object(["dataUrl": .int(1)])))
        XCTAssertNil(InlineImage(result: .string("data:image/png;base64,AAAA")))
    }

    func testOverBudgetImageWithoutSaveToDisk_isSavedAndNotSentInline() throws {
        let img = image(3000)
        let d = try dispatcher(returning: shot("img_big", img.base64))
        d.inlineImageLimit = 2999
        let result = try awaitCall(d, name: "computer", params: shotParams())

        guard case let .object(obj) = result else { return XCTFail("expected an object, got \(result)") }
        let path = tmpDir.appendingPathComponent("screenshots/img_big.png").path
        XCTAssertEqual(obj["path"], .string(path))
        XCTAssertEqual(obj["imageNote"], .string("Image exceeded the inline size limit and was saved to path, a temporary file."))
        XCTAssertNil(obj["dataUrl"])
        XCTAssertNil(obj["saveError"])
        XCTAssertEqual(obj["imageId"], .string("img_big"), "the rest of the result is kept")
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path)), img.data)

        let blocks = MCPServer.buildContentBlocks(toolName: "computer", result: result, jsonString: jsonText)
        XCTAssertEqual(blockTypes(blocks), ["text"])
        try assertNoImageDataInText(blocks)
        XCTAssertFalse(jsonText(.array(blocks)).contains(String(img.base64.prefix(64))), "no base64 anywhere in the reply")
    }

    func testUnderBudgetImage_isUnchangedWithAndWithoutSaveToDisk() throws {
        let img = image(3000)
        let raw = shot("img_fits", img.base64)
        let d = try dispatcher(returning: raw)
        d.inlineImageLimit = 3000  // exactly equal fits

        XCTAssertEqual(try awaitCall(d, name: "computer", params: shotParams()), raw)
        XCTAssertFalse(fm.fileExists(atPath: tmpDir.appendingPathComponent("screenshots").path), "nothing saved")

        let saved = try dispatcher(returning: shot("img_fits", img.base64, saveRequested: true))
        saved.inlineImageLimit = 3000
        let result = try awaitCall(saved, name: "computer", params: shotParams(saveToDisk: true))
        guard case let .object(obj) = result else { return XCTFail("expected an object") }
        XCTAssertEqual(obj["dataUrl"], .string("data:image/png;base64,\(img.base64)"))
        XCTAssertEqual(obj["path"], .string(tmpDir.appendingPathComponent("screenshots/img_fits.png").path))
        XCTAssertNil(obj["imageNote"])
        let blocks = MCPServer.buildContentBlocks(toolName: "computer", result: result, jsonString: jsonText)
        XCTAssertEqual(blockTypes(blocks), ["text", "image"])
        guard case let .object(imageBlock) = blocks[1] else { return XCTFail() }
        XCTAssertEqual(imageBlock["data"], .string(img.base64))
    }

    func testBatch_imagesInlineInStepOrderUntilTheBudgetIsUsedThenGoToDisk() throws {
        // Budget 1000: A(400) and B(500) fit (900 used); C(200) does not and
        // goes to disk (its save_to_disk saves it once); D(100) still fits
        // exactly (1000 used); E(1) does not.
        let sizes = [("img_a", 400), ("img_b", 500), ("img_c", 200), ("img_d", 100), ("img_e", 1)]
        let images = sizes.map { image($0.1) }
        let raw: JSONValue = .object(["results": .array([
            step("computer", shot("img_a", images[0].base64)),
            step("computer", shot("img_b", images[1].base64, action: "zoom")),
            step("navigate", .object(["tabId": .int(1)])),
            step("computer", shot("img_c", images[2].base64, saveRequested: true)),
            step("computer", shot("img_d", images[3].base64)),
            step("computer", shot("img_e", images[4].base64))
        ])])
        let actions: JSONValue = .array([
            action("computer", shotParams()),
            action("computer", shotParams(action: "zoom")),
            action("navigate", ["url": .string("https://x/"), "tabId": .int(1)]),
            action("computer", shotParams(saveToDisk: true)),
            action("computer", shotParams()),
            action("computer", shotParams())
        ])
        let d = try dispatcher(returning: raw)
        d.inlineImageLimit = 1000
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])
        let shotsDir = tmpDir.appendingPathComponent("screenshots")

        for (stepIndex, imageIndex) in [(0, 0), (1, 1), (4, 3)] {
            let inner = try XCTUnwrap(stepResult(result, stepIndex))
            XCTAssertEqual(inner["dataUrl"], .string("data:image/png;base64,\(images[imageIndex].base64)"), "step \(stepIndex)")
            XCTAssertNil(inner["imageNote"])
            XCTAssertNil(inner["path"])
        }
        for (stepIndex, imageIndex) in [(3, 2), (5, 4)] {
            let inner = try XCTUnwrap(stepResult(result, stepIndex))
            let file = shotsDir.appendingPathComponent("\(sizes[imageIndex].0).png")
            XCTAssertNil(inner["dataUrl"], "step \(stepIndex)")
            XCTAssertEqual(inner["path"], .string(file.path))
            XCTAssertEqual(inner["imageNote"], .string(ToolDispatcher.imageNoteSaved))
            XCTAssertEqual(try Data(contentsOf: file), images[imageIndex].data)
        }
        XCTAssertEqual(try names(in: shotsDir), ["img_c.png", "img_e.png"], "saved once each, nothing else")

        let blocks = MCPServer.buildContentBlocks(toolName: "browser_batch", result: result, jsonString: jsonText)
        XCTAssertEqual(blockTypes(blocks), ["text", "image", "text", "image", "text", "text", "text", "image", "text"])
        var stepIndexes: [Int64] = []
        var imageData: [JSONValue] = []
        for case let .object(b) in blocks {
            if case let .string(text)? = b["text"] {
                let decoded = try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
                if case let .object(obj) = decoded, case let .int(i)? = obj["step"] { stepIndexes.append(i) }
            } else if let data = b["data"] {
                imageData.append(data)
            }
        }
        XCTAssertEqual(stepIndexes, [0, 1, 2, 3, 4, 5])
        XCTAssertEqual(imageData, [0, 1, 3].map { JSONValue.string(images[$0].base64) })
        try assertNoImageDataInText(blocks)
    }

    func testOverBudgetImageSaveFailure_reportsSaveErrorAndNoteAndNeverSendsItInline() throws {
        let img = image(300)
        let blocker = tmpDir.appendingPathComponent("shots-blocked")
        try Data().write(to: blocker)

        // Top level: no throw — the result carries the failure.
        let d = try dispatcher(returning: shot("img_big", img.base64, saveRequested: true))
        d.screenshotStore.directoryOverride = blocker
        d.inlineImageLimit = 299
        let result = try awaitCall(d, name: "computer", params: shotParams(saveToDisk: true))
        guard case let .object(obj) = result else { return XCTFail("expected an object") }
        guard case let .string(message)? = obj["saveError"] else { return XCTFail("no saveError in \(result)") }
        XCTAssertTrue(message.hasPrefix("computer.screenshot: could not create screenshots directory"), message)
        XCTAssertEqual(obj["imageNote"], .string(ToolDispatcher.imageNoteUnsaved))
        XCTAssertTrue(ToolDispatcher.imageNoteUnsaved.hasPrefix("Image exceeded the inline size limit and could not be saved"))
        XCTAssertNil(obj["path"])
        XCTAssertNil(obj["dataUrl"])
        let blocks = MCPServer.buildContentBlocks(toolName: "computer", result: result, jsonString: jsonText)
        XCTAssertEqual(blockTypes(blocks), ["text"])
        try assertNoImageDataInText(blocks)

        // In a batch the step carries the same fields.
        let batch = try dispatcher(returning: .object(["results": .array([step("computer", shot("img_big", img.base64))])]))
        batch.screenshotStore.directoryOverride = blocker
        batch.inlineImageLimit = 0
        let batchResult = try awaitCall(batch, name: "browser_batch",
                                        params: ["actions": .array([action("computer", shotParams())])])
        let inner = try XCTUnwrap(stepResult(batchResult, 0))
        XCTAssertNotNil(inner["saveError"])
        XCTAssertEqual(inner["imageNote"], .string(ToolDispatcher.imageNoteUnsaved))
        XCTAssertNil(inner["dataUrl"])
        XCTAssertEqual(blockTypes(MCPServer.buildContentBlocks(toolName: "browser_batch", result: batchResult,
                                                               jsonString: jsonText)), ["text"])
    }

    func testOverBudgetNonPngImage_isNotSavedAndNotSentInline() throws {
        // Any image the lifter would lift is budgeted, whatever the tool; the
        // screenshot store takes PNG only.
        let d = try dispatcher(returning: .object(["dataUrl": .string("data:image/gif;base64,R0lGODlhAQABAAAAACw=")]))
        d.inlineImageLimit = 1
        let result = try awaitCall(d, name: "find", params: ["tabId": .int(1), "query": .string("q")])
        guard case let .object(obj) = result else { return XCTFail("expected an object") }
        XCTAssertEqual(obj["saveError"], .string(
            "computer.screenshot: dataUrl has unexpected format (expected data:image/png;base64, prefix)"))
        XCTAssertEqual(obj["imageNote"], .string(ToolDispatcher.imageNoteUnsaved))
        XCTAssertNil(obj["dataUrl"])
        XCTAssertFalse(fm.fileExists(atPath: tmpDir.appendingPathComponent("screenshots").path))
    }

    func testOverBudgetImageWhoseFileVanishes_reportsSaveErrorInsteadOfThrowing() throws {
        let d = try dispatcher(returning: shot("img_gone", image(10).base64))
        d.inlineImageLimit = 9
        d.screenshotStore.pruneOverrideForTest = { _, written in try? FileManager.default.removeItem(at: written) }
        let result = try awaitCall(d, name: "computer", params: shotParams())
        guard case let .object(obj) = result else { return XCTFail("expected an object") }
        let shotPath = tmpDir.appendingPathComponent("screenshots/img_gone.png").path
        XCTAssertEqual(obj["saveError"], .string(
            "computer.screenshot: the saved file was removed before the call returned: \(shotPath)"))
        XCTAssertEqual(obj["imageNote"], .string(ToolDispatcher.imageNoteUnsaved))
        XCTAssertNil(obj["path"])
        XCTAssertNil(obj["dataUrl"])
    }

    func testBatch_filesSavedForTheBudgetSurvivePruningWithinTheCall() throws {
        // More over-budget images than the 100-file screenshot cap, beside
        // older files of other calls: every file of this call is kept until it
        // returns, so every returned path names an existing file.
        let shotsDir = tmpDir.appendingPathComponent("screenshots")
        let now = Date()
        for i in 0 ..< 20 {
            try plant("other_\(i).png", in: shotsDir, modified: now.addingTimeInterval(-60))
        }
        let images = (0 ..< 105).map { image(3 + $0 % 5) }
        let raw: JSONValue = .object(["results": .array(images.enumerated().map { i, img in
            step("computer", shot("img_\(i)", img.base64))
        })])
        let d = try dispatcher(returning: raw)
        d.inlineImageLimit = 0
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])

        var paths: Set<String> = []
        for (i, img) in images.enumerated() {
            let inner = try XCTUnwrap(stepResult(result, i))
            guard case let .string(path)? = inner["path"] else { return XCTFail("step \(i): no path in \(inner)") }
            XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path)), img.data, "step \(i)")
            XCTAssertEqual(inner["imageNote"], .string(ToolDispatcher.imageNoteSaved))
            paths.insert(URL(fileURLWithPath: path).lastPathComponent)
        }
        XCTAssertEqual(paths.count, 105)
        XCTAssertEqual(try names(in: shotsDir), paths, "every file of the call kept; the other calls' pruned")
    }

    // MARK: - Inline text budget (one reply carries at most `inlineTextLimit` bytes of result text)

    /// The reply's text exactly as `MCPServer` encodes it.
    private func replyText(_ value: JSONValue) -> String {
        String(decoding: MCPServer.jsonData(value), as: UTF8.self)
    }

    /// UTF-8 bytes of every text block of a reply.
    private func textBytes(_ blocks: [JSONValue]) -> Int {
        blocks.reduce(0) { sum, block in
            guard case let .object(b) = block, case let .string(text)? = b["text"] else { return sum }
            return sum + text.utf8.count
        }
    }

    /// A `read_network_requests` result whose bulk is one response body.
    private func networkResult(_ bodyBytes: Int, marker: String = "BODY") -> JSONValue {
        .object([
            "requests": .array([.object([
                "url": .string("https://x/api"), "status": .int(200),
                "responseBody": .string(marker + String(repeating: "B", count: bodyBytes))
            ])]),
            "total": .int(1), "tabId": .int(1)
        ])
    }

    /// A `read_page` tree with element refs on every node.
    private func refTree(_ buttons: Int) -> JSONValue {
        .object([
            "refId": .string("ref_1"), "tagName": .string("BODY"), "role": .string("body"), "name": .string(""),
            "attributes": .object([:]),
            "children": .array((0 ..< buttons).map { i in
                .object(["refId": .string("ref_\(i + 2)"), "tagName": .string("BUTTON"), "role": .string("button"),
                         "name": .string("b\(i)"), "attributes": .object(["class": .string("btn")]),
                         "children": .array([])])
            })
        ])
    }

    func testInlineTextBudget_productionLimitIsFiftyThousandBytes() throws {
        XCTAssertEqual(ToolDispatcher.maxInlineTextBytes, 50_000)
        XCTAssertEqual(try dispatcher(returning: .null).inlineTextLimit, 50_000)
    }

    func testResultExactlyAtTheLimitIsUnchanged_oneByteOverIsFiledWithPathAndNoteOnly() throws {
        let raw = networkResult(2000)
        let size = ToolDispatcher.replyTextBytes(of: raw)
        let readsDir = tmpDir.appendingPathComponent("page-reads")

        let atLimit = try dispatcher(returning: raw, readsDir: readsDir)
        atLimit.inlineTextLimit = size
        let kept = try awaitCall(atLimit, name: "read_network_requests", params: ["tabId": .int(1)])
        XCTAssertEqual(kept, raw)
        let keptBlocks = MCPServer.buildContentBlocks(toolName: "read_network_requests", result: kept, jsonString: replyText)
        XCTAssertEqual(textBytes(keptBlocks), size, "the budget counts exactly the reply's text")
        XCTAssertFalse(fm.fileExists(atPath: readsDir.path), "nothing saved")

        let over = try dispatcher(returning: raw, readsDir: readsDir)
        over.inlineTextLimit = size - 1
        let result = try awaitCall(over, name: "read_network_requests", params: ["tabId": .int(1)])
        guard case let .object(obj) = result, case let .string(path)? = obj["fullOutputPath"] else {
            return XCTFail("expected fullOutputPath, got \(result)")
        }
        XCTAssertEqual(Set(obj.keys), ["total", "tabId", "fullOutputPath", "fullOutputBytes", "fullOutputTruncated",
                                       "fullOutputNote"])
        XCTAssertEqual(obj["fullOutputNote"], .string("The result exceeded the inline size limit and was saved to fullOutputPath, a temporary file."))
        XCTAssertEqual(obj["fullOutputTruncated"], .bool(false))
        XCTAssertEqual(URL(fileURLWithPath: path).lastPathComponent, "MCPUUID00001-read_network_requests-1700000000000.json")
        let saved = try Data(contentsOf: URL(fileURLWithPath: path))
        XCTAssertEqual(obj["fullOutputBytes"], .int(Int64(saved.count)))
        XCTAssertEqual(saved.count, size, "the file is the result's JSON: the bytes the reply would have carried")
        XCTAssertEqual(try JSONDecoder().decode(JSONValue.self, from: saved), raw)

        let blocks = MCPServer.buildContentBlocks(toolName: "read_network_requests", result: result, jsonString: replyText)
        XCTAssertEqual(blockTypes(blocks), ["text"])
        XCTAssertFalse(replyText(.array(blocks)).contains("BODY"), "no part of the content in the reply")
        XCTAssertLessThan(textBytes(blocks), size)
    }

    func testReadPageOverTheLimit_sendsNoTreeAndItsFileKeepsEveryRef() throws {
        // The extension's over-limit shape: no `root`, the complete tree in
        // `_fullOutput`. The file is that tree, every refId kept.
        let treeJSON = String(decoding: MCPServer.jsonData(refTree(40)), as: UTF8.self)
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let d = try dispatcher(returning: .object([
            "truncated": .bool(true), "chars": .int(Int64(treeJSON.utf16.count)),
            "url": .string("https://x/"), "title": .string("X"),
            "_fullOutput": fullOutput(treeJSON, ext: "json")
        ]), readsDir: readsDir)
        let result = try awaitCall(d, name: "read_page", params: ["tabId": .int(1)])
        guard case let .object(obj) = result, case let .string(path)? = obj["fullOutputPath"] else {
            return XCTFail("expected fullOutputPath, got \(result)")
        }
        XCTAssertEqual(Set(obj.keys), ["truncated", "chars", "url", "title", "fullOutputPath", "fullOutputBytes",
                                       "fullOutputTruncated", "fullOutputNote"])
        XCTAssertEqual(obj["truncated"], .bool(true))
        XCTAssertEqual(obj["fullOutputTruncated"], .bool(false))
        XCTAssertEqual(obj["fullOutputNote"], .string(ToolDispatcher.overLimitSavedNote(for: "read_page")))
        XCTAssertTrue(path.hasSuffix(".json"), path)
        let savedTree = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        XCTAssertEqual(savedTree, refTree(40))
        XCTAssertEqual(refIds(in: savedTree), refTreeIds(40), "every refId in the saved tree")
        XCTAssertEqual(try names(in: readsDir).count, 1, "no second file")
        let blocks = MCPServer.buildContentBlocks(toolName: "read_page", result: result, jsonString: replyText)
        XCTAssertFalse(replyText(.array(blocks)).contains("BUTTON"), "no tree in the reply")

        // An inline result (within `max_chars` and the limit alone) filed by
        // a smaller budget: the result's own JSON is saved, every refId kept.
        let inlineDir = tmpDir.appendingPathComponent("inline")
        let inlineRead = try dispatcher(returning: .object([
            "root": refTree(40), "truncated": .bool(false), "chars": .int(4000),
            "url": .string("https://x/"), "title": .string("X")
        ]), readsDir: inlineDir)
        inlineRead.inlineTextLimit = 1000
        guard case let .object(iobj) = try awaitCall(inlineRead, name: "read_page", params: ["tabId": .int(1)]),
              case let .string(ipath)? = iobj["fullOutputPath"] else { return XCTFail("inline: no file") }
        XCTAssertNil(iobj["root"], "no tree inline")
        XCTAssertEqual(iobj["chars"], .int(4000))
        XCTAssertEqual(iobj["fullOutputNote"], .string(ToolDispatcher.overLimitSavedNote(for: "read_page")))
        guard case let .object(saved) = try JSONDecoder().decode(JSONValue.self,
                                                                 from: Data(contentsOf: URL(fileURLWithPath: ipath))),
              let root = saved["root"] else {
            return XCTFail("saved result is not the result's JSON")
        }
        XCTAssertEqual(root, refTree(40), "the whole tree is kept, refs and all")
        XCTAssertEqual(refIds(in: root), refTreeIds(40))
        XCTAssertEqual(saved["url"], .string("https://x/"))
    }

    /// Every `refId` in a `read_page` tree, in document order.
    private func refIds(in node: JSONValue) -> [String] {
        guard case let .object(fields) = node else { return [] }
        var ids: [String] = []
        if case let .string(id)? = fields["refId"] { ids.append(id) }
        if case let .array(children)? = fields["children"] {
            for child in children { ids += refIds(in: child) }
        }
        return ids
    }

    /// The refIds of `refTree(buttons)`, in document order.
    private func refTreeIds(_ buttons: Int) -> [String] {
        ["ref_1"] + (0 ..< buttons).map { "ref_\($0 + 2)" }
    }

    func testGetPageTextAndJavascriptToolOverTheLimitWithoutSideChannel_areSavedAsJson() throws {
        let text = String(repeating: "T", count: 2000)
        let page = try dispatcher(returning: .object([
            "text": .string(text), "url": .string("https://x/"), "title": .string("X"), "truncated": .bool(false)
        ]))
        page.inlineTextLimit = 500
        guard case let .object(pobj) = try awaitCall(page, name: "get_page_text", params: ["tabId": .int(1)]),
              case let .string(ppath)? = pobj["fullOutputPath"] else { return XCTFail("get_page_text: no file") }
        XCTAssertNil(pobj["text"])
        XCTAssertEqual(pobj["title"], .string("X"))
        XCTAssertEqual(pobj["fullOutputNote"], .string(ToolDispatcher.overLimitSavedNote(for: "get_page_text")))
        XCTAssertTrue(ppath.hasSuffix(".json"))
        XCTAssertTrue(try String(contentsOfFile: ppath, encoding: .utf8).contains(text))

        let script = try dispatcher(returning: .object([
            "result": .object(["rows": .array((0 ..< 200).map { .int($0) })]), "method": .string("eval")
        ]))
        script.inlineTextLimit = 300
        guard case let .object(sobj) = try awaitCall(script, name: "javascript_tool", params: ["tabId": .int(1)]) else {
            return XCTFail("javascript_tool: expected an object")
        }
        XCTAssertEqual(Set(sobj.keys), ["method", "fullOutputPath", "fullOutputBytes", "fullOutputTruncated", "fullOutputNote"])
        XCTAssertEqual(sobj["fullOutputNote"], .string(
            "The result exceeded the inline size limit and was saved to fullOutputPath, a temporary file. "
                + "Read that file for the "
                + "value, or re-run with an expression that returns only the part you need."))
    }

    func testOverLimitResultSaveFailure_reportsSaveErrorAndNeverSendsTheContent() throws {
        let blocker = tmpDir.appendingPathComponent("blocked")
        try Data().write(to: blocker)
        let d = try dispatcher(returning: networkResult(2000), readsDir: blocker)
        d.inlineTextLimit = 500
        let result = try awaitCall(d, name: "read_network_requests", params: ["tabId": .int(1)])
        guard case let .object(obj) = result, case let .string(message)? = obj["saveError"] else {
            return XCTFail("expected saveError, got \(result)")
        }
        XCTAssertTrue(message.hasPrefix("read_network_requests: could not save the result: could not create page-reads directory"),
                      message)
        XCTAssertEqual(Set(obj.keys), ["total", "tabId", "saveError", "fullOutputNote"])
        XCTAssertEqual(obj["fullOutputNote"], .string(
            "The result exceeded the inline size limit and could not be saved (see saveError), so it is not in this "
                + "reply. Request less at once."))
        let blocks = MCPServer.buildContentBlocks(toolName: "read_network_requests", result: result, jsonString: replyText)
        XCTAssertFalse(replyText(.array(blocks)).contains("BODY"))

        // A read_page over the limit whose complete tree could not be saved:
        // no tree anywhere, and the loss is reported.
        let read = try dispatcher(returning: .object([
            "truncated": .bool(true), "chars": .int(60_000), "_fullOutput": fullOutput("{}", ext: "json")
        ]), readsDir: blocker)
        guard case let .object(robj) = try awaitCall(read, name: "read_page", params: ["tabId": .int(1)]) else {
            return XCTFail("read_page: expected an object")
        }
        XCTAssertEqual(Set(robj.keys), ["truncated", "chars", "saveError", "fullOutputNote"])
        XCTAssertEqual(robj["fullOutputNote"], .string(ToolDispatcher.overLimitUnsavedNote(for: "read_page")))
        XCTAssertEqual(robj["fullOutputNote"], .string(
            "The accessibility tree could not be saved (see saveError), so it is not in this reply. For a smaller "
                + "tree, call `find`, or `read_page` with `ref_id`, a smaller `depth`, or `filter: \"interactive\"`."))
    }

    func testFiledResultKeepsOnlyShortTopLevelScalarsAndTheDispatchersFields() throws {
        let edge = String(repeating: "e", count: ToolDispatcher.retainedStringMaxBytes)
        let longPath = "/" + String(repeating: "p", count: 400)
        let raw: JSONValue = .object([
            "int": .int(7), "double": .double(1.5), "bool": .bool(true), "null": .null,
            "short": .string("hi"), "edge": .string(edge),
            "long": .string(edge + "x"),
            "multiByte": .string(String(repeating: "é", count: 129)),  // 258 UTF-8 bytes
            "array": .array([.int(1)]), "object": .object(["a": .int(1)]), "_reserved": .string("x"),
            "path": .string(longPath),
            "bulk": .string(String(repeating: "B", count: 3000))
        ])
        let d = try dispatcher(returning: raw)
        d.inlineTextLimit = 1000
        guard case let .object(obj) = try awaitCall(d, name: "find", params: ["tabId": .int(1), "query": .string("q")]) else {
            return XCTFail("expected an object")
        }
        XCTAssertEqual(Set(obj.keys), ["int", "double", "bool", "null", "short", "edge", "path",
                                       "fullOutputPath", "fullOutputBytes", "fullOutputTruncated", "fullOutputNote"])
        XCTAssertEqual(obj["int"], .int(7))
        XCTAssertEqual(obj["double"], .double(1.5))
        XCTAssertEqual(obj["null"], .null)
        XCTAssertEqual(obj["edge"], .string(edge))
        XCTAssertEqual(obj["path"], .string(longPath), "the dispatcher's own fields are kept whatever their size")
    }

    func testBatch_textBudgetRunsInStepOrderAndImagesAreBudgetedSeparately() throws {
        let img = image(3000)
        let pageText = String(repeating: "T", count: 1200)
        let errorEntry: JSONValue = .object(["ok": .bool(false), "name": .string("find"),
                                             "error": .object(["code": .string("tab_not_found"), "message": .string("m")])])
        let raw: JSONValue = .object([
            "results": .array([
                step("navigate", .object(["tabId": .int(1)])),
                step("computer", shot("img_a", img.base64)),
                step("read_network_requests", networkResult(3000)),
                step("find", .object(["matches": .array([]), "total": .int(0), "returned": .int(0)])),
                step("get_page_text", .object(["text": .string(pageText), "url": .string("https://x/"),
                                               "title": .string("X"), "truncated": .bool(false)])),
                errorEntry
            ]),
            "stoppedAt": .int(5)
        ])
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let d = try dispatcher(returning: raw, readsDir: readsDir)
        d.inlineTextLimit = 1500
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])

        // Inline: 0, 1 (image too: it is not counted in the text budget), and
        // 3, a small step after a filed one. Filed: 2 (over the limit alone)
        // and 4 (fits the limit alone, but not what is left). The error entry
        // is sent as it is.
        guard case let .object(batch) = result, case let .array(items)? = batch["results"], items.count == 6,
              case let .object(rawBatch) = raw, case let .array(rawItems)? = rawBatch["results"] else {
            return XCTFail("unexpected batch shape \(result)")
        }
        for index in [0, 1, 3, 5] { XCTAssertEqual(items[index], rawItems[index], "step \(index) unchanged") }
        XCTAssertLessThan(ToolDispatcher.replyTextBytes(of: .object(["text": .string(pageText)])), 1500,
                          "step 4 alone would fit the limit")
        for (index, tool) in [(2, "read_network_requests"), (4, "get_page_text")] {
            let inner = try XCTUnwrap(stepResult(result, index))
            guard case let .string(path)? = inner["fullOutputPath"] else { return XCTFail("step \(index): no file") }
            XCTAssertTrue(fm.fileExists(atPath: path))
            XCTAssertEqual(inner["fullOutputNote"], .string(ToolDispatcher.overLimitSavedNote(for: tool)))
        }
        XCTAssertNil(try XCTUnwrap(stepResult(result, 4))["text"])
        XCTAssertEqual(try names(in: readsDir).count, 2)

        let blocks = MCPServer.buildContentBlocks(toolName: "browser_batch", result: result, jsonString: replyText)
        XCTAssertEqual(blockTypes(blocks), ["text", "text", "image", "text", "text", "text", "text", "text"])
        guard case let .object(imageBlock) = blocks[2] else { return XCTFail("no image block") }
        XCTAssertEqual(imageBlock["data"], .string(img.base64))
        var stepIndexes: [Int64] = []
        for case let .object(b) in blocks {
            guard case let .string(text)? = b["text"],
                  case let .object(obj) = try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)),
                  case let .int(i)? = obj["step"] else { continue }
            stepIndexes.append(i)
        }
        XCTAssertEqual(stepIndexes, [0, 1, 2, 3, 4, 5], "order kept, image right after its step")
        XCTAssertLessThanOrEqual(textBytes(blocks), 1500, "the reply's text stays within the limit")
        XCTAssertFalse(replyText(.array(blocks)).contains("BODY"))
        XCTAssertFalse(replyText(.array(blocks)).contains("TTTTTTTTTT"))
    }

    func testBatch_withoutImagesStaysWithinTheLimitAsOneTextBlock() throws {
        let raw: JSONValue = .object(["results": .array([
            step("find", .object(["matches": .array([]), "total": .int(0), "returned": .int(0)])),
            step("read_network_requests", networkResult(3000)),
            step("navigate", .object(["tabId": .int(1)]))
        ])])
        let d = try dispatcher(returning: raw)
        d.inlineTextLimit = 800
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])
        XCTAssertNotNil(try XCTUnwrap(stepResult(result, 1))["fullOutputPath"])
        XCTAssertEqual(try XCTUnwrap(stepResult(result, 2)), ["tabId": .int(1)])
        let blocks = MCPServer.buildContentBlocks(toolName: "browser_batch", result: result, jsonString: replyText)
        XCTAssertEqual(blockTypes(blocks), ["text"])
        XCTAssertLessThanOrEqual(textBytes(blocks), 800)
    }

    /// Saved page diffs have their own store (`.pageDiffs`, `page-diffs/`)
    /// and their own 20-files-per-session cap: however many diffs a session
    /// saves, they never push out a `read_page` / `get_page_text` file, even
    /// with the session's page reads at their 50-file cap; the oldest diff
    /// goes instead. Diffs on, through the main factory.
    func testSavedPageDiffs_haveTheirOwnStoreAndCap_andNeverPushOutPageReads() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let diffsDir = tmpDir.appendingPathComponent("page-diffs")
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        for i in 0 ..< 50 {
            try plant("MCPUUID00001-read_page-\(i).json", in: readsDir, modified: now.addingTimeInterval(Double(i) - 200))
        }
        for i in 0 ..< 19 {
            try plant("MCPUUID00001-pageDiff-\(i).txt", in: diffsDir, modified: now.addingTimeInterval(Double(i) - 100))
        }
        let d = try dispatcher(returning: .object(["applied": .bool(true)]), readsDir: readsDir, pageDiffs: true)
        d.inlineTextLimit = 100  // every diff is over what is left
        let params: [String: JSONValue] = ["ref": .string("ref_1"), "value": .string("x"), "tabId": .int(1)]

        let first = try awaitCall(d, name: "form_input", params: params)
        guard case let .object(firstFields) = first, case let .string(firstPath)? = firstFields["pageDiffPath"] else {
            return XCTFail("not saved: \(first)")
        }
        XCTAssertTrue(firstPath.hasPrefix(diffsDir.path), firstPath)
        XCTAssertEqual(try names(in: diffsDir).count, 20, "19 diffs + 1: at the cap, nothing removed")
        XCTAssertTrue(try names(in: diffsDir).contains("MCPUUID00001-pageDiff-0.txt"))

        let second = try awaitCall(d, name: "form_input", params: params)
        guard case let .object(secondFields) = second, case let .string(secondPath)? = secondFields["pageDiffPath"] else {
            return XCTFail("not saved: \(second)")
        }
        let diffs = try names(in: diffsDir)
        XCTAssertEqual(diffs.count, 20)
        XCTAssertFalse(diffs.contains("MCPUUID00001-pageDiff-0.txt"), "the oldest diff is pruned")
        XCTAssertTrue(diffs.isSuperset(of: [URL(fileURLWithPath: firstPath).lastPathComponent,
                                            URL(fileURLWithPath: secondPath).lastPathComponent]))
        let reads = try names(in: readsDir)
        XCTAssertEqual(reads.count, 50, "no page read is pushed out by a diff")
        XCTAssertTrue(reads.contains("MCPUUID00001-read_page-0.json"))
    }

    func testBatch_manyFiledStepsKeepAllTheirFilesPastTheCountCap() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        for i in 0 ..< 10 {
            try plant("OTHER-read_page-\(i).json", in: readsDir, modified: Date(timeIntervalSince1970: 1_700_000_000 - 60))
        }
        let raw: JSONValue = .object(["results": .array((0 ..< 55).map { i in
            step("read_network_requests", networkResult(1000, marker: "M\(i)-"))
        })])
        let d = try dispatcher(returning: raw, readsDir: readsDir)
        d.inlineTextLimit = 0
        d.batchCeilingMargin = 1_000_000  // this test is about the count cap, not the batch ceiling
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])

        var paths: Set<String> = []
        for i in 0 ..< 55 {
            let inner = try XCTUnwrap(stepResult(result, i))
            guard case let .string(path)? = inner["fullOutputPath"] else { return XCTFail("step \(i): no file") }
            XCTAssertTrue(try String(contentsOfFile: path, encoding: .utf8).contains("M\(i)-"), "step \(i)")
            paths.insert(URL(fileURLWithPath: path).lastPathComponent)
        }
        XCTAssertEqual(paths.count, 55)
        let others = Set((0 ..< 10).map { "OTHER-read_page-\($0).json" })
        XCTAssertEqual(try names(in: readsDir), paths.union(others),
                       "every file of the call kept; the other session's are not this session's to count")
    }

    // MARK: - Batch: tiny steps, one note per tool, the reply ceiling (M1)

    func testBatch_aStepNoLargerThanItsStandInIsSentAsItIsAndNothingIsSaved() throws {
        let tiny = step("navigate", .object(["tabId": .int(1)]))
        let raw: JSONValue = .object(["results": .array([
            step("read_network_requests", networkResult(2000, marker: "FIRST")),
            tiny,
            step("read_network_requests", networkResult(2000, marker: "THIRD"))
        ])])
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let d = try dispatcher(returning: raw, readsDir: readsDir)
        d.inlineTextLimit = 300
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])

        // Step 0 used the whole budget; step 1 does not fit what is left, but
        // filing it would send more than it, so it is sent as it is.
        guard case let .object(batch) = result, case let .array(items)? = batch["results"] else {
            return XCTFail("unexpected batch shape \(result)")
        }
        XCTAssertEqual(items[1], tiny)
        for index in [0, 2] { XCTAssertNotNil(try XCTUnwrap(stepResult(result, index))["fullOutputPath"]) }
        XCTAssertEqual(try names(in: readsDir).count, 2, "no file for the tiny step")
    }

    func testBatch_eachToolsAdviceGoesOnItsFirstOverLimitStepOnly() throws {
        let sentinel: JSONValue = .object(["_truncated": .bool(true), "originalSize": .int(60_000)])
        let raw: JSONValue = .object(["results": .array([
            step("javascript_tool", .object(["result": sentinel, "method": .string("eval"),
                                             "_fullOutput": fullOutput("first", ext: "txt")])),
            step("read_page", .object(["root": refTree(30), "truncated": .bool(false)])),
            step("javascript_tool", .object(["result": sentinel, "method": .string("eval"),
                                             "_fullOutput": fullOutput("second", ext: "txt")])),
            step("read_page", .object(["root": refTree(30), "truncated": .bool(false)]))
        ])])
        let d = try dispatcher(returning: raw)
        d.inlineTextLimit = 1000
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])
        let notes = try (0 ..< 4).map { try XCTUnwrap(stepResult(result, $0))["fullOutputNote"] }
        XCTAssertEqual(notes, [
            .string(ToolDispatcher.overLimitSavedNote(for: "javascript_tool")),
            .string(ToolDispatcher.overLimitSavedNote(for: "read_page")),
            .string(ToolDispatcher.overLimitSaved),
            .string(ToolDispatcher.readPageSaved)
        ])
        // A filed read_page step's file is its result's JSON, every refId kept.
        for index in [1, 3] {
            guard case let .string(path)? = try XCTUnwrap(stepResult(result, index))["fullOutputPath"],
                  case let .object(saved) = try JSONDecoder().decode(JSONValue.self,
                                                                     from: Data(contentsOf: URL(fileURLWithPath: path))),
                  let root = saved["root"] else { return XCTFail("step \(index): no saved tree") }
            XCTAssertEqual(refIds(in: root), refTreeIds(30), "step \(index)")
        }

        // A top-level call always gets its tool's advice.
        let single = try dispatcher(returning: .object(["root": refTree(30), "truncated": .bool(false)]))
        single.inlineTextLimit = 1000
        guard case let .object(obj) = try awaitCall(single, name: "read_page", params: ["tabId": .int(1)]) else {
            return XCTFail("expected an object")
        }
        XCTAssertEqual(obj["fullOutputNote"], .string(ToolDispatcher.overLimitSavedNote(for: "read_page")))
    }

    func testBatch_overTheReplyCeilingIsSavedWholeAndItsImagesStillFollow() throws {
        let img = image(300)
        let errorEntry: JSONValue = .object(["ok": .bool(false), "name": .string("find"),
                                             "error": .object(["code": .string("tab_not_found"), "message": .string("m")])])
        let raw: JSONValue = .object([
            "results": .array([
                step("read_page", .object(["root": refTree(1), "truncated": .bool(false)])),
                step("computer", shot("img_a", img.base64))
            ] + (0 ..< 6).map { i in step("read_network_requests", networkResult(1000, marker: "N\(i)-")) } + [errorEntry]),
            "stoppedAt": .int(8)
        ])
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let d = try dispatcher(returning: raw, readsDir: readsDir)
        d.inlineTextLimit = 0
        d.batchCeilingMargin = 1500
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])

        guard case let .object(standIn) = result, case let .string(path)? = standIn["fullOutputPath"] else {
            return XCTFail("expected the whole batch filed, got \(result)")
        }
        XCTAssertEqual(Set(standIn.keys), ["stoppedAt", "steps", "inlineImages", "fullOutputPath", "fullOutputBytes",
                                           "fullOutputTruncated", "fullOutputNote", MCPServer.filedBatchImagesField])
        XCTAssertEqual(standIn["stoppedAt"], .int(8))
        XCTAssertEqual(standIn["steps"], .int(9))
        XCTAssertEqual(standIn["inlineImages"], .int(1))
        XCTAssertEqual(standIn["fullOutputNote"], .string(ToolDispatcher.batchSavedNote))
        XCTAssertTrue(URL(fileURLWithPath: path).lastPathComponent.hasPrefix("MCPUUID00001-browser_batch-"))

        // The file: every entry as it would have been sent, no image data.
        let savedText = try String(contentsOfFile: path, encoding: .utf8)
        XCTAssertEqual(standIn["fullOutputBytes"], .int(Int64(savedText.utf8.count)))
        XCTAssertFalse(savedText.contains("data:image"))
        guard case let .object(saved) = try JSONDecoder().decode(JSONValue.self, from: Data(savedText.utf8)),
              case let .array(entries)? = saved["results"], entries.count == 9 else {
            return XCTFail("saved batch has the wrong shape: \(savedText)")
        }
        XCTAssertEqual(saved["stoppedAt"], .int(8))
        // The read_page step (smaller than its stand-in, so sent as it is) keeps its refs.
        guard case let .object(readEntry) = entries[0], case let .object(readResult)? = readEntry["result"],
              let readRoot = readResult["root"] else { return XCTFail("no read_page entry") }
        XCTAssertEqual(refIds(in: readRoot), refTreeIds(1))
        guard case let .object(shotEntry) = entries[1], case let .object(shotResult)? = shotEntry["result"] else {
            return XCTFail("no screenshot entry")
        }
        XCTAssertEqual(shotEntry["inlineImage"], .bool(true))
        XCTAssertEqual(shotResult["imageId"], .string("img_a"))
        XCTAssertEqual(entries[8], errorEntry)
        // Files saved for single steps stay valid; their paths are in the batch file.
        for index in 2 ..< 8 {
            guard case let .object(entry) = entries[index], case let .object(inner)? = entry["result"],
                  case let .string(stepPath)? = inner["fullOutputPath"] else { return XCTFail("entry \(index): no file") }
            XCTAssertTrue(try String(contentsOfFile: stepPath, encoding: .utf8).contains("N\(index - 2)-"))
        }
        XCTAssertEqual(try names(in: readsDir).count, 7, "six step files and the batch file")

        // The reply: one text block, then the image that fit its budget.
        let blocks = MCPServer.buildContentBlocks(toolName: "browser_batch", result: result, jsonString: replyText)
        XCTAssertEqual(blockTypes(blocks), ["text", "image"])
        guard case let .object(imageBlock) = blocks[1] else { return XCTFail("no image block") }
        XCTAssertEqual(imageBlock["data"], .string(img.base64))
        try assertNoImageDataInText(blocks)
        XCTAssertFalse(replyText(.array(blocks)).contains(MCPServer.filedBatchImagesField))
        let text = textBytes(blocks)
        XCTAssertEqual(text, MCPServer.replyTextBytes(toolName: "browser_batch", result: result))
        XCTAssertLessThanOrEqual(text, 600 + ToolDispatcher.batchSavedNote.utf8.count + path.utf8.count,
                                 "the stand-in is a few hundred bytes plus its note and path")
    }

    func testBatch_underTheReplyCeilingIsSentAsItIs_andAFailedWholeBatchSaveIsReported() throws {
        let raw: JSONValue = .object(["results": .array((0 ..< 4).map { i in
            step("read_network_requests", networkResult(1000, marker: "N\(i)-"))
        })])
        let d = try dispatcher(returning: raw)
        d.inlineTextLimit = 0
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])
        XCTAssertLessThanOrEqual(MCPServer.replyTextBytes(toolName: "browser_batch", result: result), d.batchReplyCeiling)
        XCTAssertNotNil(stepResult(result, 3), "under the ceiling: the batch itself, steps filed one by one")
        XCTAssertEqual(ToolDispatcher.maxBatchReplyTextBytes, 58_000)
        XCTAssertEqual(d.batchReplyCeiling - d.inlineTextLimit, ToolDispatcher.batchCeilingMarginBytes)

        // Over the ceiling with nowhere to save: saveError, nothing inline.
        let blocker = tmpDir.appendingPathComponent("blocked")
        try Data().write(to: blocker)
        let failing = try dispatcher(returning: raw, readsDir: blocker)
        failing.inlineTextLimit = 0
        failing.batchCeilingMargin = 0
        guard case let .object(standIn) = try awaitCall(failing, name: "browser_batch", params: ["actions": stepActions(raw)]),
              case let .string(message)? = standIn["saveError"] else { return XCTFail("expected saveError") }
        XCTAssertTrue(message.hasPrefix("browser_batch: could not save the result: could not create page-reads directory"),
                      message)
        XCTAssertEqual(Set(standIn.keys), ["steps", "inlineImages", "saveError", "fullOutputNote"])
        XCTAssertEqual(standIn["fullOutputNote"], .string(ToolDispatcher.batchUnsavedNote))
    }

    // MARK: - Error size bound (L4)

    func testBoundedErrorText_cutsAtACodePointWithAVisibleMarker() {
        let limit = ToolDispatcher.maxErrorTextBytes
        let fits = String(repeating: "a", count: limit)
        XCTAssertEqual(ToolDispatcher.boundedErrorText(fits), fits)
        // 'a' then 3-byte '€'s: the cut never splits a character.
        let long = "a" + String(repeating: "€", count: limit)
        let bounded = ToolDispatcher.boundedErrorText(long)
        XCTAssertTrue(bounded.hasPrefix("a€€"), bounded)
        let kept = String(bounded.prefix { $0 != "…" })
        XCTAssertEqual(bounded, kept + "…[cut: \(long.utf8.count - kept.utf8.count) more bytes]")
        XCTAssertLessThanOrEqual(bounded.utf8.count, limit, "the marker counts inside the bound")
        XCTAssertGreaterThan(bounded.utf8.count, limit - 3 - 30, "no more is cut than the marker needs")

        let smallData: JSONValue = .object(["k": .string("v")])
        XCTAssertEqual(ToolDispatcher.boundedErrorData(smallData), smallData)
        let bigData: JSONValue = .object(["k": .string(String(repeating: "x", count: limit * 2))])
        guard case let .string(cut) = ToolDispatcher.boundedErrorData(bigData) else { return XCTFail("expected a string") }
        XCTAssertTrue(cut.hasPrefix(#"{"k":"xxx"#), cut)
        XCTAssertTrue(cut.hasSuffix(" more bytes]"), cut)
        XCTAssertLessThanOrEqual(MCPServer.jsonData(.string(cut)).count, limit)
    }

    /// The bound is hard: 4,001 ASCII characters stay within 4,000 bytes with
    /// the marker, and data whose text re-escapes (quotes double in a JSON
    /// string) stays within 4,000 bytes as the JSON the reply carries.
    func testErrorBoundIsHardAfterTheMarkerAndReEscaping() {
        let limit = ToolDispatcher.maxErrorTextBytes
        XCTAssertEqual(ToolDispatcher.boundedErrorText(String(repeating: "a", count: limit + 1)).utf8.count <= limit, true)
        let quoted: JSONValue = .object(["value": .string(String(repeating: "\"", count: limit))])
        let bounded = ToolDispatcher.boundedErrorData(quoted)
        XCTAssertLessThanOrEqual(MCPServer.jsonData(bounded).count, limit)
        let controls: JSONValue = .object(["v": .string(String(repeating: "\u{0001}🍎\\", count: 2_000))])
        XCTAssertLessThanOrEqual(MCPServer.jsonData(ToolDispatcher.boundedErrorData(controls)).count, limit)
    }

    func testTopLevelToolErrorIsBounded() {
        let limit = ToolDispatcher.maxErrorTextBytes
        let err = ToolDispatcher.DispatchError.toolError(
            .internalError, String(repeating: "m", count: limit * 3), "native_bridge",
            .object(["blob": .string(String(repeating: "d", count: limit * 3))])
        )
        guard case let .object(result) = MCPServer.toolErrorResult(err),
              case let .array(content)? = result["content"], case let .object(block)? = content.first,
              case let .string(text)? = block["text"], case let .object(meta)? = result["_meta"],
              case let .string(data)? = meta["data"] else { return XCTFail("unexpected error result shape") }
        XCTAssertTrue(text.hasPrefix("[internal_error] mmm"), text)
        XCTAssertTrue(text.hasSuffix(" more bytes]"), text)
        XCTAssertLessThanOrEqual(text.utf8.count, limit + "[internal_error] ".utf8.count)
        XCTAssertLessThanOrEqual(MCPServer.jsonData(.string(data)).count, limit)
        XCTAssertEqual(meta["requires"], .string("native_bridge"))
        XCTAssertEqual(result["isError"], .bool(true))

        // Small errors are unchanged.
        let small = MCPServer.toolErrorResult(.toolError(.invalidParams, "bad", nil, .object(["a": .int(1)])))
        XCTAssertEqual(small, .object([
            "content": .array([.object(["type": .string("text"), "text": .string("[invalid_params] bad")])]),
            "isError": .bool(true),
            "_meta": .object(["code": .string("invalid_params"), "data": .object(["a": .int(1)])])
        ]))
    }

    func testBatchErrorEntryIsBounded() throws {
        let limit = ToolDispatcher.maxErrorTextBytes
        let raw: JSONValue = .object([
            "results": .array([
                step("navigate", .object(["tabId": .int(1)])),
                .object(["ok": .bool(false), "name": .string("find"), "error": .object([
                    "code": .string("internal_error"), "message": .string(String(repeating: "m", count: limit * 3)),
                    "data": .object(["blob": .string(String(repeating: "d", count: limit * 3))])
                ])])
            ]),
            "stoppedAt": .int(1)
        ])
        let d = try dispatcher(returning: raw)
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])
        guard case let .object(batch) = result, case let .array(items)? = batch["results"],
              case let .object(entry) = items[1], case let .object(error)? = entry["error"],
              case let .string(message)? = error["message"], case let .string(data)? = error["data"] else {
            return XCTFail("unexpected batch shape \(result)")
        }
        XCTAssertEqual(error["code"], .string("internal_error"))
        XCTAssertTrue(message.hasSuffix(" more bytes]"))
        XCTAssertLessThanOrEqual(message.utf8.count, limit)
        XCTAssertLessThanOrEqual(MCPServer.jsonData(.string(data)).count, limit)
    }

    // MARK: - Atomic appearance (S4)

    func testSave_writeFailureLeavesNeitherTempNorFinalFile() throws {
        let (s, dir) = store(.pageReads)
        s.simulatedWriteErrnoForTest = ENOSPC
        XCTAssertThrowsError(try s.save(Data("x".utf8), stem: "read_page-1", ext: "json", session: "S1")) { error in
            XCTAssertEqual(error as? SavedOutputStore.SaveError, SavedOutputStore.SaveError(message:
                "failed to write JSON to \(dir.appendingPathComponent("S1-read_page-1.json").path): \(String(cString: strerror(ENOSPC)))"))
        }
        XCTAssertEqual(try names(in: dir), [], "no temp file and no final-named file")
    }

    func testSave_noFreeNameRemovesTheTempFile() throws {
        let (s, dir) = store(.screenshots)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var taken: Set<String> = ["x.png"]
        XCTAssertTrue(fm.createFile(atPath: dir.appendingPathComponent("x.png").path, contents: Data()))
        for i in 1 ..< 1000 {
            XCTAssertTrue(fm.createFile(atPath: dir.appendingPathComponent("x-\(i).png").path, contents: Data()))
            taken.insert("x-\(i).png")
        }
        s.pruneOverrideForTest = { _, _ in }
        XCTAssertThrowsError(try s.save(Data("png".utf8), stem: "x", ext: "png")) { error in
            XCTAssertEqual(error as? SavedOutputStore.SaveError,
                           SavedOutputStore.SaveError(message: "could not find a free filename after 1000 attempts"))
        }
        XCTAssertEqual(try names(in: dir), taken, "the temp file is gone and nothing was added")
    }

    func testSave_takenNamesMoveToTheNextSuffixWithoutTouchingThem() throws {
        let (s, dir) = store(.screenshots)
        try plant("img_1.png", in: dir, modified: baseTime)
        try plant("img_1-1.png", in: dir, modified: baseTime)
        let url = try s.save(Data("new".utf8), stem: "img_1", ext: "png")
        XCTAssertEqual(url.lastPathComponent, "img_1-2.png")
        XCTAssertEqual(try Data(contentsOf: url), Data("new".utf8))
        XCTAssertEqual(try Data(contentsOf: dir.appendingPathComponent("img_1.png")), Data("seed".utf8))
        XCTAssertEqual(try names(in: dir), ["img_1.png", "img_1-1.png", "img_1-2.png"], "no temp file left")
    }

    func testPrune_removesOnlyThisStoresStaleTempFiles() throws {
        let (s, dir) = store(.pageReads)
        try plant(".saving-OLD", in: dir, modified: baseTime.addingTimeInterval(-3601))
        try plant(".saving-NEW", in: dir, modified: baseTime.addingTimeInterval(-60))
        try plant(".other-hidden", in: dir, modified: baseTime.addingTimeInterval(-99_999))
        let url = try s.save(Data("n".utf8), stem: "read_page-1", ext: "json", session: "S1")
        XCTAssertEqual(try names(in: dir), [".saving-NEW", ".other-hidden", url.lastPathComponent])
    }

    func testPrune_hiddenTempFilesAreNeverCountedAsSavedOutput() throws {
        let (s, dir) = store(.pageReads)
        for i in 0 ..< 49 {
            try plant("f\(i).json", in: dir, modified: baseTime.addingTimeInterval(Double(i) - 100))
        }
        for i in 0 ..< 5 {
            try plant(".saving-T\(i).json", in: dir, modified: baseTime)
        }
        _ = try s.save(Data("n".utf8), stem: "read_page-1", ext: "json", session: "S1")
        let left = try names(in: dir)
        XCTAssertEqual(left.filter { !$0.hasPrefix(".") }.count, 50, "49 old + the new one: nothing pruned")
        XCTAssertEqual(left.filter { $0.hasPrefix(".saving-") }.count, 5)
    }

    // MARK: - Symlinked directory (S5)

    func testSave_symlinkInPlaceOfTheDirectoryIsRefused() throws {
        let elsewhere = tmpDir.appendingPathComponent("elsewhere", isDirectory: true)
        try fm.createDirectory(at: elsewhere, withIntermediateDirectories: true,
                               attributes: [.posixPermissions: NSNumber(value: Int16(0o755))])
        let session = freshSession()
        try plant("\(session)-read_page-0.json", in: elsewhere, modified: baseTime.addingTimeInterval(-99_999))
        let link = tmpDir.appendingPathComponent("page-reads")
        try fm.createSymbolicLink(at: link, withDestinationURL: elsewhere)
        let s = SavedOutputStore(policy: .pageReads, directoryOverride: link)
        s.nowOverride = baseTime

        XCTAssertThrowsError(try s.save(Data("x".utf8), stem: "read_page-1", ext: "json", session: session)) { error in
            let message = (error as? SavedOutputStore.SaveError)?.message ?? ""
            XCTAssertTrue(message.hasPrefix("page-reads directory at \(link.path) is not a real directory"), message)
        }
        XCTAssertEqual(try names(in: elsewhere), ["\(session)-read_page-0.json"], "nothing written, nothing pruned")
        XCTAssertEqual(try mode(elsewhere), 0o755, "the target's mode is untouched")
        // Session cleanup and the sweep do not reach through it either.
        XCTAssertEqual(s.sweepFiles(modifiedBefore: baseTime, sparing: { _ in false }), 0)
        XCTAssertEqual(s.deleteFiles(forSession: session), 0)
        XCTAssertEqual(try names(in: elsewhere), ["\(session)-read_page-0.json"])
    }

    // MARK: - Files of a call in flight are never pruned (S2)

    func testCallScope_protectsItsFilesFromOtherSessionsPrunesUntilItEnds() throws {
        let (a, dir) = store(.pageReads)
        let scope = SavedOutputStore.CallScope()
        let first = try a.save(Data("1".utf8), stem: "read_page-1", ext: "json", session: "SA", scope: scope)
        // Two hours old by the clock of another session's save: its prune
        // would age-prune `first`.
        try fm.setAttributes([.modificationDate: baseTime.addingTimeInterval(-7200)], ofItemAtPath: first.path)
        let b = SavedOutputStore(policy: .pageReads, directoryOverride: dir)
        b.nowOverride = baseTime
        let other = try b.save(Data("2".utf8), stem: "read_page-2", ext: "json", session: "SB")
        XCTAssertTrue(fm.fileExists(atPath: first.path), "protected while the call is in flight")
        XCTAssertTrue(scope.wrote(first.path))
        XCTAssertFalse(scope.wrote(other.path))

        scope.end()
        _ = try b.save(Data("3".utf8), stem: "read_page-3", ext: "json", session: "SB")
        XCTAssertFalse(fm.fileExists(atPath: first.path), "released to normal pruning once the call returned")
    }

    func testCallScope_capsCanBeExceededWithinOneCall() throws {
        let tiny = SavedOutputPolicy(
            subdirectory: "tiny", maxAge: 60, maxCount: 2, maxTotalBytes: 1,
            fileExtensions: ["txt"], filePermissions: 0o600, directoryPermissions: 0o700, sessionScoped: true
        )
        let (s, dir) = store(tiny)
        try plant("outsider.txt", in: dir, modified: baseTime)
        let scope = SavedOutputStore.CallScope()
        defer { scope.end() }
        let urls = try (1 ... 4).map { try s.save(Data("abc".utf8), stem: "x-\($0)", ext: "txt", session: "S1", scope: scope) }
        XCTAssertEqual(try names(in: dir), Set(urls.map(\.lastPathComponent)), "all four kept; only the outsider pruned")
    }

    func testBatch_readsBeyondTheCountCapKeepAllTheirFiles() throws {
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        for i in 0 ..< 10 {
            try plant("OTHER-read_page-\(i).json", in: readsDir, modified: Date(timeIntervalSince1970: 1_700_000_000 - 60))
        }
        let steps = (0 ..< 55).map { i in
            step("get_page_text", .object(["text": .string("t"), "truncated": .bool(true),
                                           "_fullOutput": fullOutput("page \(i)", ext: "txt")]))
        }
        let raw: JSONValue = .object(["results": .array(steps)])
        let d = try dispatcher(returning: raw, readsDir: readsDir)
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": stepActions(raw)])

        var paths: Set<String> = []
        for i in 0 ..< 55 {
            let inner = try XCTUnwrap(stepResult(result, i))
            guard case let .string(path)? = inner["fullOutputPath"] else { return XCTFail("step \(i): no file") }
            XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), "page \(i)")
            paths.insert(URL(fileURLWithPath: path).lastPathComponent)
        }
        XCTAssertEqual(paths.count, 55)
        let others = Set((0 ..< 10).map { "OTHER-read_page-\($0).json" })
        XCTAssertEqual(try names(in: readsDir), paths.union(others),
                       "every file of the call kept; the other session's are not this session's to count")
        // The tool's advice goes on its first over-limit step only.
        XCTAssertEqual(try XCTUnwrap(stepResult(result, 0))["fullOutputNote"],
                       .string(ToolDispatcher.overLimitSavedNote(for: "get_page_text")))
        for i in 1 ..< 55 {
            XCTAssertEqual(try XCTUnwrap(stepResult(result, i))["fullOutputNote"], .string(ToolDispatcher.overLimitSaved))
        }
    }

    func testBatch_vanishedFilesLoseTheirFields() throws {
        let raw: JSONValue = .object(["results": .array([
            step("get_page_text", .object(["text": .string("a"), "truncated": .bool(true),
                                           "_fullOutput": fullOutput("first", ext: "txt")])),
            step("get_page_text", .object(["text": .string("b"), "truncated": .bool(true),
                                           "_fullOutput": fullOutput("second", ext: "txt")])),
            step("computer", screenshotResult("img_gone", saveRequested: true))
        ])])
        let actions: JSONValue = .array([
            action("get_page_text", ["tabId": .int(1)]),
            action("get_page_text", ["tabId": .int(1)]),
            action("computer", ["action": .string("screenshot"), "tabId": .int(1), "save_to_disk": .bool(true)])
        ])
        let d = try dispatcher(returning: raw)
        // Simulate removal outside this call's control (session end, the OS,
        // the user): the second read's save deletes the first read's file,
        // and the screenshot is removed right after it is written.
        var readSaves: [URL] = []
        d.pageReadStore.pruneOverrideForTest = { _, written in
            readSaves.append(written)
            if readSaves.count == 2 { try? FileManager.default.removeItem(at: readSaves[0]) }
        }
        d.screenshotStore.pruneOverrideForTest = { _, written in try? FileManager.default.removeItem(at: written) }

        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])

        // Its content is only in the file, so the step reports the loss.
        let first = try XCTUnwrap(stepResult(result, 0))
        for field in ["fullOutputPath", "fullOutputBytes", "fullOutputTruncated"] { XCTAssertNil(first[field], field) }
        XCTAssertEqual(first["saveError"], .string(
            "get_page_text: the saved file was removed before the call returned: \(readSaves[0].path)"))
        XCTAssertEqual(first["fullOutputNote"], .string(ToolDispatcher.overLimitUnsavedNote(for: "get_page_text")))
        let second = try XCTUnwrap(stepResult(result, 1))
        XCTAssertEqual(second["fullOutputPath"], .string(readSaves[1].path))
        let shot = try XCTUnwrap(stepResult(result, 2))
        XCTAssertNil(shot["path"])
        XCTAssertEqual(shot["dataUrl"], .string(Self.imageDataUrl))
        let shotPath = tmpDir.appendingPathComponent("screenshots/img_gone.png").path
        XCTAssertEqual(shot["saveError"], .string(
            "computer.screenshot: the saved file was removed before the call returned: \(shotPath)"))
    }

    func testTopLevel_vanishedScreenshotThrowsAndVanishedReadLosesItsFields() throws {
        let shot = try dispatcher(returning: screenshotResult("img_gone", saveRequested: true))
        shot.screenshotStore.pruneOverrideForTest = { _, written in try? FileManager.default.removeItem(at: written) }
        XCTAssertThrowsError(try awaitCall(shot, name: "computer", params: [
            "action": .string("screenshot"), "tabId": .int(1), "save_to_disk": .bool(true)
        ])) { error in
            guard case let .internalError(message)? = error as? ToolDispatcher.DispatchError else {
                return XCTFail("expected internalError, got \(error)")
            }
            XCTAssertTrue(message.hasPrefix("computer.screenshot: the saved file was removed before the call returned: "), message)
        }

        // A read_page whose tree file vanished: its tree is nowhere else, so
        // the loss is reported.
        let read = try dispatcher(returning: .object([
            "truncated": .bool(true), "_fullOutput": fullOutput("{}", ext: "json")
        ]))
        var removed: [URL] = []
        read.pageReadStore.pruneOverrideForTest = { _, written in
            removed.append(written)
            try? FileManager.default.removeItem(at: written)
        }
        let result = try awaitCall(read, name: "read_page", params: ["tabId": .int(1)])
        let gone = try XCTUnwrap(removed.first, "the tree file was written, then removed")
        XCTAssertEqual(result, .object([
            "truncated": .bool(true),
            "saveError": .string("read_page: the saved file was removed before the call returned: \(gone.path)"),
            "fullOutputNote": .string(ToolDispatcher.overLimitUnsavedNote(for: "read_page"))
        ]))
    }

    // MARK: - browser_batch shapes (S7)

    func testBatch_stoppedAtWithTheNavigateInvalidUrlStopEntry() throws {
        let stopEntry: JSONValue = .object([
            "ok": .bool(false), "name": .string("navigate"),
            "error": .object(["code": .string("invalid_url"),
                              "message": .string("navigate: tab did not begin loading"),
                              "data": .object(["reason": .string("no_load_event")])])
        ])
        let raw: JSONValue = .object([
            "results": .array([
                step("read_page", .object(["truncated": .bool(true), "_fullOutput": fullOutput("{}", ext: "json")])),
                stopEntry
            ]),
            "stoppedAt": .int(1)
        ])
        let actions: JSONValue = .array([
            action("read_page", ["tabId": .int(1)]),
            action("navigate", ["url": .string("bogus://x"), "tabId": .int(1)]),
            action("computer", ["action": .string("screenshot"), "tabId": .int(1), "save_to_disk": .bool(true)])
        ])
        let d = try dispatcher(returning: raw)
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])

        guard case let .object(batch) = result, case let .array(items)? = batch["results"] else {
            return XCTFail("unexpected batch shape \(result)")
        }
        XCTAssertEqual(batch["stoppedAt"], .int(1))
        XCTAssertEqual(items.count, 2)
        XCTAssertNotNil(try XCTUnwrap(stepResult(result, 0))["fullOutputPath"])
        XCTAssertEqual(items[1], stopEntry, "the stop entry passes through untouched")
        XCTAssertFalse(fm.fileExists(atPath: tmpDir.appendingPathComponent("screenshots").path),
                       "the action after the stop never ran, so nothing is saved for it")
    }

    func testBatch_strayFullOutputAndNonObjectResults() throws {
        let raw: JSONValue = .object(["results": .array([
            step("find", .object(["v": .int(1), "_fullOutput": fullOutput("leak", ext: "txt")])),
            step("computer", .string("not an object")),
            step("get_page_text", .array([.int(1), .int(2)]))
        ])])
        let actions: JSONValue = .array([
            action("find", ["query": .string("q"), "tabId": .int(1)]),
            action("computer", ["action": .string("screenshot"), "tabId": .int(1), "save_to_disk": .bool(true)]),
            action("get_page_text", ["tabId": .int(1)])
        ])
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let d = try dispatcher(returning: raw, readsDir: readsDir)
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])

        guard case let .object(batch) = result, case let .array(items)? = batch["results"], items.count == 3 else {
            return XCTFail("unexpected batch shape \(result)")
        }
        // A step of a tool that never carries `_fullOutput` still loses it,
        // and nothing is written for it.
        XCTAssertEqual(items[0], step("find", .object(["v": .int(1)])))
        // Non-object results pass through; a screenshot save that cannot
        // apply to one does not fail the batch.
        XCTAssertEqual(items[1], step("computer", .string("not an object")))
        XCTAssertEqual(items[2], step("get_page_text", .array([.int(1), .int(2)])))
        XCTAssertFalse(fm.fileExists(atPath: readsDir.path))
        XCTAssertFalse(fm.fileExists(atPath: tmpDir.appendingPathComponent("screenshots").path))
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
