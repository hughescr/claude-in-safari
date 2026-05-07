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
                HStack(spacing: 12) {
                    Image(systemName: install.installed ? "checkmark.seal.fill" : "questionmark.circle")
                        .foregroundStyle(install.installed ? .green : .secondary)
                    VStack(alignment: .leading) {
                        Text(install.kind.displayName)
                            .font(.body)
                        Text(install.configPath.path)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    Spacer()
                    Button("Register…") {
                        Task { await state.registerWithClaude(install) }
                    }
                }
            }
            if let result = state.lastRegistrationResult {
                resultBanner(result)
            }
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
