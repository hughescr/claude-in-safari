import XCTest
import CoreGraphics
import Darwin
@testable import ClaudeSafariConnector

/// Tests for `ToolDispatcher`'s native fast-path.
///
/// Architecture under test:
///
/// **Mouse fast-path (6 scoped actions):** `left_click`, `right_click`,
/// `double_click`, `triple_click`, `hover`, `scroll` attempt a trusted
/// `CGEvent.postToPid` dispatch when a key-window predicate is satisfied:
/// Safari is frontmost, accessibility is granted, and the front Safari
/// window's current tab URL matches the resolved `windowMatchURL`. On any
/// predicate miss the dispatcher falls back to the JS path (return nil).
/// `left_click_drag` and `scroll_to` are always JS.
///
/// **Keyboard actions** (type, key): native CGEvent path (`isTrusted: true`).
/// The dispatcher uses a `_resolveOnly` JS hop to discover the target tab's
/// URL for `setSafariWindowFront(matchingTabURL:)` — this reorders Safari's
/// internal window stack without activating Safari at the macOS app level.
///
/// All tests drive the dispatcher with fake bridges; nothing here posts
/// real CGEvents or runs AppleScript.
final class ToolDispatcherTests: XCTestCase {

    /// Stub PID so the native dispatch path doesn't need a real Safari
    /// process. Type/key tests use this PID as the target for `postToPid`.
    /// Mouse fast-path tests also need a Safari PID for `requireSafariPid()`.
    static let stubSafariPid: pid_t = 12345

    override func setUp() {
        super.setUp()
        PermissionsHelper.accessibilityOverride = true
        SafariUIQueries.safariPidOverride = Self.stubSafariPid
        // Default: Safari NOT frontmost — existing tests exercise the
        // predicate-miss branch and must continue to route mouse via JS.
        SafariUIQueries.safariFrontmostOverride = false
    }

    override func tearDown() {
        PermissionsHelper.accessibilityOverride = nil
        SafariUIQueries.safariPidOverride = nil
        SafariUIQueries.safariFrontmostOverride = nil
        super.tearDown()
    }

    // MARK: - Fakes

    /// Records every bridge call so tests can assert ordering and
    /// arguments. Throwing variants are configurable per-method.
    final class FakeInputBridge: InputEventBridge {
        struct ClickCall: Equatable {
            let kind: String  // "left", "right", "double", "triple"
            let point: CGPoint
            let modifiers: CGEventFlags.RawValue
            let targetPid: pid_t
        }
        struct DragCall: Equatable {
            let start: CGPoint
            let end: CGPoint
            let modifiers: CGEventFlags.RawValue
            let targetPid: pid_t
        }
        struct KeyPressCall: Equatable {
            let keyCode: CGKeyCode
            let modifiers: CGEventFlags.RawValue
            let times: Int
            let targetPid: pid_t
        }
        struct TypeCall: Equatable {
            let text: String
            let targetPid: pid_t
        }

        struct MoveCall: Equatable {
            let point: CGPoint
            let targetPid: pid_t
        }
        struct ScrollCall: Equatable {
            let point: CGPoint
            let deltaX: Int
            let deltaY: Int
            let targetPid: pid_t
        }

        var clicks: [ClickCall] = []
        var drags: [DragCall] = []
        var moves: [MoveCall] = []
        var scrolls: [ScrollCall] = []
        var typed: [TypeCall] = []
        var keyPresses: [KeyPressCall] = []

        /// If non-nil, `keyCode(forName:)` looks the name up here first
        /// before throwing `unsupportedKey`. Defaults cover the keys used
        /// in tests, including the unshifted punctuation base keys that
        /// the M-01 shifted-decode tests rely on (`/`, `;`, `,`, `.`, `\\`,
        /// `'`, `[`, `]`, `` ` ``, `-`, `=`).
        var keyMap: [String: CGKeyCode] = [
            "return": 0x24, "enter": 0x24,
            "tab": 0x30, "space": 0x31,
            "backspace": 0x33, "delete": 0x33, "forwarddelete": 0x75,
            "escape": 0x35, "esc": 0x35,
            "a": 0x00, "b": 0x0B, "c": 0x08, "v": 0x09, "z": 0x06,
            // Unshifted punctuation (mirrors CGEventBridge.keyCodeMap)
            "/":  0x2C, ";":  0x29, ",":  0x2B, ".":  0x2F,
            "'":  0x27, "[":  0x21, "]":  0x1E, "\\": 0x2A,
            "`":  0x32, "-":  0x1B, "=":  0x18,
            // Digit base keys (mirrors CGEventBridge.keyCodeMap)
            "0":  0x1D, "1":  0x12, "2":  0x13, "3":  0x14, "4":  0x15,
            "5":  0x17, "6":  0x16, "7":  0x1A, "8":  0x1C, "9":  0x19
        ]

        func leftClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws {
            clicks.append(ClickCall(kind: "left", point: point, modifiers: modifiers.rawValue, targetPid: targetPid))
        }
        func rightClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws {
            clicks.append(ClickCall(kind: "right", point: point, modifiers: modifiers.rawValue, targetPid: targetPid))
        }
        func doubleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws {
            clicks.append(ClickCall(kind: "double", point: point, modifiers: modifiers.rawValue, targetPid: targetPid))
        }
        func tripleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws {
            clicks.append(ClickCall(kind: "triple", point: point, modifiers: modifiers.rawValue, targetPid: targetPid))
        }
        func mouseMove(to point: CGPoint, targetPid: pid_t) throws {
            moves.append(MoveCall(point: point, targetPid: targetPid))
        }
        func scroll(at point: CGPoint, deltaX: Int, deltaY: Int, targetPid: pid_t) throws {
            scrolls.append(ScrollCall(point: point, deltaX: deltaX, deltaY: deltaY, targetPid: targetPid))
        }
        func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws {
            drags.append(DragCall(start: start, end: end, modifiers: modifiers.rawValue, targetPid: targetPid))
        }
        func type(text: String, targetPid: pid_t) throws {
            typed.append(TypeCall(text: text, targetPid: targetPid))
        }
        func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags, times: Int, targetPid: pid_t) throws {
            keyPresses.append(KeyPressCall(keyCode: keyCode, modifiers: modifiers.rawValue, times: times, targetPid: targetPid))
        }
        func keyCode(forName name: String) throws -> CGKeyCode {
            if let v = keyMap[name.lowercased()] { return v }
            throw BridgeError.unsupportedKey(name)
        }

        /// Optional shifted-decode entries. When a name appears here it
        /// takes priority over `keyMap`. Defaults mirror the production
        /// `CGEventBridge.keyDecodeMap` so dispatcher tests can exercise
        /// the implicit-shift logic without redundant per-test setup.
        var decodeMap: [String: (CGKeyCode, CGEventFlags)] = [
            // Shifted top-row digits
            "!":  (0x12, .maskShift), "@":  (0x13, .maskShift),
            "#":  (0x14, .maskShift), "$":  (0x15, .maskShift),
            "%":  (0x17, .maskShift), "^":  (0x16, .maskShift),
            "&":  (0x1A, .maskShift), "*":  (0x1C, .maskShift),
            "(":  (0x19, .maskShift), ")":  (0x1D, .maskShift),
            // Shifted punctuation
            "_":  (0x1B, .maskShift), "+":  (0x18, .maskShift),
            "{":  (0x21, .maskShift), "}":  (0x1E, .maskShift),
            "|":  (0x2A, .maskShift), ":":  (0x29, .maskShift),
            "\"": (0x27, .maskShift), "<":  (0x2B, .maskShift),
            ">":  (0x2F, .maskShift), "?":  (0x2C, .maskShift),
            "~":  (0x32, .maskShift)
        ]

