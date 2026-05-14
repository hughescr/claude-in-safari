import CoreGraphics
import XCTest
@testable import ClaudeSafariConnector

/// Tests for `SafariUIQueries`. We can't drive a real Safari process from
/// xctest, so these focus on:
///
///   - the override seams (`safariPidOverride`, `webAreaFrameOverride`)
///     that the dispatcher's unit tests rely on to inject known values, and
///   - the viewport→screen coordinate translation, which is pure math.
///
/// The real AX queries (`safariWebAreaScreenFrame(pid:)` against a live
/// Safari) are exercised by the manual smoke procedure in
/// `docs/MANUAL_SMOKE.md` — XCTest doesn't have Accessibility access in
/// the test-runner sandbox, so a unit test that exercised AX directly
/// would either need an entitlement grant we don't have or would just
/// observe denial paths.
final class SafariUIQueriesTests: XCTestCase {

    override func tearDown() {
        super.tearDown()
        SafariUIQueries.safariPidOverride = nil
        SafariUIQueries.webAreaFrameOverride = nil
        SafariUIQueries.webAreaInWindowOverride = nil
        SafariUIQueries.setMainWindowOverride = nil
        SafariUIQueries.setMainWindowOutcomeOverride = nil
        SafariUIQueries.setMainWindowCalls.removeAll()
    }

    // MARK: - PID override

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

    // MARK: - WebArea frame override

    func testWebAreaFrameOverrideReturnsInjectedValue() {
        let rect = CGRect(x: 100, y: 200, width: 1280, height: 720)
        SafariUIQueries.webAreaFrameOverride = rect
        let result = SafariUIQueries.safariWebAreaScreenFrame(pid: 12345)
        XCTAssertEqual(result, rect)
    }

    // MARK: - Window-scoped WebArea lookup

    /// The window-scoped variant routes through the
    /// `webAreaInWindowOverride` closure, which receives the requested
    /// `matchingScreenRect` and decides what WebArea to report inside
    /// it. This models the production AX call:
    /// `safariWebAreaScreenFrame(forWindowOf:matchingScreenRect:)`
    /// finds the AX window with the most overlap, then descends into
    /// its subtree to find the AXWebArea.
    func testWebAreaInWindowOverride_routesByMatchingRect() {
        // Simulate a multi-window setup: window A at (0,0,800,600) has
        // its WebArea slightly inset (sidebar on the left); window B at
        // (900,150,800,600) has no sidebar.
        SafariUIQueries.webAreaInWindowOverride = { rect in
            if rect.origin.x < 500 {
                return CGRect(x: rect.origin.x + 240, y: rect.origin.y + 80,
                              width: rect.width - 240, height: rect.height - 80)
            } else {
                return CGRect(x: rect.origin.x, y: rect.origin.y + 80,
                              width: rect.width, height: rect.height - 80)
            }
        }
        let windowA = CGRect(x: 0, y: 0, width: 800, height: 600)
        let windowB = CGRect(x: 900, y: 150, width: 800, height: 600)

        let webAreaA = SafariUIQueries.safariWebAreaScreenFrame(
            forWindowOf: 12345,
            matchingScreenRect: windowA
        )
        XCTAssertEqual(webAreaA, CGRect(x: 240, y: 80, width: 560, height: 520),
                       "window A WebArea must reflect the simulated left sidebar")

        let webAreaB = SafariUIQueries.safariWebAreaScreenFrame(
            forWindowOf: 12345,
            matchingScreenRect: windowB
        )
        XCTAssertEqual(webAreaB, CGRect(x: 900, y: 230, width: 800, height: 520),
                       "window B WebArea must reflect the no-sidebar layout")
    }

    /// The window-scoped variant falls through to the legacy
    /// `webAreaFrameOverride` when no window-aware override is set.
    /// This keeps single-rect tests working unchanged.
    func testWebAreaInWindow_fallsThroughToLegacyWhenNoWindowOverride() {
        let legacy = CGRect(x: 50, y: 80, width: 1280, height: 720)
        SafariUIQueries.webAreaFrameOverride = legacy
        let result = SafariUIQueries.safariWebAreaScreenFrame(
            forWindowOf: 12345,
            matchingScreenRect: CGRect(x: 900, y: 150, width: 800, height: 600)
        )
        XCTAssertEqual(result, legacy)
    }

    /// Returning nil from the window-aware override simulates
    /// "no AX window overlaps the requested rect" or "no AXWebArea in
    /// the matched window subtree". The dispatcher uses this signal to
    /// surface `noActiveWindow`/`webAreaNotFound` rather than guessing.
    func testWebAreaInWindow_nilSimulatesNoMatch() {
        SafariUIQueries.webAreaInWindowOverride = { _ in nil }
        let result = SafariUIQueries.safariWebAreaScreenFrame(
            forWindowOf: 12345,
            matchingScreenRect: CGRect(x: 100, y: 100, width: 800, height: 600)
        )
        XCTAssertNil(result)
    }

    // MARK: - Coordinate conversion

    func testViewportToScreenTranslatesByOrigin() {
        let frame = CGRect(x: 100, y: 250, width: 1280, height: 720)
        // Viewport (0, 0) → top-left of the WebArea.
        XCTAssertEqual(
            SafariUIQueries.viewportToScreen(CGPoint(x: 0, y: 0), webAreaFrame: frame),
            CGPoint(x: 100, y: 250)
        )
        // Viewport (50, 60) → frame.origin + (50, 60).
        XCTAssertEqual(
            SafariUIQueries.viewportToScreen(CGPoint(x: 50, y: 60), webAreaFrame: frame),
            CGPoint(x: 150, y: 310)
        )
        // Negative viewport values map to screen points above/left of the
        // WebArea (used for hover-into-chrome cases, even though we don't
        // support those in the tool surface).
        XCTAssertEqual(
            SafariUIQueries.viewportToScreen(CGPoint(x: -10, y: -20), webAreaFrame: frame),
            CGPoint(x: 90, y: 230)
        )
    }

    func testViewportToScreenIsNotClampedToFrame() {
        // The function does not clamp — it's a pure translate. The caller
        // is responsible for keeping the viewport coord in-bounds; we
        // explicitly document that out-of-bounds (or negative) inputs map
        // through linearly so tests that compute centers near edges
        // don't have to special-case the boundary.
        let frame = CGRect(x: 0, y: 0, width: 100, height: 100)
        XCTAssertEqual(
            SafariUIQueries.viewportToScreen(CGPoint(x: 999, y: 999), webAreaFrame: frame),
            CGPoint(x: 999, y: 999)
        )
    }
}
