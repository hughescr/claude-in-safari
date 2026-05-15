import XCTest
@testable import ClaudeSafariConnector

/// Tests the `escapeForAppleScriptString` helper. The bridge interpolates
/// caller-provided JS source into a `do JavaScript "<text>"` AppleScript
/// literal, so escaping bugs would let user input break out of the string
/// and inject AppleScript commands.
final class AppleScriptBridgeTests: XCTestCase {

    func testEscapesBackslashFirst() {
        // Backslash must be escaped before quotes; otherwise `\"` produced
        // by the quote pass would be re-mangled to `\\"` by the
        // backslash pass and yield a literal backslash in the output.
        let result = AppleScriptBridge.escapeForAppleScriptString("a\\b")
        XCTAssertEqual(result, "a\\\\b")
    }

    func testEscapesDoubleQuote() {
        let result = AppleScriptBridge.escapeForAppleScriptString("hello \"world\"")
        XCTAssertEqual(result, "hello \\\"world\\\"")
    }

    func testEscapesNewlineAndTab() {
        let result = AppleScriptBridge.escapeForAppleScriptString("line1\nline2\tindented")
        XCTAssertEqual(result, "line1\\nline2\\tindented")
    }

    func testEscapesCarriageReturn() {
        let result = AppleScriptBridge.escapeForAppleScriptString("a\rb")
        XCTAssertEqual(result, "a\\rb")
    }

    func testPassesThroughUnicode() {
        let result = AppleScriptBridge.escapeForAppleScriptString("hé llo 🌍")
        XCTAssertEqual(result, "hé llo 🌍")
    }

    func testHandlesCombinedSpecialChars() {
        // The classic injection probe: a backslash, a quote, and a newline.
        let input = "x\\y\"z\n"
        let escaped = AppleScriptBridge.escapeForAppleScriptString(input)
        XCTAssertEqual(escaped, "x\\\\y\\\"z\\n")
    }

    func testEmptyString() {
        XCTAssertEqual(AppleScriptBridge.escapeForAppleScriptString(""), "")
    }

    // MARK: - mapAppleScriptErrorCode

    /// `-1743` is the canonical "Automation pane has not been granted for
    /// this app/target" code. The bridge must surface it as
    /// `appleEventsDenied` (no extra hint) so the dispatcher's
    /// `mapBridgeError` emits `requires: "apple_events_grant"` with the
    /// default System-Settings remediation message.
    func testMapsMinus1743ToAppleEventsDenied() {
        let target = "com.apple.Safari"
        let err = AppleScriptBridge.mapAppleScriptErrorCode(-1_743, message: "ignored", target: target)
        guard case .appleEventsDenied(let bundleId, let hint) = err else {
            XCTFail("expected appleEventsDenied for -1743, got \(err)")
            return
        }
        XCTAssertEqual(bundleId, target)
        XCTAssertNil(hint, "no override hint for the canonical Automation-denial code")
        XCTAssertEqual(err.errorCode, "permission_denied")
    }

    /// -1743 stays an Automation denial regardless of the JS-call flag —
    /// it's an unconditional Apple Events permission code, not Safari's
    /// Develop-menu toggle. Defends against a future change accidentally
    /// gating it on `isJavaScriptCall`.
    func testMapsMinus1743ToAppleEventsDeniedEvenInJSContext() {
        let err = AppleScriptBridge.mapAppleScriptErrorCode(
            -1_743,
            message: "ignored",
            target: "com.apple.Safari",
            isJavaScriptCall: true
        )
        guard case .appleEventsDenied = err else {
            XCTFail("expected appleEventsDenied for -1743 in JS context, got \(err)")
            return
        }
    }

    /// `-10005` (`errAENotPermittedToSend`) is the older variant of the
    /// same denial. Some macOS releases / inter-app paths surface it
    /// instead of `-1743`. Same mapping target — `appleEventsDenied`
    /// without a hint override.
    func testMapsMinus10005ToAppleEventsDenied() {
        let target = "com.apple.Safari"
        let err = AppleScriptBridge.mapAppleScriptErrorCode(-10_005, message: "ignored", target: target)
        guard case .appleEventsDenied(let bundleId, let hint) = err else {
            XCTFail("expected appleEventsDenied for -10005, got \(err)")
            return
        }
        XCTAssertEqual(bundleId, target)
        XCTAssertNil(hint, "no override hint for the older Automation-denial code")
        XCTAssertEqual(err.errorCode, "permission_denied")
    }

