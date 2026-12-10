import Carbon
import Foundation

/// Wraps `NSAppleScript` so the dispatcher can drive Safari (or System
/// Events) for things the Web Extension can't reach: resizing a window,
/// ordering windows, and (as a fallback) running JavaScript in the active
/// tab.
///
/// All public methods execute the AppleScript directly and let TCC's
/// natural-trigger pattern surface the consent dialog on first use. The
/// returned error number is inspected via `mapAppleScriptErrorCode`: the
/// canonical Automation-denial codes (`-1743` and `-10005`) are converted
/// to `BridgeError.appleEventsDenied` so the dispatcher emits the
/// documented `requires: "apple_events_grant"` payload (see
/// `docs/PROTOCOL.md`). We deliberately do NOT pre-check permission via
/// `PermissionsHelper.isAppleEventsGrantedFor` here: in a sandboxed app
/// any such pre-check runs an AppleScript of its own, which doubles
/// every tool call and forces a redundant consent prompt on first use.
/// See `docs/ENTITLEMENTS.md`.
///
/// ### Apple-Events permission denial codes
///
/// Two error numbers unconditionally indicate an Automation / "Allow Apple
/// Events" denial; both map to `BridgeError.appleEventsDenied` so the
/// dispatcher's `mapBridgeError` emits the documented
/// `requires: "apple_events_grant"` payload (see `docs/PROTOCOL.md`):
///
/// - **`-1743`** (`errAEEventNotPermitted`) — canonical "Automation pane in
///   System Settings has not been granted for this app/target".
/// - **`-10005`** (`errAENotPermittedToSend`) — older variant of the same
///   denial; some macOS releases / inter-app paths surface this code
///   instead of `-1743`.
///
/// A third code, `1002`, is *context-dependent*. AppleScript reports it
/// as a generic application error (wrong argument count, syntax errors,
/// etc.). It ONLY signals "Develop > Allow JavaScript from Apple Events"
/// when it surfaces from a `do JavaScript` call against Safari. The
/// `executeAppleScript` helper takes an `isJavaScriptCall` flag so the
/// `do JavaScript` path can opt in to the narrower mapping, while the
/// `set bounds` path falls through to `appleScriptFailed` (a misuse of
/// bounds shouldn't get misreported as a permissions denial).
public final class AppleScriptBridge: WindowControlBridge {
    /// Bundle identifier of the application this bridge primarily targets.
    /// Used for the Apple Events permission check on every call.
    public static let safariBundleId = "com.apple.Safari"

    /// Test seam: when non-nil, `executeAppleScript` invokes this closure
    /// instead of compiling+running real AppleScript. Tests use it to
    /// observe the source that would have been sent to Safari and to
    /// simulate Apple-Events failures (e.g. `appleScriptFailed`,
    /// `appleEventsDenied`) without driving a real consent flow. The
    /// closure receives `(source, target, isJavaScriptCall)` so tests can
    /// assert on the script text and target bundle id; throwing from the
    /// closure mimics an AppleScript error reaching the caller.
    public var executeAppleScriptOverride: ((String, String, Bool) throws -> NSAppleEventDescriptor)?

    public init() {}

    // MARK: - Safari window management

