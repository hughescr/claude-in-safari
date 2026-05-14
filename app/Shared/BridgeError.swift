import Foundation

/// Errors raised by the native bridges (`CGEventBridge`, `AppleScriptBridge`,
/// `PermissionsHelper`).
///
/// `errorCode` maps to the wire-level codes defined in
/// `src/errors/codes.ts` so that the dispatcher can surface a stable
/// `ToolResponseErr.error.code` to the extension / Claude Code without
/// re-encoding the failure mode at every layer.
public enum BridgeError: Error, Equatable, Sendable {
    /// macOS Accessibility (a.k.a. "Input Monitoring" for CGEvent purposes)
    /// has not been granted to this application. The user must grant it in
    /// System Settings > Privacy & Security > Accessibility.
    case accessibilityDenied

    /// Apple Events / Automation has not been granted for the named target
    /// bundle identifier (typically `com.apple.Safari`). The user must
    /// grant it in System Settings > Privacy & Security > Automation.
    ///
    /// `hint` is an optional override for the user-facing remediation
    /// string the dispatcher attaches as `data.hint`. Pass `nil` (the
    /// default-construction site) to fall back on the standard
    /// "open System Settings > Privacy & Security > Automation" message;
    /// pass a non-nil string for codes that need a different fix-up path
    /// (notably Safari's `1002`, which requires the user to toggle
    /// "Develop > Allow JavaScript from Apple Events" inside Safari rather
    /// than touching System Settings).
    case appleEventsDenied(bundleId: String, hint: String? = nil)

    /// `NSAppleScript` returned a non-nil error dictionary while compiling
    /// or executing the source. `code` is the `NSAppleScript.errorNumber`
    /// (or 0 if absent) and `message` is `NSAppleScript.errorMessage`.
    case appleScriptFailed(message: String, code: Int)

    /// A keyboard `pressKey` request named a key that has no mapping in
    /// our virtual-keycode table.
    case unsupportedKey(String)

    /// A bridge method received nonsensical input that could not be
    /// satisfied (e.g. negative dimensions, empty string where required).
    case invalidInput(String)

    /// Safari is not currently running, but the requested operation
    /// (CGEvent.postToPid input synthesis or a Safari-WebArea geometry
    /// query) requires it. Distinct from `accessibilityDenied` (which is
    /// about a TCC grant) and `appleEventsDenied` (Apple Events / Automation
    /// grant): this is purely a presence-of-process problem, recoverable by
    /// launching Safari. Mapped to `browser_unavailable` on the wire so the
    /// caller can distinguish from a permission denial.
    case safariNotRunning

    /// Safari IS running but has no windows visible to the AX API
    /// (typically all windows minimized to the dock, or AX has not yet
    /// indexed the newly-launched app). Distinct from `safariNotRunning`
    /// so user-facing remediation guidance can be specific: "open or
    /// restore a Safari window" rather than "launch Safari". Mapped to
    /// `browser_unavailable` on the wire so client retry semantics
    /// match (both are transient, recoverable-by-action states).
    case noActiveWindow

    /// Safari is running with windows present, but the AX hierarchy
    /// does not expose a `AXWebArea` element for input geometry
    /// resolution. Likely causes: window in the middle of a route
    /// transition; a non-content view (preferences) is frontmost; AX
    /// has not yet indexed the window's view tree after a recent
    /// resize. Distinct from `safariNotRunning`/`noActiveWindow` so
    /// remediation can be specific ("try resizing the window or
    /// switching tabs"). Mapped to `invariant_violation` on the wire
    /// — this is a structural mismatch between the requested
    /// operation and the live AX tree, not a permission or
    /// availability problem.
    case webAreaNotFound

    /// The Safari AX window matching the target tab is currently
    /// minimized to the dock. macOS silently ignores
    /// `AXUIElementSetAttributeValue(kAXMainAttribute, true)` writes
    /// on minimized windows, so the keystroke or click would route
    /// to whatever window already had focus. Surface this as a
    /// distinct user-actionable error rather than swallowing the
    /// failure. Mapped to `browser_unavailable` on the wire — the
    /// user can recover by unminimizing the window.
    case targetWindowMinimized

    /// The Safari AX window matching the target tab exists but cannot
    /// be made the key window. Most likely causes:
    ///   - the window is fullscreen in its own Space and not currently
    ///     visible on the active Space,
    ///   - the window lives on a different Mission Control Space than
    ///     the user is viewing.
    ///
    /// macOS silently ignores `kAXMainAttribute` writes in these
    /// states. We detect this by re-reading `kAXMainAttribute` after
    /// writing — if the value didn't take effect, the dispatcher
    /// surfaces this error rather than typing keystrokes into
    /// whatever window happens to be focused. Mapped to
    /// `browser_unavailable` so the wire-level retry semantics match
    /// the minimized case. The remediation hint asks the user to
    /// switch to the Space containing the target window.
    case targetWindowNotReachable

    /// Wire-level error code consumed by the dispatcher when building a
    /// `ToolResponseErr` envelope.
    public var errorCode: String {
        switch self {
        case .accessibilityDenied,
             .appleEventsDenied:
            return "permission_denied"
        case .appleScriptFailed:
            return "internal_error"
        case .unsupportedKey,
             .invalidInput:
            return "invalid_params"
        case .safariNotRunning,
             .noActiveWindow,
             .targetWindowMinimized,
             .targetWindowNotReachable:
            return "browser_unavailable"
        case .webAreaNotFound:
            return "invariant_violation"
        }
    }

    /// Human-readable, user-facing message. Stable enough to log; not a
    /// localized string.
    public var description: String {
        switch self {
        case .accessibilityDenied:
            return "Accessibility permission is required to synthesize keyboard or mouse input. " +
                "Grant access in System Settings > Privacy & Security > Accessibility."
        case .appleEventsDenied(let bundleId, let hint):
            if let hint = hint {
                return "Automation permission for \(bundleId) is required. \(hint)"
            }
            return "Automation permission for \(bundleId) is required. " +
                "Grant access in System Settings > Privacy & Security > Automation."
        case .appleScriptFailed(let message, let code):
            return "AppleScript execution failed (\(code)): \(message)"
        case .unsupportedKey(let name):
            return "Unsupported key: \(name)"
        case .invalidInput(let detail):
            return "Invalid input: \(detail)"
        case .safariNotRunning:
            return "Safari is not running. Launch Safari and try again."
        case .noActiveWindow:
            return "Safari is running but has no open windows. " +
                "Open a Safari window (Cmd-N) or restore a minimized one and try again."
        case .webAreaNotFound:
            return "Could not find an active web area in Safari. " +
                "Try resizing the window or switching tabs, then retry."
        case .targetWindowMinimized:
            return "The Safari window for this tab is minimized. " +
                "Unminimize it before using keyboard or mouse actions."
        case .targetWindowNotReachable:
            return "The Safari window for this tab cannot be made the key window. " +
                "It may be fullscreen in another Mission Control Space — " +
                "switch to that Space and try again."
        }
    }
}

extension BridgeError: LocalizedError {
    public var errorDescription: String? { description }
}
