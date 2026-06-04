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

    // MARK: - Heal sequence: unregister THEN register

    func testHealCallsUnregisterThenRegister() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let control = FakeControl()
        // statusBeforeHeal must NOT be .enabled, or the M1 loser-idempotency
        // check fires immediately after the flock and no unregister+register runs.
        control.statusBeforeHeal = .requiresApproval
        control.statusAfterRegister = .enabled

        let outcome = WorkerService.healWedgedJob(
            control: control,
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate
        )

        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"],
                       "heal must unregister THEN register (a bare register would not re-submit)")
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "post-status .enabled ⇒ re-submitted + enabled")
    }

    func testHealReturnsNeedsApprovalWhenPostStatusNotEnabled() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let control = FakeControl()
        control.statusBeforeHeal = .requiresApproval
        control.statusAfterRegister = .requiresApproval

        let outcome = WorkerService.healWedgedJob(
            control: control,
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
        control.statusBeforeHeal = .requiresApproval
        control.registerError = DummyError()
        control.statusAfterRegister = .enabled

        let outcome = WorkerService.healWedgedJob(
            control: control,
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
        control.statusBeforeHeal = .requiresApproval
        // Runner that reports overrun on the FIRST (unregister) call.
        var callIndex = 0
        let runner: (TimeInterval, @escaping () -> Void) -> Bool = { _, _ in
            defer { callIndex += 1 }
            return callIndex != 0  // first call "times out"
        }

        let outcome = WorkerService.healWedgedJob(
            control: control,
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runner
        )
        XCTAssertEqual(outcome, .failed, "an smd-call timeout ⇒ transient .failed")
    }

    // MARK: - M1: Loser idempotency under flock

    func testHealLosersSkipResubmitWhenStatusAlreadyEnabled() throws {
        // After the flock is acquired, if status is already .enabled (the winner
        // already completed its unregister+register), the loser must NOT run its
        // own unregister+register.
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }

        // Control starts as .enabled (simulating post-winner state).
        let control = FakeControl()
        control.statusBeforeHeal = .enabled
        control.statusAfterRegister = .enabled

        let outcome = WorkerService.healWedgedJob(
            control: control,
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate
        )
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "loser sees .enabled after acquiring flock → returns .resubmittedEnabled")
        XCTAssertTrue(control.callsSnapshot.isEmpty,
                      "loser must NOT call unregister or register")
    }

    // MARK: - Heal NEVER opens System Settings

    func testHealNeverOpensLoginItems() throws {
        // `healWedgedJob` must NOT open System Settings even when post-status is
        // `.requiresApproval`. `openLoginItemsRateLimited` writes the popup
        // marker as its first side-effect, so the marker's absence/unchanged
        // state after a heal is the observable proxy that the heal did not call
        // the popup path. (The structural guarantee is that the heal code has no
        // `openSystemSettingsLoginItems` / `openLoginItemsRateLimited` call at
        // all; this asserts the observable consequence of that.)
        // S4: use an injected temp container so this is fully isolated.
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let markerURL = container.appendingPathComponent(WorkerService.popupMarkerFileName)

        let control = FakeControl()
        // statusBeforeHeal must NOT be .enabled, or the M1 loser-idempotency
        // check fires and returns .resubmittedEnabled without ever running
        // the unregister+register that would then leave statusAfterRegister.
        control.statusBeforeHeal = .requiresApproval
        control.statusAfterRegister = .requiresApproval

        let outcome = WorkerService.healWedgedJob(
            control: control,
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

    // MARK: - Flock serialization (two callers ⇒ one re-submit, loser is idempotent)

    /// M1: The flock winner runs unregister+register; the loser acquires the
    /// flock AFTER the winner finishes and must see `.enabled` (post-heal
    /// status), so it SKIPS its own unregister+register entirely. Total
    /// unregister/register calls across BOTH callers = exactly one pair.
    ///
    /// S5: We prove mutual exclusion with a shared interleave trace — if the
    /// two sequences ever ran concurrently, the "winner-register" event would
    /// be observed AFTER "loser-unregister", which is the bootout hazard M1
    /// fixes. We assert no such interleaving occurs.
    func testHealFlockSerializesConcurrentCallers() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }

        // Shared interleave trace: both controls append to this (under lock).
        let trace = NSMutableArray()
        let traceLock = NSLock()

        // SharedState: reference type so both controls share the same status.
        // Starts .requiresApproval so the winner proceeds past the M1 check.
        // After the winner calls register(), it flips to .enabled, so the loser
        // — which acquires the flock AFTER — sees .enabled and skips entirely.
        final class SharedState: @unchecked Sendable {
            private let lock = NSLock()
            private var didRegister = false
            var status: SMAppService.Status {
                lock.withLock { didRegister ? .enabled : .requiresApproval }
            }
            func markRegistered() { lock.withLock { didRegister = true } }
        }
        let state = SharedState()

        // A per-caller FakeControl that shares state and appends to the trace.
        final class SharedFakeControl: SMAppServiceControlling, @unchecked Sendable {
            let state: SharedState
            let trace: NSMutableArray
            let traceLock: NSLock
            var callDelay: TimeInterval = 0.1

            init(state: SharedState, trace: NSMutableArray, traceLock: NSLock) {
                self.state = state
                self.trace = trace
                self.traceLock = traceLock
            }
            var status: SMAppService.Status { state.status }
            func unregister() throws {
                Thread.sleep(forTimeInterval: callDelay)
                traceLock.withLock { trace.add("unregister") }
            }
            func register() throws {
                Thread.sleep(forTimeInterval: callDelay)
                state.markRegistered()  // flip shared status to .enabled
                traceLock.withLock { trace.add("register") }
            }
        }

        let controlA = SharedFakeControl(state: state, trace: trace, traceLock: traceLock)
        let controlB = SharedFakeControl(state: state, trace: trace, traceLock: traceLock)

        let group = DispatchGroup()
        var outcomes: [WorkerHealOutcome] = []
        let outcomesLock = NSLock()

        for control in [controlA, controlB] {
            group.enter()
            DispatchQueue.global().async {
                let outcome = WorkerService.healWedgedJob(
                    control: control,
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
                      "both callers return .resubmittedEnabled (winner completed, loser idempotent)")

        // Total calls across both controls = exactly ONE unregister + ONE register.
        // The loser sees .enabled under the flock and does NOT add to the trace.
        let traceSnapshot = trace.compactMap { $0 as? String }
        XCTAssertEqual(traceSnapshot, ["unregister", "register"],
                       "M1: loser must NOT run its own unregister+register; total trace must be exactly one pair")

        // S5: no interleaving — if more than 2 events appear, a second pair ran.
        XCTAssertEqual(traceSnapshot.count, 2,
                       "S5: mutual exclusion — exactly one re-submit pair across both callers")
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