    /// Resizes the Safari window whose selected tab's URL is
    /// `matchingTabURL` so its size becomes `width` x `height` with its
    /// top-left corner where it is now (it reads the window's bounds
    /// `{left, top, right, bottom}` first and sets `{left, top, left + width,
    /// top + height}`), and returns the size Safari reports for it right
    /// afterwards. Both dimensions must be positive.
    ///
    /// One AppleScript does the whole job, so no other window can be
    /// resized and nothing can change between choosing the window and
    /// resizing it: it counts the windows whose current tab has that URL
    /// and resizes only if exactly one does (none → `.noWindowMatches`,
    /// several → `.severalWindowsMatch`; either way nothing is resized).
    /// A window whose current tab cannot be read is skipped; a failure to
    /// list the windows (Automation denied, say) is not, and surfaces as the
    /// bridge error it is. The window is addressed by its AppleScript id,
    /// never "front window", and is not reordered or activated.
    ///
    /// Why URL match: see `setSafariWindowFront(matchingTabURL:)`.
    ///
    /// Safari clamps a window to the screen and to its minimum size, so the
    /// returned size can differ from the request; that is the point of
    /// reading it back.
    func resizeSafariWindow(matchingTabURL: String, width: Int, height: Int) throws -> WindowSize {
        guard width > 0, height > 0 else {
            throw BridgeError.invalidInput("width and height must be > 0; got \(width)x\(height)")
        }
        let urlEscaped = try Self.validatedURLLiteral(matchingTabURL, caller: "resizeSafariWindow")
        let source = """
        tell application "Safari"
            set matchCount to 0
            set matchId to 0
            repeat with w in windows
                set tabURL to ""
                try
                    set tabURL to URL of current tab of w
                end try
                if tabURL is "\(urlEscaped)" then
                    set matchCount to matchCount + 1
                    set matchId to id of w
                end if
            end repeat
            if matchCount is 0 then return "none"
            if matchCount is greater than 1 then return "several"
            set oldBounds to bounds of window id matchId
            set originLeft to item 1 of oldBounds
            set originTop to item 2 of oldBounds
            set bounds of window id matchId to {originLeft, originTop, originLeft + \(width), originTop + \(height)}
            set b to bounds of window id matchId
            return "ok " & (item 1 of b as text) & " " & (item 2 of b as text) & " " & (item 3 of b as text) & " " & (item 4 of b as text)
        end tell
        """
        // `set bounds` is a plain Apple Event, not a `do JavaScript` call,
        // so any `1002` we surface from this path is a generic AppleScript
        // application error (wrong arg count, syntax, …) — NOT the Safari
        // "Develop > Allow JavaScript from Apple Events" toggle. Pass
        // `isJavaScriptCall: false` so the mapper falls through to
        // `appleScriptFailed` for that code.
        let descriptor = try executeAppleScript(source, target: Self.safariBundleId, isJavaScriptCall: false)
        return try Self.parseResizeReply(descriptor.stringValue)
    }

    /// Turns `resizeSafariWindow`'s AppleScript reply into a size or the
    /// error it stands for. The success reply is `ok <left> <top> <right>
    /// <bottom>`, the window's bounds after the resize.
    static func parseResizeReply(_ reply: String?) throws -> WindowSize {
        switch reply {
        case "none":
            throw BridgeError.windowNotIdentified(.noWindowMatches)
        case "several":
            throw BridgeError.windowNotIdentified(.severalWindowsMatch)
        default:
            break
        }
        let parts = (reply ?? "").split(separator: " ").map(String.init)
        guard parts.count == 5, parts[0] == "ok" else {
            throw BridgeError.appleScriptFailed(
                message: "resize reply was not recognised: \(reply ?? "nil")", code: 0
            )
        }
        let bounds = parts.dropFirst().compactMap { Int($0) }
        guard bounds.count == 4, bounds[2] > bounds[0], bounds[3] > bounds[1] else {
            throw BridgeError.appleScriptFailed(
                message: "resize reply had unusable bounds: \(reply ?? "nil")", code: 0
            )
        }
        return WindowSize(width: bounds[2] - bounds[0], height: bounds[3] - bounds[1])
    }

    /// `url` escaped for an AppleScript string literal. Rejects an empty
    /// URL and the characters that would break the literal even after
    /// escaping: newlines and null bytes don't appear in well-formed URLs
    /// and would either inject extra statements or end the script
    /// mid-literal.
    private static func validatedURLLiteral(_ url: String, caller: String) throws -> String {
        guard !url.isEmpty else {
            throw BridgeError.invalidInput("\(caller): matchingTabURL must not be empty")
        }
        if url.contains("\n") || url.contains("\r") || url.contains("\0") {
            throw BridgeError.invalidInput("\(caller): matchingTabURL must not contain newlines or null bytes")
        }
        return escapeForAppleScriptString(url)
    }

