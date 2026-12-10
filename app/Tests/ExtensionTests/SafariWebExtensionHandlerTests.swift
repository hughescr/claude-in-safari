// MARK: - Why this suite is not wired into ConnectorTests
//
// This file (the only one in ExtensionTests/) uses `@testable import Extension`.
// Linking a test bundle against an `Extension` target that has
// `PRODUCT_TYPE = bundle.app-extension` requires XCTest's BUNDLE_LOADER /
// TEST_HOST mechanism to point at the .appex's executable — but that
// conflicts with the App Group container and sandbox entitlements the
// .appex relies on at runtime. In practice the test binary either fails
// codesign or loses access to the shared App Group, making the tests
// unreliable even if they build.
//
// The wired suites (BridgeTests/, SwiftIPCTests/, UITests/) already cover
// the fragment layer, the appex's forwarding and broadcast (`AppexForwarder`
// and `MailboxClient`, which live in app/Shared for that reason), and the
// bridge / first-launch paths. The gap here is the thin
// `SafariWebExtensionHandler` adapter only.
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

/// Tests for `SafariWebExtensionHandler.encodeToolResponseAsAny` (the
/// per-fragment ack) and the show-UI helpers, without spinning up a real
/// `NSExtensionContext` (which the test runner can't fabricate cleanly
/// outside an actual extension host). The fragment decoding and forwarding
/// the handler delegates to (`FragmentCodec`, `AppexForwarder`,
/// `MailboxClient`) live in `app/Shared` and are covered by the wired
/// `FragmentTests` / `FragmentTransportTests`.
///
/// This suite is not wired into `ConnectorTests` — see the comment at
/// the top of this file for why and how to enable it.
final class SafariWebExtensionHandlerTests: XCTestCase {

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
