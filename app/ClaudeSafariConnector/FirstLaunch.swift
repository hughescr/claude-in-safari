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
    case failed(error: Error)
}

/// State of the user's existing `mcpServers["claude-in-safari"]` entry,
/// observed without writing or popping any panels. The UI uses this to
/// label the install row ("Connect" vs "Installed" vs "Update path").
public enum RegistrationStatus: Equatable {
    /// No `mcpServers["claude-in-safari"]` entry in the config (or we
    /// can't read the file because the user hasn't granted access yet).
    case notInstalled
    /// Entry exists with `command` matching the current executable path.
    case alreadyInstalledHere
    /// Entry exists but `command` points elsewhere (e.g. a previous
    /// .app at a different path). The UI can offer "update to current
    /// path" — `mergeAndWrite` will overwrite `command` on the next run.
    case installedElsewhere(commandPath: String)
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
        subsystem: "com.rungie.claude-in-safari",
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

    /// Real home directory of the current user, even when the .app is sandboxed.
    ///
    /// `FileManager.default.homeDirectoryForCurrentUser` and `NSHomeDirectory()`
    /// both return the sandbox container path (`~/Library/Containers/<bundleId>/Data/`)
    /// inside an App Sandbox. To resolve config files outside the container
    /// (which is exactly what we need: ~/.claude.json belongs to the *user*, not the
    /// sandboxed app), we read the passwd database directly. NSUserName() returns
    /// the real login name unaffected by the sandbox.
    static func realHomeDirectory() -> URL {
        if let pw = getpwuid(getuid()), let pwHome = pw.pointee.pw_dir {
            let path = String(cString: pwHome)
            return URL(fileURLWithPath: path, isDirectory: true)
        }
        // Fallback: derive from NSUserName.
        return URL(fileURLWithPath: "/Users/\(NSUserName())", isDirectory: true)
    }

    /// Standard config locations. We use absolute paths under the user's
    /// HOME so they're stable across machines.
    public func standardInstalls() -> [ClaudeInstall] {
        let home = Self.realHomeDirectory()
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
        // `/Applications/MCP Connector.app/Contents/MacOS/MCP Connector`
        // which is exactly what we want Claude Code to spawn.
        let exePath = Bundle.main.executablePath
            ?? Self.fallbackExecutablePath()
        return McpServerEntry(
            name: AppConstants.mcpServerName,
            command: exePath,
            args: []
        )
    }

    /// The shell command users can paste into Terminal as a fallback. Quotes
    /// are added defensively so that any path containing spaces or shell
    /// metacharacters survives shell interpretation. (The default install
    /// path `/Applications/MCP Connector.app/...` contains a space, and the
    /// user may also have moved the .app somewhere with other shell
    /// metacharacters — quoting makes the emitted command robust regardless.)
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

