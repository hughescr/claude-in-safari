import XCTest
@testable import ClaudeSafariConnector

/// Unit tests for `UIWindowClaim` — the shared advisory lock that ensures
/// exactly one MCP-server process shows the connector window.
///
/// These tests exercise the real `flock(2)` syscall against a temporary lock
/// file. They are safe to run in the test host because:
/// - The lock file path is process-unique (uses `ProcessInfo.processIdentifier`).
/// - Each test cleans up its lock file in `tearDown`.
/// - No AppKit objects are created.
final class UIWindowClaimTests: XCTestCase {

    // MARK: - Helpers

    /// A fresh path under NSTemporaryDirectory that's unique per test run.
    private var lockFilePath: String {
        let pid = ProcessInfo.processInfo.processIdentifier
        return NSTemporaryDirectory() + "ui-window-claim-test-\(pid).lock"
    }

    override func tearDown() {
        super.tearDown()
        // Best-effort cleanup: remove any lock file left by this test.
        // We don't care if the file doesn't exist — that's fine.
        try? FileManager.default.removeItem(atPath: lockFilePath)
    }

    // MARK: - Basic acquire / release

    func testFirstAcquireSucceeds() {
        let claim = UIWindowClaim(lockFilePath: lockFilePath)
        XCTAssertTrue(claim.tryAcquire(), "First tryAcquire on a fresh lock file must succeed")
    }

    func testSecondClaimOnSameFileIsBlocked() {
        // Two independent UIWindowClaim objects sharing the same file path
        // simulate two distinct processes racing for the window right.
        let first = UIWindowClaim(lockFilePath: lockFilePath)
        let second = UIWindowClaim(lockFilePath: lockFilePath)

        XCTAssertTrue(first.tryAcquire(), "First claim must succeed")
        XCTAssertFalse(second.tryAcquire(), "Second claim on same file must fail (EWOULDBLOCK)")
    }

    func testReleaseAllowsReacquire() {
        // Sequence: first acquires → second is blocked → first releases →
        // second can now acquire.
        let first = UIWindowClaim(lockFilePath: lockFilePath)
        let second = UIWindowClaim(lockFilePath: lockFilePath)

        XCTAssertTrue(first.tryAcquire(), "First claim must succeed")
        XCTAssertFalse(second.tryAcquire(), "Second claim must fail while first holds the lock")

        first.release()

        XCTAssertTrue(second.tryAcquire(), "After release, second claim must succeed")
    }

    func testAcquireIsIdempotentWithinSameProcess() {
        // Within one process, flock re-entrant calls on the same fd upgrade /
        // confirm the lock (not EWOULDBLOCK). A second tryAcquire() on the
        // *same* UIWindowClaim instance must succeed (process already holds it).
        let claim = UIWindowClaim(lockFilePath: lockFilePath)
        XCTAssertTrue(claim.tryAcquire(), "First acquire must succeed")
        XCTAssertTrue(claim.tryAcquire(), "Re-acquire on same fd must succeed (process already holds flock)")
    }

    func testReleaseIsIdempotent() {
        // Calling release() twice must not crash or produce unexpected state.
        let claim = UIWindowClaim(lockFilePath: lockFilePath)
        XCTAssertTrue(claim.tryAcquire())
        claim.release()
        claim.release()   // second release must be a no-op
    }

    // MARK: - Fallback (nil path / unavailable App Group)

    func testNilPathFallbackAlwaysAcquires() {
        // When the App Group container is unavailable (path == nil) the claim
        // degrades gracefully: tryAcquire() always returns true.
        let claim = UIWindowClaim(lockFilePath: nil)
        XCTAssertTrue(claim.tryAcquire(), "nil-path claim must always succeed (graceful fallback)")
        XCTAssertTrue(claim.tryAcquire(), "nil-path claim must always succeed on repeated calls")
    }

    func testNilPathReleaseDoesNotCrash() {
        let claim = UIWindowClaim(lockFilePath: nil)
        claim.release()   // must be a no-op, not a crash
    }

    // MARK: - makeForAppGroup factory

    func testMakeForAppGroupReturnsValidClaim() {
        // The App Group container may or may not be available in the test
        // environment (it's available when the test host has App Group
        // entitlements, which the ConnectorTests target does). Either way,
        // the factory must return a non-nil object and tryAcquire must not crash.
        let claim = UIWindowClaim.makeForAppGroup(appGroupId: AppConstants.appGroupId)
        // We can't assert the result (depends on the sandbox environment),
        // but we can assert the call completes without crashing.
        _ = claim.tryAcquire()
        claim.release()
    }
}