    /// Make the Safari window whose current tab's URL equals
    /// `matchingTabURL` the front-most window WITHOUT bringing Safari to
    /// the macOS foreground.
    ///
    /// The generated AppleScript iterates Safari's window list and
    /// reorders the first match:
    ///
    ///     tell application "Safari"
    ///         repeat with w in windows
    ///             if URL of current tab of w is "<urlEscaped>" then
    ///                 set index of w to 1
    ///                 exit repeat
    ///             end if
    ///         end repeat
    ///     end tell
    ///
    /// `set index of w to 1` reorders Safari's internal window stack
    /// — it does NOT call `activate`, so the current foreground app
    /// retains keyboard focus. Combined with `CGEvent.postToPid(safariPid)`,
    /// this routes synthetic keystrokes and ref-less mouse events to the
    /// right Safari window in multi-window sessions even when Safari is
    /// in the background.
    ///
    /// Why URL match (and not Web Extension `chrome.windows.id`): Safari's
    /// AppleScript window ids are NOT the same numbers as the Web
    /// Extension `chrome.windows` ids (smoke tests observed e.g. JS-side
    /// id 209 vs AppleScript id 18823). There is no Web Extension API
    /// that exposes the AppleScript id. `URL of current tab of window N`
    /// is a documented Safari AppleScript property and is observable from
    /// both sides, so we use the URL string as the cross-runtime
    /// identifier.
    ///
    /// Why AppleEvents (and not AX): a sandboxed macOS app cannot use
    /// cross-app Accessibility APIs to reorder another process's windows.
    /// `AXUIElementSetAttributeValue(_, kAXMainAttribute, …)` silently
    /// fails at the sandbox-IPC layer. We have an Apple Events temporary
    /// exception entitlement for Safari (see `docs/ENTITLEMENTS.md`), so
    /// the iteration + `set index` Apple Event reaches Safari and succeeds.
    ///
    /// URL collisions: two tabs at the same URL in different windows
    /// would route to whichever window matches first via AppleScript's
    /// iteration order. We accept that as a documented limitation. If it
    /// ever causes routing bugs in production, the mitigation is to
    /// prepend a unique URL fragment sentinel (e.g. `#__csc_<tabId>__`)
    /// from JS before the resolve hop, match by that sentinel, then
    /// strip it. TODO: implement sentinel-based matching if collisions
    /// are observed.
    public func setSafariWindowFront(matchingTabURL: String) throws {
        let urlEscaped = try Self.validatedURLLiteral(matchingTabURL, caller: "setSafariWindowFront")
        let source = """
        tell application "Safari"
            repeat with w in windows
                if URL of current tab of w is "\(urlEscaped)" then
                    set index of w to 1
                    exit repeat
                end if
            end repeat
        end tell
        """
        // `set index` is a plain Apple Event, not `do JavaScript`. A
        // `1002` here would be a generic AppleScript error (e.g. the
        // `URL of current tab` accessor failed on a window with no tabs),
        // not a Develop-menu denial.
        _ = try executeAppleScript(source, target: Self.safariBundleId, isJavaScriptCall: false)
    }

    /// Maximum wall time to wait for the front-window URL probe before
    /// declaring a gate miss. Bounded so a wedged AppleEvents round-trip
    /// (Safari beachballing, system-wide AE daemon stall, etc.) can't
    /// freeze the mouse hot path indefinitely. 200ms is well over typical
    /// AE latency (single-digit ms) but short enough that a user-visible
    /// click can still fall through to the JS synthetic fallback before
    /// the MCP client gives up. Exposed as a constant for testability /
    /// future tuning.
    public static let frontWindowURLProbeTimeout: DispatchTimeInterval = .milliseconds(200)

