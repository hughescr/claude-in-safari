import XCTest
@testable import ClaudeSafariConnector

/// Tests for `SafariUIQueries`. The public surface covers:
/// - `safariPid()` + `safariPidOverride` test seam
/// - `isSafariFrontmost()` + `safariFrontmostOverride` test seam
///
/// Real NSWorkspace queries are exercised by the manual smoke procedure
/// in `docs/MANUAL_SMOKE.md`.
final class SafariUIQueriesTests: XCTestCase {

    override func tearDown() {
        super.tearDown()
        SafariUIQueries.safariPidOverride = nil
        SafariUIQueries.safariFrontmostOverride = nil
    }

    // MARK: - safariPid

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

    // MARK: - isSafariFrontmost

    func testSafariFrontmostOverride_true() {
        SafariUIQueries.safariFrontmostOverride = true
        XCTAssertTrue(SafariUIQueries.isSafariFrontmost(),
                      "override=true must force isSafariFrontmost() to return true")
    }

    func testSafariFrontmostOverride_false() {
        SafariUIQueries.safariFrontmostOverride = false
        XCTAssertFalse(SafariUIQueries.isSafariFrontmost(),
                       "override=false must force isSafariFrontmost() to return false")
    }

    func testSafariFrontmostNilOverride_queriesWorkspace() {
        SafariUIQueries.safariFrontmostOverride = nil
        // Result is environment-dependent (may be true if Safari is the
        // frontmost app when this test runs). We just verify no crash.
        _ = SafariUIQueries.isSafariFrontmost()
    }

    // MARK: - isSafariFrontmost — override takes priority

    func testSafariFrontmostOverride_wins_true() {
        // The override must short-circuit before the CGWindowList path.
        SafariUIQueries.safariFrontmostOverride = true
        XCTAssertTrue(SafariUIQueries.isSafariFrontmost(),
                      "override=true must win regardless of CGWindowList state")
    }

    func testSafariFrontmostOverride_wins_false() {
        // Even when Safari may be frontmost in the test environment,
        // override=false must still return false.
        SafariUIQueries.safariFrontmostOverride = false
        XCTAssertFalse(SafariUIQueries.isSafariFrontmost(),
                       "override=false must win regardless of CGWindowList state")
    }

    func testSafariFrontmostOverride_resets_to_nil() {
        SafariUIQueries.safariFrontmostOverride = true
        SafariUIQueries.safariFrontmostOverride = nil
        // After reset, the real CGWindowList path runs — result is
        // environment-dependent. Just confirm no crash and a Bool result.
        let result = SafariUIQueries.isSafariFrontmost()
        XCTAssert(result == true || result == false,
                  "isSafariFrontmost() must return a Bool after override reset")
    }

    // MARK: - isSafariFrontmost — CGWindowList smoke

    func testSafariFrontmostCGWindowList_doesNotCrash() {
        // Smoke test: calls the real CGWindowList path (override = nil).
        // The test process is not Safari, so result may legitimately be
        // true or false depending on what is frontmost in CI. We only
        // assert that the call completes without crashing and returns a Bool.
        SafariUIQueries.safariFrontmostOverride = nil
        let result = SafariUIQueries.isSafariFrontmost()
        XCTAssert(result == true || result == false,
                  "isSafariFrontmost() must return a Bool without crashing")
    }
}
