import XCTest
import CoreGraphics
@testable import ClaudeSafariConnector

/// Tests for:
///
/// 1. `ToolRegistry` — `tools/list` serves the bundled snapshot resource
///    (`tests/fixtures/tool-schemas.snapshot.json`) exactly as it is, and
///    every call's arguments are checked against that same schema.
///    See `app/ClaudeSafariConnector/ToolRegistry.swift`.
///
/// 2. `ToolDispatcher.mapBridgeError` — the dispatcher emits the
///    machine-readable `requires` field on `permission_denied` responses
///    so callers can distinguish Accessibility denials from Apple Events
///    denials without parsing the human-readable `hint` string.
///    See `app/ClaudeSafariConnector/ToolDispatcher.swift`.
final class WireProtocolClarityTests: XCTestCase {

    override func setUp() {
        super.setUp()
        // Stub Safari PID so the dispatcher's native path doesn't need a
        // real Safari process. The denial tests use a `DenyingInputBridge`
        // that throws before the bridge call, but the dispatcher's
        // `requireSafariPid` runs BEFORE the bridge — it'd surface a
        // misleading `safariNotRunning` error if Safari weren't found,
        // masking the permission-denial path we're trying to test.
        // Accessibility is also pre-checked by the dispatcher before
        // dispatching CGEvents — keep it granted so the denial paths we
        // DO want to test (Accessibility throwing from the input bridge,
        // Apple Events denial from the window bridge) are reachable.
        PermissionsHelper.accessibilityOverride = true
        SafariUIQueries.safariPidOverride = 12345
    }

    override func tearDown() {
        PermissionsHelper.accessibilityOverride = nil
        SafariUIQueries.safariPidOverride = nil
        super.tearDown()
    }

    // MARK: - Fix 1: the served tools are the snapshot resource

