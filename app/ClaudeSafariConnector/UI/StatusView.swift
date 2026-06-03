import ServiceManagement
import SwiftUI

/// Default tab — at-a-glance view of "is the connector wired up?".
struct StatusView: View {
    @EnvironmentObject var state: AppState

    /// MCP heartbeat reader — created once, polled while the view is visible.
    @StateObject private var heartbeatReader = MCPHeartbeatReaderViewModel()

    /// Tracks whether the user has dismissed the "all set" success banner
    /// for this session. Intentionally not persisted — the banner is a
    /// lightweight celebration anchor, not a permanent UI element.
    @State private var dismissedSuccessBanner = false

    /// Tracks the transient "Copied!" label on the /mcp clipboard button.
    @State private var mcpCommandCopied = false

    /// Used to disambiguate when there are 0 vs. multiple Claude installs
    /// detected. We prefer an install we already have a registration for
    /// (so the prominent "Connect to Claude" button targets the one the
    /// user is already using); otherwise we fall back to the first
    /// standard install, which lets the user click Connect to walk
    /// through the NSOpenPanel flow (the file-exists check is
    /// unreliable under App Sandbox so we can't use it as a gate here).
    private var primaryInstall: ClaudeInstall? {
        if let registered = state.claudeInstalls.first(where: {
            (state.registrationStatuses[$0.kind] ?? .notInstalled) != .notInstalled
        }) {
            return registered
        }
        return state.claudeInstalls.first
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                // "All set" success banner — only shown when fully onboarded
                // and not yet dismissed this session. Placed first so it's
                // the highest-salience element when everything is working.
                if state.isFullyOnboarded && !dismissedSuccessBanner {
                    fullyOnboardedBanner
                }
                // Safari extension reachability banner (shown above detail card
                // when extension is confirmed unreachable).
                if state.extensionReachable == false {
                    extensionNotEnabledBanner
                }
                headline
                detailCard
                Divider()
                actionsRow
                Divider()
                installsSection
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .onAppear {
            state.refreshAll()
            heartbeatReader.start()
        }
        .onDisappear {
            heartbeatReader.stop()
        }
    }

    // MARK: Sections