    /// Review pass #10 — `1002` is the Safari-specific code returned by
    /// `do JavaScript` when the user has not toggled "Develop > Allow
    /// JavaScript from Apple Events". The mapping is now narrowed: the
    /// bridge only treats `1002` as a permissions denial when the caller
    /// passes `isJavaScriptCall: true`. The remediation lives inside
    /// Safari's menu (not System Settings), so the bridge attaches a
    /// custom hint that the dispatcher surfaces as `data.hint`. Wire-level
    /// code is still `permission_denied`.
    func testMaps1002ToAppleEventsDeniedWithJavaScriptHintWhenJSContext() {
        let target = "com.apple.Safari"
        let err = AppleScriptBridge.mapAppleScriptErrorCode(
            1_002,
            message: "ignored",
            target: target,
            isJavaScriptCall: true
        )
        guard case .appleEventsDenied(let bundleId, let hint) = err else {
            XCTFail("expected appleEventsDenied for 1002 in JS context, got \(err)")
            return
        }
        XCTAssertEqual(bundleId, target)
        XCTAssertNotNil(hint, "1002 must carry a Safari-specific hint when from do JavaScript")
        XCTAssertTrue(hint?.contains("Develop") == true,
                      "hint should mention the Develop menu, got: \(hint ?? "nil")")
        XCTAssertTrue(hint?.contains("JavaScript from Apple Events") == true,
                      "hint should mention 'JavaScript from Apple Events', got: \(hint ?? "nil")")
        XCTAssertEqual(err.errorCode, "permission_denied")
    }

    /// Review pass #10 — outside the `do JavaScript` path, `1002` is a
    /// generic AppleScript application error (wrong argument count, syntax
    /// errors, etc.). Misclassifying it as a "Develop menu" denial would
    /// confuse the user about a problem that has nothing to do with the
    /// Safari JS toggle. The mapper now falls through to
    /// `appleScriptFailed` when `isJavaScriptCall` is false — the
    /// dispatcher then emits `internal_error` carrying the underlying
    /// AppleScript message.
    func testMaps1002ToAppleScriptFailedWhenNotJSContext() {
        let target = "com.apple.Safari"
        let err = AppleScriptBridge.mapAppleScriptErrorCode(
            1_002,
            message: "Some application isn't running",
            target: target,
            isJavaScriptCall: false
        )
        guard case .appleScriptFailed(let msg, let code) = err else {
            XCTFail("expected appleScriptFailed for 1002 in non-JS context, got \(err)")
            return
        }
        XCTAssertEqual(msg, "Some application isn't running")
        XCTAssertEqual(code, 1_002)
        XCTAssertEqual(err.errorCode, "internal_error")
    }

    /// Default value of `isJavaScriptCall` is `false`. A bare call (without
    /// the flag) must NOT classify 1002 as a permission denial — the safe
    /// default is "treat as generic AppleScript error".
    func testMaps1002WithDefaultIsAppleScriptFailed() {
        let err = AppleScriptBridge.mapAppleScriptErrorCode(1_002, message: "ignored", target: "x")
        guard case .appleScriptFailed = err else {
            XCTFail("expected default 1002 to be appleScriptFailed, got \(err)")
            return
        }
    }

    /// Negative control: an unrelated AppleScript error code (e.g. a
    /// generic syntax error) must NOT map to `appleEventsDenied`. The
    /// bridge should surface it as `appleScriptFailed` so the dispatcher
    /// emits `internal_error` rather than `permission_denied`.
    func testMapsUnrelatedCodeToAppleScriptFailed() {
        let err = AppleScriptBridge.mapAppleScriptErrorCode(-2_741, message: "syntax error", target: "x")
        guard case .appleScriptFailed(let msg, let code) = err else {
            XCTFail("expected appleScriptFailed for -2741, got \(err)")
            return
        }
        XCTAssertEqual(msg, "syntax error")
        XCTAssertEqual(code, -2_741)
        XCTAssertEqual(err.errorCode, "internal_error")
    }

    /// The bridge's description text honors the optional hint override:
    /// for the 1002 case (Safari Develop-menu remediation), the hint
    /// replaces the default System-Settings boilerplate so log lines
    /// surface the right fix-up path.
    func testDescriptionUsesOverrideHintFor1002() {
        let err = AppleScriptBridge.mapAppleScriptErrorCode(
            1_002,
            message: "ignored",
            target: "com.apple.Safari",
            isJavaScriptCall: true
        )
        XCTAssertTrue(err.description.contains("Develop"),
                      "description must surface the Safari-specific hint, got: \(err.description)")
    }

    // MARK: - setSafariWindowFront

