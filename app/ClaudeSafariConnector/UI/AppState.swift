import AppKit
import Combine
import Foundation
import SwiftUI

/// Cross-tab observable state for the SwiftUI UI.
///
/// We keep this purposefully small in v1: the .app's process is sandboxed and
/// the live MCP-server is a *separate* invocation of the same binary spawned
/// by Claude Code. The UI process can't directly query "is the daemon
/// running?" — instead we surface:
///   - Whether Safari is currently running (NSWorkspace).
///   - Whether the App Group container exists (it should, if the .app is
///     installed correctly with its entitlement).
///   - Whether known Claude config files were detected.
///   - Permission grant status (Accessibility / Apple Events).
///
/// The "is the .appex talking to the daemon" status is a future enhancement
/// — it would require a separate XPC channel back from the daemon to the UI,
/// which is beyond this phase.
@MainActor
final class AppState: ObservableObject {

    // MARK: Published state (what the views observe)

    @Published var safariRunning: Bool = false
    @Published var appGroupAvailable: Bool = false
    @Published var appGroupContainerPath: String = ""

    @Published var accessibilityGranted: Bool = false
    @Published var appleEventsStatus: AppleEventsAuthStatus = .notDetermined

    @Published var claudeInstalls: [ClaudeInstall] = []

    /// Per-install registration state, keyed by `ClaudeInstall.Kind`.
    /// Defaults to `.notInstalled` until `refreshRegistrationStatus()`
    /// runs (and stays `.notInstalled` for any install where we don't
    /// yet have a security-scoped bookmark — see
    /// `FirstLaunchManager.detectExistingRegistration` for why).
    ///
    /// We use a dictionary rather than per-install `@Published`
    /// properties so adding a new `ClaudeInstall.Kind` doesn't require
    /// a parallel field on AppState.
    @Published var registrationStatuses: [ClaudeInstall.Kind: RegistrationStatus] = [:]

    /// Last result from a registration attempt — surfaced in the UI as a
    /// transient banner / sheet.
    @Published var lastRegistrationResult: RegistrationResult?

    // MARK: Derived state

    /// "Connected" means: app group OK + Claude config detected. The actual
    /// MCP-stdio plumbing is between Claude Code and a fresh process; we
    /// can't observe that from the UI process.
    var isConnected: Bool {
        appGroupAvailable && claudeInstalls.contains(where: { $0.installed })
    }

    var headlineStatus: String {
        return isConnected ? "Status: Connected to Claude" : "Status: Not connected"
    }

    // MARK: Lifecycle

    private var workspaceObservers: [NSObjectProtocol] = []

    init() {
        refreshAll()
        observeSafariLifecycle()
    }

    deinit {
        for token in workspaceObservers {
            NSWorkspace.shared.notificationCenter.removeObserver(token)
        }
    }

    // MARK: Refresh

    /// Pull every status from the system. Cheap (no network, no panels) — the
    /// views can call this on appear and from a "Refresh" button.
    func refreshAll() {
        refreshSafariRunning()
        refreshAppGroup()
        refreshPermissions()
        Task { await refreshInstalls() }
        Task { await refreshRegistrationStatus() }
    }

    func refreshSafariRunning() {
        let isRunning = NSWorkspace.shared.runningApplications
            .contains { $0.bundleIdentifier == "com.apple.Safari" }
        safariRunning = isRunning
    }

