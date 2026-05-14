import AppKit
import ApplicationServices
import Foundation
import os.log

/// Tri-state result of `AEDeterminePermissionToAutomateTarget`.
public enum AppleEventsAuthStatus: Equatable, Sendable {
    /// The user has explicitly granted automation for the target.
    case granted
    /// The user has explicitly denied automation for the target.
    case denied
    /// The system has not yet asked the user (no entry in the TCC DB).
    case notDetermined
}

/// Static façade for permission queries the native bridges depend on.
///
/// Each bridge operation is gated on either Accessibility (CGEvent) or
/// Apple Events / Automation (NSAppleScript). The helpers here expose the
/// minimum surface needed by the dispatcher: query state, request a system
/// prompt (synchronously, but optionally suppressed), and deep-link into
/// the relevant System Settings pane when the user must grant access by
/// hand (e.g. after a previous deny).
///
/// Test seam: a static `accessibilityOverride` lets unit tests force a
/// known result without granting real Accessibility access to xctest.
public enum PermissionsHelper {

    // MARK: - Diagnostics

    private static let logger = Logger(
        subsystem: "com.rungie.claude-in-safari",
        category: "PermissionsHelper"
    )

    // MARK: - Test seam

    /// When non-nil, `isAccessibilityGranted()` returns this value instead
    /// of querying `AXIsProcessTrusted()`. Tests set/clear this to drive
    /// the bridges through their permission-denied branches.
    public static var accessibilityOverride: Bool?

    // MARK: - Accessibility (CGEvent)

    /// True if the host process is currently trusted to post synthetic
    /// input events. Reads `AXIsProcessTrusted()` (no system prompt).
    public static func isAccessibilityGranted() -> Bool {
        if let override = accessibilityOverride {
            return override
        }
        return AXIsProcessTrusted()
    }

    /// Calls `AXIsProcessTrustedWithOptions` so the OS may show its
    /// permission prompt. Returns the current state.
    ///
    /// Defaults to `promptUser: false` so accidental calls from tool paths
    /// never fire the system dialog mid-tool-call. UI flows that want to
    /// surface the prompt (e.g. the "Request Accessibility access" button
    /// in `PermissionsView`) pass `promptUser: true` explicitly.
    @discardableResult
    public static func requestAccessibility(promptUser: Bool = false) -> Bool {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        let options = [key: promptUser] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    /// Opens System Settings on the Privacy & Security > Accessibility
    /// pane. Best-effort: if the URL fails to resolve, returns false.
    @discardableResult
    public static func openAccessibilitySettings() -> Bool {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") else {
            return false
        }
        return NSWorkspace.shared.open(url)
    }

    // MARK: - Apple Events (NSAppleScript)

    /// Determines whether this process can send Apple Events to `bundleId`.
    ///
    /// Wraps `AEDeterminePermissionToAutomateTarget` with `askUserIfNeeded`
    /// false so this is a pure query. Use `requestAppleEventsFor` to
    /// actively prompt.
    public static func isAppleEventsGrantedFor(bundleId: String) -> AppleEventsAuthStatus {
        return determine(bundleId: bundleId, askUserIfNeeded: false)
    }

    /// Asks the system to determine (and optionally prompt) for permission
    /// to automate `bundleId`.
    ///
    /// `AEDeterminePermissionToAutomateTarget` is synchronous and may
    /// block on a UI prompt; we run it on a background queue so callers
    /// can `await` without blocking the main actor.
    ///
    /// Defaults to `promptUser: false` so accidental calls from tool paths
    /// never fire the system dialog mid-tool-call. UI flows that want to
    /// surface the prompt (e.g. the "Request Apple Events access" button
    /// in `PermissionsView`) pass `promptUser: true` explicitly.
    public static func requestAppleEventsFor(
        bundleId: String,
        promptUser: Bool = false
    ) async -> AppleEventsAuthStatus {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let status = determine(bundleId: bundleId, askUserIfNeeded: promptUser)
                continuation.resume(returning: status)
            }
        }
    }

    /// Opens System Settings on the Privacy & Security > Automation pane.
    @discardableResult
    public static func openAppleEventsSettings() -> Bool {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation") else {
            return false
        }
        return NSWorkspace.shared.open(url)
    }

    // MARK: - Internals

    private static func determine(bundleId: String, askUserIfNeeded: Bool) -> AppleEventsAuthStatus {
        // Build an AEAddressDesc targeting the bundle id by application.
        var targetDesc = AEAddressDesc()
        let cfBundleIdData = bundleId.data(using: .utf8) ?? Data()
        let createStatus: OSStatus = cfBundleIdData.withUnsafeBytes { raw in
            guard let baseAddress = raw.baseAddress else { return OSStatus(errAEDescNotFound) }
            return OSStatus(
                AECreateDesc(
                    DescType(typeApplicationBundleID),
                    baseAddress,
                    cfBundleIdData.count,
                    &targetDesc
                )
            )
        }
        logger.info("[CSC-AE-DIAG] AECreateDesc(bundleId=\(bundleId, privacy: .public)) returned createStatus=\(createStatus, privacy: .public)")
        LogStore.shared.info(
            "[CSC-AE-DIAG] AECreateDesc(bundleId=\(bundleId)) returned createStatus=\(createStatus)",
            category: "PermissionsHelper"
        )
        guard createStatus == noErr else {
            return .notDetermined
        }
        defer { AEDisposeDesc(&targetDesc) }

        let status = AEDeterminePermissionToAutomateTarget(
            &targetDesc,
            DescType(typeWildCard),
            DescType(typeWildCard),
            askUserIfNeeded
        )
        logger.info("[CSC-AE-DIAG] AEDeterminePermissionToAutomateTarget(bundleId=\(bundleId, privacy: .public), askUserIfNeeded=\(askUserIfNeeded, privacy: .public)) returned status=\(status, privacy: .public)")
        LogStore.shared.info(
            "[CSC-AE-DIAG] AEDeterminePermissionToAutomateTarget(bundleId=\(bundleId), askUserIfNeeded=\(askUserIfNeeded)) returned status=\(status)",
            category: "PermissionsHelper"
        )

        switch status {
        case noErr:
            return .granted
        case OSStatus(errAEEventNotPermitted):
            return .denied
        case OSStatus(procNotFound):
            // Target app isn't running — TCC can't decide yet.
            return .notDetermined
        case -1_744:
            // errAEEventWouldRequireUserConsent — user has not yet decided.
            return .notDetermined
        default:
            return .denied
        }
    }
}
