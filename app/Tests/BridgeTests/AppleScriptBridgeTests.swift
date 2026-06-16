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

    /// `setSafariWindowFront(matchingTabURL:)` builds the iterate-windows-
    /// and-match-by-URL AppleScript exactly. The crucial invariants:
    ///   - the script uses `URL of current tab of w` (the documented
    ///     Safari AppleScript property),
    ///   - it calls `set index of w to 1` (NOT `activate`) so Safari
    ///     reorders without coming to the macOS foreground.
    func testSetSafariWindowFront_emitsIterateAndMatchScript() throws {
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
        try bridge.setSafariWindowFront(matchingTabURL: "https://example.com/page")

        XCTAssertNotNil(seenSource)
        // Must iterate Safari's windows looking up `URL of current tab`.
        XCTAssertTrue(seenSource?.contains("repeat with w in windows") == true,
                      "script must iterate Safari windows, got: \(seenSource ?? "nil")")
        XCTAssertTrue(seenSource?.contains("URL of current tab of w") == true,
                      "script must match on URL of current tab, got: \(seenSource ?? "nil")")
        XCTAssertTrue(seenSource?.contains("\"https://example.com/page\"") == true,
                      "script must embed the URL literal, got: \(seenSource ?? "nil")")
        XCTAssertTrue(seenSource?.contains("set index of w to 1") == true,
                      "script must reorder the matched window to index 1, got: \(seenSource ?? "nil")")
        XCTAssertTrue(seenSource?.contains("exit repeat") == true,
                      "script must stop after the first match, got: \(seenSource ?? "nil")")
        // Guard against a regression that adds `activate` to the script.
        XCTAssertFalse(seenSource?.contains("activate") == true,
                       "setSafariWindowFront MUST NOT call `activate` — that would foreground Safari")
        XCTAssertEqual(seenTarget, AppleScriptBridge.safariBundleId)
        // `set index` is not a `do JavaScript` call — surfacing `1002`
        // from it must NOT be misclassified as a Develop-menu denial.
        XCTAssertEqual(seenIsJS, false)
    }

    /// URLs with embedded double-quotes and backslashes are escaped so
    /// they don't break out of the AppleScript string literal. The
    /// bridge reuses `escapeForAppleScriptString` (the same helper used
    /// for `do JavaScript` payloads).
    func testSetSafariWindowFront_escapesQuotesAndBackslashes() throws {
        let bridge = AppleScriptBridge()
        var seenSource: String?
        bridge.executeAppleScriptOverride = { source, _, _ in
            seenSource = source
            return NSAppleEventDescriptor.null()
        }
        // Synthetic URL with a `"` and `\` in it. (Not a real URL — real
        // URLs would percent-encode these — but the escape MUST handle
        // them safely regardless to prevent literal-injection breakouts.)
        try bridge.setSafariWindowFront(matchingTabURL: #"https://x.test/a"b\c"#)

        XCTAssertNotNil(seenSource)
        // `"` becomes `\"`, `\` becomes `\\`. The raw quote and the raw
        // backslash must NOT appear unescaped inside the script literal.
        XCTAssertTrue(seenSource?.contains(#"\""#) == true,
                      "double-quote must be escaped, got: \(seenSource ?? "nil")")
        XCTAssertTrue(seenSource?.contains(#"\\"#) == true,
                      "backslash must be escaped, got: \(seenSource ?? "nil")")
    }

    /// Empty URL is rejected at the bridge before any AppleScript is
    /// generated. Apple Events have non-trivial cost (consent prompt on
    /// first use, IPC round-trip every call) — bad inputs should fail fast.
    func testSetSafariWindowFront_rejectsEmptyURL() {
        let bridge = AppleScriptBridge()
        var overrideInvoked = false
        bridge.executeAppleScriptOverride = { _, _, _ in
            overrideInvoked = true
            return NSAppleEventDescriptor.null()
        }
        do {
            try bridge.setSafariWindowFront(matchingTabURL: "")
            XCTFail("expected invalidInput for empty URL")
        } catch let err as BridgeError {
            guard case .invalidInput = err else {
                XCTFail("expected invalidInput, got \(err)")
                return
            }
        } catch {
            XCTFail("expected BridgeError, got \(error)")
        }
        XCTAssertFalse(overrideInvoked,
                       "AppleScript engine must not be invoked for empty URL")
    }

    /// URLs containing newlines or null bytes are rejected. These can't
    /// appear in well-formed URLs and would either inject extra
    /// AppleScript statements or terminate the literal mid-script.
    func testSetSafariWindowFront_rejectsNewlinesAndNullBytes() {
        let bridge = AppleScriptBridge()
        var overrideInvoked = false
        bridge.executeAppleScriptOverride = { _, _, _ in
            overrideInvoked = true
            return NSAppleEventDescriptor.null()
        }
        for bad in ["https://x.test/\nfoo", "https://x.test/\rfoo", "https://x.test/\0foo"] {
            do {
                try bridge.setSafariWindowFront(matchingTabURL: bad)
                XCTFail("expected invalidInput for URL containing control char")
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
                       "AppleScript engine must not be invoked for URLs with control chars")
    }

    /// AppleScript errors (e.g. `URL of current tab` accessor failed on
    /// some window state) propagate up as `appleScriptFailed`. The
    /// dispatcher swallows these so the user-visible behavior is just
    /// "events reach the wrong Safari window" rather than a tool failure
    /// — but the bridge itself surfaces them honestly.
    func testSetSafariWindowFront_propagatesAppleScriptFailure() {
        let bridge = AppleScriptBridge()
        bridge.executeAppleScriptOverride = { _, _, _ in
            throw BridgeError.appleScriptFailed(
                message: "Safari got an error: …",
                code: -1728
            )
        }
        do {
            try bridge.setSafariWindowFront(matchingTabURL: "https://example.com/")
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
            try bridge.setSafariWindowFront(matchingTabURL: "https://example.com/")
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

    // MARK: - frontWindowCurrentTabURL

    /// `frontWindowCurrentTabURL()` must send the exact script
    /// `tell application "Safari" to return URL of current tab of front window`
    /// with `isJavaScriptCall: false` and return the descriptor's stringValue.
    ///
    /// The strict no-activate invariant: the script must NOT contain
    /// `activate` — passive read only.
    func testFrontWindowCurrentTabURL_scriptShapeAndReturn() throws {
        let bridge = AppleScriptBridge()
        var seenSource: String?
        var seenTarget: String?
        var seenIsJS: Bool?
        bridge.executeAppleScriptOverride = { source, target, isJS in
            seenSource = source
            seenTarget = target
            seenIsJS = isJS
            // Return a descriptor with the test URL as its string value.
            let desc = NSAppleEventDescriptor(string: "https://current.example.test/page")
            return desc
        }
        let result = try bridge.frontWindowCurrentTabURL()

        XCTAssertEqual(result, "https://current.example.test/page",
                       "must return the descriptor's stringValue")
        // Script shape assertions.
        XCTAssertNotNil(seenSource)
        XCTAssertTrue(seenSource?.contains("URL of current tab of front window") == true,
                      "script must read URL of current tab, got: \(seenSource ?? "nil")")
        XCTAssertTrue(seenSource?.contains("tell application \"Safari\"") == true,
                      "script must target Safari, got: \(seenSource ?? "nil")")
        // The no-activate invariant.
        XCTAssertFalse(seenSource?.contains("activate") == true,
                       "frontWindowCurrentTabURL MUST NOT call `activate` — passive read only")
        // Not a JavaScript call — `1002` must not be misclassified.
        XCTAssertEqual(seenIsJS, false,
                       "frontWindowCurrentTabURL must pass isJavaScriptCall: false")
        XCTAssertEqual(seenTarget, AppleScriptBridge.safariBundleId)
    }

    /// When the descriptor has no string value (e.g. Safari returned nil),
    /// `frontWindowCurrentTabURL()` must return "" rather than crashing.
    func testFrontWindowCurrentTabURL_nilDescriptorStringValue_returnsEmpty() throws {
        let bridge = AppleScriptBridge()
        bridge.executeAppleScriptOverride = { _, _, _ in
            // NSAppleEventDescriptor.null() has no string value.
            return NSAppleEventDescriptor.null()
        }
        let result = try bridge.frontWindowCurrentTabURL()
        XCTAssertEqual(result, "",
                       "nil stringValue must produce empty string, not a crash")
    }

    /// Apple Events denied (`-1743`) propagates as `appleEventsDenied`.
    /// The dispatcher's key-window predicate treats any thrown error as
    /// predicate=false (JS fallback) — but the bridge itself surfaces the
    /// error correctly so callers can decide how to handle it.
    func testFrontWindowCurrentTabURL_appleEventsDenied_throws() {
        let bridge = AppleScriptBridge()
        bridge.executeAppleScriptOverride = { _, target, _ in
            throw BridgeError.appleEventsDenied(bundleId: target)
        }
        do {
            _ = try bridge.frontWindowCurrentTabURL()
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

    // MARK: - resizeSafariWindow (window op — front-window bounds)

    /// `resizeSafariWindow` is a WINDOW op (distinct from the mouse hot path):
    /// it emits a `set bounds of front window` Apple Event against Safari with
    /// top-left origin {0, 0, width, height}. It is NOT a `do JavaScript`
    /// call, so a transient `1002` from it must NOT be misclassified as a
    /// Develop-menu denial (`isJavaScriptCall == false`). The dispatcher pairs
    /// this with `setSafariWindowFront(matchingTabURL:)` so the FRONT window
    /// it resizes is the one owning the requested tab.
    func testResizeSafariWindow_emitsSetBoundsFrontWindow() throws {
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
        try bridge.resizeSafariWindow(width: 1280, height: 800)

        XCTAssertNotNil(seenSource)
        XCTAssertTrue(seenSource?.contains("set bounds of front window") == true,
                      "resize must set bounds of the front window, got: \(seenSource ?? "nil")")
        // Top-left origin {0,0}, bottom-right {width,height}.
        XCTAssertTrue(seenSource?.contains("{0, 0, 1280, 800}") == true,
                      "bounds must be {0, 0, width, height}, got: \(seenSource ?? "nil")")
        XCTAssertFalse(seenSource?.contains("activate") == true,
                       "resize MUST NOT call `activate`")
        XCTAssertEqual(seenTarget, AppleScriptBridge.safariBundleId)
        XCTAssertEqual(seenIsJS, false,
                       "set bounds is not a do-JavaScript call")
    }

    /// Non-positive dimensions are rejected before any Apple Event is sent.
    func testResizeSafariWindow_rejectsNonPositiveDimensions() {
        let bridge = AppleScriptBridge()
        var overrideInvoked = false
        bridge.executeAppleScriptOverride = { _, _, _ in
            overrideInvoked = true
            return NSAppleEventDescriptor.null()
        }
        XCTAssertThrowsError(try bridge.resizeSafariWindow(width: 0, height: 600)) { error in
            guard case .invalidInput = error as? BridgeError else {
                XCTFail("expected invalidInput for zero width, got \(error)")
                return
            }
        }
        XCTAssertFalse(overrideInvoked,
                       "bad dimensions must fail fast before any Apple Event")
    }
}
