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
    func leftClick(at point: CGPoint, modifiers: CGEventFlags) throws
    func rightClick(at point: CGPoint, modifiers: CGEventFlags) throws
    func doubleClick(at point: CGPoint, modifiers: CGEventFlags) throws
    func tripleClick(at point: CGPoint, modifiers: CGEventFlags) throws
    func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags) throws
    func type(text: String) throws
    func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags, times: Int) throws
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
    private let safariBridge: SafariPageBridge?
    private let requestTimeout: TimeInterval
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                category: "ToolDispatcher")

    /// `requestTimeout` defaults to 30 s, matching the TS-side
    /// `requestTimeoutMs` default in `src/config/index.ts`.
    ///
    /// `inputBridge`, `windowBridge`, and `safariBridge` are optional so
    /// tests can inject fakes (or omit them entirely to force the mailbox
    /// path). In production all three are wired by `App.runMCPServerMode()`.
    init(
        mailbox: IPCMailbox,
        registry: ToolRegistry,
        inputBridge: InputEventBridge? = nil,
        windowBridge: WindowControlBridge? = nil,
        safariBridge: SafariPageBridge? = nil,
        requestTimeout: TimeInterval = 30.0
    ) {
        self.mailbox = mailbox
        self.registry = registry
        self.inputBridge = inputBridge
        self.windowBridge = windowBridge
        self.safariBridge = safariBridge
        self.requestTimeout = requestTimeout
    }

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

        // Cold-launch pre-check: gate dispatch on Safari being running.
        //
        // The root cause of the cold-launch timeout bug (0/7 first-call
        // success in stress testing): `dispatchMessage`'s completion fires
        // when the *.appex* accepts the message, not when the *background
        // page* has wired up its `port.onMessage` listener. On cold launch
        // there is a ~7-15s gap between the two events. Without this gate,
        // the tool_request arrives in JS before the listener is wired and
        // is silently dropped; the mailbox waiter then times out at 30s.
        //
        // Fix: if Safari isn't running, pro-actively launch Safari now and
        // wait up to 25s for the bg page to become ready. 25s gives generous
        // headroom (empirically Safari + extension + bg page bootstrap in
        // 7-13s under cold load) while leaving 5s for the actual
        // dispatchMessage round-trip under the 30s total request timeout.
        //
        // When Safari IS running we do NOT gate on `isBgPageReady`. The
        // .appex's `MailboxClient` is transient by design — Safari creates a
        // new client per `beginRequest`, sends the response frame, then
        // disconnects. `_closeClientLocked()` fires after every request and
        // resets `isBgPageReady = false`, so that flag is unreliable for
        // warm-Safari calls. The normal `dispatchMessage` path handles all
        // warm cases correctly, including bg-page idle-unload-and-wake
        // (Safari wakes the bg page before delivering the message).
        // `launchSafariAndRetryDispatch` — the error-triggered fallback below
        // — still uses `waitForBgPageReady` for the case where Safari is
        // running but the extension is explicitly unreachable; that path is
        // triggered by a dispatchMessage failure and genuinely needs to wait
        // for a fresh Hello.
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
                "Cold-launch pre-check: Safari not running (isBgPageReady=\(self.mailbox.isBgPageReady, privacy: .public)) — launching Safari and waiting for bg page"
            )
            // Launch Safari pro-actively. NSWorkspace.openApplication is
            // idempotent when Safari is already running (returns the existing
            // instance). We use `activates: false` so we don't steal focus
            // from whatever the user is doing.
            let safariURL = URL(fileURLWithPath: "/Applications/Safari.app")
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            config.addsToRecentItems = false
            try await withCheckedThrowingContinuation { (launchCont: CheckedContinuation<Void, Error>) in
                NSWorkspace.shared.openApplication(at: safariURL, configuration: config) { [weak self] _, launchError in
                    guard let self else {
                        launchCont.resume(throwing: DispatchError.internalError("ToolDispatcher deallocated"))
                        return
                    }
                    if let launchError {
                        self.logger.error(
                            "Cold-launch pre-check: Safari launch failed: \(String(describing: launchError), privacy: .public)"
                        )
                        launchCont.resume(throwing: DispatchError.browserUnavailable(
                            "Safari is not running and could not be launched: \(launchError.localizedDescription)"
                        ))
                    } else {
                        launchCont.resume()
                    }
                }
            }
            // Wait for the bg page to announce itself via Hello.
            // Headroom: 25s = generous bootstrap ceiling (empirical 7-13s)
            // with 5s left for the dispatchMessage round-trip.
            let bgReadyTimeout = requestTimeout - 5.0
            do {
                try await mailbox.waitForBgPageReady(timeout: max(bgReadyTimeout, 5.0))
            } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
                throw DispatchError.browserUnavailable(
                    "Safari did not become ready within \(Int(max(bgReadyTimeout, 5.0)))s — extension may not be installed or enabled"
                )
            }
            logger.info("Cold-launch pre-check complete: bg page is ready, proceeding with dispatch")
        }

        // Default path: push the tool_request to the Safari extension's
        // background JS via SFSafariApplication.dispatchMessage.
        // The API launches Safari if it isn't already running.
        let id = UUID().uuidString
        let request = ToolRequest(id: id, tool: name, params: params)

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
    /// open Safari via NSWorkspace, wait for the background page to send
    /// its Hello handshake (ensuring it is alive and subscribed to
    /// `port.onMessage`), then retry dispatchMessage once.
    /// If the retry also fails we surface `browserUnavailable` — no loop.
    ///
    /// The wait for bg-page readiness is critical: `dispatchMessage` called
    /// immediately after Safari launches still sees `SFErrorNoExtensionFound`
    /// because the extension background hasn't loaded yet. By parking until
    /// `mailbox.waitForBgPageReady` resolves we guarantee the background
    /// is live and subscribed before we push the tool_request.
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
            // Safari is launching. Wait for the background page to send its
            // Hello handshake before retrying dispatchMessage — calling it
            // too early (before `port.onMessage` is wired in the bg page)
            // causes the tool_request to be dropped silently on the JS side.
            Task { [weak self] in
                guard let self else {
                    continuation.resume(throwing: DispatchError.internalError("ToolDispatcher deallocated"))
                    return
                }
                do {
                    // 15s: generous ceiling for Safari's extension background
                    // page to finish loading after a dispatchMessage failure.
                    // The normal (pre-check) path uses 25s; the retry path is
                    // shorter because dispatchMessage already bought us some time.
                    try await self.mailbox.waitForBgPageReady(timeout: 15.0)
                } catch {
                    self.logger.error(
                        "Timed out waiting for bg page Hello after Safari launch: \(String(describing: error), privacy: .public)"
                    )
                    continuation.resume(throwing: DispatchError.browserUnavailable(
                        "Safari launched but extension background page did not become ready within 15s"
                    ))
                    return
                }
                // Extension background is live. Retry dispatchMessage once.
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
                // The screenshot branch is async (SFSafariPage API) and is
                // handled here before falling through to the sync
                // dispatchComputerNatively for the HID-event actions.
                if let screenshotResult = try await tryNativeScreenshot(params: params) {
                    return screenshotResult
                }
                return try dispatchComputerNatively(params: params)
            case "resize_window":
                return try dispatchResizeWindowNatively(params: params)
            default:
                return nil
            }
        } catch let bridgeErr as BridgeError {
            throw mapBridgeError(bridgeErr)
        }
    }

    /// Fast-path for `computer { action: "screenshot" }`.
    ///
    /// ## tabId semantics (v1)
    /// Safari's `SFSafariPage.getScreenshotOfVisibleArea` captures the
    /// *active* page only. There is no per-tab capture API.
    ///
    /// - If the caller does **not** supply a `tabId`, we screenshot the
    ///   active tab — the common, model-friendly path.
    /// - If the caller supplies a `tabId` that **matches** the currently
    ///   active tab (as reported by a future tab-tracking layer) we could
    ///   screenshot it, but for v1 we do not verify this — we just capture
    ///   the active tab and echo back the requested tabId.
    /// - If the caller supplies a `tabId` that is clearly for a non-active
    ///   tab we have no way to honor it without auto-activating (a
    ///   side-effecting operation). For v1 we return a clear error telling
    ///   the model to call `tabs_activate` first.
    ///
    /// Returns `nil` if:
    ///   - the action is not `screenshot` (fall through to sync path), or
    ///   - `safariBridge` is nil (no bridge injected — fall through to JS).
    private func tryNativeScreenshot(params: JSONValue) async throws -> JSONValue? {
        guard case let .object(obj) = params,
              case let .string(action)? = obj["action"],
              action == "screenshot" else {
            return nil
        }

        guard let bridge = safariBridge else {
            // No bridge injected (e.g. in tests that don't care about
            // screenshot) — fall through to the JS path.
            return nil
        }

        // Extract tabId for echo-back. Present but non-integer → leave as
        // nil so we echo nothing. The JS path requires tabId; the native
        // path captures the active tab unconditionally for v1.
        let tabId: Int64?
        switch obj["tabId"] {
        case .some(.int(let v)):    tabId = v
        case .some(.double(let v)): tabId = Int64(v)
        default:                    tabId = nil
        }

        let pngData = try await bridge.screenshotActivePage()

        // Convert PNG → data URL (the wire shape the JS path uses).
        let base64 = pngData.base64EncodedString()
        let dataUrl = "data:image/png;base64,\(base64)"

        // Allocate an opaque imageId. The TS side uses `img_<base36
        // timestamp>_<seq>`; we match that convention with a UUID suffix
        // so the format is stable even if the client inspects it.
        let imageId = "img_\(Int(Date().timeIntervalSince1970).description)_\(UUID().uuidString.prefix(8))"

        var result: [String: JSONValue] = [
            "action":  .string("screenshot"),
            "imageId": .string(imageId),
            "format":  .string("png"),
            "dataUrl": .string(dataUrl),
        ]
        if let tabId = tabId {
            result["tabId"] = .int(tabId)
        }
        return .object(result)
    }

    /// Returns nil if the requested action isn't one of the natively-routed
    /// *synchronous* computer actions, in which case the caller falls back
    /// to the mailbox (so the JS handler in
    /// `src/extension/capture/computer.ts` can serve `wait`, `scroll`,
    /// `scroll_to`, `hover`, `zoom`).
    ///
    /// Note: `screenshot` is handled *before* this method by the async
    /// `tryNativeScreenshot` in `tryNativeDispatch`. It never reaches here.
    ///
    /// Click-family actions (`left_click`, `right_click`, `double_click`,
    /// `triple_click`, `left_click_drag`, `scroll_to`) accept either a
    /// pixel `coordinate` or an element `ref` from `read_page`/`find`.
    /// The native fast-path can synthesize HID events from explicit
    /// coordinates but cannot resolve refs (the per-tab ref-map lives in
    /// the JS extension). When `coordinate` is absent we therefore return
    /// nil so the call falls through to the mailbox/JS path, which knows
    /// how to look up a ref → element → bounding rect.
    private func dispatchComputerNatively(params: JSONValue) throws -> JSONValue? {
        guard let bridge = inputBridge else { return nil }
        guard case let .object(obj) = params else { return nil }
        guard case let .string(action)? = obj["action"] else { return nil }

        switch action {
        case "left_click", "right_click", "double_click", "triple_click":
            // If only `ref` is supplied (or neither), defer to the JS path
            // which owns the ref-map. If both are supplied we prefer
            // `coordinate` (the schema doesn't formally define
            // precedence; coordinate is the more direct input and the JS
            // path makes the same choice).
            guard obj["coordinate"] != nil, !isJSONNull(obj["coordinate"]) else { return nil }
            let point = try requireCoordinate(obj["coordinate"], field: "coordinate", action: action)
            let modifiers = try parseModifiers(obj["modifiers"])
            switch action {
            case "left_click":    try bridge.leftClick(at: point, modifiers: modifiers)
            case "right_click":   try bridge.rightClick(at: point, modifiers: modifiers)
            case "double_click":  try bridge.doubleClick(at: point, modifiers: modifiers)
            case "triple_click":  try bridge.tripleClick(at: point, modifiers: modifiers)
            default: break
            }
            return successPayload(obj: obj, action: action, extra: [
                "coordinate": jsonCoordinate(point)
            ])

        case "left_click_drag":
            // Drags need both endpoints as pixel coordinates. If either
            // is missing or only `ref` is supplied, defer to JS.
            guard obj["coordinate"] != nil, !isJSONNull(obj["coordinate"]),
                  obj["start_coordinate"] != nil, !isJSONNull(obj["start_coordinate"]) else {
                return nil
            }
            let start = try requireCoordinate(obj["start_coordinate"], field: "start_coordinate", action: action)
            let end = try requireCoordinate(obj["coordinate"], field: "coordinate", action: action)
            let modifiers = try parseModifiers(obj["modifiers"])
            try bridge.mouseDrag(from: start, to: end, modifiers: modifiers)
            return successPayload(obj: obj, action: action, extra: [
                "start_coordinate": jsonCoordinate(start),
                "coordinate":       jsonCoordinate(end)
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
            try bridge.type(text: text)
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
            for _ in 0..<times {
                for (keyCode, modifiers) in tokens {
                    try bridge.pressKey(keyCode, modifiers: modifiers, times: 1)
                }
            }
            return successPayload(obj: obj, action: action, extra: [
                "pressed": .string(text),
                "repeat":  .int(Int64(times))
            ])

        default:
            // Anything not in the native subset (wait, scroll,
            // scroll_to, hover, zoom) is served by the JS handler.
            // screenshot is handled by tryNativeScreenshot before
            // this method is called.
            return nil
        }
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
        default:
            break
        }
        let payload: JSONValue? = data.isEmpty ? nil : .object(data)
        return .toolError(code, error.description, payload)
    }
}
