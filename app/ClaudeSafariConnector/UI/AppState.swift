import AppKit
import Combine
import Foundation
import os.log
import SafariServices
import ServiceManagement
import SwiftUI

/// The tabs available in the main window. Defined here so `AppState` can own
/// the selected-tab state, making it driveable from outside the SwiftUI view
/// hierarchy (e.g. from a deep-link URL handler in `AppDelegate`).
enum Tab: Hashable {
    case status, permissions, logs, settings
}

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

    /// The currently-selected tab. Writable from outside the view hierarchy so
    /// the deep-link URL handler in `AppDelegate` can drive navigation.
    @Published var selectedTab: Tab = .status

    @Published var safariRunning: Bool = false
    @Published var appGroupAvailable: Bool = false
    @Published var appGroupContainerPath: String = ""

    @Published var accessibilityGranted: Bool = false
    @Published var appleEventsStatus: AppleEventsAuthStatus = .notDetermined

    /// Registration status of the SMAppService background helper (the launchd
    /// agent that re-homes Safari TCC attribution to this app — see
    /// `WorkerService` / docs/TCC_RESPONSIBILITY.md §4). `.enabled` means the
    /// agent is registered AND approved in Login Items.
    @Published var backgroundHelperStatus: SMAppService.Status = .notRegistered

    /// Reachability of the Safari extension, probed via
    /// `SFSafariApplication.getActiveTab`. `nil` = not yet probed,
    /// `true` = reachable, `false` = not reachable / disabled.
    @Published var extensionReachable: Bool? = nil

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

    /// "Connected" means: app group OK + at least one Claude install has
    /// our MCP server registered (registration status is the only
    /// signal that's reliable inside App Sandbox — `fileExists` on the
    /// user's real `~/.claude.json` returns false even when the file is
    /// there, because the sandbox blocks the read). The actual
    /// MCP-stdio plumbing is between Claude Code and a fresh process;
    /// we can't observe that from the UI process.
    var isConnected: Bool {
        appGroupAvailable && registrationStatuses.values.contains(where: {
            $0 == .alreadyInstalledHere
        })
    }

    /// True when at least one Claude install has our MCP server registered.
    var isRegistered: Bool {
        registrationStatuses.values.contains(where: { $0 == .alreadyInstalledHere })
    }

    /// True when all four prerequisites for a working setup are met:
    /// registered, Accessibility granted, Apple Events granted, extension reachable.
    /// Used by StatusView to surface an explicit "you're done" anchor.
    var isFullyOnboarded: Bool {
        isRegistered
            && accessibilityGranted
            && appleEventsStatus == .granted
            && extensionReachable == true
            && backgroundHelperStatus == .enabled
    }

    var headlineStatus: String {
        return isConnected ? "Status: Connected to Claude" : "Status: Not connected"
    }

    // MARK: Lifecycle

    private var workspaceObservers: [NSObjectProtocol] = []
    private var deepLinkObserver: NSObjectProtocol?

    init() {
        refreshAll()
        observeSafariLifecycle()
        observeDeepLinks()
    }

    deinit {
        for token in workspaceObservers {
            NSWorkspace.shared.notificationCenter.removeObserver(token)
        }
        if let token = deepLinkObserver {
            NotificationCenter.default.removeObserver(token)
        }
    }

    // MARK: Refresh

    /// Pull every status from the system. Cheap (no network, no panels) — the
    /// views can call this on appear and from a "Refresh" button.
    func refreshAll() {
        refreshSafariRunning()
        refreshAppGroup()
        refreshPermissions()
        refreshBackgroundHelper()
        Task { await refreshInstalls() }
        Task { await refreshRegistrationStatus() }
        Task { await probeExtensionReachability() }
    }

    /// Read the SMAppService background-helper status live from launchd.
    /// Non-notifying (like the permission grants), so it's pulled on every
    /// `refreshAll()` and after `registerBackgroundHelper()`.
    ///
    /// STATUS-ONLY — never registers. The shim (`runShim()` →
    /// `WorkerService.ensureRegistered()`) is the sole registrar; the UI just
    /// displays whatever launchd reports. This keeps onboarding from racing the
    /// shim to register the worker.
    ///
    /// Off the main thread (#41 fix A): `SMAppService.agent(plistName:).status`
    /// is a synchronous launchd round-trip. Run on launch (`init` → `refreshAll`),
    /// on the main actor, it blocks the window's first draw and can wedge the
    /// process so Cmd-Q is ignored. `AppState` is `@MainActor`, so a bare `Task {}`
    /// would inherit the main actor and NOT move off it — we must use
    /// `Task.detached` to escape the actor, read `.status` on a utility queue,
    /// then hop back to `@MainActor` to publish. The `@Published`
    /// `.notRegistered` default is the correct pre-resolution value; the window
    /// draws immediately and self-corrects within a frame.
    ///
    /// Skipped under XCTest: the test host launches the unregistered,
    /// ad-hoc-signed `${TMPDIR}` app bundle through this same UI path, and
    /// `SMAppService.agent(plistName:).status` blocks/EINVALs (error 22) on a
    /// bundle launchd has never seen — which wedges the XCTest host before it
    /// can connect (`hung before establishing connection`). Production launches
    /// are always the installed, registered bundle, so the live query is fine
    /// there; only the harness needs the guard (see
    /// `AppConstants.isRunningUnderXCTest`). Leaves `backgroundHelperStatus` at
    /// its `.notRegistered` default, which is correct for the test bundle.
    func refreshBackgroundHelper() {
        guard !AppConstants.isRunningUnderXCTest else { return }
        Task.detached(priority: .utility) {
            let status = WorkerService.service().status
            await MainActor.run { [weak self] in
                self?.backgroundHelperStatus = status
            }
        }
    }

    /// Idempotently register the background helper (and open Login Items on
    /// `.requiresApproval`), then refresh the displayed status. Converges on
    /// the SAME `WorkerService.ensureRegistered()` the shim uses, so the UI is
    /// never the sole registrant.
    ///
    /// Off the main thread (mirrors `refreshBackgroundHelper`):
    /// `WorkerService.ensureRegistered()` is a synchronous launchd round-trip
    /// (`smd`), which can briefly beachball the UI when the user clicks the
    /// button. `AppState` is `@MainActor`, so a bare `Task {}` would inherit the
    /// main actor; we must use `Task.detached` to escape it, run the register on
    /// a utility queue, then hop back to `@MainActor` to publish the status.
    ///
    /// NOTE: the `.enabled` branch of `ensureRegistered()` is a pure no-op (it
    /// does NOT unregister+register — the earlier "B2 re-home" comment here was
    /// wrong). The approval-preserving `unregister()`+`register()` re-submit
    /// lives in `WorkerService.healWedgedJob`, driven only from the shim when the
    /// post-sleep enabled-but-unloaded wedge is detected, not from this UI path.
    func registerBackgroundHelper() {
        Task.detached(priority: .utility) {
            let status = WorkerService.ensureRegistered()
            await MainActor.run { [weak self] in
                self?.backgroundHelperStatus = status
                LogStore.shared.info(
                    "Background helper registration: \(WorkerService.describe(status))",
                    category: "Permissions"
                )
            }
        }
    }

    /// Open System Settings → General → Login Items so the user can toggle
    /// "Allow in Background" for the helper.
    func openLoginItemsSettings() {
        SMAppService.openSystemSettingsLoginItems()
    }

    /// Probe whether the Safari extension is currently enabled and reachable.
    ///
    /// Sends a lightweight "probe" dispatch to the extension bundle identifier.
    /// If the extension is not enabled in Safari's Extensions settings,
    /// `dispatchMessage` returns an error immediately (NSError code 1 / 2 in
    /// SFExtensionErrorDomain). If the extension is enabled (even if Safari
    /// is not running), the call either succeeds or fails with a different
    /// error — in both cases we treat the extension as reachable to avoid
    /// false-positive banners.
    ///
    /// Uses the `"csc:probe"` message name (unknown messages are silently
    /// dropped by the extension's background page, so there are no side
    /// effects).
    ///
    /// Always sets `extensionReachable` — callers should reset to `nil`
    /// only when the probe is genuinely unknown (e.g. before first refresh).
    func probeExtensionReachability() async {
        await withCheckedContinuation { continuation in
            SFSafariApplication.dispatchMessage(
                withName: "csc:probe",
                toExtensionWithIdentifier: AppConstants.extensionBundleId,
                userInfo: nil
            ) { error in
                Task { @MainActor [weak self] in
                    guard let self else { continuation.resume(); return }
                    if let nsErr = error as NSError?, nsErr.code == 1 {
                        // Error code 1 is the canonical "extension not found /
                        // not enabled" sentinel from Safari. Show the banner.
                        self.extensionReachable = false
                    } else {
                        // No error means the extension received the message.
                        // Any other error (e.g. Safari not running, timed out,
                        // etc.) is ambiguous — don't show a false-positive
                        // banner; treat as reachable.
                        self.extensionReachable = true
                    }
                    continuation.resume()
                }
            }
        }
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
        // Intentionally NOT auto-probing Apple Events status on refresh.
        // The natural-trigger probe (`executeProbeScript`) runs an
        // AppleScript against Safari, which on a fresh install would
        // launch Safari and pop the consent dialog every time the UI
        // refreshes (init, view-appear, etc.). The user's explicit
        // gesture (`requestAppleEventsAccess`) is the only path that
        // touches `appleEventsStatus`. See `docs/ENTITLEMENTS.md`.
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

    // MARK: Deep-link observer

    /// Subscribe to `deepLinkTabRequested` notifications posted by
    /// `AppDelegate` when a `claude-safari-connector://` URL is opened.
    private func observeDeepLinks() {
        deepLinkObserver = NotificationCenter.default.addObserver(
            forName: .deepLinkTabRequested,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let box = note.object as? TabBox else { return }
            Task { @MainActor in self?.selectedTab = box.tab }
        }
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
    ///
    /// The grant we need is **Post Event access** (`CGRequestPostEventAccess()`),
    /// NOT full Accessibility (`AXIsProcessTrusted*`). Both live in the same
    /// System Settings pane (Privacy & Security → Accessibility), but only
    /// Post-Event access is sandbox- and App-Store-compatible — this app only
    /// POSTS synthetic CGEvents and never reads another app's AX tree.
    /// `CGRequestPostEventAccess()` reliably shows the system prompt AND adds
    /// this sandboxed app to the Accessibility list, then returns the current
    /// grant state. (The old `AXIsProcessTrustedWithOptions` path was the bug:
    /// under the sandbox its prompt never fired and the app was never listed.)
    ///
    /// We still ALSO open the Accessibility pane as a helpful fallback, so a
    /// user who has already been prompted (or who wants to toggle the grant)
    /// has an obvious next step. This mirrors the Apple Events button.
    func requestAccessibilityAccess() {
        if PermissionsHelper.isAccessibilityGranted() {
            // Already granted (CGPreflightPostEventAccess reports real state);
            // just refresh.
            refreshPermissions()
            return
        }
        // `CGRequestPostEventAccess()` (via promptUser: true) shows the system
        // prompt and adds this app to the Accessibility list. We also open the
        // Privacy & Security > Accessibility pane as a fallback so a user who
        // dismissed the prompt — or who needs to re-toggle the grant — still
        // has a visible next step. If the prompt is shown, Settings opens
        // behind it; Cmd-Tab reaches either window.
        _ = PermissionsHelper.requestAccessibility(promptUser: true)
        _ = PermissionsHelper.openAccessibilitySettings()
        refreshPermissions()
        LogStore.shared.info("Requested Accessibility (Post Event) access", category: "Permissions")
    }

    /// Trigger the macOS Apple Events consent prompt for Safari.
    ///
    /// Uses the natural-trigger pattern via
    /// `PermissionsHelper.triggerAppleEventsPrompt`: a minimal AppleScript
    /// runs against Safari, which prompts the user on first call and
    /// returns the persisted decision on subsequent calls.
    ///
    /// If the probe returns `.denied` or `.notDetermined`, we open
    /// System Settings → Privacy & Security → Automation as a fallback
    /// so the user always has a visible next step (mirrors the
    /// Accessibility button's fallback). On macOS the system prompt
    /// only ever appears once per (app, target) pair; for anything
    /// beyond that, the Settings pane is the only path. See
    /// `docs/ENTITLEMENTS.md`.
    func requestAppleEventsAccess() {
        Task { [weak self] in
            let status = await PermissionsHelper.triggerAppleEventsPrompt(
                bundleId: "com.apple.Safari",
                promptUser: true
            )
            await MainActor.run {
                guard let self else { return }
                self.appleEventsStatus = status
                LogStore.shared.info(
                    "Requested Apple Events access for Safari (status: \(status))",
                    category: "Permissions"
                )
                if status != .granted {
                    _ = PermissionsHelper.openAppleEventsSettings()
                }
            }
        }
    }

    /// Wipe all UserDefaults this app owns. Used by SettingsView's Reset button.
    func resetSettings() {
        FirstLaunchManager.shared.resetUserDefaults()
        LogStore.shared.info("Settings reset to defaults", category: "Settings")
    }
}
