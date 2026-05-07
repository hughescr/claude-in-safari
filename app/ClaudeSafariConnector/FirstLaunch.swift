import AppKit
import Foundation
import os.log

// MARK: - Public types

/// Description of a Claude install we can register the MCP server with.
public struct ClaudeInstall: Identifiable, Equatable {
    public enum Kind: String, Equatable {
        case claudeCode
        case claudeDesktop

        var displayName: String {
            switch self {
            case .claudeCode:    return "Claude Code"
            case .claudeDesktop: return "Claude Desktop"
            }
        }
    }

    /// Stable id for SwiftUI lists (one row per kind).
    public var id: String { kind.rawValue }

    public let kind: Kind
    public let configPath: URL
    public let installed: Bool
}

/// What `FirstLaunchManager.makeMcpServerEntry` produces — the tiny piece of
/// JSON we need to merge into the user's Claude config.
public struct McpServerEntry: Equatable {
    /// The key under `mcpServers`. Defaults to `claude-in-safari`.
    public let name: String
    /// Absolute path to the executable.
    public let command: String
    /// Args (always empty for v1, but the schema reserves the field).
    public let args: [String]
}

/// Outcome of `registerMcpServer`. Strongly typed so the UI can branch
/// without parsing strings.
public enum RegistrationResult {
    case wroteConfig(path: URL)
    case copiedCommandToClipboard(command: String)
    case cancelled
    case failed(error: Error)
}

/// Domain-specific failure modes for the registration path.
public enum FirstLaunchError: Error, LocalizedError {
    case noBookmarkAccess
    case configReadFailed(URL, underlying: Error)
    case configWriteFailed(URL, underlying: Error)
    case configNotJSONObject

    public var errorDescription: String? {
        switch self {
        case .noBookmarkAccess:
            return "Could not access the chosen file (security-scoped bookmark refused)."
        case .configReadFailed(let url, let underlying):
            return "Failed to read \(url.path): \(underlying.localizedDescription)"
        case .configWriteFailed(let url, let underlying):
            return "Failed to write \(url.path): \(underlying.localizedDescription)"
        case .configNotJSONObject:
            return "The chosen config file is not a JSON object."
        }
    }
}

// MARK: - Manager

/// Detects existing Claude installs and (with the user's explicit consent)
/// adds our MCP server to their config files.
///
/// ## Sandbox notes
///
/// The .app is sandboxed (`com.apple.security.app-sandbox = true`). It can't
/// directly read or write files in the user's home directory without an
/// explicit grant. We use two mechanisms:
///
/// 1. **Detection** is best-effort and does NOT pop a panel. Apple's sandbox
///    grants us read access to a small set of "well-known" paths — and where
///    it doesn't, `FileManager.fileExists` simply returns `false`, which we
///    treat as "not detected". Users can still register by hand.
/// 2. **Writing** uses an `NSOpenPanel` so the user explicitly picks the
///    config file. The returned URL is security-scoped and writable. We
///    persist a security-scoped bookmark (`UserDefaults`) so a re-launch
///    doesn't re-prompt — but if bookmark resolution fails (Safari sandbox
///    rules occasionally invalidate them) we fall back to re-prompting.
///
/// ## Fallback
///
/// If the user cancels the panel, we generate a `claude mcp add ...` command,
/// copy it to the clipboard, and return `.copiedCommandToClipboard` so the
/// UI can show "paste this in your terminal".
public final class FirstLaunchManager {
    public static let shared = FirstLaunchManager()

    private let logger = Logger(
        subsystem: "com.hughescr.ClaudeSafariConnector",
        category: "FirstLaunch"
    )

    /// UserDefaults keys for bookmark persistence.
    private enum DefaultsKey {
        static func bookmark(for kind: ClaudeInstall.Kind) -> String {
            "FirstLaunch.bookmark.\(kind.rawValue)"
        }
    }

    /// Backing store for security-scoped bookmarks. `UserDefaults.standard`
    /// in production; tests inject an isolated instance via `init(defaults:)`.
    private let defaults: UserDefaults

    private init() {
        self.defaults = .standard
    }

    /// Test-only initializer that lets `FirstLaunchTests` exercise the
    /// bookmark-refresh logic without touching the real `UserDefaults`.
    init(defaults: UserDefaults) {
        self.defaults = defaults
    }

    // MARK: Detection

