import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Tri-state result of an Apple-Events permission probe.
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
/// ### Apple Events probe strategy
///
/// We do NOT use `AEDeterminePermissionToAutomateTarget` to query or to
/// prompt. That API has unresolved hang bugs (Apple Feedback IDs FB8919870,
/// FB9030678, FB9126429, FB5345023 — all open since 2018) and, in a
/// sandboxed app, returns `procNotFound` (-600) for unknown-to-sandbox
/// bundle IDs before tccd is consulted at all — so even when the user
/// would grant access, no prompt ever appears. See `docs/ENTITLEMENTS.md`
/// for the full empirical analysis.
///
/// Instead, we adopt the practitioner-recommended "natural-trigger"
/// pattern: execute a minimal, side-effect-free AppleScript against the
/// target via `NSAppleScript.executeAndReturnError`. On first invocation,
/// TCC displays the system consent dialog. On subsequent invocations, the
/// stored decision is returned immediately. `executeProbeScript` inspects
/// the error number returned by AppleScript to translate the result into
/// `AppleEventsAuthStatus`.
///
/// Test seam: a static `accessibilityOverride` lets unit tests force a
/// known result without granting real Accessibility access to xctest.
public enum PermissionsHelper {

    // MARK: - Test seam

    /// When non-nil, `isAccessibilityGranted()` returns this value instead
    /// of querying the system. Tests set/clear this to drive the bridges
    /// through their permission-denied branches.
    public static var accessibilityOverride: Bool?

    // MARK: - Accessibility (CGEvent / Post Event access)

    /// True if the host process is currently allowed to POST synthetic
    /// input events to other applications. Reads `CGPreflightPostEventAccess()`
    /// (no system prompt).
    ///
    /// ### Why Post-Event access, NOT `AXIsProcessTrusted()`
    ///
    /// macOS surfaces TWO distinct privileges under the SAME System Settings
    /// pane (Privacy & Security → Accessibility):
    ///
    ///   1. **Full Accessibility** — the `AX*` framework for READING and
    ///      controlling other apps' UI trees. Requested via
    ///      `AXIsProcessTrustedWithOptions(prompt:true)`, queried via
    ///      `AXIsProcessTrusted()`. This is **BLOCKED by the App Sandbox**:
    ///      the prompt never fires and the app is NEVER added to the
    ///      Accessibility list (while Apple Events / Automation works fine).
    ///   2. **Post Event access** — the privilege to POST synthesized
    ///      `CGEvent`s to other apps. Queried via `CGPreflightPostEventAccess()`,
    ///      requested via `CGRequestPostEventAccess()` (which prompts AND adds
    ///      the app to the list). This **IS sandbox- and App-Store-compatible**
    ///      and lives in the same Accessibility pane (since macOS 10.15).
    ///
    /// This app is sandboxed and ONLY posts events (keyboard via `postToPid`,
    /// mouse via the HID tap); it never reads another app's AX tree. So it
    /// MUST use privilege (2).
    ///
    /// ⚠️ Do NOT reintroduce `AXIsProcessTrusted` /
    /// `AXIsProcessTrustedWithOptions` / `kAXTrustedCheckOptionPrompt` here.
    /// Under the sandbox they silently fail to prompt or list the app — the
    /// exact bug this code path was fixed (2026-06-02) to avoid. See
    /// `docs/ENTITLEMENTS.md §8`.
    public static func isAccessibilityGranted() -> Bool {
        if let override = accessibilityOverride {
            return override
        }
        return CGPreflightPostEventAccess()
    }

