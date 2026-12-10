import XCTest
import Darwin
import os
import os.log
@testable import ClaudeSafariConnector

/// Demand-launch (MachServices) worker refactor tests — plan §0/§4/§5.
///
/// Covers the MachServices demand-launch replacement of the old resident
/// `KeepAlive=true` worker:
///   - `WorkerSessionManager` idle-exit: fires after the grace period when the
///     session map empties; is cancelled when a new session inserts during the
///     grace window; a half-built (relay-pending) session defers it (M3).
///   - `WorkerSessionManager.isAcceptListenerBound` reflects the rendezvous bind
///     state the MachServices wakeup seam acks on.
///   - `WorkerXPCListener.wake(withReply:)` returns the injected
///     rendezvous-bound bit (the load-bearing XPC ack contract).
///   - `MCPShim` demand-launch constants are sane (bounded retry, generous H1
///     accept backoff NOT collapsed to ~1 s).
///
/// All idle-exit tests inject a counting `onIdleExit` (NEVER `exit(0)`), so the
/// XCTest host is never killed (resolves critique H3), and a `ManualIdleScheduler`
/// in place of the real `asyncAfter` timer: the grace period "elapses" only when
/// the test calls `fire()`, so nothing waits on the wall clock. The idle
/// transitions are driven through the production `armIdleExitLocked` via the
/// `#if DEBUG` test seam on `WorkerSessionManager` (`testHookInsertSession` /
/// `testHookDropSession`), which reproduce the EXACT under-lock session-map
/// transitions of `handleAcceptConnection` and `removeAndTeardown` — the
/// full App-Group socket quartet (which resolves `<uuid>.sock` /
/// `<uuid>.mcp.sock` through the real container, not a tmp dir) is out of reach
/// in an entitlement-less unit-test host. `testAcceptListenerBoundReflectsBindState`
/// still binds a real accept socket (it uses the passed `mailboxesDir` URL).
final class WorkerDemandLaunchTests: XCTestCase {

    // MARK: - Helpers

    /// Manual stand-in for the idle timer. `schedule` records the request
    /// instead of arming a real timer; `fire()` runs everything scheduled so far,
    /// skipping items that were cancelled (exactly what GCD does). Nothing here
    /// waits on the wall clock. Items scheduled WHILE firing (the window-open
    /// veto re-arm) stay pending for the next `fire()`, so each "grace period
    /// elapsing" is one explicit call.
    private final class ManualIdleScheduler: @unchecked Sendable {
        private let lock = NSLock()
        private var pending: [DispatchWorkItem] = []
        private var delays: [TimeInterval] = []

        var scheduler: WorkerSessionManager.IdleScheduler {
            { [self] delay, work in
                lock.withLock {
                    delays.append(delay)
                    pending.append(work)
                }
            }
        }

        /// Delay requested by every `schedule` call so far, in order.
        var scheduledDelays: [TimeInterval] { lock.withLock { delays } }

        /// Items scheduled and neither cancelled nor fired yet.
        var livePendingCount: Int { lock.withLock { pending.filter { !$0.isCancelled }.count } }

        /// Advance past every currently scheduled deadline. Returns how many
        /// items actually ran (cancelled ones are dropped without running).
        @discardableResult
        func fire() -> Int {
            let batch = lock.withLock { () -> [DispatchWorkItem] in
                defer { pending.removeAll() }
                return pending
            }
            var ran = 0
            for item in batch where !item.isCancelled {
                item.perform()
                ran += 1
            }
            return ran
        }
    }