    /// Green banner shown when all four onboarding prerequisites are met.
    /// Dismissible for this session only — no UserDefaults persistence.
    private var fullyOnboardedBanner: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.seal.fill")
                    .foregroundStyle(.green)
                Text("All set! MCP Connector is ready.")
                    .fontWeight(.semibold)
                Spacer()
                Button {
                    dismissedSuccessBanner = true
                } label: {
                    Image(systemName: "xmark")
                        .foregroundStyle(.secondary)
                        .imageScale(.small)
                }
                .buttonStyle(.plain)
                .help("Dismiss")
            }
            Text("Open Claude Code or Claude Desktop and ask Claude to do something in Safari — e.g., \"list my open Safari tabs.\"")
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .background(Color.green.opacity(0.12))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Color.green.opacity(0.5), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    /// Yellow banner shown when `SFSafariApplication.getActiveTab` confirms
    /// the extension is not enabled.
    private var extensionNotEnabledBanner: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(.yellow)
                Text("Safari extension not enabled")
                    .fontWeight(.semibold)
                Spacer()
            }
            Text("The Safari extension that powers this connector hasn't been enabled yet. To enable it:\n  1. Open Safari\n  2. Choose Safari \u{2192} Settings\u{2026} \u{2192} Extensions\n  3. Tick MCP Connector")
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button {
                    state.openSafari()
                } label: {
                    Label("Open Safari", systemImage: "safari")
                }

                Button {
                    let url = URL(string: "x-apple.systempreferences:com.apple.Safari.extension")!
                    NSWorkspace.shared.open(url)
                } label: {
                    Label("Open Safari Settings", systemImage: "gearshape")
                }
            }
        }
        .padding(12)
        .background(Color.yellow.opacity(0.12))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    private var headline: some View {
        VStack(alignment: .leading, spacing: 6) {
            // Line 1: Registration status
            HStack(spacing: 8) {
                Circle()
                    .fill(state.isRegistered ? Color.green : Color.red)
                    .frame(width: 10, height: 10)
                    .accessibilityHidden(true)
                if state.isRegistered {
                    Text("Registration: Registered with Claude \u{2713}")
                        .font(.title2)
                        .fontWeight(.semibold)
                        .foregroundStyle(.green)
                } else {
                    Text("Registration: Not registered")
                        .font(.title2)
                        .fontWeight(.semibold)
                        .foregroundStyle(.red)
                }
                Spacer()
            }
            // Line 2: MCP live session (from heartbeat file)
            if state.appGroupAvailable {
                HStack(spacing: 8) {
                    Circle()
                        .fill(mcpSessionDotColor)
                        .frame(width: 10, height: 10)
                        .accessibilityHidden(true)
                    Text(heartbeatReader.sessionStatus.displayText)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    Spacer()
                }
            }
        }
    }

    private var mcpSessionDotColor: Color {
        switch heartbeatReader.sessionStatus {
        case .idle: return .gray
        case .activeIdle: return .yellow
        case .activeCalls: return .green
        }
    }

    private var detailCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            DetailRow(
                label: "Safari running",
                value: state.safariRunning ? "Yes" : "No",
                ok: state.safariRunning
            )
            DetailRow(
                label: "App Group container",
                value: state.appGroupAvailable ? "Available" : "Unavailable",
                ok: state.appGroupAvailable
            )
            DetailRow(
                label: "Background helper",
                value: backgroundHelperLabel,
                ok: state.backgroundHelperStatus == .enabled
            )
            ForEach(state.claudeInstalls) { install in
                // The previous file-exists check was unreliable under
                // App Sandbox (the user's real `~/.claude.json` is
                // outside our container, so `fileExists` returns false
                // even when the file is there). The registration-status
                // pipeline reads the same file through the saved
                // security-scoped bookmark, so its answer is the one
                // the rest of this view trusts. Drive this row off
                // that signal instead.
                let regStatus = state.registrationStatuses[install.kind] ?? .notInstalled
                let row = Self.registrationDetailRow(for: install, status: regStatus)
                DetailRow(
                    label: install.kind.displayName,
                    value: row.text,
                    ok: row.ok
                )
            }
            DetailRow(
                label: "Accessibility permission",
                value: state.accessibilityGranted ? "Granted" : "Not granted",
                ok: state.accessibilityGranted
            )
            DetailRow(
                label: "Apple Events for Safari",
                value: appleEventsLabel,
                ok: state.appleEventsStatus == .granted
            )
        }
        .padding(16)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    /// Pure helper: derive the detail-card text/ok pair for a given
    /// install + registration status. Lifted out so it can be unit
    /// tested without standing up SwiftUI.
    static func registrationDetailRow(
        for install: ClaudeInstall,
        status: RegistrationStatus
    ) -> (text: String, ok: Bool) {
        switch status {
        case .notInstalled:
            return ("Not registered (click Connect)", false)
        case .alreadyInstalledHere:
            return ("Registered at \(install.configPath.path)", true)
        case .installedElsewhere(let oldPath):
            return ("Registered at different path: \(oldPath)", false)
        }
    }

    private var actionsRow: some View {
        HStack(spacing: 12) {
            Button {
                Task { await registerPrimary() }
            } label: {
                Label("Connect to Claude", systemImage: "link")
            }
            .buttonStyle(.borderedProminent)
            .disabled(primaryInstall == nil)
            .help(primaryInstall == nil
                  ? "No Claude install detected. Use the list below to register manually."
                  : "Add this app to \(primaryInstall!.kind.displayName)'s MCP server list.")

            Button {
                state.openSafari()
            } label: {
                Label("Open Safari", systemImage: "safari")
            }

            Button {
                state.refreshAll()
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
            }
            Spacer()
        }
    }

    private var installsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Claude installs")
                .font(.headline)
            ForEach(state.claudeInstalls) { install in
                installRow(install)
            }
            if let result = state.lastRegistrationResult {
                resultBanner(result)
            }
        }
    }

    @ViewBuilder
    private func installRow(_ install: ClaudeInstall) -> some View {
        let status = state.registrationStatuses[install.kind] ?? .notInstalled
        // Drive the icon off registration status (not the file-exists
        // check, which is unreliable in App Sandbox — see bug 2).
        let isRegistered = (status == .alreadyInstalledHere)
        HStack(spacing: 12) {
            Image(systemName: isRegistered ? "checkmark.seal.fill" : "questionmark.circle")
                .foregroundStyle(isRegistered ? .green : .secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(install.kind.displayName)
                    .font(.body)
                Text(install.configPath.path)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                // Surface the previously-installed path when it's not
                // ours. The user can compare it to "Executable path" in
                // Settings to see what moved.
                if case .installedElsewhere(let oldPath) = status {
                    Text("Currently points at: \(oldPath)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .lineLimit(2)
                }
            }
            Spacer()
            RegistrationBadge(status: status)
            Button(buttonLabel(for: status)) {
                Task { await state.registerWithClaude(install) }
            }
            .help(buttonHelp(for: status))
        }
    }

    /// Per-status button label. We keep the action identical (re-run
    /// `registerWithClaude`); only the affordance changes.
    private func buttonLabel(for status: RegistrationStatus) -> String {
        switch status {
        case .notInstalled:           return "Register…"
        case .alreadyInstalledHere:   return "Re-register…"
        case .installedElsewhere:     return "Update path…"
        }
    }

    private func buttonHelp(for status: RegistrationStatus) -> String {
        switch status {
        case .notInstalled:
            return "Add this app to the Claude config's MCP server list."
        case .alreadyInstalledHere:
            return "Re-write the existing entry (preserves env/cwd; refreshes command/args/type)."
        case .installedElsewhere:
            return "Update the existing entry's command to point at this .app's current location."
        }
    }

    @ViewBuilder
    private func resultBanner(_ result: RegistrationResult) -> some View {
        switch result {
        case .wroteConfig(let path):
            VStack(alignment: .leading, spacing: 6) {
                banner(
                    color: .green,
                    icon: "checkmark.circle.fill",
                    title: "Registered",
                    detail: path.path
                )
                // Restart reminder — Claude caches its MCP config on startup.
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.yellow)
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Restart Claude Code (or Claude Desktop) to pick up the new MCP server.")
                                .fontWeight(.semibold)
                            Text("Claude caches its config on startup.")
                                .foregroundStyle(.secondary)
                            Text("Tip: After restarting, run /mcp in Claude Code to verify the new server is loaded.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                    }
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString("/mcp", forType: .string)
                        mcpCommandCopied = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            mcpCommandCopied = false
                        }
                    } label: {
                        Text(mcpCommandCopied ? "Copied!" : "Copy `/mcp` command")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
                .padding(10)
                .background(Color.yellow.opacity(0.12))
                .clipShape(RoundedRectangle(cornerRadius: 6))
            }
        case .copiedCommandToClipboard(let cmd):
            banner(
                color: .yellow,
                icon: "doc.on.clipboard",
                title: "Copied to clipboard — paste in Terminal",
                detail: cmd
            )
        case .cancelled:
            banner(color: .secondary, icon: "xmark.circle", title: "Cancelled", detail: nil)
        case .failed(let err):
            banner(
                color: .red,
                icon: "exclamationmark.triangle.fill",
                title: "Failed",
                detail: err.localizedDescription
            )
        }
    }

    private func banner(color: Color, icon: String, title: String, detail: String?) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon).foregroundStyle(color)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).fontWeight(.semibold)
                if let detail {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .lineLimit(3)
                }
            }
            Spacer()
        }
        .padding(10)
        .background(color.opacity(0.10))
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    // MARK: Helpers

    private func registerPrimary() async {
        guard let install = primaryInstall else { return }
        await state.registerWithClaude(install)
    }

    private var appleEventsLabel: String {
        switch state.appleEventsStatus {
        case .granted: return "Granted"
        case .denied: return "Denied"
        case .notDetermined: return "Not determined"
        }
    }

    private var backgroundHelperLabel: String {
        switch state.backgroundHelperStatus {
        case .enabled:          return "Enabled"
        case .requiresApproval: return "Needs approval"
        case .notRegistered, .notFound: return "Not registered"
        @unknown default:       return "Unknown"
        }
    }

    /// Replace `$HOME` with `~` to keep paths short on screen.
    ///
    /// Uses `FirstLaunchManager.realHomeDirectory()` (the passwd-database
    /// home, not the sandbox container path) so config-file paths under
    /// the user's real home collapse correctly even when the .app is
    /// sandboxed.
    private func prettyPath(_ url: URL) -> String {
        let p = url.path
        let home = FirstLaunchManager.realHomeDirectory().path
        if p.hasPrefix(home) {
            return "~" + p.dropFirst(home.count)
        }
        return p
    }
}

