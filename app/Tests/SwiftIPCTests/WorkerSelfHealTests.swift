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

        private var didRegister = false

        var status: SMAppService.Status {
            lock.withLock { didRegister ? statusAfterRegister : statusBeforeHeal }
        }

        func unregister() throws {
            lock.withLock { calls.append("unregister") }
            if let unregisterError { throw unregisterError }
        }

        func register() throws {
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

    /// Sleeper that never waits (lock-poll pauses and the post-register settle),
    /// so heal tests do not spend the real 750 ms settle.
    private let noSleep: (useconds_t) -> Void = { _ in }

    /// Deterministic clock for the deadline tests: advanced only by the injected
    /// sleeper, never by real time.
    private final class FakeClock: @unchecked Sendable {
        private let lock = NSLock()
        /// Start at the reference date so Date arithmetic is exact (a large epoch
        /// offset would add ~1e-7 s of rounding to every addition).
        static let epoch = Date(timeIntervalSinceReferenceDate: 0)
        private var current: Date
        private(set) var sleeps: [useconds_t] = []
        init(_ start: Date = FakeClock.epoch) { current = start }
        var now: Date { lock.withLock { current } }
        func advance(by seconds: TimeInterval) { lock.withLock { current = current.addingTimeInterval(seconds) } }
        /// A sleeper that advances this clock by the requested duration.
        var sleeper: (useconds_t) -> Void {
            { [self] micros in
                lock.withLock {
                    sleeps.append(micros)
                    current = current.addingTimeInterval(Double(micros) / 1_000_000)
                }
            }
        }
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
            runWithTimeout: runImmediate,
            sleep: noSleep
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
            runWithTimeout: runImmediate,
            sleep: noSleep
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
            runWithTimeout: runImmediate,
            sleep: noSleep
        )

        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"])
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "a benign register() error is swallowed; status confirms success")
    }

    func testHealReturnsFailedWhenSmdCallTimesOut() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        for failedCall in 0...1 {
            let control = FakeControl()
            var callIndex = 0
            let runner: (TimeInterval, @escaping () -> Void) -> Bool = { timeout, body in
                XCTAssertEqual(timeout, WorkerService.smdCallTimeout)
                defer { callIndex += 1 }
                if callIndex == failedCall { return false } // explicitly elapse the deadline
                body()
                return true
            }
            let outcome = WorkerService.healWedgedJob(
                control: control,
                probeWake: { .invalidated },
                resolveMailboxesDir: { _ in container },
                runWithTimeout: runner,
                sleep: { _ in XCTFail("a timed-out heal must not settle") }
            )
            XCTAssertEqual(outcome, .failed, "either smd-call timeout ⇒ transient .failed")
            XCTAssertEqual(callIndex, failedCall + 1)
            XCTAssertEqual(control.callsSnapshot, failedCall == 0 ? [] : ["unregister"])
        }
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
            runWithTimeout: runImmediate,
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .resubmittedEnabled,
                       "loser: probe=.replied → port reachable → skip heal, return .resubmittedEnabled")
        XCTAssertTrue(control.callsSnapshot.isEmpty,
                      "loser must NOT call unregister or register (probe=.replied)")
    }

    // MARK: - M2: a probe timeout is INCONCLUSIVE; only a heal generation proves a winner

    /// The first/only caller of a hung-lookup wedge (probe=.timedOut, nobody else
    /// healed) must actually heal. The old code treated .timedOut as "a winner
    /// already healed", so the wedge was never re-submitted yet the shim recorded
    /// a heal and applied its 60 s cooldown, forever.
    func testHealRunsWhenProbeTimedOutAndNoGenerationAdvance() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let lockPath = container.appendingPathComponent(WorkerService.healLockFileName).path

        let control = FakeControl()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .timedOut },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .resubmittedEnabled)
        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"],
                       "probe=.timedOut with no heal evidence MUST still re-submit the job")
        XCTAssertEqual(WorkerService.readHealRecord(atPath: lockPath).generation, 1,
                       "a completed re-submit bumps the heal generation")
    }

    /// A caller that queued behind a winner (generation advanced while it waited)
    /// skips its own re-submit even when its probe is an inconclusive timeout.
    func testHealLoserSkipsWhenGenerationAdvancedWhileWaiting() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let lockPath = container.appendingPathComponent(WorkerService.healLockFileName).path

        // Model the winner: hold the heal lock while the loser starts waiting.
        let winnerFd = try XCTUnwrap(WorkerService.acquireBlockingFlock(at: lockPath))
        let clock = FakeClock()
        let control = FakeControl()
        var probes = 0
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { probes += 1; return .timedOut },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(30),
            now: { clock.now },
            // The loser has recorded its generation and is about to poll for the
            // lock: let the winner finish its re-submit and release. The lock
            // poll then succeeds on its first retry (no real waiting anywhere).
            sleep: { _ in },
            onWaitingForLock: {
                WorkerService.writeHealRecord(fd: winnerFd, .init(generation: 1, completedAtMillis: WorkerService.epochMillis(clock.now)))
                WorkerService.releaseFlock(winnerFd)
            }
        )
        XCTAssertEqual(outcome, .resubmittedEnabled)
        XCTAssertTrue(control.callsSnapshot.isEmpty,
                      "generation advanced while waiting ⇒ a winner healed ⇒ loser must not re-submit")
        XCTAssertEqual(probes, 0, "the generation is conclusive; no probe needed")
    }

    // MARK: - M1: the heal-lock wait is bounded by the call deadline

    /// A suspended lock holder must not block the shim past its budget: the wait
    /// polls LOCK_EX|LOCK_NB and gives up at the deadline (driven here by a fake
    /// clock that only the injected sleeper advances, so nothing really waits).
    func testHealLockWaitIsBoundedByDeadline() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let lockPath = container.appendingPathComponent(WorkerService.healLockFileName).path
        let holder = try XCTUnwrap(WorkerService.acquireBlockingFlock(at: lockPath))
        defer { WorkerService.releaseFlock(holder) }

        let clock = FakeClock()
        let control = FakeControl()
        let deadline = clock.now.addingTimeInterval(2)
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { XCTFail("must not probe without the lock"); return .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: deadline,
            now: { clock.now },
            sleep: clock.sleeper
        )
        XCTAssertEqual(outcome, .notAttempted, "deadline hit while waiting for the heal lock")
        XCTAssertTrue(control.callsSnapshot.isEmpty)
        XCTAssertGreaterThanOrEqual(clock.now, deadline, "waited out the (fake) deadline, no further")
        XCTAssertLessThan(clock.now.timeIntervalSince(deadline), 0.1, "never waited past the deadline")
        XCTAssertFalse(clock.sleeps.isEmpty, "the wait polled rather than blocking")
    }

    /// After the lock is acquired, too little remaining budget to finish an
    /// unregister()+register() pair ⇒ skip (never unregister without time to
    /// register).
    func testHealSkippedWhenBudgetInsufficientAfterAcquiringLock() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let clock = FakeClock()
        let control = FakeControl()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { XCTFail("no probe when the budget cannot cover a heal"); return .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(WorkerService.minRemainingToResubmit - 0.5),
            now: { clock.now },
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .notAttempted)
        XCTAssertTrue(control.callsSnapshot.isEmpty, "must not unregister without time to register")
    }

    /// The probe itself can consume the remaining budget; recheck before
    /// unregister() so a slow probe cannot push the heal past the deadline.
    func testHealSkippedWhenProbeConsumesTheBudget() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let clock = FakeClock()
        let control = FakeControl()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { clock.advance(by: 6); return .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(WorkerService.minRemainingToResubmit + 1),
            now: { clock.now },
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .notAttempted)
        XCTAssertTrue(control.callsSnapshot.isEmpty)
    }

    /// Exactly enough budget ⇒ the heal runs.
    func testHealRunsWhenBudgetJustCoversResubmit() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let clock = FakeClock()
        let control = FakeControl()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(WorkerService.minRemainingToResubmit),
            now: { clock.now },
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .resubmittedEnabled)
        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"])
    }

    func testAcquireFlockPollsUntilHolderReleases() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let path = container.appendingPathComponent("poll.lock").path
        let holder = try XCTUnwrap(WorkerService.acquireBlockingFlock(at: path))
        let clock = FakeClock()
        var polls = 0
        let result = WorkerService.acquireFlock(
            at: path, deadline: clock.now.addingTimeInterval(10), now: { clock.now },
            sleep: { micros in
                polls += 1
                clock.sleeper(micros)
                if polls == 3 { WorkerService.releaseFlock(holder) }   // holder lets go on the 3rd wait
            }
        )
        guard case .acquired(let fd) = result else { return XCTFail("expected acquired, got \(result)") }
        WorkerService.releaseFlock(fd)
        XCTAssertEqual(polls, 3)
    }

    // MARK: - Heal record: one strict decoder, truncating write

    private typealias Rec = WorkerService.HealRecord

    func testHealRecordRoundTripsAndDefaultsToNone() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let path = container.appendingPathComponent("gen.lock").path
        XCTAssertEqual(WorkerService.readHealRecord(atPath: path), .none, "absent file ⇒ none")
        let fd = try XCTUnwrap(WorkerService.acquireBlockingFlock(at: path))
        XCTAssertEqual(WorkerService.readHealRecord(fd: fd), .none, "empty file ⇒ none")
        WorkerService.writeHealRecord(fd: fd, Rec(generation: 41, completedAtMillis: 1_000))
        WorkerService.writeHealRecord(fd: fd, Rec(generation: 42, completedAtMillis: 2_000))
        let want = WorkerService.HealRecordRead.record(Rec(generation: 42, completedAtMillis: 2_000))
        XCTAssertEqual(WorkerService.readHealRecord(fd: fd), want)
        WorkerService.releaseFlock(fd)  // the path reader needs the lock free
        XCTAssertEqual(WorkerService.readHealRecord(atPath: path), want)
        let size = try XCTUnwrap(try FileManager.default.attributesOfItem(atPath: path)[.size] as? Int)
        XCTAssertEqual(size, WorkerService.healRecordLength, "exactly the fixed-width record")
    }

    /// Every non-record shape decodes to `.malformed` (or `.none` for empty) and
    /// has no generation, so it can never be mistaken for "a heal advanced".
    func testDecoderRejectsGarbageTrailingJunkOversizedShortAndNonNumeric() {
        let valid = "00000000000000000001 00000000000000001000"
        XCTAssertEqual(WorkerService.decodeHealRecord(Array(valid.utf8)),
                       .record(Rec(generation: 1, completedAtMillis: 1000)))
        let cases: [(String, [UInt8])] = [
            ("garbage", Array("garbage".utf8)),
            ("old 20-byte generation-only format", Array("00000000000000000001".utf8)),
            ("trailing junk (the G1 shape)", Array("00000000000000000001junk".utf8)),
            ("valid record + trailing junk", Array((valid + "x").utf8)),
            ("oversized", [UInt8](repeating: UInt8(ascii: "7"), count: 4096)),
            ("short", Array("12".utf8)),
            ("non-numeric generation", Array("0000000000000000000x 00000000000000001000".utf8)),
            ("non-numeric time", Array("00000000000000000001 0000000000000000100é".utf8)),
            ("signed field", Array("+0000000000000000001 00000000000000001000".utf8)),
            ("no separator", Array("00000000000000000001_00000000000000001000".utf8)),
            ("generation overflows UInt64", Array("99999999999999999999 00000000000000001000".utf8)),
            ("NUL padding", [UInt8](repeating: 0, count: WorkerService.healRecordLength)),
        ]
        for (name, bytes) in cases {
            XCTAssertEqual(WorkerService.decodeHealRecord(bytes), .malformed, name)
            XCTAssertNil(WorkerService.decodeHealRecord(bytes).generation, name)
        }
        XCTAssertEqual(WorkerService.decodeHealRecord([]), .none, "empty ⇒ none (generation 0)")
    }

    /// The write drops any trailing junk the previous contents carried.
    func testWriteHealRecordTruncatesTrailingJunk() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let path = container.appendingPathComponent("junk.lock").path
        try Data(("00000000000000000001" + String(repeating: "junk", count: 100)).utf8)
            .write(to: URL(fileURLWithPath: path))
        let fd = try XCTUnwrap(WorkerService.acquireBlockingFlock(at: path))
        XCTAssertEqual(WorkerService.readHealRecord(fd: fd), .malformed)
        XCTAssertTrue(WorkerService.writeHealRecord(fd: fd, Rec(generation: 7, completedAtMillis: 99)))
        WorkerService.releaseFlock(fd)  // the path reader needs the lock free
        XCTAssertEqual(WorkerService.readHealRecord(atPath: path),
                       .record(Rec(generation: 7, completedAtMillis: 99)))
        let size = try XCTUnwrap(try FileManager.default.attributesOfItem(atPath: path)[.size] as? Int)
        XCTAssertEqual(size, WorkerService.healRecordLength)
    }

    func testReadHealRecordAtPathRejectsSymlinkAndDirectory() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let real = container.appendingPathComponent("real")
        try Data(WorkerService.encodeHealRecord(Rec(generation: 3, completedAtMillis: 5))).write(to: real)
        let link = container.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        XCTAssertEqual(WorkerService.readHealRecord(atPath: link.path), .malformed, "symlink refused")
        XCTAssertEqual(WorkerService.readHealRecord(atPath: container.path), .malformed, "non-regular refused")
    }

    func testHealGenerationBaseline() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let path = container.appendingPathComponent(WorkerService.healLockFileName)
        let baseline = { WorkerService.healGenerationBaseline(resolveMailboxesDir: { _ in container }) }
        XCTAssertEqual(baseline(), 0, "no lock file yet ⇒ generation 0")
        try Data().write(to: path)
        XCTAssertEqual(baseline(), 0, "empty ⇒ 0")
        try Data(WorkerService.encodeHealRecord(Rec(generation: 9, completedAtMillis: 1))).write(to: path)
        XCTAssertEqual(baseline(), 9)
        try Data("00000000000000000001junk".utf8).write(to: path)
        XCTAssertNil(baseline(), "malformed ⇒ nil (no generation-based skip)")
        XCTAssertNil(WorkerService.healGenerationBaseline(resolveMailboxesDir: { _ in nil }), "no container ⇒ nil")
    }

    // MARK: - G1: malformed lock contents never suppress a heal

    /// Before the fix the pre-lock read parsed the whole file and the post-lock
    /// read only the first 20 bytes, so `00000000000000000001junk` read as 0
    /// then 1: a fake "generation advanced" skipped every heal forever.
    func testMalformedLockContentsNeverSuppressTheHeal() throws {
        let malformed: [(String, Data)] = [
            ("trailing junk (G1)", Data("00000000000000000001junk".utf8)),
            ("garbage", Data("garbage".utf8)),
            ("oversized", Data(repeating: UInt8(ascii: "1"), count: 5000)),
            ("non-numeric", Data(String(repeating: "x", count: WorkerService.healRecordLength).utf8)),
            ("overflow", Data("99999999999999999999 99999999999999999999".utf8)),
            ("short", Data("1".utf8)),
        ]
        for (name, contents) in malformed {
            let container = try tempContainerDir()
            defer { try? FileManager.default.removeItem(at: container) }
            let lockURL = container.appendingPathComponent(WorkerService.healLockFileName)
            try contents.write(to: lockURL)

            // Both ways a baseline can reach the heal: the shim's early snapshot
            // (nil for malformed) and a bare call that snapshots on entry.
            for early in [true, false] {
                let control = FakeControl()
                let baseline = early
                    ? WorkerService.healGenerationBaseline(resolveMailboxesDir: { _ in container })
                    : nil
                let outcome = WorkerService.healWedgedJob(
                    control: control,
                    probeWake: { .timedOut },
                    resolveMailboxesDir: { _ in container },
                    runWithTimeout: runImmediate,
                    generationBaseline: baseline,
                    sleep: noSleep
                )
                XCTAssertEqual(outcome, .resubmittedEnabled, "\(name) early=\(early)")
                XCTAssertEqual(control.callsSnapshot, ["unregister", "register"],
                               "\(name) early=\(early): malformed contents must not skip the heal")
                XCTAssertEqual(WorkerService.readHealRecord(atPath: lockURL.path).generation, 1,
                               "\(name): heal rewrote a clean record")
                // Reset to malformed for the second iteration.
                try contents.write(to: lockURL)
            }
        }
    }

    // MARK: - G2: baseline snapshotted before the winner publishes

    private func healRecordBytes(generation: UInt64, completedAt: Date) -> Data {
        Data(WorkerService.encodeHealRecord(Rec(generation: generation, completedAtMillis: WorkerService.epochMillis(completedAt))))
    }

    /// The G2 interleaving, deterministic: the loser took its early baseline
    /// (generation 0) and then the winner published generation 1 and kept the
    /// flock through its settle. The loser enters healWedgedJob only AFTER the
    /// publish, so a snapshot taken on entry would read 1 and see no advance.
    /// With the early baseline it sees 0 → 1 and must not touch the job.
    func testLoserDoesNotDoubleHealWhenWinnerPublishedBeforeLoserEntersHeal() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let clock = FakeClock()
        let lockPath = container.appendingPathComponent(WorkerService.healLockFileName).path

        // 1. Loser's early snapshot, before any wake / wedge detection.
        let earlyBaseline = WorkerService.healGenerationBaseline(resolveMailboxesDir: { _ in container })
        XCTAssertEqual(earlyBaseline, 0)

        // 2. Winner heals, publishes generation 1, still holds the lock (settle).
        let winnerFd = try XCTUnwrap(WorkerService.acquireBlockingFlock(at: lockPath))
        WorkerService.writeHealRecord(fd: winnerFd, Rec(generation: 1, completedAtMillis: WorkerService.epochMillis(clock.now)))

        // 3. Loser only now enters the heal; the winner's settle ends (lock
        //    released) once the loser starts polling. The healthy cold launch
        //    outlasts the loser's probe, so a double-heal would be the bug.
        let control = FakeControl()
        var probes = 0
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { probes += 1; return .timedOut },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(30),
            generationBaseline: earlyBaseline,
            now: { clock.now },
            sleep: noSleep,
            onWaitingForLock: { WorkerService.releaseFlock(winnerFd) }
        )
        XCTAssertEqual(outcome, .resubmittedEnabled)
        XCTAssertTrue(control.callsSnapshot.isEmpty, "must not unregister the job the winner just healed")
        XCTAssertEqual(probes, 0, "the generation advance is conclusive; no probe")
    }

    /// Backstop when no early baseline exists (bare call / malformed baseline):
    /// a heal that completed moments ago is still cold-launching, so skip.
    func testLoserSkipsRecentHealEvenWithoutEarlyBaseline() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let clock = FakeClock()
        try healRecordBytes(generation: 4, completedAt: clock.now.addingTimeInterval(-5))
            .write(to: container.appendingPathComponent(WorkerService.healLockFileName))
        let control = FakeControl()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { XCTFail("recent heal is conclusive; no probe"); return .timedOut },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(30),
            now: { clock.now },
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .resubmittedEnabled)
        XCTAssertTrue(control.callsSnapshot.isEmpty)
    }

    func testHealProceedsOnceLastHealIsOlderThanTheRecentWindow() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let clock = FakeClock()
        let age = WorkerService.healRecentWindow + 1
        try healRecordBytes(generation: 4, completedAt: clock.now.addingTimeInterval(-age))
            .write(to: container.appendingPathComponent(WorkerService.healLockFileName))
        let control = FakeControl()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .timedOut },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(30),
            now: { clock.now },
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .resubmittedEnabled)
        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"])
        XCTAssertEqual(WorkerService.readHealRecord(atPath: container.appendingPathComponent(WorkerService.healLockFileName).path).generation, 5)
    }

    /// A record stamped in the future (wall clock moved back) must not suppress
    /// heals until the clock catches up.
    func testFutureDatedRecordDoesNotSuppressTheHeal() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let clock = FakeClock()
        let lockURL = container.appendingPathComponent(WorkerService.healLockFileName)
        // Baseline unknown, equal to the record's generation, and (E2) DIFFERENT
        // from it: a future-dated record is no evidence for either test.
        for baseline: UInt64? in [nil, 4, 2] {
            try healRecordBytes(generation: 4, completedAt: clock.now.addingTimeInterval(3600)).write(to: lockURL)
            let control = FakeControl()
            let outcome = WorkerService.healWedgedJob(
                control: control,
                probeWake: { .timedOut },
                resolveMailboxesDir: { _ in container },
                runWithTimeout: runImmediate,
                deadline: clock.now.addingTimeInterval(30),
                generationBaseline: baseline,
                now: { clock.now },
                sleep: noSleep
            )
            XCTAssertEqual(outcome, .resubmittedEnabled, "baseline=\(String(describing: baseline))")
            XCTAssertEqual(control.callsSnapshot, ["unregister", "register"],
                           "baseline=\(String(describing: baseline)): future-dated record must not skip the heal")
        }
    }

    /// E2 at the decision level: validity (incl. the timestamp) is checked before
    /// the generation comparison, not only before the recency test.
    func testPriorHealEvidenceIgnoresFutureDatedRecordForEveryBranch() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let ms = WorkerService.epochMillis(now)
        let future = WorkerService.HealRecordRead.record(Rec(generation: 3, completedAtMillis: ms + 1_000))
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: 2, current: future, now: now), .none,
                       "changed generation but future-dated ⇒ no evidence")
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: 3, current: future, now: now), .none)
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: nil, current: future, now: now), .none)
        let justNow = WorkerService.HealRecordRead.record(Rec(generation: 3, completedAtMillis: ms))
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: 2, current: justNow, now: now),
                       .generationAdvanced(from: 2, to: 3), "stamped exactly now is valid")
    }

    // MARK: - E1: the baseline read never sees a writer's intermediate image

    /// The writer treats `gen 19 + junk` as malformed and `ftruncate`s to 41
    /// bytes, leaving a VALID generation-19 prefix, before it `pwrite`s
    /// generation 1. A lock-free reader in that gap used to baseline 19 and
    /// later call 1 an "advance". Under the shared flock it gets `.unavailable`.
    func testBaselineReadIsUnavailableWhileWriterHoldsTheLock() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let clock = FakeClock()
        let lockURL = container.appendingPathComponent(WorkerService.healLockFileName)
        let path = lockURL.path
        let old = WorkerService.encodeHealRecord(Rec(generation: 19, completedAtMillis: 1_000))
        try (Data(old) + Data("junk".utf8)).write(to: lockURL)

        // Writer A: holds LOCK_EX, truncates (valid gen-19 prefix remains).
        let writerFd = try XCTUnwrap(WorkerService.acquireBlockingFlock(at: path))
        XCTAssertEqual(WorkerService.readHealRecord(fd: writerFd), .malformed, "old file is malformed")
        XCTAssertEqual(ftruncate(writerFd, off_t(WorkerService.healRecordLength)), 0)
        XCTAssertEqual(WorkerService.readHealRecord(fd: writerFd).generation, 19,
                       "precondition: the intermediate image is a valid generation-19 record")

        // Reader B's baseline in the gap: unknown, not 19.
        XCTAssertEqual(WorkerService.readHealRecord(atPath: path), .unavailable)
        let baseline = WorkerService.healGenerationBaseline(resolveMailboxesDir: { _ in container })
        XCTAssertNil(baseline)

        // Writer A finishes: generation 1, long enough ago to be stale.
        XCTAssertTrue(WorkerService.writeHealRecord(
            fd: writerFd,
            Rec(generation: 1, completedAtMillis: WorkerService.epochMillis(clock.now.addingTimeInterval(-60)))
        ))
        WorkerService.releaseFlock(writerFd)
        XCTAssertEqual(WorkerService.readHealRecord(atPath: path).generation, 1)

        // B enters the heal with the unknown baseline: 19 → 1 must NOT read as
        // an advance, and with a stale record there is no recency skip either.
        let control = FakeControl()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .timedOut },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(30),
            generationBaseline: baseline,
            now: { clock.now },
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .resubmittedEnabled)
        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"],
                       "an unknown baseline must not turn the writer's intermediate image into a skip")
    }

    /// The shared-lock read never creates the file, and drops its lock on return
    /// (a writer can take LOCK_EX immediately afterwards).
    func testBaselineReadDoesNotCreateFileAndReleasesItsSharedLock() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let lockURL = container.appendingPathComponent(WorkerService.healLockFileName)
        XCTAssertEqual(WorkerService.readHealRecord(atPath: lockURL.path), .none)
        XCTAssertFalse(FileManager.default.fileExists(atPath: lockURL.path), "baseline read must not create the lock file")

        try Data(WorkerService.encodeHealRecord(Rec(generation: 3, completedAtMillis: 5))).write(to: lockURL)
        XCTAssertEqual(WorkerService.readHealRecord(atPath: lockURL.path).generation, 3)
        let outcome = WorkerService.acquireFlock(at: lockURL.path, deadline: Date(timeIntervalSince1970: 0))
        guard case .acquired(let fd) = outcome else { return XCTFail("shared lock leaked: \(outcome)") }
        WorkerService.releaseFlock(fd)
    }

    // MARK: - E3: only an effective heal publishes a record

    private func assertIneffectiveHealPublishesNothing(
        _ configure: (FakeControl) -> Void,
        expectedOutcome: WorkerHealOutcome,
        file: StaticString = #filePath, line: UInt = #line
    ) throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let clock = FakeClock()
        let lockURL = container.appendingPathComponent(WorkerService.healLockFileName)
        let control = FakeControl()
        configure(control)
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(30),
            now: { clock.now },
            sleep: noSleep
        )
        XCTAssertEqual(outcome, expectedOutcome, file: file, line: line)
        XCTAssertEqual(control.callsSnapshot, ["unregister", "register"], file: file, line: line)
        XCTAssertEqual(WorkerService.readHealRecord(atPath: lockURL.path), .none,
                       "an ineffective heal must not publish a record", file: file, line: line)

        // A second shim is therefore not deferred: it heals for itself at once.
        let second = FakeControl()
        let again = WorkerService.healWedgedJob(
            control: second,
            probeWake: { .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            deadline: clock.now.addingTimeInterval(30),
            now: { clock.now },
            sleep: noSleep
        )
        XCTAssertEqual(again, .resubmittedEnabled, file: file, line: line)
        XCTAssertEqual(second.callsSnapshot, ["unregister", "register"], file: file, line: line)
        XCTAssertEqual(WorkerService.readHealRecord(atPath: lockURL.path).generation, 1,
                       "the effective heal publishes", file: file, line: line)
    }

    func testFailedRegisterDoesNotPublishAHealRecord() throws {
        try assertIneffectiveHealPublishesNothing(
            { $0.registerError = DummyError() },
            expectedOutcome: .resubmittedEnabled
        )
    }

    func testHealThatLeavesJobNotEnabledDoesNotPublishAHealRecord() throws {
        try assertIneffectiveHealPublishesNothing(
            { $0.statusAfterRegister = .requiresApproval },
            expectedOutcome: .resubmittedNeedsApproval(.requiresApproval)
        )
    }

    /// A benign unregister() error (job already gone) followed by a register()
    /// that succeeds and leaves the job enabled IS an effective heal.
    func testBenignUnregisterErrorStillPublishesWhenRegisterSucceeds() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let control = FakeControl()
        control.unregisterError = DummyError()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .invalidated },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .resubmittedEnabled)
        XCTAssertEqual(WorkerService.readHealRecord(
            atPath: container.appendingPathComponent(WorkerService.healLockFileName).path
        ).generation, 1)
    }

    func testPriorHealEvidenceDecisionTable() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let ms = WorkerService.epochMillis(now)
        let fresh = WorkerService.HealRecordRead.record(Rec(generation: 3, completedAtMillis: ms - 1_000))
        let stale = WorkerService.HealRecordRead.record(Rec(generation: 3, completedAtMillis: ms - 60_000))
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: 2, current: stale, now: now), .generationAdvanced(from: 2, to: 3))
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: 3, current: fresh, now: now), .recentHeal(ageSeconds: 1))
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: 3, current: stale, now: now), .none)
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: nil, current: stale, now: now), .none)
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: nil, current: fresh, now: now), .recentHeal(ageSeconds: 1))
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: 0, current: .malformed, now: now), .none)
        XCTAssertEqual(WorkerService.priorHealEvidence(baseline: 5, current: .none, now: now), .none)
    }

    // MARK: - M3: the deadline is threaded through every shim stage

    func testWakeTimeoutIsCappedToRemainingBudget() {
        XCTAssertEqual(MCPShim.wakeTimeout(remaining: 50), MCPShim.workerWakeupTimeout)
        XCTAssertEqual(MCPShim.wakeTimeout(remaining: 2), 2)
        XCTAssertEqual(MCPShim.wakeTimeout(remaining: 0), MCPShim.handshakeReceiveMinSeconds)
        XCTAssertEqual(MCPShim.wakeTimeout(remaining: -9), MCPShim.handshakeReceiveMinSeconds)
    }

    func testCappedSleepNeverExceedsRemaining() {
        XCTAssertEqual(MCPShim.cappedSleepMicros(1_000_000, remaining: 50), 1_000_000)
        XCTAssertEqual(MCPShim.cappedSleepMicros(1_000_000, remaining: 0.25), 250_000)
        XCTAssertEqual(MCPShim.cappedSleepMicros(1_000_000, remaining: 0), 0)
        XCTAssertEqual(MCPShim.cappedSleepMicros(1_000_000, remaining: -1), 0)
    }

    /// The relay connect used to retry up to 30 × 100 ms regardless of the call
    /// budget. With the deadline threaded through it stops when the budget does.
    func testConnectRetryStopsAtDeadlineNotAtMaxAttempts() {
        let clock = FakeClock()
        var attempts = 0
        let result = MCPShim.connectWithRetry(
            maxAttempts: MCPShim.relayConnectMaxAttempts,
            deadline: clock.now.addingTimeInterval(0.25),
            now: { clock.now },
            sleep: clock.sleeper,
            connect: { attempts += 1; throw MCPSocketChannelError.connectFailed(errno: ENOENT) }
        )
        guard case .exhausted(let lastErrno) = result else { return XCTFail("expected exhausted, got \(result)") }
        XCTAssertEqual(lastErrno, ENOENT)
        XCTAssertEqual(attempts, 4, "attempts at t=0, .1, .2, .25 — then the deadline stops the loop")
        XCTAssertEqual(clock.sleeps, [100_000, 100_000, 50_000], "the final pause is capped to the time left")
        XCTAssertEqual(clock.now.timeIntervalSince(FakeClock.epoch), 0.25, accuracy: 0.0001)
    }

    func testConnectRetryAlwaysTriesOnceEvenWithSpentDeadline() {
        let clock = FakeClock()
        var attempts = 0
        let result = MCPShim.connectWithRetry(
            maxAttempts: 30, deadline: clock.now.addingTimeInterval(-5),
            now: { clock.now }, sleep: clock.sleeper,
            connect: { attempts += 1; throw MCPSocketChannelError.connectFailed(errno: ECONNREFUSED) }
        )
        guard case .exhausted(let lastErrno) = result else { return XCTFail("expected exhausted") }
        XCTAssertEqual(lastErrno, ECONNREFUSED)
        XCTAssertEqual(attempts, 1)
        XCTAssertTrue(clock.sleeps.isEmpty)
    }

    func testConnectRetryHonoursMaxAttemptsWhenBudgetIsAmple() {
        let clock = FakeClock()
        var attempts = 0
        _ = MCPShim.connectWithRetry(
            maxAttempts: 5, deadline: clock.now.addingTimeInterval(50),
            now: { clock.now }, sleep: clock.sleeper,
            connect: { attempts += 1; throw MCPSocketChannelError.connectFailed(errno: ENOENT) }
        )
        XCTAssertEqual(attempts, 5)
        XCTAssertEqual(clock.sleeps.count, 4, "no pause after the final attempt")
    }

    func testConnectRetryConnectsOnLaterAttemptAndAbortsOnFatalError() {
        let clock = FakeClock()
        var attempts = 0
        let connected = MCPShim.connectWithRetry(
            maxAttempts: 30, deadline: clock.now.addingTimeInterval(50),
            now: { clock.now }, sleep: clock.sleeper,
            connect: { attempts += 1; if attempts < 3 { throw MCPSocketChannelError.connectFailed(errno: ENOENT) } }
        )
        guard case .connected = connected else { return XCTFail("expected connected") }
        XCTAssertEqual(attempts, 3)

        var fatalAttempts = 0
        let fatal = MCPShim.connectWithRetry(
            maxAttempts: 30, deadline: clock.now.addingTimeInterval(50),
            now: { clock.now }, sleep: clock.sleeper,
            connect: { fatalAttempts += 1; throw MCPSocketChannelError.connectFailed(errno: EACCES) }
        )
        guard case .fatal = fatal else { return XCTFail("expected fatal") }
        XCTAssertEqual(fatalAttempts, 1, "non-retryable errno aborts immediately")
    }

    /// Wiring check through the REAL client: a missing rendezvous with a spent
    /// deadline fails after exactly one non-blocking connect(2), instead of
    /// burning the old fixed 30 × 100 ms.
    func testRelayConnectToMissingSocketRespectsSpentDeadline() {
        let missing = FileManager.default.temporaryDirectory
            .appendingPathComponent("nosuch-\(UInt32.random(in: 0...UInt32.max)).sock")
        let client = MCPSocketClient(socketURL: missing)
        var attempts = 0
        let result = MCPShim.connectWithRetry(
            maxAttempts: MCPShim.relayConnectMaxAttempts,
            deadline: Date(timeIntervalSince1970: 0),   // long past
            connect: { attempts += 1; try client.connect() }
        )
        guard case .exhausted(let lastErrno) = result else { return XCTFail("expected exhausted") }
        XCTAssertEqual(lastErrno, ENOENT)
        XCTAssertEqual(attempts, 1)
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
            runWithTimeout: runImmediate,
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .resubmittedNeedsApproval(.requiresApproval))
        XCTAssertFalse(FileManager.default.fileExists(atPath: markerURL.path),
                       "heal must NOT open Login Items (no popup marker written)")
    }

    // MARK: - Heal rate-limiting is enforced by the SHIM, not the heal

    // (The per-process heal cooldown lives in MCPShim via `lastHealAt` /
    //  `healAllowed(lastHealAt:now:)`; `healWedgedJob` itself is callable
    //  repeatedly and process-global-safe by flock. See the cooldown tests below.)

    // MARK: - Flock serialization: winner heals; loser (generation advanced) skips

    /// Winner probes the Mach port as absent (.invalidated) → runs
    /// unregister()+register() (the actual heal) and parks INSIDE unregister()
    /// while holding the heal lock. The loser starts, records the heal
    /// generation, and waits on the lock; only then is the winner released. The
    /// loser then sees the generation advanced and skips. Total
    /// unregister/register calls across BOTH callers = exactly one pair.
    ///
    /// Deterministic: ordering is forced with semaphores (no sleeps, no timing
    /// assumptions); the timeouts below are hang guards only.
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
            /// Called inside unregister() (while the heal lock is held).
            var onUnregister: (() -> Void)?

            init(portState: SharedPortState, trace: NSMutableArray, traceLock: NSLock) {
                self.portState = portState
                self.trace = trace
                self.traceLock = traceLock
            }
            var status: SMAppService.Status { .enabled }  // always .enabled (the wedge)
            func unregister() throws {
                onUnregister?()
                traceLock.withLock { trace.add("unregister") }
            }
            func register() throws {
                portState.arm()  // port now reachable for the loser's probe
                traceLock.withLock { trace.add("register") }
            }
        }

        let controlA = SharedFakeControl(portState: portState, trace: trace, traceLock: traceLock)
        let controlB = SharedFakeControl(portState: portState, trace: trace, traceLock: traceLock)

        // Winner parks in unregister() holding the lock until released.
        let winnerInHeal = DispatchSemaphore(value: 0)
        let releaseWinner = DispatchSemaphore(value: 0)
        controlA.onUnregister = {
            winnerInHeal.signal()
            _ = releaseWinner.wait(timeout: .now() + 30)   // hang guard
        }
        // The loser has recorded its generation and is about to wait.
        let loserWaiting = DispatchSemaphore(value: 0)
        let winnerFinished = DispatchSemaphore(value: 0)

        let group = DispatchGroup()
        var outcomes: [WorkerHealOutcome] = []
        let outcomesLock = NSLock()

        // Bounded runner like production's, but on a queue at the waiting test
        // thread's QoS (the utility queue would trigger priority-inversion
        // reports while the test thread blocks on it). 6 s is a hang guard.
        let runner: (TimeInterval, @escaping () -> Void) -> Bool = { timeout, body in
            let done = DispatchSemaphore(value: 0)
            DispatchQueue.global(qos: .userInteractive).async { body(); done.signal() }
            return done.wait(timeout: .now() + timeout) == .success
        }

        func launch(_ control: SharedFakeControl, onWaiting: @escaping () -> Void) {
            group.enter()
            DispatchQueue.global(qos: .userInteractive).async {
                let outcome = WorkerService.healWedgedJob(
                    control: control,
                    // Inconclusive timeout: only the generation can prove a heal.
                    probeWake: { control === controlA ? portState.probe() : .timedOut },
                    resolveMailboxesDir: { _ in container },
                    runWithTimeout: runner,
                    sleep: { _ in
                        if control === controlB {
                            loserWaiting.signal() // flock was actually contended
                            XCTAssertEqual(winnerFinished.wait(timeout: .now() + 30), .success)
                        }
                    },
                    onWaitingForLock: onWaiting
                )
                if control === controlA { winnerFinished.signal() }
                outcomesLock.withLock { outcomes.append(outcome) }
                group.leave()
            }
        }

        launch(controlA, onWaiting: {})
        XCTAssertEqual(winnerInHeal.wait(timeout: .now() + 30), .success, "winner reached unregister()")
        launch(controlB, onWaiting: {})
        XCTAssertEqual(loserWaiting.wait(timeout: .now() + 30), .success, "loser queued behind the lock")
        releaseWinner.signal()
        XCTAssertEqual(group.wait(timeout: .now() + 30), .success, "both heals completed")

        // Exactly two outcomes, both .resubmittedEnabled.
        XCTAssertEqual(outcomes.count, 2)
        XCTAssertTrue(outcomes.allSatisfy { $0 == .resubmittedEnabled },
                      "both callers return .resubmittedEnabled (winner healed, loser skipped via generation)")

        // Total calls = exactly ONE unregister + ONE register.
        // The loser saw the generation advance → skip → no trace events added.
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
            runWithTimeout: runImmediate,
            sleep: noSleep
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

    func testWorkerUnavailableMessageNotAcceptingText() {
        let msg = MCPShim.workerUnavailableMessage(for: .workerNotAccepting)
        XCTAssertTrue(msg.contains("running but not accepting connections"))
        XCTAssertTrue(msg.contains("retry shortly"))
        XCTAssertTrue(msg.contains("Activity Monitor"))
        XCTAssertTrue(msg.contains("Login Items"))
        XCTAssertFalse(msg.contains("unloaded"), "must not blame the launchd job/sleep")
        XCTAssertFalse(msg.contains("\""), "unescaped quote would break the spliced JSON-RPC body")
        // Must splice into a valid JSON-RPC error body.
        let body = "{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32603,\"message\":\"\(msg)\"}}"
        XCTAssertNotNil(try? JSONSerialization.jsonObject(with: Data(body.utf8)))
    }

    func testWorkerUnavailableMessageOutdatedWorkerText() {
        let msg = MCPShim.workerUnavailableMessage(for: .workerOutdated)
        XCTAssertTrue(msg.contains("older version"))
        XCTAssertTrue(msg.contains("Activity Monitor"))
        XCTAssertTrue(msg.contains("Login Items"))
        XCTAssertFalse(msg.contains("\""), "unescaped quote would break the spliced JSON-RPC body")
    }

    func testWorkerUnavailableMessagesAllSpliceIntoValidJSON() {
        for r in [MCPShim.RelayConnectResult.transientRecovering, .needsApproval, .workerNotAccepting, .workerOutdated] {
            let msg = MCPShim.workerUnavailableMessage(for: r)
            let body = "{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32603,\"message\":\"\(msg)\"}}"
            XCTAssertNotNil(try? JSONSerialization.jsonObject(with: Data(body.utf8)), "\(r) message is JSON-safe")
        }
    }

    func testWorkerUnavailableMessageDiffersByOutcome() {
        let texts = [
            MCPShim.workerUnavailableMessage(for: .transientRecovering),
            MCPShim.workerUnavailableMessage(for: .needsApproval),
            MCPShim.workerUnavailableMessage(for: .workerNotAccepting),
            MCPShim.workerUnavailableMessage(for: .workerOutdated),
        ]
        XCTAssertEqual(Set(texts).count, 4,
                       "the four failure modes get distinct, mode-appropriate texts")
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

        // The call is deadline-driven: `relayConnectBudget` bounds one
        // ensureRelayConnected, with the last-started step (re-wake ≤
        // workerWakeupTimeout, plus tick overshoot) possibly running past it.
        // That must sit under the 60 s MCP tool-call timeout (MCP_TOOL_TIMEOUT).
        XCTAssertLessThanOrEqual(
            MCPShim.relayConnectBudget + MCPShim.workerWakeupTimeout, 60.0,
            "deadline + one trailing wake stays under the 60 s MCP tool-call timeout")

        // A heal is only started if it can finish inside the budget:
        // probe wake + unregister + register + 750 ms settle + re-wake.
        let healWorst = MCPShim.workerWakeupTimeout + WorkerService.smdCallTimeout * 2
            + 0.75 + MCPShim.workerWakeupTimeout
        XCTAssertGreaterThanOrEqual(MCPShim.minRemainingForHeal, healWorst,
                                    "minRemainingForHeal covers a full heal (≈ \(healWorst) s)")
        XCTAssertLessThan(MCPShim.minRemainingForHeal, MCPShim.relayConnectBudget)

        // The wake-timeout fallback (wake + generous window) must still leave
        // room to heal inside the budget.
        let generousSecs = Double(MCPShim.acceptGenerousAttempts) * Double(MCPShim.acceptBackoffTickMicros) / 1_000_000
        XCTAssertGreaterThanOrEqual(
            MCPShim.relayConnectBudget - (MCPShim.workerWakeupTimeout + generousSecs),
            MCPShim.minRemainingForHeal,
            "timedOut path: wake + generous window leave enough budget for a heal")

        // Live-worker (not-accepting) path worst case.
        let tick = Double(MCPShim.acceptBackoffTickMicros) / 1_000_000
        let perMiss = Double(max(MCPShim.acceptRepliedAttempts, MCPShim.acceptUnboundAttempts)) * tick
            + Double(MCPShim.unboundRewakeBackoffMicros) / 1_000_000
            + MCPShim.workerWakeupTimeout
        XCTAssertLessThanOrEqual(Double(MCPShim.notAcceptingMaxMisses) * perMiss, MCPShim.relayConnectBudget,
                                 "not-accepting path finishes inside the call budget")
    }

    // MARK: - Wake classification (bound flag threading)

    func testClassifyWakeThreadsBoundFlag() {
        XCTAssertEqual(MCPShim.classifyWake(replied: true, bound: true, spontaneousInvalidation: false), .replied)
        XCTAssertEqual(MCPShim.classifyWake(replied: true, bound: false, spontaneousInvalidation: false), .repliedUnbound)
        XCTAssertEqual(MCPShim.classifyWake(replied: false, bound: false, spontaneousInvalidation: true), .invalidated)
        XCTAssertEqual(MCPShim.classifyWake(replied: false, bound: false, spontaneousInvalidation: false), .timedOut)
        // A reply wins over a (late) invalidation.
        XCTAssertEqual(MCPShim.classifyWake(replied: true, bound: true, spontaneousInvalidation: true), .replied)
    }

    func testAcceptMissOnlyHealsWhenJobExistenceIsInDoubt() {
        XCTAssertEqual(MCPShim.classifyAcceptMiss(wake: .invalidated), .healLaunchdJob,
                       "Mach port gone → real launchd wedge → heal")
        XCTAssertEqual(MCPShim.classifyAcceptMiss(wake: .timedOut), .healLaunchdJob,
                       "no worker ever answered → inconclusive → heal fallback")
        XCTAssertEqual(MCPShim.classifyAcceptMiss(wake: .replied), .rewakeLiveWorker,
                       "bound=true but accept fails → worker alive → never heal")
        XCTAssertEqual(MCPShim.classifyAcceptMiss(wake: .repliedUnbound), .rewakeLiveWorker,
                       "bound=false → worker alive, accept loop down → never heal")
    }

    func testAcceptWindowSizedByWakeAndCappedByBudget() {
        XCTAssertEqual(MCPShim.acceptWindowAttempts(for: .timedOut, remaining: 50), MCPShim.acceptGenerousAttempts)
        XCTAssertEqual(MCPShim.acceptWindowAttempts(for: .replied, remaining: 50), MCPShim.acceptRepliedAttempts)
        XCTAssertEqual(MCPShim.acceptWindowAttempts(for: .repliedUnbound, remaining: 50), MCPShim.acceptUnboundAttempts)
        XCTAssertLessThan(MCPShim.acceptRepliedAttempts, MCPShim.acceptGenerousAttempts,
                          "a live bound worker needs no cold-launch wait")
        // Capped to the remaining budget (2.0 s → 20 ticks), never below 1.
        XCTAssertEqual(MCPShim.attemptsFitting(requested: 150, remaining: 2.0), 20)
        XCTAssertEqual(MCPShim.attemptsFitting(requested: 150, remaining: 0), 1)
        XCTAssertEqual(MCPShim.attemptsFitting(requested: 150, remaining: -3), 1)
        XCTAssertEqual(MCPShim.attemptsFitting(requested: 10, remaining: 99), 10)
    }

    func testHandshakeReceiveTimeoutFitsRemainingBudget() {
        // Plenty of budget → the 5 s cap.
        XCTAssertEqual(MCPShim.handshakeReceiveTimeout(remaining: 50), MCPShim.handshakeReceiveMaxSeconds)
        // Tight budget → capped to what is left.
        XCTAssertEqual(MCPShim.handshakeReceiveTimeout(remaining: 2.0), 2.0)
        // Spent / negative budget → the floor, never 0 or negative.
        XCTAssertEqual(MCPShim.handshakeReceiveTimeout(remaining: 0), MCPShim.handshakeReceiveMinSeconds)
        XCTAssertEqual(MCPShim.handshakeReceiveTimeout(remaining: -7), MCPShim.handshakeReceiveMinSeconds)
        XCTAssertLessThan(MCPShim.handshakeReceiveMaxSeconds, MCPShim.relayConnectBudget)
    }

    // MARK: - Heal cooldown (replaces the permanent per-process latch)

    func testHealAllowedHonoursCooldown() {
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertTrue(MCPShim.healAllowed(lastHealAt: nil, now: t0), "first heal always allowed")
        XCTAssertFalse(MCPShim.healAllowed(lastHealAt: t0, now: t0.addingTimeInterval(MCPShim.healCooldown - 1)),
                       "within the cooldown → no second heal")
        XCTAssertTrue(MCPShim.healAllowed(lastHealAt: t0, now: t0.addingTimeInterval(MCPShim.healCooldown)),
                      "after the cooldown a long-lived shim may retry (not a permanent latch)")
        XCTAssertGreaterThanOrEqual(MCPShim.healCooldown, 60)
    }

    // MARK: - Connect errno description

    func testDescribeConnectErrnoDistinguishesCauses() {
        XCTAssertTrue(MCPShim.describeConnectErrno(ENOENT).contains("ENOENT"))
        XCTAssertTrue(MCPShim.describeConnectErrno(ECONNREFUSED).contains("ECONNREFUSED"))
        XCTAssertNotEqual(MCPShim.describeConnectErrno(ENOENT), MCPShim.describeConnectErrno(ECONNREFUSED))
        XCTAssertTrue(MCPShim.describeConnectErrno(nil).contains("none"))
    }

    // MARK: - Heal loser-skip treats a live-but-unbound worker as "port reachable"

    func testHealSkipsWhenProbeRepliedUnbound() throws {
        let container = try tempContainerDir()
        defer { try? FileManager.default.removeItem(at: container) }
        let control = FakeControl()
        let outcome = WorkerService.healWedgedJob(
            control: control,
            probeWake: { .repliedUnbound },
            resolveMailboxesDir: { _ in container },
            runWithTimeout: runImmediate,
            sleep: noSleep
        )
        XCTAssertEqual(outcome, .resubmittedEnabled)
        XCTAssertTrue(control.callsSnapshot.isEmpty,
                      "a worker that answered the wake means the job is loaded; no unregister/register")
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
