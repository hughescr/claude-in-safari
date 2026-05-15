import XCTest
import CoreGraphics
import Darwin
@testable import ClaudeSafariConnector

/// Tests for `ToolDispatcher`'s native fast-path.
///
/// Architecture under test: the dispatcher delegates viewport→screen
/// translation to the JS `_resolveOnly` hop entirely. JS returns a
/// screen-coordinate point (computed from `window.screenX/Y` for the
/// target tab) plus the target tab's URL, used as the cross-runtime
/// window-match key for the AE reorder (Safari AppleScript window ids
/// are NOT the same numbers as `chrome.windows.id`, so URL match is
/// the only stable identifier shared by both sides).
/// Swift dispatches the CGEvent at the JS-supplied screen point via
/// `CGEvent.postToPid`, then asks the AppleScript window bridge to
/// reorder Safari's window stack via `setSafariWindowFront(matchingTabURL:)`
/// (no AX involvement — see `docs/ENTITLEMENTS.md` for the
/// sandbox-vs-AX rationale).
///
/// All tests drive the dispatcher with fake bridges; nothing here posts
/// real CGEvents or runs AppleScript.
final class ToolDispatcherTests: XCTestCase {

    /// Stub PID so the native dispatch path doesn't need a real Safari
    /// process. Key/type tests use this PID; click tests use it as the
    /// target for `postToPid`.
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
    ///     windowMatchURL. Coordinate-bearing click tests that don't care
    ///     about window translation get viewport==screen by default.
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

    // MARK: - Bug 2: ref/coordinate routing on click actions

