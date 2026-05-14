import AppKit
import CoreGraphics
import Foundation
import os.log
import SafariServices

/// Synthesizes raw mouse and keyboard input. The dispatcher routes
/// `computer.{left_click,right_click,double_click,triple_click,
/// left_click_drag,key,type}` through this bridge instead of the Safari
/// extension because Safari's WebExtension API can't synthesize OS-level
/// HID events.
///
/// Conformance is provided by `CGEventBridge`. Concrete impls live in
/// `app/ClaudeSafariConnector/Bridges/*.swift`.
protocol InputEventBridge: AnyObject {
    func leftClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func rightClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func doubleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func tripleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func type(text: String, targetPid: pid_t) throws
    func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags, times: Int, targetPid: pid_t) throws
    func keyCode(forName name: String) throws -> CGKeyCode
}

/// Manipulates the front Safari window. The dispatcher routes
/// `resize_window` through this bridge in preference to the WebExtension's
/// `browser.windows.update`, which Safari does not honor reliably from a
/// Web Extension context.
///
/// Conformance is provided by `AppleScriptBridge`.
protocol WindowControlBridge: AnyObject {
    func resizeSafariWindow(width: Int, height: Int) throws
    func setSafariWindowBounds(x: Int, y: Int, width: Int, height: Int) throws
}

/// Routes MCP `tools/call` invocations to either:
///   - a native bridge (CGEvent / AppleScript), or
///   - the Safari extension via `SFSafariApplication.dispatchMessage` (the
///     common case). dispatchMessage pushes the tool_request directly to
///     the extension's background-script JS, bypassing the .appex
///     `MailboxClient` round-trip. Safari is launched automatically by the
///     API if not already running; a one-shot NSWorkspace fallback handles
///     the case where dispatchMessage itself reports a launch failure.
final class ToolDispatcher: @unchecked Sendable {

