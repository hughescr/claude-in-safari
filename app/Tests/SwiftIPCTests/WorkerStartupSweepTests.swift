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
                             mayIdleExit: (() -> Bool)? = nil,
                             idleScheduler: @escaping WorkerSessionManager.IdleScheduler = { _, _ in }) throws -> WorkerSessionManager {
        WorkerSessionManager(
            registry: try ToolRegistry(),
            inputBridge: CGEventBridge(),
            windowBridge: AppleScriptBridge(),
            mailboxesDir: directory,
            logger: logger,
            onIdleExit: onIdleExit,
            mayIdleExit: mayIdleExit,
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
                    mailboxesDir: dir, logger: logger, strategy: .lockOnly,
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

    // The worker sweep runs beside live session owners, so it decides ownership
    // with the sidecar flock only and never connect-probes: a probe can be
    // accepted by a live `<uuid>.mcp.sock` listener as the session's one relay
    // connection, which then reads EOF and tears the real session down.

    /// A live owner as `MCPSocketListenerBringup` creates it: flock held, socket
    /// bound and listening (non-blocking), so a stray probe shows up as a
    /// pending connection.
    private struct LiveOwner {
        let listenFd: Int32
        let lockFd: Int32

        /// Whether a client connected to the listener since it started.
        func hasPendingConnection() -> Bool {
            let c = Darwin.accept(listenFd, nil, nil)
            if c >= 0 { Darwin.close(c); return true }
            return false
        }

        func close() { Darwin.close(listenFd); Darwin.close(lockFd) }
    }

    private func startOwner(_ url: URL) throws -> LiveOwner {
        let bound = try MCPSocketListenerBringup.bind(socketURL: url, backlog: 1, logger: logger)
        return LiveOwner(listenFd: bound.listenFd, lockFd: bound.lockFd)
    }

    private func lockOnlySweep(
        _ dir: URL, afterInspect: @escaping (URL) -> Void = { _ in }
    ) -> ReaperSummary {
        ClaudeSafariConnectorApp.reaperSweep(
            mailboxesDir: dir, logger: logger, strategy: .lockOnly,
            filter: ClaudeSafariConnectorApp.workerStartupSweepFilter, afterInspect: afterInspect
        )
    }

    func testLockOnlySweepRemovesAStaleSocketUnderItsLockAndKeepsAYoungSidecar() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        try makeStaleSocket(dir.appendingPathComponent("YOUNG.mcp.sock"))
        try makeLock(dir.appendingPathComponent("YOUNG.mcp.sock.lock"), ageSeconds: 1)
        try makeStaleSocket(dir.appendingPathComponent("OLD.mcp.sock"))
        try makeLock(dir.appendingPathComponent("OLD.mcp.sock.lock"), ageSeconds: 600)

        let summary = lockOnlySweep(dir)

        XCTAssertEqual(summary.socketsRemoved, 2)
        XCTAssertEqual(summary.locksRemoved, 1)
        XCTAssertEqual(summary.skippedRecent, 1)
        XCTAssertFalse(exists(dir, "YOUNG.mcp.sock"))
        XCTAssertTrue(exists(dir, "YOUNG.mcp.sock.lock"), "a young sidecar protects a starter between open and flock")
        XCTAssertFalse(exists(dir, "OLD.mcp.sock"))
        XCTAssertFalse(exists(dir, "OLD.mcp.sock.lock"))
    }

    func testLockOnlySweepSkipsASocketWhoseOwnerHoldsTheLockWithoutProbingIt() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let sock = dir.appendingPathComponent("LIVE.mcp.sock")
        let owner = try startOwner(sock)
        defer { owner.close() }
        // Age the sidecar past the floor: only the held lock may protect it.
        try FileManager.default.setAttributes(
            [.modificationDate: Date(timeIntervalSinceNow: -600)], ofItemAtPath: sock.path + ".lock"
        )

        let summary = lockOnlySweep(dir)

        XCTAssertEqual(summary.skippedHeld, 1)
        XCTAssertEqual(summary.socketsRemoved, 0)
        XCTAssertEqual(summary.locksRemoved, 0)
        XCTAssertTrue(exists(dir, "LIVE.mcp.sock"))
        XCTAssertTrue(exists(dir, "LIVE.mcp.sock.lock"))
        XCTAssertFalse(owner.hasPendingConnection(), "the sweep must never connect to a live listener")
    }

    /// The race from the review: the sweep lstats the previous worker's stale
    /// socket, then the shim's retry (same uuid) makes a new owner recreate that
    /// path and listen for its one relay connection. The sweep must find the
    /// owner's lock held, leave the new socket alone, and never connect to it.
    func testSocketRecreatedBetweenInspectionAndActionIsNeitherProbedNorRemoved() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let sock = dir.appendingPathComponent("SAME.mcp.sock")
        try makeStaleSocket(sock)
        try makeLock(dir.appendingPathComponent("SAME.mcp.sock.lock"), ageSeconds: 600)

        var owner: LiveOwner?
        defer { owner?.close() }
        var inspected: [String] = []
        let summary = lockOnlySweep(dir) { url in
            inspected.append(url.lastPathComponent)
            do { owner = try self.startOwner(url) } catch { XCTFail("owner bind failed: \(error)") }
        }

        XCTAssertEqual(inspected, ["SAME.mcp.sock"])
        XCTAssertNotNil(owner)
        XCTAssertEqual(summary.skippedHeld, 1)
        XCTAssertEqual(summary.socketsRemoved, 0)
        XCTAssertEqual(summary.locksRemoved, 0)
        XCTAssertTrue(exists(dir, "SAME.mcp.sock"), "the new owner's socket survives")
        XCTAssertTrue(exists(dir, "SAME.mcp.sock.lock"))
        XCTAssertEqual(owner?.hasPendingConnection(), false, "the new owner's relay accept saw no probe")
    }

    /// Same race for the appex-family socket, and the owner holding the lock
    /// through the sweep's whole scan (IPCMailbox as the session builds it).
    func testSweepBesideALiveIPCMailboxLeavesItAlone() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let mailbox = IPCMailbox(socketURL: dir.appendingPathComponent("MBOX.sock"))
        try mailbox.start()
        defer { mailbox.stop() }

        let summary = lockOnlySweep(dir)

        XCTAssertEqual(summary.skippedHeld, 1)
        XCTAssertTrue(exists(dir, "MBOX.sock"))
        XCTAssertTrue(exists(dir, "MBOX.sock.lock"))
    }

    /// No sidecar means nothing proves the socket has no owner, and the only
    /// other evidence is the probe this path must never make. It is skipped, and
    /// the sweep does not create a sidecar a starting owner would then contend on.
    func testLockOnlySweepSkipsASocketWithNoSidecarAndCreatesNone() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        try makeStaleSocket(dir.appendingPathComponent("BARE.mcp.sock"))

        let summary = lockOnlySweep(dir)

        XCTAssertEqual(summary.skippedOther, 1)
        XCTAssertEqual(summary.socketsRemoved, 0)
        XCTAssertTrue(exists(dir, "BARE.mcp.sock"))
        XCTAssertFalse(exists(dir, "BARE.mcp.sock.lock"))
    }

    func testLockOnlySweepDoesNotFollowASymlinkedSidecar() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        try makeStaleSocket(dir.appendingPathComponent("EVIL.mcp.sock"))
        let target = dir.appendingPathComponent("target")
        XCTAssertTrue(FileManager.default.createFile(atPath: target.path, contents: nil))
        try FileManager.default.createSymbolicLink(
            at: dir.appendingPathComponent("EVIL.mcp.sock.lock"), withDestinationURL: target
        )

        let summary = lockOnlySweep(dir)

        XCTAssertEqual(summary.skippedOther, 1)
        XCTAssertTrue(exists(dir, "EVIL.mcp.sock"))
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

    // MARK: - Idle-exit racing session admission
    //
    // `onIdleExit` blocks while the sweep's in-flight entry finishes. The exit
    // decision (sessions empty -> latch `shuttingDown`) and session admission
    // (latch clear -> insert) are each one critical section under the session
    // lock, so a session is either in the map when the decision is made (no
    // exit) or refused afterwards: the process never exits with a live session.

    /// A session that arrives while `onIdleExit` is blocked (cancelling the
    /// sweep) is refused, and nothing is left in the map.
    func testAdmissionAfterTheExitDecisionIsRefused() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        var manager: WorkerSessionManager?
        defer { manager = nil }     // break the closure -> manager cycle
        var pending: DispatchWorkItem?
        var exits = 0
        var admittedDuringExit: Bool?
        manager = try makeManager(
            directory: dir,
            onIdleExit: {
                exits += 1
                admittedDuringExit = manager?.testHookInsertSession(mcpUuid: "LATE00000000")
            },
            idleScheduler: { _, work in pending = work }
        )

        manager?.testHookInsertSession(mcpUuid: "FIRST0000000")
        manager?.testHookDropSession(mcpUuid: "FIRST0000000")
        XCTAssertEqual(manager?.testHookIsShuttingDown, false)
        pending?.perform()

        XCTAssertEqual(exits, 1)
        XCTAssertEqual(manager?.testHookIsShuttingDown, true)
        XCTAssertEqual(admittedDuringExit, false, "a session arriving after the exit decision is refused")
        XCTAssertEqual(manager?.testHookSessionCount, 0, "no session lives in a process that is exiting")
        XCTAssertEqual(manager?.testHookInsertSession(mcpUuid: "AFTER0000000"), false)
    }

    /// A session admitted after the timer's first empty-check but before it
    /// commits (the veto predicate runs in that gap) cancels the exit.
    func testSessionAdmittedBeforeTheCommitCancelsTheExit() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        var manager: WorkerSessionManager?
        defer { manager = nil }
        var pending: DispatchWorkItem?
        var exits = 0
        var racing = true
        var admittedInGap: Bool?
        manager = try makeManager(
            directory: dir,
            onIdleExit: { exits += 1 },
            mayIdleExit: {
                if racing { admittedInGap = manager?.testHookInsertSession(mcpUuid: "RACER0000000") }
                return true
            },
            idleScheduler: { _, work in pending = work }
        )

        manager?.testHookInsertSession(mcpUuid: "FIRST0000000")
        manager?.testHookDropSession(mcpUuid: "FIRST0000000")
        pending?.perform()

        XCTAssertEqual(admittedInGap, true)
        XCTAssertEqual(exits, 0, "the process must not exit with a live session")
        XCTAssertEqual(manager?.testHookIsShuttingDown, false)
        XCTAssertEqual(manager?.testHookSessionCount, 1)

        // The racer ends: idle-exit re-arms and, with the map empty, now commits.
        racing = false
        manager?.testHookDropSession(mcpUuid: "RACER0000000")
        pending?.perform()
        XCTAssertEqual(exits, 1)
        XCTAssertEqual(manager?.testHookIsShuttingDown, true)
    }

    /// End to end through the real connection handler: a shim handshake that was
    /// accepted before the commit but whose request lands after it gets an
    /// explicit `shutting_down` refusal (never a silent close, which the shim
    /// would read as an older worker), which `MCPShim` retries with back-off
    /// (re-wake, launchd relaunches the worker). A connect AFTER the commit
    /// fails fast instead (the rendezvous is closed at commit).
    func testHandshakeDuringShutdownIsRefusedWithoutReady() throws {
        let dir = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let acceptURL = dir.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        let handlerSpawned = expectation(description: "accept loop spawned the handler for the first connection")
        let releaseLoop = DispatchSemaphore(value: 0)
        var firstAccept = true
        var manager: WorkerSessionManager?
        defer { manager = nil }
        var pending: DispatchWorkItem?
        var outcome: String?
        var refusal: WorkerSessionReply?
        var connectAfterCommit: String?
        // Connected (and sitting in the accept backlog) before the commit.
        let client = MCPSocketClient(socketURL: acceptURL)
        defer { client.disconnect() }
        manager = WorkerSessionManager(
            registry: try ToolRegistry(),
            inputBridge: CGEventBridge(),
            windowBridge: AppleScriptBridge(),
            mailboxesDir: dir,
            logger: logger,
            onIdleExit: {
                // The worker is committed to exiting: new connects are refused fast.
                do {
                    try MCPSocketClient(socketURL: acceptURL).connect()
                    connectAfterCommit = "connected"
                } catch MCPSocketChannelError.connectFailed(let e) {
                    connectAfterCommit = "connectFailed \(e)"
                } catch {
                    connectAfterCommit = "error \(error)"
                }
                // The already-accepted handshake's request arrives now.
                do {
                    try client.send(try JSONEncoder().encode(["mcpUuid": "ABCDEFGHJKMN"]))
                    let reply = try client.receive(timeoutSeconds: 10)
                    // Decode, don't compare bytes: key order is not part of the contract.
                    refusal = try JSONDecoder().decode(WorkerSessionReply.self, from: reply)
                    outcome = "replied"
                } catch MCPSocketChannelError.closed {
                    outcome = "closed"
                } catch {
                    outcome = "error \(error)"
                }
            },
            idleScheduler: { _, work in pending = work },
            acceptConnection: { listener in
                if firstAccept {
                    firstAccept = false
                    return try listener.accept()   // the client is already connected
                }
                // Second call: the loop passed its ownership check and spawned
                // the handler thread for the first connection.
                handlerSpawned.fulfill()
                _ = releaseLoop.wait(timeout: .now() + 5)
                throw MCPSocketChannelError.closed
            }
        )
        try manager?.startAcceptLoop(acceptURL: acceptURL)
        defer {
            manager?.stopAcceptLoop()
            releaseLoop.signal()
            manager?.waitForTestAcceptLoopExit()
        }
        try client.connect()
        wait(for: [handlerSpawned], timeout: 5)

        manager?.testHookInsertSession(mcpUuid: "FIRST0000000")
        manager?.testHookDropSession(mcpUuid: "FIRST0000000")
        pending?.perform()

        XCTAssertEqual(outcome, "replied", "the refusal arrived as a reply, not a close or an error")
        XCTAssertEqual(refusal?.ready, false, "refused in words before {ready}, never a session")
        XCTAssertEqual(refusal?.reason, "shutting_down", "refused in words before {ready}, never a session")
        XCTAssertEqual(connectAfterCommit, "connectFailed \(ENOENT)", "rendezvous closed at commit")
        XCTAssertEqual(manager?.testHookSessionCount, 0)
    }
}
