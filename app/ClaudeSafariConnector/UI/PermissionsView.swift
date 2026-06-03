import ServiceManagement
import SwiftUI

/// Lists the two macOS privacy grants the connector needs and provides
/// deep-links into System Settings for each. The two queries
/// (`CGPreflightPostEventAccess` for Post-Event access and the AppleScript
/// natural-trigger probe for Automation) are non-notifying — the system
/// doesn't tell us when grants change — so we expose an explicit Refresh
/// button.
struct PermissionsView: View {
    @EnvironmentObject var state: AppState

    /// True while the Accessibility request action is running (CGRequestPostEventAccess).
    @State private var isProbingAccessibility: Bool = false
    /// True while the Apple Events probe script is running (async NSAppleScript).
    @State private var isProbingAppleEvents: Bool = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                header

                accessibilityRow
                backgroundHelperRow
                appleEventsRow

                Spacer()
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .onAppear { state.refreshPermissions() }
    }

    // MARK: - Header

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

    // MARK: - Accessibility row

    private var accessibilityRow: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Title + status
            HStack(spacing: 8) {
                Image(systemName: state.accessibilityGranted
                    ? "checkmark.shield.fill"
                    : "exclamationmark.shield.fill")
                    .foregroundStyle(state.accessibilityGranted ? .green : .orange)
                    .font(.title3)
                Text("Accessibility").fontWeight(.semibold)
                Spacer()
                Text(state.accessibilityGranted ? "Granted" : "Not granted")
                    .foregroundStyle(state.accessibilityGranted ? .green : .secondary)
            }

            // Subtitle (abbreviated — the cache warning is promoted to a banner below)
            Text("Required for the computer tool, which posts mouse and keyboard events. Found under Privacy & Security \u{2192} Accessibility \u{2014} not the top-level Accessibility settings (which is for VoiceOver, zoom, and captions).")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            // Buttons — state-aware
            if !state.accessibilityGranted {
                HStack {
                    // Accessibility has no reliable re-prompt after first denial,
                    // so we always show a single "Open Privacy Settings →" button
                    // (instead of two buttons) regardless of prior state.
                    // The button opens System Settings AND attempts the AX prompt
                    // (best-effort for truly first-time users) via requestAccessibilityAccess().
                    Button {
                        isProbingAccessibility = true
                        state.requestAccessibilityAccess()
                        isProbingAccessibility = false
                    } label: {
                        HStack(spacing: 4) {
                            if isProbingAccessibility {
                                ProgressView()
                                    .controlSize(.small)
                            }
                            Text("Open Privacy Settings \u{2192}")
                        }
                    }
                    .disabled(isProbingAccessibility)
                    Spacer()
                }
            }

            // Cache warning banner + Relaunch button (Task #9)
            if !state.accessibilityGranted {
                accessibilityCacheBanner
            }
        }
        .padding(16)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    // MARK: - Accessibility cache banner (Task #9)

    private var accessibilityCacheBanner: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(.yellow)
                    .font(.body)
                Text("macOS caches Accessibility status per process. If you've already granted access in System Settings, quit and relaunch this app for the indicator to update.")
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button("Relaunch app", action: relaunchApp)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.yellow.opacity(0.12))
        .overlay(
            RoundedRectangle(cornerRadius: 6)
                .stroke(Color.yellow.opacity(0.5), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    // MARK: - Background helper row (SMAppService)

    /// True when the SMAppService helper is registered AND approved.
    private var backgroundHelperEnabled: Bool {
        state.backgroundHelperStatus == .enabled
    }

    private var backgroundHelperRow: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Title + status
            HStack(spacing: 8) {
                Image(systemName: backgroundHelperEnabled
                    ? "checkmark.shield.fill"
                    : "exclamationmark.shield.fill")
                    .foregroundStyle(backgroundHelperEnabled ? .green : .orange)
                    .font(.title3)
                Text("Background helper").fontWeight(.semibold)
                Spacer()
                Text(backgroundHelperLabel)
                    .foregroundStyle(backgroundHelperEnabled ? .green : .secondary)
            }

            Text("MCP Connector runs a small background helper so that, when Claude controls Safari from a terminal, the macOS permission prompts say \u{201C}MCP Connector\u{201D} and the grants appear under this app \u{2014} not under your terminal. macOS registers it as a Login Item the first time Claude launches the connector.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            // Buttons — state-aware.
            backgroundHelperButtons

            // Approval banner when registered but awaiting the Login Items toggle.
            if state.backgroundHelperStatus == .requiresApproval {
                backgroundHelperApprovalBanner
            }
        }
        .padding(16)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private var backgroundHelperButtons: some View {
        switch state.backgroundHelperStatus {
        case .enabled:
            EmptyView()
        case .requiresApproval:
            HStack {
                Button("Open Login Items Settings \u{2192}", action: state.openLoginItemsSettings)
                Spacer()
            }
        case .notRegistered, .notFound:
            HStack {
                Button("Enable background helper") {
                    state.registerBackgroundHelper()
                }
                Spacer()
            }
        @unknown default:
            HStack {
                Button("Enable background helper") {
                    state.registerBackgroundHelper()
                }
                Spacer()
            }
        }
    }

    private var backgroundHelperApprovalBanner: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.yellow)
                .font(.body)
            Text("Approve \u{201C}MCP Connector\u{201D} in System Settings \u{2192} General \u{2192} Login Items by turning on \u{201C}Allow in Background\u{201D}. macOS only asks once.")
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.yellow.opacity(0.12))
        .overlay(
            RoundedRectangle(cornerRadius: 6)
                .stroke(Color.yellow.opacity(0.5), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    private var backgroundHelperLabel: String {
        switch state.backgroundHelperStatus {
        case .enabled:          return "Enabled"
        case .requiresApproval: return "Needs approval"
        case .notRegistered, .notFound: return "Not registered"
        @unknown default:       return "Unknown"
        }
    }

    // MARK: - Apple Events row

    private var appleEventsRow: some View {
        let statusOk = state.appleEventsStatus == .granted
        return VStack(alignment: .leading, spacing: 8) {
            // Title + status
            HStack(spacing: 8) {
                Image(systemName: statusOk
                    ? "checkmark.shield.fill"
                    : "exclamationmark.shield.fill")
                    .foregroundStyle(statusOk ? .green : .orange)
                    .font(.title3)
                Text("Apple Events for Safari").fontWeight(.semibold)
                Spacer()
                Text(appleEventsLabel)
                    .foregroundStyle(statusOk ? .green : .secondary)
            }

            Text("Required for resize_window fallback and AppleScript JS evaluation.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            // Buttons — state-aware
            appleEventsButtons
        }
        .padding(16)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private var appleEventsButtons: some View {
        switch state.appleEventsStatus {
        case .granted:
            // Permission granted — no action buttons needed.
            EmptyView()

        case .notDetermined:
            // First-time: show the request button (will trigger OS consent prompt)
            // AND the manual settings link.
            HStack {
                Button {
                    isProbingAppleEvents = true
                    state.requestAppleEventsAccess()
                    // Note: requestAppleEventsAccess is internally async via Task{};
                    // we reset the spinner on the next main-actor tick via a short delay
                    // so the ProgressView is visible during the async probe.
                    Task { @MainActor in
                        // Poll until appleEventsStatus resolves from .notDetermined
                        // or a reasonable timeout elapses (~8 s for user consent dialog).
                        var ticks = 0
                        while state.appleEventsStatus == .notDetermined && ticks < 80 {
                            try? await Task.sleep(nanoseconds: 100_000_000) // 0.1 s
                            ticks += 1
                        }
                        isProbingAppleEvents = false
                    }
                } label: {
                    HStack(spacing: 4) {
                        if isProbingAppleEvents {
                            ProgressView()
                                .controlSize(.small)
                        }
                        Text("Request Apple Events access")
                    }
                }
                .disabled(isProbingAppleEvents)

                Button("Open Privacy \u{2192} Automation", action: state.openAppleEventsSettings)
                Spacer()
            }

        case .denied:
            // Denied: OS won't re-prompt; collapse to single "Open Privacy Settings →"
            HStack {
                Button("Open Privacy Settings \u{2192}", action: state.openAppleEventsSettings)
                Spacer()
            }
        }
    }

    // MARK: - Helpers

    private var appleEventsLabel: String {
        switch state.appleEventsStatus {
        case .granted: return "Granted"
        case .denied: return "Denied"
        case .notDetermined: return "Not determined"
        }
    }

    /// Relaunches the app by opening a new instance via NSWorkspace, then
    /// terminates the current process. Safe for this app because it has no
    /// editable user state outside transient logs.
    private func relaunchApp() {
        let url = Bundle.main.bundleURL
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        NSWorkspace.shared.openApplication(at: url, configuration: config) { _, _ in
            DispatchQueue.main.async {
                NSApp.terminate(nil)
            }
        }
    }
}