    /// Counts `onIdleExit` invocations (never `exit(0)`).
    private final class ExitCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var n = 0
        func hit() { lock.withLock { n += 1 } }
        var count: Int { lock.withLock { n } }
    }

    private let releaseAccept = DispatchSemaphore(value: 0)

    private func makeManager(
        mailboxesDir: URL,
        idleGracePeriod: TimeInterval = 5,
        scheduler: @escaping WorkerSessionManager.IdleScheduler,
        mayIdleExit: (() -> Bool)? = nil,
        onAcceptFailure: @escaping () -> Void = { exit(EXIT_FAILURE) },
        onIdleExit: @escaping () -> Void
    ) throws -> WorkerSessionManager {
        WorkerSessionManager(
            registry: try ToolRegistry(),
            inputBridge: CGEventBridge(),
            windowBridge: AppleScriptBridge(),
            mailboxesDir: mailboxesDir,
            logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "WorkerDemandLaunch"),
            idleGracePeriod: idleGracePeriod,
            onIdleExit: onIdleExit,
            mayIdleExit: mayIdleExit,
            idleScheduler: scheduler,
            // These tests prove bind/idle state, not accept I/O. Park until the
            // test signals stop instead of waiting for a real poll slice.
            acceptConnection: { [releaseAccept] _ in
                XCTAssertEqual(releaseAccept.wait(timeout: .now() + 2), .success)
                throw MCPSocketChannelError.closed
            },
            onAcceptFailure: onAcceptFailure
        )
    }

    private func tempMailboxesDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-worker-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    // MARK: - isAcceptListenerBound

    /// `isAcceptListenerBound` is false before `startAcceptLoop` binds the
    /// rendezvous and true after. This is the bit the MachServices wakeup seam
    /// (WorkerXPCListener) acks the shim on.
    func testAcceptListenerBoundReflectsBindState() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let mgr = try makeManager(mailboxesDir: dir, scheduler: ManualIdleScheduler().scheduler, onIdleExit: {})
        XCTAssertFalse(mgr.isAcceptListenerBound, "not bound before startAcceptLoop")

        let acceptURL = dir.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        try mgr.startAcceptLoop(acceptURL: acceptURL)
        defer {
            mgr.stopAcceptLoop()
            releaseAccept.signal()
            mgr.waitForTestAcceptLoopExit()
        }
        XCTAssertTrue(mgr.isAcceptListenerBound, "bound after startAcceptLoop")
        XCTAssertTrue(FileManager.default.fileExists(atPath: acceptURL.path),
                      "rendezvous socket file bound on disk")
    }

    // MARK: - Idle-exit: fires when the map empties

    /// With NO session ever inserted, a manager that has bound its accept loop
    /// does not fire idle-exit on its own (the timer arms only on a
    /// last-session DROP, not at startup). This guards against a spurious
    /// startup exit.
    func testIdleExitDoesNotFireWithoutASessionDrop() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let exits = ExitCounter()
        let mgr = try makeManager(mailboxesDir: dir, scheduler: clock.scheduler) { exits.hit() }
        let acceptURL = dir.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        try mgr.startAcceptLoop(acceptURL: acceptURL)
        defer {
            mgr.stopAcceptLoop()
            releaseAccept.signal()
            mgr.waitForTestAcceptLoopExit()
        }

        XCTAssertEqual(clock.scheduledDelays, [], "startup must not arm the idle timer")
        XCTAssertEqual(clock.fire(), 0)
        XCTAssertEqual(exits.count, 0)
    }

    /// A session insert followed by the LAST-session drop arms the idle timer;
    /// `onIdleExit` fires after the grace period. Driven through the production
    /// `armIdleExitLocked` via the `#if DEBUG` test seam (`testHookInsertSession`
    /// / `testHookDropSession`) — the seams reproduce the EXACT under-lock
    /// transitions `handleAcceptConnection` (insert+disarm) and `removeAndTeardown`
    /// (drop+arm-on-empty) perform, without needing the App-Group socket quartet
    /// the unit-test host cannot stand up.
    func testIdleExitFiresAfterLastSessionDrops() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let exits = ExitCounter()
        let mgr = try makeManager(mailboxesDir: dir, idleGracePeriod: 5, scheduler: clock.scheduler) { exits.hit() }

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")  // session live → no timer
        XCTAssertEqual(clock.scheduledDelays, [])
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")    // last drop → arms the grace timer

        XCTAssertEqual(clock.scheduledDelays, [5], "armed once, for the configured grace period")
        XCTAssertEqual(exits.count, 0, "must not exit before the grace period elapses")
        XCTAssertEqual(clock.fire(), 1)                     // grace period elapses
        XCTAssertEqual(exits.count, 1)
    }

    /// Dropping one session while another is still live must not arm the timer:
    /// only the LAST drop (map empty) does.
    func testIdleExitNotArmedWhileAnotherSessionRemains() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let exits = ExitCounter()
        let mgr = try makeManager(mailboxesDir: dir, scheduler: clock.scheduler) { exits.hit() }

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        mgr.testHookInsertSession(mcpUuid: "B1C2D3E4F5A6")
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")    // one session remains
        XCTAssertEqual(clock.scheduledDelays, [])
        XCTAssertEqual(clock.fire(), 0)

        mgr.testHookDropSession(mcpUuid: "B1C2D3E4F5A6")    // now the map is empty
        XCTAssertEqual(clock.scheduledDelays.count, 1)
        XCTAssertEqual(clock.fire(), 1)
        XCTAssertEqual(exits.count, 1)
    }

    /// The idle timer armed by a last-session drop is CANCELLED when a new
    /// session inserts during the grace window — the worker stays alive. The
    /// timer's grace period elapses (the fake fires it) only AFTER the insert,
    /// so a still-armed timer would exit; it must not. Dropping that session
    /// later arms a fresh timer.
    func testIdleExitCancelledByNewSessionDuringGrace() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let exits = ExitCounter()
        let mgr = try makeManager(mailboxesDir: dir, scheduler: clock.scheduler) { exits.hit() }

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")   // arms the timer
        XCTAssertEqual(clock.livePendingCount, 1)
        mgr.testHookInsertSession(mcpUuid: "B1C2D3E4F5A6") // reconnect within grace → disarm
        XCTAssertEqual(clock.livePendingCount, 0, "insert must cancel the pending timer")

        XCTAssertEqual(clock.fire(), 0, "the disarmed timer must not run")
        XCTAssertEqual(exits.count, 0)

        mgr.testHookDropSession(mcpUuid: "B1C2D3E4F5A6")   // last drop again → fresh timer
        XCTAssertEqual(clock.scheduledDelays.count, 2)
        XCTAssertEqual(clock.fire(), 1)
        XCTAssertEqual(exits.count, 1)
    }

    /// Re-arming while a timer is already pending replaces it: only the newest
    /// timer can exit, so exit fires once, not once per arm.
    func testReArmReplacesPendingTimer() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let exits = ExitCounter()
        let mgr = try makeManager(mailboxesDir: dir, scheduler: clock.scheduler) { exits.hit() }

        mgr.rearmIdleExitIfNeeded()     // empty map → arm
        mgr.rearmIdleExitIfNeeded()     // arm again → first is cancelled
        XCTAssertEqual(clock.scheduledDelays.count, 2)
        XCTAssertEqual(clock.livePendingCount, 1)
        XCTAssertEqual(clock.fire(), 1)
        XCTAssertEqual(exits.count, 1)
    }

    /// `rearmIdleExitIfNeeded()` (called when the UI window closes) is a no-op
    /// while a session is live.
    func testRearmIsNoOpWhileSessionLive() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let mgr = try makeManager(mailboxesDir: dir, scheduler: clock.scheduler) {}

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        mgr.rearmIdleExitIfNeeded()
        XCTAssertEqual(clock.scheduledDelays, [])
    }

    /// While the UI window is open (`mayIdleExit` returns false) the timer firing
    /// must NOT exit; it re-arms for another grace period. Once the window closes
    /// the next firing exits.
    func testIdleExitVetoedByOpenWindowReArmsThenExits() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let exits = ExitCounter()
        let windowOpen = OSAllocatedUnfairLock(initialState: true)
        let mgr = try makeManager(
            mailboxesDir: dir,
            scheduler: clock.scheduler,
            mayIdleExit: { !windowOpen.withLock { $0 } }
        ) { exits.hit() }

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")

        XCTAssertEqual(clock.fire(), 1, "timer ran")
        XCTAssertEqual(exits.count, 0, "window open → veto, no exit")
        XCTAssertEqual(clock.scheduledDelays.count, 2, "veto re-armed the timer")
        XCTAssertEqual(clock.livePendingCount, 1)

        XCTAssertEqual(clock.fire(), 1)
        XCTAssertEqual(exits.count, 0, "still open → vetoed again")
        XCTAssertEqual(clock.scheduledDelays.count, 3)

        windowOpen.withLock { $0 = false }                  // window closes
        XCTAssertEqual(clock.fire(), 1)
        XCTAssertEqual(exits.count, 1, "no veto → exit")
        XCTAssertEqual(clock.livePendingCount, 0, "no re-arm after exit")
    }

    /// A session that appears between a vetoed firing and the re-armed timer
    /// cancels the re-armed timer too.
    func testSessionInsertCancelsVetoReArm() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let exits = ExitCounter()
        let mgr = try makeManager(mailboxesDir: dir, scheduler: clock.scheduler, mayIdleExit: { false }) { exits.hit() }

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")
        XCTAssertEqual(clock.fire(), 1)                     // vetoed → re-armed
        mgr.testHookInsertSession(mcpUuid: "B1C2D3E4F5A6")  // reconnect
        XCTAssertEqual(clock.fire(), 0)
        XCTAssertEqual(exits.count, 0)
    }

    /// Production wiring: the DEFAULT scheduler really runs the work item on its
    /// own queue. A zero grace period makes it fire immediately; the 5 s timeout
    /// is only a hang guard on an expectation that is fulfilled right away.
    func testDefaultSchedulerFiresOnRealQueue() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let fired = expectation(description: "default scheduler ran the idle work item")
        let mgr = WorkerSessionManager(
            registry: try ToolRegistry(),
            inputBridge: CGEventBridge(),
            windowBridge: AppleScriptBridge(),
            mailboxesDir: dir,
            logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "WorkerDemandLaunch"),
            idleGracePeriod: 0,
            onIdleExit: { fired.fulfill() }
        )
        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")
        wait(for: [fired], timeout: 5)
    }

    /// A half-built session (inserted but not yet dropped) keeps the map
    /// non-empty, so NO idle timer is armed — the worker never exits out from
    /// under a settling session (plan §5 M3: the 10 s relay-accept bound keeps
    /// such a session in the map until it completes or times out).
    func testIdleExitDeferredWhileSessionLive() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let exits = ExitCounter()
        let mgr = try makeManager(mailboxesDir: dir, scheduler: clock.scheduler) { exits.hit() }

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")  // live, never dropped
        XCTAssertEqual(clock.scheduledDelays, [], "no timer is armed while a session is live")
        XCTAssertEqual(clock.fire(), 0)
        XCTAssertEqual(exits.count, 0)
    }

    // MARK: - WorkerXPCListener wake ack

    /// `wake(withReply:)` returns the injected `rendezvousIsBound()` value — the
    /// XPC ack contract the shim relies on. Tested directly against the
    /// `WorkerWakeProtocol` conformance (no launchd check-in needed; a real
    /// `machServiceName` listener requires a launchd-spawned process).
    func testWorkerXPCListenerWakeReportsRendezvousBound() {
        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "XPCWake")

        var bound = false
        let listener = WorkerXPCListener(
            machServiceName: "com.rungie.claude-in-safari.test.\(UUID().uuidString)",
            rendezvousIsBound: { bound },
            logger: logger
        )

        var first: Bool?
        listener.wake { first = $0 }
        XCTAssertEqual(first, false, "reports not-bound when rendezvous is down")

        bound = true
        var second: Bool?
        listener.wake { second = $0 }
        XCTAssertEqual(second, true, "reports bound once the rendezvous is up")
    }

    // MARK: - MCPShim demand-launch constants (plan §4 / H1)

    /// The handshake retry bound is small but >1 (it defends the idle-exit race,
    /// not a cold-launch loop) and the per-wakeup XPC timeout is bounded so a
    /// wedged Mach service cannot stall relay bring-up.
    func testShimHandshakeConstantsAreBounded() {
        XCTAssertGreaterThan(MCPShim.handshakeMaxIterations, 1,
                             "must retry the mid-handshake EOF race at least once")
        XCTAssertGreaterThanOrEqual(
            Double(MCPShim.handshakeMaxIterations),
            MCPShim.relayConnectBudget / (Double(MCPShim.transientRetryCapMicros) / 1_000_000),
            "the spin guard must not cut the deadline-bounded retry short at the backoff cap")
        XCTAssertGreaterThan(MCPShim.workerWakeupTimeout, 0,
                             "wakeup wait is bounded, not infinite")
        XCTAssertLessThanOrEqual(MCPShim.workerWakeupTimeout, 30,
                                 "wakeup wait is short; the Unix handshake is the real readiness signal")
    }

    // MARK: - Worker stops advertising readiness once idle-exit commits

    /// While `onIdleExit` is parked (production: `SweepControl.cancel()` waiting
    /// for the sweep's in-flight entry), the worker must already report
    /// bound=false on the XPC wake, refuse new connects fast, refuse admission,
    /// and the accept loop must end as a REQUESTED stop (no fatal-exit path).
    func testIdleExitCommitStopsAdvertisingReadinessWhileCancelIsParked() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let sweep = SweepControl()
        let sweepEntryParked = DispatchSemaphore(value: 0)
        let releaseSweepEntry = DispatchSemaphore(value: 0)
        let onIdleExitEntered = DispatchSemaphore(value: 0)
        let processExited = DispatchSemaphore(value: 0)
        let fatalAcceptExits = ExitCounter()
        let terminate = WorkerStartup.idleExit(cancelling: sweep, then: { processExited.signal() })
        let mgr = try makeManager(
            mailboxesDir: dir, scheduler: clock.scheduler,
            onAcceptFailure: { fatalAcceptExits.hit() }
        ) {
            onIdleExitEntered.signal()   // the commit (latch + stop) has happened
            terminate()                  // blocks in cancel() behind the parked entry
        }
        let acceptURL = dir.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        try mgr.startAcceptLoop(acceptURL: acceptURL)
        let wake = WorkerXPCListener(
            machServiceName: "com.rungie.claude-in-safari.test.\(UUID().uuidString)",
            rendezvousIsBound: { mgr.isAcceptListenerBound },
            logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "XPCWake")
        )
        func wakeReply() -> Bool? {
            var reply: Bool?
            wake.wake { reply = $0 }
            return reply
        }

        // A sweep entry is in flight, exactly what makes cancel() block.
        DispatchQueue.global().async {
            _ = sweep.runEntry {
                sweepEntryParked.signal()
                _ = releaseSweepEntry.wait(timeout: .now() + 5)
            }
        }
        XCTAssertEqual(sweepEntryParked.wait(timeout: .now() + 5), .success)
        XCTAssertEqual(wakeReply(), true, "healthy worker advertises the rendezvous")

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")      // arms the idle timer
        DispatchQueue.global().async { clock.fire() }          // commit; blocks in cancel()
        XCTAssertEqual(onIdleExitEntered.wait(timeout: .now() + 5), .success)

        // cancel() is still parked behind the sweep entry (the process is alive).
        XCTAssertEqual(processExited.wait(timeout: .now()), .timedOut)
        XCTAssertTrue(mgr.testHookIsShuttingDown)
        XCTAssertEqual(wakeReply(), false, "wake reports bound=false once shutdown commits")
        XCTAssertFalse(mgr.isAcceptListenerBound)
        XCTAssertFalse(FileManager.default.fileExists(atPath: acceptURL.path),
                       "rendezvous closed: a racing connect fails fast instead of handshaking into EOF")
        XCTAssertThrowsError(try MCPSocketClient(socketURL: acceptURL).connect())
        XCTAssertFalse(mgr.testHookInsertSession(mcpUuid: "B1C2D3E4F5A6"), "admission stays refused")

        releaseSweepEntry.signal()
        XCTAssertEqual(processExited.wait(timeout: .now() + 5), .success)
        releaseAccept.signal()
        mgr.waitForTestAcceptLoopExit()
        XCTAssertEqual(fatalAcceptExits.count, 0, "the commit's stop is requested, never the fatal accept exit")
    }

    /// The readiness bit also drops on the latch alone (a commit that has not yet
    /// closed the listener must never ack bound=true).
    func testAcceptListenerBoundIsFalseOnceShuttingDownEvenIfListenerLingers() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let mgr = try makeManager(
            mailboxesDir: dir, scheduler: clock.scheduler, onAcceptFailure: { XCTFail("not fatal") }, onIdleExit: {}
        )
        try mgr.startAcceptLoop(acceptURL: dir.appendingPathComponent(MailboxLocation.acceptSocketFileName))
        defer {
            releaseAccept.signal()
            mgr.waitForTestAcceptLoopExit()
        }
        XCTAssertTrue(mgr.isAcceptListenerBound)
        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")
        XCTAssertEqual(clock.fire(), 1)
        XCTAssertTrue(mgr.testHookIsShuttingDown)
        XCTAssertFalse(mgr.isAcceptListenerBound)
    }

    // MARK: - Shim: transient pre-ready refusals back off to the call deadline

    /// Injected clock + sleeper: sleeping advances the clock, nothing waits.
    private final class FakeClock {
        var current = Date(timeIntervalSinceReferenceDate: 1_000)
        var sleeps: [useconds_t] = []
        func now() -> Date { current }
        func sleep(_ micros: useconds_t) {
            sleeps.append(micros)
            current = current.addingTimeInterval(Double(micros) / 1_000_000)
        }
    }

    func testTransientBackoffDoublesFromHundredMillisToOneSecondCap() {
        XCTAssertEqual((1...8).map { MCPShim.transientBackoffMicros(refusal: $0) },
                       [100_000, 200_000, 400_000, 800_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000])
        XCTAssertEqual(MCPShim.transientBackoffMicros(refusal: 0), 100_000)
        XCTAssertEqual(MCPShim.transientBackoffMicros(refusal: 10_000), 1_000_000, "no shift overflow")
    }

    /// Refusals are retried with the recorded back-off and the session is
    /// established the moment the worker admits it; nothing slept for real.
    func testDriveHandshakeBacksOffThenEstablishes() {
        let fake = FakeClock()
        let deadline = fake.current.addingTimeInterval(MCPShim.relayConnectBudget)
        var attempts = 0
        let outcome = MCPShim.driveHandshake(deadline: deadline, now: fake.now, sleep: fake.sleep) { _ in
            attempts += 1
            return attempts <= 6 ? .replied(.refused) : .replied(.ready)
        }
        XCTAssertEqual(outcome, .established)
        XCTAssertEqual(attempts, 7)
        XCTAssertEqual(fake.sleeps, [100_000, 200_000, 400_000, 800_000, 1_000_000, 1_000_000])
        XCTAssertLessThan(fake.current.timeIntervalSince(deadline), 0, "established inside the call budget")
    }

    /// Endless refusals stop at the shared deadline (last pause capped to what is
    /// left, never overshooting it) and map to the transient result, not a count.
    func testDriveHandshakeStopsAtDeadlineNotAtFiveAttempts() {
        let fake = FakeClock()
        let start = fake.current
        let deadline = start.addingTimeInterval(MCPShim.relayConnectBudget)
        var attempts = 0
        let outcome = MCPShim.driveHandshake(deadline: deadline, now: fake.now, sleep: fake.sleep) { _ in
            attempts += 1
            return .replied(.refused)
        }
        XCTAssertEqual(outcome, .gaveUp(liveWorkerMisses: 0))
        XCTAssertGreaterThan(attempts, 5, "a bare attempt count no longer ends the loop")
        XCTAssertLessThanOrEqual(attempts, MCPShim.handshakeMaxIterations)
        XCTAssertEqual(Array(fake.sleeps.prefix(5)), [100_000, 200_000, 400_000, 800_000, 1_000_000])
        XCTAssertTrue(fake.sleeps.allSatisfy { $0 <= MCPShim.transientRetryCapMicros })
        let elapsed = fake.current.timeIntervalSince(start)
        XCTAssertLessThanOrEqual(elapsed, MCPShim.relayConnectBudget, "never sleeps past the deadline")
        XCTAssertGreaterThan(elapsed, MCPShim.relayConnectBudget - 2, "uses the whole budget before giving up")
    }

    func testDriveHandshakeCapsLastPauseToRemainingBudget() {
        let fake = FakeClock()
        let deadline = fake.current.addingTimeInterval(0.3)
        let outcome = MCPShim.driveHandshake(deadline: deadline, now: fake.now, sleep: fake.sleep) { _ in .replied(.refused) }
        XCTAssertEqual(outcome, .gaveUp(liveWorkerMisses: 0))
        XCTAssertEqual(fake.sleeps, [100_000], "one capped pause, then < 1 s left ends the loop")
    }

    func testDriveHandshakeSpinGuardBoundsIterations() {
        let fake = FakeClock()
        var attempts = 0
        // A clock that never advances and a no-op sleeper: only the guard stops it.
        let outcome = MCPShim.driveHandshake(
            deadline: fake.current.addingTimeInterval(1_000_000), now: fake.now, sleep: { _ in }
        ) { _ in
            attempts += 1
            return .replied(.refused)
        }
        XCTAssertEqual(outcome, .gaveUp(liveWorkerMisses: 0))
        XCTAssertEqual(attempts, MCPShim.handshakeMaxIterations)
    }

    /// A live worker that is not accepting still ends as `.workerNotAccepting`'s
    /// input (3 misses, 1 s back-offs), independent of interleaved refusals.
    func testDriveHandshakeLiveWorkerMissesStillEndAtThree() {
        let fake = FakeClock()
        let deadline = fake.current.addingTimeInterval(MCPShim.relayConnectBudget)
        var script: [MCPShim.HandshakeAttempt] = [.acceptMiss, .replied(.refused), .replied(.timedOut), .acceptMiss, .replied(.ready)]
        let outcome = MCPShim.driveHandshake(deadline: deadline, now: fake.now, sleep: fake.sleep) { _ in script.removeFirst() }
        XCTAssertEqual(outcome, .gaveUp(liveWorkerMisses: 3))
        XCTAssertEqual(fake.sleeps, [1_000_000, 100_000, 1_000_000], "no pause after the miss that ends the loop")
        XCTAssertEqual(script, [.replied(.ready)], "stopped before attempting again")
    }

    /// The heal/needs-approval verdicts bypass every back-off.
    func testDriveHandshakeFinishedResultPassesThroughUnchanged() {
        let fake = FakeClock()
        let deadline = fake.current.addingTimeInterval(MCPShim.relayConnectBudget)
        let outcome = MCPShim.driveHandshake(deadline: deadline, now: fake.now, sleep: fake.sleep) { _ in
            .finished(.needsApproval)
        }
        XCTAssertEqual(outcome, .finished(.needsApproval))
        XCTAssertEqual(fake.sleeps, [])
    }

    // MARK: - Shim vs. a worker that is shutting down / a sweep holding the flock

    /// The old worker has committed to idle-exit and is parked in cancel(): the
    /// real admission latch refuses every handshake. The shim backs off through
    /// several refusals; once the old worker is released and launchd's relaunch
    /// (a fresh manager) admits the uuid, the session is established inside the
    /// call budget.
    func testSessionEstablishedAfterShutdownRefusalsOnceWorkerIsRelaunched() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = ManualIdleScheduler()
        let releaseExit = DispatchSemaphore(value: 0)
        let committed = DispatchSemaphore(value: 0)
        let oldWorker = try makeManager(mailboxesDir: dir, scheduler: clock.scheduler) {
            committed.signal()
            _ = releaseExit.wait(timeout: .now() + 5)   // cancel() parked
        }
        oldWorker.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        oldWorker.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")
        DispatchQueue.global().async { clock.fire() }
        XCTAssertEqual(committed.wait(timeout: .now() + 5), .success)

        var relaunched: WorkerSessionManager?
        let fake = FakeClock()
        let start = fake.current
        let deadline = start.addingTimeInterval(MCPShim.relayConnectBudget)
        var refusals = 0
        let outcome = MCPShim.driveHandshake(
            deadline: deadline, now: fake.now,
            sleep: { micros in
                fake.sleep(micros)
                if fake.sleeps.count == 4 {          // cancel() finishes; launchd relaunches
                    releaseExit.signal()
                    relaunched = try? self.makeManager(mailboxesDir: dir, scheduler: ManualIdleScheduler().scheduler) {}
                }
            }
        ) { _ in
            let admitted = (relaunched ?? oldWorker).testHookInsertSession(mcpUuid: "C1D2E3F4A5B6")
            if !admitted { refusals += 1 }
            return admitted ? .replied(.ready) : .replied(.refused)
        }
        XCTAssertEqual(outcome, .established)
        XCTAssertEqual(refusals, 4, "the old worker refused every handshake while cancel() was parked")
        XCTAssertEqual(fake.sleeps, [100_000, 200_000, 400_000, 800_000])
        XCTAssertLessThan(fake.current.timeIntervalSince(start), MCPShim.relayConnectBudget)
        XCTAssertEqual(relaunched?.testHookSessionCount, 1)
    }

    /// A sweep holds the reused uuid's sidecar flock, so the worker's real
    /// listener bind reports addressInUse and the handshake is refused. The
    /// shim keeps backing off while the flock is parked; once it is released the
    /// real bind succeeds and the session is established inside the budget.
    func testSessionEstablishedOnceSweepReleasesParkedSidecarFlock() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let sockURL = dir.appendingPathComponent("C1D2E3F4A5B6.mcp.sock")
        guard case .locked(let sweepFd) = SocketLockFile.openLocked(path: sockURL.path + ".lock") else {
            return XCTFail("could not take the sidecar flock the sweep would hold")
        }
        var sweepFdOpen = true
        defer { if sweepFdOpen { Darwin.close(sweepFd) } }

        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "WorkerDemandLaunch")
        var listener: MCPSocketListener?
        defer { listener?.stop() }
        let fake = FakeClock()
        let start = fake.current
        var refusals = 0
        let outcome = MCPShim.driveHandshake(
            deadline: start.addingTimeInterval(MCPShim.relayConnectBudget), now: fake.now,
            sleep: { micros in
                fake.sleep(micros)
                if fake.sleeps.count == 3 {          // the sweep's in-flight entry finishes
                    Darwin.close(sweepFd)
                    sweepFdOpen = false
                }
            }
        ) { _ in
            let candidate = MCPSocketListener(socketURL: sockURL, logger: logger)
            do {
                try candidate.start(backlog: 1)
                listener = candidate
                return .replied(.ready)
            } catch MCPSocketChannelError.addressInUse {
                refusals += 1
                return .replied(.refused)
            } catch {
                return .finished(.transientRecovering)
            }
        }
        XCTAssertEqual(outcome, .established)
        XCTAssertEqual(refusals, 3, "refused while the sweep held the flock")
        XCTAssertEqual(fake.sleeps, [100_000, 200_000, 400_000])
        XCTAssertLessThan(fake.current.timeIntervalSince(start), MCPShim.relayConnectBudget)
    }

}