    /// `setSafariWindowFront(windowId:)` builds the Safari `set index of
    /// window id N to 1` AppleScript exactly so Safari reorders the
    /// matching window to the front WITHOUT calling `activate` (which
    /// would foreground Safari and steal keyboard focus from the user).
    func testSetSafariWindowFront_emitsSetIndexOneScript() throws {
        let bridge = AppleScriptBridge()
        var seenSource: String?
        var seenTarget: String?
        var seenIsJS: Bool?
        bridge.executeAppleScriptOverride = { source, target, isJS in
            seenSource = source
            seenTarget = target
            seenIsJS = isJS
            return NSAppleEventDescriptor.null()
        }
        try bridge.setSafariWindowFront(windowId: 42)

        // The crucial invariant: `set index of window id N to 1`. If a
        // future refactor accidentally adds `activate` to this script,
        // Safari will come forward and steal focus — exactly what the
        // whole architecture is trying to avoid.
        XCTAssertNotNil(seenSource)
        XCTAssertTrue(seenSource?.contains("set index of window id 42 to 1") == true,
                      "script must reorder window 42 to index 1, got: \(seenSource ?? "nil")")
        // Guard against a regression that adds `activate` to the script.
        XCTAssertFalse(seenSource?.contains("activate") == true,
                       "setSafariWindowFront MUST NOT call `activate` — that would foreground Safari")
        XCTAssertEqual(seenTarget, AppleScriptBridge.safariBundleId)
        // `set index` is not a `do JavaScript` call — surfacing `1002`
        // from it must NOT be misclassified as a Develop-menu denial.
        XCTAssertEqual(seenIsJS, false)
    }

    /// Invalid windowId (non-positive) is rejected at the bridge before
    /// any AppleScript is generated. Apple Events have non-trivial cost
    /// (consent prompt on first use, IPC round-trip every call) — bad
    /// inputs should fail fast.
    func testSetSafariWindowFront_rejectsZeroAndNegativeIds() {
        let bridge = AppleScriptBridge()
        var overrideInvoked = false
        bridge.executeAppleScriptOverride = { _, _, _ in
            overrideInvoked = true
            return NSAppleEventDescriptor.null()
        }
        for id in [0, -1, -42] {
            do {
                try bridge.setSafariWindowFront(windowId: id)
                XCTFail("expected invalidInput for windowId=\(id)")
            } catch let err as BridgeError {
                guard case .invalidInput = err else {
                    XCTFail("expected invalidInput, got \(err)")
                    return
                }
            } catch {
                XCTFail("expected BridgeError, got \(error)")
            }
        }
        XCTAssertFalse(overrideInvoked,
                       "AppleScript engine must not be invoked for invalid windowIds")
    }

    /// AppleScript errors (e.g. "Can't get window id N" when the window
    /// was closed between the JS resolve hop and the AE call) propagate
    /// up as `appleScriptFailed`. The dispatcher swallows these so the
    /// user-visible behavior is just "events reach the wrong Safari
    /// window" rather than a tool failure — but the bridge itself
    /// surfaces them honestly.
    func testSetSafariWindowFront_propagatesAppleScriptFailure() {
        let bridge = AppleScriptBridge()
        bridge.executeAppleScriptOverride = { _, _, _ in
            throw BridgeError.appleScriptFailed(
                message: "Safari got an error: Can't get window id 42.",
                code: -1728
            )
        }
        do {
            try bridge.setSafariWindowFront(windowId: 42)
            XCTFail("expected appleScriptFailed")
        } catch let err as BridgeError {
            guard case .appleScriptFailed(_, let code) = err else {
                XCTFail("expected appleScriptFailed, got \(err)")
                return
            }
            XCTAssertEqual(code, -1728)
        } catch {
            XCTFail("expected BridgeError, got \(error)")
        }
    }

    /// Apple Events denial (`-1743`) propagates as `appleEventsDenied`
    /// — the dispatcher then surfaces it to the MCP caller with
    /// `requires: apple_events_grant`. Tested at the
    /// `mapAppleScriptErrorCode` level too, but worth a bridge-level
    /// integration check.
    func testSetSafariWindowFront_propagatesAppleEventsDenied() {
        let bridge = AppleScriptBridge()
        bridge.executeAppleScriptOverride = { _, target, _ in
            throw BridgeError.appleEventsDenied(bundleId: target)
        }
        do {
            try bridge.setSafariWindowFront(windowId: 42)
            XCTFail("expected appleEventsDenied")
        } catch let err as BridgeError {
            guard case .appleEventsDenied(let bundleId, _) = err else {
                XCTFail("expected appleEventsDenied, got \(err)")
                return
            }
            XCTAssertEqual(bundleId, AppleScriptBridge.safariBundleId)
        } catch {
            XCTFail("expected BridgeError, got \(error)")
        }
    }
}