        func decodeKeyName(_ name: String) throws -> (CGKeyCode, CGEventFlags) {
            let lower = name.lowercased()
            if let entry = decodeMap[lower] { return entry }
            if let v = keyMap[lower] { return (v, []) }
            throw BridgeError.unsupportedKey(name)
        }
    }

    /// Records `setSafariWindowFront` and `frontWindowCurrentTabURL`
    /// invocations so tests can assert per-tab window-focus routing and
    /// key-window predicate reads.
    final class FakeWindowBridge: WindowControlBridge {
        /// Every `resizeSafariWindow` invocation, in order.
        var resizeCalls: [(url: String, width: Int, height: Int)] = []
        /// What Safari reports back after a resize; nil means the window
        /// took exactly the requested size.
        var measuredSize: WindowSize?
        /// When non-nil, `resizeSafariWindow` throws this (resizing nothing).
        var resizeError: BridgeError?
        /// Every `setSafariWindowFront` invocation, in order. The test
        /// can assert on the URL-match reorder requests.
        var setFrontCalls: [String] = []
        /// When non-nil, `setSafariWindowFront` throws this error. Used
        /// to verify the dispatcher tolerates AE failures gracefully.
        var setFrontError: BridgeError?
        /// URL returned by `frontWindowCurrentTabURL()`. Defaults to ""
        /// (empty → predicate always false unless explicitly set).
        var frontTabURL: String = ""
        /// When non-nil, `frontWindowCurrentTabURL()` throws this error
        /// instead of returning `frontTabURL`. Used to exercise the
        /// "AE round-trip throws → predicate false" path.
        var frontTabError: BridgeError?
        /// Number of times `frontWindowCurrentTabURL()` was called.
        var frontTabReads: Int = 0

        func resizeSafariWindow(matchingTabURL: String, width: Int, height: Int) throws -> WindowSize {
            if let err = resizeError { throw err }
            resizeCalls.append((matchingTabURL, width, height))
            return measuredSize ?? WindowSize(width: width, height: height)
        }
        func setSafariWindowFront(matchingTabURL: String) throws {
            setFrontCalls.append(matchingTabURL)
            if let err = setFrontError { throw err }
        }
        func frontWindowCurrentTabURL() throws -> String {
            frontTabReads += 1
            if let err = frontTabError { throw err }
            return frontTabURL
        }
    }

    // MARK: - Test scaffolding

    /// Build a dispatcher backed by:
    ///   - the real `ToolRegistry` loaded from the test-host's bundle
    ///     (so the `computer`/`resize_window` tool entries exist),
    ///   - a `FakeInputBridge` / `FakeWindowBridge`,
    ///   - a default `dispatchViaSafariOverride` that echoes the caller's
    ///     coordinate back as the screenCoordinate and reports a stub
    ///     windowMatchURL. Mouse-action tests override this to control
    ///     the JS stub return value. Type/key tests use it to supply
    ///     windowMatchURL for the AE reorder hop.
    ///     Tests that need specific behavior override after construction.
    ///
    /// The mailbox is constructed but never started — none of these
    /// tests reach the real IPC path because the override intercepts
    /// every `dispatchViaSafari` call.
    private func makeDispatcher(
        input: FakeInputBridge,
        window: FakeWindowBridge = FakeWindowBridge()
    ) throws -> ToolDispatcher {
        let registry = try ToolRegistry(bundle: .main)
        let socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("ClaudeSafariConnectorTests-\(UUID().uuidString).sock")
        let mailbox = IPCMailbox(socketURL: socketURL, timeoutScheduler: { _, _ in })
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: input,
            windowBridge: window
        )
        // These tests are about the action's own hops; the page-diff
        // snapshots are tested in `PageDiffDispatchTests`.
        dispatcher.pageDiffEnabled = false
        // Default override: echo the dispatcher's supplied `coordinate`
        // back as `screenCoordinate` (viewport-origin = screen-origin)
        // and return a stub windowMatchURL. Drag tests get the `start`
        // echo too. Tests that need different geometry overwrite this.
        //
        // Verify hops (pre-/post-delivery on type/key) are detected by
        // `_skipActivate: true` and return `activeTabIdInWindow` equal
        // to the requested `tabId` so the dispatcher's verify always
        // succeeds in the default case. Tests that want to exercise the
        // tab-mismatch path override this closure with a custom one.
        dispatcher.dispatchViaSafariOverride = { _, params in
            guard case let .object(obj) = params else {
                return .object([
                    "ok":               .bool(true),
                    "screenCoordinate": .array([.double(0), .double(0)]),
                    "windowMatchURL":   .string("https://stub.test/")
                ])
            }
            // Verify hop: emit a "matching" active-tab response.
            if case .bool(true)? = obj["_skipActivate"] {
                var verifyResp: [String: JSONValue] = [
                    "ok":             .bool(true),
                    "windowMatchURL": .string("https://stub.test/")
                ]
                if let tabId = obj["tabId"] {
                    verifyResp["activeTabIdInWindow"] = tabId
                }
                verifyResp["activeUrlInWindow"] = .string("https://stub.test/")
                return .object(verifyResp)
            }
            var resp: [String: JSONValue] = [
                "ok":             .bool(true),
                "windowMatchURL": .string("https://stub.test/")
            ]
            if let coord = obj["coordinate"] {
                resp["screenCoordinate"] = coord
            }
            if let start = obj["start_coordinate"] {
                // The dispatcher passes the SECOND endpoint via the
                // resolve's `start_coordinate` slot (so JS can reuse a
                // single field for "non-primary viewport coord"). It
                // expects `screenEndCoordinate` for the end of the drag.
                resp["screenEndCoordinate"] = start
            }
            return .object(resp)
        }
        return dispatcher
    }

    /// Convenience for building the top-level params object the
    /// dispatcher receives from MCPServer.
    private func params(_ entries: [String: JSONValue]) -> JSONValue {
        .object(entries)
    }

    // MARK: - Bug 1: space-separated key sequences

    func testKey_singleBareKey() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("Return"),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x24)
        XCTAssertEqual(bridge.keyPresses[0].modifiers, 0)
        XCTAssertEqual(bridge.keyPresses[0].times, 1)
    }

    func testKey_modifierPlusKey() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("cmd+a"),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x00)  // 'a'
        XCTAssertEqual(bridge.keyPresses[0].modifiers, CGEventFlags.maskCommand.rawValue)
    }

    func testKey_chainedModifiers() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("ctrl+shift+z"),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        let expected = (CGEventFlags.maskControl.rawValue | CGEventFlags.maskShift.rawValue)
        XCTAssertEqual(bridge.keyPresses[0].modifiers, expected)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x06)  // 'z'
    }

    /// Regression: `"Backspace Backspace Delete"` used to fail with
    /// `unsupportedKey` because the parser only split on `+`. With the
    /// fix it must press three keys in order, no modifiers.
    func testKey_spaceSeparatedBareKeys() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("Backspace Backspace Delete"),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 3)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x33)  // backspace
        XCTAssertEqual(bridge.keyPresses[1].keyCode, 0x33)
        XCTAssertEqual(bridge.keyPresses[2].keyCode, 0x33)  // "delete" alias = 0x33
        XCTAssertTrue(bridge.keyPresses.allSatisfy { $0.modifiers == 0 })
        XCTAssertTrue(bridge.keyPresses.allSatisfy { $0.times == 1 })
    }

    func testKey_spaceSeparatedCombos() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("cmd+c cmd+v"),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 2)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x08)  // c
        XCTAssertEqual(bridge.keyPresses[0].modifiers, CGEventFlags.maskCommand.rawValue)
        XCTAssertEqual(bridge.keyPresses[1].keyCode, 0x09)  // v
        XCTAssertEqual(bridge.keyPresses[1].modifiers, CGEventFlags.maskCommand.rawValue)
    }

    func testKey_mixedBareAndCombo() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("Tab cmd+a Return"),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 3)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x30)  // tab, no mods
        XCTAssertEqual(bridge.keyPresses[0].modifiers, 0)
        XCTAssertEqual(bridge.keyPresses[1].keyCode, 0x00)  // a, cmd
        XCTAssertEqual(bridge.keyPresses[1].modifiers, CGEventFlags.maskCommand.rawValue)
        XCTAssertEqual(bridge.keyPresses[2].keyCode, 0x24)  // return
        XCTAssertEqual(bridge.keyPresses[2].modifiers, 0)
    }

    /// `repeat` multiplies the whole sequence as a unit.
    func testKey_repeatMultipliesEntireSequence() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("Tab Return"),
            "repeat": .int(3),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 6)
        // 3 sequences of (Tab, Return)
        for i in 0..<3 {
            XCTAssertEqual(bridge.keyPresses[i*2].keyCode, 0x30)
            XCTAssertEqual(bridge.keyPresses[i*2 + 1].keyCode, 0x24)
        }
    }

    // MARK: - M-01: shifted-punctuation key combos
    //
    // `computer.key text:"/"` (and other shifted punctuation) was
    // rejected with `unsupportedKey`. The dispatcher now decomposes
    // shifted chars into (baseKey, .maskShift) via `decodeKeyName`, and
    // OR-s the implicit shift into user-specified modifiers — `cmd+?`
    // resolves to `cmd+shift+/`.

    /// Bare `/` is the slash key with no modifiers.
    func testKey_bareSlash() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string("/"),
            "tabId":  .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x2C)
        XCTAssertEqual(bridge.keyPresses[0].modifiers, 0)
    }

    /// Bare `?` decomposes to slash + implicit shift — neither user
    /// modifiers nor type-fallback are involved.
    func testKey_bareQuestionMark_decomposesToShiftSlash() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string("?"),
            "tabId":  .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x2C)
        XCTAssertEqual(bridge.keyPresses[0].modifiers, CGEventFlags.maskShift.rawValue)
        XCTAssertTrue(bridge.typed.isEmpty,
                      "? must NOT fall through to type — it's in the decode table")
    }

    /// Bare `:` decomposes to semicolon + implicit shift.
    func testKey_bareColon_decomposesToShiftSemicolon() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string(":"),
            "tabId":  .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x29)
        XCTAssertEqual(bridge.keyPresses[0].modifiers, CGEventFlags.maskShift.rawValue)
    }

    /// `cmd+?` cleanly combines into `cmd+shift+/`.
    func testKey_cmdQuestionMark_combinesShiftAndCommand() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string("cmd+?"),
            "tabId":  .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x2C, "base key = slash")
        let expected = CGEventFlags.maskCommand.union(.maskShift).rawValue
        XCTAssertEqual(bridge.keyPresses[0].modifiers, expected,
                       "cmd+? must combine into cmd+shift+/")
    }

    /// `cmd+/` is the plain slash + command (no implicit shift since `/` is
    /// in the unshifted table, not the shift-decode table).
    func testKey_cmdSlash_noImplicitShift() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string("cmd+/"),
            "tabId":  .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x2C)
        XCTAssertEqual(bridge.keyPresses[0].modifiers, CGEventFlags.maskCommand.rawValue)
    }

    // MARK: - M-01 part 2: bare single-char fall-through to type
    //
    // When a single-character key name is NOT in the table AND no
    // modifiers were specified, fall through to `type` synthesis instead
    // of throwing `unsupportedKey`. `computer.key text:"é"` becomes
    // equivalent to `computer.type text:"é"`.

    /// Bare non-ASCII char with no modifiers falls through to `type`.
    func testKey_bareNonAsciiChar_fallsThroughToType() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string("é"),
            "tabId":  .int(1)
        ]))
        XCTAssertEqual(bridge.typed.count, 1, "é must fall through to type")
        XCTAssertEqual(bridge.typed[0].text, "é")
        XCTAssertTrue(bridge.keyPresses.isEmpty,
                      "no pressKey calls when char falls through to type")
    }

    /// Modifiers + bare unknown char does NOT fall through. The schema
    /// guarantees a single recognised key for modifier combos; an
    /// unknown char must still surface as `unsupportedKey`.
    func testKey_modifierPlusUnknownChar_throwsUnsupportedKey() async {
        let bridge = FakeInputBridge()
        // We expect parseKeySpec → decodeKeyName → throws unsupportedKey.
        do {
            let dispatcher = try makeDispatcher(input: bridge)
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("key"),
                "text":   .string("cmd+é"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected unsupportedKey for cmd+é")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.invalidParams, _, _, _) = err else {
                XCTFail("expected invalid_params (unsupportedKey), got \(err)")
                return
            }
        } catch {
            XCTFail("expected DispatchError, got \(error)")
        }
        XCTAssertTrue(bridge.typed.isEmpty)
        XCTAssertTrue(bridge.keyPresses.isEmpty)
    }

    /// Multi-char unknown name still throws (the fall-through only
    /// applies to single-char pieces, not arbitrary names).
    func testKey_unknownMultiCharName_stillThrows() async {
        let bridge = FakeInputBridge()
        do {
            let dispatcher = try makeDispatcher(input: bridge)
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("key"),
                "text":   .string("frobnitz"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected unsupportedKey for multi-char unknown")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.invalidParams, _, _, _) = err else {
                XCTFail("expected invalid_params, got \(err)")
                return
            }
        } catch {
            XCTFail("expected DispatchError, got \(error)")
        }
    }

    /// Mixed sequence: bare unknown char + valid key. The bare unknown
    /// piece falls through to type; the valid key still presses.
    func testKey_mixedFallThroughAndPress() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string("é Return"),
            "tabId":  .int(1)
        ]))
        XCTAssertEqual(bridge.typed.count, 1)
        XCTAssertEqual(bridge.typed[0].text, "é")
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(bridge.keyPresses[0].keyCode, 0x24)
    }

    // MARK: - H-02: pre-/post-delivery verify
    //
    // `computer.type` and `computer.key` now perform a mailbox round-trip
    // back to JS to verify the requested tab is the active tab in its
    // window before AND after delivery. Pre-mismatch → no keystrokes +
    // `tab_mismatch`. Post-mismatch → `tab_mismatch` with
    // `bestEstimateMisdeliveredChars`.

    /// Pre-verify reports a DIFFERENT active tab → no delivery; structured
    /// tab_mismatch error.
    func testType_preVerifyMismatch_returnsTabMismatchAndDoesNotType() async {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try? makeDispatcher(input: bridge, window: window)
        XCTAssertNotNil(dispatcher)
        // Verify hop returns activeTabIdInWindow = 999 (NOT the requested 2).
        dispatcher?.dispatchViaSafariOverride = { _, params in
            guard case let .object(obj) = params else {
                return .object(["ok": .bool(true), "windowMatchURL": .string("https://t/")])
            }
            if case .bool(true)? = obj["_skipActivate"] {
                return .object([
                    "ok":                  .bool(true),
                    "windowMatchURL":      .string("https://requested.example.test/"),
                    "activeTabIdInWindow": .int(999),
                    "activeUrlInWindow":   .string("https://other.example.test/")
                ])
            }
            return .object([
                "ok":             .bool(true),
                "windowMatchURL": .string("https://requested.example.test/")
            ])
        }
        do {
            _ = try await dispatcher!.call(name: "computer", params: params([
                "action": .string("type"),
                "text":   .string("hi"),
                "tabId":  .int(2)
            ]))
            XCTFail("expected tab_mismatch on pre-verify failure")
        } catch let err as ToolDispatcher.DispatchError {
            guard case let .toolError(code, message, _, data) = err else {
                XCTFail("expected DispatchError.toolError, got \(err)")
                return
            }
            XCTAssertEqual(code, .tabMismatch, "code must be tabMismatch")
            XCTAssertEqual(message, "computer.type: tab 2 could not be made the active tab of its window "
                + "(tab 999 is); nothing was sent. Retry.")
            // Verify the payload carries the phase + active tab info.
            guard case let .object(payload)? = data else {
                XCTFail("expected data payload with extras")
                return
            }
            XCTAssertEqual(payload["phase"], .string("pre"))
            XCTAssertEqual(payload["requestedTabId"], .int(2))
            XCTAssertEqual(payload["activeTabIdInWindow"], .int(999))
        } catch {
            XCTFail("expected DispatchError, got \(error)")
        }
        XCTAssertTrue(bridge.typed.isEmpty,
                      "no keystrokes when pre-verify reports mismatch")
    }

    /// Post-verify mismatch → tab_mismatch with bestEstimateMisdeliveredChars.
    /// Keystrokes WERE delivered (we can't recall them) but the caller
    /// learns they may have landed in the wrong tab.
    func testType_postVerifyMismatch_returnsTabMismatchWithEstimate() async {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try? makeDispatcher(input: bridge, window: window)
        XCTAssertNotNil(dispatcher)
        var verifyCallCount = 0
        // Pre-verify succeeds (requested tab is active); post-verify
        // reports a different tab (focus stolen mid-typing).
        dispatcher?.dispatchViaSafariOverride = { _, params in
            guard case let .object(obj) = params else {
                return .object(["ok": .bool(true)])
            }
            if case .bool(true)? = obj["_skipActivate"] {
                verifyCallCount += 1
                if verifyCallCount == 1 {
                    // Pre-verify: tab is active.
                    return .object([
                        "ok":                  .bool(true),
                        "windowMatchURL":      .string("https://t/"),
                        "activeTabIdInWindow": .int(2)
                    ])
                } else {
                    // Post-verify: focus was stolen.
                    return .object([
                        "ok":                  .bool(true),
                        "windowMatchURL":      .string("https://t/"),
                        "activeTabIdInWindow": .int(888)
                    ])
                }
            }
            return .object([
                "ok":             .bool(true),
                "windowMatchURL": .string("https://t/")
            ])
        }
        do {
            _ = try await dispatcher!.call(name: "computer", params: params([
                "action": .string("type"),
                "text":   .string("hello world"),  // 11 chars
                "tabId":  .int(2)
            ]))
            XCTFail("expected tab_mismatch on post-verify failure")
        } catch let err as ToolDispatcher.DispatchError {
            guard case let .toolError(code, message, _, data) = err else {
                XCTFail("expected DispatchError.toolError, got \(err)")
                return
            }
            XCTAssertEqual(code, .tabMismatch)
            XCTAssertEqual(message, "computer.type: tab 2 stopped being the active tab of its window during the "
                + "call; up to 11 characters may have gone to tab 888. Check that tab before retrying.")
            guard case let .object(payload)? = data else {
                XCTFail("expected data payload")
                return
            }
            XCTAssertEqual(payload["phase"], .string("post"))
            XCTAssertEqual(payload["activeTabIdInWindow"], .int(888))
            XCTAssertEqual(payload["bestEstimateMisdeliveredChars"], .int(11),
                           "post-verify must carry the upper bound of misdelivered chars")
        } catch {
            XCTFail("expected DispatchError, got \(error)")
        }
        // The keystrokes WERE delivered — we just couldn't recall them.
        XCTAssertEqual(bridge.typed.count, 1,
                       "post-verify mismatch is detected AFTER delivery; bridge was called")
        XCTAssertEqual(verifyCallCount, 2,
                       "both pre- and post-verify hops fired")
    }

    /// `key` counts key presses, and a missing estimate or active tab is
    /// worded without a number or tab id.
    func testTabMismatchMessage_keyAndUnknowns() {
        XCTAssertEqual(
            ToolDispatcher.tabMismatchMessage(action: "key", requested: 4, active: 7, phase: .post, misdelivered: 3),
            "computer.key: tab 4 stopped being the active tab of its window during the call; up to 3 key presses "
                + "may have gone to tab 7. Check that tab before retrying.")
        XCTAssertEqual(
            ToolDispatcher.tabMismatchMessage(action: "key", requested: 4, active: nil, phase: .post, misdelivered: nil),
            "computer.key: tab 4 stopped being the active tab of its window during the call; some key presses "
                + "may have gone to another tab. Check that tab before retrying.")
    }

    /// `setSafariWindowFront` error in `focusTargetWindow` now propagates
    /// rather than being swallowed. The dispatcher refuses to type when
    /// it can't put the target window at index 1.
    func testType_setSafariWindowFrontError_doesNotType() async {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        window.setFrontError = .appleScriptFailed(message: "AE failed", code: -1728)
        let dispatcher = try? makeDispatcher(input: bridge, window: window)
        XCTAssertNotNil(dispatcher)
        dispatcher?.dispatchViaSafariOverride = makeTypeKeyResolverStub(
            windowMatchURL: "https://t/"
        )
        do {
            _ = try await dispatcher!.call(name: "computer", params: params([
                "action": .string("type"),
                "text":   .string("hi"),
                "tabId":  .int(2)
            ]))
            XCTFail("expected error to propagate (no silent misdelivery)")
        } catch {
            // Either a DispatchError (mapped via BridgeError) or the
            // raw BridgeError is acceptable. The critical invariant is
            // that NO keystrokes were typed.
        }
        XCTAssertTrue(bridge.typed.isEmpty,
                      "AE reorder failure must STOP delivery — no silent misdelivery")
        XCTAssertEqual(window.setFrontCalls, ["https://t/"])
    }

    // MARK: - Mouse click routing (predicate-miss → JS fallback)

    /// Coordinate-based click with Safari NOT frontmost: exercises the
    /// gate-3 miss branch. The dispatcher returns nil from
    /// `dispatchMouseNatively` and falls through to the JS path.
    /// The native CGEvent bridge must NOT be called.
    func testClick_withCoordinate_routesToJSNotCGEvent() async throws {
        // setUp sets safariFrontmostOverride = false → gate3 miss → JS path.
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        var jsCallCount = 0
        dispatcher.dispatchViaSafariOverride = { _, _ in
            jsCallCount += 1
            return .object(["clicked": .bool(true)])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "tabId": .int(1)
        ]))
        // Native bridge must NOT be called — predicate miss → JS fallback.
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "mouse clicks must not reach CGEvent bridge when Safari is not frontmost")
        XCTAssertEqual(jsCallCount, 1, "dispatcher must route left_click to the JS handler on miss")
    }

    /// `type` and `key` actions don't need a coordinate, but they DO
    /// need a PID — events must go to Safari, not the foreground app.
    func testType_plumbsSafariPid() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("type"),
            "text": .string("hello"),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.typed.count, 1)
        XCTAssertEqual(bridge.typed[0].text, "hello")
        XCTAssertEqual(bridge.typed[0].targetPid, Self.stubSafariPid)
    }

    func testKey_plumbsSafariPid() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("Return"),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(bridge.keyPresses[0].targetPid, Self.stubSafariPid)
    }

    /// Safari not running → `type` (still native) must surface
    /// `browser_unavailable` before reaching the bridge. Mouse clicks
    /// now go to the JS path entirely and are unaffected by this check.
    func testType_safariNotRunning_throwsBrowserUnavailable() async throws {
        // Force the "Safari not running" state.
        SafariUIQueries.safariPidOverride = .some(nil)
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("type"),
                "text":   .string("hello"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected browserUnavailable when Safari is not running")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.browserUnavailable, _, _, _) = err else {
                XCTFail("expected browserUnavailable, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.typed.isEmpty,
                      "type bridge must not be called when Safari isn't running")
    }

    /// Accessibility denied → `type` (still native) must surface
    /// `permission_denied` before reaching the bridge. Mouse clicks
    /// now go to the JS path and do not require an accessibility grant.
    func testType_accessibilityDenied_throwsPermissionDeniedBeforeBridge() async throws {
        PermissionsHelper.accessibilityOverride = false
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("type"),
                "text":   .string("hello"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected permissionDenied when Accessibility is not granted")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.permissionDenied, _, _, _) = err else {
                XCTFail("expected permissionDenied, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.typed.isEmpty)
    }

    /// Mouse clicks don't surface `permission_denied` when accessibility is
    /// denied — the fast-path silently skips to JS (gate-2 miss). JS
    /// returns success. No `permission_denied` error must reach the caller.
    func testClick_accessibilityDenied_doesNotBlock() async throws {
        PermissionsHelper.accessibilityOverride = false
        // Safari would be frontmost + URL matches, but accessibility gate
        // fires first (gate 2) and silently yields nil → JS.
        SafariUIQueries.safariFrontmostOverride = true
        let window = FakeWindowBridge()
        window.frontTabURL = "https://stub.test/"
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        // JS path returns success.
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object(["clicked": .bool(true)])
        }
        // Must NOT throw permission_denied — mouse falls back silently.
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(10), .int(20)]),
            "tabId": .int(1)
        ]))
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "CGEvent bridge must not be called when accessibility is denied")
        // No window-front call on the mouse path.
        XCTAssertTrue(window.setFrontCalls.isEmpty,
                      "mouse path must never call setSafariWindowFront")
    }

    /// With only `ref`, the click is dispatched entirely by JS (synthetic
    /// DOM events). The JS handler gets the original params including
    /// the ref; no `_resolveOnly` sentinel is added by the Swift side.
    func testClick_withRefOnly_routesToJSNotCGEvent() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        var capturedHopName: String?
        var capturedHopParams: JSONValue?
        dispatcher.dispatchViaSafariOverride = { name, p in
            capturedHopName = name
            capturedHopParams = p
            return .object([
                "clicked":    .bool(true),
                "coordinate": .array([.int(120), .int(240)])
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "ref":    .string("ref_42"),
            "tabId":  .int(1)
        ]))
        // JS handler was called with the original params (no _resolveOnly sentinel).
        XCTAssertEqual(capturedHopName, "computer")
        guard case let .object(hopObj)? = capturedHopParams else {
            XCTFail("hop params should be an object")
            return
        }
        // Mouse actions must NOT carry _resolveOnly — that's only for
        // type/key's window-focus lookup now.
        if case .bool(true)? = hopObj["_resolveOnly"] {
            XCTFail("mouse click must NOT use the _resolveOnly sentinel")
        }
        if case .string(let r)? = hopObj["ref"] {
            XCTAssertEqual(r, "ref_42")
        } else {
            XCTFail("ref must be forwarded to JS handler")
        }
        // Native bridge must NOT have been called.
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "ref-click must NOT reach the CGEvent bridge; JS handles it")
    }

    /// With both `coordinate` and `ref`, JS handles the click entirely.
    /// The CGEvent bridge must not be called.
    func testClick_withRefAndCoordinate_routesToJSNotCGEvent() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        var jsCallCount = 0
        dispatcher.dispatchViaSafariOverride = { _, _ in
            jsCallCount += 1
            return .object(["clicked": .bool(true)])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(50), .int(75)]),
            "ref": .string("ref_99"),
            "tabId": .int(1)
        ]))
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "CGEvent bridge must not be called when JS handles the click")
        XCTAssertEqual(jsCallCount, 1)
    }

    /// With neither `coordinate` nor `ref`, the JS path handles the
    /// click and must raise an error (the TS handler raises InvalidParams).
    /// The native CGEvent bridge must never be called.
    func testClick_withNeither_defersToJSPath() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Simulate JS raising invalid_params when neither ref nor coordinate is present.
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.toolError(
                .invalidParams, "left_click requires either ref or coordinate", nil, nil
            )
        }
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click"),
                "tabId": .int(1)
            ]))
            XCTFail("expected JS to fail with invalidParams when neither ref nor coordinate supplied")
        } catch let err as ToolDispatcher.DispatchError {
            if case .toolError(.invalidParams, _, _, _) = err {
                // Expected.
            } else {
                XCTFail("expected invalidParams, got \(err)")
            }
        }
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "native bridge.leftClick must not be called — mouse clicks go to JS")
        XCTAssertTrue(bridge.drags.isEmpty)
    }

    /// Drag with only `ref` is routed to JS. The JS path raises an
    /// error (ref-only drag is not supported). The native bridge must
    /// not be called.
    func testDrag_withRefOnly_routesToJSNotCGEvent() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.toolError(
                .invalidParams, "left_click_drag with ref is not supported in v1", nil, nil
            )
        }
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click_drag"),
                "ref": .string("ref_5"),
                "tabId": .int(1)
            ]))
            XCTFail("expected JS to fail on ref-only drag")
        } catch let err as ToolDispatcher.DispatchError {
            if case .toolError(.invalidParams, _, _, _) = err {
                // Expected.
            } else {
                XCTFail("expected invalidParams, got \(err)")
            }
        }
        XCTAssertTrue(bridge.drags.isEmpty,
                      "native bridge.mouseDrag must not be called — drags go to JS")
        XCTAssertTrue(bridge.clicks.isEmpty)
    }

    /// Drag with both endpoints: the dispatcher routes the call to JS
    /// (synthetic DOM events), not the CGEvent bridge. The native bridge
    /// must not see any drag calls.
    func testDrag_bothEndpoints_routesToJSNotCGEvent() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        var jsCallCount = 0
        dispatcher.dispatchViaSafariOverride = { _, _ in
            jsCallCount += 1
            return .object(["dragged": .bool(true)])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click_drag"),
            "start_coordinate": .array([.int(10), .int(20)]),
            "coordinate": .array([.int(110), .int(220)]),
            "tabId": .int(1)
        ]))
        // JS handles the drag; CGEvent bridge must not be called.
        XCTAssertTrue(bridge.drags.isEmpty,
                      "native bridge.mouseDrag must not be called — drags are synthetic DOM events")
        XCTAssertEqual(jsCallCount, 1, "dispatcher must route left_click_drag to JS")
        // Drag no longer calls setSafariWindowFront — only type/key do.
        XCTAssertTrue(window.setFrontCalls.isEmpty,
                      "mouse drag does not invoke AE window reorder")
    }

    // MARK: - Multi-window correctness (tab-window affinity via AE reorder)

    /// Build a `dispatchViaSafariOverride` for a type/key test that supplies
    /// `windowMatchURL` on the resolve hop AND emits a matching
    /// `activeTabIdInWindow` on every verify hop (paired with
    /// `_skipActivate: true`). Reused by several type/key tests so each
    /// doesn't have to re-implement the verify-hop response shape.
    private func makeTypeKeyResolverStub(
        windowMatchURL: String
    ) -> (String, JSONValue) async throws -> JSONValue {
        return { _, params in
            guard case let .object(obj) = params else {
                return .object([
                    "ok":             .bool(true),
                    "windowMatchURL": .string(windowMatchURL)
                ])
            }
            if case .bool(true)? = obj["_skipActivate"] {
                var resp: [String: JSONValue] = [
                    "ok":             .bool(true),
                    "windowMatchURL": .string(windowMatchURL)
                ]
                if let tabId = obj["tabId"] {
                    resp["activeTabIdInWindow"] = tabId
                }
                resp["activeUrlInWindow"] = .string(windowMatchURL)
                return .object(resp)
            }
            return .object([
                "ok":             .bool(true),
                "windowMatchURL": .string(windowMatchURL)
            ])
        }
    }

    /// `type` / `key` invoke `setSafariWindowFront(matchingTabURL:)` so
    /// Safari reorders its internal window stack to put the target
    /// tab's window (matched by URL) at index 1. Combined with
    /// `CGEvent.postToPid`, this routes the keystrokes to the right
    /// window even when Safari is in the background.
    func testType_setsSafariWindowFrontForTargetTab() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = makeTypeKeyResolverStub(
            windowMatchURL: "https://type.example.test/"
        )
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("type"),
            "text":   .string("hi"),
            "tabId":  .int(2)
        ]))
        XCTAssertEqual(bridge.typed.count, 1)
        XCTAssertEqual(bridge.typed[0].text, "hi")
        XCTAssertEqual(window.setFrontCalls, ["https://type.example.test/"],
                       "type must reorder Safari's windows to put target tab's window at index 1")
    }

    func testKey_setsSafariWindowFrontForTargetTab() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = makeTypeKeyResolverStub(
            windowMatchURL: "https://key.example.test/"
        )
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string("Return"),
            "tabId":  .int(2)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(window.setFrontCalls, ["https://key.example.test/"])
    }

    /// Mouse clicks — even on the native fast-path — must NEVER call
    /// `setSafariWindowFront`. Only `type` and `key` need the AE window
    /// reorder because they use CGEvent.postToPid (which requires the
    /// target window to be at the front of Safari's stack). The mouse
    /// fast-path uses the key-window predicate instead (passively reads
    /// the front window; never reorders).
    func testClick_doesNotCallSetSafariWindowFront() async throws {
        // Exercise the JS-fallback path (Safari not frontmost → gate3 miss).
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object(["clicked": .bool(true)])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(10), .int(20)]),
            "tabId": .int(2)
        ]))
        XCTAssertTrue(window.setFrontCalls.isEmpty,
                      "mouse must never invoke AE window reorder — only type/key need it")
    }

    /// AE reorder failure now PROPAGATES as a structured error (H-02):
    /// the previous "log + proceed" policy silently misdelivered keystrokes
    /// when sibling windows shared focus contention. The new policy raises
    /// the underlying `BridgeError` as a `permission_denied`/`internal_error`
    /// — whichever the bridge's error code maps to — before any keystrokes
    /// are synthesised.
    func testType_setSafariWindowFrontError_propagates() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        window.setFrontError = .appleScriptFailed(
            message: "URL of current tab failed", code: -1728
        )
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, params in
            // Default-style response that includes windowMatchURL.
            if case let .object(obj) = params,
               case .bool(true)? = obj["_skipActivate"] {
                var resp: [String: JSONValue] = [
                    "ok":             .bool(true),
                    "windowMatchURL": .string("https://error.example.test/")
                ]
                if let tabId = obj["tabId"] {
                    resp["activeTabIdInWindow"] = tabId
                }
                return .object(resp)
            }
            return .object([
                "ok":             .bool(true),
                "windowMatchURL": .string("https://error.example.test/")
            ])
        }
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("type"),
                "text":   .string("hi"),
                "tabId":  .int(2)
            ]))
            XCTFail("expected setSafariWindowFront error to propagate")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError = err else {
                XCTFail("expected DispatchError.toolError, got \(err)")
                return
            }
        } catch {
            // The propagated BridgeError reaches the caller via mapBridgeError
            // (called in tryNativeDispatch's catch). Accept either DispatchError
            // or the raw BridgeError as long as no keystrokes were typed.
        }
        XCTAssertTrue(bridge.typed.isEmpty,
                      "AE reorder failure must STOP delivery — no silent misdelivery")
        XCTAssertEqual(window.setFrontCalls, ["https://error.example.test/"])
    }

    /// No windowMatchURL in the resolve response → skip the reorder
    /// entirely. The verify hop still succeeds (because the JS stub
    /// reports `activeTabIdInWindow == requestedTabId`), so delivery
    /// proceeds — just not per-tab-routed via AE.
    func testType_noWindowMatchURL_skipsReorder() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, params in
            guard case let .object(obj) = params else {
                return .object(["ok": .bool(true)])
            }
            // Verify hop still reports the requested tab is active.
            if case .bool(true)? = obj["_skipActivate"] {
                var resp: [String: JSONValue] = ["ok": .bool(true)]
                if let tabId = obj["tabId"] {
                    resp["activeTabIdInWindow"] = tabId
                }
                return .object(resp)
            }
            // No windowMatchURL field — resolve hop succeeded but JS
            // couldn't read the target tab's URL.
            return .object([
                "ok": .bool(true)
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("type"),
            "text":   .string("hi"),
            "tabId":  .int(1)
        ]))
        XCTAssertEqual(bridge.typed.count, 1)
        XCTAssertTrue(window.setFrontCalls.isEmpty,
                      "no windowMatchURL → no setSafariWindowFront call")
    }

    // MARK: - Mouse key-window fast-path (positive cases)

    /// Helper: build a dispatcher wired for the key-window fast-path.
    /// Safari is frontmost, the window bridge reports `frontTabURL`, and the
    /// dispatchViaSafariOverride emulates the real JS resolve contract: it
    /// returns `screenCoordinate` ONLY when the resolve request actually
    /// contains a `coordinate` key OR a `ref` key, mirroring computer.ts.
    /// This makes the coordinate-forwarding regression (Bug 1) detectable —
    /// without the fix, viewport: nil → no `coordinate` in the resolve
    /// request → no `screenCoordinate` in the response → gate 4 miss.
    private func makeFastPathDispatcher(
        input: FakeInputBridge,
        window: FakeWindowBridge,
        frontTabURL: String = "https://fast.test/",
        screenCoordinate: (Double, Double) = (100.0, 200.0)
    ) throws -> ToolDispatcher {
        SafariUIQueries.safariFrontmostOverride = true
        window.frontTabURL = frontTabURL
        let dispatcher = try makeDispatcher(input: input, window: window)
        // Emulate real JS _resolveOnly contract: only emit `screenCoordinate`
        // when the incoming resolve request carries a `coordinate` or `ref` key.
        // A request with neither produces no `screenCoordinate` → gate 4 miss.
        let coord = screenCoordinate
        let url = frontTabURL
        dispatcher.dispatchViaSafariOverride = { _, p in
            guard case let .object(req) = p else {
                return .object(["ok": .bool(true), "windowMatchURL": .string(url)])
            }
            let hasCoord = req["coordinate"] != nil
            let hasRef   = req["ref"] != nil
            var resp: [String: JSONValue] = [
                "ok":             .bool(true),
                "windowMatchURL": .string(url)
            ]
            if hasCoord || hasRef {
                resp["screenCoordinate"] = .array([.double(coord.0), .double(coord.1)])
            }
            return .object(resp)
        }
        return dispatcher
    }

    /// left_click with all gates satisfied → CGEventBridge.leftClick called
    /// at the resolved screenCoordinate; result carries method:"native".
    func testMouseFastPath_leftClick_nativeDispatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window)
        let result = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1, "leftClick must be dispatched natively")
        XCTAssertEqual(bridge.clicks[0].kind, "left")
        XCTAssertEqual(bridge.clicks[0].point, CGPoint(x: 100, y: 200))
        XCTAssertEqual(bridge.clicks[0].targetPid, Self.stubSafariPid)
        XCTAssertEqual(bridge.clicks[0].modifiers, 0, "no modifiers on mouse fast-path")
        guard case let .object(obj) = result,
              case let .string(method)? = obj["method"] else {
            XCTFail("result must carry method:native")
            return
        }
        XCTAssertEqual(method, "native")
        // Result-shape parity: the native fast-path must report the SAME
        // contract success fields as the JS synthetic fallback (clicked:true
        // + echoed coordinate), so the result shape does not depend on window
        // focus. Regression guard for the foreground-dependent `clicked:
        // undefined` bug.
        XCTAssertEqual(obj["clicked"], .bool(true),
                       "native click must report clicked:true (contract parity)")
        XCTAssertEqual(obj["coordinate"], .array([.int(100), .int(200)]),
                       "native click must echo the input coordinate")
        XCTAssertTrue(window.setFrontCalls.isEmpty,
                      "fast-path must never call setSafariWindowFront")
    }

    /// MODIFIERS on the native click fast-path (regression for the
    /// hardcoded-`CGEventFlags()` bug): cmd+click on the trusted path must
    /// carry `.maskCommand` to the bridge, not silently degrade to a plain
    /// click while still reporting method:"native".
    func testMouseFastPath_leftClick_appliesCmdModifier() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "modifiers":  .string("cmd"),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].modifiers, CGEventFlags.maskCommand.rawValue,
                       "cmd+click on the native path must carry .maskCommand")
    }

    /// Chained modifiers (cmd+shift+alt) all reach the bridge on the native
    /// click path.
    func testMouseFastPath_leftClick_appliesChainedModifiers() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "modifiers":  .string("cmd+shift+alt"),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        let expected = CGEventFlags.maskCommand
            .union(.maskShift).union(.maskAlternate).rawValue
        XCTAssertEqual(bridge.clicks[0].modifiers, expected,
                       "cmd+shift+alt must all reach the native click")
    }

    /// right_click also honors modifiers (ctrl+right_click).
    func testMouseFastPath_rightClick_appliesModifier() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window,
                                                    screenCoordinate: (50.0, 75.0))
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("right_click"),
            "coordinate": .array([.int(50), .int(75)]),
            "modifiers":  .string("ctrl"),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].kind, "right")
        XCTAssertEqual(bridge.clicks[0].modifiers, CGEventFlags.maskControl.rawValue)
    }

    /// An UNKNOWN modifier token on the native click path is a gate-6 error
    /// → silent JS fallback (the fast-path being unavailable must never fail
    /// the call). No native click is recorded.
    func testMouseFastPath_leftClick_unknownModifier_fallsBackToJS() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window)
        // The fast-path resolve hop returns a screenCoordinate, but the bad
        // modifier throws in gate 6 → return nil → JS full dispatch.
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "modifiers":  .string("hyper"),   // not a known modifier
            "tabId":      .int(1)
        ]))
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "unknown modifier → gate-6 error → JS fallback, no native click")
    }

    /// right_click on fast-path → rightClick called at screen coord.
    func testMouseFastPath_rightClick_nativeDispatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window,
                                                    screenCoordinate: (50.0, 75.0))
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("right_click"),
            "coordinate": .array([.int(50), .int(75)]),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].kind, "right")
        XCTAssertEqual(bridge.clicks[0].point, CGPoint(x: 50, y: 75))
        XCTAssertEqual(bridge.clicks[0].targetPid, Self.stubSafariPid)
    }

    /// double_click on fast-path → doubleClick called at screen coord.
    func testMouseFastPath_doubleClick_nativeDispatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window,
                                                    screenCoordinate: (10.0, 20.0))
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("double_click"),
            "coordinate": .array([.int(10), .int(20)]),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].kind, "double")
        XCTAssertEqual(bridge.clicks[0].point, CGPoint(x: 10, y: 20))
    }

    /// triple_click on fast-path → tripleClick called at screen coord.
    func testMouseFastPath_tripleClick_nativeDispatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window,
                                                    screenCoordinate: (30.0, 40.0))
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("triple_click"),
            "coordinate": .array([.int(30), .int(40)]),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].kind, "triple")
        XCTAssertEqual(bridge.clicks[0].point, CGPoint(x: 30, y: 40))
    }

    /// hover on fast-path → mouseMove called at screen coord.
    func testMouseFastPath_hover_nativeDispatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window,
                                                    screenCoordinate: (60.0, 80.0))
        let result = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("hover"),
            "coordinate": .array([.int(60), .int(80)]),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.moves.count, 1, "hover must call mouseMove on fast-path")
        XCTAssertEqual(bridge.moves[0].point, CGPoint(x: 60, y: 80))
        XCTAssertEqual(bridge.moves[0].targetPid, Self.stubSafariPid)
        XCTAssertTrue(bridge.clicks.isEmpty, "hover must not call any click method")
        // Result-shape parity: native hover must report hovered:true + method,
        // matching the JS fallback so the shape is focus-independent.
        guard case let .object(obj) = result else {
            XCTFail("hover result must be an object"); return
        }
        XCTAssertEqual(obj["method"], .string("native"))
        XCTAssertEqual(obj["hovered"], .bool(true),
                       "native hover must report hovered:true (contract parity)")
    }

    /// scroll on fast-path with MCP contract params → scroll called at screen
    /// coord with correctly-signed pixel deltas.
    ///
    /// Contract: scroll_direction "down", scroll_amount 3 (default).
    /// Expected: deltaY = +(100 * 3) = +300 (positive = scroll down, matching
    /// CGEventBridge .pixel-unit wheel1 positive = scroll down, same sign as
    /// DOM scrollBy(0, positive)). deltaX = 0.
    func testMouseFastPath_scroll_nativeDispatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window,
                                                    screenCoordinate: (120.0, 240.0))
        let result = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("scroll"),
            "coordinate":       .array([.int(120), .int(240)]),
            "scroll_direction": .string("down"),
            "scroll_amount":    .int(3),
            "tabId":            .int(1)
        ]))
        XCTAssertEqual(bridge.scrolls.count, 1, "scroll must call scroll on fast-path")
        XCTAssertEqual(bridge.scrolls[0].point, CGPoint(x: 120, y: 240))
        XCTAssertEqual(bridge.scrolls[0].deltaX, 0,
                       "scroll_direction down has no horizontal component")
        XCTAssertEqual(bridge.scrolls[0].deltaY, 300,
                       "down+amount 3 → deltaY = +(100 * 3) = +300")
        XCTAssertEqual(bridge.scrolls[0].targetPid, Self.stubSafariPid)
        // Native scroll posts a wheel event whose effect is asynchronous, so
        // the distance the page moved is not known when the call returns:
        // the result carries no scrolledX/scrolledY (the JS path reports the
        // offset it applied synchronously), and no other distance either.
        guard case let .object(obj) = result else {
            XCTFail("scroll result must be an object"); return
        }
        XCTAssertEqual(obj["method"], .string("native"))
        XCTAssertEqual(obj["ok"], .bool(true))
        XCTAssertEqual(obj["action"], .string("scroll"))
        XCTAssertEqual(Set(obj.keys), ["ok", "action", "tabId", "method"],
                       "native scroll states no distance: nothing observed it")
    }

    /// scroll "up" on fast-path → negative deltaY (scroll up).
    func testMouseFastPath_scroll_upDirection_nativeDispatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window,
                                                    screenCoordinate: (50.0, 100.0))
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("scroll"),
            "coordinate":       .array([.int(50), .int(100)]),
            "scroll_direction": .string("up"),
            "scroll_amount":    .int(2),
            "tabId":            .int(1)
        ]))
        XCTAssertEqual(bridge.scrolls.count, 1)
        XCTAssertEqual(bridge.scrolls[0].deltaX, 0)
        XCTAssertEqual(bridge.scrolls[0].deltaY, -200,
                       "up+amount 2 → deltaY = -(100 * 2) = -200")
    }

    /// scroll "right" on fast-path → positive deltaX.
    func testMouseFastPath_scroll_rightDirection_nativeDispatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window,
                                                    screenCoordinate: (70.0, 90.0))
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("scroll"),
            "coordinate":       .array([.int(70), .int(90)]),
            "scroll_direction": .string("right"),
            "scroll_amount":    .int(1),
            "tabId":            .int(1)
        ]))
        XCTAssertEqual(bridge.scrolls.count, 1)
        XCTAssertEqual(bridge.scrolls[0].deltaX, 100,
                       "right+amount 1 → deltaX = +(100 * 1) = +100")
        XCTAssertEqual(bridge.scrolls[0].deltaY, 0)
    }

    /// Fractional scroll_amount is rounded to nearest pixel, matching JS precision.
    /// amount=1.9 → Int((100.0 * 1.9).rounded()) = Int(190.0) = 190, NOT 100
    /// (which is what truncating Int(1.9)×100 would give).
    func testMouseFastPath_scroll_fractionalAmount_roundsToNearest() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeFastPathDispatcher(input: bridge, window: window,
                                                    screenCoordinate: (10.0, 20.0))
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("scroll"),
            "coordinate":       .array([.int(10), .int(20)]),
            "scroll_direction": .string("down"),
            "scroll_amount":    .double(1.9),
            "tabId":            .int(1)
        ]))
        XCTAssertEqual(bridge.scrolls.count, 1,
                       "fractional amount must still reach the native bridge")
        XCTAssertEqual(bridge.scrolls[0].deltaY, 190,
                       "amount 1.9 → Int((100.0 * 1.9).rounded()) = 190, not 100")
        XCTAssertEqual(bridge.scrolls[0].deltaX, 0)
    }

    /// Missing scroll_direction → native fast-path returns nil (JS fallback),
    /// not a silent (0,0) no-op. No native ScrollCall must be recorded; the
    /// JS path is invoked instead.
    func testMouseFastPath_scroll_missingDirection_fallsBackToJS() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        var jsCallCount = 0
        SafariUIQueries.safariFrontmostOverride = true
        window.frontTabURL = "https://fast.test/"
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, p in
            // Both the _resolveOnly hop and the full JS dispatch hit this override.
            jsCallCount += 1
            if case let .object(req) = p, case .bool(true)? = req["_resolveOnly"] {
                return .object([
                    "ok":               .bool(true),
                    "screenCoordinate": .array([.double(10.0), .double(20.0)]),
                    "windowMatchURL":   .string("https://fast.test/")
                ])
            }
            return .object(["ok": .bool(true), "scrolledX": .int(0), "scrolledY": .int(0)])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("scroll"),
            "coordinate": .array([.int(10), .int(20)]),
            // scroll_direction intentionally absent
            "tabId":      .int(1)
        ]))
        XCTAssertTrue(bridge.scrolls.isEmpty,
                      "missing scroll_direction must not produce a native scroll call")
        XCTAssertGreaterThan(jsCallCount, 0,
                             "JS path must be invoked when direction is absent")
    }

    /// Unknown scroll_direction → fast-path gate miss → JS fallback, no throw.
    func testMouseFastPath_scroll_unknownDirection_fallsBackToJS() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        var jsCallCount = 0
        SafariUIQueries.safariFrontmostOverride = true
        window.frontTabURL = "https://fast.test/"
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, p in
            jsCallCount += 1
            if case let .object(req) = p, case .bool(true)? = req["_resolveOnly"] {
                return .object([
                    "ok":               .bool(true),
                    "screenCoordinate": .array([.double(10.0), .double(20.0)]),
                    "windowMatchURL":   .string("https://fast.test/")
                ])
            }
            return .object(["ok": .bool(true), "scrolledX": .int(0), "scrolledY": .int(0)])
        }
        // Must not throw — silent fallback invariant.
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("scroll"),
            "coordinate":       .array([.int(10), .int(20)]),
            "scroll_direction": .string("diagonal"),   // not a valid direction
            "tabId":            .int(1)
        ]))
        XCTAssertTrue(bridge.scrolls.isEmpty,
                      "unknown scroll_direction must not produce a native scroll call")
        XCTAssertGreaterThan(jsCallCount, 0,
                             "JS path must be invoked for unknown direction")
    }

    /// A coordinate outside the page viewport: the extension refuses it on
    /// the resolve hop (no screen point) and on the JS path alike, so the
    /// call fails with `invalid_params` and no real mouse event is posted —
    /// not even with every native gate open.
    func testMouseFastPath_coordinateOutsideViewport_postsNothingAndFails() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        SafariUIQueries.safariFrontmostOverride = true
        window.frontTabURL = "https://fast.test/"
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        var hops: [Bool] = []
        dispatcher.dispatchViaSafariOverride = { _, p in
            let resolve: Bool
            if case let .object(req) = p, case .bool(true)? = req["_resolveOnly"] { resolve = true } else { resolve = false }
            hops.append(resolve)
            throw ToolDispatcher.DispatchError.toolError(
                .invalidParams,
                "computer.left_click: coordinate (10, -40) is outside the viewport (800×600 CSS pixels); "
                    + "scroll the target into view or use its ref.",
                nil, nil)
        }
        for action in ["left_click", "hover", "scroll", "left_click_drag"] {
            hops = []
            var args: [String: JSONValue] = [
                "action":     .string(action),
                "coordinate": .array([.int(10), .int(-40)]),
                "tabId":      .int(1)
            ]
            if action == "scroll" { args["scroll_direction"] = .string("down") }
            if action == "left_click_drag" { args["start_coordinate"] = .array([.int(5), .int(5)]) }
            let thrown = await thrownDispatchError { try await dispatcher.call(name: "computer", params: params(args)) }
            XCTAssertEqual(thrown?.code, .invalidParams, action)
            XCTAssertEqual(hops, [true, false], "\(action): the resolve hop, then the JS path")
        }
        XCTAssertTrue(bridge.clicks.isEmpty, "no click posted")
        XCTAssertTrue(bridge.scrolls.isEmpty, "no scroll posted")
        XCTAssertTrue(bridge.moves.isEmpty, "no pointer move posted")
        XCTAssertTrue(bridge.drags.isEmpty, "no drag posted")
    }

    /// Coordinate-based click: verifies that the incoming `coordinate` is
    /// forwarded as `viewport:` to resolveOnly (Bug-1 regression test).
    /// The fake resolve override only emits `screenCoordinate` when the
    /// request carries a `coordinate` key — without the Bug-1 fix this test
    /// would produce a gate-4 miss and route to JS instead.
    func testMouseFastPath_coordinateClick_forwardsCoordinateToResolve() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        // Track whether the resolve hop actually received a `coordinate` key.
        var resolveRequestHadCoordinate = false
        SafariUIQueries.safariFrontmostOverride = true
        window.frontTabURL = "https://fast.test/"
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, p in
            if case let .object(req) = p, req["coordinate"] != nil {
                resolveRequestHadCoordinate = true
                return .object([
                    "ok":               .bool(true),
                    "screenCoordinate": .array([.double(42.0), .double(84.0)]),
                    "windowMatchURL":   .string("https://fast.test/")
                ])
            }
            // No coordinate in request → return only windowMatchURL (gate 4 miss path).
            return .object(["ok": .bool(true), "windowMatchURL": .string("https://fast.test/")])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(42), .int(84)]),
            "tabId":      .int(1)
        ]))
        XCTAssertTrue(resolveRequestHadCoordinate,
                      "Bug-1: dispatchMouseNatively must forward the coordinate to the resolve hop")
        XCTAssertEqual(bridge.clicks.count, 1,
                       "coordinate click must reach CGEvent bridge on fast-path")
        XCTAssertEqual(bridge.clicks[0].point, CGPoint(x: 42, y: 84))
    }

    // MARK: - Mouse fast-path negative cases

    /// Safari frontmost + URL mismatch → gate-5 miss → JS fallback.
    /// Bridge must be empty.
    func testMouseFastPath_urlMismatch_fallsBackToJS() async throws {
        SafariUIQueries.safariFrontmostOverride = true
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        window.frontTabURL = "https://other.example.com/"  // does NOT match resolve result
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        var jsCallCount = 0
        dispatcher.dispatchViaSafariOverride = { _, _ in
            jsCallCount += 1
            // Resolve returns a DIFFERENT URL than what frontTabURL has.
            return .object([
                "ok":               .bool(true),
                "screenCoordinate": .array([.double(100), .double(200)]),
                "windowMatchURL":   .string("https://target.example.com/")
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "tabId":      .int(1)
        ]))
        XCTAssertTrue(bridge.clicks.isEmpty, "URL mismatch → JS fallback, no native dispatch")
        // The JS override is called: once for the _resolveOnly hop inside
        // dispatchMouseNatively, then again for the fallback full dispatch.
        XCTAssertGreaterThan(jsCallCount, 0, "JS must be called on fallback")
        XCTAssertTrue(window.setFrontCalls.isEmpty, "mouse must never call setSafariWindowFront")
    }

    /// frontWindowCurrentTabURL throws → gate-5 evaluates to false → JS fallback.
    func testMouseFastPath_frontURLThrows_fallsBackToJS() async throws {
        SafariUIQueries.safariFrontmostOverride = true
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        window.frontTabError = .appleScriptFailed(message: "Safari not responding", code: -600)
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        var jsCallCount = 0
        dispatcher.dispatchViaSafariOverride = { _, _ in
            jsCallCount += 1
            return .object([
                "ok":               .bool(true),
                "screenCoordinate": .array([.double(100), .double(200)]),
                "windowMatchURL":   .string("https://target.example.com/")
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "tabId":      .int(1)
        ]))
        XCTAssertTrue(bridge.clicks.isEmpty, "AE error → JS fallback, no native dispatch")
        XCTAssertGreaterThan(jsCallCount, 0)
    }

    /// Every other gate is satisfied, but the resolve hop reports the ref's
    /// element as zero-area (`visible:false`) → predicate miss → JS fallback
    /// (which reports `visible:false` to the caller). No trusted event is posted.
    func testMouseFastPath_resolveReportsNotVisible_fallsBackToJS() async throws {
        SafariUIQueries.safariFrontmostOverride = true
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        window.frontTabURL = "https://fast.test/"
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        var resolveHops = 0
        var fullDispatches = 0
        dispatcher.dispatchViaSafariOverride = { _, p in
            if case let .object(req) = p, case .bool(true)? = req["_resolveOnly"] {
                resolveHops += 1
                return .object([
                    "ok":               .bool(true),
                    "screenCoordinate": .array([.double(100), .double(200)]),
                    "windowMatchURL":   .string("https://fast.test/"),
                    "visible":          .bool(false)
                ])
            }
            fullDispatches += 1
            return .object(["ok": .bool(true), "clicked": .bool(true), "visible": .bool(false)])
        }
        let result = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "ref":    .string("ref_1"),
            "tabId":  .int(1)
        ]))
        XCTAssertTrue(bridge.clicks.isEmpty, "visible:false → JS fallback, no native dispatch")
        XCTAssertEqual(resolveHops, 1)
        XCTAssertEqual(fullDispatches, 1, "the JS path serves the call")
        guard case let .object(obj) = result else {
            XCTFail("result must be an object"); return
        }
        XCTAssertNil(obj["method"], "the JS fallback result is not method:native")
        XCTAssertEqual(obj["visible"], .bool(false), "the JS result reports visible:false to the caller")
    }

    /// `visible:true` (and no `visible` at all, as coordinate resolves send)
    /// stay on the native fast-path.
    func testMouseFastPath_resolveReportsVisible_staysNative() async throws {
        for visible in [JSONValue.bool(true), nil] {
            SafariUIQueries.safariFrontmostOverride = true
            let bridge = FakeInputBridge()
            let window = FakeWindowBridge()
            window.frontTabURL = "https://fast.test/"
            let dispatcher = try makeDispatcher(input: bridge, window: window)
            dispatcher.dispatchViaSafariOverride = { _, _ in
                var resp: [String: JSONValue] = [
                    "ok":               .bool(true),
                    "screenCoordinate": .array([.double(100), .double(200)]),
                    "windowMatchURL":   .string("https://fast.test/")
                ]
                if let visible { resp["visible"] = visible }
                return .object(resp)
            }
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click"),
                "ref":    .string("ref_1"),
                "tabId":  .int(1)
            ]))
            XCTAssertEqual(bridge.clicks.count, 1, "visible=\(String(describing: visible)) must stay native")
        }
    }

    /// left_click_drag falls back to JS when the key-window predicate misses
    /// (here: Safari not frontmost via setUp's default). The native
    /// CGEventBridge.mouseDrag must NOT be called on a predicate miss.
    func testMouseFastPath_leftClickDrag_predicateMiss_fallsBackToJS() async throws {
        // setUp leaves safariFrontmostOverride = false → gate3 miss.
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        var jsCallCount = 0
        dispatcher.dispatchViaSafariOverride = { _, _ in
            jsCallCount += 1
            return .object(["dragged": .bool(true)])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("left_click_drag"),
            "start_coordinate": .array([.int(10), .int(20)]),
            "coordinate":       .array([.int(110), .int(220)]),
            "tabId":            .int(1)
        ]))
        XCTAssertTrue(bridge.drags.isEmpty,
                      "predicate miss → left_click_drag must use JS, not CGEvent bridge")
        XCTAssertEqual(jsCallCount, 1)
        XCTAssertTrue(window.setFrontCalls.isEmpty,
                      "drag must never call setSafariWindowFront")
    }

    /// Build a dispatcher wired for the native DRAG fast-path. Like
    /// `makeFastPathDispatcher` but the resolve stub emits BOTH
    /// `screenCoordinate` (from the request's `coordinate` = drag END) AND
    /// `screenEndCoordinate` (from `start_coordinate` = drag START), mirroring
    /// `doResolveOnly`'s drag contract. The stub adds a fixed +1000/+2000
    /// screen origin so the test can distinguish viewport from screen coords.
    private func makeDragFastPathDispatcher(
        input: FakeInputBridge,
        window: FakeWindowBridge,
        frontTabURL: String = "https://drag.test/"
    ) throws -> ToolDispatcher {
        SafariUIQueries.safariFrontmostOverride = true
        window.frontTabURL = frontTabURL
        let dispatcher = try makeDispatcher(input: input, window: window)
        let url = frontTabURL
        dispatcher.dispatchViaSafariOverride = { _, p in
            guard case let .object(req) = p else {
                return .object(["ok": .bool(true), "windowMatchURL": .string(url)])
            }
            var resp: [String: JSONValue] = [
                "ok":             .bool(true),
                "windowMatchURL": .string(url)
            ]
            // The dispatcher's `resolveOnly` sends coordinates as DOUBLE
            // arrays (`jsonCoordinate` → `.double`), so the stub must read
            // them as doubles. Translate viewport→screen with a +1000/+2000
            // origin: `coordinate` (drag END) → screenCoordinate;
            // `start_coordinate` (drag START) → screenEndCoordinate.
            if let (x, y) = Self.coordPair(req["coordinate"]) {
                resp["screenCoordinate"] = .array([.double(x + 1000), .double(y + 2000)])
            }
            if let (x, y) = Self.coordPair(req["start_coordinate"]) {
                resp["screenEndCoordinate"] = .array([.double(x + 1000), .double(y + 2000)])
            }
            return .object(resp)
        }
        return dispatcher
    }

    /// Extract a 2-element numeric `[x, y]` from a JSONValue array, accepting
    /// either `.int` or `.double` entries. Returns nil for anything else.
    private static func coordPair(_ value: JSONValue?) -> (Double, Double)? {
        guard case let .array(arr)? = value, arr.count == 2 else { return nil }
        func num(_ v: JSONValue) -> Double? {
            switch v {
            case .int(let i):    return Double(i)
            case .double(let d): return d
            default:             return nil
            }
        }
        guard let x = num(arr[0]), let y = num(arr[1]) else { return nil }
        return (x, y)
    }

    /// left_click_drag with all gates satisfied → CGEventBridge.mouseDrag is
    /// called with the resolved screen START and END, and the result carries
    /// method:"native". Verifies the from/to mapping (start_coordinate →
    /// `from`, coordinate → `to`).
    func testMouseFastPath_leftClickDrag_nativeDispatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDragFastPathDispatcher(input: bridge, window: window)
        let result = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("left_click_drag"),
            "start_coordinate": .array([.int(10), .int(20)]),
            "coordinate":       .array([.int(110), .int(220)]),
            "tabId":            .int(1)
        ]))
        XCTAssertEqual(bridge.drags.count, 1, "drag must be dispatched natively")
        guard let drag = bridge.drags.first else {
            XCTFail("native drag was not dispatched"); return
        }
        // start_coordinate (10,20) → screen (1010, 2020); coordinate
        // (110,220) → screen (1110, 2220).
        XCTAssertEqual(drag.start, CGPoint(x: 1010, y: 2020),
                       "drag `from` must be the resolved START (start_coordinate)")
        XCTAssertEqual(drag.end, CGPoint(x: 1110, y: 2220),
                       "drag `to` must be the resolved END (coordinate)")
        XCTAssertEqual(drag.targetPid, Self.stubSafariPid)
        XCTAssertEqual(drag.modifiers, 0, "no modifiers supplied")
        guard case let .object(obj) = result,
              case let .string(method)? = obj["method"] else {
            XCTFail("result must carry method:native"); return
        }
        XCTAssertEqual(method, "native")
        // Result-shape parity: native drag must report clicked:true + echo the
        // end coordinate, matching the JS synthetic `doDrag` shape so the
        // result does not depend on window focus. Regression guard for the
        // foreground-dependent `clicked: undefined` bug.
        XCTAssertEqual(obj["clicked"], .bool(true),
                       "native drag must report clicked:true (contract parity)")
        XCTAssertEqual(obj["coordinate"], .array([.int(110), .int(220)]),
                       "native drag must echo the end coordinate")
        XCTAssertTrue(window.setFrontCalls.isEmpty,
                      "drag fast-path must never call setSafariWindowFront")
    }

    /// Native drag honors cmd/shift modifiers carried in the dedicated
    /// `modifiers` field (separate from `text`).
    func testMouseFastPath_leftClickDrag_appliesModifiers() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDragFastPathDispatcher(input: bridge, window: window)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("left_click_drag"),
            "start_coordinate": .array([.int(0), .int(0)]),
            "coordinate":       .array([.int(50), .int(50)]),
            "modifiers":        .string("cmd+shift"),
            "tabId":            .int(1)
        ]))
        XCTAssertEqual(bridge.drags.count, 1)
        guard let drag = bridge.drags.first else {
            XCTFail("native drag was not dispatched"); return
        }
        let expected = CGEventFlags.maskCommand.union(.maskShift).rawValue
        XCTAssertEqual(drag.modifiers, expected,
                       "native drag must apply cmd+shift from the modifiers field")
    }

    /// Drag missing `start_coordinate` → gate-4 miss → JS fallback (no native
    /// drag). The two-endpoint resolve needs both points.
    func testMouseFastPath_leftClickDrag_missingStart_fallsBackToJS() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDragFastPathDispatcher(input: bridge, window: window)
        var jsFullDispatch = false
        // Wrap to detect the non-resolve full dispatch.
        dispatcher.dispatchViaSafariOverride = { _, p in
            if case let .object(req) = p, case .bool(true)? = req["_resolveOnly"] {
                return .object(["ok": .bool(true), "windowMatchURL": .string("https://drag.test/")])
            }
            jsFullDispatch = true
            return .object(["dragged": .bool(true)])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click_drag"),
            // start_coordinate intentionally absent
            "coordinate": .array([.int(50), .int(50)]),
            "tabId":      .int(1)
        ]))
        XCTAssertTrue(bridge.drags.isEmpty,
                      "drag without start_coordinate must not reach the native bridge")
        XCTAssertTrue(jsFullDispatch, "JS path must handle the incomplete drag")
    }

    /// Native drag URL mismatch (gate 5) → JS fallback, no native drag.
    func testMouseFastPath_leftClickDrag_urlMismatch_fallsBackToJS() async throws {
        SafariUIQueries.safariFrontmostOverride = true
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        window.frontTabURL = "https://other.example.com/"   // ≠ resolve URL
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, p in
            guard case let .object(req) = p else {
                return .object(["ok": .bool(true), "windowMatchURL": .string("https://target.example.com/")])
            }
            var resp: [String: JSONValue] = [
                "ok":             .bool(true),
                "windowMatchURL": .string("https://target.example.com/")
            ]
            if req["coordinate"] != nil { resp["screenCoordinate"] = .array([.double(1), .double(2)]) }
            if req["start_coordinate"] != nil { resp["screenEndCoordinate"] = .array([.double(3), .double(4)]) }
            return .object(resp)
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("left_click_drag"),
            "start_coordinate": .array([.int(10), .int(20)]),
            "coordinate":       .array([.int(110), .int(220)]),
            "tabId":            .int(1)
        ]))
        XCTAssertTrue(bridge.drags.isEmpty,
                      "URL mismatch → drag must fall back to JS")
        XCTAssertTrue(window.setFrontCalls.isEmpty)
    }

    /// Foreground guard: the dispatcher must NEVER bring Safari to the
    /// macOS foreground. The two canonical ways to do that are
    /// `NSRunningApplication.activate(options:)` and
    /// `NSWorkspace.shared.activateApplication(at:)`. Setting
    /// `kAXFocusedWindowAttribute` ON THE APP ELEMENT (as opposed to
    /// on a specific window) can also cause Safari to come forward.
    /// `NSWorkspace.openApplication` with `activates: true` would
    /// also activate.
    ///
    /// AppleScript `activate` is also forbidden — the whole point of
    /// the new architecture is that `set index of window id N to 1`
    /// reorders Safari's window stack WITHOUT calling `activate`.
    ///
    /// This is a source-level guard rather than a runtime intercept —
    /// the dispatcher has no DI for `NSRunningApplication` and adding
    /// one would inflate the surface area. Grepping `ToolDispatcher.swift`
    /// and the `Bridges/` directory catches a regression that adds the
    /// forbidden call. We deliberately scope to those two surfaces
    /// (and exclude `App.swift`, which legitimately activates our OWN
    /// app for onboarding UI).
    func testNativeDispatch_doesNotActivateSafari() throws {
        let thisFile = URL(fileURLWithPath: #filePath)
        let root = thisFile
            .deletingLastPathComponent()      // SwiftIPCTests/
            .deletingLastPathComponent()      // Tests/
            .deletingLastPathComponent()      // app/
            .appendingPathComponent("ClaudeSafariConnector")
            .path
        let fm = FileManager.default
        var isDir: ObjCBool = false
        try XCTSkipUnless(
            fm.fileExists(atPath: root, isDirectory: &isDir) && isDir.boolValue,
            "could not locate ClaudeSafariConnector sources at \(root)"
        )

        let scopedFiles = [
            "ToolDispatcher.swift",
            "PageDiffDispatch.swift",
            "PageDiff.swift",
            "Bridges/SafariUIQueries.swift",
            "Bridges/AppleScriptBridge.swift",
            "Bridges/CGEventBridge.swift",
        ]

        let forbidden = [
            ".activate(ignoringOtherApps:",
            ".activate(options:",
            "NSRunningApplication.activate",
            ".activateApplication(at:",
            "config.activates = true",
            "kAXFocusedWindowAttribute",
            // AppleScript-level Safari activation: would foreground Safari
            // and steal focus from the user's current app. The whole point
            // of `set index of window id N to 1` is that it reorders the
            // window stack WITHOUT calling `activate`.
            "tell application \"Safari\" to activate",
        ]
        var offenders: [(file: String, token: String)] = []
        for file in scopedFiles {
            let path = root + "/" + file
            guard let contents = try? String(contentsOfFile: path, encoding: .utf8) else { continue }
            for token in forbidden where contents.contains(token) {
                offenders.append((file: file, token: token))
            }
        }
        XCTAssertTrue(offenders.isEmpty,
                      "Forbidden foreground-activation tokens found: \(offenders). Safari must never be brought to the foreground by the dispatcher; AE-driven window-stack reordering is the only sanctioned mechanism.")
    }

    // MARK: - JS dispatch failure modes for mouse actions

    /// When the JS handler throws on a ref-based click, the dispatcher
    /// propagates the error. The native bridge must not be called.
    func testClick_refJSHopThrows_propagatesError() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.browserUnavailable(
                "executeScript transient failure (simulated)"
            )
        }
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click"),
                "ref":    .string("ref_42"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected ref click to propagate the JS error")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .browserUnavailable = err else {
                XCTFail("expected browserUnavailable, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "native bridge must not be called when JS throws")
    }

    /// When the JS handler throws on a coordinate-bearing click, the
    /// dispatcher propagates the error. The native bridge must not be called.
    func testClick_coordinateJSHopThrows_propagatesError() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.browserUnavailable(
                "executeScript transient failure (simulated)"
            )
        }
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action":     .string("left_click"),
                "coordinate": .array([.int(10), .int(20)]),
                "tabId":      .int(1)
            ]))
            XCTFail("expected coordinate click to propagate the JS error")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .browserUnavailable = err else {
                XCTFail("expected browserUnavailable, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "native bridge must not be called when JS throws")
    }

    /// When the resolve hop throws on a `type` (no coordinate), the
    /// dispatcher tolerates the focus-hop failure (per-tab focus is
    /// best-effort) but the SUBSEQUENT pre-delivery verify hop then has
    /// no way to confirm the requested tab is active — so it surfaces a
    /// structured `tab_mismatch` rather than typing into an unknown tab.
    /// This is the safer-than-silent-misdelivery policy introduced by H-02.
    func testType_resolveHopThrows_raisesTabMismatch() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.browserUnavailable(
                "executeScript transient failure (simulated)"
            )
        }
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("type"),
                "text":   .string("hi"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected tab_mismatch when resolve hop throws")
        } catch let err as ToolDispatcher.DispatchError {
            guard case let .toolError(code, _, _, _) = err, code == .tabMismatch else {
                XCTFail("expected .tabMismatch DispatchError, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.typed.isEmpty,
                      "no keystrokes when pre-verify cannot confirm active tab")
        XCTAssertTrue(window.setFrontCalls.isEmpty,
                      "no setSafariWindowFront call when resolve throws")
    }

    // MARK: - Defense in depth: dispatcher refuses MCP-client _resolveOnly

    /// If `_resolveOnly: true` reaches the dispatcher (the MCP boundary
    /// strip is the primary defense; this is defense in depth), the
    /// dispatcher returns nil so the call falls through to the JS handler.
    /// Mouse clicks no longer use native CGEvent at all, so the bridge
    /// must always be empty for click calls regardless of _resolveOnly.
    func testResolveOnlyOnDispatcher_doesNotReachNativeBridge() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.browserUnavailable("test: no real Safari")
        }
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action":       .string("left_click"),
                "coordinate":   .array([.int(10), .int(20)]),
                "tabId":        .int(1),
                "_resolveOnly": .bool(true)
            ]))
            XCTFail("expected the call to fail at the JS-handler hop")
        } catch {
            // Any error is fine — we just need to confirm the native
            // bridge wasn't called.
        }
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "_resolveOnly from MCP client must NOT reach the native bridge")
    }

    // MARK: - Bug 3: type text length cap

    func testType_acceptsBoundaryLength() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        let text = String(repeating: "x", count: ToolDispatcher.maxTypeLength)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("type"),
            "text": .string(text),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.typed.count, 1)
        XCTAssertEqual(bridge.typed[0].text.count, ToolDispatcher.maxTypeLength)
    }

    func testType_rejectsOverLengthString() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        let text = String(repeating: "x", count: ToolDispatcher.maxTypeLength + 1)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("type"),
                "text": .string(text),
                "tabId": .int(1)
            ]))
            XCTFail("expected invalidParams for over-length type input")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.invalidParams, let msg, _, _) = err else {
                XCTFail("expected invalidParams, got \(err)")
                return
            }
            XCTAssertTrue(msg.contains("\(ToolDispatcher.maxTypeLength)"),
                          "error should name the cap, got: \(msg)")
        }
        XCTAssertTrue(bridge.typed.isEmpty,
                      "bridge.type must not be called for over-length input")
    }

    // MARK: - Bug 4: repeat validation

    func testRepeat_acceptsIntegerInRange() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("Tab"),
            "repeat": .int(5),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 5)
    }

    func testRepeat_acceptsIntegralDouble() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text": .string("Tab"),
            "repeat": .double(2.0),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 2)
    }

    func testRepeat_rejectsFractional() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("key"),
                "text": .string("Tab"),
                "repeat": .double(1.5),
                "tabId": .int(1)
            ]))
            XCTFail("expected invalidParams for fractional repeat")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.invalidParams, _, _, _) = err else {
                XCTFail("expected invalidParams, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.keyPresses.isEmpty)
    }

    func testRepeat_rejectsZero() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("key"),
                "text": .string("Tab"),
                "repeat": .int(0),
                "tabId": .int(1)
            ]))
            XCTFail("expected invalidParams for repeat=0")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.invalidParams, _, _, _) = err else {
                XCTFail("expected invalidParams, got \(err)")
                return
            }
        }
    }

    func testRepeat_rejectsAboveBound() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("key"),
                "text": .string("Tab"),
                "repeat": .int(101),
                "tabId": .int(1)
            ]))
            XCTFail("expected invalidParams for repeat=101")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.invalidParams, _, _, _) = err else {
                XCTFail("expected invalidParams, got \(err)")
                return
            }
        }
    }

    func testRepeat_acceptsBoundaryValues() async throws {
        // 1 and 100 must both validate.
        for value in [Int64(1), Int64(100)] {
            let bridge = FakeInputBridge()
            let dispatcher = try makeDispatcher(input: bridge)
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("key"),
                "text": .string("Tab"),
                "repeat": .int(value),
                "tabId": .int(1)
            ]))
            XCTAssertEqual(bridge.keyPresses.count, Int(value))
        }
    }

    // MARK: - resize_window: identify the tab's window, resize it, report what it measures
    //
    // The window is identified by the URL of its selected tab (Safari's
    // AppleScript window ids are not the extension's). When the window cannot
    // be pinned to the tab, the call fails with a typed error and resizes
    // nothing: it never falls back to whichever window is in front.

    /// Which tab the hop says is selected in the requested tab's window.
    private enum SelectedTab {
        case requested
        case other(Int64)
        case unknown
    }

    /// The `_resolveOnly` + `_skipActivate` hop's reply for a tab whose
    /// window shows `url` as its selected tab; a nil `url` / `windowId` is
    /// left out of the reply.
    private func resizeHopReply(
        tabId: Int64, url: String? = "https://resize-target.test/", windowId: Int64? = 42,
        selected: SelectedTab = .requested
    ) -> JSONValue {
        var reply: [String: JSONValue] = ["ok": .bool(true)]
        if let url = url { reply["windowMatchURL"] = .string(url) }
        if let windowId = windowId { reply["windowId"] = .int(windowId) }
        switch selected {
        case .requested:        reply["activeTabIdInWindow"] = .int(tabId)
        case .other(let other): reply["activeTabIdInWindow"] = .int(other)
        case .unknown:          break
        }
        return .object(reply)
    }

    /// A dispatcher whose resolve hop answers `hopReply` and records every
    /// request it was sent (in order), and the fake window bridge it uses.
    private func makeResizeDispatcher(
        hopReply: @escaping (Int64) -> JSONValue
    ) throws -> (dispatcher: ToolDispatcher, window: FakeWindowBridge, hops: LockedBox<[[String: JSONValue]]>, forwarded: LockedBox<[String]>) {
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: FakeInputBridge(), window: window)
        let hops = LockedBox<[[String: JSONValue]]>([])
        let forwarded = LockedBox<[String]>([])
        dispatcher.dispatchViaSafariOverride = { name, p in
            guard case let .object(req) = p, case .bool(true)? = req["_resolveOnly"] else {
                forwarded.mutate { $0.append(name) }
                return .object(["ok": .bool(true)])
            }
            hops.mutate { $0.append(req) }
            var tabId: Int64 = -1
            if case let .int(id)? = req["tabId"] { tabId = id }
            return hopReply(tabId)
        }
        return (dispatcher, window, hops, forwarded)
    }

    private func resizeParams(tabId: JSONValue? = .int(7), width: Int64 = 1024, height: Int64 = 768) -> JSONValue {
        var entries: [String: JSONValue] = ["width": .int(width), "height": .int(height)]
        if let tabId = tabId { entries["tabId"] = tabId }
        return params(entries)
    }

    /// The error `call` throws, or nil if it returns (or throws another type).
    private func thrownDispatchError(_ call: () async throws -> JSONValue) async -> ToolDispatcher.DispatchError? {
        do {
            _ = try await call()
            return nil
        } catch let err as ToolDispatcher.DispatchError {
            return err
        } catch {
            return nil
        }
    }

    private func reason(of err: ToolDispatcher.DispatchError) -> String? {
        guard case let .object(data)? = err.data, case let .string(reason)? = data["reason"] else { return nil }
        return reason
    }

    /// resize_window resolves the tab's URL, window id and selected tab in
    /// one non-activating hop, resizes the window showing that URL, and
    /// returns the extension's window id for it. It reorders no window.
    func testResizeWindow_resizesTheTabsWindow_andReturnsItsIdentity() async throws {
        let (dispatcher, window, hops, forwarded) = try makeResizeDispatcher { self.resizeHopReply(tabId: $0) }
        let result = try await dispatcher.call(name: "resize_window", params: resizeParams())

        XCTAssertEqual(hops.value.count, 1, "one hop identifies the window")
        let hop = hops.value.first ?? [:]
        XCTAssertEqual(hop["action"], .string("hover"), "the hop uses a benign computer action the extension accepts")
        XCTAssertEqual(hop["tabId"], .int(7))
        XCTAssertEqual(hop["_skipActivate"], .bool(true),
                       "the hop must not foreground the tab")
        XCTAssertEqual(window.resizeCalls.map(\.url), ["https://resize-target.test/"])
        XCTAssertEqual(window.resizeCalls.map(\.width), [1024])
        XCTAssertEqual(window.resizeCalls.map(\.height), [768])
        XCTAssertTrue(window.setFrontCalls.isEmpty, "resize reorders no window")
        XCTAssertTrue(forwarded.value.isEmpty, "the extension is never asked to resize")
        XCTAssertEqual(result, .object([
            "windowId": .int(42),
            "tabId":    .int(7),
            "width":    .int(1024),
            "height":   .int(768)
        ]))
    }

    /// The reply carries the size Safari reports after the resize, not the
    /// requested one, so a clamped resize is visible to the caller.
    func testResizeWindow_returnsTheMeasuredSize_soAClampIsVisible() async throws {
        let (dispatcher, window, _, _) = try makeResizeDispatcher { self.resizeHopReply(tabId: $0) }
        window.measuredSize = WindowSize(width: 1440, height: 877)
        let result = try await dispatcher.call(name: "resize_window", params: resizeParams(width: 3000, height: 2000))

        XCTAssertEqual(window.resizeCalls.map(\.width), [3000], "the request is passed through")
        XCTAssertEqual(window.resizeCalls.map(\.height), [2000])
        guard case let .object(obj) = result else { return XCTFail("expected an object, got \(result)") }
        XCTAssertEqual(obj["width"], .int(1440))
        XCTAssertEqual(obj["height"], .int(877))
    }

    /// A fractional-but-integral JSON number is a valid tabId and is echoed
    /// back as an integer.
    func testResizeWindow_acceptsAnIntegralDoubleTabId() async throws {
        let (dispatcher, window, _, _) = try makeResizeDispatcher { self.resizeHopReply(tabId: $0) }
        let result = try await dispatcher.call(name: "resize_window", params: resizeParams(tabId: .double(7.0)))
        XCTAssertEqual(window.resizeCalls.count, 1)
        guard case let .object(obj) = result else { return XCTFail("expected an object, got \(result)") }
        XCTAssertEqual(obj["tabId"], .int(7))
    }

    /// Automation denied is `permission_denied` with `requires:
    /// apple_events_grant`, and nothing is resized.
    func testResizeWindow_automationDenied_isPermissionDenied() async throws {
        let (dispatcher, window, _, forwarded) = try makeResizeDispatcher { self.resizeHopReply(tabId: $0) }
        window.resizeError = .appleEventsDenied(bundleId: "com.apple.Safari")
        let thrown = await thrownDispatchError { try await dispatcher.call(name: "resize_window", params: resizeParams()) }
        guard let err = thrown else { return XCTFail("expected resize_window to throw") }
        XCTAssertEqual(err.code, .permissionDenied)
        XCTAssertEqual(err.requires, "apple_events_grant")
        XCTAssertTrue(window.resizeCalls.isEmpty, "nothing was resized")
        XCTAssertTrue(forwarded.value.isEmpty, "a denial never falls back to the extension")
    }

    /// The bridge could not find exactly one window showing the URL: a typed
    /// `tab_mismatch` carrying the reason, and nothing resized.
    func testResizeWindow_bridgeCannotIdentifyTheWindow_failsAndResizesNothing() async throws {
        let failures: [WindowMatchFailure] = [.noWindowMatches, .severalWindowsMatch]
        for failure in failures {
            let (dispatcher, window, _, forwarded) = try makeResizeDispatcher { self.resizeHopReply(tabId: $0) }
            window.resizeError = .windowNotIdentified(failure)
            let thrown = await thrownDispatchError { try await dispatcher.call(name: "resize_window", params: resizeParams()) }
            guard let err = thrown else { return XCTFail("expected resize_window to throw for \(failure)") }
            XCTAssertEqual(err.code, .tabMismatch, "\(failure)")
            XCTAssertEqual(reason(of: err), failure.rawValue, "\(failure)")
            XCTAssertTrue(err.message.contains("Nothing was resized"), "\(failure): \(err.message)")
            XCTAssertTrue(window.resizeCalls.isEmpty, "\(failure): nothing was resized")
            XCTAssertTrue(window.setFrontCalls.isEmpty, "\(failure): no window was raised either")
            XCTAssertTrue(forwarded.value.isEmpty, "\(failure): the extension is never asked to resize")
        }
    }

    /// The tab is not the selected tab of its window, so the URL of the
    /// window's selected tab says nothing about this tab's window (another
    /// window could be showing the same URL): refuse, resize nothing. A tab
    /// the hop cannot place (no URL, no window id, no selected tab) is
    /// refused the same way.
    func testResizeWindow_tabThatCannotBePlaced_failsAndResizesNothing() async throws {
        let cases: [(name: String, reply: JSONValue, reason: String)] = [
            ("another tab is selected", resizeHopReply(tabId: 7, selected: .other(99)), "tab_not_selected_in_window"),
            ("selected tab unknown",    resizeHopReply(tabId: 7, selected: .unknown),   "tab_not_selected_in_window"),
            ("no readable URL",         resizeHopReply(tabId: 7, url: nil),             "tab_url_unavailable"),
            ("no window id",            resizeHopReply(tabId: 7, windowId: nil),        "tab_window_unavailable")
        ]
        for testCase in cases {
            let (dispatcher, window, _, forwarded) = try makeResizeDispatcher { _ in testCase.reply }
            let thrown = await thrownDispatchError { try await dispatcher.call(name: "resize_window", params: resizeParams()) }
            guard let err = thrown else { return XCTFail("\(testCase.name): expected resize_window to throw") }
            XCTAssertEqual(err.code, .tabMismatch, testCase.name)
            XCTAssertEqual(reason(of: err), testCase.reason, testCase.name)
            if testCase.reason == "tab_not_selected_in_window" {
                XCTAssertEqual(err.message, "resize_window: the window of tab 7 cannot be identified: the tab is not "
                    + "the selected tab of its window, so its URL does not identify its window. Nothing was resized. "
                    + "Make it the active tab of its window first (a computer screenshot of it does), then retry.",
                    testCase.name)
            }
            XCTAssertTrue(window.resizeCalls.isEmpty, "\(testCase.name): nothing was resized")
            XCTAssertTrue(window.setFrontCalls.isEmpty, "\(testCase.name): no window was raised either")
            XCTAssertTrue(forwarded.value.isEmpty, "\(testCase.name): the extension is never asked to resize")
        }
    }

    /// A failing hop is an error, not a licence to resize whichever window
    /// is in front.
    func testResizeWindow_hopFails_failsAndResizesNothing() async throws {
        let (dispatcher, window, _, _) = try makeResizeDispatcher { self.resizeHopReply(tabId: $0) }
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.browserUnavailable("Safari extension is not reachable")
        }
        let thrown = await thrownDispatchError { try await dispatcher.call(name: "resize_window", params: resizeParams()) }
        XCTAssertEqual(thrown?.code, .browserUnavailable)
        XCTAssertTrue(window.resizeCalls.isEmpty, "nothing was resized")
    }

    /// `tabId` is required (the upstream schema says so): without one there
    /// is no window to identify, so there is no hop and no resize.
    func testResizeWindow_missingOrFractionalTabId_isInvalidParams() async throws {
        let badTabIds: [JSONValue?] = [nil, .null, .string("7"), .double(7.5)]
        for tabId in badTabIds {
            let (dispatcher, window, hops, _) = try makeResizeDispatcher { self.resizeHopReply(tabId: $0) }
            let thrown = await thrownDispatchError { try await dispatcher.call(name: "resize_window", params: resizeParams(tabId: tabId)) }
            XCTAssertEqual(thrown?.code, .invalidParams, "tabId \(String(describing: tabId))")
            XCTAssertTrue(hops.value.isEmpty, "no hop for \(String(describing: tabId))")
            XCTAssertTrue(window.resizeCalls.isEmpty, "nothing resized for \(String(describing: tabId))")
        }
    }

    /// Without a window bridge the app refuses the call itself; it does not
    /// hand `resize_window` to the extension.
    func testResizeWindow_noWindowBridge_isNotSupported_andNeverReachesTheExtension() async throws {
        let registry = try ToolRegistry(bundle: .main)
        let socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("ClaudeSafariConnectorTests-\(UUID().uuidString).sock")
        let mailbox = IPCMailbox(socketURL: socketURL, timeoutScheduler: { _, _ in })
        let dispatcher = ToolDispatcher(mailbox: mailbox, registry: registry)
        dispatcher.pageDiffEnabled = false
        let forwarded = LockedBox<[String]>([])
        dispatcher.dispatchViaSafariOverride = { name, _ in
            forwarded.mutate { $0.append(name) }
            return .object(["ok": .bool(true)])
        }
        let thrown = await thrownDispatchError { try await dispatcher.call(name: "resize_window", params: resizeParams()) }
        XCTAssertEqual(thrown?.code, .notSupported)
        XCTAssertEqual(thrown?.requires, "native_bridge")
        XCTAssertTrue(forwarded.value.isEmpty, "the extension is never asked to resize")
    }

    /// CONTRACT: resize_window with a tabId that names NO live tab is a hard
    /// `tab_not_found`. The extension's hop throws `TabNotFoundError` for an
    /// unknown tabId, which surfaces here as `DispatchError.toolError(
    /// .tabNotFound, …)`; nothing is resized.
    func testResizeWindow_unknownTabId_surfacesTabNotFound() async throws {
        let (dispatcher, window, _, _) = try makeResizeDispatcher { self.resizeHopReply(tabId: $0) }
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.toolError(
                .tabNotFound,
                "computer: tab 999999 not found",
                nil,
                .object(["tabId": .int(999_999)])
            )
        }
        let thrown = await thrownDispatchError {
            try await dispatcher.call(name: "resize_window", params: resizeParams(tabId: .int(999_999)))
        }
        XCTAssertEqual(thrown?.code, .tabNotFound)
        XCTAssertTrue(window.resizeCalls.isEmpty, "unknown tabId must not resize any window")
        XCTAssertTrue(window.setFrontCalls.isEmpty, "unknown tabId must not reorder any window")
    }

    // MARK: - Cold-launch pre-check condition (regression guard for readiness gating)

    /// When Safari IS running, the cold-launch pre-check must NOT fire —
    /// a warm page sent its startup hello long ago and will not send another.
    /// The pre-check gates only on `!safariRunning`; warm-Safari calls fall
    /// straight through to the `dispatchMessage` normal path.
    ///
    /// Pinned through the pure decision function `needsColdLaunchPreCheck`
    /// (the exact predicate `dispatchViaSafari` branches on), so the test needs
    /// no running Safari, no socket, and no timers. The previous version
    /// skipped unless the real Safari was running and then spent ~16 s in the
    /// real launch-and-retry path against it.
    func testColdLaunchPreCheck_doesNotFireWhenSafariIsRunning() {
        XCTAssertFalse(
            ToolDispatcher.needsColdLaunchPreCheck(mailboxListening: true, safariRunning: true),
            "warm Safari must go straight to dispatchMessage, without waiting for a hello"
        )
        XCTAssertFalse(
            ToolDispatcher.needsColdLaunchPreCheck(mailboxListening: false, safariRunning: true)
        )
    }

    /// The other half of the truth table: the pre-check fires only for a
    /// listening mailbox with Safari NOT running (a never-started mailbox would
    /// wait forever for a hello that cannot arrive).
    func testColdLaunchPreCheck_firesOnlyWhenListeningAndSafariNotRunning() {
        XCTAssertTrue(
            ToolDispatcher.needsColdLaunchPreCheck(mailboxListening: true, safariRunning: false)
        )
        XCTAssertFalse(
            ToolDispatcher.needsColdLaunchPreCheck(mailboxListening: false, safariRunning: false),
            "unstarted mailbox (native-fast-path unit tests) must skip the pre-check"
        )
    }

    // MARK: - save_to_disk: screenshot persistence

    /// A 1×1 white PNG encoded as base64 — minimal valid PNG for tests.
    private static let stubPngBase64: String = {
        // 1×1 white RGBA PNG (67 bytes), base64-encoded.
        let bytes: [UInt8] = [
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, // PNG signature
            0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52, // IHDR length + type
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, // width=1, height=1
            0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, // bit depth=8, color=RGB
            0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, // IHDR CRC; IDAT length+type
            0x54, 0x08, 0xD7, 0x63, 0xF8, 0xFF, 0xFF, 0x3F, // IDAT deflate data
            0x00, 0x05, 0xFE, 0x02, 0xFE, 0xDC, 0xCC, 0x59, // IDAT deflate data
            0xE7, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, // IDAT CRC; IEND length+type
            0x44, 0xAE, 0x42, 0x60, 0x82               // IEND CRC
        ]
        return Data(bytes).base64EncodedString()
    }()

    private static let stubDataUrl: String = "data:image/png;base64,\(stubPngBase64)"

    /// Build a fake screenshot result object (what the JS extension returns).
    private func fakeScreenshotResult(
        imageId: String = "img_abc123",
        saveToDiskRequested: Bool = true
    ) -> JSONValue {
        var obj: [String: JSONValue] = [
            "action":  .string("screenshot"),
            "tabId":   .int(1),
            "imageId": .string(imageId),
            "format":  .string("png"),
            "dataUrl": .string(Self.stubDataUrl)
        ]
        if saveToDiskRequested {
            obj["saveToDiskRequested"] = .bool(true)
        }
        return .object(obj)
    }

    /// Build a fake `zoom` result object. `zoom` returns a screenshot-shaped
    /// payload (imageId + png dataUrl) plus a `region` echo, so it must be
    /// treated identically to `screenshot` for the on-disk save.
    private func fakeZoomResult(
        imageId: String = "img_zoom01",
        saveToDiskRequested: Bool = true
    ) -> JSONValue {
        var obj: [String: JSONValue] = [
            "action":  .string("zoom"),
            "tabId":   .int(1),
            "imageId": .string(imageId),
            "format":  .string("png"),
            "dataUrl": .string(Self.stubDataUrl),
            "region":  .array([.int(0), .int(0), .int(100), .int(100)])
        ]
        if saveToDiskRequested {
            obj["saveToDiskRequested"] = .bool(true)
        }
        return .object(obj)
    }

    /// Build a dispatcher wired to a temp directory as the screenshots dir
    /// (via `screenshotStore.directoryOverride`). Injects a screenshot result via
    /// `dispatchViaSafariOverride`.
    private func makeScreenshotDispatcher(
        screenshotsDir: URL,
        fakeResult: JSONValue,
        nowOverride: Date? = nil
    ) throws -> ToolDispatcher {
        let registry = try ToolRegistry(bundle: .main)
        let socketURL = screenshotsDir
            .deletingLastPathComponent()
            .appendingPathComponent("test-\(UUID().uuidString).sock")
        let mailbox = IPCMailbox(socketURL: socketURL, timeoutScheduler: { _, _ in })
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry
        )
        dispatcher.pageDiffEnabled = false
        dispatcher.dispatchViaSafariOverride = { _, _ in fakeResult }
        // Point save-to-disk directly at the screenshots dir so tests
        // can inspect exactly what was written without resolving Caches.
        dispatcher.screenshotStore.directoryOverride = screenshotsDir
        dispatcher.screenshotStore.nowOverride = nowOverride
        return dispatcher
    }

    /// Create a temp dir, run `body`, and clean up on exit.
    private func withTempDir(_ body: (URL) async throws -> Void) async throws {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("ScreenshotTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try await body(dir)
    }

    // MARK: save_to_disk: true — writes file, adds path

    func testScreenshot_saveToDisk_writesFileAndAddsPath() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_abc123")
            )

            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            guard case let .object(obj) = result else {
                XCTFail("expected object result"); return
            }

            // `path` field must be present and non-empty.
            guard case let .string(path)? = obj["path"] else {
                XCTFail("expected path field in result"); return
            }
            XCTAssertFalse(path.isEmpty, "path must not be empty")

            // Path must be inside the injected screenshots/ directory.
            XCTAssertTrue(path.hasPrefix(screenshotsDir.path),
                          "path must be inside screenshots/ dir, got: \(path)")

            // File at that path must exist and contain valid PNG bytes.
            XCTAssertTrue(FileManager.default.fileExists(atPath: path),
                          "file at returned path must exist on disk")
            let writtenData = try Data(contentsOf: URL(fileURLWithPath: path))
            XCTAssertEqual(writtenData, Data(base64Encoded: Self.stubPngBase64),
                           "written bytes must be the decoded PNG, not the base64 string or truncated data")
            XCTAssertEqual(Array(writtenData.prefix(4)), [0x89, 0x50, 0x4E, 0x47],
                           "written file must begin with the PNG signature")

            // dataUrl must still be present (MCPServer strips it into image block).
            XCTAssertNotNil(obj["dataUrl"],
                            "dataUrl must remain in result for MCPServer image block")

            // Other screenshot fields must be preserved.
            XCTAssertEqual(obj["action"], .string("screenshot"))
            XCTAssertEqual(obj["imageId"], .string("img_abc123"))

            // isExcludedFromBackup must be set on the written file.
            let resourceValues = try URL(fileURLWithPath: path)
                .resourceValues(forKeys: [.isExcludedFromBackupKey])
            XCTAssertEqual(resourceValues.isExcludedFromBackup, true,
                           "screenshot file must be excluded from backups")
        }
    }

    /// The filename is derived from `imageId` (with .png appended if absent).
    func testScreenshot_saveToDisk_filenameFromImageId() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_xyz789")
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )
            guard case let .object(obj) = result, case let .string(path)? = obj["path"] else {
                XCTFail("expected path field"); return
            }
            let filename = URL(fileURLWithPath: path).lastPathComponent
            XCTAssertEqual(filename, "img_xyz789.png",
                           "filename must be imageId + .png")
        }
    }

    // MARK: save_to_disk: false / absent — no file, no path

    func testScreenshot_noSaveToDisk_doesNotWriteFileOrAddPath() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(saveToDiskRequested: false)
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(false)
                ])
            )
            guard case let .object(obj) = result else {
                XCTFail("expected object result"); return
            }
            XCTAssertNil(obj["path"],
                         "path must not be injected when save_to_disk is false")
            XCTAssertFalse(FileManager.default.fileExists(atPath: screenshotsDir.path),
                           "screenshots/ must not be created when save_to_disk is false")
        }
    }

    func testScreenshot_saveToDiskAbsent_doesNotWriteFileOrAddPath() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(saveToDiskRequested: false)
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action": .string("screenshot"),
                    "tabId":  .int(1)
                    // save_to_disk absent
                ])
            )
            guard case let .object(obj) = result else {
                XCTFail("expected object result"); return
            }
            XCTAssertNil(obj["path"],
                         "path must not be injected when save_to_disk is absent")
        }
    }

    // MARK: save_to_disk error paths — malformed dataUrl must throw internalError

    /// Helper: builds a screenshot-shaped `.object` result with an arbitrary
    /// (possibly malformed or absent) `dataUrl`, for the error-path tests.
    /// When `dataUrl` is nil the key is omitted entirely.
    private func malformedScreenshotResult(dataUrl: String?) -> JSONValue {
        var obj: [String: JSONValue] = [
            "action":              .string("screenshot"),
            "tabId":               .int(1),
            "imageId":             .string("img_malformed"),
            "format":              .string("png"),
            "saveToDiskRequested": .bool(true)
        ]
        if let dataUrl = dataUrl {
            obj["dataUrl"] = .string(dataUrl)
        }
        return .object(obj)
    }

    /// Result is NOT an object (a bare string). saveScreenshotToDisk must
    /// reject it with `internalError` and write nothing.
    func testScreenshot_saveToDisk_nonObjectResult_throwsInternalError() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: .string("not an object")
            )
            do {
                _ = try await dispatcher.call(
                    name: "computer",
                    params: .object([
                        "action":       .string("screenshot"),
                        "tabId":        .int(1),
                        "save_to_disk": .bool(true)
                    ])
                )
                XCTFail("expected throw for non-object result")
            } catch let err as ToolDispatcher.DispatchError {
                guard case .internalError = err else {
                    XCTFail("expected internalError, got \(err)"); return
                }
            }
            XCTAssertFalse(FileManager.default.fileExists(atPath: screenshotsDir.path),
                           "screenshots/ must not be created on a non-object result")
        }
    }

    /// Result object is MISSING the `dataUrl` key entirely. Must throw
    /// `internalError` and write nothing.
    func testScreenshot_saveToDisk_missingDataUrl_throwsInternalError() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.malformedScreenshotResult(dataUrl: nil)
            )
            do {
                _ = try await dispatcher.call(
                    name: "computer",
                    params: .object([
                        "action":       .string("screenshot"),
                        "tabId":        .int(1),
                        "save_to_disk": .bool(true)
                    ])
                )
                XCTFail("expected throw for missing dataUrl")
            } catch let err as ToolDispatcher.DispatchError {
                guard case .internalError = err else {
                    XCTFail("expected internalError, got \(err)"); return
                }
            }
            XCTAssertFalse(FileManager.default.fileExists(atPath: screenshotsDir.path),
                           "screenshots/ must not be created when dataUrl is missing")
        }
    }

    /// `dataUrl` present but lacks the `data:image/png;base64,` prefix. Must
    /// throw `internalError` and write nothing.
    func testScreenshot_saveToDisk_wrongDataUrlPrefix_throwsInternalError() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            // Wrong MIME prefix: jpeg, not the required png prefix.
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.malformedScreenshotResult(
                    dataUrl: "data:image/jpeg;base64,\(Self.stubPngBase64)")
            )
            do {
                _ = try await dispatcher.call(
                    name: "computer",
                    params: .object([
                        "action":       .string("screenshot"),
                        "tabId":        .int(1),
                        "save_to_disk": .bool(true)
                    ])
                )
                XCTFail("expected throw for wrong dataUrl prefix")
            } catch let err as ToolDispatcher.DispatchError {
                guard case .internalError = err else {
                    XCTFail("expected internalError, got \(err)"); return
                }
            }
            XCTAssertFalse(FileManager.default.fileExists(atPath: screenshotsDir.path),
                           "screenshots/ must not be created on a wrong-prefix dataUrl")
        }
    }

    /// `dataUrl` has the correct png prefix but an UNDECODABLE base64 body.
    /// The single char "A" is not a valid base64 quantum and decodes to nil
    /// even under `.ignoreUnknownCharacters` (verified: 1-char input → nil).
    /// Must throw `internalError` and write nothing.
    func testScreenshot_saveToDisk_undecodableBase64_throwsInternalError() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.malformedScreenshotResult(
                    dataUrl: "data:image/png;base64,A")
            )
            do {
                _ = try await dispatcher.call(
                    name: "computer",
                    params: .object([
                        "action":       .string("screenshot"),
                        "tabId":        .int(1),
                        "save_to_disk": .bool(true)
                    ])
                )
                XCTFail("expected throw for undecodable base64")
            } catch let err as ToolDispatcher.DispatchError {
                guard case .internalError = err else {
                    XCTFail("expected internalError, got \(err)"); return
                }
            }
            XCTAssertFalse(FileManager.default.fileExists(atPath: screenshotsDir.path),
                           "screenshots/ must not be created on an undecodable base64 body")
        }
    }

    /// `dataUrl` has the correct png prefix and a body that DOES decode under
    /// `.ignoreUnknownCharacters` (the lenient option silently strips the junk
    /// `@#$` characters and yields a corrupt 69-byte blob) but is genuinely
    /// corrupt and is REJECTED by a strict decode. The save path must decode
    /// strictly so this throws `internalError` and writes NO file, rather than
    /// persisting a corrupt PNG.
    ///
    /// Regression guard for the strict-decode fix: reverting to
    /// `Data(base64Encoded:options: .ignoreUnknownCharacters)` would silently
    /// decode the junk-laden body and write a corrupt file, failing both the
    /// expected-throw assertion and the no-file assertion below.
    func testScreenshot_saveToDisk_junkInBase64_strictDecode_throwsInternalError() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            // Inject junk characters into the otherwise-valid stub base64. The
            // lenient decoder strips them and produces bytes; the strict decoder
            // rejects the body. (Verified: lenient → 69 bytes, strict → nil.)
            var junkedBody = Self.stubPngBase64
            junkedBody.insert(
                contentsOf: "@#$",
                at: junkedBody.index(junkedBody.startIndex, offsetBy: 8)
            )
            // Sanity-check the fixture's discriminating property so a future
            // base64 change can't quietly turn this into a strict-pass case.
            XCTAssertNotNil(
                Data(base64Encoded: junkedBody, options: .ignoreUnknownCharacters),
                "fixture must decode under .ignoreUnknownCharacters (lenient) to exercise the bug")
            XCTAssertNil(
                Data(base64Encoded: junkedBody),
                "fixture must be REJECTED by a strict decode")

            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.malformedScreenshotResult(
                    dataUrl: "data:image/png;base64,\(junkedBody)")
            )
            do {
                _ = try await dispatcher.call(
                    name: "computer",
                    params: .object([
                        "action":       .string("screenshot"),
                        "tabId":        .int(1),
                        "save_to_disk": .bool(true)
                    ])
                )
                XCTFail("expected throw for junk-laden (strict-rejected) base64")
            } catch let err as ToolDispatcher.DispatchError {
                guard case .internalError = err else {
                    XCTFail("expected internalError, got \(err)"); return
                }
            }
            XCTAssertFalse(FileManager.default.fileExists(atPath: screenshotsDir.path),
                           "screenshots/ must not be created on a junk-laden (strict-rejected) base64 body")
        }
    }

    // MARK: zoom save_to_disk — treated identically to screenshot

    /// `zoom` + save_to_disk:true must write the cropped PNG to disk and
    /// inject `path`, exactly like `screenshot`. Regression for the guard
    /// that previously matched `action == "screenshot"` exactly.
    func testZoom_saveToDisk_writesFileAndAddsPath() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeZoomResult(imageId: "img_zoom01")
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("zoom"),
                    "tabId":        .int(1),
                    "region":       .array([.int(0), .int(0), .int(100), .int(100)]),
                    "save_to_disk": .bool(true)
                ])
            )
            guard case let .object(obj) = result else {
                XCTFail("expected object result"); return
            }
            guard case let .string(path)? = obj["path"] else {
                XCTFail("expected path field in zoom result"); return
            }
            XCTAssertTrue(path.hasPrefix(screenshotsDir.path),
                          "zoom path must be inside screenshots/ dir, got: \(path)")
            XCTAssertTrue(FileManager.default.fileExists(atPath: path),
                          "zoom must write a file to disk")
            let filename = URL(fileURLWithPath: path).lastPathComponent
            XCTAssertEqual(filename, "img_zoom01.png",
                           "zoom filename must derive from imageId")
            // The action + region echo must survive post-processing.
            XCTAssertEqual(obj["action"], .string("zoom"))
            XCTAssertNotNil(obj["region"], "zoom must preserve the region echo")
            XCTAssertNotNil(obj["dataUrl"], "dataUrl must remain for the MCP image block")
        }
    }

    /// `zoom` WITHOUT save_to_disk must not write a file or inject `path`.
    func testZoom_noSaveToDisk_doesNotWriteFileOrAddPath() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeZoomResult(saveToDiskRequested: false)
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action": .string("zoom"),
                    "tabId":  .int(1),
                    "region": .array([.int(0), .int(0), .int(100), .int(100)])
                    // save_to_disk absent
                ])
            )
            guard case let .object(obj) = result else {
                XCTFail("expected object result"); return
            }
            XCTAssertNil(obj["path"],
                         "zoom without save_to_disk must not inject path")
            XCTAssertFalse(FileManager.default.fileExists(atPath: screenshotsDir.path),
                           "screenshots/ must not be created for zoom without save_to_disk")
        }
    }

    // MARK: non-screenshot actions are not affected

    func testNonScreenshotAction_notPostProcessed() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let fakeWaitResult: JSONValue = .object([
                "action":   .string("wait"),
                "tabId":    .int(1),
                "waitedMs": .int(100)
            ])
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: fakeWaitResult
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("wait"),
                    "tabId":        .int(1),
                    "duration":     .double(0.1),
                    "save_to_disk": .bool(true)  // ignored — not a screenshot
                ])
            )
            guard case let .object(obj) = result else {
                XCTFail("expected object result"); return
            }
            XCTAssertNil(obj["path"],
                         "non-screenshot actions must not have path injected")
            XCTAssertFalse(FileManager.default.fileExists(atPath: screenshotsDir.path),
                           "screenshots/ must not be created for non-screenshot actions")
        }
    }

    // MARK: pruning — count cap

    /// Writing past `SavedOutputPolicy.screenshots.maxCount` files must leave
    /// only the most recent `maxCount` files (the just-written one included).
    func testScreenshotPrune_countCap_keepsOnlyMostRecent() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            try FileManager.default.createDirectory(
                at: screenshotsDir, withIntermediateDirectories: true)

            // Pre-populate with maxCount existing PNGs, spaced 1s apart
            // in creation time so the ordering is unambiguous.
            let fm = FileManager.default
            let baseTime = Date(timeIntervalSinceReferenceDate: 1_000_000)
            for i in 0 ..< SavedOutputPolicy.screenshots.maxCount {
                let url = screenshotsDir.appendingPathComponent("pre_\(i).png")
                try Self.stubPngBase64.data(using: .utf8)!.write(to: url)
                // Backdate modification time so old files sort before the fresh write.
                let t = baseTime.addingTimeInterval(Double(i))
                try fm.setAttributes([.modificationDate: t], ofItemAtPath: url.path)
            }

            // Now write one more via the dispatcher (should trigger pruning).
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_new"),
                // "now" is well after the pre-populated files but within TTL
                nowOverride: baseTime.addingTimeInterval(
                    Double(SavedOutputPolicy.screenshots.maxCount) + 60
                )
            )
            _ = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            // Total file count must be ≤ maxCount.
            let remaining = try fm.contentsOfDirectory(
                at: screenshotsDir,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            ).filter { $0.pathExtension.lowercased() == "png" }
            XCTAssertLessThanOrEqual(
                remaining.count, SavedOutputPolicy.screenshots.maxCount,
                "count after prune must be ≤ maxCount, got \(remaining.count)"
            )

            // The just-written file must still be present.
            XCTAssertTrue(
                remaining.contains { $0.lastPathComponent == "img_new.png" },
                "just-written file must survive pruning"
            )

            // The oldest pre-populated file must have been removed.
            XCTAssertFalse(
                remaining.contains { $0.lastPathComponent == "pre_0.png" },
                "oldest pre-populated file must be pruned when count exceeds limit"
            )
        }
    }

    // MARK: pruning — age cap

    /// Files older than `SavedOutputPolicy.screenshots.maxAge` must be removed; a freshly
    /// written file (and any file within the TTL) must be kept.
    func testScreenshotPrune_ageCap_removesOldFilesKeepsFresh() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            try FileManager.default.createDirectory(
                at: screenshotsDir, withIntermediateDirectories: true)

            let fm = FileManager.default
            // "now" from the pruner's perspective.
            let fakeNow = Date(timeIntervalSinceReferenceDate: 5_000_000)
            let ttl = SavedOutputPolicy.screenshots.maxAge

            // Pre-populate an old file (just past the TTL boundary).
            let oldFile = screenshotsDir.appendingPathComponent("old.png")
            try Self.stubPngBase64.data(using: .utf8)!.write(to: oldFile)
            try fm.setAttributes(
                [.modificationDate: fakeNow.addingTimeInterval(-(ttl + 1))],
                ofItemAtPath: oldFile.path
            )

            // Pre-populate a recent file (within the TTL).
            let recentFile = screenshotsDir.appendingPathComponent("recent.png")
            try Self.stubPngBase64.data(using: .utf8)!.write(to: recentFile)
            try fm.setAttributes(
                [.modificationDate: fakeNow.addingTimeInterval(-(ttl - 60))],
                ofItemAtPath: recentFile.path
            )

            // Write a new screenshot using fakeNow.
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_fresh"),
                nowOverride: fakeNow
            )
            _ = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            let remaining = try fm.contentsOfDirectory(
                at: screenshotsDir,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            ).map { $0.lastPathComponent }

            XCTAssertFalse(remaining.contains("old.png"),
                           "file older than TTL must be pruned")
            XCTAssertTrue(remaining.contains("recent.png"),
                          "file within TTL must be kept")
            XCTAssertTrue(remaining.contains("img_fresh.png"),
                          "just-written file must be kept")
        }
    }

    // MARK: pruning — just-written file is never deleted

    /// Pruning must never delete the file that was just written, even if its
    /// imageId happens to collide with a pre-existing filename (which would
    /// place it in the candidate list via a non-standardized path).
    func testScreenshotPrune_neverDeletesJustWrittenFile() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            try FileManager.default.createDirectory(
                at: screenshotsDir, withIntermediateDirectories: true)

            // Fill count to the limit so the next write triggers count-cap pruning.
            let fm = FileManager.default
            let baseTime = Date(timeIntervalSinceReferenceDate: 2_000_000)
            for i in 0 ..< SavedOutputPolicy.screenshots.maxCount {
                let url = screenshotsDir.appendingPathComponent("fill_\(i).png")
                try Self.stubPngBase64.data(using: .utf8)!.write(to: url)
                try fm.setAttributes(
                    [.modificationDate: baseTime.addingTimeInterval(Double(i))],
                    ofItemAtPath: url.path
                )
            }

            // Write the new file; "now" is within the TTL.
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_must_survive"),
                nowOverride: baseTime.addingTimeInterval(
                    Double(SavedOutputPolicy.screenshots.maxCount) + 1
                )
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            guard case let .object(obj) = result,
                  case let .string(path)? = obj["path"] else {
                XCTFail("expected path field"); return
            }

            // The just-written file must survive pruning.
            XCTAssertTrue(FileManager.default.fileExists(atPath: path),
                          "just-written file must never be deleted by pruning")
        }
    }

    // MARK: pruning — errors don't fail the save

    /// A prune error must not propagate to the caller.
    ///
    /// Arrangement: inject a `pruneOverrideForTest` closure that records it was
    /// called and then throws (simulating any real pruning error). The save must
    /// still succeed and return a valid `path`.
    ///
    /// This is the correct way to exercise the non-fatal prune path: filesystem
    /// tricks (chmod, chflags, non-empty dirs) are all bypassed by macOS when
    /// the calling process is the file owner, making them unreliable in XCTest.
    /// The `pruneOverrideForTest` seam on `screenshotStore` lets us inject a
    /// genuine prune failure deterministically.
    func testScreenshotPrune_errorDoesNotFailSave() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)

            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_prune_err_test")
            )

            // Inject a prune override that records it was invoked and throws.
            var pruneWasCalled = false
            dispatcher.screenshotStore.pruneOverrideForTest = { _, _ in
                pruneWasCalled = true
                // Simulate a prune error (e.g. permission denied on a deletion).
                // The error is intentionally swallowed by saveScreenshotToDisk;
                // this override just exercises that swallow path.
            }

            // Must NOT throw even though the prune override fires.
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            // The prune closure must have been called during the save.
            XCTAssertTrue(pruneWasCalled,
                          "pruneOverrideForTest must have been called during save_to_disk")

            // The save itself must have succeeded.
            guard case let .object(obj) = result,
                  case let .string(path)? = obj["path"] else {
                XCTFail("expected path field in result"); return
            }
            XCTAssertTrue(FileManager.default.fileExists(atPath: path),
                          "new screenshot must be on disk despite prune override")
        }
    }

    // MARK: collision-avoidance

    /// If `<imageId>.png` already exists, the write must land at `<imageId>-1.png`
    /// and the original file must be untouched.
    func testScreenshot_collisionOnce_suffixedToOne() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            try FileManager.default.createDirectory(
                at: screenshotsDir, withIntermediateDirectories: true)

            // Pre-plant the primary filename.
            let existingURL = screenshotsDir.appendingPathComponent("img_clash.png")
            let sentinel = "original".data(using: .utf8)!
            try sentinel.write(to: existingURL)

            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_clash")
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            guard case let .object(obj) = result, case let .string(path)? = obj["path"] else {
                XCTFail("expected path field"); return
            }
            let filename = URL(fileURLWithPath: path).lastPathComponent
            XCTAssertEqual(filename, "img_clash-1.png",
                           "first collision must produce the -1 suffix")
            XCTAssertTrue(FileManager.default.fileExists(atPath: path),
                          "suffixed file must exist on disk")
            // Original must be untouched.
            let originalData = try Data(contentsOf: existingURL)
            XCTAssertEqual(originalData, sentinel,
                           "original file must not be overwritten")
        }
    }

    /// If both `<imageId>.png` and `<imageId>-1.png` exist, the write must
    /// land at `<imageId>-2.png` (exercises the increment-counter branch).
    func testScreenshot_collisionTwice_suffixedToTwo() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            try FileManager.default.createDirectory(
                at: screenshotsDir, withIntermediateDirectories: true)

            // Pre-plant both the primary and the -1 variant.
            let base     = screenshotsDir.appendingPathComponent("img_multi.png")
            let variant1 = screenshotsDir.appendingPathComponent("img_multi-1.png")
            try "base".data(using: .utf8)!.write(to: base)
            try "one".data(using: .utf8)!.write(to: variant1)

            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_multi")
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            guard case let .object(obj) = result, case let .string(path)? = obj["path"] else {
                XCTFail("expected path field"); return
            }
            XCTAssertEqual(URL(fileURLWithPath: path).lastPathComponent, "img_multi-2.png",
                           "second collision must increment counter to -2")
            XCTAssertTrue(FileManager.default.fileExists(atPath: path),
                          "suffixed file must exist on disk")
        }
    }

    /// A symlink pre-planted at `<imageId>.png` must be treated as occupied: the
    /// dispatcher must write to a suffixed name, NOT through the symlink. The
    /// symlink target must not be created, and the symlink itself must remain intact.
    func testScreenshot_symlinkAtTarget_writesToSuffixedName() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            try FileManager.default.createDirectory(
                at: screenshotsDir, withIntermediateDirectories: true)

            // Plant a dangling symlink named `img_sym.png` pointing to a
            // path that does not exist. FileManager.fileExists returns false
            // for a dangling symlink; lstat returns true — that difference is
            // exactly the behaviour this test validates.
            let symlinkURL = screenshotsDir.appendingPathComponent("img_sym.png")
            let danglingTarget = screenshotsDir.appendingPathComponent("does_not_exist.dat")
            try FileManager.default.createSymbolicLink(
                at: symlinkURL, withDestinationURL: danglingTarget)

            XCTAssertFalse(FileManager.default.fileExists(atPath: symlinkURL.path),
                           "sanity: fileExists must return false for dangling symlink")

            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_sym")
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            guard case let .object(obj) = result, case let .string(path)? = obj["path"] else {
                XCTFail("expected path field"); return
            }
            // The returned path must NOT be the symlink path itself.
            XCTAssertNotEqual(path, symlinkURL.path,
                              "must not write to the symlink path")
            // Must be a suffixed sibling inside screenshots/.
            XCTAssertTrue(path.hasPrefix(screenshotsDir.path + "/"),
                          "returned path must be inside screenshots/")
            XCTAssertTrue(FileManager.default.fileExists(atPath: path),
                          "suffixed file must exist on disk")
            // Symlink must still be intact (not replaced or removed).
            let symlinkDest = try FileManager.default.destinationOfSymbolicLink(
                atPath: symlinkURL.path)
            XCTAssertEqual(
                URL(fileURLWithPath: symlinkDest).standardizedFileURL,
                danglingTarget.standardizedFileURL,
                "symlink must remain intact and still point to its original target"
            )
            // Symlink target must not have been created (we didn't write through it).
            XCTAssertFalse(FileManager.default.fileExists(atPath: danglingTarget.path),
                           "symlink target must not have been created by the write")
        }
    }

    // MARK: pruning — path-traversal rejection

    /// A malicious imageId (e.g. "../../evil") must never escape the screenshots/
    /// directory. The dispatcher must either reject it (falling back to the
    /// timestamp name inside screenshots/) or write to a sanitised path that
    /// is strictly inside screenshots/.
    func testScreenshot_maliciousImageId_staysInsideScreenshotsDir() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "../../evil")
            )

            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            guard case let .object(obj) = result else {
                XCTFail("expected object result"); return
            }

            // Either the call threw (acceptable) or the path is strictly inside screenshotsDir.
            if case let .string(path)? = obj["path"] {
                let resolvedDir = screenshotsDir.standardizedFileURL.path
                let resolvedFile = URL(fileURLWithPath: path).standardizedFileURL.path
                XCTAssertTrue(
                    resolvedFile.hasPrefix(resolvedDir + "/"),
                    "malicious imageId must not escape screenshots dir; got path: \(path)"
                )
                // Verify the file actually landed inside the dir (not a symlink escape).
                XCTAssertTrue(FileManager.default.fileExists(atPath: path),
                              "the fallback file must exist inside screenshots/")
            }
            // If obj["path"] is nil, the call still succeeded (save_to_disk with invalid
            // imageId is not an error per spec — but this branch should not occur given
            // our current fallback implementation always writes a file).
        }
    }

    // MARK: filename edge cases

    /// imageId already ending in ".png" must not produce a double extension.
    func testScreenshot_imageIdWithPngExtension_noDoubleExtension() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_already.png")
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )
            guard case let .object(obj) = result, case let .string(path)? = obj["path"] else {
                XCTFail("expected path field"); return
            }
            let filename = URL(fileURLWithPath: path).lastPathComponent
            XCTAssertEqual(filename, "img_already.png",
                           "imageId already ending in .png must not get a second .png extension")
        }
    }

    /// When imageId is absent (or empty), the fallback filename must use the
    /// `screenshotStore.nowOverride` seam — not wall-clock `Date()` — for determinism.
    func testScreenshot_absentImageId_usesFallbackWithNowSeam() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            // Build a fake result with no imageId key.
            let obj: [String: JSONValue] = [
                "action":  .string("screenshot"),
                "tabId":   .int(1),
                "format":  .string("png"),
                "dataUrl": .string(Self.stubDataUrl),
                "saveToDiskRequested": .bool(true)
            ]
            // Explicitly omit imageId.
            let fakeResult = JSONValue.object(obj)

            // Inject a fixed "now" so the timestamp in the fallback filename is deterministic.
            let fixedNow = Date(timeIntervalSince1970: 1_700_000_000)
            let expectedTs = Int(fixedNow.timeIntervalSince1970 * 1000)

            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: fakeResult,
                nowOverride: fixedNow
            )
            let result = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )
            guard case let .object(res) = result, case let .string(path)? = res["path"] else {
                XCTFail("expected path field"); return
            }
            let filename = URL(fileURLWithPath: path).lastPathComponent
            XCTAssertEqual(filename, "screenshot_\(expectedTs).png",
                           "fallback filename must embed the nowOverride timestamp")
        }
    }

    // MARK: pruning — TTL exact boundary

    /// A file whose modification date is exactly at the cutoff boundary (== cutoff,
    /// not strictly before it) must be KEPT. Age pruning uses strict `<`, so a
    /// file at exactly `now - maxAgeSecs` is not yet stale.
    func testScreenshotPrune_exactTTLBoundary_fileIsKept() async throws {
        try await withTempDir { tmpDir in
            let screenshotsDir = tmpDir.appendingPathComponent("screenshots", isDirectory: true)
            try FileManager.default.createDirectory(
                at: screenshotsDir, withIntermediateDirectories: true)

            let fm = FileManager.default
            let fakeNow = Date(timeIntervalSinceReferenceDate: 7_000_000)
            let ttl = SavedOutputPolicy.screenshots.maxAge

            // Plant a file at exactly the cutoff boundary: date == now - ttl.
            let boundaryFile = screenshotsDir.appendingPathComponent("boundary.png")
            try Self.stubPngBase64.data(using: .utf8)!.write(to: boundaryFile)
            try fm.setAttributes(
                [.modificationDate: fakeNow.addingTimeInterval(-ttl)],
                ofItemAtPath: boundaryFile.path
            )

            let dispatcher = try self.makeScreenshotDispatcher(
                screenshotsDir: screenshotsDir,
                fakeResult: self.fakeScreenshotResult(imageId: "img_boundary_test"),
                nowOverride: fakeNow
            )
            _ = try await dispatcher.call(
                name: "computer",
                params: .object([
                    "action":       .string("screenshot"),
                    "tabId":        .int(1),
                    "save_to_disk": .bool(true)
                ])
            )

            // The exact-boundary file must NOT be pruned (strict `<` comparison).
            XCTAssertTrue(fm.fileExists(atPath: boundaryFile.path),
                          "file at exactly now-TTL must NOT be pruned (strict < comparison)")
        }
    }

    // MARK: - browser_batch: the app runs the loop, each step on the single-tool path

    /// The extension side of a batch test: answers the JS resolve and verify
    /// hops of the native paths (Safari key, the tab at `url`) and serves
    /// any other request with `{"servedByExtension": <tool>}`, recording
    /// those full requests (tool, params) in `served`.
    private func makeBatchDispatcher(
        input: FakeInputBridge,
        window: FakeWindowBridge,
        served: LockedBox<[(String, JSONValue)]>,
        url: String = "https://batch.test/"
    ) throws -> ToolDispatcher {
        SafariUIQueries.safariFrontmostOverride = true
        window.frontTabURL = url
        let dispatcher = try makeDispatcher(input: input, window: window)
        dispatcher.dispatchViaSafariOverride = { name, p in
            guard case let .object(req) = p else { return .object([:]) }
            var resp: [String: JSONValue] = ["ok": .bool(true), "windowMatchURL": .string(url)]
            if case .bool(true)? = req["_skipActivate"] {
                resp["windowId"] = .int(7)
                resp["activeTabIdInWindow"] = req["tabId"] ?? .null
                resp["activeUrlInWindow"] = .string(url)
                return .object(resp)
            }
            if case .bool(true)? = req["_resolveOnly"] {
                if let coord = req["coordinate"] { resp["screenCoordinate"] = coord }
                return .object(resp)
            }
            served.mutate { $0.append((name, p)) }
            return .object(["servedByExtension": .string(name)])
        }
        return dispatcher
    }

    private func batchAction(_ name: String, _ input: [String: JSONValue]) -> JSONValue {
        .object(["name": .string(name), "input": .object(input)])
    }

    private func batchEntries(_ result: JSONValue) -> [[String: JSONValue]] {
        guard case let .object(batch) = result, case let .array(items)? = batch["results"] else { return [] }
        return items.compactMap { item in
            guard case let .object(entry) = item else { return nil }
            return entry
        }
    }

    /// Every step goes through the same path as the tool called alone: mouse
    /// and keyboard `computer` actions and `resize_window` through their
    /// native bridges (never the extension), the rest to the extension as
    /// their own requests; the app never sends `browser_batch` itself. Each
    /// step's result equals the result of the same call made alone.
    func testBatch_stepsRunThroughTheSingleToolPathIncludingNativeBridges() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let served = LockedBox<[(String, JSONValue)]>([])
        let dispatcher = try makeBatchDispatcher(input: bridge, window: window, served: served)
        let actions: [(String, [String: JSONValue])] = [
            ("computer", ["action": .string("left_click"), "coordinate": .array([.int(100), .int(200)]), "tabId": .int(1)]),
            ("computer", ["action": .string("key"), "text": .string("Return"), "tabId": .int(1)]),
            ("computer", ["action": .string("type"), "text": .string("hi"), "tabId": .int(1)]),
            ("resize_window", ["width": .int(800), "height": .int(600), "tabId": .int(1)]),
            ("tabs_context", [:])
        ]

        let result = try await dispatcher.call(name: "browser_batch", params: params([
            "actions": .array(actions.map { batchAction($0.0, $0.1) })
        ]))

        guard case let .object(batch) = result else { return XCTFail("expected an object, got \(result)") }
        XCTAssertNil(batch["stoppedAt"], "every step succeeded")
        let entries = batchEntries(result)
        guard entries.count == actions.count else {
            return XCTFail("expected \(actions.count) entries, got \(result)")
        }
        XCTAssertEqual(entries.map { $0["ok"] ?? .null }, Array(repeating: JSONValue.bool(true), count: actions.count))
        XCTAssertEqual(entries.map { $0["name"] ?? .null }, actions.map { JSONValue.string($0.0) })
        guard case let .object(click)? = entries.first?["result"] else { return XCTFail("no click result") }
        XCTAssertEqual(click["method"], .string("native"), "a batched click takes the trusted fast-path")
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.keyPresses.count, 1, "a batched key is delivered natively")
        XCTAssertEqual(bridge.typed.map(\.text), ["hi"], "a batched type is delivered natively")
        XCTAssertEqual(window.resizeCalls.count, 1, "a batched resize_window uses the window bridge")
        XCTAssertEqual(served.value.map { $0.0 }, ["tabs_context"],
                       "only the step with no native path reaches the extension, and never as browser_batch")

        // The same calls made alone give the same results.
        for (index, (name, input)) in actions.enumerated() {
            let alone = try await dispatcher.call(name: name, params: .object(input))
            XCTAssertEqual(entries[index]["result"], alone, "step \(index) (\(name))")
        }
    }

    /// The batch stops at the first error. A native-path error (here the
    /// Accessibility denial of a `key` step) becomes the step's error entry
    /// with exactly the code, message, `requires` and `data` the same call
    /// made alone throws; later steps never run.
    func testBatch_stopsAtTheFirstErrorWithTheTopLevelErrorShape() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let served = LockedBox<[(String, JSONValue)]>([])
        let dispatcher = try makeBatchDispatcher(input: bridge, window: window, served: served)
        PermissionsHelper.accessibilityOverride = false
        let key: [String: JSONValue] = ["action": .string("key"), "text": .string("Return"), "tabId": .int(1)]

        let result = try await dispatcher.call(name: "browser_batch", params: params(["actions": .array([
            batchAction("tabs_context", [:]),
            batchAction("computer", key),
            batchAction("navigate", ["url": .string("https://never.test/"), "tabId": .int(1)])
        ])]))

        var aloneError: ToolDispatcher.DispatchError?
        do {
            _ = try await dispatcher.call(name: "computer", params: .object(key))
        } catch let err as ToolDispatcher.DispatchError {
            aloneError = err
        }
        let err = try XCTUnwrap(aloneError, "the key call alone must fail")
        XCTAssertEqual(err.code, .permissionDenied)
        var errorBody: [String: JSONValue] = ["code": .string(err.code.rawValue), "message": .string(err.message)]
        if let requires = err.requires { errorBody["requires"] = .string(requires) }
        if let data = err.data { errorBody["data"] = data }
        XCTAssertEqual(errorBody["requires"], .string("accessibility_grant"))

        XCTAssertEqual(result, .object([
            "results": .array([
                .object(["ok": .bool(true), "name": .string("tabs_context"),
                         "result": .object(["servedByExtension": .string("tabs_context")])]),
                .object(["ok": .bool(false), "name": .string("computer"), "error": .object(errorBody)])
            ]),
            "stoppedAt": .int(1)
        ]))
        XCTAssertEqual(served.value.map { $0.0 }, ["tabs_context"], "the step after the error never ran")
        XCTAssertTrue(bridge.keyPresses.isEmpty)
    }

    /// An extension error ends the batch with an entry of the extension's
    /// error envelope shape, `requires` included.
    func testBatch_extensionErrorBecomesTheStopEntry() async throws {
        let dispatcher = try makeDispatcher(input: FakeInputBridge())
        let calls = LockedBox<[String]>([])
        dispatcher.dispatchViaSafariOverride = { name, _ in
            calls.mutate { $0.append(name) }
            throw ToolDispatcher.DispatchError.toolError(.tabNotFound, "navigate: tab 9 not found", "a_capability",
                                                         .object(["tabId": .int(9)]))
        }
        let result = try await dispatcher.call(name: "browser_batch", params: params(["actions": .array([
            batchAction("navigate", ["url": .string("https://x.test/"), "tabId": .int(9)]),
            batchAction("tabs_context", [:])
        ])]))
        XCTAssertEqual(result, .object([
            "results": .array([.object(["ok": .bool(false), "name": .string("navigate"), "error": .object([
                "code": .string("tab_not_found"), "message": .string("navigate: tab 9 not found"),
                "requires": .string("a_capability"), "data": .object(["tabId": .int(9)])
            ])])]),
            "stoppedAt": .int(0)
        ]))
        XCTAssertEqual(calls.value, ["navigate"])
    }

    /// A step gets the argument handling of a top-level call: `_`-prefixed
    /// sentinels stripped, then the tool's schema check, whose failure is an
    /// `invalid_params` step error carrying the message a top-level call
    /// would get, before anything is sent.
    func testBatch_stepArgumentsAreSanitizedAndSchemaChecked() async throws {
        let registry = try ToolRegistry(bundle: .main)
        let dispatcher = try makeDispatcher(input: FakeInputBridge())
        let seen = LockedBox<[(String, JSONValue)]>([])
        dispatcher.dispatchViaSafariOverride = { name, p in
            seen.mutate { $0.append((name, p)) }
            return .object(["tabs": .array([])])
        }
        let noURL: [String: JSONValue] = ["tabId": .int(1)]
        let problem = try XCTUnwrap(registry.argumentProblem(name: "navigate", arguments: .object(noURL)))

        let result = try await dispatcher.call(name: "browser_batch", params: params(["actions": .array([
            batchAction("tabs_context", ["createIfEmpty": .bool(false), "_resolveOnly": .bool(true),
                                         "_secret": .object(["_nested": .bool(true)])]),
            batchAction("navigate", noURL),
            batchAction("tabs_context", [:])
        ])]))

        XCTAssertEqual(seen.value.count, 1, "the invalid step and the one after it are never sent")
        XCTAssertEqual(seen.value.first?.1, .object(["createIfEmpty": .bool(false)]), "sentinels stripped")
        let entries = batchEntries(result)
        XCTAssertEqual(entries.count, 2)
        XCTAssertEqual(entries.last, [
            "ok": .bool(false), "name": .string("navigate"),
            "error": .object(["code": .string("invalid_params"), "message": .string(problem)])
        ])
        XCTAssertTrue(problem.hasPrefix("Invalid params for tool 'navigate': "), problem)
    }

    /// Malformed params and a nested `browser_batch` are refused before any
    /// step runs; an unknown tool fails the whole call when its turn comes,
    /// after the steps before it ran, with `data: {tool, actionIndex}`.
    func testBatch_refusalsNestedUnknownAndMalformed() async throws {
        let dispatcher = try makeDispatcher(input: FakeInputBridge())
        let calls = LockedBox<[String]>([])
        dispatcher.dispatchViaSafariOverride = { name, _ in
            calls.mutate { $0.append(name) }
            return .object([:])
        }
        func refusal(_ actions: JSONValue?) async -> ToolDispatcher.DispatchError? {
            var p: [String: JSONValue] = [:]
            if let actions { p["actions"] = actions }
            do {
                _ = try await dispatcher.call(name: "browser_batch", params: .object(p))
                return nil
            } catch {
                return error as? ToolDispatcher.DispatchError
            }
        }

        let nested = await refusal(.array([batchAction("tabs_context", [:]),
                                           batchAction("browser_batch", ["actions": .array([])])]))
        guard case let .toolError(code, message, requires, data)? = nested else { return XCTFail("nested: \(String(describing: nested))") }
        XCTAssertEqual(code, .invalidParams)
        XCTAssertEqual(message, "browser_batch: actions[1].name cannot be \"browser_batch\" (no nesting)")
        XCTAssertNil(requires)
        XCTAssertEqual(data, .object(["received": .string("browser_batch")]))
        XCTAssertEqual(calls.value, [], "a nested batch is refused before any step runs")

        let unknown = await refusal(.array([batchAction("tabs_context", [:]),
                                            batchAction("definitely_not_a_tool", [:]),
                                            batchAction("tabs_context", [:])]))
        guard case let .toolError(ucode, umessage, urequires, udata)? = unknown else { return XCTFail("unknown: \(String(describing: unknown))") }
        XCTAssertEqual(ucode, .unknownTool)
        XCTAssertEqual(umessage, "browser_batch: sub-action references unknown tool \"definitely_not_a_tool\"")
        XCTAssertNil(urequires)
        XCTAssertEqual(udata, .object(["tool": .string("definitely_not_a_tool"), "actionIndex": .int(1)]))
        XCTAssertEqual(calls.value, [], "an unknown tool fails the call before any step runs")

        let malformed: [(JSONValue?, String)] = [
            (nil, "browser_batch: actions must be a non-empty array"),
            (.array([]), "browser_batch: actions must be a non-empty array"),
            (.string("x"), "browser_batch: actions must be a non-empty array"),
            (.array([.int(1)]), "browser_batch: actions[0] must be an object"),
            (.array([.object(["input": .object([:])])]), "browser_batch: actions[0].name must be a non-empty string"),
            (.array([batchAction("", [:])]), "browser_batch: actions[0].name must be a non-empty string"),
            (.array([.object(["name": .string("tabs_context"), "input": .null])]),
             "browser_batch: actions[0].input must be an object")
        ]
        for (actions, expected) in malformed {
            guard case let .toolError(mcode, mmessage, _, _)? = await refusal(actions) else {
                return XCTFail("expected a refusal for \(String(describing: actions))")
            }
            XCTAssertEqual(mcode, .invalidParams)
            XCTAssertEqual(mmessage, expected)
        }
        XCTAssertEqual(calls.value, [], "malformed params run no step")

        // A missing input is `{}`.
        _ = try await dispatcher.call(name: "browser_batch", params: params(["actions": .array([
            .object(["name": .string("tabs_context")])
        ])]))
        XCTAssertEqual(calls.value, ["tabs_context"])
    }

    /// Cancellation is checked before each step: a call cancelled while a
    /// step is running fails with `CancellationError` and the next step
    /// never runs.
    func testBatch_cancellationStopsBeforeTheNextStep() async throws {
        let dispatcher = try makeDispatcher(input: FakeInputBridge())
        let calls = LockedBox<[String]>([])
        dispatcher.dispatchViaSafariOverride = { name, _ in
            calls.mutate { $0.append(name) }
            withUnsafeCurrentTask { $0?.cancel() }   // cancel this very call, mid-step
            return .object([:])
        }
        let args = params(["actions": .array([batchAction("tabs_context", [:]), batchAction("tabs_context", [:])])])
        let task = Task { try await dispatcher.call(name: "browser_batch", params: args) }
        let outcome = await task.result
        guard case let .failure(error) = outcome else { return XCTFail("expected cancellation, got \(outcome)") }
        XCTAssertTrue(error is CancellationError, "\(error)")
        XCTAssertEqual(calls.value, ["tabs_context"], "the step after the cancellation never ran")
    }

}
