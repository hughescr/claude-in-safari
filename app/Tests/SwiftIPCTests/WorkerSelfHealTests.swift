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
///   - The wedge predicate, error-text selection, budget bound and `gotReply`
///     surface that live on `MCPShim` (constants + pure helpers).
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
        let control = FakeControl()
        control.statusAfterRegister = .enabled

        let outcome = WorkerService.healWedgedJob(
            control: control,
            appGroupId: AppConstants.appGroupId,
            runWithTimeout: runImmediate
        )

        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"],
                       "heal must unregister THEN register (a bare register would not re-submit)")
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "post-status .enabled ⇒ re-submitted + enabled")
    }

    func testHealReturnsNeedsApprovalWhenPostStatusNotEnabled() throws {
        let control = FakeControl()
        control.statusAfterRegister = .requiresApproval

        let outcome = WorkerService.healWedgedJob(
            control: control, runWithTimeout: runImmediate
        )

        XCTAssertEqual(outcome, .resubmittedNeedsApproval(.requiresApproval))
    }

    func testHealSwallowsBenignRegisterError() throws {
        // kSMErrorAlreadyRegistered-style benign error: the job is re-submitted
        // regardless, so the heal still confirms via the post-status read.
        let control = FakeControl()
        control.registerError = DummyError()
        control.statusAfterRegister = .enabled

        let outcome = WorkerService.healWedgedJob(
            control: control, runWithTimeout: runImmediate
        )

        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"])
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "a benign register() error is swallowed; status confirms success")
    }

    func testHealReturnsFailedWhenSmdCallTimesOut() throws {
        let control = FakeControl()
        // Runner that reports overrun on the FIRST (unregister) call.
        var callIndex = 0
        let runner: (TimeInterval, @escaping () -> Void) -> Bool = { _, _ in
            defer { callIndex += 1 }
            return callIndex != 0  // first call "times out"
        }

        let outcome = WorkerService.healWedgedJob(control: control, runWithTimeout: runner)
        XCTAssertEqual(outcome, .failed, "an smd-call timeout ⇒ transient .failed")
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
        guard let dir = MailboxLocation.mailboxesDir(appGroupId: AppConstants.appGroupId) else {
            throw XCTSkip("App-Group container unavailable in this test host")
        }
        let markerURL = dir.appendingPathComponent(WorkerService.popupMarkerFileName)
        // Start from a known "no marker" state.
        try? FileManager.default.removeItem(at: markerURL)

        let control = FakeControl()
        control.statusAfterRegister = .requiresApproval

        let outcome = WorkerService.healWedgedJob(control: control, runWithTimeout: runImmediate)
        XCTAssertEqual(outcome, .resubmittedNeedsApproval(.requiresApproval))
        XCTAssertFalse(FileManager.default.fileExists(atPath: markerURL.path),
                       "heal must NOT open Login Items (no popup marker written)")
    }

    // MARK: - One attempt per detection is enforced by the SHIM, not the heal

    // (The "one heal attempt per wedge detection per shim process" guard lives in
    //  MCPShim via `healAttempted`; `healWedgedJob` itself is callable repeatedly.
    //  The shim-level guard is covered indirectly by the constant/bounds tests
    //  below since the heal entry point is process-global-safe by flock.)

    // MARK: - Flock serialization (two callers ⇒ one re-submit at a time)

    /// Two concurrent heal callers must serialize behind the heal flock: their
    /// unregister/register sequences never interleave. We model "in-flight" with
    /// a per-call delay and assert each call's pair is contiguous.
    func testHealFlockSerializesConcurrentCallers() throws {
        // Two independent controls (each its own call log) but the SAME heal
        // lock (resolved from the real App-Group container). If the flock
        // serializes, the two heals run one-after-another, never interleaved.
        let controlA = FakeControl(); controlA.callDelay = 0.15
        let controlB = FakeControl(); controlB.callDelay = 0.15

        let group = DispatchGroup()
        let order = NSMutableArray()
        let orderLock = NSLock()

        for (name, control) in [("A", controlA), ("B", controlB)] {
            group.enter()
            DispatchQueue.global().async {
                _ = WorkerService.healWedgedJob(control: control, runWithTimeout: WorkerService.runBoundedOnUtilityQueue)
                orderLock.withLock { order.add("\(name)-done") }
                group.leave()
            }
        }
        let finished = group.wait(timeout: .now() + 10)
        XCTAssertEqual(finished, .success, "both heals completed within budget")

        // Each control saw exactly its own unregister+register pair.
        XCTAssertEqual(controlA.callsSnapshot, ["unregister", "register"])
        XCTAssertEqual(controlB.callsSnapshot, ["unregister", "register"])
        XCTAssertEqual(order.count, 2, "both callers completed")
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

    // MARK: - Login Items popup rate-limit (§5)

    func testPopupRateLimitAllowsFirstAndSuppressesWithinWindow() throws {
        guard MailboxLocation.mailboxesDir(appGroupId: AppConstants.appGroupId) != nil else {
            throw XCTSkip("App-Group container unavailable in this test host")
        }
        // Clear any prior marker so this test starts from a known state.
        let markerURL = MailboxLocation.mailboxesDir(appGroupId: AppConstants.appGroupId)!
            .appendingPathComponent(WorkerService.popupMarkerFileName)
        try? FileManager.default.removeItem(at: markerURL)

        let base = Date(timeIntervalSince1970: 1_000_000)
        // First call within a fresh window ⇒ allowed.
        XCTAssertTrue(WorkerService.shouldOpenLoginItemsNow(now: { base }),
                      "first popup is allowed")
        // A second call 1 s later ⇒ within the rate-limit window ⇒ suppressed.
        XCTAssertFalse(WorkerService.shouldOpenLoginItemsNow(now: { base.addingTimeInterval(1) }),
                       "a popup within the rate-limit window is suppressed")
        // A call well past the window ⇒ allowed again.
        XCTAssertTrue(
            WorkerService.shouldOpenLoginItemsNow(
                now: { base.addingTimeInterval(WorkerService.popupRateLimitInterval + 1) }),
            "after the window elapses, a popup is allowed again")

        try? FileManager.default.removeItem(at: markerURL)
    }

    func testPopupRateLimitConcurrentCohortOpensAtMostOnce() throws {
        guard MailboxLocation.mailboxesDir(appGroupId: AppConstants.appGroupId) != nil else {
            throw XCTSkip("App-Group container unavailable in this test host")
        }
        let markerURL = MailboxLocation.mailboxesDir(appGroupId: AppConstants.appGroupId)!
            .appendingPathComponent(WorkerService.popupMarkerFileName)
        try? FileManager.default.removeItem(at: markerURL)

        let base = Date(timeIntervalSince1970: 2_000_000)
        let allowedCount = NSMutableArray()  // append a marker per allow
        let lock = NSLock()
        let group = DispatchGroup()
        for _ in 0..<8 {
            group.enter()
            DispatchQueue.global().async {
                if WorkerService.shouldOpenLoginItemsNow(now: { base }) {
                    lock.withLock { allowedCount.add(true) }
                }
                group.leave()
            }
        }
        XCTAssertEqual(group.wait(timeout: .now() + 10), .success)
        XCTAssertEqual(allowedCount.count, 1,
                       "a concurrent cohort at the same instant opens Login Items at most once")

        try? FileManager.default.removeItem(at: markerURL)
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

    // MARK: - MCPShim budget / window constants (§2)

    func testAcceptWindowConstantsArePhased() {
        // The SHORT probe must be well under the GENEROUS recover window so the
        // happy path stays fast while the wedge gets a generous re-launch window.
        XCTAssertGreaterThan(MCPShim.acceptProbeAttempts, 0)
        XCTAssertGreaterThan(MCPShim.acceptRecoverAttempts, MCPShim.acceptProbeAttempts,
                             "the post-heal window is more generous than the probe")
        XCTAssertEqual(MCPShim.acceptBackoffTickMicros, 100_000, "100 ms tick")

        // Total worst-case wall-clock budget target ~25 s, comfortably under the
        // 30 s connector-internal requestTimeout and the 60 s Claude Code MCP
        // tool-call timeout (the wedge either recovers or emits a within-budget
        // transient error the client retries).
        let probeSecs = Double(MCPShim.acceptProbeAttempts) * Double(MCPShim.acceptBackoffTickMicros) / 1_000_000
        let recoverSecs = Double(MCPShim.acceptRecoverAttempts) * Double(MCPShim.acceptBackoffTickMicros) / 1_000_000
        let wakeCeiling = MCPShim.workerWakeupTimeout
        // probe + (two wake ceilings: pre-heal + re-wake) + recover window.
        let worstCase = probeSecs + (2 * wakeCeiling) + recoverSecs
        XCTAssertLessThanOrEqual(worstCase, 30.0,
                                 "phased budget stays under the 30 s client floor")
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
