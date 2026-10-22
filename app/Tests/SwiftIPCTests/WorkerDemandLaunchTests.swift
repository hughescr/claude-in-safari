import XCTest
import Darwin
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
/// All idle-exit tests inject a flag-flipping `onIdleExit` (NEVER `exit(0)`),
/// so the XCTest host is never killed (resolves critique H3). The idle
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

    private func makeManager(
        mailboxesDir: URL,
        idleGracePeriod: TimeInterval,
        onIdleExit: @escaping () -> Void
    ) throws -> WorkerSessionManager {
        WorkerSessionManager(
            registry: try ToolRegistry(),
            inputBridge: CGEventBridge(),
            windowBridge: AppleScriptBridge(),
            mailboxesDir: mailboxesDir,
            logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "WorkerDemandLaunch"),
            idleGracePeriod: idleGracePeriod,
            onIdleExit: onIdleExit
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

        let mgr = try makeManager(mailboxesDir: dir, idleGracePeriod: 60, onIdleExit: {})
        XCTAssertFalse(mgr.isAcceptListenerBound, "not bound before startAcceptLoop")

        let acceptURL = dir.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        try mgr.startAcceptLoop(acceptURL: acceptURL)
        defer {
            mgr.stopAcceptLoop()
            XCTAssertTrue(mgr.testHookWaitForAcceptLoopExit(timeout: 2))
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

        let fired = expectation(description: "idle-exit should NOT fire")
        fired.isInverted = true
        let mgr = try makeManager(mailboxesDir: dir, idleGracePeriod: 0.2) { fired.fulfill() }
        let acceptURL = dir.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        try mgr.startAcceptLoop(acceptURL: acceptURL)
        defer {
            mgr.stopAcceptLoop()
            XCTAssertTrue(mgr.testHookWaitForAcceptLoopExit(timeout: 2))
        }

        wait(for: [fired], timeout: 0.6)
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

        let idleFired = expectation(description: "idle-exit fires after session drop")
        let mgr = try makeManager(mailboxesDir: dir, idleGracePeriod: 0.2) { idleFired.fulfill() }

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")  // session live → no timer
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")    // last drop → arms 0.2 s timer

        wait(for: [idleFired], timeout: 2.0)
    }

    /// The idle timer armed by a last-session drop is CANCELLED when a new
    /// session inserts during the grace window — the worker stays alive. A long
    /// grace ensures the second insert lands within the window; `onIdleExit`
    /// must NOT fire.
    func testIdleExitCancelledByNewSessionDuringGrace() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let neverFires = expectation(description: "idle-exit cancelled by reconnect")
        neverFires.isInverted = true
        // 2 s grace: comfortably longer than the inverted wait below, so a
        // not-cancelled timer would have fired within the window.
        let mgr = try makeManager(mailboxesDir: dir, idleGracePeriod: 2.0) { neverFires.fulfill() }

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")
        mgr.testHookDropSession(mcpUuid: "A1B2C3D4E5F6")   // arms the 2 s timer
        // A new session inserts ~immediately, well within the 2 s grace → disarm.
        mgr.testHookInsertSession(mcpUuid: "B1C2D3E4F5A6")

        // Wait less than the grace; the disarmed timer must not fire.
        wait(for: [neverFires], timeout: 1.0)
    }

    /// A half-built session (inserted but not yet dropped) keeps the map
    /// non-empty, so NO idle timer is armed — the worker never exits out from
    /// under a settling session (plan §5 M3: the 10 s relay-accept bound keeps
    /// such a session in the map until it completes or times out).
    func testIdleExitDeferredWhileSessionLive() throws {
        let dir = try tempMailboxesDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let neverFires = expectation(description: "no idle-exit while a session is live")
        neverFires.isInverted = true
        let mgr = try makeManager(mailboxesDir: dir, idleGracePeriod: 0.2) { neverFires.fulfill() }

        mgr.testHookInsertSession(mcpUuid: "A1B2C3D4E5F6")  // live, never dropped
        wait(for: [neverFires], timeout: 0.8)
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
        XCTAssertGreaterThan(MCPShim.handshakeMaxAttempts, 1,
                             "must retry the mid-handshake EOF race at least once")
        XCTAssertLessThanOrEqual(MCPShim.handshakeMaxAttempts, 10,
                                 "retry bound stays small; each attempt absorbs a full cold-launch")
        XCTAssertGreaterThan(MCPShim.workerWakeupTimeout, 0,
                             "wakeup wait is bounded, not infinite")
        XCTAssertLessThanOrEqual(MCPShim.workerWakeupTimeout, 30,
                                 "wakeup wait is short; the Unix handshake is the real readiness signal")
    }

}
