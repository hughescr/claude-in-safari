import XCTest
import CoreGraphics
import Darwin
@testable import ClaudeSafariConnector

/// Tests for `ToolDispatcher`'s native fast-path. These cover the four
/// regressions identified by the second review pass:
///
///   1. `parseKeySpec` ignored space-separated key sequences (the
///      schema's `"Backspace Backspace Delete"` form was rejected).
///   2. Click actions rejected the `ref` parameter outright instead of
///      letting the JS path resolve it via the per-tab ref-map.
///   3. `bridge.type(text:)` had no length cap — a 1 MiB string would
///      synthesize millions of CGEvents.
///   4. `repeat: 1.5` silently truncated to 1 instead of being rejected
///      (and 0/-1/101 were not all consistently rejected).
///
/// All tests drive the dispatcher with fake bridges; nothing here posts
/// real CGEvents or runs AppleScript.
final class ToolDispatcherTests: XCTestCase {

    /// Stub PID + WebArea frame so the native dispatch path doesn't need
    /// a real Safari process. Coordinate-based clicks translate the
    /// viewport input through this frame; key/type/repeat tests don't
    /// touch the frame but still need a PID.
    static let stubSafariPid: pid_t = 12345
    static let stubWebAreaFrame = CGRect(x: 0, y: 0, width: 1280, height: 720)

    override func setUp() {
        super.setUp()
        PermissionsHelper.accessibilityOverride = true
        SafariUIQueries.safariPidOverride = Self.stubSafariPid
        SafariUIQueries.webAreaFrameOverride = Self.stubWebAreaFrame
        // Default window-aware override: AX claims the WebArea inside the
        // matched window has the SAME origin and size as the requested
        // window rect (i.e. simulate zero-chrome, zero-sidebar). Tests
        // that want to model a chrome offset override this with a
        // non-identity transform; tests that just want a static rect
        // can leave it nil and the legacy `webAreaFrameOverride` kicks
        // in instead.
        SafariUIQueries.webAreaInWindowOverride = { rect in rect }
        // No-op setMainWindow by default so the AX call in the
        // dispatcher's click path doesn't actually try to walk the
        // real AX hierarchy. Tests that care about the call record
        // override this and inspect `setMainWindowCalls`.
        SafariUIQueries.setMainWindowOverride = { _ in true }
        SafariUIQueries.setMainWindowCalls.removeAll()
    }

