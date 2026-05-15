import XCTest
@testable import ClaudeSafariConnector

/// Tests for `SafariUIQueries`. After the AX-revert, the entire public
/// surface is `safariPid()` + the `safariPidOverride` test seam; this
/// suite covers the override semantics. Real PID resolution
/// (`NSWorkspace.shared.runningApplications`) is exercised by the
/// manual smoke procedure in `docs/MANUAL_SMOKE.md`.
final class SafariUIQueriesTests: XCTestCase {

    override func tearDown() {
        super.tearDown()
        SafariUIQueries.safariPidOverride = nil
    }

    func testSafariPidOverrideReturnsInjectedValue() {
        SafariUIQueries.safariPidOverride = 12345
        XCTAssertEqual(SafariUIQueries.safariPid(), 12345)
    }

    func testSafariPidOverrideCanForceNil() {
        // Three-state override: `.some(nil)` simulates "Safari not running"
        // even when Safari is actually launched on the developer machine,
        // which is what some dispatcher tests need to exercise the
        // safariNotRunning branch deterministically.
        SafariUIQueries.safariPidOverride = .some(nil)
        XCTAssertNil(SafariUIQueries.safariPid())
    }

    func testSafariPidNilOverrideQueriesWorkspace() {
        SafariUIQueries.safariPidOverride = nil
        // Result may be nil (Safari not running) or a real PID. Either way
        // the call must not crash; we just exercise the path.
        _ = SafariUIQueries.safariPid()
    }
}