    /// Returns the URL of the current tab of Safari's front window.
    ///
    /// Used by the mouse fast-path predicate in `ToolDispatcher` to check
    /// whether the target tab's window is already the key window, without
    /// any active foreground activation. The caller treats any thrown error
    /// (or nil URL) as a predicate miss (→ JS fallback); errors are never
    /// surfaced to the MCP client on the mouse path.
    ///
    /// Script does NOT call `activate` — the strict no-activate invariant
    /// applies here as everywhere else. This is the same Apple Events
    /// channel as `setSafariWindowFront` and `setSafariWindowBounds`, both
    /// of which are already granted. `isJavaScriptCall: false` ensures
    /// that a transient `1002` is surfaced as a generic script failure
    /// rather than a spurious "Develop menu" permission denial.
    ///
    /// ## Bounded timeout (Task H-5)
    ///
    /// `NSAppleScript.executeAndReturnError` blocks the calling thread for
    /// the full duration of the Apple Event round-trip. On the mouse fast
    /// path this runs synchronously per click, so an unbounded wait would
    /// let a single wedged probe freeze every subsequent gesture. We
    /// dispatch the AppleScript execution onto a background queue and
    /// wait on a `DispatchSemaphore` with `frontWindowURLProbeTimeout` —
    /// on timeout we throw `BridgeError.appleScriptFailed`, which the
    /// dispatcher's `try?` converts into a predicate miss (→ JS fallback).
    ///
    /// The dispatched closure is allowed to keep running after a timeout
    /// (we cannot cancel a synchronous AppleScript call); its eventual
    /// result is simply discarded. The cost is one orphan background
    /// thread per stalled probe, which is acceptable given the failure
    /// is itself a degraded state the user/host should already be aware of.
    public func frontWindowCurrentTabURL() throws -> String {
        let source = """
        tell application "Safari" to return URL of current tab of front window
        """

        // Box the result so the background closure can hand it back.
        // We use a final class because Swift closures can't mutate a
        // captured `var` of a value type across threads safely.
        final class ProbeBox {
            var result: Result<String, Error>?
        }
        let box = ProbeBox()
        let semaphore = DispatchSemaphore(value: 0)

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            // `self` may be released if the bridge is torn down while the
            // probe is in flight. Treat that as a benign cancel — the
            // foreground caller has already timed out and moved on.
            guard let self else {
                box.result = .failure(BridgeError.appleScriptFailed(
                    message: "AppleScriptBridge deallocated during front-window URL probe",
                    code: 0
                ))
                semaphore.signal()
                return
            }
            do {
                let descriptor = try self.executeAppleScript(
                    source,
                    target: Self.safariBundleId,
                    isJavaScriptCall: false
                )
                box.result = .success(descriptor.stringValue ?? "")
            } catch {
                box.result = .failure(error)
            }
            semaphore.signal()
        }

        if semaphore.wait(timeout: .now() + Self.frontWindowURLProbeTimeout) == .timedOut {
            // The probe is still running on the background queue. Its
            // eventual completion will write into `box.result` and signal
            // a semaphore nobody is waiting on — both are harmless. From
            // the caller's perspective we report a script failure; the
            // dispatcher swallows it via `try?` and falls through to the
            // JS synthetic-event path.
            throw BridgeError.appleScriptFailed(
                message: "front-window URL probe exceeded \(Self.frontWindowURLProbeTimeout) timeout",
                code: 0
            )
        }