    override func tearDown() {
        PermissionsHelper.accessibilityOverride = nil
        SafariUIQueries.safariPidOverride = nil
        SafariUIQueries.webAreaFrameOverride = nil
        SafariUIQueries.webAreaInWindowOverride = nil
        SafariUIQueries.setMainWindowOverride = nil
        SafariUIQueries.setMainWindowOutcomeOverride = nil
        SafariUIQueries.setMainWindowCalls.removeAll()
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

    final class FakeWindowBridge: WindowControlBridge {
        var resizeCalls: [(width: Int, height: Int)] = []
        var setBoundsCalls: [(x: Int, y: Int, width: Int, height: Int)] = []
        func resizeSafariWindow(width: Int, height: Int) throws {
            resizeCalls.append((width, height))
        }
        func setSafariWindowBounds(x: Int, y: Int, width: Int, height: Int) throws {
            setBoundsCalls.append((x, y, width, height))
        }
    }

    // MARK: - Test scaffolding

    /// Build a dispatcher backed by:
    ///   - the real `ToolRegistry` loaded from the test-host's bundle
    ///     (so the `computer`/`resize_window` tool entries exist),
    ///   - a `FakeInputBridge` / `FakeWindowBridge`,
    ///   - and a default `dispatchViaSafariOverride` that returns a
    ///     synthetic resolve-only response. The response carries
    ///     `windowScreenRect` derived from `webAreaFrameOverride`. With
    ///     the identity `webAreaInWindowOverride` set in setUp, AX
    ///     reports the same rect as the WebArea — so coordinate
    ///     translation is just `webAreaFrameOverride.origin + viewport`.
    ///     Tests that need a specific resolve response can overwrite the
    ///     override after construction.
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
        // Default override: feed the resolve-only path the rect that
        // `webAreaFrameOverride` currently has set, so coordinate-only
        // tests don't need to know the resolve hop exists. Reading
        // the override lazily means tests can change
        // `webAreaFrameOverride` after `makeDispatcher` and the
        // dispatcher's resolve hop will see the change. Ref-bearing
        // resolve calls (which expect a `coordinate` in the response)
        // are handled by per-test overrides that replace this default.
        dispatcher.dispatchViaSafariOverride = { _, _ in
            // SafariUIQueries.webAreaFrameOverride is pid_t??-style:
            // .none → no override, .some(.some) → use the rect,
            // .some(.none) → simulate "no rect". Fall back to the
            // default stub rect when no override is set.
            let f: CGRect = SafariUIQueries.webAreaFrameOverride.flatMap { $0 } ?? Self.stubWebAreaFrame
            return .object([
                "ok":      .bool(true),
                "clicked": .bool(true),
                "windowScreenRect": .object([
                    "x":      .double(f.origin.x),
                    "y":      .double(f.origin.y),
                    "width":  .double(f.size.width),
                    "height": .double(f.size.height)
                ])
            ])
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

    func testClick_withCoordinate_dispatchesNatively() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].kind, "left")
        // The stub WebArea frame has origin (0, 0), so viewport == screen.
        XCTAssertEqual(bridge.clicks[0].point.x, 100)
        XCTAssertEqual(bridge.clicks[0].point.y, 200)
        // The PID must be plumbed through: this is what makes
        // CGEvent.postToPid land on Safari instead of foreground app.
        XCTAssertEqual(bridge.clicks[0].targetPid, Self.stubSafariPid)
    }

    /// Viewport coordinates must be translated to screen by adding the
    /// WebArea origin — the WebArea is where the content area starts,
    /// below Safari's chrome (URL bar, tab bar, bookmarks). Without this
    /// translation, `coordinate: [100, 200]` would click 100px from the
    /// screen's top-left rather than 100px from the viewport's top-left.
    func testClick_withCoordinate_translatesViewportToScreen() async throws {
        // Override the WebArea frame so viewport (0, 0) lands at
        // screen (50, 80). A click at viewport (100, 200) must hit
        // screen (150, 280).
        SafariUIQueries.webAreaFrameOverride = CGRect(x: 50, y: 80, width: 1280, height: 720)
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("left_click"),
            "coordinate": .array([.int(100), .int(200)]),
            "tabId": .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].point.x, 150, "x must be webArea.origin.x + viewport.x")
        XCTAssertEqual(bridge.clicks[0].point.y, 280, "y must be webArea.origin.y + viewport.y")
    }

    /// `left_click_drag` must translate BOTH endpoints through the
    /// viewport-to-screen conversion. A drag from viewport (10, 20) to
    /// (110, 220) with the WebArea at screen (50, 80) lands at screen
    /// (60, 100) → (160, 300).
    func testDrag_withBothCoordinates_translatesBothEndpoints() async throws {
        SafariUIQueries.webAreaFrameOverride = CGRect(x: 50, y: 80, width: 1280, height: 720)
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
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
    }

    /// `type` and `key` actions don't need a WebArea frame (no
    /// coordinate), but they DO need a PID — events must go to Safari,
    /// not the foreground app.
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

    /// With only `ref`, the native path performs a two-hop resolve:
    /// it asks JS (via `_resolveOnly`) to convert the ref to a viewport
    /// coordinate + viewport-screen-rect, translates to screen coords,
    /// and dispatches a real CGEvent via `postToPid`. Critically the
    /// JS hop is the dispatcher's INTERNAL channel, not the upstream
    /// MCP-client request: there's no second public `tools/call`.
    ///
    /// Strategy: install a `dispatchViaSafariOverride` that returns a
    /// synthetic resolve-only response. Assert the native bridge IS
    /// called with the translated screen coordinate AND the correct
    /// Safari PID. Covers the two-hop ref-click path properly (the
    /// pre-fix version of this test only "passed" because the test
    /// host had no live Safari, so the resolve call failed at IPC
    /// and left `bridge.clicks` empty — that path didn't exercise the
    /// CGEvent dispatch at all).
    func testClick_withRefOnly_resolvesThenDispatchesViaCGEvent() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // The JS resolve-only response carries:
        //   * `coordinate: [x, y]` — the ref's rect center in viewport
        //     pixels (JS-resolved geometry).
        //   * `windowScreenRect` — the target tab's outer window rect
        //     in screen coordinates (per-tab; multi-window safe). Swift
        //     uses this to find the matching AX window and then
        //     descends into its AXWebArea to get the precise viewport
        //     origin for translation. With the identity
        //     `webAreaInWindowOverride`, AX reports the same rect as
        //     the WebArea — so the final screen point is just
        //     window-origin + viewport.
        var capturedHopName: String?
        var capturedHopParams: JSONValue?
        dispatcher.dispatchViaSafariOverride = { name, p in
            capturedHopName = name
            capturedHopParams = p
            return .object([
                "ok":         .bool(true),
                "action":     .string("left_click"),
                "tabId":      .int(1),
                "ref":        .string("ref_42"),
                "clicked":    .bool(true),
                "coordinate": .array([.int(120), .int(240)]),
                "windowScreenRect": .object([
                    "x":      .int(50),
                    "y":      .int(80),
                    "width":  .int(1280),
                    "height": .int(720)
                ])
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
        // Native bridge must have been called with the translated
        // screen coordinate: viewport (120, 240) + screen-rect origin
        // (50, 80) = screen (170, 320). Correct PID plumbed through
        // so postToPid lands on Safari.
        XCTAssertEqual(bridge.clicks.count, 1,
                       "ref-click must reach the bridge after a successful resolve")
        XCTAssertEqual(bridge.clicks[0].kind, "left")
        XCTAssertEqual(bridge.clicks[0].point.x, 170, accuracy: 0.01,
                       "viewport.x (120) + screen-rect.origin.x (50)")
        XCTAssertEqual(bridge.clicks[0].point.y, 320, accuracy: 0.01,
                       "viewport.y (240) + screen-rect.origin.y (80)")
        XCTAssertEqual(bridge.clicks[0].targetPid, Self.stubSafariPid)
    }

    /// When both `coordinate` and `ref` are present the native path
    /// uses `coordinate` (documented preference; the JS path makes the
    /// same choice today).
    func testClick_withRefAndCoordinate_prefersCoordinate() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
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

    // MARK: - Critical: tab-window affinity (multi-window correctness)

    /// Multi-window scenario: tab A lives in window 1 (rect 0,0–800,600);
    /// tab B lives in window 2 (rect 900,100–1700,700). A `left_click`
    /// for tab B with viewport coordinate (50, 50) must land on screen
    /// (950, 150) — the window 2 origin plus the viewport offset.
    /// Before the fix, the dispatcher would use
    /// `safariWebAreaScreenFrame` which always returns the FIRST AX
    /// window's rect, so tab B's click would land at screen (50, 50)
    /// in window 1. The JS resolve-only hop (which runs in tab B's
    /// content world) is the per-tab correctness gate.
    func testClick_multiWindow_translatesAgainstTargetTabsWindow() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Simulate tab B's window: outer window rect at screen
        // (900, 150). Override the JS resolve hop to return THAT
        // rect — proving Swift uses the JS-supplied window rect to
        // scope the AX WebArea lookup, not the legacy front-window
        // path (which the stubbed webAreaFrameOverride at (0,0,...)
        // would imply). The identity webAreaInWindowOverride set in
        // setUp means AX reports the WebArea at the same origin as
        // the window.
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":      .bool(true),
                "clicked": .bool(true),
                "windowScreenRect": .object([
                    "x":      .double(900),
                    "y":      .double(150),
                    "width":  .double(800),
                    "height": .double(600)
                ])
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(50), .int(50)]),
            "tabId":      .int(2)  // tab B
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        XCTAssertEqual(bridge.clicks[0].point.x, 950, accuracy: 0.01,
                       "viewport.x (50) + tab-B-window.origin.x (900)")
        XCTAssertEqual(bridge.clicks[0].point.y, 200, accuracy: 0.01,
                       "viewport.y (50) + tab-B-window.origin.y (150)")
    }

    /// Regression: the JS hop returns the OUTER window rect (`screenX`,
    /// `screenY`, `outerWidth`, `outerHeight`). The dispatcher must use
    /// AX to find the AXWebArea INSIDE the matched window — NOT estimate
    /// the viewport origin by half of `outerWidth - innerWidth` (which
    /// the previous chrome-symmetry math did). With a vertical tab
    /// sidebar all the chrome-width is on the LEFT, so half-math
    /// under-shifts by tens of pixels and clicks land in the sidebar.
    ///
    /// This test simulates a sidebar: JS window rect at (200, 100, 1000,
    /// 800); AX reports the WebArea at (440, 180, 760, 720) — 240 px
    /// shifted right (sidebar) and 80 px shifted down (URL bar). A
    /// viewport click at (10, 10) must land at screen (450, 190) —
    /// `webAreaOrigin + viewportCoord` — NOT at the buggy
    /// `windowOrigin + halfChromeWidth + viewportCoord` (which would
    /// place it at (200 + 120 + 10, 100 + 80 + 10) = (330, 190), tens
    /// of pixels left of the actual content area).
    func testClick_chromeOffset_translatesAgainstWebAreaNotHalfChrome() async throws {
        // AX-side override: simulate a left sidebar. Window at (200,100)
        // has its WebArea at (440, 180) — sidebar width 240, chrome
        // height 80.
        SafariUIQueries.webAreaInWindowOverride = { rect in
            CGRect(x: rect.origin.x + 240, y: rect.origin.y + 80,
                   width: rect.width - 240, height: rect.height - 80)
        }
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":      .bool(true),
                "clicked": .bool(true),
                "windowScreenRect": .object([
                    "x":      .double(200),
                    "y":      .double(100),
                    "width":  .double(1000),
                    "height": .double(800)
                ])
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(10), .int(10)]),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1)
        // EXPECTED: webArea.origin (440, 180) + viewport (10, 10) = (450, 190)
        // BUGGY (old chromeWidth/2 math): window.origin (200, 100) +
        //   halfChrome (120, 80) + viewport (10, 10) = (330, 190) —
        //   tens of pixels left of the actual content area.
        XCTAssertEqual(bridge.clicks[0].point.x, 450, accuracy: 0.01,
                       "x must use AX WebArea origin (440), NOT windowOrigin + halfChromeWidth (330)")
        XCTAssertEqual(bridge.clicks[0].point.y, 190, accuracy: 0.01,
                       "y must use AX WebArea origin (180) + viewport (10) = 190")
    }

    /// Companion: when JS supplies the rect for tab B's window, the
    /// dispatcher must ALSO ask AX to make that window the key window.
    /// Without this, keystrokes posted via `postToPid` go to whichever
    /// window Safari most recently focused — defeating the per-tab
    /// routing. The assertion is that `setMainSafariWindow` was
    /// invoked with the matching window rect.
    func testType_multiWindow_setsKeyWindowToTargetTab() async throws {
        // Record `setMainSafariWindow` invocations.
        SafariUIQueries.setMainWindowOverride = { _ in true }
        SafariUIQueries.setMainWindowCalls.removeAll()
        defer {
            SafariUIQueries.setMainWindowOverride = nil
            SafariUIQueries.setMainWindowCalls.removeAll()
        }

        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Tab B's window:
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":      .bool(true),
                "clicked": .bool(true),
                "windowScreenRect": .object([
                    "x":      .double(900),
                    "y":      .double(150),
                    "width":  .double(800),
                    "height": .double(600)
                ])
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("type"),
            "text":   .string("hi"),
            "tabId":  .int(2)
        ]))
        // Bridge must have typed to the right Safari PID.
        XCTAssertEqual(bridge.typed.count, 1)
        XCTAssertEqual(bridge.typed[0].text, "hi")
        // AX must have been asked to make the window at (900, 150)
        // the key window.
        XCTAssertEqual(SafariUIQueries.setMainWindowCalls.count, 1,
                       "type must invoke setMainSafariWindow to route keystrokes to the right window")
        let rect = SafariUIQueries.setMainWindowCalls[0]
        XCTAssertEqual(rect.origin.x, 900, accuracy: 0.01)
        XCTAssertEqual(rect.origin.y, 150, accuracy: 0.01)
    }

    // MARK: - Major #4: multi-window tests for key/drag + foreground guard

    /// Mirror of `testType_multiWindow_setsKeyWindowToTargetTab` for
    /// `key`. The dispatcher must route key events to the AX window
    /// matching tab B's JS-supplied window rect, NOT whatever window
    /// Safari most recently focused.
    func testKey_multiWindow_setsKeyWindowToTargetTab() async throws {
        SafariUIQueries.setMainWindowCalls.removeAll()
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Tab B's window:
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":      .bool(true),
                "clicked": .bool(true),
                "windowScreenRect": .object([
                    "x":      .double(900),
                    "y":      .double(150),
                    "width":  .double(800),
                    "height": .double(600)
                ])
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action": .string("key"),
            "text":   .string("Return"),
            "tabId":  .int(2)
        ]))
        XCTAssertEqual(bridge.keyPresses.count, 1)
        XCTAssertEqual(SafariUIQueries.setMainWindowCalls.count, 1,
                       "key must invoke setMainSafariWindow for the target tab's window")
        let rect = SafariUIQueries.setMainWindowCalls[0]
        XCTAssertEqual(rect.origin.x, 900, accuracy: 0.01)
        XCTAssertEqual(rect.origin.y, 150, accuracy: 0.01)
    }

    /// Mirror of `testClick_multiWindow_translatesAgainstTargetTabsWindow`
    /// for `left_click_drag`. Both endpoints must translate against the
    /// target tab's window rect — not a stale front-window WebArea.
    func testDrag_multiWindow_translatesAgainstTargetTabsWindow() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Tab B's window:
        dispatcher.dispatchViaSafariOverride = { _, _ in
            return .object([
                "ok":      .bool(true),
                "clicked": .bool(true),
                "windowScreenRect": .object([
                    "x":      .double(900),
                    "y":      .double(150),
                    "width":  .double(800),
                    "height": .double(600)
                ])
            ])
        }
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("left_click_drag"),
            "start_coordinate": .array([.int(10), .int(20)]),
            "coordinate":       .array([.int(50), .int(60)]),
            "tabId":            .int(2)
        ]))
        XCTAssertEqual(bridge.drags.count, 1)
        XCTAssertEqual(bridge.drags[0].start, CGPoint(x: 910, y: 170),
                       "start: viewport (10, 20) + window.origin (900, 150)")
        XCTAssertEqual(bridge.drags[0].end, CGPoint(x: 950, y: 210),
                       "end: viewport (50, 60) + window.origin (900, 150)")
        // The drag must also have requested key-window focus for the
        // target tab's window.
        XCTAssertEqual(SafariUIQueries.setMainWindowCalls.count, 1)
        XCTAssertEqual(SafariUIQueries.setMainWindowCalls[0].origin.x, 900, accuracy: 0.01)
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
    /// This is a source-level guard rather than a runtime intercept —
    /// the dispatcher has no DI for `NSRunningApplication` and adding
    /// one would inflate the surface area. Grepping `ToolDispatcher.swift`
    /// and the `Bridges/` directory catches a regression that adds the
    /// forbidden call. We deliberately scope to those two surfaces
    /// (and exclude `App.swift`, which legitimately activates our OWN
    /// app for onboarding UI).
    func testNativeDispatch_doesNotActivateSafari() throws {
        // Derive the repo's source tree from `#filePath` (the path of
        // THIS test file at compile time). This file lives at
        // `app/Tests/SwiftIPCTests/ToolDispatcherTests.swift`; the
        // dispatcher sources live at `app/ClaudeSafariConnector/`.
        // Walking three levels up from this file's directory lands at
        // `app/`, which contains `ClaudeSafariConnector/`.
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

        // Files in scope for the foreground guard. App.swift owns
        // onboarding-UI activation of OUR app, which is fine and not
        // covered by this guard.
        let scopedFiles = [
            "ToolDispatcher.swift",
            "Bridges/SafariUIQueries.swift",
            "Bridges/AppleScriptBridge.swift",
            "Bridges/CGEventBridge.swift",
        ]

        // Forbidden tokens: any of these in the dispatcher / bridge
        // sources is a regression. Match conservatively — `.activate(`
        // alone would false-positive on `config.activates = false`.
        // The patterns below target the actual side-effecting APIs.
        let forbidden = [
            ".activate(ignoringOtherApps:",
            ".activate(options:",
            "NSRunningApplication.activate",
            ".activateApplication(at:",
            "config.activates = true",
            "kAXFocusedWindowAttribute",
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
                      "Forbidden foreground-activation tokens found: \(offenders). Safari must never be brought to the foreground by the dispatcher; AX-driven main-window changes are the only sanctioned mechanism.")
    }

    // MARK: - Major #3: resolve-hop throw fallback

    /// When `dispatchViaSafariOverride` throws on a COORDINATE-based
    /// click (e.g. transient `executeScript` failure, tab gone, content
    /// script not ready), the native dispatcher must fall back to
    /// AX-only translation rather than propagating the failure. The
    /// user-supplied viewport coordinate doesn't need JS resolution;
    /// only the per-tab window-rect resolution would have benefited
    /// from JS, so AX front-window WebArea is a reasonable fallback.
    func testClick_coordinateResolveHopThrows_fallsBackToAX() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Resolve hop throws — simulating a transient executeScript
        // failure. With the fallback, the click still lands via AX
        // front-window WebArea (the legacy `webAreaFrameOverride`).
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.browserUnavailable(
                "executeScript transient failure (simulated)"
            )
        }
        // Set up a non-identity AX WebArea so the test proves the
        // fallback path used IT (not a no-op default).
        SafariUIQueries.webAreaFrameOverride = CGRect(x: 100, y: 200, width: 1280, height: 720)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(10), .int(20)]),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1,
                       "coordinate click must fall back to AX, not propagate the throw")
        XCTAssertEqual(bridge.clicks[0].point.x, 110, accuracy: 0.01,
                       "fallback uses AX webArea origin (100) + viewport (10) = 110")
        XCTAssertEqual(bridge.clicks[0].point.y, 220, accuracy: 0.01,
                       "fallback uses AX webArea origin (200) + viewport (20) = 220")
    }

    /// When the resolve hop throws on a REF-based click, the dispatcher
    /// MUST propagate — refs cannot be resolved to coordinates without
    /// the JS hop, so there's no fallback. The user gets a meaningful
    /// error rather than a click landing somewhere arbitrary.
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
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "bridge must not be called when ref resolve fails")
    }

    /// When the resolve hop throws on a `type` (no coordinate), the
    /// dispatcher must SKIP the focus hop and proceed with the keystrokes
    /// — events still go to Safari via `postToPid`, just possibly to
    /// the wrong window. Same fallback behavior as pre-fix.
    func testType_resolveHopThrows_proceedsWithoutWindowFocus() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Record `setMainSafariWindow` invocations to prove they did
        // NOT occur (no rect → no focus hop).
        SafariUIQueries.setMainWindowCalls.removeAll()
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
        XCTAssertEqual(bridge.typed.count, 1,
                       "type must proceed even when resolveOnly throws")
        XCTAssertEqual(bridge.typed[0].text, "hi")
        XCTAssertTrue(SafariUIQueries.setMainWindowCalls.isEmpty,
                      "no setMainSafariWindow call when resolve throws (no window rect to match)")
    }

    /// Drag with both coordinates and a throwing resolve hop must
    /// still drag via AX-only translation. Same logic as click.
    func testDrag_resolveHopThrows_fallsBackToAX() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        dispatcher.dispatchViaSafariOverride = { _, _ in
            throw ToolDispatcher.DispatchError.browserUnavailable(
                "executeScript transient failure (simulated)"
            )
        }
        SafariUIQueries.webAreaFrameOverride = CGRect(x: 100, y: 200, width: 1280, height: 720)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":           .string("left_click_drag"),
            "start_coordinate": .array([.int(10), .int(20)]),
            "coordinate":       .array([.int(110), .int(220)]),
            "tabId":            .int(1)
        ]))
        XCTAssertEqual(bridge.drags.count, 1)
        XCTAssertEqual(bridge.drags[0].start, CGPoint(x: 110, y: 220))
        XCTAssertEqual(bridge.drags[0].end, CGPoint(x: 210, y: 420))
    }

    // MARK: - Major #2: minimized / unreachable window

    /// When AX reports the target window is minimized, the dispatcher
    /// must throw `browser_unavailable` rather than typing into
    /// whatever window was previously focused (macOS silently ignores
    /// `kAXMainAttribute` writes on minimized windows).
    func testType_targetWindowMinimized_throwsBrowserUnavailable() async throws {
        SafariUIQueries.setMainWindowOverride = nil
        SafariUIQueries.setMainWindowOutcomeOverride = { _ in .minimized }
        defer {
            SafariUIQueries.setMainWindowOutcomeOverride = nil
            SafariUIQueries.setMainWindowOverride = { _ in true }
        }

        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("type"),
                "text":   .string("hi"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected browser_unavailable for minimized target window")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.browserUnavailable, let msg, let data) = err else {
                XCTFail("expected browser_unavailable, got \(err)")
                return
            }
            XCTAssertTrue(msg.localizedCaseInsensitiveContains("minimized"),
                          "error must name the minimized state: \(msg)")
            if case .object(let d)? = data, case .string(let req)? = d["requires"] {
                XCTAssertEqual(req, "unminimize_target_window",
                               "machine-readable taxonomy must surface for the minimized case")
            } else {
                XCTFail("expected data.requires = unminimize_target_window")
            }
        }
        XCTAssertTrue(bridge.typed.isEmpty,
                      "bridge.type must NOT be called when the window is minimized")
    }

    /// When AX reports the target window is not reachable (the
    /// post-set re-read of `kAXMainAttribute` shows the write was
    /// silently ignored — typical for fullscreen-in-another-Space
    /// windows), the dispatcher must throw `browser_unavailable`
    /// with the off-Space taxonomy.
    func testType_targetWindowNotReachable_throwsBrowserUnavailable() async throws {
        SafariUIQueries.setMainWindowOverride = nil
        SafariUIQueries.setMainWindowOutcomeOverride = { _ in .notReachable }
        defer {
            SafariUIQueries.setMainWindowOutcomeOverride = nil
            SafariUIQueries.setMainWindowOverride = { _ in true }
        }

        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("key"),
                "text":   .string("Return"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected browser_unavailable for not-reachable target window")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.browserUnavailable, _, let data) = err else {
                XCTFail("expected browser_unavailable, got \(err)")
                return
            }
            if case .object(let d)? = data, case .string(let req)? = d["requires"] {
                XCTAssertEqual(req, "switch_to_target_window_space")
            } else {
                XCTFail("expected data.requires = switch_to_target_window_space")
            }
        }
        XCTAssertTrue(bridge.keyPresses.isEmpty,
                      "bridge.pressKey must NOT be called when the window is unreachable")
    }

    /// `.noMatch` from `setMainSafariWindow` is a SOFT failure — the
    /// dispatcher logs but proceeds (events still reach Safari via
    /// postToPid, just possibly to the wrong window). This is the
    /// same behavior as pre-fix: a missing window match shouldn't
    /// block legitimate input synthesis.
    func testClick_targetWindowNoMatch_proceedsWithoutError() async throws {
        SafariUIQueries.setMainWindowOverride = nil
        SafariUIQueries.setMainWindowOutcomeOverride = { _ in .noMatch }
        defer {
            SafariUIQueries.setMainWindowOutcomeOverride = nil
            SafariUIQueries.setMainWindowOverride = { _ in true }
        }

        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        _ = try await dispatcher.call(name: "computer", params: params([
            "action":     .string("left_click"),
            "coordinate": .array([.int(10), .int(20)]),
            "tabId":      .int(1)
        ]))
        XCTAssertEqual(bridge.clicks.count, 1,
                       "noMatch must NOT block the click — fallback to default focus")
    }

    // MARK: - Defense in depth: dispatcher refuses MCP-client _resolveOnly

    /// If `_resolveOnly: true` reaches the dispatcher (the MCP boundary
    /// strip is the primary defense; this is defense in depth), the
    /// native fast-path must NOT short-circuit through the resolve
    /// hop. We return nil so the call falls through to the JS handler
    /// — which will run `doResolveOnly` itself but only after
    /// `MCPServer.sanitizeMCPArguments` has stripped the flag in real
    /// requests. Bridge state is the assertion: the input bridge must
    /// not have been called.
    func testResolveOnlyOnDispatcher_doesNotShortCircuitNativePath() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        // Clear the default override — we want to PROVE that even with
        // _resolveOnly set, native dispatch doesn't enter resolveOnly.
        // The call will fail at the IPC layer (no Safari, mailbox not
        // started), but the bridge state is what we assert.
        dispatcher.dispatchViaSafariOverride = { _, _ in
            // If the dispatcher were short-circuiting, this would
            // never be invoked; instead the IPC failure proves the
            // path fell through to dispatchViaSafari for the JS
            // handler to deal with.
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
            // bridge wasn't called, which would only happen if the
            // _resolveOnly check was bypassed.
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
    ///
    /// Strategy: start a mailbox (so `isListening == true`), verify Safari is
    /// running, then call a JS-path tool and confirm the error is NOT the
    /// cold-launch pre-check's distinctive message.
    ///
    /// Two error sources are possible when the extension is not installed:
    ///   A. Pre-check path (OLD BUG): `browserUnavailable("Safari did not
    ///      become ready within Xs — extension may not be installed…")`
    ///   B. Retry path (correct behavior): `browserUnavailable("Safari
    ///      extension is not reachable after launch: …")`
    ///
    /// We assert we see B (or any non-A error), NOT A. Message A can only
    /// appear if the pre-check's `waitForBgPageReady` ran, which it must not
    /// when Safari is already running.
    ///
    /// The test is skipped when Safari is not running because in that state
    /// the pre-check is _expected_ to fire (and does so correctly).
    func testColdLaunchPreCheck_doesNotFireWhenSafariIsRunning() async throws {
        let safariRunning = !NSRunningApplication.runningApplications(
            withBundleIdentifier: "com.apple.Safari"
        ).isEmpty
        try XCTSkipUnless(safariRunning,
                          "Safari is not running — pre-check test requires Safari to be live")

        // Unix socket paths have a 104-char limit on macOS. Use /tmp with a
        // short UUID prefix to stay well under the limit.
        let shortID = UUID().uuidString.prefix(8)
        let socketURL = URL(fileURLWithPath: "/tmp/csc-pc-\(shortID).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        try mailbox.start()
        defer { mailbox.stop() }

        // Confirm mailbox is listening and bg page is NOT ready (the
        // condition that used to trigger the spurious pre-check).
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
            // `get_page_text` is a JS-path tool (no native fast-path), so
            // it must go through the pre-check gate and then dispatchMessage.
            _ = try await dispatcher.call(name: "get_page_text", params: params([
                "tabId": .int(1)
            ]))
            // Success is valid only if the extension IS installed.
        } catch let err as ToolDispatcher.DispatchError {
            if case .browserUnavailable(let msg) = err {
                // The pre-check error is distinctively: "Safari did not become
                // ready within Xs — extension may not be installed or enabled".
                // If we see this message, the old pre-check bug has regressed.
                XCTAssertFalse(
                    msg.contains("Safari did not become ready within"),
                    "cold-launch pre-check fired spuriously when Safari was running (isBgPageReady=false): \(msg)"
                )
                // The old retry-path deadlock produced: "Safari launched but
                // extension background page did not become ready within 15s".
                // With the fix, waitForBgPageReady is no longer called in the
                // retry path, so this message should never appear.
                XCTAssertFalse(
                    msg.contains("did not become ready within 15s"),
                    "retry path still awaiting waitForBgPageReady (deadlock regressed): \(msg)"
                )
            }
            // Any other error variant (mailboxTimeout, toolError, etc.) means
            // dispatchMessage was invoked — pre-check was not the gate.
        }
    }

    // MARK: - Retry-path waitForBgPageReady (broadcast hello unblocks dispatch)

    /// Verifies that `launchSafariAndRetryDispatch` DOES await
    /// `waitForBgPageReady` and that a simulated broadcast hello unblocks it
    /// promptly so dispatch proceeds.
    ///
    /// The fix (restoring `waitForBgPageReady` in the retry path) relies on
    /// the bg page's proactive startup hello being broadcast to every mailbox
    /// socket by `SafariWebExtensionHandler.broadcastLifecycleEnvelope`. In
    /// this test we simulate that broadcast by sending a hello directly to the
    /// mailbox socket, then asserting that `isBgPageReady` flips and the
    /// `waitForBgPageReady` call returns promptly.
    ///
    /// We test the readiness-wait mechanism independently of Safari launching
    /// so the test runs on any CI environment without requiring Safari to be
    /// absent. The `ToolDispatcher.launchSafariAndRetryDispatch` codepath is
    /// what calls `waitForBgPageReady` with a 15s timeout; here we verify the
    /// underlying mailbox mechanism that makes it work.
    func testRetryPath_waitForBgPageReadyUnblockedByBroadcastHello() async throws {
        let shortID = UUID().uuidString.prefix(8)
        let socketURL = URL(fileURLWithPath: "/tmp/csc-retry2-\(shortID).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        try mailbox.start()
        defer { mailbox.stop() }

        // Confirm bg page is NOT ready at the start.
        XCTAssertFalse(mailbox.isBgPageReady,
                       "isBgPageReady must be false before any Hello — prerequisite for this test")

        // Spawn a background task that waits for bg page readiness with a
        // 5s timeout (matching the retry path's 15s but shortened for test speed).
        let waitTask = Task {
            try await mailbox.waitForBgPageReady(timeout: 5.0)
        }

        // Give the waiter a moment to park.
        try await Task.sleep(nanoseconds: 50_000_000)  // 50ms

        // Simulate the broadcast hello that SafariWebExtensionHandler now
        // sends when the bg page emits an undirected startup hello. Connect
        // a raw Unix socket peer and send a hello envelope (mcpUuid: nil,
        // same as the real proactive startup hello from the bg page).
        let peer = try FakeSocketPeer(socketURL: socketURL)
        defer { peer.close() }

        // Wait for the mailbox to accept the connection.
        for _ in 0 ..< 50 {
            if mailbox.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(mailbox.isConnected, "mailbox must accept our fake peer")

        // Send an undirected hello (mcpUuid: nil) — this is what the bg page
        // emits on startup and what broadcastLifecycleEnvelope fans out.
        let undirectedHello = Envelope.hello(Hello(
            v: mailboxProtocolVersion,
            id: UUID().uuidString,
            kind: "hello",
            extensionVersion: "1.0.0-test",
            userAgent: "TestAgent/1.0",
            mcpUuid: nil  // undirected — no specific MCP server target
        ))
        try peer.send(undirectedHello)

        // The waiter must resolve promptly after the hello arrives.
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
