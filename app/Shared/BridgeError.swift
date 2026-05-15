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
    ///
    /// Note: this grant is required to POST CGEvents. It does NOT enable
    /// cross-app Accessibility *reads* — sandboxed apps can't perform
    /// `AXUIElementCopyAttributeValue` on another app regardless of this
    /// grant. See `docs/ENTITLEMENTS.md` for the sandbox-vs-AX distinction.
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
    /// (CGEvent.postToPid input synthesis or a Safari-window query)
    /// requires it. Distinct from `accessibilityDenied` (which is
    /// about a TCC grant) and `appleEventsDenied` (Apple Events / Automation
    /// grant): this is purely a presence-of-process problem, recoverable by
    /// launching Safari. Mapped to `browser_unavailable` on the wire so the
    /// caller can distinguish from a permission denial.
    case safariNotRunning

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
        case .safariNotRunning:
            return "browser_unavailable"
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
        }
    }
}

extension BridgeError: LocalizedError {
    public var errorDescription: String? { description }
}
