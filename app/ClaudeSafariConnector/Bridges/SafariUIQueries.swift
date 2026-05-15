import AppKit
import Foundation

/// Looks up the running Safari process so the dispatcher can synthesize
/// CGEvents that target Safari directly via `CGEvent.postToPid` — without
/// bringing Safari to the foreground.
///
/// Why this matters: posting CGEvents with `event.post(tap: .cghidEventTap)`
/// delivers them to *whatever app currently owns keyboard focus*. When the
/// user is reading the terminal, that's the terminal — so a `computer.type`
/// tool call types into the terminal, not Safari. `CGEvent.postToPid` solves
/// this by addressing a specific process; Safari receives the events
/// regardless of foreground.
///
/// What we DO NOT do here: any Accessibility (`AX*`) calls.
///
/// A sandboxed macOS app — which this connector is — cannot use cross-app
/// Accessibility APIs even after the user grants Accessibility in System
/// Settings. `AXIsProcessTrusted()` may return `true` (a legacy artifact),
/// but `AXUIElementCopyAttributeValue(_:_:_:)` on another app silently
/// fails at the sandbox-IPC layer below TCC. Apple DTS has confirmed this
/// in multiple forum threads:
///
///   - https://developer.apple.com/forums/thread/794253
///   - https://developer.apple.com/forums/thread/805556
///
/// As a result, viewport-to-screen coordinate translation lives in the
/// JS resolve hop (which knows `window.screenX/Y`), and per-tab window
/// focus is handled via Apple Events (`AppleScriptBridge.setSafariWindowFront`).
/// Both routes are sandbox-compatible. See `docs/ENTITLEMENTS.md` for the
/// full rationale.
public enum SafariUIQueries {

    /// Test seam controlling `safariPid()`. The double-optional encodes
    /// a three-state semantics that a single optional cannot — we need
    /// "use the real answer" distinct from "force nil":
    ///
    /// - `.none` (the outer optional is nil; the default): no override
    ///   set, fall through and query `NSWorkspace` (production path).
    /// - `.some(.some(pid))`: force the override to `pid`, regardless of
    ///   whether Safari is actually running.
    /// - `.some(.none)`: force the override to "Safari not running" —
    ///   `safariPid()` returns nil even if Safari is currently up. This
    ///   is the only way a test can exercise the safari-not-running code
    ///   path on a developer machine where Safari is running for other
    ///   reasons (e.g. the developer's actual browser session).
    public static var safariPidOverride: pid_t??

    /// Returns Safari's PID if it's running, or nil if Safari is not
    /// running. Re-queries NSWorkspace on every call (O(running-procs) —
    /// cheap); a stale cached value after a Safari restart is exactly
    /// the bug we're trying to avoid.
    ///
    /// We deliberately do NOT launch Safari from here — that's the
    /// dispatcher's job, gated on `mailbox.isListening` and the cold-launch
    /// pre-check (see `ToolDispatcher.call`). This helper only answers
    /// "is Safari already running, and if so, what's its PID?".
    public static func safariPid() -> pid_t? {
        if let override = safariPidOverride { return override }

        let apps = NSWorkspace.shared.runningApplications.filter {
            $0.bundleIdentifier == "com.apple.Safari"
        }
        return apps.first?.processIdentifier
    }
}
