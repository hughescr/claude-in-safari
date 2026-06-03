import Foundation

public enum AppConstants {
    public static let appBundleId = "com.rungie.claude-in-safari"
    public static let extensionBundleId = "com.rungie.claude-in-safari.Extension"
    public static let appGroupId = "group.com.rungie.claude-in-safari"
    public static let mcpServerName = "claude-in-safari"
    public static let toolSchemasResourceName = "tool-schemas.snapshot"

    /// Darwin notification name broadcast by the Safari Web Extension when the
    /// toolbar button is clicked. The .appex posts this via `notify_post(3)`
    /// and every running MCP-server process listens via `notify_register_dispatch`.
    ///
    /// MUST be App-Group-prefixed (`group.com.rungie.claude-in-safari.*`).
    /// Darwin notifications that cross sandbox boundaries are silently dropped
    /// unless the name is in a shared App Group namespace. Both the .appex
    /// and the main .app are members of `group.com.rungie.claude-in-safari`.
    public static let showUINotificationName = appGroupId + ".show-ui"

    /// True when the process is hosting an XCTest bundle.
    ///
    /// The `ConnectorTests` xctest bundle uses the app binary as its TEST_HOST
    /// (project.yml), so `main()` runs the full `runUIMode()` SwiftUI launch
    /// path inside the test runner. A couple of launch-time calls reach
    /// system-mediated daemons that never answer for the unregistered,
    /// ad-hoc-signed `${TMPDIR}` test bundle and block the main thread,
    /// wedging the runner before it can connect (`hung before establishing
    /// connection`):
    ///   - `SMAppService.agent(plistName:).status` (EINVAL / error 22), and
    ///   - `Data(contentsOf:)` on the App-Group `mcp-heartbeat.json` (the
    ///     container daemon round-trip hangs).
    /// Both are skipped under XCTest. `XCTestConfigurationFilePath` is injected
    /// into the environment by the XCTest runner and is never present in a
    /// production launch, so it's a reliable test-vs-production discriminator;
    /// production launches always use the installed, registered bundle where
    /// these calls behave normally.
    public static let isRunningUnderXCTest: Bool =
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
}
