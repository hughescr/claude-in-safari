import XCTest
@testable import ClaudeSafariConnector

/// Unit tests for the pure lifecycle-predicate helpers in `App.swift`.
///
/// All functions are pure (no side effects) so tests run without launching
/// the app or touching any OS services.
final class LifecyclePredicateTests: XCTestCase {

    // MARK: - mayTerminateProcess
    //
    // Used by both applicationShouldTerminateAfterLastWindowClosed and
    // applicationShouldTerminate — one source of truth for the "may we exit?"
    // decision.

    func testUIModeAlwaysMayTerminate() {
        // UI mode: process may terminate regardless of mcpSessionEnded.
        XCTAssertTrue(mayTerminateProcess(isMCPMode: false, mcpSessionEnded: false))
        XCTAssertTrue(mayTerminateProcess(isMCPMode: false, mcpSessionEnded: true))
    }

    func testMCPModeWithActiveSessionMayNotTerminate() {
        // MCP mode with live session: process must NOT terminate — the JSON-RPC
        // stream is still being served.
        XCTAssertFalse(mayTerminateProcess(isMCPMode: true, mcpSessionEnded: false))
    }

    func testMCPModeWithEndedSessionMayTerminate() {
        // MCP mode after stdin EOF: process may terminate — nothing left to serve.
        XCTAssertTrue(mayTerminateProcess(isMCPMode: true, mcpSessionEnded: true))
    }

    // MARK: - applicationShouldTerminate decisions (via mayTerminateProcess)
    //
    // The TerminateReply values are not returned by the pure predicate, but the
    // same predicate drives both hooks. These tests document the expected mapping
    // from predicate result to TerminateReply for both call sites.

    func testUIModeQuitAllowedImmediately() {
        // UI mode → mayTerminate == true → .terminateNow
        XCTAssertTrue(mayTerminateProcess(isMCPMode: false, mcpSessionEnded: false),
                      "UI mode should always allow terminate (.terminateNow)")
    }

    func testMCPLiveSessionQuitCancelled() {
        // MCP mode, live session → mayTerminate == false → .terminateCancel
        // (window.close() is called as a side effect — not testable here)
        XCTAssertFalse(mayTerminateProcess(isMCPMode: true, mcpSessionEnded: false),
                       "Live MCP session must cancel terminate and close window instead")
    }

    func testMCPEndedSessionQuitAllowed() {
        // MCP mode, session ended → mayTerminate == true → .terminateNow
        XCTAssertTrue(mayTerminateProcess(isMCPMode: true, mcpSessionEnded: true),
                      "Ended MCP session should allow terminate (.terminateNow)")
    }

    // MARK: - activationPolicy(forWindowVisible:isMCPMode:)

    func testUIModeAlwaysRegardlessOfWindowVisibility() {
        // UI mode: .regular regardless of window state.
        XCTAssertEqual(activationPolicy(forWindowVisible: false, isMCPMode: false), .regular)
        XCTAssertEqual(activationPolicy(forWindowVisible: true,  isMCPMode: false), .regular)
    }

    func testMCPModeHeadlessIsAccessory() {
        // MCP mode with no window: .accessory so there's no Dock icon.
        XCTAssertEqual(activationPolicy(forWindowVisible: false, isMCPMode: true), .accessory)
    }

    func testMCPModeWindowVisibleIsRegular() {
        // MCP mode with window showing: .regular so the user can interact normally.
        XCTAssertEqual(activationPolicy(forWindowVisible: true, isMCPMode: true), .regular)
    }
}
