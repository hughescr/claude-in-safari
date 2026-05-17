import CoreGraphics
import XCTest
@testable import ClaudeSafariConnector

/// Sanity-checks the static keycode table and the permission-gate behaviour.
/// We can't post real events from xctest (the runner has no Accessibility
/// grant), but we can verify the bridge throws cleanly when not permitted
/// and that the keycode lookup table is correct against published kVK_*
/// values in `<HIToolbox/Events.h>`.
final class CGEventBridgeTests: XCTestCase {

    override func tearDown() {
        super.tearDown()
        PermissionsHelper.accessibilityOverride = nil
    }

    // MARK: - Keycode mapping

    func testCommonKeysHaveExpectedKeyCodes() {
        // Spot-check a handful of well-known kVK values.
        XCTAssertEqual(CGEventBridge.keyCodeMap["return"], 0x24)
        XCTAssertEqual(CGEventBridge.keyCodeMap["enter"], 0x24)
        XCTAssertEqual(CGEventBridge.keyCodeMap["tab"], 0x30)
        XCTAssertEqual(CGEventBridge.keyCodeMap["space"], 0x31)
        XCTAssertEqual(CGEventBridge.keyCodeMap["backspace"], 0x33)
        XCTAssertEqual(CGEventBridge.keyCodeMap["delete"], 0x33)
        XCTAssertEqual(CGEventBridge.keyCodeMap["escape"], 0x35)
        XCTAssertEqual(CGEventBridge.keyCodeMap["esc"], 0x35)
    }

    func testArrowKeyCodes() {
        XCTAssertEqual(CGEventBridge.keyCodeMap["left"], 0x7B)
        XCTAssertEqual(CGEventBridge.keyCodeMap["right"], 0x7C)
        XCTAssertEqual(CGEventBridge.keyCodeMap["down"], 0x7D)
        XCTAssertEqual(CGEventBridge.keyCodeMap["up"], 0x7E)
    }

    func testLetterKeyCodesForCommonShortcuts() {
        XCTAssertEqual(CGEventBridge.keyCodeMap["a"], 0x00)
        XCTAssertEqual(CGEventBridge.keyCodeMap["c"], 0x08)
        XCTAssertEqual(CGEventBridge.keyCodeMap["v"], 0x09)
    }

    func testKeyCodeForNameIsCaseInsensitive() throws {
        let bridge = CGEventBridge()
        XCTAssertEqual(try bridge.keyCode(forName: "Return"), 0x24)
        XCTAssertEqual(try bridge.keyCode(forName: "ESC"), 0x35)
    }

    func testKeyCodeForUnknownNameThrows() {
        let bridge = CGEventBridge()
        XCTAssertThrowsError(try bridge.keyCode(forName: "frobnitz")) { error in
            guard case .unsupportedKey(let name) = error as? BridgeError else {
                XCTFail("expected unsupportedKey, got \(error)")
                return
            }
            XCTAssertEqual(name, "frobnitz")
        }
    }

    // MARK: - Permission gating
    //
    // The bridge requires a target PID in every method signature (for
    // keyboard routing via `postToPid` and for logging). Mouse actions
    // deliver via the HID event tap, not postToPid, but the permission
    // check runs BEFORE any post, so these tests pass an arbitrary
    // placeholder PID — the bridge always throws before reaching the
    // post call when permission is denied.
    private let placeholderPid: pid_t = 99999

    func testLeftClickThrowsWhenAccessibilityDenied() {
        PermissionsHelper.accessibilityOverride = false
        let bridge = CGEventBridge()
        XCTAssertThrowsError(try bridge.leftClick(at: .zero, targetPid: placeholderPid)) { error in
            XCTAssertEqual(error as? BridgeError, .accessibilityDenied)
        }
    }

    func testTypeTextThrowsWhenAccessibilityDenied() {
        PermissionsHelper.accessibilityOverride = false
        let bridge = CGEventBridge()
        XCTAssertThrowsError(try bridge.type(text: "hello", targetPid: placeholderPid)) { error in
            XCTAssertEqual(error as? BridgeError, .accessibilityDenied)
        }
    }

    func testPressKeyThrowsWhenAccessibilityDenied() {
        PermissionsHelper.accessibilityOverride = false
        let bridge = CGEventBridge()
        XCTAssertThrowsError(try bridge.pressKey(0x24, targetPid: placeholderPid)) { error in
            XCTAssertEqual(error as? BridgeError, .accessibilityDenied)
        }
    }

    func testMouseDragThrowsWhenAccessibilityDenied() {
        PermissionsHelper.accessibilityOverride = false
        let bridge = CGEventBridge()
        XCTAssertThrowsError(try bridge.mouseDrag(from: .zero, to: .zero, targetPid: placeholderPid)) { error in
            XCTAssertEqual(error as? BridgeError, .accessibilityDenied)
        }
    }

    func testRightClickThrowsWhenAccessibilityDenied() {
        PermissionsHelper.accessibilityOverride = false
        let bridge = CGEventBridge()
        XCTAssertThrowsError(try bridge.rightClick(at: .zero, targetPid: placeholderPid)) { error in
            XCTAssertEqual(error as? BridgeError, .accessibilityDenied)
        }
    }

    func testDoubleClickThrowsWhenAccessibilityDenied() {
        PermissionsHelper.accessibilityOverride = false
        let bridge = CGEventBridge()
        XCTAssertThrowsError(try bridge.doubleClick(at: .zero, targetPid: placeholderPid)) { error in
            XCTAssertEqual(error as? BridgeError, .accessibilityDenied)
        }
    }

    func testTripleClickThrowsWhenAccessibilityDenied() {
        PermissionsHelper.accessibilityOverride = false
        let bridge = CGEventBridge()
        XCTAssertThrowsError(try bridge.tripleClick(at: .zero, targetPid: placeholderPid)) { error in
            XCTAssertEqual(error as? BridgeError, .accessibilityDenied)
        }
    }

    func testPressKeyRejectsZeroTimes() {
        PermissionsHelper.accessibilityOverride = true
        let bridge = CGEventBridge()
        XCTAssertThrowsError(try bridge.pressKey(0x24, times: 0, targetPid: placeholderPid)) { error in
            guard case .invalidInput = error as? BridgeError else {
                XCTFail("expected invalidInput, got \(error)")
                return
            }
        }
    }
}
