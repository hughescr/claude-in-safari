import XCTest
import Darwin
import ServiceManagement
import os.log
@testable import ClaudeSafariConnector

/// Post-sleep "enabled-but-unloaded" worker self-heal tests (fix §1–§8).
///
/// Covers:
///   - `WorkerService.healWedgedJob` via the injectable `SMAppServiceControlling`
///     seam: it calls `unregister()` then `register()`; maps post-status to the
///     right `WorkerHealOutcome`; NEVER opens System Settings; bounds each `smd`
///     call; and serializes concurrent callers behind the heal flock (one
///     re-submit, the loser blocks).
///   - The heal-lock / popup-marker URLs resolve under the App Group and the
///     heal refuses any `$TMPDIR` fallback (nil container ⇒ `.failed`).
///   - The Login Items popup rate-limit (§5): N callers ⇒ at most one open.
///   - The wedge predicate, error-text selection, budget bound and
///     `wakeInvalidationLogLevel` pure helper that live on `MCPShim`.
///
/// These tests inject the SMAppService seam so they never touch real launchd —
/// `SMAppService`'s methods talk to `smd`, which never answers for the
/// unregistered, ad-hoc-signed `${TMPDIR}` test bundle (mirrors the
/// `WorkerDemandLaunchTests` rationale for never calling `exit(0)`).
final class WorkerSelfHealTests: XCTestCase {

    // MARK: - Fake SMAppService control seam

    /// Records the unregister/register call order and vends a scripted status.
    /// `statusAfterRegister` lets a test model "re-submit succeeded → .enabled"
    /// vs "re-submitted but still needs approval".
    final class FakeControl: SMAppServiceControlling, @unchecked Sendable {
        private let lock = NSLock()
        private(set) var calls: [String] = []
        var statusBeforeHeal: SMAppService.Status = .enabled
        var statusAfterRegister: SMAppService.Status = .enabled
        var unregisterError: Error?
        var registerError: Error?
        /// Optional artificial delay (seconds) inside each smd call, to exercise
        /// the per-call timeout bound and flock serialization.
        var callDelay: TimeInterval = 0

        private var didRegister = false

        var status: SMAppService.Status {
            lock.withLock { didRegister ? statusAfterRegister : statusBeforeHeal }
        }

        func unregister() throws {
            if callDelay > 0 { Thread.sleep(forTimeInterval: callDelay) }
            lock.withLock { calls.append("unregister") }
            if let unregisterError { throw unregisterError }
        }

        func register() throws {
            if callDelay > 0 { Thread.sleep(forTimeInterval: callDelay) }
            lock.withLock {
                calls.append("register")
                didRegister = true
            }
            if let registerError { throw registerError }
        }

        var callsSnapshot: [String] { lock.withLock { calls } }
    }

    private struct DummyError: Error {}

    /// Per-test isolated App-Group-style container so the heal flock + popup
    /// marker have a real on-disk directory without colliding across tests.
    /// (The real heal resolves the App-Group container; here we drive the
    /// flock/marker logic directly against a temp dir via the URL helpers that
    /// the production code resolves the same way.)
    private func tempContainerDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-selfheal-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    // Always-succeeds bounded-runner so the heal-sequence tests are deterministic.
    private let runImmediate: (TimeInterval, @escaping () -> Void) -> Bool = { _, body in
        body(); return true
    }

    // MARK: - Heal sequence: probeWake .invalidated → unregister THEN register

    /// CRITICAL REGRESSION TEST: the genuine single-shim post-sleep wedge.
    /// SMAppService.status == .enabled AND probeWake() == .invalidated (Mach port
    /// absent) ⇒ heal MUST call unregister()+register(). This test would have
    /// caught the M1 bug where the old status-based check skipped the heal.
    func testHealRunsWhenProbeInvalidated() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let control = FakeControl()
        control.statusAfterRegister = .enabled