    /// Queries — and optionally requests — Post-Event access. Returns the
    /// current grant state.
    ///
    /// - `promptUser: true`  → `CGRequestPostEventAccess()`, which shows the
    ///   system prompt AND adds this app to the Accessibility list, then
    ///   returns the current grant.
    /// - `promptUser: false` → `CGPreflightPostEventAccess()`, a silent status
    ///   check with no dialog.
    ///
    /// Defaults to `promptUser: false` so accidental calls from tool paths
    /// never fire the system dialog mid-tool-call. UI flows that want to
    /// surface the prompt (e.g. the "Request Accessibility access" button
    /// in `PermissionsView`) pass `promptUser: true` explicitly.
    ///
    /// ⚠️ Do NOT reintroduce `AXIsProcessTrustedWithOptions` /
    /// `kAXTrustedCheckOptionPrompt` here. Those request FULL Accessibility,
    /// which the App Sandbox blocks (no prompt, app never listed). This app
    /// only POSTS events, so the Post-Event APIs are the correct,
    /// sandbox-compatible request. See `docs/ENTITLEMENTS.md §8`.
    @discardableResult
    public static func requestAccessibility(promptUser: Bool = false) -> Bool {
        if promptUser {
            return CGRequestPostEventAccess()
        }
        return CGPreflightPostEventAccess()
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

    /// Probes Apple Events permission to `bundleId` by executing a minimal,
    /// side-effect-free AppleScript. macOS displays the system consent
    /// prompt on first call (granted/denied is persisted by TCC). On
    /// subsequent calls, the same script returns immediately with the
    /// stored decision.
    ///
    /// This is the practitioner-recommended path for sandboxed apps
    /// post-Mojave; see `docs/ENTITLEMENTS.md` for the analysis of why
    /// `AEDeterminePermissionToAutomateTarget` is NOT a viable
    /// alternative (Apple Feedback IDs FB8919870, FB9030678, FB9126429,
    /// FB5345023).
    ///
    /// `promptUser` is honored implicitly: if no TCC entry exists yet,
    /// macOS shows the prompt regardless of any flag we could pass. The
    /// parameter is preserved so UI code can document its intent and so
    /// callers can short-circuit to a non-prompting path in the future
    /// without touching call sites.
    ///
    /// Runs on a background queue because `NSAppleScript.executeAndReturnError`
    /// is synchronous and may block on the consent dialog.
    public static func triggerAppleEventsPrompt(
        bundleId: String,
        promptUser: Bool = true
    ) async -> AppleEventsAuthStatus {
        _ = promptUser  // see doc comment: prompting is implicit on first call.
        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let result = executeProbeScript(bundleId: bundleId)
                continuation.resume(returning: result)
            }
        }
    }

    /// Synchronous status check via the same probe script.
    ///
    /// On a fresh install with no TCC decision recorded yet, this WILL
    /// trigger the consent prompt — the operating system's TCC layer
    /// makes no distinction between a "query" and a "use" once the
    /// AppleScript actually runs against the target. UI code that wants
    /// to query without potentially prompting should call
    /// `triggerAppleEventsPrompt` from an explicit user gesture instead.
    ///
    /// Returns:
    /// - `.granted` if the script executes successfully.
    /// - `.denied` if AppleScript reports `errAEEventNotPermitted` (-1743).
    /// - `.notDetermined` for any other error (target not running,
    ///   pending consent decision, etc.).
    public static func isAppleEventsGrantedFor(bundleId: String) -> AppleEventsAuthStatus {
        return executeProbeScript(bundleId: bundleId)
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

    /// Executes the minimal probe AppleScript against `bundleId` and maps
    /// the result/error to an `AppleEventsAuthStatus`.
    ///
    /// The script uses the target's localized application name — NOT its
    /// bundle identifier — because AppleScript's `tell application` block
    /// resolves by name. For our use case (Safari only) the mapping is
    /// hard-coded. When adding a new Apple-Events target, extend the
    /// switch below AND add the bundle ID to
    /// `com.apple.security.temporary-exception.apple-events` in the
    /// entitlements file (see `docs/ENTITLEMENTS.md`).
    ///
    /// ### Why the probe MUST be a real Apple Event
    ///
    /// The script body is `tell application "Safari" to count windows`.
    /// It MUST be a command that requires Safari to actually respond — NOT
    /// a static property lookup like `return its name`. A static lookup
    /// resolves against the AppleScript dictionary in memory without ever
    /// sending an Apple Event over the wire. TCC never sees such a request,
    /// so the consent prompt never fires and we return a false `.granted`
    /// result even though the user has never been asked.
    ///
    /// `count windows` is side-effect-free and forces real AE communication:
    /// - Granted + Safari running → returns the integer count.
    /// - Denied → `errAEEventNotPermitted (-1743)`.
    /// - Safari not running → launches it (acceptable for a probe), then
    ///   returns `0` (or the denial error if not yet permitted).
    ///
    /// Do NOT "simplify" this back to `return its name` or any other
    /// property that the AppleScript runtime can answer without contacting
    /// Safari. See `docs/ENTITLEMENTS.md §3.3` for the full analysis.
    static func executeProbeScript(bundleId: String) -> AppleEventsAuthStatus {
        let appName: String
        switch bundleId {
        case "com.apple.Safari":
            appName = "Safari"
        default:
            // Unknown target: refuse to construct an AppleScript with an
            // untrusted name. Callers should add a case here AND list the
            // bundle id in the temporary-exception.apple-events array.
            return .notDetermined
        }
        let source = "tell application \"\(appName)\" to count windows"

        var errorInfo: NSDictionary?
        let script = NSAppleScript(source: source)
        let result = script?.executeAndReturnError(&errorInfo)

        if let error = errorInfo {
            let code = (error[NSAppleScript.errorNumber] as? Int) ?? 0
            if code == -1_743 || code == Int(errAEEventNotPermitted) {
                return .denied
            }
            // Other error codes (procNotFound when target not running and
            // the launch failed, -1744 pending-consent, syntax errors, …)
            // are reported as "not yet decided" rather than denied so the
            // UI flow can offer a retry.
            return .notDetermined
        }
        if result != nil {
            return .granted
        }
        return .notDetermined
    }
}
