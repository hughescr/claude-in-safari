import XCTest
@testable import Extension
@testable import ClaudeSafariConnector

/// Tests for `SafariWebExtensionHandler.decodeEnvelope` /
/// `encodeToolResponseAsAny`. These exercise the codable surface
/// without spinning up a real `NSExtensionContext` (which the test
/// runner can't fabricate cleanly outside an actual extension host).
///
/// Like `MailboxClientTests`, these are NOT yet wired into a target.
/// They live next to the other deferred test files until P13 stands
/// up the test bundle wire-up.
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
