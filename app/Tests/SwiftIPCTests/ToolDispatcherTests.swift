import XCTest
import CoreGraphics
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

    // MARK: - Fakes

    /// Records every bridge call so tests can assert ordering and
    /// arguments. Throwing variants are configurable per-method.
    final class FakeInputBridge: InputEventBridge {
        struct ClickCall: Equatable {
            let kind: String  // "left", "right", "double", "triple"
            let point: CGPoint
            let modifiers: CGEventFlags.RawValue
        }
        struct DragCall: Equatable {
            let start: CGPoint
            let end: CGPoint
            let modifiers: CGEventFlags.RawValue
        }
        struct KeyPressCall: Equatable {
            let keyCode: CGKeyCode
            let modifiers: CGEventFlags.RawValue
            let times: Int
        }

        var clicks: [ClickCall] = []
        var drags: [DragCall] = []
        var typed: [String] = []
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

        func leftClick(at point: CGPoint, modifiers: CGEventFlags) throws {
            clicks.append(ClickCall(kind: "left", point: point, modifiers: modifiers.rawValue))
        }
        func rightClick(at point: CGPoint, modifiers: CGEventFlags) throws {
            clicks.append(ClickCall(kind: "right", point: point, modifiers: modifiers.rawValue))
        }
        func doubleClick(at point: CGPoint, modifiers: CGEventFlags) throws {
            clicks.append(ClickCall(kind: "double", point: point, modifiers: modifiers.rawValue))
        }
        func tripleClick(at point: CGPoint, modifiers: CGEventFlags) throws {
            clicks.append(ClickCall(kind: "triple", point: point, modifiers: modifiers.rawValue))
        }
        func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags) throws {
            drags.append(DragCall(start: start, end: end, modifiers: modifiers.rawValue))
        }
        func type(text: String) throws {
            typed.append(text)
        }
        func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags, times: Int) throws {
            keyPresses.append(KeyPressCall(keyCode: keyCode, modifiers: modifiers.rawValue, times: times))
        }
        func keyCode(forName name: String) throws -> CGKeyCode {
            if let v = keyMap[name.lowercased()] { return v }
            throw BridgeError.unsupportedKey(name)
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
    ///     (so the `computer`/`resize_window` tool entries exist), and
    ///   - a `FakeInputBridge` / `FakeWindowBridge`.
    /// The mailbox is constructed but never started — none of these
    /// tests reach the IPC path because `inputBridge`/`windowBridge` are
    /// non-nil and the inputs target only natively-routed actions.
    private func makeDispatcher(
        input: FakeInputBridge,
        window: FakeWindowBridge = FakeWindowBridge()
    ) throws -> ToolDispatcher {
        let registry = try ToolRegistry(bundle: .main)
        let socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("ClaudeSafariConnectorTests-\(UUID().uuidString).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        return ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: input,
            windowBridge: window
        )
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
        XCTAssertEqual(bridge.clicks[0].point.x, 100)
        XCTAssertEqual(bridge.clicks[0].point.y, 200)
    }

    /// With only `ref`, the native path must defer (return nil) so the
    /// JS handler can resolve the ref → element via the per-tab ref-map.
    /// The strict assertion is that NO method on the input bridge was
    /// called: that proves `dispatchComputerNatively` returned nil
    /// before reaching `bridge.leftClick`. We deliberately do NOT treat
    /// any specific `DispatchError` variant as "evidence of success" —
    /// the call will fail at the IPC layer because the mailbox is
    /// unconnected and Safari isn't running in the test host, but that
    /// failure is incidental to what the test verifies. The bridge state
    /// is the only signal that matters.
    func testClick_withRefOnly_defersToJSPath() async throws {
        let bridge = FakeInputBridge()
        let dispatcher = try makeDispatcher(input: bridge)
        do {
            _ = try await dispatcher.call(name: "computer", params: params([
                "action": .string("left_click"),
                "ref": .string("ref_42"),
                "tabId": .int(1)
            ]))
            XCTFail("expected the call to fail at the IPC layer (no Safari running)")
        } catch let err as ToolDispatcher.DispatchError {
            // Reject only the failure mode that would prove the native
            // path mishandled the ref. Anything else is fine — the test
            // checks bridge state, not error variants.
            if case .toolError(.invalidParams, let msg, _) = err {
                XCTFail("native path rejected ref instead of deferring: \(msg)")
            }
        }
        // Strict: the native bridge must not have been called for any
        // method when only `ref` was supplied. If any of these arrays is
        // non-empty, `dispatchComputerNatively` did not return nil.
        XCTAssertTrue(bridge.clicks.isEmpty,
                      "native bridge.click* must not be called when only `ref` is supplied")
        XCTAssertTrue(bridge.drags.isEmpty,
                      "native bridge.mouseDrag must not be called when only `ref` is supplied")
        XCTAssertTrue(bridge.typed.isEmpty,
                      "native bridge.type must not be called when only `ref` is supplied")
        XCTAssertTrue(bridge.keyPresses.isEmpty,
                      "native bridge.pressKey must not be called when only `ref` is supplied")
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
        XCTAssertEqual(bridge.typed[0].count, ToolDispatcher.maxTypeLength)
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

    // MARK: - SB-1: continuation leak on dispatch failure

    /// When `SFSafariApplication.dispatchMessage` fails (e.g. extension
    /// not installed/enabled in the test host) and the NSWorkspace
    /// fallback also fails, the dispatcher must NOT leave a continuation
    /// parked in `IPCMailbox.pendingResponses`. Pre-fix the
    /// `awaitResponse` registration happened before dispatch and a
    /// failure path would leak a continuation for the full 30s timeout.
    func testDispatchFailureDoesNotLeakPendingResponse() async throws {
        let registry = try ToolRegistry(bundle: .main)
        let socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("ClaudeSafariConnectorTests-\(UUID().uuidString).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: FakeInputBridge(),
            windowBridge: FakeWindowBridge()
        )

        // tabs_context_mcp is not routed through the native bridge so it
        // must go through dispatchMessage → mailbox. With no Safari
        // extension installed in the test host dispatch is expected to
        // fail (the NSWorkspace fallback also can't help here).
        do {
            _ = try await dispatcher.call(name: "tabs_context_mcp", params: .object([:]))
            XCTFail("expected dispatch to fail in test host with no extension")
        } catch {
            // Expected — the IPC path can't complete in unit tests.
        }

        // The fix: after a failed dispatch no continuation must remain.
        // Pre-fix this would have been 1 (and stayed 1 for ~30s until
        // the timeout fired). Allow a brief window because the
        // `awaitResponse` ipcQueue hop is async — if we ever register a
        // waiter before the throw escapes, it should be cleaned up
        // promptly.
        for _ in 0 ..< 20 {
            if mailbox.pendingResponsesCount == 0 { break }
            try await Task.sleep(nanoseconds: 10_000_000)  // 10ms
        }
        XCTAssertEqual(
            mailbox.pendingResponsesCount, 0,
            "failed dispatch must not leak a continuation in pendingResponses"
        )
    }
}
