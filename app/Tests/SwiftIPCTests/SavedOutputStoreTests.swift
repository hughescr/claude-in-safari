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
        XCTAssertEqual(asked, ["screenshots", "page-reads"])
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

        SavedOutputStore.sweepAtWorkerStart(workerStartedAt: workerStart, isAdmittedSession: { _ in false }) { policy in
            self.tmpDir.appendingPathComponent(policy.subdirectory)
        }

        XCTAssertEqual(try names(in: readsDir), [newer, "LIVE-read_page-1.json"])
        XCTAssertEqual(try names(in: shotsDir), ["img_old.png"], "only the temp file goes; the PNG keeps its retention")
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
        let d = try dispatcher(returning: .object(["results": .array(steps)]), readsDir: readsDir)
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": .array([])])

        var paths: Set<String> = []
        for i in 0 ..< 55 {
            let inner = try XCTUnwrap(stepResult(result, i))
            guard case let .string(path)? = inner["fullOutputPath"] else { return XCTFail("step \(i): no file") }
            XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), "page \(i)")
            paths.insert(URL(fileURLWithPath: path).lastPathComponent)
        }
        XCTAssertEqual(paths.count, 55)
        XCTAssertEqual(try names(in: readsDir), paths, "every file of the call kept; the other session's pruned")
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

        let first = try XCTUnwrap(stepResult(result, 0))
        for field in ToolDispatcher.fullOutputFileFields { XCTAssertNil(first[field], field) }
        XCTAssertEqual(first["text"], .string("a"))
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

        let read = try dispatcher(returning: .object([
            "text": .string("abc"), "truncated": .bool(true), "_fullOutput": fullOutput("everything", ext: "txt")
        ]))
        read.pageReadStore.pruneOverrideForTest = { _, written in try? FileManager.default.removeItem(at: written) }
        XCTAssertEqual(try awaitCall(read, name: "get_page_text", params: ["tabId": .int(1)]),
                       .object(["text": .string("abc"), "truncated": .bool(true)]))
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

    func testBatch_unnamedStepsAndNonObjectResults() throws {
        let raw: JSONValue = .object(["results": .array([
            .object(["ok": .bool(true), "result": .object(["v": .int(1), "_fullOutput": fullOutput("leak", ext: "txt")])]),
            step("computer", .string("not an object")),
            step("get_page_text", .array([.int(1), .int(2)])),
            .object(["ok": .bool(true), "name": .string("read_page")]),
            .string("not an entry")
        ])])
        let actions: JSONValue = .array([
            action("find", ["tabId": .int(1)]),
            action("computer", ["action": .string("screenshot"), "tabId": .int(1), "save_to_disk": .bool(true)]),
            action("get_page_text", ["tabId": .int(1)])
        ])
        let readsDir = tmpDir.appendingPathComponent("page-reads")
        let d = try dispatcher(returning: raw, readsDir: readsDir)
        let result = try awaitCall(d, name: "browser_batch", params: ["actions": actions])

        guard case let .object(batch) = result, case let .array(items)? = batch["results"] else {
            return XCTFail("unexpected batch shape \(result)")
        }
        // An unnamed step still loses `_fullOutput`, and nothing is written for it.
        XCTAssertEqual(items[0], .object(["ok": .bool(true), "result": .object(["v": .int(1)])]))
        // Non-object results pass through; a screenshot save that cannot
        // apply to one does not fail the batch.
        XCTAssertEqual(items[1], step("computer", .string("not an object")))
        XCTAssertEqual(items[2], step("get_page_text", .array([.int(1), .int(2)])))
        XCTAssertEqual(items[3], .object(["ok": .bool(true), "name": .string("read_page")]))
        XCTAssertEqual(items[4], .string("not an entry"))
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
