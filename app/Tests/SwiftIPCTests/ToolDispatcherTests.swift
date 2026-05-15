import XCTest
import CoreGraphics
import Darwin
@testable import ClaudeSafariConnector

/// Tests for `ToolDispatcher`'s native fast-path.
///
/// Architecture under test:
///
/// **Mouse actions** (left_click, right_click, double_click, triple_click,
/// left_click_drag, scroll, hover): handled entirely by the JS extension via
/// synthetic DOM events (`isTrusted: false`). `dispatchComputerNatively`
/// returns nil for all mouse actions, deferring to the `dispatchViaSafari`
/// path. The CGEvent bridge is never called for mouse input. This sidesteps
/// the WebKit `acceptsFirstMouse` background-window limitation.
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
    /// Mouse click/drag tests no longer use CGEvent so the PID is only
    /// needed here to satisfy the setUp override.
    static let stubSafariPid: pid_t = 12345

    override func setUp() {
        super.setUp()
        PermissionsHelper.accessibilityOverride = true
        SafariUIQueries.safariPidOverride = Self.stubSafariPid
    }

    override func tearDown() {
        PermissionsHelper.accessibilityOverride = nil
        SafariUIQueries.safariPidOverride = nil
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

        var clicks: [ClickCall] = []
        var drags: [DragCall] = []
        var typed: [TypeCall] = []
        var keyPresses: [KeyPressCall] = []

        /// If non-nil, `keyCode(forName:)` looks the name up here first
        /// before throwing `unsupportedKey`. Defaults cover the keys used
        /// in tests.
        var keyMap: [String: CGKeyCode] = [
            "return": 0x24, "enter": 0x24,
            "tab": 0x30, "space": 0x31,
            "backspace": 0x33, "delete": 0x33, "forwarddelete": 0x75,
            "escape": 0x35, "esc": 0x35,
            "a": 0x00, "b": 0x0B, "c": 0x08, "v": 0x09, "z": 0x06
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
    }

    /// Minimal Unix-socket client used to simulate the broadcast hello
    /// that `SafariWebExtensionHandler.broadcastLifecycleEnvelope` sends
    /// to each mailbox socket. Mirrors `BgPageReadinessTests.FakeMailboxPeer`
    /// but lives here so the retry-path test is self-contained.
    final class FakeSocketPeer {
        private(set) var fd: Int32 = -1

        init(socketURL: URL) throws {
            let s = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            guard s >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }

            var addr = sockaddr_un()
            addr.sun_family = sa_family_t(AF_UNIX)
            let path = socketURL.path
            withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
                ptr.withMemoryRebound(to: CChar.self, capacity: path.utf8.count + 1) { cptr in
                    _ = strcpy(cptr, path)
                }
            }
            let sunLen = socklen_t(MemoryLayout<sockaddr_un>.size)
            let result = withUnsafePointer(to: &addr) { ptr -> Int32 in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    Darwin.connect(s, saPtr, sunLen)
                }
            }
            guard result == 0 else {
                let e = errno
                Darwin.close(s)
                throw POSIXError(.init(rawValue: e) ?? .EIO)
            }
            self.fd = s
        }

        deinit { if fd >= 0 { Darwin.close(fd) } }

        func send(_ envelope: Envelope) throws {
            let frame = try MailboxFraming.encode(envelope)
            var remaining = frame
            while !remaining.isEmpty {
                let n = remaining.withUnsafeBytes { (ptr: UnsafeRawBufferPointer) -> Int in
                    guard let base = ptr.baseAddress else { return 0 }
                    return Darwin.write(self.fd, base, remaining.count)
                }
                if n <= 0 { throw POSIXError(.EIO) }
                remaining = remaining.advanced(by: n)
            }
        }

        func close() {
            if fd >= 0 { Darwin.close(fd); fd = -1 }
        }
    }

    /// Records `setSafariWindowFront` invocations so tests can assert
    /// per-tab window-focus routing.
    final class FakeWindowBridge: WindowControlBridge {
        var resizeCalls: [(width: Int, height: Int)] = []
        var setBoundsCalls: [(x: Int, y: Int, width: Int, height: Int)] = []
        /// Every `setSafariWindowFront` invocation, in order. The test
        /// can assert on the URL-match reorder requests.
        var setFrontCalls: [String] = []
        /// When non-nil, `setSafariWindowFront` throws this error. Used
        /// to verify the dispatcher tolerates AE failures gracefully.
        var setFrontError: BridgeError?

        func resizeSafariWindow(width: Int, height: Int) throws {
            resizeCalls.append((width, height))
        }
        func setSafariWindowBounds(x: Int, y: Int, width: Int, height: Int) throws {
            setBoundsCalls.append((x, y, width, height))
        }
        func setSafariWindowFront(matchingTabURL: String) throws {
            setFrontCalls.append(matchingTabURL)
            if let err = setFrontError { throw err }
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
        let mailbox = IPCMailbox(socketURL: socketURL)
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: input,
            windowBridge: window
        )
        // Default override: echo the dispatcher's supplied `coordinate`
        // back as `screenCoordinate` (viewport-origin = screen-origin)
        // and return a stub windowMatchURL. Drag tests get the `start`
        // echo too. Tests that need different geometry overwrite this.
        dispatcher.dispatchViaSafariOverride = { _, params in
            guard case let .object(obj) = params else {
                return .object([
                    "ok":               .bool(true),
                    "screenCoordinate": .array([.double(0), .double(0)]),
                    "windowMatchURL":   .string("https://stub.test/")
                ])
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

    // MARK: - Mouse click routing (JS synthetic DOM events)

    /// Coordinate-based click: mouse clicks are now handled entirely by the
    /// JS synthetic DOM event path. The native CGEvent bridge must NOT be
    /// called — `dispatchComputerNatively` returns nil for all mouse actions.
    func testClick_withCoordinate_routesToJSNotCGEvent() async throws {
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
        // Native bridge must NOT be called — JS owns all mouse input.
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "mouse clicks must not reach CGEvent bridge; JS handles them as synthetic DOM events")
        XCTAssertEqual(jsCallCount, 1, "dispatcher must route left_click to the JS handler")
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
            guard case .toolError(.browserUnavailable, _, _) = err else {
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
            guard case .toolError(.permissionDenied, _, _) = err else {
                XCTFail("expected permissionDenied, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.typed.isEmpty)
    }

    /// Mouse clicks don't check accessibility — they're synthetic DOM
    /// events delivered by the JS path. Accessibility denied must not
    /// block a click when the extension is reachable.
    func testClick_accessibilityDenied_doesNotBlock() async throws {
        PermissionsHelper.accessibilityOverride = false
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // JS path returns success.
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object(["clicked": .bool(true)])
        }
        // Should NOT throw — accessibility is only required for keyboard.
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(10), .int(20)]),
            "tabId": .int(1)
        ]))
        XCTAssertTrue(bridge.clicks.isEmpty, "CGEvent bridge must not be called for mouse clicks")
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
                .invalidParams, "left_click requires either ref or coordinate", nil
            )
        }
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click"),
                "tabId": .int(1)
            ]))
            XCTFail("expected JS to fail with invalidParams when neither ref nor coordinate supplied")
        } catch let err as ToolDispatcher.DispatchError {
            if case .toolError(.invalidParams, _, _) = err {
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
                .invalidParams, "left_click_drag with ref is not supported in v1", nil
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
            if case .toolError(.invalidParams, _, _) = err {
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

    /// `type` / `key` invoke `setSafariWindowFront(matchingTabURL:)` so
    /// Safari reorders its internal window stack to put the target
    /// tab's window (matched by URL) at index 1. Combined with
    /// `CGEvent.postToPid`, this routes the keystrokes to the right
    /// window even when Safari is in the background.
    func testType_setsSafariWindowFrontForTargetTab() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":             .bool(true),
                "windowMatchURL": .string("https://type.example.test/")
            ])
        }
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
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":             .bool(true),
                "windowMatchURL": .string("https://key.example.test/")
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string("Return"),
            "tabId":  .int(2)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(window.setFrontCalls, ["https://key.example.test/"])
    }

    /// Mouse clicks are synthetic DOM events dispatched by JS — they do
    /// NOT invoke `setSafariWindowFront`. Only `type` and `key` need the
    /// AE window reorder because they use CGEvent.postToPid (which
    /// requires the target window to be at the front of Safari's stack).
    func testClick_doesNotCallSetSafariWindowFront() async throws {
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
        XCTAssertTrue(bridge.clicks.isEmpty, "CGEvent bridge must not be called for mouse clicks")
        XCTAssertTrue(window.setFrontCalls.isEmpty,
                      "mouse clicks must not invoke AE window reorder — only type/key need it")
    }

    /// AE reorder failure (e.g. window closed between the JS hop and
    /// the AE call) is logged but not surfaced — events still reach
    /// Safari via postToPid, possibly to the wrong window. Same
    /// user-visible behavior as Safari's default routing.
    func testType_setSafariWindowFrontError_proceedsAnyway() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        window.setFrontError = .appleScriptFailed(
            message: "URL of current tab failed", code: -1728
        )
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":             .bool(true),
                "windowMatchURL": .string("https://error.example.test/")
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("type"),
            "text":   .string("hi"),
            "tabId":  .int(2)
        ]))
        XCTAssertEqual(bridge.typed.count, 1, "type proceeds even when AE reorder fails")
        XCTAssertEqual(window.setFrontCalls, ["https://error.example.test/"])
    }

    /// No windowMatchURL in the resolve response → skip the reorder
    /// entirely. Equivalent to pre-fix behavior (events still reach
    /// Safari, just not per-tab-routed).
    func testType_noWindowMatchURL_skipsReorder() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, _ in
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
    /// dispatcher must SKIP the window-front hop and proceed with the
    /// keystrokes — events still go to Safari via `postToPid`, just
    /// possibly to the wrong window.
    func testType_resolveHopThrows_proceedsWithoutWindowFocus() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.browserUnavailable(
                "executeScript transient failure (simulated)"
            )
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("type"),
            "text":   .string("hi"),
            "tabId":  .int(1)
        ]))
        XCTAssertEqual(bridge.typed.count, 1)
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
            guard case .toolError(.invalidParams, let msg, _) = err else {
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
            guard case .toolError(.invalidParams, _, _) = err else {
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
            guard case .toolError(.invalidParams, _, _) = err else {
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
            guard case .toolError(.invalidParams, _, _) = err else {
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

    // MARK: - Cold-launch pre-check condition (regression guard for isBgPageReady gating)

    /// When Safari IS running, the cold-launch pre-check must NOT fire —
    /// even when `isBgPageReady` is `false` (which it always is after every
    /// transient .appex disconnect). The pre-check now gates only on
    /// `!safariRunning`; warm-Safari calls fall straight through to the
    /// `dispatchMessage` normal path.
    func testColdLaunchPreCheck_doesNotFireWhenSafariIsRunning() async throws {
        let safariRunning = !NSRunningApplication.runningApplications(
            withBundleIdentifier: "com.apple.Safari"
        ).isEmpty
        try XCTSkipUnless(safariRunning,
                          "Safari is not running — pre-check test requires Safari to be live")

        let shortID = UUID().uuidString.prefix(8)
        let socketURL = URL(fileURLWithPath: "/tmp/csc-pc-\(shortID).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        try mailbox.start()
        defer { mailbox.stop() }

        XCTAssertTrue(mailbox.isListening, "mailbox must be listening for this test to be meaningful")
        XCTAssertFalse(mailbox.isBgPageReady, "isBgPageReady must be false to exercise the fix")

        let registry = try ToolRegistry(bundle: .main)
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: nil,
            windowBridge: nil,
            requestTimeout: 30.0
        )

        do {
            _ = try await dispatcher.call(name: "get_page_text", params: params([
                "tabId": .int(1)
            ]))
        } catch let err as ToolDispatcher.DispatchError {
            if case .browserUnavailable(let msg) = err {
                XCTAssertFalse(
                    msg.contains("Safari did not become ready within"),
                    "cold-launch pre-check fired spuriously when Safari was running (isBgPageReady=false): \(msg)"
                )
                XCTAssertFalse(
                    msg.contains("did not become ready within 15s"),
                    "retry path still awaiting waitForBgPageReady (deadlock regressed): \(msg)"
                )
            }
        }
    }

    // MARK: - Retry-path waitForBgPageReady (broadcast hello unblocks dispatch)

    /// Verifies that `launchSafariAndRetryDispatch` DOES await
    /// `waitForBgPageReady` and that a simulated broadcast hello unblocks it
    /// promptly so dispatch proceeds.
    func testRetryPath_waitForBgPageReadyUnblockedByBroadcastHello() async throws {
        let shortID = UUID().uuidString.prefix(8)
        let socketURL = URL(fileURLWithPath: "/tmp/csc-retry2-\(shortID).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        try mailbox.start()
        defer { mailbox.stop() }

        XCTAssertFalse(mailbox.isBgPageReady,
                       "isBgPageReady must be false before any Hello — prerequisite for this test")

        let waitTask = Task {
            try await mailbox.waitForBgPageReady(timeout: 5.0)
        }

        try await Task.sleep(nanoseconds: 50_000_000)  // 50ms

        let peer = try FakeSocketPeer(socketURL: socketURL)
        defer { peer.close() }

        for _ in 0 ..< 50 {
            if mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(mailbox.isConnected, "mailbox must accept our fake peer")

        let undirectedHello = Envelope.hello(Hello(
            v: mailboxProtocolVersion,
            id: UUID().uuidString,
            kind: "hello",
            extensionVersion: "1.0.0-test",
            userAgent: "TestAgent/1.0",
            mcpUuid: nil
        ))
        try peer.send(undirectedHello)

        let start = Date()
        do {
            try await waitTask.value
        } catch {
            XCTFail("waitForBgPageReady should have resolved, got \(error)")
            return
        }
        let elapsed = Date().timeIntervalSince(start)
        XCTAssertLessThan(elapsed, 2.0,
                          "waitForBgPageReady should resolve promptly after hello, took \(elapsed)s")
        XCTAssertTrue(mailbox.isBgPageReady,
                      "isBgPageReady should be true after hello — retry path can proceed to dispatchMessage")
    }

}
