import XCTest
import Darwin
import os.log
@testable import ClaudeSafariConnector

/// The worker's bulk socket/lock sweep runs AFTER the accept and XPC listeners
/// are serving, and reports what it did. Nothing here waits on the clock: the
/// sweep scheduler, the entry gate, the duration clock and the idle scheduler
/// are all injected.
final class WorkerStartupSweepTests: XCTestCase {

    // MARK: - Helpers

    private let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "WorkerStartupSweep")
    private let releaseAccept = DispatchSemaphore(value: 0)

    private func tempDirectory() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-startsweep-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func makeManager(directory: URL, onIdleExit: @escaping () -> Void = {},
                             idleScheduler: @escaping WorkerSessionManager.IdleScheduler = { _, _ in }) throws -> WorkerSessionManager {
        WorkerSessionManager(
            registry: try ToolRegistry(),
            inputBridge: CGEventBridge(),
            windowBridge: AppleScriptBridge(),
            mailboxesDir: directory,
            logger: logger,
            onIdleExit: onIdleExit,
            idleScheduler: idleScheduler,
            // Park the accept loop: these tests prove ordering and sweep
            // results, not accept I/O. A queued kernel connection still succeeds.
            acceptConnection: { [releaseAccept] _ in
                _ = releaseAccept.wait(timeout: .now() + 2)
                throw MCPSocketChannelError.closed
            }
        )
    }

    private func stop(_ manager: WorkerSessionManager) {
        manager.stopAcceptLoop()
        releaseAccept.signal()
        manager.waitForTestAcceptLoopExit()
    }

    /// A socket file nobody listens on: bind(2) without listen(2), then close.
    private func makeStaleSocket(_ url: URL) throws {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)
        defer { Darwin.close(fd) }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let path = url.path
        XCTAssertLessThan(path.utf8.count, MemoryLayout.size(ofValue: addr.sun_path))
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: path.utf8.count + 1) { _ = strcpy($0, path) }
        }
        let bound = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        XCTAssertEqual(bound, 0)
    }

    private func makeLock(_ url: URL, ageSeconds: TimeInterval) throws {
        XCTAssertTrue(FileManager.default.createFile(atPath: url.path, contents: nil))
        try FileManager.default.setAttributes(
            [.modificationDate: Date(timeIntervalSinceNow: -ageSeconds)], ofItemAtPath: url.path
        )
    }

    private func exists(_ dir: URL, _ name: String) -> Bool {
        FileManager.default.fileExists(atPath: dir.appendingPathComponent(name).path)
    }

    /// Captures the sweep instead of running it; the test decides when it runs.
    private final class ManualSweepScheduler: @unchecked Sendable {
        private let lock = NSLock()
        private var work: [() -> Void] = []
        var scheduler: WorkerStartup.SweepScheduler {
            { [self] item in lock.withLock { work.append(item) } }
        }
        var scheduledCount: Int { lock.withLock { work.count } }
        func runAll() {
            let batch = lock.withLock { () -> [() -> Void] in defer { work.removeAll() }; return work }
            batch.forEach { $0() }
        }
    }

    // MARK: - (a) bind and serve BEFORE the sweep runs

    func testWorkerBindsAndServesBeforeTheSweepRuns() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        // Pre-existing garbage the sweep will reap, plus a stale rendezvous
        // socket that the BIND (not the sweep) must replace.
        try makeStaleSocket(dir.appendingPathComponent("DEAD.sock"))
        try makeLock(dir.appendingPathComponent("DEAD.sock.lock"), ageSeconds: 600)
        try makeLock(dir.appendingPathComponent("ORPHAN.sock.lock"), ageSeconds: 600)
        let acceptURL = dir.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        try makeStaleSocket(acceptURL)

        let manager = try makeManager(directory: dir)
        defer { stop(manager) }
        let sweepScheduler = ManualSweepScheduler()
        var events: [String] = []
        var summary: ReaperSummary?

        try WorkerStartup.serveThenSweep(
            manager: manager,
            acceptURL: acceptURL,
            resumeWakeupListener: {
                // The XPC ack promises a bound rendezvous, so bind came first.
                events.append("resume bound=\(manager.isAcceptListenerBound)")
            },
            scheduleSweep: { work in
                events.append("schedule bound=\(manager.isAcceptListenerBound)")
                sweepScheduler.scheduler(work)
            },
            sweep: { [logger] in
                summary = ClaudeSafariConnectorApp.reaperSweep(
                    mailboxesDir: dir, logger: logger,
                    filter: ClaudeSafariConnectorApp.workerStartupSweepFilter
                )
            }
        )

        XCTAssertEqual(events, ["resume bound=true", "schedule bound=true"])
        // Serving: bound, a client can connect to the rendezvous, nothing swept.
        XCTAssertTrue(manager.isAcceptListenerBound)
        let client = MCPSocketClient(socketURL: acceptURL)
        XCTAssertNoThrow(try client.connect())
        client.disconnect()
        XCTAssertEqual(sweepScheduler.scheduledCount, 1)
        XCTAssertNil(summary, "the sweep must not have run yet")
        for name in ["DEAD.sock", "DEAD.sock.lock", "ORPHAN.sock.lock"] {
            XCTAssertTrue(exists(dir, name), "\(name) untouched until the sweep runs")
        }

        sweepScheduler.runAll()

        for name in ["DEAD.sock", "DEAD.sock.lock", "ORPHAN.sock.lock"] {
            XCTAssertFalse(exists(dir, name), "\(name) reaped by the deferred sweep")
        }
        XCTAssertTrue(exists(dir, MailboxLocation.acceptSocketFileName), "sweep leaves the served rendezvous alone")
        XCTAssertTrue(manager.isAcceptListenerBound)
        XCTAssertEqual(summary?.scanned, 2, "DEAD + ORPHAN; the accept socket is not a candidate")
        XCTAssertEqual(summary?.socketsRemoved, 1)
        XCTAssertEqual(summary?.locksRemoved, 2)
    }

    func testBindFailureStopsStartupWithoutResumingOrSweeping() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let acceptURL = dir.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        let live = try makeManager(directory: dir)
        try live.startAcceptLoop(acceptURL: acceptURL)
        defer { stop(live) }

        let contender = try makeManager(directory: dir)
        var resumed = false
        let sweepScheduler = ManualSweepScheduler()
        XCTAssertThrowsError(try WorkerStartup.serveThenSweep(
            manager: contender, acceptURL: acceptURL,
            resumeWakeupListener: { resumed = true },
            scheduleSweep: sweepScheduler.scheduler,
            sweep: {}
        ), "a live prior worker holds the rendezvous flock")
        XCTAssertFalse(resumed)
        XCTAssertEqual(sweepScheduler.scheduledCount, 0)
    }

    // MARK: - (b) summary counts

    func testSummaryCountsEveryOutcome() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }

        // Removed: stale socket + old sidecar.
        try makeStaleSocket(dir.appendingPathComponent("STALE.sock"))
        try makeLock(dir.appendingPathComponent("STALE.sock.lock"), ageSeconds: 600)
        // Removed: old orphan sidecar.
        try makeLock(dir.appendingPathComponent("ORPHAN.mcp.sock.lock"), ageSeconds: 600)
        // Skipped recent: young orphan sidecar.
        try makeLock(dir.appendingPathComponent("RECENT.sock.lock"), ageSeconds: 1)
        // Skipped held: old orphan sidecar whose flock a live peer holds.
        try makeLock(dir.appendingPathComponent("HELD.sock.lock"), ageSeconds: 600)
        let held = Darwin.open(dir.appendingPathComponent("HELD.sock.lock").path, O_RDWR)
        XCTAssertGreaterThanOrEqual(held, 0)
        defer { Darwin.close(held) }
        let flockFn = unsafeBitCast(dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!,
                                    to: (@convention(c) (Int32, Int32) -> Int32).self)
        XCTAssertEqual(flockFn(held, LOCK_EX | LOCK_NB), 0)
        // Skipped held: a live listener (connect succeeds).
        let live = IPCMailbox(socketURL: dir.appendingPathComponent("LIVE.sock"))
        try live.start()
        defer { live.stop() }
        // Skipped reserved: the rendezvous sidecar is never unlinked (default
        // filter, which still owns worker.accept.sock).
        try makeLock(dir.appendingPathComponent("worker.accept.sock.lock"), ageSeconds: 600)
        // Not a candidate at all.
        try makeLock(dir.appendingPathComponent("worker.heal.lock"), ageSeconds: 600)

        var ticks: [TimeInterval] = [100, 102.5]
        let summary = ClaudeSafariConnectorApp.reaperSweep(
            mailboxesDir: dir, logger: logger,
            filter: { ClaudeSafariConnectorApp.appexSockPredicate($0) || ClaudeSafariConnectorApp.workerSockPredicate($0) },
            monotonicNow: { ticks.removeFirst() }
        )

        XCTAssertEqual(summary, ReaperSummary(
            listed: 9, scanned: 6, socketsRemoved: 1, locksRemoved: 2,
            skippedHeld: 2, skippedRecent: 1, skippedReserved: 1, skippedOther: 0,
            cancelled: false, duration: 2.5
        ))
        XCTAssertEqual(summary.skipped, 4)
        XCTAssertEqual(
            summary.logLine,
            "Reaper summary: listed=9 scanned=6 sockets-removed=1 locks-removed=2 skipped=4 "
                + "(held=2 recent=1 reserved=1 other=0) cancelled=false duration=2.500s"
        )
        XCTAssertFalse(exists(dir, "STALE.sock"))
        XCTAssertFalse(exists(dir, "ORPHAN.mcp.sock.lock"))
        for name in ["RECENT.sock.lock", "HELD.sock.lock", "LIVE.sock", "worker.accept.sock.lock", "worker.heal.lock"] {
            XCTAssertTrue(exists(dir, name), name)
        }
    }

    func testUnreadableDirectoryYieldsAnEmptySummary() {
        let missing = FileManager.default.temporaryDirectory.appendingPathComponent("csc-missing-\(UUID().uuidString.prefix(8))")
        XCTAssertEqual(
            ClaudeSafariConnectorApp.reaperSweep(mailboxesDir: missing, logger: logger, monotonicNow: { 7 }),
            ReaperSummary()
        )
    }

    // MARK: - Concurrency safety

    /// A sweep running beside live sessions must not connect-probe a socket born
    /// since the worker started (it could be accepted as a session's relay).
    func testSweepSkipsSocketsCreatedSinceTheCutoff() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        try makeStaleSocket(dir.appendingPathComponent("NEW.mcp.sock"))

        let skipped = ClaudeSafariConnectorApp.reaperSweep(
            mailboxesDir: dir, logger: logger,
            skipEntriesCreatedAtOrAfter: Date(timeIntervalSinceNow: -3600),
            filter: ClaudeSafariConnectorApp.workerStartupSweepFilter
        )
        XCTAssertEqual(skipped.skippedRecent, 1)
        XCTAssertEqual(skipped.socketsRemoved, 0)
        XCTAssertTrue(exists(dir, "NEW.mcp.sock"))

        let reaped = ClaudeSafariConnectorApp.reaperSweep(
            mailboxesDir: dir, logger: logger,
            skipEntriesCreatedAtOrAfter: Date(timeIntervalSinceNow: 3600),
            filter: ClaudeSafariConnectorApp.workerStartupSweepFilter
        )
        XCTAssertEqual(reaped.socketsRemoved, 1)
        XCTAssertFalse(exists(dir, "NEW.mcp.sock"))
    }

    func testWorkerStartupFilterOwnsBothFamiliesButNotTheRendezvous() {
        let filter = ClaudeSafariConnectorApp.workerStartupSweepFilter
        func url(_ name: String) -> URL { URL(fileURLWithPath: "/m/\(name)") }
        XCTAssertTrue(filter(url("A.sock")))
        XCTAssertTrue(filter(url("A.mcp.sock")))
        XCTAssertFalse(filter(url(MailboxLocation.acceptSocketFileName)))
        XCTAssertFalse(filter(url("worker.heal")))
    }

    // MARK: - Idle-exit mid-sweep

    func testGateStopsTheSweepAfterTheCurrentEntryAndKeepsTheRest() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        for name in ["A", "B", "C"] { try makeLock(dir.appendingPathComponent("\(name).sock.lock"), ageSeconds: 600) }

        var entries = 0
        let summary = ClaudeSafariConnectorApp.reaperSweep(
            mailboxesDir: dir, logger: logger,
            runEntry: { body in
                entries += 1
                guard entries == 1 else { return false }
                body()
                return true
            }
        )

        XCTAssertTrue(summary.cancelled)
        XCTAssertEqual(summary.scanned, 1)
        XCTAssertEqual(summary.locksRemoved, 1)
        let left = ["A", "B", "C"].filter { exists(dir, "\($0).sock.lock") }
        XCTAssertEqual(left.count, 2, "entries after the stop are left for the next launch")
    }

    func testSweepControlRunsUntilCancelled() {
        let control = SweepControl()
        var ran = 0
        XCTAssertTrue(control.runEntry { ran += 1 })
        control.cancel()
        XCTAssertFalse(control.runEntry { ran += 1 })
        XCTAssertEqual(ran, 1)
    }

    /// Idle-exit firing mid-sweep cancels the sweep before terminating.
    func testIdleExitCancelsTheSweepBeforeTerminating() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let control = SweepControl()
        var pending: DispatchWorkItem?
        var cancelledAtExit: Bool?
        let manager = try makeManager(
            directory: dir,
            onIdleExit: WorkerStartup.idleExit(cancelling: control, then: {
                cancelledAtExit = !control.runEntry {}
            }),
            idleScheduler: { _, work in pending = work }
        )

        manager.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        manager.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")   // last drop arms idle-exit
        XCTAssertNil(cancelledAtExit)
        pending?.perform()                                      // grace period "elapses"

        XCTAssertEqual(cancelledAtExit, true, "the sweep is cancelled before the process terminates")
    }
}
