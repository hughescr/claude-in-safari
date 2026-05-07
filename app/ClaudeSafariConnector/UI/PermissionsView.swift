import SwiftUI

/// Lists the two macOS privacy grants the connector needs and provides
/// deep-links into System Settings for each. The two queries
/// (`AXIsProcessTrusted` and `AEDeterminePermissionToAutomateTarget`) are
/// non-notifying — the system doesn't tell us when grants change — so we
/// expose an explicit Refresh button.
struct PermissionsView: View {
    @EnvironmentObject var state: AppState

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                header

                permissionRow(
                    title: "Accessibility",
                    subtitle: "Required for the computer tool, which posts mouse and keyboard events. Found under Privacy & Security \u{2192} Accessibility \u{2014} not the top-level Accessibility settings (which is for VoiceOver, zoom, and captions). macOS caches this status per process: if you just granted access, quit and relaunch this app to update the indicator (the Refresh button can\u{2019}t bypass the cache).",
                    statusText: state.accessibilityGranted ? "Granted" : "Not granted",
                    statusOk: state.accessibilityGranted,
                    primaryActionTitle: "Open Privacy \u{2192} Accessibility",
                    primaryAction: state.openAccessibilitySettings,
                    requestActionTitle: "Request Accessibility access",
                    requestAction: state.requestAccessibilityAccess,
                    requestEnabled: !state.accessibilityGranted
                )

                permissionRow(
                    title: "Apple Events for Safari",
                    subtitle: "Required for resize_window fallback and AppleScript JS evaluation.",
                    statusText: appleEventsLabel,
                    statusOk: state.appleEventsStatus == .granted,
                    primaryActionTitle: "Open Privacy \u{2192} Automation",
                    primaryAction: state.openAppleEventsSettings,
                    requestActionTitle: "Request Apple Events access",
                    requestAction: state.requestAppleEventsAccess,
                    requestEnabled: state.appleEventsStatus != .granted
                )

                Spacer()
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .onAppear { state.refreshPermissions() }
    }

    // MARK: - Sections

    private var header: some View {
        HStack {
            VStack(alignment: .leading) {
                Text("Permissions")
                    .font(.title2)
                    .fontWeight(.semibold)
                Text("macOS won't notify us when these grants change. Use Refresh after changing settings.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button {
                state.refreshPermissions()
                LogStore.shared.info("Permissions refreshed", category: "Permissions")
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
            }
        }
    }

    private func permissionRow(
        title: String,
        subtitle: String,
        statusText: String,
        statusOk: Bool,
        primaryActionTitle: String,
        primaryAction: @escaping () -> Void,
        requestActionTitle: String,
        requestAction: @escaping () -> Void,
        requestEnabled: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: statusOk ? "checkmark.shield.fill" : "exclamationmark.shield.fill")
                    .foregroundStyle(statusOk ? .green : .orange)
                    .font(.title3)
                Text(title).fontWeight(.semibold)
                Spacer()
                Text(statusText)
                    .foregroundStyle(statusOk ? .green : .secondary)
            }
            Text(subtitle)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Button(requestActionTitle, action: requestAction)
                    .disabled(!requestEnabled)
                Button(primaryActionTitle, action: primaryAction)
                Spacer()
            }
        }
        .padding(16)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    private var appleEventsLabel: String {
        switch state.appleEventsStatus {
        case .granted: return "Granted"
        case .denied: return "Denied"
        case .notDetermined: return "Not determined"
        }
    }
}