    /// Coordinate-based click: the dispatcher must hand the viewport
    /// coordinate to the JS resolve hop and dispatch at the
    /// JS-supplied screen coordinate (no Swift-side translation).
    func testClick_withCoordinate_dispatchesAtJSSuppliedScreenCoordinate() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Override the resolve hop to translate viewport (100, 200) to
        // screen (150, 280) — JS owns the math.
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":               .bool(true),
                "screenCoordinate": .array([.double(150), .double(280)]),
                "windowMatchURL":   .string("https://example.test/")
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].kind, "left")
        XCTAssertEqual(bridge.clicks[0].point.x, 150)
        XCTAssertEqual(bridge.clicks[0].point.y, 280)
        XCTAssertEqual(bridge.clicks[0].targetPid, Self.stubSafariPid,
                       "postToPid must route to Safari, not foreground")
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

    /// Safari not running → the native dispatcher surfaces a
    /// `browser_unavailable` rather than calling the bridge with PID 0.
    /// This is the user-facing failure mode when the cold-launch
    /// pre-check is bypassed (e.g. unit tests, native-only dispatch).
    func testClick_safariNotRunning_throwsBrowserUnavailable() async throws {
        // Force the "Safari not running" state regardless of whether
        // Safari is actually running on this developer machine. Using
        // `nil` here would clear the override and fall through to the
        // real NSWorkspace query, making the test non-deterministic.
        SafariUIQueries.safariPidOverride = .some(nil)
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click"),
                "coordinate": .array([.int(100), .int(200)]),
                "tabId": .int(1)
            ]))
            XCTFail("expected browserUnavailable when Safari is not running")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.browserUnavailable, _, _) = err else {
                XCTFail("expected browserUnavailable, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "bridge must not be called when Safari isn't running")
    }

    /// Accessibility denied → the dispatcher surfaces
    /// `permission_denied` before reaching the bridge or any IPC hop.
    /// The CGEvent post would silently no-op without this grant.
    func testClick_accessibilityDenied_throwsPermissionDeniedBeforeBridge() async throws {
        PermissionsHelper.accessibilityOverride = false
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click"),
                "coordinate": .array([.int(10), .int(20)]),
                "tabId": .int(1)
            ]))
            XCTFail("expected permissionDenied when Accessibility is not granted")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.permissionDenied, _, _) = err else {
                XCTFail("expected permissionDenied, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.clicks.isEmpty)
    }

    /// With only `ref`, the native path performs a two-hop resolve: it
    /// asks JS (via `_resolveOnly`) to convert the ref to a screen
    /// coordinate, then dispatches a real CGEvent via `postToPid`.
    func testClick_withRefOnly_resolvesThenDispatchesViaCGEvent() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        var capturedHopName: String?
        var capturedHopParams: JSONValue?
        dispatcher.dispatchViaSafariOverride = { name, p in
            capturedHopName = name
            capturedHopParams = p
            return .object([
                "ok":               .bool(true),
                "action":           .string("left_click"),
                "tabId":            .int(1),
                "ref":              .string("ref_42"),
                "clicked":          .bool(true),
                "coordinate":       .array([.int(120), .int(240)]),
                "screenCoordinate": .array([.int(170), .int(320)]),
                "windowMatchURL":   .string("https://ref.example.test/")
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "ref":    .string("ref_42"),
            "tabId":  .int(1)
        ]))
        // Hop must have been made to the JS computer handler with
        // `_resolveOnly: true` and the original ref/tabId.
        XCTAssertEqual(capturedHopName, "computer")
        guard case let .object(hopObj)? = capturedHopParams else {
            XCTFail("hop params should be an object")
            return
        }
        if case .bool(let v)? = hopObj["_resolveOnly"] {
            XCTAssertTrue(v, "resolve-only sentinel must be true")
        } else {
            XCTFail("resolve hop must carry _resolveOnly")
        }
        if case .string(let r)? = hopObj["ref"] {
            XCTAssertEqual(r, "ref_42")
        } else {
            XCTFail("resolve hop must carry the ref")
        }
        if case .int(let t)? = hopObj["tabId"] {
            XCTAssertEqual(t, 1)
        }
        // Native bridge must have been called with the JS-supplied
        // screen coordinate. Correct PID plumbed through so postToPid
        // lands on Safari.
        XCTAssertEqual(bridge.clicks.count, 1,
                       "ref-click must reach the bridge after a successful resolve")
        XCTAssertEqual(bridge.clicks[0].kind, "left")
        XCTAssertEqual(bridge.clicks[0].point.x, 170, accuracy: 0.01)
        XCTAssertEqual(bridge.clicks[0].point.y, 320, accuracy: 0.01)
        XCTAssertEqual(bridge.clicks[0].targetPid, Self.stubSafariPid)
    }

    /// When both `coordinate` and `ref` are present the native path
    /// uses `coordinate` (documented preference; the JS path makes the
    /// same choice today). JS still owns the translation.
    func testClick_withRefAndCoordinate_prefersCoordinate() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Default resolve override echoes coordinate as screenCoordinate.
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(50), .int(75)]),
            "ref": .string("ref_99"),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].point.x, 50)
        XCTAssertEqual(bridge.clicks[0].point.y, 75)
    }

    /// With neither `coordinate` nor `ref` we still defer to the JS
    /// path — which produces a more informative error than the bridge's
    /// "must be a 2-element array" message. As with the `ref`-only case,
    /// the strict signal is the bridge: no `clicks` recorded means the
    /// native path returned nil before reaching `bridge.leftClick`.
    func testClick_withNeither_defersToJSPath() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click"),
                "tabId": .int(1)
            ]))
            XCTFail("expected dispatch to fail at the IPC layer")
        } catch let err as ToolDispatcher.DispatchError {
            if case .toolError(.invalidParams, _, _) = err {
                XCTFail("native path raised invalidParams instead of deferring")
            }
        }
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "native bridge.leftClick must not be called when no coordinate is supplied")
        XCTAssertTrue(bridge.drags.isEmpty)
    }

    /// Drag with only `ref` (or partial coords) must also defer. Strict:
    /// `bridge.mouseDrag` must not have been called.
    func testDrag_withRefOnly_defersToJSPath() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click_drag"),
                "ref": .string("ref_5"),
                "tabId": .int(1)
            ]))
            XCTFail("expected dispatch to fail at the IPC layer")
        } catch let err as ToolDispatcher.DispatchError {
            if case .toolError(.invalidParams, _, _) = err {
                XCTFail("native path raised invalidParams instead of deferring")
            }
        }
        XCTAssertTrue(bridge.drags.isEmpty,
                      "native bridge.mouseDrag must not be called when start_coordinate is missing")
        XCTAssertTrue(bridge.clicks.isEmpty)
    }

    /// Drag with both endpoints: dispatcher hands BOTH viewport coords
    /// to the JS resolve hop and dispatches at the JS-supplied screen
    /// start/end. Confirms the resolve→drag plumbing carries the second
    /// endpoint correctly.
    func testDrag_bothEndpoints_dispatchesAtJSSuppliedScreenPoints() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":                  .bool(true),
                "screenCoordinate":    .array([.double(60), .double(100)]),
                "screenEndCoordinate": .array([.double(160), .double(300)]),
                "windowMatchURL":      .string("https://drag.example.test/")
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click_drag"),
            "start_coordinate": .array([.int(10), .int(20)]),
            "coordinate": .array([.int(110), .int(220)]),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.drags.count, 1)
        XCTAssertEqual(bridge.drags[0].start, CGPoint(x: 60, y: 100))
        XCTAssertEqual(bridge.drags[0].end, CGPoint(x: 160, y: 300))
        XCTAssertEqual(bridge.drags[0].targetPid, Self.stubSafariPid)
        // Drag must have asked Safari to bring the target window front.
        XCTAssertEqual(window.setFrontCalls, ["https://drag.example.test/"])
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

    /// Click also brings the target window front so subsequent
    /// interactions land on the correct window. The `setSafariWindowFront`
    /// call must arrive with the URL JS resolved.
    func testClick_setsSafariWindowFrontForTargetTab() async throws {
        let bridge = FakeInputBridge()
        let window = FakeWindowBridge()
        let dispatcher = try makeDispatcher(input: bridge, window: window)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":               .bool(true),
                "screenCoordinate": .array([.double(500), .double(600)]),
                "windowMatchURL":   .string("https://click.example.test/")
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(10), .int(20)]),
            "tabId": .int(2)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(window.setFrontCalls, ["https://click.example.test/"])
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

    // MARK: - Resolve-hop failure modes

    /// When the resolve hop throws on a ref-based click, the
    /// dispatcher MUST propagate — refs cannot be resolved to
    /// coordinates without the JS hop.
    func testClick_refResolveHopThrows_propagatesError() async throws {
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
            XCTFail("expected ref-only click to propagate the resolve-hop error")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .browserUnavailable = err else {
                XCTFail("expected browserUnavailable, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.clicks.isEmpty)
    }

    /// When the resolve hop throws on a coordinate-bearing click, the
    /// dispatcher ALSO propagates — there's no sandbox-compatible
    /// fallback for viewport→screen translation. AX is unavailable to
    /// a sandboxed app, so the failure surfaces to the caller rather
    /// than the dispatcher guessing a screen point.
    func testClick_coordinateResolveHopThrows_propagatesError() async throws {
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
            XCTFail("expected coordinate click to propagate the resolve-hop error")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .browserUnavailable = err else {
                XCTFail("expected browserUnavailable, got \(err)")
                return
            }
        }
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "coordinate click must NOT fall back to guessing when resolve throws")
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
    /// native fast-path must NOT short-circuit through the resolve
    /// hop. We return nil so the call falls through to the JS handler.
    func testResolveOnlyOnDispatcher_doesNotShortCircuitNativePath() async throws {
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