    /// Filesystem fallback for the running binary, used only when
    /// `Bundle.main.executablePath` is nil. Built from the bundle's
    /// executable name (`CFBundleExecutable`, which Xcode derives from
    /// `PRODUCT_NAME`) so it stays correct across product renames: the
    /// installed bundle is `<PRODUCT_NAME>.app` with `<PRODUCT_NAME>` as
    /// its Mach-O executable.
    static func fallbackExecutablePath() -> String {
        let name = Bundle.main.infoDictionary?["CFBundleExecutable"] as? String
            ?? "MCP Connector"
        return "/Applications/\(name).app/Contents/MacOS/\(name)"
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
        panel.message = "Pick \(install.configPath.lastPathComponent) so MCP Connector can register itself."
        panel.directoryURL = install.configPath.deletingLastPathComponent()
        // `nameFieldStringValue` is an `NSSavePanel`-only property; setting it
        // on `NSOpenPanel` logs "Ignoring NSSavePanel method sent to
        // NSOpenPanel" at runtime. The pre-set `directoryURL` already
        // navigates to the right folder, and the user clicks the file from
        // there — pre-selecting by name isn't supported on open panels.
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true        // .claude.json is dotfile-hidden by default
        panel.canCreateDirectories = false

        let response = panel.runModal()
        guard response == .OK, let url = panel.url else {
            // User cancelled the open panel — there is no distinct
            // `.cancelled` outcome: we fall back to clipboard + manual
            // instructions and report `.copiedCommandToClipboard` so the
            // user still has an actionable next step.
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
    ///  - **Within our own `mcpServers[entry.name]` entry**, the installer
    ///    owns three keys: `type`, `command`, and `args`. Those are
    ///    overwritten on every merge so the canonical wiring stays
    ///    consistent with what this build of the .app expects (e.g. when
    ///    the .app is moved from a dev DerivedData path to /Applications,
    ///    `command` updates to point at the new binary). Any other key
    ///    a user (or future Claude-side migration) has set — `env`, `cwd`,
    ///    `timeout`, or forward-compatible fields we don't know about —
    ///    is preserved verbatim.
    ///  - `type` is constant `"stdio"` for v1: the .app is a stdio-based
    ///    MCP server and only that transport makes sense for it. If a
    ///    user has manually set `type` to something else we overwrite,
    ///    which is the correct behaviour — Claude Code requires this
    ///    discriminator on stdio servers and a mismatched value would
    ///    break the wiring.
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
        // our own entry. We only own `type`, `command`, and `args`; any
        // other shape lives in user space. If the existing entry isn't
        // an object (string/number/null/etc.) we replace it wholesale —
        // that's a malformed config the user would want clobbered.
        var ourEntry: [String: Any] = (mcpServers[entry.name] as? [String: Any]) ?? [:]
        // "stdio" is required by Claude Code for stdio-based servers; "type" identifies the transport.
        ourEntry["type"] = "stdio"
        ourEntry["command"] = entry.command
        ourEntry["args"] = entry.args
        mcpServers[entry.name] = ourEntry
        root["mcpServers"] = mcpServers
        return root
    }

    // MARK: Existing-registration detection

    /// Pure helper: walk a parsed JSON root and decide whether our MCP
    /// server is already registered, and if so where its `command`
    /// points. Lifted out so unit tests can exercise every branch
    /// without disk / bookmarks.
    ///
    /// - Parameters:
    ///   - existing: Anything `JSONSerialization` returned. We accept
    ///     `nil` (no file) and arbitrary types — non-object roots,
    ///     missing/non-object `mcpServers`, and non-object/non-string
    ///     entries all collapse to `.notInstalled`.
    ///   - serverName: The key under `mcpServers` we're looking for
    ///     (always `AppConstants.mcpServerName` in production).
    ///   - currentExePath: Absolute path to the running executable.
    ///     Compared verbatim against the stored `command`; we don't
    ///     resolve symlinks or canonicalize because the value the
    ///     installer wrote was itself a literal `Bundle.main.executablePath`.
    public static func registrationStatus(
        in existing: Any?,
        serverName: String,
        currentExePath: String
    ) -> RegistrationStatus {
        guard let root = existing as? [String: Any] else {
            return .notInstalled
        }
        guard let mcpServers = root["mcpServers"] as? [String: Any] else {
            return .notInstalled
        }
        guard let entry = mcpServers[serverName] as? [String: Any] else {
            // Either no entry at all, or it's a non-object (e.g. a bare
            // string left over from a buggy migration). Treat both as
            // "not installed" — `mergeAndWrite` will replace the slot.
            return .notInstalled
        }
        guard let command = entry["command"] as? String else {
            // Entry exists but `command` is missing or non-string. We
            // can't tell where it points; treat as not-installed so
            // the UI prompts the user to (re-)register.
            return .notInstalled
        }
        if command == currentExePath {
            return .alreadyInstalledHere
        }
        return .installedElsewhere(commandPath: command)
    }

    /// Read the user's Claude config (if accessible via the saved
    /// security-scoped bookmark) and determine whether our MCP server
    /// is already registered.
    ///
    /// Returns `.notInstalled` when:
    ///   - No saved bookmark exists yet (the user hasn't gone through
    ///     the panel flow for this install kind).
    ///   - The bookmark resolves but the file is missing or empty.
    ///   - The file exists but has no `mcpServers["claude-in-safari"]`
    ///     entry (or the entry is malformed).
    ///   - The file exists but reading it fails for any reason.
    ///
    /// Returns `.alreadyInstalledHere` when the existing entry's
    /// `command` matches the current `Bundle.main.executablePath`.
    ///
    /// Returns `.installedElsewhere(commandPath:)` when the entry
    /// exists with a different command path. The UI can use this to
    /// offer "update to current path".
    ///
    /// Sandbox notes: this method ONLY reads through a previously-
    /// granted security-scoped bookmark. It does NOT pop NSOpenPanel;
    /// if the user hasn't granted access yet, we treat that as
    /// `.notInstalled` (the user will go through the normal panel flow
    /// when they click Connect).
    @MainActor
    public func detectExistingRegistration(for install: ClaudeInstall) async -> RegistrationStatus {
        guard let url = resolveSavedBookmark(for: install.kind) else {
            return .notInstalled
        }

        let needsScope = url.startAccessingSecurityScopedResource()
        defer {
            if needsScope { url.stopAccessingSecurityScopedResource() }
        }

        guard FileManager.default.fileExists(atPath: url.path) else {
            return .notInstalled
        }

        let parsed: Any?
        do {
            let data = try Data(contentsOf: url)
            if data.isEmpty {
                return .notInstalled
            }
            parsed = try JSONSerialization.jsonObject(with: data, options: [])
        } catch {
            logger.warning("detectExistingRegistration read failed: \(error.localizedDescription, privacy: .public)")
            return .notInstalled
        }

        // Same fallback as `makeMcpServerEntry()` so detection and
        // registration agree on what "current path" means even in the
        // unlikely case where `Bundle.main.executablePath` returns nil.
        let currentExePath = Bundle.main.executablePath
            ?? Self.fallbackExecutablePath()
        return Self.registrationStatus(
            in: parsed,
            serverName: AppConstants.mcpServerName,
            currentExePath: currentExePath
        )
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
