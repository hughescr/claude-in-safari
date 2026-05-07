import XCTest
import SwiftUI
@testable import ClaudeSafariConnector

/// Unit tests for the pure helper(s) lifted out of `StatusView`. The
/// SwiftUI body itself is covered by manual smoke testing — this suite
/// just exercises the deterministic helpers that drive the indicators.
final class StatusViewHelperTests: XCTestCase {

    private let claudeCodeInstall = ClaudeInstall(
        kind: .claudeCode,
        configPath: URL(fileURLWithPath: "/Users/example/.claude.json"),
        installed: false
    )

    private let claudeDesktopInstall = ClaudeInstall(
        kind: .claudeDesktop,
        configPath: URL(
            fileURLWithPath:
                "/Users/example/Library/Application Support/Claude/claude_desktop_config.json"
        ),
        installed: false
    )

    // MARK: - registrationDetailRow

    func testRegistrationDetailRowNotInstalledReturnsConnectHint() {
        let row = StatusView.registrationDetailRow(
            for: claudeCodeInstall,
            status: .notInstalled
        )
        XCTAssertFalse(row.ok)
        XCTAssertEqual(row.text, "Not registered (click Connect)")
    }

    func testRegistrationDetailRowAlreadyInstalledHereSurfacesConfigPath() {
        let row = StatusView.registrationDetailRow(
            for: claudeCodeInstall,
            status: .alreadyInstalledHere
        )
        XCTAssertTrue(row.ok)
        // The path the user sees should match the install's known
        // config path so they can verify which file we wrote into.
        XCTAssertTrue(
            row.text.contains(claudeCodeInstall.configPath.path),
            "Expected text to include config path; got \(row.text)"
        )
    }

    func testRegistrationDetailRowInstalledElsewhereSurfacesOldPath() {
        let oldPath = "/Users/dev/Build/Debug/Claude Safari Connector.app/Contents/MacOS/ClaudeSafariConnector"
        let row = StatusView.registrationDetailRow(
            for: claudeCodeInstall,
            status: .installedElsewhere(commandPath: oldPath)
        )
        XCTAssertFalse(row.ok)
        XCTAssertTrue(
            row.text.contains(oldPath),
            "Expected text to include the elsewhere path; got \(row.text)"
        )
    }

    /// Both install kinds round-trip through the helper without
    /// crashing — the helper is generic over kind.
    func testRegistrationDetailRowHandlesAllInstallKinds() {
        for install in [claudeCodeInstall, claudeDesktopInstall] {
            for status in [
                RegistrationStatus.notInstalled,
                .alreadyInstalledHere,
                .installedElsewhere(commandPath: "/old"),
            ] {
                let row = StatusView.registrationDetailRow(for: install, status: status)
                XCTAssertFalse(row.text.isEmpty, "Empty text for \(install.kind) + \(status)")
            }
        }
    }
}
