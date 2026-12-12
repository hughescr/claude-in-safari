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
        XCTAssertEqual(BridgeError.safariProcessUnverified.errorCode, "browser_unavailable")
    }

    func testDescriptionsAreNonEmpty() {
        let cases: [BridgeError] = [
            .accessibilityDenied,
            .appleEventsDenied(bundleId: "com.apple.Safari"),
            .appleScriptFailed(message: "boom", code: 42),
            .unsupportedKey("zz"),
            .invalidInput("nope"),
            .safariNotRunning,
            .safariProcessUnverified,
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

    /// The description of an `appleEventsDenied` error points at System
    /// Settings, where the Automation grant lives.
    func testAppleEventsDeniedDescriptionReferencesSystemSettings() {
        let err = BridgeError.appleEventsDenied(bundleId: "com.apple.Safari")
        XCTAssertTrue(err.description.contains("System Settings"),
                      "description should reference System Settings")
    }
}
