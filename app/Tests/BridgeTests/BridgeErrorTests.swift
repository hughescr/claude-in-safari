import XCTest
@testable import ClaudeSafariConnector

/// Verifies the wire-code mapping for `BridgeError`. The values must stay
/// in sync with `src/errors/codes.ts`; if a TS edit changes a code,
/// these assertions catch it before the protocol diverges.
final class BridgeErrorTests: XCTestCase {

    func testAccessibilityDeniedMapsToPermissionDenied() {
        XCTAssertEqual(BridgeError.accessibilityDenied.errorCode, "permission_denied")
    }

    func testAppleEventsDeniedMapsToPermissionDenied() {
        let err = BridgeError.appleEventsDenied(bundleId: "com.apple.Safari")
        XCTAssertEqual(err.errorCode, "permission_denied")
    }

    func testAppleScriptFailedMapsToInternalError() {
        let err = BridgeError.appleScriptFailed(message: "syntax error", code: -2_741)
        XCTAssertEqual(err.errorCode, "internal_error")
    }

    func testUnsupportedKeyMapsToInvalidParams() {
        XCTAssertEqual(BridgeError.unsupportedKey("frobnitz").errorCode, "invalid_params")
    }

    func testInvalidInputMapsToInvalidParams() {
        XCTAssertEqual(BridgeError.invalidInput("negative size").errorCode, "invalid_params")
    }

    func testSafariNotRunningMapsToBrowserUnavailable() {
        XCTAssertEqual(BridgeError.safariNotRunning.errorCode, "browser_unavailable")
    }

    /// `noActiveWindow` and `webAreaNotFound` were split out from the
    /// catch-all `safariNotRunning` to distinguish "Safari running, no
    /// windows" and "Safari running, no WebArea" from "Safari not
    /// running at all" — the user-facing remediation differs and
    /// callers benefit from distinct wire codes.
    func testNoActiveWindowMapsToBrowserUnavailable() {
        XCTAssertEqual(BridgeError.noActiveWindow.errorCode, "browser_unavailable")
        XCTAssertTrue(BridgeError.noActiveWindow.description.contains("no open windows"))
    }

    func testWebAreaNotFoundMapsToInvariantViolation() {
        XCTAssertEqual(BridgeError.webAreaNotFound.errorCode, "invariant_violation")
        XCTAssertTrue(BridgeError.webAreaNotFound.description.contains("web area"))
    }

    /// Minimized / not-reachable map to `browser_unavailable` so client
    /// retry semantics match the soft transient cases — the user can
    /// unminimize or switch Spaces and retry.
    func testTargetWindowMinimizedMapsToBrowserUnavailable() {
        XCTAssertEqual(BridgeError.targetWindowMinimized.errorCode, "browser_unavailable")
        XCTAssertTrue(BridgeError.targetWindowMinimized.description.localizedCaseInsensitiveContains("minimized"))
    }

    func testTargetWindowNotReachableMapsToBrowserUnavailable() {
        XCTAssertEqual(BridgeError.targetWindowNotReachable.errorCode, "browser_unavailable")
        XCTAssertTrue(BridgeError.targetWindowNotReachable.description.localizedCaseInsensitiveContains("space"))
    }

    func testDescriptionsAreNonEmpty() {
        let cases: [BridgeError] = [
            .accessibilityDenied,
            .appleEventsDenied(bundleId: "com.apple.Safari"),
            .appleScriptFailed(message: "boom", code: 42),
            .unsupportedKey("zz"),
            .invalidInput("nope"),
            .safariNotRunning,
            .noActiveWindow,
            .webAreaNotFound,
            .targetWindowMinimized,
            .targetWindowNotReachable,
        ]
        for err in cases {
            XCTAssertFalse(err.description.isEmpty, "\(err) has empty description")
            XCTAssertEqual(err.errorDescription, err.description)
        }
    }

    func testEquatable() {
        XCTAssertEqual(BridgeError.accessibilityDenied, BridgeError.accessibilityDenied)
        XCTAssertEqual(
            BridgeError.appleEventsDenied(bundleId: "com.apple.Safari"),
            BridgeError.appleEventsDenied(bundleId: "com.apple.Safari")
        )
        XCTAssertNotEqual(
            BridgeError.appleEventsDenied(bundleId: "a"),
            BridgeError.appleEventsDenied(bundleId: "b")
        )
    }

    /// The `hint` associated value (Pass #9 addition) is part of the
    /// equatable identity: two `appleEventsDenied` cases with the same
    /// bundleId but different hints must not compare equal. Without this,
    /// a `1002`-derived denial (Safari Develop menu) would be
    /// indistinguishable from a `-1743`-derived one (Automation pane) at
    /// the type level, defeating the whole point of the override.
    func testAppleEventsDeniedHintIsPartOfEquatableIdentity() {
        let withoutHint = BridgeError.appleEventsDenied(bundleId: "com.apple.Safari")
        let withHint = BridgeError.appleEventsDenied(
            bundleId: "com.apple.Safari",
            hint: "Open Safari > Develop > Allow JavaScript from Apple Events."
        )
        XCTAssertNotEqual(withoutHint, withHint)
        // Same hint round-trips equal.
        let alsoWithHint = BridgeError.appleEventsDenied(
            bundleId: "com.apple.Safari",
            hint: "Open Safari > Develop > Allow JavaScript from Apple Events."
        )
        XCTAssertEqual(withHint, alsoWithHint)
    }

    /// The dispatcher's `mapBridgeError` (verified via the
    /// `WireProtocolClarityTests` suite) honors the optional hint: an
    /// `.appleEventsDenied` with a non-nil hint surfaces THAT string as
    /// `data.hint` rather than the default System-Settings boilerplate.
    /// Type-level sanity check here mirrors the public-API behavior.
    func testAppleEventsDeniedDescriptionReflectsHint() {
        let withDefault = BridgeError.appleEventsDenied(bundleId: "com.apple.Safari")
        XCTAssertTrue(withDefault.description.contains("System Settings"),
                      "default-hint description should reference System Settings")

        let withCustom = BridgeError.appleEventsDenied(
            bundleId: "com.apple.Safari",
            hint: "Open Safari > Develop > Allow JavaScript from Apple Events."
        )
        XCTAssertFalse(withCustom.description.contains("System Settings"),
                       "custom-hint description must NOT include the default System-Settings wording")
        XCTAssertTrue(withCustom.description.contains("Develop"),
                      "custom-hint description must surface the Safari-specific instruction")
    }
}