        switch box.result {
        case .success(let url):
            return url
        case .failure(let error):
            throw error
        case .none:
            // Should be unreachable: the semaphore can only be signalled
            // after `box.result` is set. Guard against a future refactor
            // by surfacing a recognizable script failure.
            throw BridgeError.appleScriptFailed(
                message: "front-window URL probe signalled without result",
                code: 0
            )
        }
    }

    /// Runs `js` inside Safari's active tab via `do JavaScript`. The user
    /// must have enabled "Develop > Allow JavaScript from Apple Events"
    /// in Safari (a one-time toggle) for this to succeed; otherwise the
    /// AppleScript bridge surfaces a `BridgeError.appleScriptFailed`.
    /// Result is the script's evaluated value coerced to a string.
    public func doJavaScriptInActiveTab(_ js: String) throws -> String {
        let escaped = Self.escapeForAppleScriptString(js)
        let source = """
        tell application "Safari"
            do JavaScript "\(escaped)" in current tab of front window
        end tell
        """
        // `do JavaScript` is the only path where AppleScript code `1002`
        // specifically means "Safari's Develop > Allow JavaScript from
        // Apple Events toggle is off". We tell the mapper to apply that
        // narrower interpretation here.
        let descriptor = try executeAppleScript(
            source,
            target: Self.safariBundleId,
            isJavaScriptCall: true
        )
        return descriptor.stringValue ?? ""
    }

    // MARK: - Generic helper

    /// Compiles and executes `source` after gating on Apple Events
    /// permission for `target` (defaults to Safari). Returns the result
    /// descriptor; callers can read `stringValue`, `int32Value`, etc.
    ///
    /// `isJavaScriptCall` narrows how we interpret AppleScript error
    /// `1002`. Only `do JavaScript` callers should pass `true`; bounds /
    /// generic-tell paths pass `false` so a `1002` from those isn't
    /// misclassified as a Safari "Develop menu" denial. See
    /// `mapAppleScriptErrorCode` for the full taxonomy.
    @discardableResult
    public func executeAppleScript(
        _ source: String,
        target: String = AppleScriptBridge.safariBundleId,
        isJavaScriptCall: Bool = false
    ) throws -> NSAppleEventDescriptor {
        // Test seam: when overridden, skip the real AppleScript engine
        // entirely so unit tests can observe the generated source +
        // simulate Apple-Events failures.
        if let override = executeAppleScriptOverride {
            return try override(source, target, isJavaScriptCall)
        }
        // No pre-flight permission gate: the natural-trigger pattern lets
        // TCC surface its consent prompt on the first real execution.
        // `mapAppleScriptErrorCode` translates `-1743` / `-10005` (and the
        // narrowed `1002` for `do JavaScript`) into
        // `BridgeError.appleEventsDenied` after the fact.
        guard let script = NSAppleScript(source: source) else {
            throw BridgeError.appleScriptFailed(message: "Failed to compile AppleScript", code: 0)
        }
        var errorInfo: NSDictionary?
        let result = script.executeAndReturnError(&errorInfo)
        if let info = errorInfo {
            let message = info[NSAppleScript.errorMessage] as? String
                ?? info[NSAppleScript.errorBriefMessage] as? String
                ?? "AppleScript error"
            let code = info[NSAppleScript.errorNumber] as? Int ?? 0
            throw Self.mapAppleScriptErrorCode(
                code,
                message: message,
                target: target,
                isJavaScriptCall: isJavaScriptCall
            )
        }
        return result
    }

    /// Translate a raw `NSAppleScript.errorNumber` into a `BridgeError`.
    ///
    /// Two error numbers always indicate an Automation / "Apple Events"
    /// denial regardless of context:
    ///
    /// - `-1743` (`errAEEventNotPermitted`): canonical Automation denial.
    /// - `-10005` (`errAENotPermittedToSend`): older variant; some macOS
    ///   versions / inter-app paths surface this instead of `-1743`.
    ///
    /// `1002` is *context-dependent*. AppleScript reports it as a generic
    /// application error — wrong argument count, syntax errors, etc. ONLY
    /// when `1002` surfaces from a Safari `do JavaScript` call does it
    /// specifically mean "Develop > Allow JavaScript from Apple Events"
    /// is off. The `isJavaScriptCall` flag lets the bridge tell the mapper
    /// which interpretation applies:
    ///
    /// - `isJavaScriptCall == true`: 1002 → `appleEventsDenied` with the
    ///   Safari-Develop-menu hint (the dispatcher propagates as `data.hint`).
    /// - `isJavaScriptCall == false`: 1002 falls through to
    ///   `appleScriptFailed` so a misuse of `set bounds` (or any other
    ///   non-JS Apple Event) doesn't get misreported as a permissions
    ///   denial — the user sees the actual AppleScript error message.
    ///
    /// Static so tests can drive the mapping deterministically without
    /// invoking real AppleScript.
    static func mapAppleScriptErrorCode(
        _ code: Int,
        message: String,
        target: String,
        isJavaScriptCall: Bool = false
    ) -> BridgeError {
        if code == -1_743 || code == -10_005 {
            return BridgeError.appleEventsDenied(bundleId: target)
        }
        if code == 1_002, isJavaScriptCall {
            return BridgeError.appleEventsDenied(
                bundleId: target,
                hint: "Open Safari > Develop > Allow JavaScript from Apple Events."
            )
        }
        return BridgeError.appleScriptFailed(message: message, code: code)
    }

    // MARK: - Escaping

    /// Escapes a Swift string for embedding inside an AppleScript double-
    /// quoted string literal. Order matters: backslashes first, then
    /// quotes; control characters become `\\n` / `\\r` / `\\t`. Anything
    /// else is passed through (AppleScript handles unicode in source).
    public static func escapeForAppleScriptString(_ input: String) -> String {
        var output = ""
        output.reserveCapacity(input.count)
        for character in input {
            switch character {
            case "\\":
                output.append("\\\\")
            case "\"":
                output.append("\\\"")
            case "\n":
                output.append("\\n")
            case "\r":
                output.append("\\r")
            case "\t":
                output.append("\\t")
            default:
                output.append(character)
            }
        }
        return output
    }
}
