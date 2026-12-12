import AppKit
import CoreGraphics
import Foundation
import os.log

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
/// Accessibility APIs (the `AX*` read/control framework) even after the user
/// grants Accessibility in System Settings: `AXUIElementCopyAttributeValue(_:_:_:)`
/// on another app silently fails at the sandbox-IPC layer below TCC. (Note this
/// is distinct from Post-Event access — `CGPreflightPostEventAccess()` — which
/// this app DOES use to gate event posting; see `PermissionsHelper`.) Apple DTS
/// has confirmed the AX-read limitation in multiple forum threads:
///
///   - https://developer.apple.com/forums/thread/794253
///   - https://developer.apple.com/forums/thread/805556
///
/// As a result, viewport-to-screen coordinate translation lives in the
/// JS resolve hop (which knows `window.screenX/Y`), and per-tab window
/// focus is handled via Apple Events (`AppleScriptBridge.setSafariWindowFront`).
/// Both routes are sandbox-compatible. See `docs/ENTITLEMENTS.md` for the
/// full rationale.
///
/// ### Frontmost detection: CGWindowList, not NSWorkspace
///
/// `isSafariFrontmost()` deliberately uses `CGWindowListCopyWindowInfo`
/// (window metadata: owner PID + layer) rather than
/// `NSWorkspace.shared.frontmostApplication`. `NSWorkspace.frontmostApplication`
/// is unreliable from a sessionless MCP stdio subprocess (a faceless process
/// without a proper Aqua/window-server session) — it returns stale or wrong
/// data in that context, causing the gate to always report Safari as not
/// frontmost even when it is. `CGWindowListCopyWindowInfo` is a window-server
/// syscall that consults live window-server state and is session-independent.
///
/// Reading only window owner-PID and layer metadata does NOT require the
/// Screen Recording TCC grant (only window titles and image content do),
/// so no new entitlement is introduced.
public enum SafariUIQueries {

    private static let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                       category: "SafariUIQueries")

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

    /// Test seam controlling `isSafariFrontmost()`.
    ///
    /// - `.none` (default): no override; the real CGWindowList check runs.
    /// - `.some(true)`: force "Safari is frontmost".
    /// - `.some(false)`: force "Safari is NOT frontmost".
    public static var safariFrontmostOverride: Bool?

    /// Returns `true` iff Safari is the frontmost application.
    ///
    /// Uses `CGWindowListCopyWindowInfo` (window-server metadata: owner PID
    /// + layer) rather than `NSWorkspace.shared.frontmostApplication`.
    /// `NSWorkspace.frontmostApplication` is unreliable from the MCP server's
    /// stdio-subprocess context (a faceless process without an Aqua session);
    /// it returns stale or wrong data, so the gate would always miss.
    /// `CGWindowListCopyWindowInfo` consults live window-server state and is
    /// session-independent.
    ///
    /// Algorithm: the window list is ordered front-to-back. Skip entries at
    /// non-zero `kCGWindowLayer` (menubar, Dock, screensaver, overlays).
    /// The FIRST layer-0 window's `kCGWindowOwnerPID` is the frontmost regular
    /// application's PID. Compare against Safari's PID.
    ///
    /// No Apple Events, no Accessibility, no Screen Recording grant needed —
    /// reading owner PID and layer metadata is publicly available via the
    /// window-server IPC.
    public static func isSafariFrontmost() -> Bool {
        if let override = safariFrontmostOverride { return override }

        guard let safariPid = safariPid() else {
            logger.debug("isSafariFrontmost: Safari not running → false")
            return false
        }

        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let windowList = CGWindowListCopyWindowInfo(options, kCGNullWindowID)
                as? [[String: Any]] else {
            logger.debug("isSafariFrontmost: CGWindowListCopyWindowInfo returned nil → false")
            return false
        }

        for window in windowList {
            guard let layer = window[kCGWindowLayer as String] as? Int,
                  layer == 0 else { continue }
            guard let ownerPid = window[kCGWindowOwnerPID as String] as? pid_t else { continue }
            let result = ownerPid == safariPid
            logger.debug("isSafariFrontmost: frontmost layer-0 ownerPID=\(ownerPid, privacy: .public) safariPID=\(safariPid, privacy: .public) → \(result, privacy: .public)")
            return result
        }

        logger.debug("isSafariFrontmost: no layer-0 window found → false")
        return false
    }

    /// Returns Safari's PID if it's running, or nil if Safari is not
    /// running. Reads `RunningApplicationProbe.safari` on every call: the
    /// running-application list (a Safari restart shows at once), confirmed
    /// against the kernel (the Safari pid seen last, else the process table)
    /// when the list leaves Safari out for a moment.
    ///
    /// We deliberately do NOT launch Safari from here — that's the
    /// dispatcher's job, gated on `mailbox.isListening` and the cold-launch
    /// pre-check (see `ToolDispatcher.call`). This helper only answers
    /// "is Safari already running, and if so, what's its PID?".
    public static func safariPid() -> pid_t? {
        if let override = safariPidOverride { return override }
        return RunningApplicationProbe.safari.read().pid
    }

    /// Safari's pid for input posted to it (`CGEvent.postToPid`): the
    /// verified pid of one reading of `RunningApplicationProbe.safari`
    /// (`inputPid(from:)`), or `safariPidOverride` when set (nil there is
    /// `safariNotRunning`).
    static func safariInputPid() throws -> pid_t {
        if let override = safariPidOverride {
            guard let pid = override else { throw BridgeError.safariNotRunning }
            return pid
        }
        return try inputPid(from: RunningApplicationProbe.safari.read())
    }

    /// The pid input may target from `reading`: only a verified one. A Safari
    /// that counts as running by liveness alone (`unverifiedAlive`) is
    /// `safariProcessUnverified`, never its pid; not running is
    /// `safariNotRunning`.
    static func inputPid(from reading: RunningApplicationProbe.Reading) throws -> pid_t {
        if let pid = reading.pid { return pid }
        throw reading.isRunning ? BridgeError.safariProcessUnverified : BridgeError.safariNotRunning
    }
}
