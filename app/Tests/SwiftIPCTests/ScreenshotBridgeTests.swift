import XCTest
import CoreGraphics
@testable import ClaudeSafariConnector

/// Tests for the native `computer { action: "screenshot" }` fast-path.
///
/// These verify:
///   1. When a `SafariPageBridge` is injected and returns PNG data, the
///      dispatcher produces a result with the expected JSON shape and keys
///      (`action`, `tabId`, `imageId`, `format`, `dataUrl`).
///   2. When the bridge throws `BridgeError.browserUnavailable`, the
///      dispatcher surfaces a `DispatchError.toolError` with
///      `browser_unavailable` code — not a hang.
///   3. When no `safariBridge` is injected (nil), the screenshot action
///      falls through to the JS/IPC path (bridge mock is not called, the
///      call reaches the mailbox layer and fails there).
///
/// No real SFSafariApplication calls are made.
final class ScreenshotBridgeTests: XCTestCase {

    // MARK: - Fakes

    /// Fake `SafariPageBridge` that returns a configurable PNG or throws.
    final class FakeSafariPageBridge: SafariPageBridge {
        enum Behaviour {
            case returnPNG(Data)
            case throwBrowserUnavailable(String)
            case throwInternalError(String)
        }

        var behaviour: Behaviour
        var callCount = 0

        init(_ behaviour: Behaviour) {
            self.behaviour = behaviour
        }

        func screenshotActivePage() async throws -> Data {
            callCount += 1
            switch behaviour {
            case .returnPNG(let data):
                return data
            case .throwBrowserUnavailable(let msg):
                throw BridgeError.browserUnavailable(msg)
            case .throwInternalError(let msg):
                throw BridgeError.internalError(msg)
            }
        }
    }

    // MARK: - Helpers

    /// Minimal 8-byte stub that passes as "PNG data" for encoding purposes.
    /// Real PNG validation is irrelevant here — we just need bytes that
    /// round-trip through base64.
    static let stubPNGData: Data = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

    private func makeDispatcher(safariBridge: SafariPageBridge?) throws -> ToolDispatcher {
        let registry = try ToolRegistry(bundle: .main)
        let socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("ScreenshotBridgeTests-\(UUID().uuidString).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        return ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: nil,
            windowBridge: nil,
            safariBridge: safariBridge
        )
    }

    private func params(_ entries: [String: JSONValue]) -> JSONValue {
        .object(entries)
    }

    // MARK: - Tests

    /// Happy path: bridge returns PNG → result has the correct JSON shape.
    func testScreenshot_happyPath_returnsExpectedShape() async throws {
        let fakeBridge = FakeSafariPageBridge(.returnPNG(Self.stubPNGData))
        let dispatcher = try makeDispatcher(safariBridge: fakeBridge)

        let result = try await dispatcher.call(
            name: "computer",
            params: params([
                "action": .string("screenshot"),
                "tabId":  .int(1)
            ])
        )

        // Bridge must have been called exactly once.
        XCTAssertEqual(fakeBridge.callCount, 1)

        guard case let .object(obj) = result else {
            XCTFail("expected .object result, got \(result)")
            return
        }

        // action
        XCTAssertEqual(obj["action"], .string("screenshot"),
                       "result.action must be 'screenshot'")

        // tabId echoed back
        XCTAssertEqual(obj["tabId"], .int(1),
                       "result.tabId must echo the requested tabId")

        // format is always "png"
        XCTAssertEqual(obj["format"], .string("png"),
                       "result.format must be 'png'")

        // imageId is present and non-empty
        guard case let .string(imageId)? = obj["imageId"] else {
            XCTFail("result.imageId is missing or not a string")
            return
        }
        XCTAssertFalse(imageId.isEmpty, "result.imageId must not be empty")

        // dataUrl is a data URL containing the base64 of the stub PNG.
        guard case let .string(dataUrl)? = obj["dataUrl"] else {
            XCTFail("result.dataUrl is missing or not a string")
            return
        }
        XCTAssertTrue(dataUrl.hasPrefix("data:image/png;base64,"),
                      "dataUrl must start with 'data:image/png;base64,'")

        // Verify the embedded base64 decodes back to the original bytes.
        let base64Part = dataUrl.dropFirst("data:image/png;base64,".count)
        let decoded = Data(base64Encoded: String(base64Part))
        XCTAssertEqual(decoded, Self.stubPNGData,
                       "base64-decoded dataUrl bytes must match the original PNG data")
    }

    /// When `tabId` is omitted, no `tabId` key must appear in the result
    /// (matches the JS path behavior where tabId is always echoed, but the
    /// native path can only screenshot the active tab so the key is
    /// conditional on the caller supplying one).
    func testScreenshot_noTabId_omitsTabIdFromResult() async throws {
        let fakeBridge = FakeSafariPageBridge(.returnPNG(Self.stubPNGData))
        let dispatcher = try makeDispatcher(safariBridge: fakeBridge)

        let result = try await dispatcher.call(
            name: "computer",
            params: params(["action": .string("screenshot")])
        )

        guard case let .object(obj) = result else {
            XCTFail("expected .object result")
            return
        }
        XCTAssertNil(obj["tabId"], "tabId must be absent from result when not supplied")
        XCTAssertEqual(obj["action"], .string("screenshot"))
    }

