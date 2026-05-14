import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Looks up the running Safari process and its on-screen geometry so the
/// dispatcher can synthesize CGEvents that target Safari directly via
/// `CGEvent.postToPid` — without bringing Safari to the foreground.
///
/// Why this matters: posting CGEvents with `event.post(tap: .cghidEventTap)`
/// delivers them to *whatever app currently owns keyboard focus*. When the
/// user is reading the terminal, that's the terminal — so a `computer.type`
/// tool call types into the terminal, not Safari. `CGEvent.postToPid` solves
/// this by addressing a specific process; Safari receives the events
/// regardless of foreground. To translate the model's viewport-relative
/// coordinates (CSS pixels, top-left origin matching `event.clientX`/`Y`)
/// into the global screen points CGEvent expects, we read Safari's WebArea
/// AX position+size. That's a read-only AX operation and does not require
/// any entitlement beyond the Accessibility grant we already require for
/// posting events.
///
/// Permission model: the AX queries here read process geometry. They will
/// return nil / empty results until the user grants Accessibility access via
/// System Settings → Privacy & Security → Accessibility. The caller
/// (`ToolDispatcher`) is responsible for checking
/// `PermissionsHelper.isAccessibilityGranted()` and surfacing
/// `BridgeError.accessibilityDenied` if not.
public enum SafariUIQueries {

    // MARK: - PID resolution

    /// Test seam controlling `safariPid()`. Three states:
    ///
    /// - `nil` (default): query `NSWorkspace` for real (production behavior).
    /// - `.some(.some(pid))`: return `pid` unconditionally.
    /// - `.some(.none)`: simulate "Safari not running" — return nil
    ///   regardless of the actual workspace state. Needed because some
    ///   tests need to exercise the safariNotRunning path on a developer
    ///   machine where Safari is running for other reasons.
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

    // MARK: - WebArea frame

    /// Test seam controlling `safariWebAreaScreenFrame(pid:)`. Three states:
    ///
    /// - `nil` (default): query AX for real (production behavior).
    /// - `.some(.some(rect))`: return `rect` unconditionally.
    /// - `.some(.none)`: simulate "no WebArea available" — return nil
    ///   regardless of the actual AX state.
    public static var webAreaFrameOverride: CGRect??

    /// Returns the screen-coordinate rectangle of Safari's front-window
    /// `AXWebArea` — i.e. the exact pixel region that holds the web content
    /// (NOT the URL bar, tab bar, or window chrome). Viewport (0, 0) maps to
    /// the top-left of this rect.
    ///
    /// Returns nil if AX permission is denied, Safari has no windows, or
    /// the WebArea element cannot be found in the AX hierarchy. The caller
    /// should treat nil as a permission/geometry failure and surface a
    /// descriptive error rather than guessing coordinates.
    ///
    /// Note: Cocoa's `NSWindow` API exposes window frames in flipped
    /// coordinates (origin bottom-left). The AX API uses screen coordinates
    /// with the *primary screen's top-left as origin* — which is what
    /// CGEvent wants. We deliberately use AX (not `NSWindow`) for this
    /// reason: no flip math required.
    public static func safariWebAreaScreenFrame(pid: pid_t) -> CGRect? {
        if let override = webAreaFrameOverride { return override }

        let app = AXUIElementCreateApplication(pid)

        // Read Safari's window list. We pick the first window — Safari
        // reports them front-to-back, so element [0] is the front window
        // (the same one `dispatchMessage`/`do JavaScript` targets).
        var windowsRef: CFTypeRef?
        let windowsErr = AXUIElementCopyAttributeValue(
            app,
            kAXWindowsAttribute as CFString,
            &windowsRef
        )
        guard windowsErr == .success, let windowsArr = windowsRef as? [AXUIElement], let frontWindow = windowsArr.first else {
            return nil
        }

        // Recursively walk the AX subtree of the front window to find the
        // first AXWebArea. Safari's hierarchy is roughly:
        //   AXWindow → AXTabGroup → AXSplitGroup → AXScrollArea → AXWebArea
        // but we don't want to hardcode that path — it varies by Safari
        // version and by the user's tab/sidebar configuration. A DFS is
        // simple and robust.
        guard let webArea = findWebArea(in: frontWindow) else { return nil }

        // Read position + size. Both return CFTypeRef wrapping an AXValue
        // that we have to unwrap with AXValueGetValue.
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        let posErr = AXUIElementCopyAttributeValue(webArea, kAXPositionAttribute as CFString, &posRef)
        let sizeErr = AXUIElementCopyAttributeValue(webArea, kAXSizeAttribute as CFString, &sizeRef)
        guard posErr == .success, sizeErr == .success,
              let posVal = posRef, let sizeVal = sizeRef else {
            return nil
        }

        var origin = CGPoint.zero
        var size = CGSize.zero
        // The runtime-checked CFTypeID dance: `posRef` is a CFTypeRef but in
        // practice it's an AXValueRef. The C API takes AXValueRef directly,
        // and Swift's bridging treats CFTypeRef as the supertype, so the
        // force-cast is safe iff posErr/sizeErr were .success (which we
        // already checked above).
        // swiftlint:disable force_cast
        let posValue = posVal as! AXValue
        let sizeValue = sizeVal as! AXValue
        // swiftlint:enable force_cast
        guard AXValueGetValue(posValue, .cgPoint, &origin),
              AXValueGetValue(sizeValue, .cgSize, &size) else {
            return nil
        }
        return CGRect(origin: origin, size: size)
    }

    // MARK: - Coordinate conversion

    /// Translate a viewport coordinate (CSS pixels, top-left origin matching
    /// `event.clientX`/`Y`) into a global screen point (top-left origin,
    /// what CGEvent expects).
    ///
    /// The viewport's (0, 0) is `webAreaFrame.origin`, so the conversion is
    /// a simple translate. Safari handles HiDPI internally — both the
    /// WebArea frame and JS viewport coordinates are reported in points,
    /// not pixels, so no scale factor is needed.
    public static func viewportToScreen(_ viewport: CGPoint, webAreaFrame: CGRect) -> CGPoint {
        return CGPoint(
            x: webAreaFrame.origin.x + viewport.x,
            y: webAreaFrame.origin.y + viewport.y
        )
    }

    // MARK: - Internals

    /// Depth-first search for the first `AXWebArea` element in `root`'s
    /// children subtree. Returns nil if no WebArea is found within
    /// `maxDepth` levels (defense against pathological hierarchies).
    private static func findWebArea(in root: AXUIElement, maxDepth: Int = 16) -> AXUIElement? {
        guard maxDepth > 0 else { return nil }

        // Check this element's role first.
        var roleRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(root, kAXRoleAttribute as CFString, &roleRef) == .success,
           let role = roleRef as? String,
           role == "AXWebArea" {
            return root
        }

        // Recurse into children.
        var childrenRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(root, kAXChildrenAttribute as CFString, &childrenRef) == .success,
              let children = childrenRef as? [AXUIElement] else {
            return nil
        }
        for child in children {
            if let found = findWebArea(in: child, maxDepth: maxDepth - 1) {
                return found
            }
        }
        return nil
    }
}