    func refreshAppGroup() {
        if let url = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: AppConstants.appGroupId
        ) {
            appGroupAvailable = true
            appGroupContainerPath = url.path
        } else {
            appGroupAvailable = false
            appGroupContainerPath = "(unavailable)"
        }
    }

    func refreshPermissions() {
        accessibilityGranted = PermissionsHelper.isAccessibilityGranted()
        appleEventsStatus = PermissionsHelper.isAppleEventsGrantedFor(bundleId: "com.apple.Safari")
    }

    func refreshInstalls() async {
        let installs = await FirstLaunchManager.shared.detectClaudeInstalls()
        await MainActor.run {
            self.claudeInstalls = installs
        }
    }

    /// Read each known Claude config (when we already have a saved
    /// security-scoped bookmark for it) and update
    /// `registrationStatuses` with what we find. No NSOpenPanel — see
    /// `FirstLaunchManager.detectExistingRegistration` for the sandbox
    /// contract.
    ///
    /// Cheap to call on every `refreshAll()`: it's bounded by the
    /// number of `ClaudeInstall.Kind` cases (currently 2) and each
    /// call short-circuits to `.notInstalled` when no bookmark is
    /// saved.
    func refreshRegistrationStatus() async {
        // Use the canonical install list from `standardInstalls()`
        // rather than `claudeInstalls` — detection works the same
        // whether or not the file currently exists, and we don't want
        // to race with `refreshInstalls`.
        let installs = FirstLaunchManager.shared.standardInstalls()
        var fresh: [ClaudeInstall.Kind: RegistrationStatus] = [:]
        for install in installs {
            fresh[install.kind] = await FirstLaunchManager.shared
                .detectExistingRegistration(for: install)
        }
        await MainActor.run {
            self.registrationStatuses = fresh
        }
    }

    // MARK: Safari lifecycle observers

    private func observeSafariLifecycle() {
        // The notification closures are `@Sendable`, so we hop back onto the
        // main actor before mutating `@Published` state. We capture `self`
        // weakly to avoid retain cycles between AppState and the workspace
        // notification center.
        let center = NSWorkspace.shared.notificationCenter
        let queue = OperationQueue.main
        let launchToken = center.addObserver(
            forName: NSWorkspace.didLaunchApplicationNotification,
            object: nil,
            queue: queue
        ) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.bundleIdentifier == "com.apple.Safari" else { return }
            Task { @MainActor in self?.safariRunning = true }
        }
        let terminateToken = center.addObserver(
            forName: NSWorkspace.didTerminateApplicationNotification,
            object: nil,
            queue: queue
        ) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.bundleIdentifier == "com.apple.Safari" else { return }
            Task { @MainActor in self?.safariRunning = false }
        }
        workspaceObservers = [launchToken, terminateToken]
    }

    // MARK: Actions wired to views

    /// Open Safari. Doesn't wait for any handshake — that's MCP-server
    /// territory; the UI process just brings the browser to the foreground.
    func openSafari() {
        let url = URL(fileURLWithPath: "/Applications/Safari.app")
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        NSWorkspace.shared.openApplication(at: url, configuration: cfg) { [weak self] _, error in
            if let error {
                LogStore.shared.error("Failed to open Safari: \(error.localizedDescription)", category: "UI")
            } else {
                LogStore.shared.info("Opened Safari", category: "UI")
                Task { @MainActor in self?.refreshSafariRunning() }
            }
        }
    }

    /// Trigger the first-launch wizard for the given install.
    func registerWithClaude(_ install: ClaudeInstall) async {
        LogStore.shared.info(
            "Registering MCP server with \(install.kind.displayName) at \(install.configPath.path)",
            category: "FirstLaunch"
        )
        let result = await FirstLaunchManager.shared.registerMcpServer(for: install)
        switch result {
        case .wroteConfig(let path):
            LogStore.shared.info("Wrote config to \(path.path)", category: "FirstLaunch")
        case .copiedCommandToClipboard(let cmd):
            LogStore.shared.info("Copied fallback command to clipboard: \(cmd)", category: "FirstLaunch")
        case .cancelled:
            LogStore.shared.info("Registration cancelled by user", category: "FirstLaunch")
        case .failed(let err):
            LogStore.shared.error("Registration failed: \(err.localizedDescription)", category: "FirstLaunch")
        }
        lastRegistrationResult = result
        await refreshInstalls()
        // After a successful write the saved bookmark either already
        // existed or was just persisted by `registerMcpServer`, so a
        // subsequent detection will see the entry and surface it as
        // `.alreadyInstalledHere`. Refresh so the UI updates without
        // requiring the user to relaunch.
        await refreshRegistrationStatus()
    }

    /// Open System Settings → Accessibility.
    func openAccessibilitySettings() {
        _ = PermissionsHelper.openAccessibilitySettings()
    }

    /// Open System Settings → Automation.
    func openAppleEventsSettings() {
        _ = PermissionsHelper.openAppleEventsSettings()
    }

    /// Trigger the macOS Accessibility prompt and refresh the displayed
    /// status. The OS may show a dialog inviting the user into the
    /// Accessibility pane; the result we read back here is the *current*
    /// trust state (still likely false until they grant + relaunch),
    /// hence the explicit refresh.
    func requestAccessibilityAccess() {
        _ = PermissionsHelper.requestAccessibility(promptUser: true)
        refreshPermissions()
        LogStore.shared.info("Requested Accessibility access", category: "Permissions")
    }

    /// Trigger the macOS Apple Events prompt for Safari. Wraps the async
    /// `requestAppleEventsFor` and refreshes the displayed status when
    /// the user has dismissed the dialog.
    func requestAppleEventsAccess() {
        Task { [weak self] in
            let status = await PermissionsHelper.requestAppleEventsFor(
                bundleId: "com.apple.Safari",
                promptUser: true
            )
            await MainActor.run {
                guard let self else { return }
                self.appleEventsStatus = status
                self.refreshPermissions()
                LogStore.shared.info(
                    "Requested Apple Events access for Safari (status: \(status))",
                    category: "Permissions"
                )
            }
        }
    }

    /// Wipe all UserDefaults this app owns. Used by SettingsView's Reset button.
    func resetSettings() {
        FirstLaunchManager.shared.resetUserDefaults()
        LogStore.shared.info("Settings reset to defaults", category: "Settings")
    }
}
