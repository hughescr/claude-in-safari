import SwiftUI

/// Default tab — at-a-glance view of "is the connector wired up?".
struct StatusView: View {
    @EnvironmentObject var state: AppState

    /// Used to disambiguate when there are 0 vs. multiple Claude installs
    /// detected. When exactly one is detected we offer it as the default
    /// target; otherwise the user picks from the list.
    private var primaryInstall: ClaudeInstall? {
        state.claudeInstalls.first(where: { $0.installed })
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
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
        .onAppear { state.refreshAll() }
    }

    // MARK: Sections

    private var headline: some View {
        HStack(spacing: 12) {
            statusDot
            Text(state.headlineStatus)
                .font(.title2)
                .fontWeight(.semibold)
            Spacer()
        }
    }

    private var statusDot: some View {
        Circle()
            .fill(state.isConnected ? Color.green : Color.gray)
            .frame(width: 12, height: 12)
            .accessibilityHidden(true)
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
            ForEach(state.claudeInstalls) { install in
                DetailRow(
                    label: "\(install.kind.displayName) config",
                    value: install.installed
                        ? "Detected at \(prettyPath(install.configPath))"
                        : "Not detected",
                    ok: install.installed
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
        HStack(spacing: 12) {
            Image(systemName: install.installed ? "checkmark.seal.fill" : "questionmark.circle")
                .foregroundStyle(install.installed ? .green : .secondary)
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
            banner(
                color: .green,
                icon: "checkmark.circle.fill",
                title: "Registered",
                detail: path.path
            )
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

    /// Replace `$HOME` with `~` to keep paths short on screen.
    private func prettyPath(_ url: URL) -> String {
        let p = url.path
        let home = FileManager.default.homeDirectoryForCurrentUser.path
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
