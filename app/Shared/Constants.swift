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
}
