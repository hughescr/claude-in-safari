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

    // MARK: - WebArea frame

    /// Test seam controlling both `safariWebAreaScreenFrame(pid:)` and
    /// `safariWebAreaScreenFrame(forWindowOf:matchingScreenRect:)`. Three
    /// states:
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
    /// This front-window variant is the LEGACY fallback path used only
    /// when the JS resolve-only hop fails to identify a target window
    /// (e.g. page-world locked down enough to hide `window.screenX`).
    /// Prefer `safariWebAreaScreenFrame(forWindowOf:matchingScreenRect:)`
    /// when a JS-supplied window rect is available — that variant scopes
    /// the AXWebArea lookup to the matched window and handles multi-window
    /// Safari sessions correctly.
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
        return webAreaFrame(inWindow: frontWindow)
    }

    /// Test seam controlling `safariWebAreaScreenFrame(forWindowOf:matchingScreenRect:)`.
    /// When non-nil, the closure receives the `matchingScreenRect` the
    /// dispatcher would have used and returns the WebArea rect that
    /// should appear inside the matched window. Returning nil from the
    /// closure simulates "no overlapping AX window" or "no AXWebArea
    /// descendant in the matched window".
    ///
    /// Default behavior (no override set) falls through to
    /// `webAreaFrameOverride`, which lets older tests that only inject
    /// a single static rect keep working unchanged.
    public static var webAreaInWindowOverride: ((CGRect) -> CGRect?)?

    /// Returns the screen-coordinate rectangle of the `AXWebArea` inside
    /// the Safari AX window whose frame best matches `matchingScreenRect`.
    /// Used when the JS `_resolveOnly` hop supplied a window rect
    /// (`window.screenX/Y` + outer dimensions) — this is the multi-window
    /// safe path: JS owns window identity, Swift owns intra-window
    /// geometry.
    ///
    /// "Best match" is the window with the largest overlap area with
    /// `matchingScreenRect`. Falling back to "first window" if no frame
    /// overlaps is intentionally NOT done — guess-the-wrong-window would
    /// silently route input to the wrong tab; surfacing nil lets the
    /// caller produce a meaningful error.
    ///
    /// Returns nil if AX permission is denied, no AX window overlaps the
    /// requested rect, or the matched window's subtree has no AXWebArea.
    public static func safariWebAreaScreenFrame(
        forWindowOf pid: pid_t,
        matchingScreenRect rect: CGRect
    ) -> CGRect? {
        // Primary test seam: window-aware override. Returning nil
        // simulates "no overlapping AX window or no AXWebArea".
        if let override = webAreaInWindowOverride {
            return override(rect)
        }
        // Legacy test seam: the static `webAreaFrameOverride` returns the
        // same rect regardless of which window we're matching. Tests
        // that don't care about per-window resolution set this and the
        // returned rect is treated as the WebArea inside whichever
        // window the dispatcher requested.
        if let override = webAreaFrameOverride { return override }

        let app = AXUIElementCreateApplication(pid)
        var windowsRef: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windowsRef)
        guard err == .success,
              let windows = windowsRef as? [AXUIElement],
              !windows.isEmpty else {
            return nil
        }

        var bestWindow: AXUIElement?
        var bestOverlap: CGFloat = 0
        for window in windows {
            guard let frame = windowFrame(of: window) else { continue }
            let overlap = frame.intersection(rect)
            guard !overlap.isNull else { continue }
            let area = overlap.width * overlap.height
            if area > bestOverlap {
                bestOverlap = area
                bestWindow = window
            }
        }
        guard let target = bestWindow else { return nil }
        return webAreaFrame(inWindow: target)
    }

    /// Walk `window`'s AX subtree to find the first `AXWebArea` and
    /// return its `kAXPositionAttribute` + `kAXSizeAttribute` as a CGRect.
    /// Returns nil if no AXWebArea descendant is found or position/size
    /// cannot be read.
    private static func webAreaFrame(inWindow window: AXUIElement) -> CGRect? {
        // Recursively walk the AX subtree of `window` to find the first
        // AXWebArea. Safari's hierarchy is roughly:
        //   AXWindow → AXTabGroup → AXSplitGroup → AXScrollArea → AXWebArea
        // but we don't want to hardcode that path — it varies by Safari
        // version and by the user's tab/sidebar configuration. A DFS is
        // simple and robust.
        guard let webArea = findWebArea(in: window) else { return nil }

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

    // MARK: - Window enumeration

    /// Returns `true` if Safari has at least one AX window. Used by
    /// the dispatcher's error-classification path to distinguish
    /// "Safari running with no windows" from "Safari running, has
    /// windows, but no AXWebArea". Returns false on any AX failure
    /// — callers should treat that as the more-restrictive answer.
    public static func safariHasAnyWindow(pid: pid_t) -> Bool {
        if let override = webAreaFrameOverride {
            // If a frame is forced, treat that as "has window"; if
            // forced to nil, treat as "no window". Keeps the
            // requireWebAreaFrame test logic deterministic without
            // adding a second override.
            return override != nil
        }
        let app = AXUIElementCreateApplication(pid)
        var windowsRef: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windowsRef)
        guard err == .success, let windows = windowsRef as? [AXUIElement] else { return false }
        return !windows.isEmpty
    }

    // MARK: - Window focus (for tab-correct keystroke routing)

    /// Outcome of `setMainSafariWindow`. The dispatcher uses this to
    /// distinguish:
    ///   - `.set` — the matching AX window was found and made main.
    ///   - `.noMatch` — no AX window overlapped the requested rect.
    ///     The dispatcher treats this as a soft failure (events still
    ///     reach Safari via postToPid, just possibly to the wrong
    ///     window).
    ///   - `.minimized` — the matched window is minimized to the dock.
    ///     macOS silently ignores `kAXMainAttribute` writes on
    ///     minimized windows; the dispatcher surfaces
    ///     `BridgeError.targetWindowMinimized`.
    ///   - `.notReachable` — `kAXMainAttribute` was written but a
    ///     re-read showed the value didn't take effect (window is
    ///     fullscreen in another Space, etc.). Dispatcher surfaces
    ///     `BridgeError.targetWindowNotReachable`.
    public enum SetMainWindowOutcome: Equatable {
        case set
        case noMatch
        case minimized
        case notReachable
    }

    /// Test seam for `setMainSafariWindow(pid:matchingScreenRect:)`. When
    /// non-nil, the override records the requested rect and returns the
    /// outcome the test wants to simulate (set/noMatch/minimized/
    /// notReachable). Each rect is appended to `setMainWindowCalls` so
    /// tests can assert the dispatcher invoked the function for the right
    /// window.
    public static var setMainWindowOutcomeOverride: ((CGRect) -> SetMainWindowOutcome)?

    /// Legacy boolean override for `setMainSafariWindow`. Kept for
    /// backward compatibility with tests written before the
    /// `SetMainWindowOutcome` API existed. When set, returning `true`
    /// maps to `.set`, `false` to `.noMatch` (matching the pre-existing
    /// semantics: a `false` return signaled no overlap).
    public static var setMainWindowOverride: ((CGRect) -> Bool)?
    public static var setMainWindowCalls: [CGRect] = []

    /// Make the Safari AX window whose frame best matches
    /// `matchingScreenRect` the application's main window (and
    /// best-effort focused), WITHOUT bringing Safari to the foreground.
    /// Setting `kAXMainAttribute` is the documented macOS hook for
    /// AX-driven window focus changes within an app: the running app's
    /// key-window identity is decoupled from the system-wide active-app
    /// identity, so the user's terminal/editor retains foreground focus.
    ///
    /// "Best match" is the window whose frame has the largest overlap
    /// with `matchingScreenRect`. Non-overlapping windows are rejected
    /// entirely — falling back to "first window" would silently route
    /// keystrokes to the wrong tab.
    ///
    /// Returns a `SetMainWindowOutcome` rather than a bool so the
    /// dispatcher can distinguish the three failure modes (no match,
    /// minimized, not reachable) and surface user-actionable errors
    /// rather than silently typing into the wrong window. See the
    /// enum for the semantics.
    @discardableResult
    public static func setMainSafariWindow(pid: pid_t, matchingScreenRect rect: CGRect) -> SetMainWindowOutcome {
        if let override = setMainWindowOutcomeOverride {
            setMainWindowCalls.append(rect)
            return override(rect)
        }
        if let override = setMainWindowOverride {
            setMainWindowCalls.append(rect)
            return override(rect) ? .set : .noMatch
        }

        let app = AXUIElementCreateApplication(pid)
        var windowsRef: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windowsRef)
        guard err == .success,
              let windows = windowsRef as? [AXUIElement],
              !windows.isEmpty else {
            return .noMatch
        }

        var bestWindow: AXUIElement?
        var bestOverlap: CGFloat = 0
        for window in windows {
            guard let frame = windowFrame(of: window) else { continue }
            let overlap = frame.intersection(rect)
            // Reject non-overlapping windows entirely. A window that
            // doesn't intersect the target rect is, by definition, not
            // the right window to focus.
            guard !overlap.isNull else { continue }
            let area = overlap.width * overlap.height
            if area > bestOverlap {
                bestOverlap = area
                bestWindow = window
            }
        }
        guard let target = bestWindow else { return .noMatch }

        // Pre-check: a minimized window silently rejects
        // `kAXMainAttribute` writes (macOS routes input to whatever
        // window was previously focused). Detect and surface up front
        // so the dispatcher can throw `targetWindowMinimized` rather
        // than typing into the wrong place.
        if isMinimized(target) {
            return .minimized
        }

        var trueVal: CFBoolean = kCFBooleanTrue
        let setErr = withUnsafePointer(to: &trueVal) { ptr -> AXError in
            AXUIElementSetAttributeValue(target, kAXMainAttribute as CFString, ptr.pointee)
        }
        // Best-effort: also set focused. Some AX clients gate keystroke
        // routing on the focused attribute rather than main. If this
        // fails we still consider the main-attribute set successful.
        _ = AXUIElementSetAttributeValue(target, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        guard setErr == .success else { return .noMatch }

        // Post-set verification: macOS silently ignores `kAXMainAttribute`
        // writes for fullscreen-in-another-Space windows and a handful of
        // other states beyond minimized. Re-read the attribute; if it's
        // not true, the write was ignored and the dispatcher must surface
        // `targetWindowNotReachable` rather than typing into the wrong
        // window. The cost is one extra AX round-trip on the success path.
        if !readBoolAttribute(target, kAXMainAttribute) {
            return .notReachable
        }
        return .set
    }

    /// Read `kAXMinimizedAttribute` on `window`. Returns `true` only when
    /// the attribute is present and explicitly `true`; missing or false
    /// both yield `false`. AX failures are conservatively treated as
    /// "not minimized" so legitimate users aren't blocked by transient
    /// permission glitches.
    private static func isMinimized(_ window: AXUIElement) -> Bool {
        return readBoolAttribute(window, kAXMinimizedAttribute)
    }

    /// Shared helper for reading a boolean AX attribute. Returns `false`
    /// on any read failure or non-CFBoolean value — callers must decide
    /// whether "false" or "AX failure" is the more appropriate
    /// interpretation in their context.
    private static func readBoolAttribute(_ element: AXUIElement, _ attribute: String) -> Bool {
        var ref: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &ref)
        guard err == .success, let value = ref else { return false }
        // Swift bridges CFBoolean to Bool via `as? Bool`; the explicit
        // CFBoolean fallback handles older toolchains that exposed it
        // as a CFTypeRef without the auto-bridge.
        if let b = value as? Bool { return b }
        if CFGetTypeID(value) == CFBooleanGetTypeID() {
            // swiftlint:disable:next force_cast
            return CFBooleanGetValue((value as! CFBoolean))
        }
        return false
    }

    /// Read an AX window's screen-coordinate frame. Returns nil on any
    /// AX-call failure or attribute mismatch.
    private static func windowFrame(of window: AXUIElement) -> CGRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        let posErr = AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &posRef)
        let sizeErr = AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &sizeRef)
        guard posErr == .success, sizeErr == .success,
              let posVal = posRef, let sizeVal = sizeRef else {
            return nil
        }
        var origin = CGPoint.zero
        var size = CGSize.zero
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
