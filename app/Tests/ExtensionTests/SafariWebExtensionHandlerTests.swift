// MARK: - Why this suite is not wired into ConnectorTests
//
// All three files in ExtensionTests/ use `@testable import Extension`.
// Linking a test bundle against an `Extension` target that has
// `PRODUCT_TYPE = bundle.app-extension` requires XCTest's BUNDLE_LOADER /
// TEST_HOST mechanism to point at the .appex's executable — but that
// conflicts with the App Group container and sandbox entitlements the
// .appex relies on at runtime. In practice the test binary either fails
// codesign or loses access to the shared App Group, making the tests
// unreliable even if they build.
//
// The wired suites (BridgeTests/, SwiftIPCTests/, UITests/) already cover
// the shared MailboxFraming round-trip and the bridge / first-launch paths.
// The gap here is the .appex-side adapter only (SafariWebExtensionHandler,
// MailboxClient, and the lifecycle-broadcast helper).
//
// To wire this suite later, add a second xctest target to project.yml
// following the ConnectorTests shape, but with:
//
//   dependencies:
//     - target: Extension
//   settings:
//     base:
//       BUNDLE_LOADER: "$(TEST_HOST)"
//       TEST_HOST: "$(BUILT_PRODUCTS_DIR)/.../Extension.appex/Contents/MacOS/Extension"
//       MACH_O_TYPE: mh_dylib   # required for BUNDLE_LOADER to work on .appex
//
// Then add the new target to the scheme's test.targets list and re-run
// `xcodegen generate`. This is meaningful refactoring; an alternative that
// avoids the TEST_HOST complexity is to lift the unit-testable surface
// (MailboxClient, decodeEnvelope/encodeToolResponseAsAny) into a plain
// framework that both Extension and the test target can link against.

import XCTest
@testable import Extension
@testable import ClaudeSafariConnector

/// Tests for `SafariWebExtensionHandler.decodeEnvelope` /
/// `encodeToolResponseAsAny`. These exercise the codable surface
/// without spinning up a real `NSExtensionContext` (which the test
/// runner can't fabricate cleanly outside an actual extension host).
///
/// This suite is not wired into `ConnectorTests` — see the comment at
/// the top of this file for why and how to enable it.
final class SafariWebExtensionHandlerTests: XCTestCase {

    // MARK: - decodeEnvelope

    func testDecodeFromDictionary() throws {
        let id = "abcd"
        let dict: [String: Any] = [
            "v": 2,
            "id": id,
            "kind": "tool_request",
            "mcpUuid": "A1B2C3D4E5F6",
            "tool": "tabs_context",
            "params": [:]
        ]
        let (env, parsedId) = try SafariWebExtensionHandler.decodeEnvelope(fromUserInfoValue: dict)
        XCTAssertEqual(parsedId, id)
        guard case .toolRequest(let req) = env else {
            XCTFail("expected toolRequest, got \(env)")
            return
        }
        XCTAssertEqual(req.id, id)
        XCTAssertEqual(req.tool, "tabs_context")
    }

    func testDecodeFromJSONString() throws {
        let id = "json-id-1"
        let json = """
            {"v":2,"id":"\(id)","kind":"tool_request","mcpUuid":"A1B2C3D4E5F6","tool":"navigate","params":{"url":"about:blank"}}
            """
        let (env, parsedId) = try SafariWebExtensionHandler.decodeEnvelope(fromUserInfoValue: json)
        XCTAssertEqual(parsedId, id)
        guard case .toolRequest = env else {
            XCTFail("expected toolRequest")
            return
        }
    }

    func testDecodeUnsupportedTypeThrows() {
        XCTAssertThrowsError(
            try SafariWebExtensionHandler.decodeEnvelope(fromUserInfoValue: 42)
        )
    }

    func testDecodeUnknownKindThrows() {
        let dict: [String: Any] = [
            "v": 2,
            "id": "x",
            "kind": "not_a_kind"
        ]
        XCTAssertThrowsError(
            try SafariWebExtensionHandler.decodeEnvelope(fromUserInfoValue: dict)
        )
    }

    // MARK: - encodeToolResponseAsAny

    func testEncodeOkResponse() throws {
        let resp = ToolResponse.okResponse(id: "req-1", mcpUuid: "A1B2C3D4E5F6", result: .string("hi"))
        let any = try SafariWebExtensionHandler.encodeToolResponseAsAny(resp)
        guard let dict = any as? [String: Any] else {
            XCTFail("expected dictionary, got \(type(of: any))")
            return
        }
        XCTAssertEqual(dict["id"] as? String, "req-1")
        XCTAssertEqual(dict["kind"] as? String, "tool_response")
        XCTAssertEqual(dict["mcpUuid"] as? String, "A1B2C3D4E5F6")
        XCTAssertEqual(dict["ok"] as? Bool, true)
        XCTAssertEqual(dict["result"] as? String, "hi")
        XCTAssertEqual(dict["v"] as? Int, 2)
    }

    func testEncodeErrResponse() throws {
        let resp = ToolResponse.errResponse(
            id: "req-2",
            mcpUuid: "A1B2C3D4E5F6",
            error: ToolResponseError(
                code: .browserUnavailable,
                message: "Mailbox not running"
            )
        )
        let any = try SafariWebExtensionHandler.encodeToolResponseAsAny(resp)
        guard let dict = any as? [String: Any] else {
            XCTFail("expected dictionary")
            return
        }
        XCTAssertEqual(dict["ok"] as? Bool, false)
        guard let errDict = dict["error"] as? [String: Any] else {
            XCTFail("missing error dict")
            return
        }
        XCTAssertEqual(errDict["code"] as? String, "browser_unavailable")
        XCTAssertEqual(errDict["message"] as? String, "Mailbox not running")
        // No `result` key on err responses — verify the encoder omitted it.
        XCTAssertNil(dict["result"])
    }

    func testEncodeRoundTripsThroughDecode() throws {
        // Encode → JSONSerialize → decode through the same path the
        // OS does for incoming user info, then re-decode as Envelope
        // to confirm the wire is symmetric.
        let original = ToolResponse.okResponse(
            id: "rt-1",
            mcpUuid: "A1B2C3D4E5F6",
            result: .object([
                "n": .int(42),
                "s": .string("hello")
            ])
        )
        let any = try SafariWebExtensionHandler.encodeToolResponseAsAny(original)
        let data = try JSONSerialization.data(withJSONObject: any, options: [])
        let decoded = try JSONDecoder().decode(Envelope.self, from: data)
        guard case .toolResponse(let resp) = decoded else {
            XCTFail("expected toolResponse")
            return
        }
        XCTAssertEqual(resp.id, "rt-1")
        XCTAssertEqual(resp.ok, true)
    }

    // MARK: - showUILaunchURL

    func testShowUILaunchURLHasCorrectSchemeAndHost() {
        let url = SafariWebExtensionHandler.showUILaunchURL()
        XCTAssertEqual(url.scheme, "claude-safari-connector",
                       "show-UI URL must use the app's custom URL scheme")
        XCTAssertEqual(url.host, "status",
                       "show-UI URL must target the status tab (zero-instance launch path)")
    }

    func testShowUILaunchURLIsConsistentWithParseDeepLink() {
        // The URL the .appex fires must round-trip through parseDeepLink to
        // .status so the UI app navigates to the right place.
        let url = SafariWebExtensionHandler.showUILaunchURL()
        let tab = parseDeepLink(url)
        XCTAssertEqual(tab, .status,
                       "showUILaunchURL must parse to .status via parseDeepLink")
    }
}