        // probeWake returns .invalidated = Mach port absent = wedge confirmed.
        // The heal MUST proceed with unregister()+register() regardless of
        // control.status (which also reads .enabled — that is the wedge state).
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate
        )

        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"],
                       "wedge (probe=.invalidated): heal MUST unregister THEN register")
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "post-status .enabled ⇒ re-submitted + enabled")
    }

    func testHealCallsUnregisterThenRegister() throws {
        // Alias of the regression test for clarity; also verifies the sequence.
        try testHealRunsWhenProbeInvalidated()
    }

    func testHealReturnsNeedsApprovalWhenPostStatusNotEnabled() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let control = FakeControl()
        control.statusAfterRegister = .requiresApproval

        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate
        )

        XCTAssertEqual(outcome, .resubmittedNeedsApproval(.requiresApproval))
    }

    func testHealSwallowsBenignRegisterError() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        // kSMErrorAlreadyRegistered-style benign error: the job is re-submitted
        // regardless, so the heal still confirms via the post-status read.
        let control = FakeControl()
        control.registerError = DummyError()
        control.statusAfterRegister = .enabled

        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate
        )

        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"])
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "a benign register() error is swallowed; status confirms success")
    }

    func testHealReturnsFailedWhenSmdCallTimesOut() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let control = FakeControl()
        // Runner that reports overrun on the FIRST (unregister) call.
        var callIndex = 0
        let runner: (TimeInterval, @escaping () -> Void) -> Bool = { _, _ in
            defer { callIndex += 1 }
            return callIndex != 0  // first call "times out"
        }

        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runner
        )
        XCTAssertEqual(outcome, .failed, "an smd-call timeout ⇒ transient .failed")
    }

    // MARK: - M1: Loser idempotency — port-probe based, NOT status-based

    /// TRUE LOSER CASE: probeWake returns .replied (winner already re-armed the
    /// port) ⇒ healWedgedJob SKIPS unregister/register and returns
    /// .resubmittedEnabled. SMAppService.status is irrelevant here — the only
    /// correct signal is Mach-port reachability.
    func testHealLosersSkipResubmitWhenProbeReplied() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }

        let control = FakeControl()
        // probeWake returns .replied = port is now reachable = winner healed.
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .replied },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate
        )
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "loser: probe=.replied → port reachable → skip heal, return .resubmittedEnabled")
        XCTAssertTrue(control.callsSnapshot.isEmpty,
                      "loser must NOT call unregister or register (probe=.replied)")
    }

    func testHealLosersSkipResubmitWhenProbeTimedOut() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }

        let control = FakeControl()
        // probeWake returns .timedOut = port is registered/reachable (inconclusive
        // but conservative: treat as "port may be present", skip to avoid bootout).
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .timedOut },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate
        )
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "loser: probe=.timedOut → treat as port reachable → skip heal")
        XCTAssertTrue(control.callsSnapshot.isEmpty,
                      "loser must NOT call unregister or register (probe=.timedOut)")
    }

    // MARK: - Heal NEVER opens System Settings

    func testHealNeverOpensLoginItems() throws {
        // `healWedgedJob` must NOT open System Settings even when post-status is
        // `.requiresApproval`. `openLoginItemsRateLimited` writes the popup
        // marker as its first side-effect, so the marker's absence/unchanged
        // state after a heal is the observable proxy that the heal did not call
        // the popup path.
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let markerURL = container.appendingPathComponent(WorkerService.popupMarkerFileName)

        let control = FakeControl()
        control.statusAfterRegister = .requiresApproval

        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate
        )
        XCTAssertEqual(outcome, .resubmittedNeedsApproval(.requiresApproval))
        XCTAssertFalse(FileManager.default.fileExists(atPath: markerURL.path),
                       "heal must NOT open Login Items (no popup marker written)")
    }

    // MARK: - One attempt per detection is enforced by the SHIM, not the heal

    // (The "one heal attempt per wedge detection per shim process" guard lives in
    //  MCPShim via `healAttempted`; `healWedgedJob` itself is callable repeatedly.
    //  The shim-level guard is covered indirectly by the constant/bounds tests
    //  below since the heal entry point is process-global-safe by flock.)

    // MARK: - Flock serialization: winner probes .invalidated → heals; loser probes .replied → skips

    /// Winner probes the Mach port as absent (.invalidated) → runs
    /// unregister()+register() (the actual heal). Loser blocks on flock,
    /// then probes the now-armed port → gets .replied → skips. Total
    /// unregister/register calls across BOTH callers = exactly one pair.
    ///
    /// S5: Shared interleave trace proves mutual exclusion: if a second pair
    /// ran, the trace would contain 4 events, not 2.
    func testHealFlockSerializesConcurrentCallers() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }

        // Shared interleave trace: both controls append to this (under lock).
        let trace = NSMutableArray()
        let traceLock = NSLock()

        // SharedPortState: reference type. Starts "absent" (probe returns
        // .invalidated). After the winner calls register(), flips to "present"
        // (probe returns .replied) so the loser skips via the probe-based check.
        final class SharedPortState: @unchecked Sendable {
            private let lock = NSLock()
            private var portArmed = false
            func probe() -> MCPShim.WakeOutcome {
                lock.withLock { portArmed ? .replied : .invalidated }
            }
            func arm() { lock.withLock { portArmed = true } }
        }
        let portState = SharedPortState()

        // A per-caller FakeControl that records in the shared trace.
        // register() arms the shared port so the loser's probe returns .replied.
        final class SharedFakeControl: SMAppServiceControlling, @unchecked Sendable {
            let portState: SharedPortState
            let trace: NSMutableArray
            let traceLock: NSLock
            var callDelay: TimeInterval = 0.1

            init(portState: SharedPortState, trace: NSMutableArray, traceLock: NSLock) {
                self.portState = portState
                self.trace = trace
                self.traceLock = traceLock
            }
            var status: SMAppService.Status { .enabled }  // always .enabled (the wedge)
            func unregister() throws {
                Thread.sleep(forTimeInterval: callDelay)
                traceLock.withLock { trace.add("unregister") }
            }
            func register() throws {
                Thread.sleep(forTimeInterval: callDelay)
                portState.arm()  // port now reachable for the loser's probe
                traceLock.withLock { trace.add("register") }
            }
        }

        let controlA = SharedFakeControl(portState: portState, trace: trace, traceLock: traceLock)
        let controlB = SharedFakeControl(portState: portState, trace: trace, traceLock: traceLock)

        let group = DispatchGroup()
        var outcomes: [WorkerHealOutcome] = []
        let outcomesLock = NSLock()

        for control in [controlA, controlB] {
            group.enter()
            let capturedControl = control
            DispatchQueue.global().async {
                let outcome = WorkerService.healWedgedJob(
                    control: capturedControl,
                    probeWake: { portState.probe() },
                    resolveMailboxesDir: { _ in container },
                    runWithTimeout: WorkerService.runBoundedOnUtilityQueue
                )
                outcomesLock.withLock { outcomes.append(outcome) }
                group.leave()
            }
        }
        let finished = group.wait(timeout: .now() + 10)
        XCTAssertEqual(finished, .success, "both heals completed within budget")

        // Exactly two outcomes, both .resubmittedEnabled.
        XCTAssertEqual(outcomes.count, 2)
        XCTAssertTrue(outcomes.allSatisfy { $0 == .resubmittedEnabled },
                      "both callers return .resubmittedEnabled (winner healed, loser skipped via probe)")

        // Total calls = exactly ONE unregister + ONE register.
        // The loser's probe returns .replied → skip → no trace events added.
        let traceSnapshot = trace.compactMap { $0 as? String }
        XCTAssertEqual(traceSnapshot, ["unregister", "register"],
                       "M1/S5: loser must NOT add to trace; exactly one re-submit pair across both callers")
    }

    // MARK: - App-Group hard-gate (refuse $TMPDIR)

    func testHealRefusesWhenContainerUnavailable() throws {
        // A nil App-Group container ⇒ the heal hard-gates to .failed and NEVER
        // falls back to $TMPDIR (mirrors App.swift:441-447). Driven via the
        // injectable resolver because on a unit-test host
        // `containerURL(forSecurityApplicationGroupIdentifier:)` constructs a
        // path even for unentitled group ids (so a fabricated id is NOT nil).
        let control = FakeControl()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            resolveMailboxesDir: { _ in nil },
            runWithTimeout: runImmediate
        )
        XCTAssertEqual(outcome, .failed,
                       "nil App-Group container ⇒ refuse; never a $TMPDIR fallback")
        XCTAssertTrue(control.callsSnapshot.isEmpty,
                      "no smd calls when the container hard-gate fails")
    }

    func testHealLockResolvesUnderAppGroupContainer() throws {
        // The heal-lock URL must resolve under the real App-Group container.
        let dir = MailboxLocation.mailboxesDir(appGroupId: AppConstants.appGroupId)
        guard let dir else {
            throw XCTSkip("App-Group container unavailable in this test host")
        }
        let lockURL = dir.appendingPathComponent(WorkerService.healLockFileName)
        XCTAssertTrue(lockURL.path.contains("group.com.rungie.claude-in-safari"),
                      "heal lock lives in the App-Group container, not $TMPDIR")
        XCTAssertFalse(lockURL.path.contains(FileManager.default.temporaryDirectory.path),
                       "heal lock must NOT resolve under \\$TMPDIR")
    }

    // MARK: - Login Items popup rate-limit (§5) — S4: injected per-test temp container

    func testPopupRateLimitAllowsFirstAndSuppressesWithinWindow() throws {
        // S4: drive against an injected temp container so this test is isolated
        // from the real App-Group container and from other concurrent test runs.
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }

        let base = Date(timeIntervalSince1970: 1_000_000)
        // First call within a fresh window ⇒ allowed.
        XCTAssertTrue(
            WorkerService.shouldOpenLoginItemsNow(
                resolveMailboxesDir: { _ in container }, now: { base }),
            "first popup is allowed")
        // A second call 1 s later ⇒ within the rate-limit window ⇒ suppressed.
        XCTAssertFalse(
            WorkerService.shouldOpenLoginItemsNow(
                resolveMailboxesDir: { _ in container }, now: { base.addingTimeInterval(1) }),
            "a popup within the rate-limit window is suppressed")
        // A call well past the window ⇒ allowed again.
        XCTAssertTrue(
            WorkerService.shouldOpenLoginItemsNow(
                resolveMailboxesDir: { _ in container },
                now: { base.addingTimeInterval(WorkerService.popupRateLimitInterval + 1) }),
            "after the window elapses, a popup is allowed again")
    }

    func testPopupRateLimitConcurrentCohortOpensAtMostOnce() throws {
        // S4: per-test temp container.
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }

        let base = Date(timeIntervalSince1970: 2_000_000)
        let allowedCount = NSMutableArray()  // append a marker per allow
        let lock = NSLock()
        let group = DispatchGroup()
        for _ in 0..<8 {
            group.enter()
            DispatchQueue.global().async {
                if WorkerService.shouldOpenLoginItemsNow(
                    resolveMailboxesDir: { _ in container }, now: { base }) {
                    lock.withLock { allowedCount.add(true) }
                }
                group.leave()
            }
        }
        XCTAssertEqual(group.wait(timeout: .now() + 10), .success)
        XCTAssertEqual(allowedCount.count, 1,
                       "a concurrent cohort at the same instant opens Login Items at most once")
    }

    // MARK: - flock helper hardening

    func testAcquireFlockRefusesSymlinkPath() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let target = container.appendingPathComponent("real.lock")
        FileManager.default.createFile(atPath: target.path, contents: Data())
        let link = container.appendingPathComponent("evil.lock")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: target)

        XCTAssertNil(WorkerService.acquireBlockingFlock(at: link.path),
                     "a symlink at the lock path is refused (attack tell)")
    }

    func testAcquireAndReleaseFlockRoundTrips() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let lockPath = container.appendingPathComponent("rt.lock").path
        let fd = WorkerService.acquireBlockingFlock(at: lockPath)
        XCTAssertNotNil(fd, "acquires a fresh lock")
        if let fd { WorkerService.releaseFlock(fd) }
        // After release, a second acquire succeeds immediately.
        let fd2 = WorkerService.acquireBlockingFlock(at: lockPath)
        XCTAssertNotNil(fd2, "lock is re-acquirable after release")
        if let fd2 { WorkerService.releaseFlock(fd2) }
    }

    // MARK: - MCPShim error-text selection (§6)

    func testWorkerUnavailableMessageTransientText() {
        let msg = MCPShim.workerUnavailableMessage(for: .transientRecovering)
        XCTAssertTrue(msg.contains("re-submitting"),
                      "transient text asks the client to retry the request")
        XCTAssertTrue(msg.lowercased().contains("sleep"),
                      "transient text names the likely cause (sleep)")
    }

    func testWorkerUnavailableMessageNeedsApprovalText() {
        let msg = MCPShim.workerUnavailableMessage(for: .needsApproval)
        XCTAssertTrue(msg.contains("Login Items"),
                      "needs-approval text points the user at Login Items")
        XCTAssertTrue(msg.contains("Allow in Background"))
    }

    func testWorkerUnavailableMessageDiffersByOutcome() {
        XCTAssertNotEqual(
            MCPShim.workerUnavailableMessage(for: .transientRecovering),
            MCPShim.workerUnavailableMessage(for: .needsApproval),
            "the two failure modes get distinct, mode-appropriate texts")
    }

    // MARK: - MCPShim budget / window constants (M2/M3)

    func testAcceptWindowConstantsArePhased() {
        // M3: acceptGenerousAttempts replaces the old short probe. It must be
        // >= acceptRecoverAttempts (both are generous windows; generous primary
        // is at least as large as the post-heal recover).
        XCTAssertGreaterThan(MCPShim.acceptGenerousAttempts, 0)
        XCTAssertGreaterThan(MCPShim.acceptRecoverAttempts, 0)
        XCTAssertGreaterThanOrEqual(MCPShim.acceptGenerousAttempts, MCPShim.acceptRecoverAttempts,
                                    "primary generous window must be at least as large as the post-heal recover window")
        XCTAssertEqual(MCPShim.acceptBackoffTickMicros, 100_000, "100 ms tick")

        // M2: True worst-case budget (corrected to include 2×smdCallTimeout):
        //   generous window + 2×smdCallTimeout (unregister+register inside heal)
        //   + workerWakeupTimeout (re-wake) + recover window.
        // This must sit under the 60 s MCP tool-call timeout (MCP_TOOL_TIMEOUT).
        // The connector's own requestTimeout (30 s) is NOT the binding constraint
        // here — the shim aims to emit a within-budget transient error so the
        // client's NEXT request succeeds (the two-request recovery contract).
        let generousSecs = Double(MCPShim.acceptGenerousAttempts) * Double(MCPShim.acceptBackoffTickMicros) / 1_000_000
        let recoverSecs = Double(MCPShim.acceptRecoverAttempts) * Double(MCPShim.acceptBackoffTickMicros) / 1_000_000
        let wakeCeiling = MCPShim.workerWakeupTimeout
        let smdBound = WorkerService.smdCallTimeout * 2  // unregister + register
        // generous window + 2×smdCallTimeout + re-wake + recover window.
        let worstCase = generousSecs + smdBound + wakeCeiling + recoverSecs
        XCTAssertLessThanOrEqual(worstCase, 60.0,
                                 "phased budget stays under the 60 s MCP tool-call timeout (worst case ≈ \(worstCase) s)")
    }

    // MARK: - N4: wakeInvalidationLogLevel pure helper

    func testWakeInvalidationLogLevelRepliedIsInfo() {
        let (isError, _) = MCPShim.wakeInvalidationLogLevel(replied: true, deliberateInvalidate: false)
        XCTAssertFalse(isError, "replied=true → normal teardown → info (not error)")
    }

    func testWakeInvalidationLogLevelDeliberateIsInfo() {
        let (isError, _) = MCPShim.wakeInvalidationLogLevel(replied: false, deliberateInvalidate: true)
        XCTAssertFalse(isError, "deliberateInvalidate=true → normal teardown → info (not error)")
    }

    func testWakeInvalidationLogLevelSpontaneousIsError() {
        let (isError, msg) = MCPShim.wakeInvalidationLogLevel(replied: false, deliberateInvalidate: false)
        XCTAssertTrue(isError, "neither replied nor deliberate → true unsolicited invalidation → error")
        XCTAssertTrue(msg.contains("INVALIDATED"), "error message identifies the unsolicited invalidation")
    }

    // MARK: - WorkerHealOutcome equality

    func testHealOutcomeEquatable() {
        XCTAssertEqual(WorkerHealOutcome.resubmittedEnabled, .resubmittedEnabled)
        XCTAssertEqual(WorkerHealOutcome.failed, .failed)
        XCTAssertEqual(WorkerHealOutcome.resubmittedNeedsApproval(.notFound),
                       .resubmittedNeedsApproval(.notFound))
        XCTAssertNotEqual(WorkerHealOutcome.resubmittedNeedsApproval(.notFound),
                          .resubmittedNeedsApproval(.requiresApproval))
    }
}

// MARK: - NSLock convenience (test-local; mirrors the production extension)

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock(); defer { unlock() }; return body()
    }
}
