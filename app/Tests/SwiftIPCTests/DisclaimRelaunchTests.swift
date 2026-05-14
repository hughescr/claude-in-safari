import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// Tests for `DisclaimRelaunch`.
///
/// The full re-exec path (spawn + parent exit) cannot be exercised inside an
/// XCTest process — `exit(0)` would terminate the test runner and
/// `posix_spawn` with the disclaim attribute is a runtime-only TCC mechanism
/// that is not observable without a real sandbox / TCC database. These tests
/// therefore cover the surface that is unit-testable:
///
/// - The sentinel constants are stable.
/// - `disclaimAndRelaunchIfNeeded()` returns immediately (no spawn, no exit)
///   when the sentinel env var is already present — this is the most critical
///   invariant because it's the no-op guard preventing infinite re-exec loops.
///
/// Manual end-to-end verification is documented in `docs/PROTOCOL.md`
/// (TCC / Automation section) and the release smoke test procedure.
final class DisclaimRelaunchTests: XCTestCase {

    // MARK: - Sentinel constants

    /// The sentinel key must be the exact string the production code sets
    /// and checks. A typo here would break the no-loop guarantee.
    func testSentinelKey() {
        XCTAssertEqual(DisclaimRelaunch.sentinelEnvKey, "CSC_DISCLAIMED")
    }

    func testSentinelValue() {
        XCTAssertEqual(DisclaimRelaunch.sentinelEnvVal, "1")
    }

    // MARK: - Sentinel present → immediate return (no spawn, no exit)

    /// When `CSC_DISCLAIMED=1` is in the environment, calling
    /// `disclaimAndRelaunchIfNeeded()` must return without spawning a child
    /// or calling `exit`. This is the invariant that prevents infinite
    /// re-exec loops.
    ///
    /// We verify this by setting the env var, calling the function, and
    /// asserting the test is still alive afterwards. If the function
    /// called `exit(0)` the test would terminate (XCTest would report a
    /// crash / early exit), making the assertion unreachable.
    func testSentinelPresentNoOp() {
        // Set the sentinel in the current process's environment.
        // `setenv` is async-signal-safe and the simplest way to mutate
        // ProcessInfo's underlying env table.
        setenv(DisclaimRelaunch.sentinelEnvKey, DisclaimRelaunch.sentinelEnvVal, 1)
        defer {
            // Clean up so the env change doesn't bleed into other tests.
            unsetenv(DisclaimRelaunch.sentinelEnvKey)
        }

        // Verify ProcessInfo picks up the change.
        XCTAssertEqual(
            ProcessInfo.processInfo.environment[DisclaimRelaunch.sentinelEnvKey],
            DisclaimRelaunch.sentinelEnvVal,
            "ProcessInfo must reflect the setenv() change"
        )

        // Call the function. If the sentinel guard is working it returns
        // immediately. If it doesn't guard (and tries to spawn + exit),
        // the test process terminates and this assertion is never reached.
        DisclaimRelaunch.disclaimAndRelaunchIfNeeded()

        // If we reach here the function returned normally — the no-op guard works.
        XCTAssert(true, "disclaimAndRelaunchIfNeeded() returned normally when sentinel present")
    }

    // MARK: - ProcessInfo environment propagation sanity

    /// Confirm that `setenv` / `unsetenv` round-trip correctly through
    /// `ProcessInfo.processInfo.environment` in the test host. This is a
    /// precondition for the sentinel test above: if ProcessInfo doesn't
    /// pick up live env changes, the sentinel test would incorrectly pass
    /// even if the guard reads from a stale snapshot.
    func testSetenvRoundTrip() {
        let key = "CSC_TEST_ROUNDTRIP_\(UUID().uuidString.prefix(8))"
        let value = "roundtrip-ok"

        setenv(key, value, 1)
        XCTAssertEqual(ProcessInfo.processInfo.environment[key], value)

        unsetenv(key)
        XCTAssertNil(ProcessInfo.processInfo.environment[key])
    }
}