    /// Standard config locations. We use absolute paths under the user's
    /// HOME so they're stable across machines.
    public func standardInstalls() -> [ClaudeInstall] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return [
            ClaudeInstall(
                kind: .claudeCode,
                configPath: home.appendingPathComponent(".claude.json"),
                installed: false
            ),
            ClaudeInstall(
                kind: .claudeDesktop,
                configPath: home
                    .appendingPathComponent("Library/Application Support/Claude/claude_desktop_config.json"),
                installed: false
            ),
        ]
    }

    /// Best-effort detection. Tries `fileExists` first — if the sandbox
    /// blocks us, we fall back to "not detected" rather than crashing.
    public func detectClaudeInstalls() async -> [ClaudeInstall] {
        return standardInstalls().map { candidate in
            let exists = FileManager.default.fileExists(atPath: candidate.configPath.path)
            return ClaudeInstall(
                kind: candidate.kind,
                configPath: candidate.configPath,
                installed: exists
            )
        }
    }

    // MARK: MCP entry

    /// Build the MCP server entry for the running executable.
    public func makeMcpServerEntry() -> McpServerEntry {
        // Bundle.main.executablePath gives us the absolute path to *this*
        // running binary. When the .app is in /Applications this resolves to
        // `/Applications/Claude Safari Connector.app/Contents/MacOS/ClaudeSafariConnector`
        // which is exactly what we want Claude Code to spawn.
        let exePath = Bundle.main.executablePath
            ?? "/Applications/Claude Safari Connector.app/Contents/MacOS/ClaudeSafariConnector"
        return McpServerEntry(
            name: AppConstants.mcpServerName,
            command: exePath,
            args: []
        )
    }

    /// The shell command users can paste into Terminal as a fallback. Quotes
    /// are added defensively so paths with spaces (the .app name has one!)
    /// survive shell interpretation.
    ///
    /// Uses Bash single-quote escaping: wrap the path in `'…'` and escape any
    /// internal `'` as `'\''` (close-quote, escaped-quote, re-open-quote).
    /// Single-quote is the simplest robust shell quoting because no character
    /// inside it has special meaning except `'` itself — `\`, `$`, `` ` ``,
    /// and `"` all pass through verbatim. Today's .app paths under
    /// `/Applications` cannot contain `'`, but we escape defensively because
    /// the resulting command string is copied into the user's Terminal where
    /// it must survive the shell parser.
    public func makeFallbackShellCommand(entry: McpServerEntry) -> String {
        let escapedCommand = Self.shellSingleQuote(entry.command)
        let escapedName = Self.shellSingleQuote(entry.name)
        return "claude mcp add \(escapedName) \(escapedCommand)"
    }

    /// Wrap `s` in single quotes for safe Bash interpretation.
    /// Internal `'` is rendered as `'\''` (the standard sh idiom).
    static func shellSingleQuote(_ s: String) -> String {
        let escaped = s.replacingOccurrences(of: "'", with: "'\\''")
        return "'\(escaped)'"
    }

    // MARK: Registration

    /// Try to register our MCP server with the user's Claude config. Driven
    /// from a SwiftUI button, so this is `@MainActor` (NSOpenPanel demands
    /// the main thread anyway).
    @MainActor
    public func registerMcpServer(for install: ClaudeInstall) async -> RegistrationResult {
        let entry = makeMcpServerEntry()

        // 1) Try a previously-saved security-scoped bookmark before prompting.
        if let url = resolveSavedBookmark(for: install.kind) {
            do {
                try mergeAndWrite(entry: entry, into: url)
                return .wroteConfig(path: url)
            } catch {
                logger.warning("Bookmark write failed; falling back to NSOpenPanel: \(error.localizedDescription, privacy: .public)")
                // Fall through to the panel.
            }
        }

        // 2) Ask the user to grant access via NSOpenPanel.
        let panel = NSOpenPanel()
        panel.title = "Grant access to Claude config"
        panel.message = "Pick \(install.configPath.lastPathComponent) so Claude Safari Connector can register itself."
        panel.directoryURL = install.configPath.deletingLastPathComponent()
        panel.nameFieldStringValue = install.configPath.lastPathComponent
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true        // .claude.json is dotfile-hidden by default
        panel.canCreateDirectories = false

        let response = panel.runModal()
        guard response == .OK, let url = panel.url else {
            // User cancelled — fall back to clipboard + manual instructions.
            let cmd = makeFallbackShellCommand(entry: entry)
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(cmd, forType: .string)
            return .copiedCommandToClipboard(command: cmd)
        }

        // 3) Persist a security-scoped bookmark so we don't re-prompt next launch.
        saveBookmark(for: install.kind, url: url)

        // 4) Merge + write.
        do {
            try mergeAndWrite(entry: entry, into: url)
            return .wroteConfig(path: url)
        } catch {
            logger.error("Config write failed: \(String(describing: error), privacy: .public)")
            return .failed(error: error)
        }
    }

    // MARK: JSON merge (pure, unit-tested)

    /// Merge our MCP server entry into an existing Claude config JSON object.
    /// Pure function; lifted out so `FirstLaunchTests` can exercise it
    /// without touching disk.
    ///
    /// Behaviour:
    ///  - The top-level value MUST be a JSON object (or `nil` for a fresh
    ///    config); anything else throws `configNotJSONObject`.
    ///  - If an `mcpServers` map exists we add/update our entry by name.
    ///  - Other entries under `mcpServers` are preserved verbatim.
    ///  - Top-level keys outside `mcpServers` are preserved.
    ///  - **Within our own `mcpServers[entry.name]` entry**, we preserve
    ///    user-customized keys we don't own. We update only `command`
    ///    and `args` (the fields we generate); keys like `env`, `cwd`,
    ///    `timeout`, or any forward-compatible Claude-side fields that
    ///    the user has set survive a re-run of registration. Pre-fix,
    ///    the merge replaced the whole entry on every launch and
    ///    silently destroyed those customizations.
    public static func merged(
        existing: Any?,
        entry: McpServerEntry
    ) throws -> [String: Any] {
        var root: [String: Any]
        if let existing = existing {
            guard let obj = existing as? [String: Any] else {
                throw FirstLaunchError.configNotJSONObject
            }
            root = obj
        } else {
            root = [:]
        }

        var mcpServers: [String: Any] = (root["mcpServers"] as? [String: Any]) ?? [:]
        // Preserve any user-customized keys (env, cwd, timeout, ...) on
        // our own entry. We only own `command` and `args`; any other
        // shape lives in user space. If the existing entry isn't an
        // object (string/number/null/etc.) we replace it wholesale —
        // that's a malformed config the user would want clobbered.
        var ourEntry: [String: Any] = (mcpServers[entry.name] as? [String: Any]) ?? [:]
        ourEntry["command"] = entry.command
        ourEntry["args"] = entry.args
        mcpServers[entry.name] = ourEntry
        root["mcpServers"] = mcpServers
        return root
    }

    // MARK: Disk I/O (uses security-scoped url)

    private func mergeAndWrite(entry: McpServerEntry, into url: URL) throws {
        // Start the security-scoped resource access. Required when the URL
        // came from a bookmark; harmless when it came directly from
        // NSOpenPanel.
        let needsScope = url.startAccessingSecurityScopedResource()
        defer {
            if needsScope { url.stopAccessingSecurityScopedResource() }
        }

        // 1) Read existing JSON if any.
        var existing: Any?
        if FileManager.default.fileExists(atPath: url.path) {
            do {
                let data = try Data(contentsOf: url)
                if !data.isEmpty {
                    existing = try JSONSerialization.jsonObject(with: data, options: [])
                }
            } catch {
                throw FirstLaunchError.configReadFailed(url, underlying: error)
            }
        }

        // 2) Merge.
        let merged = try Self.merged(existing: existing, entry: entry)

        // 3) Write back, pretty-printed (Claude's own files are pretty).
        do {
            let data = try JSONSerialization.data(
                withJSONObject: merged,
                options: [.prettyPrinted, .sortedKeys]
            )
            try data.write(to: url, options: [.atomic])
        } catch {
            throw FirstLaunchError.configWriteFailed(url, underlying: error)
        }
    }

    // MARK: Bookmark persistence

    func saveBookmark(for kind: ClaudeInstall.Kind, url: URL) {
        do {
            let data = try url.bookmarkData(
                options: [.withSecurityScope],
                includingResourceValuesForKeys: nil,
                relativeTo: nil
            )
            defaults.set(data, forKey: DefaultsKey.bookmark(for: kind))
        } catch {
            logger.warning("Could not create security-scoped bookmark: \(error.localizedDescription, privacy: .public)")
        }
    }

    func resolveSavedBookmark(for kind: ClaudeInstall.Kind) -> URL? {
        guard let data = defaults.data(forKey: DefaultsKey.bookmark(for: kind)) else {
            return nil
        }
        var stale = false
        do {
            let url = try URL(
                resolvingBookmarkData: data,
                options: [.withSecurityScope],
                relativeTo: nil,
                bookmarkDataIsStale: &stale
            )
            if stale {
                // Stale-but-still-resolvable: regenerate the bookmark from
                // the resolved URL and write it back so the next launch
                // doesn't re-walk the stale path. We need a brief
                // security-scope window because `bookmarkData` on a
                // security-scoped URL requires it to be active.
                logger.info("Bookmark for \(kind.rawValue, privacy: .public) is stale; refreshing.")
                let didStart = url.startAccessingSecurityScopedResource()
                defer {
                    if didStart { url.stopAccessingSecurityScopedResource() }
                }
                saveBookmark(for: kind, url: url)
            }
            return url
        } catch {
            logger.warning("Bookmark resolve failed: \(error.localizedDescription, privacy: .public)")
            // Drop the broken bookmark so we don't keep retrying it.
            defaults.removeObject(forKey: DefaultsKey.bookmark(for: kind))
            return nil
        }
    }

    // MARK: Settings reset

    /// Wipe all `FirstLaunchManager`-owned UserDefaults. Used by the
    /// SettingsView "Reset" button.
    public func resetUserDefaults() {
        for kind in [ClaudeInstall.Kind.claudeCode, .claudeDesktop] {
            defaults.removeObject(forKey: DefaultsKey.bookmark(for: kind))
        }
    }
}