    /// When the bridge throws `browserUnavailable`, the dispatcher must
    /// surface a `toolError` with `browser_unavailable` code — NOT a hang.
    func testScreenshot_bridgeThrowsBrowserUnavailable_surfacesToolError() async throws {
        let fakeBridge = FakeSafariPageBridge(.throwBrowserUnavailable("Safari has no active window"))
        let dispatcher = try makeDispatcher(safariBridge: fakeBridge)

        do {
            _ = try await dispatcher.call(
                name: "computer",
                params: params(["action": .string("screenshot"), "tabId": .int(1)])
            )
            XCTFail("expected DispatchError to be thrown")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(let code, let msg, _) = err else {
                XCTFail("expected .toolError, got \(err)")
                return
            }
            XCTAssertEqual(code, .browserUnavailable,
                           "browserUnavailable bridge error must map to browser_unavailable code")
            XCTAssertTrue(msg.contains("Safari has no active window"),
                          "error message must propagate bridge detail: \(msg)")
        }

        XCTAssertEqual(fakeBridge.callCount, 1)
    }

    /// When the bridge throws `internalError`, the dispatcher surfaces a
    /// `toolError` with `internal_error` code.
    func testScreenshot_bridgeThrowsInternalError_surfacesToolError() async throws {
        let fakeBridge = FakeSafariPageBridge(.throwInternalError("PNG conversion failed"))
        let dispatcher = try makeDispatcher(safariBridge: fakeBridge)

        do {
            _ = try await dispatcher.call(
                name: "computer",
                params: params(["action": .string("screenshot"), "tabId": .int(1)])
            )
            XCTFail("expected DispatchError to be thrown")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(let code, _, _) = err else {
                XCTFail("expected .toolError, got \(err)")
                return
            }
            XCTAssertEqual(code, .internalError,
                           "internalError bridge error must map to internal_error code")
        }
    }

    /// When `safariBridge` is nil (not injected), the screenshot action
    /// must fall through to the JS/IPC path. The bridge mock must NOT be
    /// called. The call will fail at the IPC layer (mailbox not started,
    /// no Safari in test host) — that failure is incidental; the signal
    /// we test is that the bridge was not invoked.
    func testScreenshot_noBridgeInjected_defersToJSPath() async throws {
        let dispatcher = try makeDispatcher(safariBridge: nil)

        do {
            _ = try await dispatcher.call(
                name: "computer",
                params: params(["action": .string("screenshot"), "tabId": .int(1)])
            )
            // Success is valid only if the extension is installed and Safari
            // is running in the test host (unlikely but not an error).
        } catch let err as ToolDispatcher.DispatchError {
            // Accept any DispatchError EXCEPT the ones that would indicate
            // the native screenshot path fired and returned an unexpected error.
            // We specifically do NOT expect `.toolError(.browserUnavailable, …)`
            // from the bridge path (that would only appear if safariBridge
            // was non-nil). Any other error (mailboxTimeout, browserUnavailable
            // from the dispatchMessage path) is expected IPC noise.
            if case .toolError(_, let msg, _) = err {
                // If the message looks like it came from the bridge, fail.
                XCTAssertFalse(
                    msg.contains("Safari has no active window") || msg.contains("PNG conversion"),
                    "native screenshot path fired when bridge was nil: \(msg)"
                )
            }
        }
    }

    /// Non-screenshot computer actions (`left_click`, `key`, …) must NOT
    /// invoke the safari bridge — they are handled by the HID fast-path or
    /// deferred to JS. This guards against accidentally routing all computer
    /// actions through the new code path.
    func testNonScreenshotAction_doesNotCallSafariBridge() async throws {
        let fakeBridge = FakeSafariPageBridge(.returnPNG(Self.stubPNGData))
        // We still need an inputBridge for click to succeed natively;
        // use a simple fake that does nothing.
        let fakeBridge2 = FakeSafariPageBridge(.returnPNG(Self.stubPNGData))

        let registry = try ToolRegistry(bundle: .main)
        let socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("ScreenshotBridgeTests-nonscreenshot-\(UUID().uuidString).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)

        // Use FakeInputBridge from ToolDispatcherTests (same module, same file).
        // Since it's defined there we can't reference it directly here, but
        // we can still drive the test through `screenshot`-nil path since
        // we just want to ensure fakeBridge is not called.
        _ = fakeBridge2  // suppress unused warning

        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: nil,   // no HID bridge — click will fall through to IPC
            windowBridge: nil,
            safariBridge: fakeBridge
        )

        // Issue a `wait` action (JS path only).
        do {
            _ = try await dispatcher.call(
                name: "computer",
                params: params([
                    "action":   .string("wait"),
                    "tabId":    .int(1),
                    "duration": .double(0.0)
                ])
            )
        } catch { /* IPC failure expected */ }

        XCTAssertEqual(fakeBridge.callCount, 0,
                       "safariBridge must not be called for non-screenshot computer actions")
    }
}