    private let mailbox: IPCMailbox
    private let registry: ToolRegistry
    private let inputBridge: InputEventBridge?
    private let windowBridge: WindowControlBridge?
    private let requestTimeout: TimeInterval
    /// Per-process MCP instance identifier. Stamped onto every outbound
    /// `ToolRequest` envelope so the extension can route responses back to
    /// this specific server instance. Generated once at MCP-server startup
    /// via `McpInstanceId.generate()`.
    let mcpUuid: String
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                category: "ToolDispatcher")

    /// `requestTimeout` defaults to 30 s, matching the TS-side
    /// `requestTimeoutMs` default in `src/config/index.ts`.
    ///
    /// `inputBridge` and `windowBridge` are optional so tests can inject
    /// fakes (or omit them entirely to force the mailbox path). In
    /// production both are wired by `App.runMCPServerMode()`.
    ///
    /// `mcpUuid` defaults to a freshly generated Crockford base-32 identifier
    /// so tests that don't exercise multi-server routing don't need to supply
    /// one explicitly.
    init(
        mailbox: IPCMailbox,
        registry: ToolRegistry,
        inputBridge: InputEventBridge? = nil,
        windowBridge: WindowControlBridge? = nil,
        requestTimeout: TimeInterval = 30.0,
        mcpUuid: String = McpInstanceId.generate()
    ) {
        self.mailbox = mailbox
        self.registry = registry
        self.inputBridge = inputBridge
        self.windowBridge = windowBridge
        self.requestTimeout = requestTimeout
        self.mcpUuid = mcpUuid
    }

    /// Test seam for the JS-side dispatch. When non-nil, the dispatcher
    /// calls this closure instead of routing through
    /// `SFSafariApplication.dispatchMessage`. Tests use it to feed
    /// synthetic resolve-only responses so the native input fast-path
    /// can be exercised without a running Safari + extension. Production
    /// callers leave it nil. The hook is invoked only for internal
    /// resolve-only requests so MCP `tools/call` paths can't reach it.
    var dispatchViaSafariOverride: ((String, JSONValue) async throws -> JSONValue)?

    /// Errors thrown by `call(...)`. Mapped to MCP wire errors by the caller.
    enum DispatchError: Error {
        case unknownTool(String)
        case browserUnavailable(String)
        case mailboxTimeout(String)
        case toolError(MailboxErrorCode, String, JSONValue?)
        case internalError(String)

        var code: MailboxErrorCode {
            switch self {
            case .unknownTool:        return .unknownTool
            case .browserUnavailable: return .browserUnavailable
            case .mailboxTimeout:     return .mailboxTimeout
            case .toolError(let c, _, _): return c
            case .internalError:      return .internalError
            }
        }

        var message: String {
            switch self {
            case .unknownTool(let m), .browserUnavailable(let m), .mailboxTimeout(let m), .internalError(let m):
                return m
            case .toolError(_, let m, _):
                return m
            }
        }

        var data: JSONValue? {
            if case .toolError(_, _, let d) = self { return d }
            return nil
        }
    }

    /// Dispatch a tool call. Returns the tool's `result` payload on success;
    /// throws `DispatchError` on any failure.
    func call(name: String, params: JSONValue) async throws -> JSONValue {
        guard registry.getTool(name: name) != nil else {
            throw DispatchError.unknownTool("Unknown tool: \(name)")
        }

        // Native fast-path: a small subset of tools can't be served by the
        // .appex (Safari WebExtension API can't synthesize OS-level HID
        // events, and `browser.windows.update` doesn't reliably resize the
        // actual window). Route those through the appropriate native
        // bridge before falling through to the IPC mailbox.
        if let nativeResult = try await tryNativeDispatch(name: name, params: params) {
            return nativeResult
        }

        return try await dispatchViaSafari(name: name, params: params)
    }

    /// Send a tool_request to the Safari extension's background JS and
    /// await the response. This is the "default path" of `call()` factored
    /// out so the native fast-path (e.g. ref-based clicks that need to
    /// resolve a DOM element rect before synthesizing a CGEvent) can
    /// re-enter the JS path without recursing into `tryNativeDispatch`.
    private func dispatchViaSafari(name: String, params: JSONValue) async throws -> JSONValue {
        // Cold-launch pre-check: gate dispatch on Safari being running AND
        // the bg page being ready.
        //
        // The root cause of the cold-launch timeout bug (0/7 first-call
        // success in stress testing): `dispatchMessage`'s completion fires
        // when the *.appex* accepts the message, not when the *background
        // page* has wired up its `port.onMessage` listener. On cold launch
        // there is a ~7-15s gap between the two events. Without this gate,
        // the tool_request arrives in JS before the listener is wired and
        // is silently dropped; the mailbox waiter then times out at 30s.
        //
        // Fix: if Safari isn't running, launch Safari proactively and then
        // wait up to 25s for `isBgPageReady` to flip. The readiness signal
        // comes from the bg page's proactive startup hello (mcpUuid: nil)
        // which `SafariWebExtensionHandler` now broadcasts to every socket
        // in `<App Group>/mailboxes/` instead of dropping. Each MCP server's
        // `IPCMailbox.deliver` receives the hello, sets `isBgPageReady = true`,
        // and wakes any `waitForBgPageReady` waiters — which is exactly us.
        //
        // 25s gives generous headroom (empirically Safari + extension +
        // bg page bootstrap in 7-13s under cold load) while leaving 5s for
        // the actual dispatchMessage round-trip under the 30s total timeout.
        //
        // When Safari IS running we do NOT gate on `isBgPageReady`. The
        // .appex's `MailboxClient` is transient by design — Safari creates a
        // new client per `beginRequest`, sends the response frame, then
        // disconnects. `_closeClientLocked()` fires after every request and
        // resets `isBgPageReady = false`, so that flag is unreliable for
        // warm-Safari calls. The normal `dispatchMessage` path handles all
        // warm cases correctly, including bg-page idle-unload-and-wake
        // (Safari wakes the bg page before delivering the message).
        //
        // `launchSafariAndRetryDispatch` — the error-triggered fallback below
        // — also uses `waitForBgPageReady` for the case where dispatchMessage
        // itself fails: that path genuinely needs to wait for a fresh Hello
        // from the newly-launched bg page.
        //
        // The pre-check is only meaningful when the mailbox is actually
        // listening. In unit tests that exercise only the native dispatch
        // fast-path, the mailbox is constructed but never started — the
        // pre-check would wait forever for a Hello that can never arrive.
        // Skip entirely in that case.
        let safariRunning = !NSRunningApplication.runningApplications(
            withBundleIdentifier: "com.apple.Safari"
        ).isEmpty
        if mailbox.isListening && !safariRunning {
            logger.info(
                "Cold-launch pre-check: Safari not running — launching Safari proactively"
            )
            // Launch Safari pro-actively. NSWorkspace.openApplication is
            // idempotent when Safari is already running (returns the existing
            // instance). We use `activates: false` so we don't steal focus
            // from whatever the user is doing.
            let safariURL = URL(fileURLWithPath: "/Applications/Safari.app")
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            config.addsToRecentItems = false
            // Fire-and-forget: if the launch fails, dispatchMessage will
            // also fail and the error-triggered fallback handles it. We
            // don't block the launch call itself because failing-fast on a
            // launch error would miss the case where Safari is already
            // starting up (race condition with startup timing).
            NSWorkspace.shared.openApplication(at: safariURL, configuration: config) { [weak self] _, launchError in
                if let launchError {
                    self?.logger.warning(
                        "Cold-launch: Safari launch returned error (may already be starting): \(String(describing: launchError), privacy: .public)"
                    )
                }
            }
            // Wait for the bg page's proactive startup hello (mcpUuid: nil),
            // which SafariWebExtensionHandler now broadcasts to every socket
            // in <App Group>/mailboxes/ instead of dropping. Once broadcast,
            // IPCMailbox.deliver() receives the hello, sets isBgPageReady = true,
            // and wakes us here.
            //
            // 25s timeout: generous for Safari cold launch (empirically 7-13s)
            // while keeping 5s headroom for the subsequent dispatchMessage.
            do {
                try await mailbox.waitForBgPageReady(timeout: 25.0)
                logger.info("Cold-launch pre-check: bg page ready — proceeding to dispatchMessage")
            } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
                logger.warning(
                    "Cold-launch pre-check: bg page did not become ready within 25s — proceeding anyway"
                )
                // Proceed: dispatchMessage may still succeed if the extension
                // loaded but the hello was missed, or it will fail fast and
                // the retry path will try again with a fresh waitForBgPageReady.
            } catch {
                logger.warning(
                    "Cold-launch pre-check: waitForBgPageReady error: \(String(describing: error), privacy: .public) — proceeding anyway"
                )
            }
        }

        // Default path: push the tool_request to the Safari extension's
        // background JS via SFSafariApplication.dispatchMessage.
        // The API launches Safari if it isn't already running.
        let id = UUID().uuidString
        let request = ToolRequest(id: id, mcpUuid: mcpUuid, tool: name, params: params)

        // Encode the envelope as a JSON-compatible [String: Any] dict.
        // dispatchMessage's userInfo must be JSON-serialisable (Foundation
        // objects only). We go through JSONEncoder → JSONSerialization so
        // the encoding is always consistent with how the .appex currently
        // encodes ToolResponse envelopes (see SafariWebExtensionHandler).
        let userInfo: [String: Any]
        do {
            userInfo = try Self.encodeEnvelopeAsUserInfo(.toolRequest(request))
        } catch {
            throw DispatchError.internalError("Envelope encode failed: \(error)")
        }

        // Register the response waiter BEFORE dispatching — eliminates the
        // race where a very fast response arrives before we'd registered.
        //
        // The multi-hop response chain (dispatchMessage → Safari routes to
        // .appex → .appex's SafariWebExtensionHandler calls beginRequest →
        // MailboxClient connects → writes frame → disconnects) can complete
        // in under 10ms in practice.  The Swift async runtime's suspension
        // point between the dispatchMessage continuation resuming and the
        // subsequent `async let response` registration is NOT microseconds
        // in production — it is an arbitrary scheduler hop.  Registering
        // after dispatch is an observable race, not a theoretical one.
        //
        // The "continuation leak on failed dispatch" that commit 4b96627
        // tried to avoid is NOT a real correctness problem: when dispatch
        // fails the 30s timeout will clean up the orphaned continuation in
        // pendingResponses[id].  A brief slot occupancy during the timeout
        // window is acceptable; silently dropping a real response is not.
        //
        // completionHandler runs on an arbitrary thread; errors are
        // surfaced as DispatchError so the MCP layer sees a stable
        // wire-level code.
        async let response: ToolResponse = mailbox.awaitResponse(id: id, timeout: requestTimeout)

        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            SFSafariApplication.dispatchMessage(
                withName: "tool_request",
                toExtensionWithIdentifier: AppConstants.extensionBundleId,
                userInfo: userInfo
            ) { [weak self] error in
                guard let self else {
                    cont.resume(throwing: DispatchError.internalError("ToolDispatcher deallocated"))
                    return
                }
                if let error {
                    // dispatchMessage failed — extension not installed/enabled
                    // or Safari could not be launched. Try a one-shot NSWorkspace
                    // launch and retry dispatchMessage ONCE.
                    self.logger.warning(
                        "dispatchMessage failed: \(String(describing: error), privacy: .public). Attempting Safari launch fallback."
                    )
                    self.launchSafariAndRetryDispatch(
                        userInfo: userInfo,
                        continuation: cont
                    )
                } else {
                    cont.resume()
                }
            }
        }

        let resp: ToolResponse
        do {
            resp = try await response
        } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
            throw DispatchError.mailboxTimeout(
                "Tool \(name) did not respond within \(Int(requestTimeout))s"
            )
        } catch {
            throw DispatchError.browserUnavailable("Mailbox receive failed: \(error)")
        }

        // Defense-in-depth: verify the response carries our mcpUuid.
        // In Phase 2 there is still only one server process, so a mismatch
        // would indicate a serious protocol bug rather than a routing
        // ambiguity. Log and surface as an internal error rather than
        // silently trusting the response.
        if resp.mcpUuid != mcpUuid {
            logger.error(
                "awaitResponse: mcpUuid mismatch (expected=\(self.mcpUuid, privacy: .public) got=\(resp.mcpUuid, privacy: .public)) for id=\(id, privacy: .public)"
            )
            throw DispatchError.internalError(
                "mcpUuid mismatch: expected \(mcpUuid), got \(resp.mcpUuid)"
            )
        }

        if resp.ok, let result = resp.result {
            return result
        } else if let err = resp.error {
            throw DispatchError.toolError(err.code, err.message, err.data)
        } else {
            throw DispatchError.internalError("Malformed tool response")
        }
    }

    // MARK: - dispatchMessage helpers

    /// Encode an `Envelope` as the `[String: Any]` dict that
    /// `SFSafariApplication.dispatchMessage(userInfo:)` requires. Mirrors
    /// `SafariWebExtensionHandler.encodeToolResponseAsAny`: JSON-encode
    /// then re-deserialise through JSONSerialization so we get a pure
    /// Foundation tree (no Swift-only types).
    static func encodeEnvelopeAsUserInfo(_ envelope: Envelope) throws -> [String: Any] {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(envelope)
        guard let dict = try JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            throw NSError(
                domain: "com.rungie.claude-in-safari",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Envelope did not serialise to a JSON object"]
            )
        }
        return dict
    }

    /// One-shot Safari launch + retry of `dispatchMessage`. Called when
    /// the first `dispatchMessage` attempt returns an error (typically
    /// because Safari was not running or the extension wasn't found). We
    /// open Safari via NSWorkspace, wait for the bg page's proactive startup
    /// hello to arrive (which `SafariWebExtensionHandler` now broadcasts to
    /// every socket in `<App Group>/mailboxes/`), and then retry
    /// `dispatchMessage` once. If the retry also fails we surface
    /// `browserUnavailable` — no loop.
    ///
    /// The bg-page readiness wait (up to 15s) is the same mechanism as the
    /// cold-launch primary path: `SafariWebExtensionHandler.broadcastLifecycleEnvelope`
    /// fans out the undirected hello to all listening MCP servers; `IPCMailbox`
    /// receives it and flips `isBgPageReady = true`, waking `waitForBgPageReady`.
    ///
    /// 15s timeout for this retry path (vs. 25s on the primary path): the
    /// primary path's `awaitResponse` is already in-flight with the full
    /// `requestTimeout` budget. The retry path contributes to that budget, so
    /// a shorter wait here leaves more headroom for the subsequent
    /// `dispatchMessage` round-trip.
    private func launchSafariAndRetryDispatch(
        userInfo: [String: Any],
        continuation: CheckedContinuation<Void, Error>
    ) {
        let safariURL = URL(fileURLWithPath: "/Applications/Safari.app")
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.addsToRecentItems = false

        NSWorkspace.shared.openApplication(at: safariURL, configuration: config) { [weak self] _, launchError in
            guard let self else {
                continuation.resume(throwing: DispatchError.internalError("ToolDispatcher deallocated"))
                return
            }
            if let launchError {
                self.logger.error(
                    "Safari launch fallback failed: \(String(describing: launchError), privacy: .public)"
                )
                continuation.resume(throwing: DispatchError.browserUnavailable(
                    "Safari is not running and could not be launched: \(launchError.localizedDescription)"
                ))
                return
            }
            // Safari is launching. Wait for the bg page's proactive startup
            // hello before retrying dispatchMessage. The hello arrives via
            // SafariWebExtensionHandler.broadcastLifecycleEnvelope which fans
            // the undirected hello out to every socket in <App Group>/mailboxes/.
            Task { [weak self] in
                guard let self else {
                    continuation.resume(throwing: DispatchError.internalError("ToolDispatcher deallocated"))
                    return
                }
                do {
                    try await self.mailbox.waitForBgPageReady(timeout: 15.0)
                    self.logger.info("launchSafariAndRetryDispatch: bg page ready — retrying dispatchMessage")
                } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
                    self.logger.warning(
                        "launchSafariAndRetryDispatch: bg page did not become ready within 15s — retrying dispatchMessage anyway"
                    )
                } catch {
                    self.logger.warning(
                        "launchSafariAndRetryDispatch: waitForBgPageReady error: \(String(describing: error), privacy: .public) — retrying anyway"
                    )
                }
                SFSafariApplication.dispatchMessage(
                    withName: "tool_request",
                    toExtensionWithIdentifier: AppConstants.extensionBundleId,
                    userInfo: userInfo
                ) { [weak self] retryError in
                    guard let self else {
                        continuation.resume(throwing: DispatchError.internalError("ToolDispatcher deallocated"))
                        return
                    }
                    if let retryError {
                        self.logger.error(
                            "dispatchMessage retry also failed: \(String(describing: retryError), privacy: .public)"
                        )
                        continuation.resume(throwing: DispatchError.browserUnavailable(
                            "Safari extension is not reachable after launch: \(retryError.localizedDescription)"
                        ))
                    } else {
                        continuation.resume()
                    }
                }
            }
        }
    }

    // MARK: - Native bridge fast-path

    /// Dispatch the call to a native bridge if one applies; returns nil
    /// (so the caller falls through to the mailbox) otherwise. Catches
    /// `BridgeError` and re-throws as a `DispatchError.toolError` so the
    /// MCP layer can surface a stable wire-level error code (notably
    /// `permission_denied` for Accessibility / Apple Events denials).
    private func tryNativeDispatch(name: String, params: JSONValue) async throws -> JSONValue? {
        do {
            switch name {
            case "computer":
                return try await dispatchComputerNatively(params: params)
            case "resize_window":
                return try dispatchResizeWindowNatively(params: params)
            default:
                return nil
            }
        } catch let bridgeErr as BridgeError {
            throw mapBridgeError(bridgeErr)
        }
    }

    /// Returns nil if the requested action isn't one of the natively-routed
    /// computer actions, in which case the caller falls back to the
    /// mailbox (so the JS handler in `src/extension/capture/computer.ts`
    /// can serve `screenshot`, `wait`, `scroll`, `scroll_to`, `hover`,
    /// `zoom`).
    ///
    /// Click-family actions (`left_click`, `right_click`, `double_click`,
    /// `triple_click`, `left_click_drag`) accept either a pixel
    /// `coordinate` or an element `ref` from `read_page`/`find`. The
    /// native fast-path can synthesize HID events from explicit
    /// coordinates but cannot resolve refs (the per-tab ref-map lives in
    /// the JS extension). When `coordinate` is absent we therefore make
    /// a JS `_resolveOnly` hop that returns the ref's bounding-rect
    /// center.
    ///
    /// In every native dispatch — including coordinate-only clicks — we
    /// make a JS `_resolveOnly` hop to fetch the target tab's viewport
    /// rect in screen coordinates. This makes the screen-coord
    /// translation per-tab correct: in multi-window Safari, the
    /// hop runs in the requested tab's content world, so
    /// `window.screenX`/`screenY` reflect THAT tab's window — not
    /// whatever AX picks as the first window. The hop ALSO activates
    /// the tab in its window (`chrome.tabs.update({active: true})`) so
    /// type/key events land in the right place.
    private func dispatchComputerNatively(params: JSONValue) async throws -> JSONValue? {
        guard let bridge = inputBridge else { return nil }
        guard case let .object(obj) = params else { return nil }
        guard case let .string(action)? = obj["action"] else { return nil }
        // Resolve-only requests are dispatcher-internal. If MCPServer
        // sanitization is bypassed somehow, refuse to recurse into
        // native dispatch and defer to JS instead.
        if case .bool(true)? = obj["_resolveOnly"] { return nil }

        switch action {
        case "left_click", "right_click", "double_click", "triple_click":
            let hasCoordinate = obj["coordinate"] != nil && !isJSONNull(obj["coordinate"])
            let hasRef = obj["ref"] != nil && !isJSONNull(obj["ref"])
            // Neither present → defer to JS for a helpful error message.
            // (When both are present, `coordinate` wins by precedence and
            // we still go through resolve-only to fetch the window rect
            // for the target tab.)
            guard hasCoordinate || hasRef else { return nil }
            let pid = try requireSafariPid()
            // Single JS hop: returns the target tab's window rect (always)
            // plus, when `ref` was supplied, the ref's center coordinate.
            // The resolve hop also activates the tab.
            //
            // For ref-bearing clicks the resolve MUST succeed — without
            // the ref→coordinate translation the click has no target.
            // For coordinate-bearing clicks we tolerate resolve failure
            // and fall back to AX-only translation (front-window WebArea).
            let resolved: ResolveOnlyResult
            do {
                resolved = try await resolveOnly(
                    action: action,
                    tabId: obj["tabId"],
                    ref: hasCoordinate ? nil : obj["ref"]
                )
            } catch {
                if !hasCoordinate {
                    throw error  // ref-only: cannot proceed without resolve
                }
                logger.warning(
                    "resolveOnly failed for coordinate \(action); falling back to AX-only: \(String(describing: error), privacy: .public)"
                )
                resolved = ResolveOnlyResult(windowScreenRect: nil, coordinate: nil)
            }
            let viewportPoint: CGPoint
            if hasCoordinate {
                viewportPoint = try requireCoordinate(obj["coordinate"], field: "coordinate", action: action)
            } else {
                guard let refCoord = resolved.coordinate else {
                    throw DispatchError.internalError(
                        "resolve-only: JS returned no coordinate for ref-bearing \(action)"
                    )
                }
                viewportPoint = refCoord
            }
            let modifiers = try parseModifiers(obj["modifiers"])
            // Use the JS-reported window rect to scope the AX WebArea
            // lookup to the matched window; fall back to AX front-window
            // WebArea if no window rect was supplied.
            let webAreaFrame = try requireWebAreaFrame(
                windowScreenRect: resolved.windowScreenRect,
                pid: pid,
                action: action
            )
            let screenPoint = SafariUIQueries.viewportToScreen(viewportPoint, webAreaFrame: webAreaFrame)
            // Make the target tab's window the key window so the click
            // goes to it rather than whatever Safari window was
            // previously frontmost. We pass the JS-reported window
            // rect (not the WebArea rect) for matching — the WebArea
            // is INSIDE the window, so its rect doesn't uniquely
            // identify the window when sidebars / inspector panes are
            // open. Minimized/unreachable windows are surfaced as
            // BridgeErrors rather than silently routing keystrokes to
            // whatever window was previously focused.
            if let windowRect = resolved.windowScreenRect {
                try checkSetMainWindow(pid: pid, matchingScreenRect: windowRect)
            }
            switch action {
            case "left_click":    try bridge.leftClick(at: screenPoint, modifiers: modifiers, targetPid: pid)
            case "right_click":   try bridge.rightClick(at: screenPoint, modifiers: modifiers, targetPid: pid)
            case "double_click":  try bridge.doubleClick(at: screenPoint, modifiers: modifiers, targetPid: pid)
            case "triple_click":  try bridge.tripleClick(at: screenPoint, modifiers: modifiers, targetPid: pid)
            default: break
            }
            // Echo back the viewport coordinate the caller asked for (or
            // resolved from the ref). The model thinks in viewport
            // coordinates, and surfacing the internal screen-point math
            // would just be noise.
            var extra: [String: JSONValue] = [
                "coordinate": jsonCoordinate(viewportPoint)
            ]
            if hasRef, case let .string(ref)? = obj["ref"] {
                extra["ref"] = .string(ref)
                extra["clicked"] = .bool(true)
            }
            return successPayload(obj: obj, action: action, extra: extra)

        case "left_click_drag":
            // Drags need both endpoints as pixel coordinates. If either
            // is missing or only `ref` is supplied, defer to JS.
            guard obj["coordinate"] != nil, !isJSONNull(obj["coordinate"]),
                  obj["start_coordinate"] != nil, !isJSONNull(obj["start_coordinate"]) else {
                return nil
            }
            let viewportStart = try requireCoordinate(obj["start_coordinate"], field: "start_coordinate", action: action)
            let viewportEnd = try requireCoordinate(obj["coordinate"], field: "coordinate", action: action)
            let modifiers = try parseModifiers(obj["modifiers"])
            let pid = try requireSafariPid()
            // Drag uses the same per-tab resolve hop as click — window
            // identification must be per-tab to handle multi-window
            // sessions correctly. Tolerate resolve failure and fall back
            // to AX-only translation.
            let resolved: ResolveOnlyResult
            do {
                resolved = try await resolveOnly(action: action, tabId: obj["tabId"], ref: nil)
            } catch {
                logger.warning(
                    "resolveOnly failed for \(action); falling back to AX-only: \(String(describing: error), privacy: .public)"
                )
                resolved = ResolveOnlyResult(windowScreenRect: nil, coordinate: nil)
            }
            let webAreaFrame = try requireWebAreaFrame(
                windowScreenRect: resolved.windowScreenRect,
                pid: pid,
                action: action
            )
            let screenStart = SafariUIQueries.viewportToScreen(viewportStart, webAreaFrame: webAreaFrame)
            let screenEnd = SafariUIQueries.viewportToScreen(viewportEnd, webAreaFrame: webAreaFrame)
            if let windowRect = resolved.windowScreenRect {
                try checkSetMainWindow(pid: pid, matchingScreenRect: windowRect)
            }
            try bridge.mouseDrag(from: screenStart, to: screenEnd, modifiers: modifiers, targetPid: pid)
            return successPayload(obj: obj, action: action, extra: [
                "start_coordinate": jsonCoordinate(viewportStart),
                "coordinate":       jsonCoordinate(viewportEnd)
            ])

        case "type":
            guard case let .string(text)? = obj["text"] else {
                throw BridgeError.invalidInput("computer.type: text must be a string")
            }
            // Cap input length so an adversarial tool call can't allocate
            // millions of CGEvents on a single invocation. The cap is
            // generous (16 KiB) — well above any realistic single typing
            // burst — but bounded.
            if text.count > Self.maxTypeLength {
                throw BridgeError.invalidInput(
                    "computer.type: text length \(text.count) exceeds maximum of \(Self.maxTypeLength) characters"
                )
            }
            let pid = try requireSafariPid()
            // Type with no coordinate still needs to make the target
            // tab's window key — otherwise keystrokes land in whatever
            // tab was previously focused in some Safari window. The
            // resolve-only hop activates the tab AND returns the
            // window's screen rect, which we use to find the matching
            // AX window via `setMainSafariWindow`. Best-effort: if the
            // resolve hop fails (transient executeScript error, tab
            // gone, etc.) we proceed with the input synthesis anyway —
            // events still reach Safari via postToPid, just possibly
            // the wrong window.
            try await focusTargetWindow(action: action, tabId: obj["tabId"], pid: pid)
            try bridge.type(text: text, targetPid: pid)
            return successPayload(obj: obj, action: action, extra: [
                "typed":  .bool(true),
                "method": .string("native")
            ])

        case "key":
            guard case let .string(text)? = obj["text"] else {
                throw BridgeError.invalidInput("computer.key: text must be a string naming the key (e.g. \"Return\", \"cmd+a\", or space-separated like \"Backspace Backspace Delete\")")
            }
            let times = try parseRepeat(obj["repeat"])
            // Schema allows space-separated key sequences. Parse each
            // token as `modifier+modifier+key`. Pressing the whole
            // sequence is one logical "press"; `repeat` multiplies the
            // sequence as a unit (so "Tab Enter" with repeat=3 presses
            // Tab,Enter,Tab,Enter,Tab,Enter).
            let tokens = try parseKeySequence(text, bridge: bridge)
            let pid = try requireSafariPid()
            try await focusTargetWindow(action: action, tabId: obj["tabId"], pid: pid)
            for _ in 0..<times {
                for (keyCode, modifiers) in tokens {
                    try bridge.pressKey(keyCode, modifiers: modifiers, times: 1, targetPid: pid)
                }
            }
            return successPayload(obj: obj, action: action, extra: [
                "pressed": .string(text),
                "repeat":  .int(Int64(times))
            ])

        default:
            // Anything not in the native subset (screenshot, wait, scroll,
            // scroll_to, hover, zoom) is served by the JS handler.
            return nil
        }
    }

    /// Make the target tab's window the AX-key window WITHOUT bringing
    /// Safari to the foreground. Used by `type` and `key` to ensure
    /// keystrokes route to the requested tab even when another Safari
    /// window is frontmost.
    ///
    /// Throws `BridgeError.targetWindowMinimized` or `.targetWindowNotReachable`
    /// when AX detects the matched window cannot be made main — typing
    /// keystrokes into a minimized or off-Space window would silently
    /// route them to whatever window was previously focused, which is
    /// worse than failing loudly with a remediation hint.
    ///
    /// Soft failures (resolve hop throws, JS returns no rect, no
    /// overlapping AX window) are logged and tolerated — the
    /// user-visible worst case is the same as the pre-fix behavior
    /// (events route to whatever Safari window was previously focused).
    private func focusTargetWindow(action: String, tabId: JSONValue?, pid: pid_t) async throws {
        let resolved: ResolveOnlyResult
        do {
            resolved = try await resolveOnly(action: action, tabId: tabId, ref: nil)
        } catch {
            logger.warning(
                "focusTargetWindow: resolveOnly failed for \(action); proceeding without window focus: \(String(describing: error), privacy: .public)"
            )
            return
        }
        guard let rect = resolved.windowScreenRect else {
            // Page-world locked down enough to hide screenX/Y.
            // Proceed without window-focus correction.
            return
        }
        try checkSetMainWindow(pid: pid, matchingScreenRect: rect)
    }

    /// Set the matching Safari AX window as main and translate the
    /// outcome into a thrown `BridgeError` when the failure is one
    /// that the user can act on (minimized, off-Space). `.noMatch`
    /// is logged but not thrown — that's a soft failure equivalent
    /// to the pre-fix behavior (events still reach Safari via
    /// postToPid, just possibly to the wrong window).
    private func checkSetMainWindow(pid: pid_t, matchingScreenRect rect: CGRect) throws {
        let outcome = SafariUIQueries.setMainSafariWindow(pid: pid, matchingScreenRect: rect)
        switch outcome {
        case .set:
            return
        case .noMatch:
            // No AX window overlaps the requested rect. This is rare
            // (the JS hop ran in the target tab's content world, so a
            // missing window would mean the user closed it between
            // the JS hop and the AX query). Soft-fail: proceed and
            // let the user-visible worst case be the same as pre-fix.
            logger.info(
                "setMainSafariWindow: no AX window overlapped \(String(describing: rect), privacy: .public); proceeding without window focus"
            )
        case .minimized:
            throw BridgeError.targetWindowMinimized
        case .notReachable:
            throw BridgeError.targetWindowNotReachable
        }
    }

    /// Look up the AX WebArea frame to use as the viewport origin for
    /// coordinate translation. When the JS hop supplied a
    /// `windowScreenRect`, we scope the AX lookup to the matching window
    /// (multi-window safe). Otherwise we fall back to AX front-window
    /// WebArea — which is the only option when the page-world hid
    /// `window.screenX`. In both cases we surface a distinct
    /// `BridgeError` if the AX call cannot produce a frame.
    private func requireWebAreaFrame(
        windowScreenRect: CGRect?,
        pid: pid_t,
        action: String
    ) throws -> CGRect {
        guard PermissionsHelper.isAccessibilityGranted() else {
            throw BridgeError.accessibilityDenied
        }
        guard SafariUIQueries.safariPid() != nil else {
            throw BridgeError.safariNotRunning
        }
        if let windowRect = windowScreenRect {
            // Primary path: scope WebArea lookup to the JS-identified
            // window. This is the only path that yields a correct
            // viewport origin in multi-window sessions OR when the
            // window has a vertical tab sidebar (left-side chrome that
            // shifts the WebArea right of the window origin).
            if let frame = SafariUIQueries.safariWebAreaScreenFrame(
                forWindowOf: pid,
                matchingScreenRect: windowRect
            ) {
                return frame
            }
            // No overlapping window or no WebArea descendant — surface
            // the structural failure rather than guessing.
            if SafariUIQueries.safariHasAnyWindow(pid: pid) {
                throw BridgeError.webAreaNotFound
            }
            throw BridgeError.noActiveWindow
        }
        return try requireWebAreaFrameFallback(pid: pid, action: action)
    }

    /// Payload returned by the JS `_resolveOnly` short-circuit. Carries
    /// the target tab's WINDOW rect in global screen coordinates AND
    /// (when `ref` was supplied) the ref's resolved rect-center
    /// coordinate in viewport CSS pixels.
    ///
    /// Why window-rect (not viewport-rect): JS reports
    /// `window.screenX/Y/outerWidth/outerHeight` — the OUTER window
    /// bounds, which uniquely identify a window without depending on
    /// chrome-symmetry assumptions (which break on Safari sidebars).
    /// Swift uses this rect to find the matching AX window and then
    /// descends into that window's AX hierarchy to read the precise
    /// AXWebArea position, which IS the viewport origin. Clean
    /// separation: JS owns window identity, Swift owns intra-window
    /// geometry.
    struct ResolveOnlyResult {
        let windowScreenRect: CGRect?
        let coordinate: CGPoint?
    }

    /// Ask the JS-side `computer` handler to resolve viewport geometry
    /// (and optionally a `ref`'s rect-center) for the target tab WITHOUT
    /// dispatching synthetic events. Used by every native CGEvent
    /// dispatch (click-family, drag, type, key) to:
    ///   1. Get the target tab's viewport-in-screen rect so coordinate
    ///      translation is per-tab correct (multi-window safe).
    ///   2. Resolve any `ref` to its bounding-rect center.
    ///   3. Activate the target tab in its window via
    ///      `chrome.tabs.update({active: true})` so subsequent
    ///      keystrokes land in the right place. The JS handler does
    ///      this on every `_resolveOnly` call.
    ///
    /// The `_resolveOnly` flag is invisible to MCP clients (stripped at
    /// the MCP-server boundary in `MCPServer.swift`); only this
    /// dispatcher-originated call path can set it.
    ///
    /// `dispatchViaSafariOverride`, when set, replaces the real IPC
    /// hop. Tests use it to feed synthetic responses.
    private func resolveOnly(
        action: String,
        tabId: JSONValue?,
        ref: JSONValue?
    ) async throws -> ResolveOnlyResult {
        // Modifiers, start_coordinate, text, etc. are deliberately
        // OMITTED from the resolve-only payload. The JS resolve path
        // doesn't dispatch DOM events — it only reads geometry and
        // (optionally) resolves a ref — so it would do nothing with
        // those fields. Keeping the payload minimal also avoids
        // exposing dispatcher-side state (modifier mask, drag start)
        // to the page-world resolution code.
        var resolveObj: [String: JSONValue] = [
            "action":       .string(action),
            "_resolveOnly": .bool(true)
        ]
        if let tabId = tabId { resolveObj["tabId"] = tabId }
        if let ref = ref { resolveObj["ref"] = ref }

        let result: JSONValue
        if let override = dispatchViaSafariOverride {
            result = try await override("computer", .object(resolveObj))
        } else {
            result = try await dispatchViaSafari(name: "computer", params: .object(resolveObj))
        }

        guard case let .object(resp) = result else {
            throw DispatchError.internalError(
                "resolve-only: JS returned non-object for action \(action)"
            )
        }

        var coord: CGPoint?
        if case let .array(arr)? = resp["coordinate"], arr.count == 2 {
            let x = try numericDouble(arr[0], context: "resolve-only coordinate[0]")
            let y = try numericDouble(arr[1], context: "resolve-only coordinate[1]")
            coord = CGPoint(x: x, y: y)
        }

        // Accept the new `windowScreenRect` name first; fall back to the
        // legacy `viewportScreenRect` for backward compatibility with
        // older extension JS that hasn't been rebuilt yet. Either field
        // carries the same wire shape (x, y, width, height); semantic
        // shift is that the new field reports the OUTER window rect
        // (screenX/Y + outerWidth/Height) for AX-window matching, while
        // the old field reported a chrome-adjusted viewport rect that
        // mis-handled vertical sidebars.
        let rectField: JSONValue?
        if let v = resp["windowScreenRect"] {
            rectField = v
        } else {
            rectField = resp["viewportScreenRect"]
        }
        var rect: CGRect?
        if case let .object(rectObj)? = rectField {
            let rx = try numericDouble(rectObj["x"] ?? .null, context: "windowScreenRect.x")
            let ry = try numericDouble(rectObj["y"] ?? .null, context: "windowScreenRect.y")
            let rw = try numericDouble(rectObj["width"] ?? .null, context: "windowScreenRect.width")
            let rh = try numericDouble(rectObj["height"] ?? .null, context: "windowScreenRect.height")
            rect = CGRect(x: rx, y: ry, width: rw, height: rh)
        }

        return ResolveOnlyResult(windowScreenRect: rect, coordinate: coord)
    }

    /// Look up Safari's PID; throw `BridgeError.safariNotRunning` if
    /// Safari isn't currently running. The dispatcher's cold-launch
    /// pre-check normally takes care of launching Safari before we reach
    /// the native fast-path, but tool calls that go directly to native
    /// dispatch (e.g. unit tests, or warm-Safari paths after a recent
    /// quit) can still hit this — surface a clean
    /// `browser_unavailable` rather than letting `postToPid(0)` silently
    /// fail.
    private func requireSafariPid() throws -> pid_t {
        guard let pid = SafariUIQueries.safariPid() else {
            throw BridgeError.safariNotRunning
        }
        return pid
    }

    /// AX-only fallback for the viewport origin: looks up Safari's
    /// front-window `AXWebArea` frame. Reached when the JS
    /// `_resolveOnly` hop didn't return a window rect (page-world
    /// hid `window.screenX/Y`) or when the resolve hop threw and the
    /// caller chose to fall back rather than propagate.
    ///
    /// Limitation: in multi-window Safari sessions this returns the
    /// FIRST AX window's WebArea — which may not be the target tab's
    /// window. The window-scoped variant
    /// (`safariWebAreaScreenFrame(forWindowOf:matchingScreenRect:)`)
    /// is preferred when a JS window rect is available.
    ///
    /// Failure classification — we deliberately surface DISTINCT
    /// `BridgeError` variants so user-facing remediation messages match
    /// the actual cause:
    ///
    ///   - Accessibility denied → `accessibilityDenied`. The bridge's
    ///     permission check would normally catch this, but the AX read
    ///     here happens before the bridge call.
    ///   - Safari not running → `safariNotRunning` (different message
    ///     than "no window": prompts the user to LAUNCH Safari).
    ///   - Safari running but no AX windows → `noActiveWindow` (prompts
    ///     the user to OPEN or restore a window).
    ///   - Safari running with windows but no `AXWebArea` →
    ///     `webAreaNotFound` (prompts the user to resize or switch
    ///     tabs — usually means an AX-tree transition window).
    private func requireWebAreaFrameFallback(pid: pid_t, action: String) throws -> CGRect {
        guard PermissionsHelper.isAccessibilityGranted() else {
            throw BridgeError.accessibilityDenied
        }
        // Re-check Safari presence: requireSafariPid is called by every
        // entry point but the PID could have gone stale between then
        // and now (Safari quit mid-call). Cheap to re-check.
        guard SafariUIQueries.safariPid() != nil else {
            throw BridgeError.safariNotRunning
        }
        // Walk the AX hierarchy. `safariWebAreaScreenFrame` returns nil
        // for several distinguishable failure modes — split them out
        // here so the wire error code matches the actual cause.
        if let frame = SafariUIQueries.safariWebAreaScreenFrame(pid: pid) {
            return frame
        }
        // Distinguish "no windows" from "windows but no WebArea" by
        // querying the AX window list directly. This is a single AX
        // round-trip and runs only on the rare fallback path.
        if SafariUIQueries.safariHasAnyWindow(pid: pid) {
            throw BridgeError.webAreaNotFound
        }
        throw BridgeError.noActiveWindow
    }

    /// Maximum characters accepted by `computer.type` in a single tool
    /// invocation. Picked so that even a worst-case (one CGEvent pair per
    /// grapheme) burst stays bounded. Larger payloads should be split by
    /// the caller — that's also nicer for screen-reader / IME flows.
    static let maxTypeLength = 16384

    /// True iff `value` is nil-or-`.null` (the JSON `null` sentinel).
    /// Used by click-family routing to treat an explicit `null` the same
    /// as a missing field.
    private func isJSONNull(_ value: JSONValue?) -> Bool {
        guard let value = value else { return true }
        if case .null = value { return true }
        return false
    }

    private func dispatchResizeWindowNatively(params: JSONValue) throws -> JSONValue? {
        guard let bridge = windowBridge else { return nil }
        guard case let .object(obj) = params else { return nil }

        let width = try parsePositiveInt(obj["width"], field: "width")
        let height = try parsePositiveInt(obj["height"], field: "height")
        try bridge.resizeSafariWindow(width: width, height: height)

        var result: [String: JSONValue] = [
            "width":  .int(Int64(width)),
            "height": .int(Int64(height))
        ]
        if case let .int(tabId) = obj["tabId"] ?? .null {
            result["tabId"] = .int(tabId)
        } else if case let .double(tabId) = obj["tabId"] ?? .null {
            result["tabId"] = .int(Int64(tabId))
        }
        return .object(result)
    }

    // MARK: - Native dispatch helpers

    private func successPayload(
        obj: [String: JSONValue],
        action: String,
        extra: [String: JSONValue]
    ) -> JSONValue {
        var out: [String: JSONValue] = [
            "ok":     .bool(true),
            "action": .string(action)
        ]
        if let tabId = obj["tabId"] {
            out["tabId"] = tabId
        }
        for (k, v) in extra {
            out[k] = v
        }
        return .object(out)
    }

    private func requireCoordinate(_ value: JSONValue?, field: String, action: String) throws -> CGPoint {
        guard case let .array(arr) = value ?? .null, arr.count == 2 else {
            throw BridgeError.invalidInput("computer.\(action): \(field) must be a 2-element [x, y] array")
        }
        let x = try numericDouble(arr[0], context: "\(field)[0]")
        let y = try numericDouble(arr[1], context: "\(field)[1]")
        return CGPoint(x: x, y: y)
    }

    private func numericDouble(_ value: JSONValue, context: String) throws -> Double {
        switch value {
        case .int(let v):    return Double(v)
        case .double(let v): return v
        default:
            throw BridgeError.invalidInput("\(context) must be a number")
        }
    }

    private func parsePositiveInt(_ value: JSONValue?, field: String) throws -> Int {
        guard let value = value else {
            throw BridgeError.invalidInput("\(field) is required")
        }
        let asDouble: Double
        switch value {
        case .int(let v):    asDouble = Double(v)
        case .double(let v): asDouble = v
        default:
            throw BridgeError.invalidInput("\(field) must be a number")
        }
        guard asDouble > 0, asDouble.isFinite else {
            throw BridgeError.invalidInput("\(field) must be a positive number, got \(asDouble)")
        }
        return Int(asDouble)
    }

    /// `repeat` is documented in the schema as "a positive integer between
    /// 1 and 100". A fractional value (e.g. 1.5) was previously truncated
    /// silently to 1 — confusing and a footgun for typo'd inputs. We now
    /// reject anything that isn't an exact integer in the closed range
    /// [1, 100]. Missing/null defaults to 1.
    private func parseRepeat(_ value: JSONValue?) throws -> Int {
        guard let value = value else { return 1 }
        if case .null = value { return 1 }
        let asInt: Int64
        switch value {
        case .int(let v):
            asInt = v
        case .double(let v):
            guard v.isFinite else {
                throw BridgeError.invalidInput("repeat must be a finite integer between 1 and 100, got \(v)")
            }
            // Reject non-integer doubles: 1.0 OK, 1.5 not.
            guard v.rounded() == v else {
                throw BridgeError.invalidInput("repeat must be an integer between 1 and 100, got \(v)")
            }
            asInt = Int64(v)
        default:
            throw BridgeError.invalidInput("repeat must be an integer between 1 and 100")
        }
        guard asInt >= 1, asInt <= 100 else {
            throw BridgeError.invalidInput("repeat must be an integer between 1 and 100, got \(asInt)")
        }
        return Int(asInt)
    }

    /// Parse a "modifiers" string like "cmd+shift" into CGEventFlags.
    /// Empty / nil yields no modifiers. Unknown tokens throw
    /// `BridgeError.invalidInput` — matches the MCP schema.
    private func parseModifiers(_ value: JSONValue?) throws -> CGEventFlags {
        guard let value = value else { return [] }
        if case .null = value { return [] }
        guard case let .string(raw) = value else {
            throw BridgeError.invalidInput("modifiers must be a string")
        }
        if raw.isEmpty { return [] }
        var flags: CGEventFlags = []
        for token in raw.lowercased().split(separator: "+") {
            switch token {
            case "ctrl", "control":              flags.insert(.maskControl)
            case "shift":                        flags.insert(.maskShift)
            case "alt", "option", "opt":         flags.insert(.maskAlternate)
            case "cmd", "meta", "command",
                 "win", "windows":               flags.insert(.maskCommand)
            default:
                throw BridgeError.invalidInput("unknown modifier: \(token)")
            }
        }
        return flags
    }

    /// Parse a key spec line like "Return", "cmd+a", "ctrl+shift+t" using
    /// the bridge's keycode map for the trailing token. The leading
    /// tokens (if any) are modifiers. This is the per-token parser used
    /// by `parseKeySequence` below — by itself it does *not* split on
    /// whitespace.
    private func parseKeySpec(_ raw: String, bridge: InputEventBridge) throws -> (CGKeyCode, CGEventFlags) {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else {
            throw BridgeError.invalidInput("key text is empty")
        }
        let parts = trimmed.split(separator: "+").map { String($0) }
        guard let last = parts.last else {
            throw BridgeError.invalidInput("key text has no key name")
        }
        var flags: CGEventFlags = []
        for token in parts.dropLast().map({ $0.lowercased() }) {
            switch token {
            case "ctrl", "control":              flags.insert(.maskControl)
            case "shift":                        flags.insert(.maskShift)
            case "alt", "option", "opt":         flags.insert(.maskAlternate)
            case "cmd", "meta", "command",
                 "win", "windows":               flags.insert(.maskCommand)
            default:
                throw BridgeError.invalidInput("unknown modifier in key spec: \(token)")
            }
        }
        let keyCode = try bridge.keyCode(forName: last)
        return (keyCode, flags)
    }

    /// Parse a `key` action's `text` field. The schema explicitly allows
    /// space-separated sequences (e.g. "Backspace Backspace Delete") in
    /// addition to single keys ("Return") and modifier+key combos
    /// ("cmd+a"). Splits on whitespace first, then parses each token via
    /// `parseKeySpec`. Returns at least one entry; throws on empty input.
    private func parseKeySequence(_ raw: String, bridge: InputEventBridge) throws -> [(CGKeyCode, CGEventFlags)] {
        // Split on any run of whitespace, then drop empty pieces (handles
        // leading/trailing/double spaces gracefully).
        let pieces = raw.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !pieces.isEmpty else {
            throw BridgeError.invalidInput("computer.key: text is empty")
        }
        var out: [(CGKeyCode, CGEventFlags)] = []
        out.reserveCapacity(pieces.count)
        for piece in pieces {
            out.append(try parseKeySpec(piece, bridge: bridge))
        }
        return out
    }

    private func jsonCoordinate(_ point: CGPoint) -> JSONValue {
        .array([.double(point.x), .double(point.y)])
    }

    /// Translate a `BridgeError` into the dispatcher's `DispatchError` so
    /// the MCP layer can map it to a stable wire-level error code. This
    /// is the contract that turns "Accessibility denied" into a
    /// `permission_denied` response — without it the MCP client sees a
    /// silent no-op.
    private func mapBridgeError(_ error: BridgeError) -> DispatchError {
        let code: MailboxErrorCode
        switch error.errorCode {
        case "permission_denied":    code = .permissionDenied
        case "invalid_params":       code = .invalidParams
        case "internal_error":       code = .internalError
        case "browser_unavailable":  code = .browserUnavailable
        case "invariant_violation":  code = .invariantViolation
        default:                     code = .internalError
        }
        var data: [String: JSONValue] = [:]
        switch error {
        case .accessibilityDenied:
            // `requires` is a machine-readable taxonomy entry — see
            // docs/PROTOCOL.md "Error data: the requires field". The
            // human-readable `hint` stays so existing UI that surfaces it
            // verbatim doesn't regress.
            data["requires"] = .string("accessibility_grant")
            data["hint"] = .string("Open System Settings > Privacy & Security > Accessibility and grant access to ClaudeSafariConnector.")
        case .appleEventsDenied(let bundleId, let overrideHint):
            data["requires"] = .string("apple_events_grant")
            // `overrideHint` (set on the 1002 path inside
            // `AppleScriptBridge.executeAppleScript`) wins over the default
            // System-Settings nudge so callers see Safari-specific remediation
            // instructions when the failure was Develop-menu-related, not a
            // TCC denial. The default covers -1743 and -10005.
            let hint = overrideHint
                ?? "Open System Settings > Privacy & Security > Automation and allow ClaudeSafariConnector to control \(bundleId)."
            data["hint"] = .string(hint)
            data["bundleId"] = .string(bundleId)
        case .appleScriptFailed(_, let osCode):
            data["appleScriptCode"] = .int(Int64(osCode))
        case .targetWindowMinimized:
            // Machine-readable taxonomy so callers can differentiate
            // a minimized-window error from other browser_unavailable
            // states (Safari quit, no AX window) without parsing the
            // human-readable description.
            data["requires"] = .string("unminimize_target_window")
            data["hint"] = .string(error.description)
        case .targetWindowNotReachable:
            // Off-Space / fullscreen-in-another-Space failure. The
            // remediation requires the user to switch Spaces — we
            // can't do it from sandboxed code without an entitlement
            // that's not granted to a Mac App Store binary.
            data["requires"] = .string("switch_to_target_window_space")
            data["hint"] = .string(error.description)
        default:
            break
        }
        let payload: JSONValue? = data.isEmpty ? nil : .object(data)
        return .toolError(code, error.description, payload)
    }
}
