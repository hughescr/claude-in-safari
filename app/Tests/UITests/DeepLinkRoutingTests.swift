import XCTest
@testable import ClaudeSafariConnector

/// Unit tests for `parseDeepLink(_:)`.
///
/// The function is a pure URL→Tab mapping with no side effects, so tests
/// run without launching the app or touching any OS services.
final class DeepLinkRoutingTests: XCTestCase {

    // MARK: - Valid URLs

    func testSettingsURLReturnsSettingsTab() {
        let url = URL(string: "claude-safari-connector://settings")!
        XCTAssertEqual(parseDeepLink(url), .settings)
    }

    func testSettingsURLWithUppercaseSchemeReturnsSettingsTab() {
        // LaunchServices normalises schemes to lowercase, but be defensive.
        let url = URL(string: "CLAUDE-SAFARI-CONNECTOR://settings")!
        XCTAssertEqual(parseDeepLink(url), .settings)
    }

    func testSettingsURLWithUppercaseHostReturnsSettingsTab() {
        let url = URL(string: "claude-safari-connector://SETTINGS")!
        XCTAssertEqual(parseDeepLink(url), .settings)
    }

    func testStatusURLReturnsStatusTab() {
        let url = URL(string: "claude-safari-connector://status")!
        XCTAssertEqual(parseDeepLink(url), .status)
    }

    func testStatusURLWithUppercaseHostReturnsStatusTab() {
        // LaunchServices normalises schemes to lowercase, but be defensive.
        let url = URL(string: "claude-safari-connector://STATUS")!
        XCTAssertEqual(parseDeepLink(url), .status)
    }

    // MARK: - Unknown / unrecognised URLs

    func testUnknownHostReturnsNil() {
        let url = URL(string: "claude-safari-connector://unknown")!
        XCTAssertNil(parseDeepLink(url))
    }

    func testEmptyHostReturnsNil() {
        // `claude-safari-connector:///` — host is empty string / nil.
        let url = URL(string: "claude-safari-connector:///")!
        XCTAssertNil(parseDeepLink(url))
    }

    func testWrongSchemeReturnsNil() {
        let url = URL(string: "https://settings")!
        XCTAssertNil(parseDeepLink(url))
    }

    func testMalformedURLWithNoSchemeReturnsNil() {
        // `URL(string:)` returns nil for truly malformed strings; guard that
        // `parseDeepLink` also handles a gracefully-formed but wrong-scheme URL.
        let url = URL(string: "not-a-url://settings")!
        XCTAssertNil(parseDeepLink(url))
    }

    func testUnrelatedSchemeReturnsNil() {
        let url = URL(string: "mailto:user@example.com")!
        XCTAssertNil(parseDeepLink(url))
    }
}