    /// Every registry entry (what `tools/list` serves: name, description,
    /// inputSchema) equals its entry in the bundled resource, in order, with
    /// nothing added to the description or the schema.
    func testRegistryServesTheSnapshotResourceAsItIs() throws {
        let registry = try ToolRegistry(bundle: .main)
        let url = try XCTUnwrap(Bundle.main.url(forResource: AppConstants.toolSchemasResourceName,
                                                withExtension: "json"))
        let file = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: url))
        guard case let .object(root) = file, case let .array(entries)? = root["tools"] else {
            XCTFail("snapshot resource has no tools array")
            return
        }
        XCTAssertEqual(registry.tools.count, 15)
        XCTAssertEqual(registry.tools.count, entries.count)
        for (def, entry) in zip(registry.tools, entries) {
            XCTAssertEqual(entry, .object([
                "name": .string(def.name),
                "description": .string(def.description),
                "inputSchema": def.inputSchema
            ]), def.name)
        }
    }

    /// The five Chrome-connector tools Safari does not serve are unknown:
    /// a call gets the ordinary `unknown_tool` error.
    func testRemovedToolsAreUnknown() async throws {
        let registry = try ToolRegistry(bundle: .main)
        let dispatcher = try makeDispatcher()
        for name in ["upload_image", "file_upload", "shortcuts_list", "shortcuts_execute", "switch_browser"] {
            XCTAssertNil(registry.getTool(name: name), name)
            do {
                _ = try await dispatcher.call(name: name, params: .object(["tabId": .int(1)]))
                XCTFail("\(name) must be unknown")
            } catch let err as ToolDispatcher.DispatchError {
                guard case .unknownTool = err else {
                    XCTFail("\(name): expected unknown_tool, got \(err)")
                    continue
                }
            }
        }
    }

    /// Arguments are checked against the served schema, including its three
    /// additions over the Chrome connector's: `read_network_requests.details`
    /// and `.excludeHosts`, and the `string[]` arm of `form_input.value`.
    func testArgumentsAreCheckedAgainstTheServedSchema() throws {
        let registry = try ToolRegistry(bundle: .main)
        XCTAssertNil(registry.argumentProblem(name: "read_network_requests",
                                              arguments: .object(["tabId": .int(1)])))
        for value in ["none", "headers", "all"] {
            XCTAssertNil(registry.argumentProblem(
                name: "read_network_requests",
                arguments: .object(["tabId": .int(1), "details": .string(value)])), value)
        }
        let bogus = try XCTUnwrap(registry.argumentProblem(
            name: "read_network_requests",
            arguments: .object(["tabId": .int(1), "details": .string("bogus")])))
        XCTAssertTrue(bogus.hasPrefix("Invalid params for tool 'read_network_requests': details:"), bogus)
        XCTAssertNil(registry.argumentProblem(
            name: "read_network_requests",
            arguments: .object(["tabId": .int(1), "excludeHosts": .array([.string("*.ads.test")])])))
        XCTAssertNotNil(registry.argumentProblem(
            name: "read_network_requests",
            arguments: .object(["tabId": .int(1), "excludeHosts": .array([.int(1)])])))

        XCTAssertNil(registry.argumentProblem(
            name: "form_input",
            arguments: .object(["ref": .string("ref_1"), "tabId": .int(1),
                                "value": .array([.string("a"), .string("b")])])))
        XCTAssertNotNil(registry.argumentProblem(
            name: "form_input",
            arguments: .object(["ref": .string("ref_1"), "tabId": .int(1),
                                "value": .array([.int(1)])])))
        XCTAssertNil(registry.argumentProblem(name: "no_such_tool", arguments: .object([:])))
    }

    // MARK: - Fix 2: requires taxonomy on permission_denied

    /// Bridge that fails every native call with a fixed `BridgeError`.
    /// Used to drive the dispatcher into `mapBridgeError` for both
    /// permission-denial branches without touching real Accessibility or
    /// AppleScript.
    final class DenyingInputBridge: InputEventBridge {
        let error: BridgeError
        init(error: BridgeError) { self.error = error }
        func leftClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func rightClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func doubleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func tripleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func mouseMove(to point: CGPoint, targetPid: pid_t) throws { throw error }
        func scroll(at point: CGPoint, deltaX: Int, deltaY: Int, targetPid: pid_t) throws { throw error }
        func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func type(text: String, targetPid: pid_t) throws { throw error }
        func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags, times: Int, targetPid: pid_t) throws { throw error }
        func keyCode(forName name: String) throws -> CGKeyCode {
            // Only thrown on the *call* path; key-name lookup uses a
            // canonical small map so tests can drive any modifier+key
            // combination through to the throwing call.
            switch name.lowercased() {
            case "return", "enter": return 0x24
            case "tab": return 0x30
            case "space": return 0x31
            case "a": return 0x00
            default:
                throw BridgeError.unsupportedKey(name)
            }
        }
        func decodeKeyName(_ name: String) throws -> (CGKeyCode, CGEventFlags) {
            // Reuse the existing keycode map. Tests covering implicit-shift
            // decoding live elsewhere; this bridge exists only to deny
            // post calls, not to exercise key-name decoding.
            return (try keyCode(forName: name), [])
        }
    }

    final class DenyingWindowBridge: WindowControlBridge {
        let error: BridgeError
        init(error: BridgeError) { self.error = error }
        func resizeSafariWindow(matchingTabURL: String, width: Int, height: Int) throws -> WindowSize { throw error }
        func setSafariWindowFront(matchingTabURL: String) throws { throw error }
        func frontWindowCurrentTabURL() throws -> String { throw error }
    }

    /// Build a dispatcher with the supplied bridges.
    ///
    /// The native input fast-path now ALWAYS performs a JS
    /// `_resolveOnly` hop to fetch the target tab's viewport screen
    /// rect (tab-window affinity fix). For tests that don't supply a
    /// real Safari, we install a default `dispatchViaSafariOverride`
    /// that returns the stub frame — otherwise the resolve hop tries
    /// real IPC and the test times out at ~30s before reaching the
    /// bridge.
    private func makeDispatcher(
        input: InputEventBridge? = nil,
        window: WindowControlBridge? = nil
    ) throws -> ToolDispatcher {
        let registry = try ToolRegistry(bundle: .main)
        let socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("WireProtocolClarityTests-\(UUID().uuidString).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: input,
            windowBridge: window
        )
        dispatcher.pageDiffEnabled = false
        // Default resolve-only response for type/key window-focus hop.
        // Mouse clicks (left_click, etc.) no longer use the native bridge;
        // they go to JS via dispatchViaSafari and don't hit DenyingInputBridge.
        // The keyboard denial tests (type/key) need a windowMatchURL so
        // focusTargetWindow can resolve without hanging on real IPC. The
        // pre-/post-delivery verify hop (`_skipActivate: true`) is answered
        // with a matching `activeTabIdInWindow` so verify doesn't surface
        // `tab_mismatch` ahead of the underlying bridge denial we're
        // testing for.
        dispatcher.dispatchViaSafariOverride = { _, params in
            if case let .object(obj) = params,
               case .bool(true)? = obj["_skipActivate"] {
                var resp: [String: JSONValue] = [
                    "ok":             .bool(true),
                    "windowMatchURL": .string("https://stub.test/"),
                    "windowId":       .int(100)
                ]
                if let tabId = obj["tabId"] {
                    resp["activeTabIdInWindow"] = tabId
                }
                resp["activeUrlInWindow"] = .string("https://stub.test/")
                return .object(resp)
            }
            return .object([
                "ok":             .bool(true),
                "windowMatchURL": .string("https://stub.test/")
            ])
        }
        return dispatcher
    }

    /// Accessibility denial via the `computer` tool (`type`) must
    /// surface as `permission_denied` with the `requires = accessibility_grant`
    /// capability token carried in the DispatchError's dedicated `requires`
    /// slot (promoted to a top-level `_meta.requires` at the MCP boundary, NOT
    /// nested inside `data`) and a non-empty `data.hint`. Without `requires`,
    /// callers can't tell an OS-permission denial from any other
    /// `permission_denied`.
    ///
    /// Note: mouse actions (left_click etc.) no longer go through the native
    /// bridge — they're synthetic DOM events injected by JS. Only keyboard
    /// actions (type, key) still use CGEvent and require accessibility.
    func testAccessibilityDenialEmitsRequiresField() async throws {
        let dispatcher = try makeDispatcher(
            input: DenyingInputBridge(error: .accessibilityDenied)
        )
        do {
            _ = try await dispatcher.call(name: "computer", params: .object([
                "action": .string("type"),
                "text":   .string("hello"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected accessibility denial to throw")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.permissionDenied, _, let requires, let data) = err else {
                XCTFail("expected permission_denied, got \(err)")
                return
            }
            // The disambiguator: callers route off the top-level requires slot
            // (→ _meta.requires), NOT a nested data field.
            XCTAssertEqual(requires, "accessibility_grant")
            guard case let .object(payload)? = data else {
                XCTFail("expected non-nil object data, got \(String(describing: data))")
                return
            }
            // `requires` must NOT linger in `data` — single source of truth.
            XCTAssertNil(payload["requires"],
                         "requires must be lifted out of data, got payload \(payload)")
            // Hint is preserved so existing UI surfacing it still works.
            guard case let .string(hint)? = payload["hint"] else {
                XCTFail("data.hint missing or not a string: \(payload)")
                return
            }
            XCTAssertFalse(hint.isEmpty)
            XCTAssertTrue(hint.contains("Accessibility"),
                          "hint should still mention Accessibility, got: \(hint)")
        }
    }

    /// Apple Events denial via `resize_window` must surface as
    /// `permission_denied` with `requires = apple_events_grant` (top-level
    /// requires slot → `_meta.requires`), `data.bundleId = com.apple.Safari`,
    /// and a non-empty hint.
    func testAppleEventsDenialEmitsRequiresField() async throws {
        let bundleId = "com.apple.Safari"
        let dispatcher = try makeDispatcher(
            window: DenyingWindowBridge(
                error: .appleEventsDenied(bundleId: bundleId)
            )
        )
        do {
            _ = try await dispatcher.call(name: "resize_window", params: .object([
                "width": .int(1024),
                "height": .int(768),
                "tabId": .int(1)
            ]))
            XCTFail("expected apple events denial to throw")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.permissionDenied, _, let requires, let data) = err else {
                XCTFail("expected permission_denied, got \(err)")
                return
            }
            XCTAssertEqual(requires, "apple_events_grant")
            guard case let .object(payload)? = data else {
                XCTFail("expected non-nil object data, got \(String(describing: data))")
                return
            }
            XCTAssertNil(payload["requires"],
                         "requires must be lifted out of data, got payload \(payload)")
            // Apple Events denials uniquely carry the target bundle id so
            // the UI can build a "let X control Safari" prompt.
            guard case let .string(seen)? = payload["bundleId"] else {
                XCTFail("data.bundleId missing or not a string: \(payload)")
                return
            }
            XCTAssertEqual(seen, bundleId)
            guard case let .string(hint)? = payload["hint"] else {
                XCTFail("data.hint missing or not a string: \(payload)")
                return
            }
            XCTAssertFalse(hint.isEmpty)
            XCTAssertTrue(hint.contains("Automation") || hint.contains("Apple Events"),
                          "hint should still mention Automation/Apple Events, got: \(hint)")
        }
    }

    /// Negative control: a non-permission `BridgeError` (e.g.
    /// `invalidInput`) must NOT carry a `requires` field — `requires` is
    /// scoped to OS-permission denials by design. Adding it elsewhere
    /// would silently broaden the taxonomy.
    ///
    /// Note: mouse actions no longer use the native bridge; use `type` to
    /// exercise the invalidInput path via the CGEvent keyboard path.
    func testInvalidInputDoesNotEmitRequires() async throws {
        let dispatcher = try makeDispatcher(
            input: DenyingInputBridge(
                error: .invalidInput("synthesized invalid input for test")
            )
        )
        do {
            _ = try await dispatcher.call(name: "computer", params: .object([
                "action": .string("type"),
                "text":   .string("hello"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected invalid input to throw")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.invalidParams, _, let requires, let data) = err else {
                XCTFail("expected invalid_params, got \(err)")
                return
            }
            // The top-level requires slot must be nil for a non-permission error.
            XCTAssertNil(requires,
                         "non-permission errors must not emit requires; got \(String(describing: requires))")
            // `data`, if present, must not carry a stray `requires` key either.
            if case let .object(payload)? = data {
                XCTAssertNil(payload["requires"],
                             "non-permission errors must not emit requires; got payload \(payload)")
            }
        }
    }

    /// The `DispatchError.toolError` carrier exposes its `requires` slot via
    /// the `requires` accessor, distinct from `code`/`message`/`data`. This is
    /// the channel that `dispatchViaSafari` populates from the decoded
    /// `ToolResponseError.requires` and that `MCPServer` reads to emit
    /// `_meta.requires` for the JS-served path (stubs / computer type+key
    /// / gif export). Without a dedicated slot the token would be structurally
    /// undeliverable.
    func testDispatchErrorRequiresAccessorIsThreaded() {
        let withRequires = ToolDispatcher.DispatchError.toolError(
            .notSupported,
            "resize_window runs in the app",
            "native_bridge",
            .object(["tool": .string("resize_window")])
        )
        XCTAssertEqual(withRequires.requires, "native_bridge")
        XCTAssertEqual(withRequires.code, .notSupported)
        // The token is NOT duplicated into `data` — single source of truth.
        if case let .object(payload)? = withRequires.data {
            XCTAssertNil(payload["requires"],
                         "requires must live in the slot, not in data; got \(payload)")
            XCTAssertEqual(payload["tool"], .string("resize_window"),
                           "non-requires data fields must survive")
        } else {
            XCTFail("expected object data payload")
        }

        // Non-toolError cases have no requires.
        XCTAssertNil(ToolDispatcher.DispatchError.internalError("boom").requires)
        // A toolError without a requires token reports nil.
        let withoutRequires = ToolDispatcher.DispatchError.toolError(
            .invalidParams, "bad params", nil, nil
        )
        XCTAssertNil(withoutRequires.requires)
    }
}
