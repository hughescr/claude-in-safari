import SwiftUI

/// Read-only diagnostic surface in v1.
///
/// We mirror selected entries from `Bundle.main` and `Config` here so the
/// user (and developers triaging support requests) can confirm version,
/// bundle identity, and the App-Group container path at a glance. The
/// `Reset` button wipes UserDefaults this app owns (security-scoped
/// bookmarks, etc.) and is reversible by re-running the first-launch flow.
struct SettingsView: View {
    @EnvironmentObject var state: AppState

    @State private var showingResetConfirm: Bool = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("Settings")
                    .font(.title2)
                    .fontWeight(.semibold)

                infoCard

                resetCard

                Spacer()
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: Sections

    private var infoCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            row("Version", value: appVersion)
            row("Bundle ID", value: AppConstants.appBundleId)
            row("Extension Bundle ID", value: AppConstants.extensionBundleId)
            row("App Group", value: AppConstants.appGroupId)
            row("App Group container", value: state.appGroupContainerPath)
            row("MCP server name", value: AppConstants.mcpServerName)
            row("Executable path", value: Bundle.main.executablePath ?? "(unknown)")
        }
        .padding(16)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    private var resetCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Reset")
                .font(.headline)
            Text("Clears any stored security-scoped bookmarks. The first-launch flow will re-prompt next time.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Button(role: .destructive) {
                    showingResetConfirm = true
                } label: {
                    Label("Reset settings", systemImage: "arrow.counterclockwise.circle")
                }
                Spacer()
            }
        }
        .padding(16)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .confirmationDialog(
            "Reset all settings?",
            isPresented: $showingResetConfirm,
            titleVisibility: .visible
        ) {
            Button("Reset", role: .destructive) {
                state.resetSettings()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This clears the saved file-access bookmarks. It does not modify your Claude config files.")
        }
    }

    // MARK: Helpers

    private func row(_ label: String, value: String) -> some View {
        HStack(alignment: .top) {
            Text(label)
                .frame(width: 200, alignment: .leading)
                .foregroundStyle(.secondary)
            Text(value)
                .textSelection(.enabled)
                .lineLimit(2)
            Spacer()
        }
        .font(.callout)
    }

    private var appVersion: String {
        let short = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "0"
        return "\(short) (\(build))"
    }
}