/// Compact pill indicating whether our `mcpServers["claude-in-safari"]`
/// entry is already present in the install's config and where it
/// points. Read-only; the adjacent button drives the actual action.
private struct RegistrationBadge: View {
    let status: RegistrationStatus

    var body: some View {
        switch status {
        case .notInstalled:
            // Nothing to surface — the default "Register…" button is
            // already self-explanatory and a "Not installed" pill would
            // just add visual noise.
            EmptyView()
        case .alreadyInstalledHere:
            Label("Installed", systemImage: "checkmark.circle.fill")
                .labelStyle(.titleAndIcon)
                .font(.caption)
                .foregroundStyle(.green)
                .help("This .app is already registered in the config at the current path.")
        case .installedElsewhere:
            Label("Path mismatch", systemImage: "arrow.triangle.2.circlepath")
                .labelStyle(.titleAndIcon)
                .font(.caption)
                .foregroundStyle(.orange)
                .help("An entry exists but points at a different binary. Click Update path… to refresh.")
        }
    }
}

/// One labelled row in the status detail card.
private struct DetailRow: View {
    let label: String
    let value: String
    let ok: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                .foregroundStyle(ok ? .green : .secondary)
            Text(label)
                .frame(width: 200, alignment: .leading)
            Text(value)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
            Spacer()
        }
        .font(.callout)
    }
}
