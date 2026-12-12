import AppKit
import CoreGraphics
import Foundation
import os.log
import SafariServices

/// Synthesizes raw keyboard and mouse input with a deliberate transport
/// split between the two input classes:
///
/// **Keyboard** (`computer.key`, `computer.type`): `CGEvent.postToPid(safariPid)`
/// — delivers keystrokes directly to Safari's PID in the background.
/// Safari does NOT need to be the frontmost app; `postToPid` bypasses
/// the key-window requirement for keyboard events.
///
/// **Mouse fast-path** (`left_click`, `right_click`, `double_click`,
/// `triple_click`, `hover`, `scroll`): `event.post(tap: .cghidEventTap)`
/// — injects into the HID event stream, which delivers to the **key
/// window** (the OS-level focused window). The key-window predicate
/// therefore requires Safari to BE the key window before the fast-path
/// fires; any miss falls back to JS synthetic DOM events (`isTrusted: false`).
///
/// `CGEvent.postToPid` is NOT used for mouse events. WebKit does not
/// hit-test `postToPid` mouse events reliably — clicks land at the wrong
/// point when Safari is not actively handling the delivery. The HID tap
/// route resolves this by delivering to the already-focused window at
/// the correct screen coordinate.
///
/// Conformance provided by `CGEventBridge`.
/// Concrete impls live in `app/ClaudeSafariConnector/Bridges/*.swift`.
protocol InputEventBridge: AnyObject {
    // MARK: - Mouse methods (key-window fast-path + test seam)
    //
    // Called on the trusted-CGEvent fast path when the target tab's
    // window is already the key window of a frontmost Safari (see
    // `ToolDispatcher.dispatchComputerNatively` and project task #126).
    // Also serve as a test seam to assert these methods are NOT called
    // when the key-window predicate is false.
    //
    // The input actions are `async`: `CGEventBridge` runs each one under
    // its input lock (waiters suspend) and pauses by suspending.
    func leftClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) async throws
    func rightClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) async throws
    func doubleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) async throws
    func tripleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) async throws
    func mouseMove(to point: CGPoint, targetPid: pid_t) async throws
    func scroll(at point: CGPoint, deltaX: Int, deltaY: Int, targetPid: pid_t) async throws
    func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) async throws
    func type(text: String, targetPid: pid_t) async throws
    func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags, times: Int, targetPid: pid_t) async throws
    func keyCode(forName name: String) throws -> CGKeyCode
    /// Like ``keyCode(forName:)`` but returns an `(keyCode, implicitFlags)`
    /// tuple so shifted punctuation (`?`, `:`, `/`, …) can decompose into a
    /// base key plus an implicit `.maskShift`. Callers OR the implicit flags
    /// into any user-specified modifiers — `cmd+?` resolves to `cmd+shift+/`.
    /// See `CGEventBridge.decodeKeyName(_:)`.
    func decodeKeyName(_ name: String) throws -> (CGKeyCode, CGEventFlags)
}

/// The size of a window in points, as Safari reports it.
struct WindowSize: Equatable, Sendable {
    let width: Int
    let height: Int
}

/// Manipulates Safari windows. The dispatcher serves `resize_window`
/// through this bridge only: the WebExtension's `browser.windows.update`
/// does not resize the real window reliably from a Web Extension context.
///
/// Also exposes `setSafariWindowFront` — used by the `computer` native
/// fast-path to route ref-less keystrokes/clicks to the correct Safari
/// window in multi-window sessions WITHOUT bringing Safari to the macOS
/// foreground. This is the sandbox-compatible replacement for the AX-based
/// "set main window" approach (which a sandboxed app cannot perform on
/// another process — see `docs/ENTITLEMENTS.md`).
///
/// `frontWindowCurrentTabURL` is used by the mouse key-window predicate
/// to verify the front Safari window hosts the target tab before
/// dispatching trusted CGEvents.
///
/// Conformance is provided by `AppleScriptBridge`.
protocol WindowControlBridge: AnyObject {
    /// Resize the one Safari window whose selected tab's URL is
    /// `matchingTabURL`, to `width` x `height` with its top-left corner where it
    /// already is, and return the size the window has afterwards (read back
    /// from Safari, so a clamped or refused resize shows). Resizes nothing and
    /// throws `BridgeError.windowNotIdentified` unless exactly one window
    /// matches.
    func resizeSafariWindow(matchingTabURL: String, width: Int, height: Int) throws -> WindowSize
    /// Reorder Safari's internal window stack so that whichever window
    /// has a current tab whose URL equals `matchingTabURL` becomes the
    /// front-most window. Does NOT activate Safari at the macOS app level —
    /// keyboard focus stays with whatever app the user is currently using.
    ///
    /// URL match (rather than window-id match) is required because Web
    /// Extension `chrome.windows` ids and Safari AppleScript window ids
    /// are NOT the same numbers. See the implementation docstring on
    /// `AppleScriptBridge.setSafariWindowFront(matchingTabURL:)`.
    func setSafariWindowFront(matchingTabURL: String) throws
    /// Returns the URL of the current tab of Safari's front window.
    /// Used by the mouse key-window predicate gate. Any error → predicate
    /// false (JS fallback). Implementations must NOT call `activate`.
    func frontWindowCurrentTabURL() throws -> String
}

/// Routes MCP `tools/call` invocations to either:
///   - a native bridge (CGEvent / AppleScript), or
///   - the Safari extension via `SFSafariApplication.dispatchMessage` (the
///     common case). dispatchMessage pushes the tool_request directly to
///     the extension's background-script JS, bypassing the .appex
///     `MailboxClient` round-trip. Safari is launched automatically by the
///     API if not already running; an NSWorkspace fallback handles the case
///     where dispatchMessage itself reports a launch failure — 1 initial
///     attempt in `dispatchViaSafari` plus up to 3 retries inside
///     `launchSafariAndRetryDispatch`, for up to 4 total dispatchMessage
///     attempts. Independently, a request whose response is still awaited is
///     re-sent (at most twice) when the background page announces it just
///     opened its port (`resendOnStartupHello`).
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
    private let mouseLogger = Logger(subsystem: "com.rungie.claude-in-safari",
                                     category: "MouseFastPath")

    /// `requestTimeout` defaults to 30 s, matching the TS-side
    /// `requestTimeoutMs` default in `src/config/index.ts`.
    ///
    /// `inputBridge` and `windowBridge` are optional so tests can inject
    /// fakes (or omit them entirely to force the mailbox path). In
    /// production both are wired by `App.runWorkerMode()` (per-session) and
    /// `App.runDirectStdioMCP()` (single-session smoke seam).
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

    /// Whether `dispatchViaSafari` must launch Safari proactively and wait for
    /// the bg page's startup hello before the first `dispatchMessage`.
    ///
    /// Deliberately a function of ONLY these two inputs: a warm Safari's page
    /// sent its startup hello long ago, so waiting for one would stall every
    /// warm-Safari call (the regression this signature guards against). Pure, so
    /// tests pin the decision without a running Safari.
    static func needsColdLaunchPreCheck(mailboxListening: Bool, safariRunning: Bool) -> Bool {
        mailboxListening && !safariRunning
    }

    /// Whether Safari is running (input to `needsColdLaunchPreCheck`), read by
    /// `RunningApplicationProbe.safari`, which confirms an empty
    /// running-application list against the kernel (the Safari pid seen last,
    /// else the process table; the list alone can omit a running Safari for a
    /// moment, and every such miss cost a 25 s wait). Tests replace it so a
    /// listening mailbox never launches the real Safari.
    var isSafariRunning: () -> Bool = {
        RunningApplicationProbe.safari.read().isRunning
    }

    /// Most times one request is re-sent because a startup hello arrived
    /// while its response was awaited (`resendOnStartupHello`). A page that
    /// keeps restarting is broken, and every re-send is a chance to run the
    /// tool again on a page that lost the first copy's completion record.
    static let maxStartupHelloResends = 2

    /// Test seam for the JS-side dispatch. When non-nil, ALL calls to
    /// `dispatchViaSafari` use this closure instead of the real
    /// `SFSafariApplication.dispatchMessage` IPC path. This includes:
    ///   - Mouse-action fall-throughs (left_click etc. return nil from
    ///     `dispatchComputerNatively` and fall to `dispatchViaSafari`).
    ///   - `_resolveOnly` hops for type/key keyboard routing.
    ///   - Any other tool call that reaches `dispatchViaSafari`.
    ///
    /// Tests use it to feed synthetic responses without a running Safari
    /// + extension. Production callers leave it nil.
    var dispatchViaSafariOverride: ((String, JSONValue) async throws -> JSONValue)?

    /// Test seam for every `SFSafariApplication.dispatchMessage` call: the
    /// first send in `dispatchViaSafari`, each retry-loop attempt in
    /// `launchSafariAndRetryDispatch` and each startup-hello re-send. When
    /// non-nil, the closure is invoked instead of the real Apple API once per
    /// fragment (its first argument is the fragment's userInfo; a small
    /// request is one fragment).
    ///
    /// Same shape as the real API: the closure calls its completion handler
    /// with `nil` (accepted) or an error, from any thread, whenever it likes —
    /// a test may hold it back to model a send whose completion is slow or
    /// never fires.
    ///
    /// Lets tests drive the sends through the public `call()` entry point
    /// without a running Safari process. Production callers leave it nil.
    var dispatchMessageOverride: (([String: Any], @escaping (Error?) -> Void) -> Void)?

    /// Test seam for every `NSWorkspace.shared.openApplication` launch of
    /// Safari (the cold-launch pre-check and `launchSafariAndRetryDispatch`).
    /// When non-nil, the real NSWorkspace call is skipped and this closure's
    /// return value is used as the launch error (nil = success). Production
    /// callers leave it nil.
    var openApplicationOverride: (() -> Error?)?

    /// Timeout (seconds) for the initial `waitForStartupHello` call inside
    /// `launchSafariAndRetryDispatch`. Defaults to 15.0s (production). Tests
    /// fire the mailbox's injected timeout scheduler without real waiting.
    var retryInitialReadinessTimeout: TimeInterval = 15.0

    /// Production retains the jittered Task sleep; tests explicitly complete
    /// this seam without advancing wall-clock time.
    var retrySleep: (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) }

    /// The clock of the diagnostic hops after a failed action
    /// (`failureActivityDeadline`): it returns when that many nanoseconds have
    /// passed, and the hops still running are then abandoned. Tests replace it
    /// with one they complete by hand, or one that never returns.
    var failureActivitySleep: (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) }

    /// Whether acting calls carry `pageDiff`, and acting and `navigate` calls
    /// the activity fields (`runWithPageDiff`). On in production. Test seam:
    /// tests of other behaviour turn it off so their
    /// `dispatchViaSafariOverride` sees only the hops they are about.
    var pageDiffEnabled = true

    /// True when a request sent now would first have to launch Safari and
    /// wait for its extension (`needsColdLaunchPreCheck`): an acting call then
    /// takes no snapshot (`runWithPageDiff`).
    var wouldColdLaunchSafari: Bool {
        Self.needsColdLaunchPreCheck(mailboxListening: mailbox.isListening, safariRunning: isSafariRunning())
    }

    /// Timeout (seconds) for the between-attempt `waitForStartupHello` re-checks
    /// inside the retry loop in `launchSafariAndRetryDispatch`. Defaults to 0.5s
    /// (production). Tests fire the injected mailbox timeout scheduler.
    ///
    /// 0.5s is chosen because the bg page either re-opens its port quickly
    /// after a failed attempt or it's a deeper failure that a long wait won't fix.
    /// Worst-case additional latency for the retry loop: ~1.3s
    /// (2 jitter sleeps × ~150ms + 2 readiness re-checks × 500ms).
    var retryBetweenAttemptReadinessTimeout: TimeInterval = 0.5

    /// Errors thrown by `call(...)`. Mapped to MCP wire errors by the caller.
    enum DispatchError: Error {
        case unknownTool(String)
        case browserUnavailable(String)
        case mailboxTimeout(String)
        /// A tool-level error: `(code, message, requires?, data?)`. The
        /// `requires` slot carries the machine-readable capability token
        /// (see `docs/PROTOCOL.md` "Error data: the requires field"); it is
        /// promoted to a top-level `_meta.requires` sibling at the MCP
        /// boundary rather than nested inside `data`, matching the canonical
        /// `{code, message, requires?, data?}` wire envelope and the TS-side
        /// `SafariConnectorError.toJSON()` strip-from-`data` behaviour.
        case toolError(MailboxErrorCode, String, String?, JSONValue?)
        case internalError(String)

        var code: MailboxErrorCode {
            switch self {
            case .unknownTool:        return .unknownTool
            case .browserUnavailable: return .browserUnavailable
            case .mailboxTimeout:     return .mailboxTimeout
            case .toolError(let c, _, _, _): return c
            case .internalError:      return .internalError
            }
        }

        var message: String {
            switch self {
            case .unknownTool(let m), .browserUnavailable(let m), .mailboxTimeout(let m), .internalError(let m):
                return m
            case .toolError(_, let m, _, _):
                return m
            }
        }

        var requires: String? {
            if case .toolError(_, _, let r, _) = self { return r }
            return nil
        }

        var data: JSONValue? {
            if case .toolError(_, _, _, let d) = self { return d }
            return nil
        }
    }

    /// Dispatch a tool call. Returns the tool's `result` payload on success;
    /// throws `DispatchError` on any failure.
    ///
    /// `browser_batch` runs here (`runBatch`): each step goes through the
    /// same single-tool path (`dispatchTool`) as that tool called alone.
    /// Every result, native, from the extension or a whole batch, goes
    /// through the one post-processing path, so the reply's inline limits
    /// hold for all tools.
    ///
    /// A call that acts on a page (`actingTabId`), or a batch with at least
    /// one such step, runs between page snapshots (`runWithPageDiff`) and
    /// its reply carries `pageDiff`: one diff for the whole batch, from
    /// before its first step to after its last. The same hops give the
    /// console and request activity (`consoleMessages` / `failedRequests`),
    /// which a `navigate` call or step also reports, without a diff.
    func call(name: String, params: JSONValue) async throws -> JSONValue {
        guard registry.getTool(name: name) != nil else {
            throw DispatchError.unknownTool("Unknown tool: \(name)")
        }
        if name == Self.batchToolName {
            let actions = try Self.parseBatchActions(params)
            let runnable = batchRunnableActions(actions)
            let tabs = Self.actingTabIds(in: runnable)
            let (result, pageDiff, activity) = try await runWithPageDiff(
                tool: name, tabs: tabs, activityTabs: Self.navigateTabIds(in: runnable, excluding: tabs), isBatch: true
            ) { try await self.runBatch(actions) }
            return try postProcess(toolName: name, params: Self.batchParams(actions), result: result, pageDiff: pageDiff,
                                   activity: activity)
        }
        let tabs = Self.actingTabId(tool: name, params: params).map { [$0] } ?? []
        let navigated = Self.navigateTabId(tool: name, params: params).map { [$0] } ?? []
        let (result, pageDiff, activity) = try await runWithPageDiff(
            tool: name, tabs: tabs, activityTabs: navigated, isBatch: false
        ) { try await self.dispatchTool(name: name, params: params) }
        return try postProcess(toolName: name, params: params, result: result, pageDiff: pageDiff, activity: activity)
    }

    /// The steps of a batch that can run: a batch naming an unknown tool
    /// fails before any step runs, and a batch stops at the first step whose
    /// arguments fail their check (`runBatchStep`), so the steps from there
    /// on never act.
    private func batchRunnableActions(_ actions: [BatchAction]) -> [BatchAction] {
        guard actions.allSatisfy({ registry.getTool(name: $0.name) != nil }) else { return [] }
        return Array(actions.prefix { registry.argumentProblem(name: $0.name, arguments: $0.input) == nil })
    }

    /// The single-tool path, for a top-level call and for every
    /// `browser_batch` step. Native fast-path first: a small subset of tools
    /// can't be served by the .appex (Safari WebExtension API can't
    /// synthesize OS-level HID events, and `browser.windows.update` doesn't
    /// reliably resize the actual window), so those go through the
    /// appropriate native bridge before falling through to the extension.
    private func dispatchTool(name: String, params: JSONValue) async throws -> JSONValue {
        if let nativeResult = try await tryNativeDispatch(name: name, params: params) {
            return nativeResult
        }
        return try await dispatchViaSafari(
            name: name, params: params, timeout: Self.responseTimeout(tool: name, params: params)
        )
    }

    /// How long a `gif_creator` `stop_recording` or `export` may take before
    /// the app stops waiting for the extension's reply: 5 minutes. The
    /// recording is encoded as it is captured, so both only wait for the
    /// captures still queued for the encoder (at most `MAX_QUEUED_CAPTURE_BYTES`,
    /// 100 MB of PNGs: about 50 captures of a 2056 × 1238 page at 2×), then
    /// finish the GIF, and `export` sends up to 50 MB of it. A capture takes
    /// the encoder up to about 0.15 s (110 ms at quality 10, 140 ms at quality
    /// 1, measured for a 2056 × 1238 page scrolling in new colours) plus its
    /// decode (not measured on Safari; allow 0.15 s), so a full queue drains in
    /// about 15 s; the limit allows twenty times that, which also covers a
    /// queue of small PNGs (a few hundred captures of a simpler page) and the
    /// transfer. A stuck encoder does not wait this long: the extension fails
    /// a worker request that gets no reply in 20 s.
    static let gifDrainTimeout: TimeInterval = 300

    /// How long a `gif_creator` `start_recording` may take before the app
    /// stops waiting for the extension's reply: 50 s. The extension's start
    /// takes at most `GIF_START_MAX_MS` = 35 s (a wait for a stop in
    /// progress, the tab check and the wait for the first frame, 5 s each,
    /// and the GIF worker's open, 20 s); the background page may first wait
    /// up to 5 s for its state to be restored (`HYDRATE_TIMEOUT_MS`), and
    /// 10 s cover the hops. `tests/contract/inline-limits-parity.test.ts`
    /// checks the sum.
    static let gifStartTimeout: TimeInterval = 50

    /// How long to wait for the extension's reply to `tool` called with
    /// `params`: `gifDrainTimeout` for a `gif_creator` `stop_recording` or
    /// `export`, `gifStartTimeout` for its `start_recording`, else `nil` (the
    /// dispatcher's request timeout, 30 s).
    static func responseTimeout(tool: String, params: JSONValue) -> TimeInterval? {
        guard tool == "gif_creator", case let .object(obj) = params, case let .string(action)? = obj["action"] else {
            return nil
        }
        switch action {
        case "export", "stop_recording": return gifDrainTimeout
        case "start_recording": return gifStartTimeout
        default: return nil
        }
    }

    // MARK: - browser_batch (the one batch loop)

    static let batchToolName = "browser_batch"

    /// One `browser_batch` action: a tool name (never `browser_batch`) and
    /// its input, already stripped of `_`-prefixed sentinels.
    struct BatchAction: Equatable {
        let name: String
        let input: JSONValue
    }

    /// Parse `browser_batch` params before any step runs. Every refusal is
    /// `invalid_params` for the whole call, with `data.received` holding the
    /// offending value: params not an object, `actions` not a non-empty
    /// array, an action not an object, a `name` not a non-empty string, a
    /// nested `browser_batch` (no nesting), or an `input` present but not an
    /// object. A missing `input` is `{}`. Each input is sanitized like a
    /// top-level call's arguments (`MCPServer.sanitizeMCPArguments`), so a
    /// step can never carry a dispatcher-internal sentinel such as
    /// `_resolveOnly`.
    static func parseBatchActions(_ params: JSONValue) throws -> [BatchAction] {
        guard case let .object(obj) = params else {
            throw batchParamsError("browser_batch: params must be an object", received: params)
        }
        guard case let .array(list)? = obj["actions"], !list.isEmpty else {
            throw batchParamsError("browser_batch: actions must be a non-empty array", received: obj["actions"])
        }
        return try list.enumerated().map { index, item in
            guard case let .object(action) = item else {
                throw batchParamsError("browser_batch: actions[\(index)] must be an object", received: item)
            }
            guard case let .string(name)? = action["name"], !name.isEmpty else {
                throw batchParamsError("browser_batch: actions[\(index)].name must be a non-empty string",
                                       received: action["name"])
            }
            guard name != batchToolName else {
                throw batchParamsError("browser_batch: actions[\(index)].name cannot be \"browser_batch\" (no nesting)",
                                       received: action["name"])
            }
            let input = action["input"] ?? .object([:])
            guard case .object = input else {
                throw batchParamsError("browser_batch: actions[\(index)].input must be an object", received: input)
            }
            return BatchAction(name: name, input: MCPServer.sanitizeMCPArguments(input))
        }
    }

    private static func batchParamsError(_ message: String, received: JSONValue?) -> DispatchError {
        .toolError(.invalidParams, message, nil, .object(received.map { ["received": $0] } ?? [:]))
    }

    /// The params the batch's post-processing reads (`postProcessBatch`:
    /// `actions[i].input` is step i's params), built from the parsed actions
    /// so it sees exactly the inputs the steps ran with.
    static func batchParams(_ actions: [BatchAction]) -> JSONValue {
        .object(["actions": .array(actions.map { .object(["name": .string($0.name), "input": $0.input]) })])
    }

    /// Run the actions in order, each through `runBatchStep`, and stop at
    /// the first error. Returns `{results, stoppedAt?}`: `results[i]` is
    /// `{ok: true, name, result}` or, for the step that stopped the batch,
    /// `{ok: false, name, error: {code, message, requires?, data?}}`
    /// (`batchErrorEntry`), and `stoppedAt` is that step's index (absent when
    /// every step succeeded). An unknown tool name fails the whole call
    /// (`unknown_tool`, `data: {tool, actionIndex}`) before any step runs:
    /// every name is checked first. Cancellation fails the whole call too,
    /// checked before each step.
    private func runBatch(_ actions: [BatchAction]) async throws -> JSONValue {
        for (index, action) in actions.enumerated() where registry.getTool(name: action.name) == nil {
            throw DispatchError.toolError(
                .unknownTool, "browser_batch: sub-action references unknown tool \"\(action.name)\"", nil,
                .object(["tool": .string(action.name), "actionIndex": .int(Int64(index))])
            )
        }
        var results: [JSONValue] = []
        for (index, action) in actions.enumerated() {
            try Task.checkCancellation()
            do {
                let result = try await runBatchStep(action)
                results.append(.object(["ok": .bool(true), "name": .string(action.name), "result": result]))
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                results.append(Self.batchErrorEntry(name: action.name, error: error))
                return .object(["results": .array(results), "stoppedAt": .int(Int64(index))])
            }
        }
        return .object(["results": .array(results)])
    }

    /// One step: the argument check a top-level call gets
    /// (`ToolRegistry.argumentProblem`; a failure is `invalid_params`), then
    /// the single-tool path (`dispatchTool`).
    private func runBatchStep(_ action: BatchAction) async throws -> JSONValue {
        if let problem = registry.argumentProblem(name: action.name, arguments: action.input) {
            throw DispatchError.toolError(.invalidParams, problem, nil, nil)
        }
        return try await dispatchTool(name: action.name, params: action.input)
    }

    /// The error entry of the step that stopped a batch: the error's
    /// `{code, message, requires?, data?}`, the shape of an extension error
    /// envelope, whether the error came from the extension or a native
    /// bridge. Any other error is `internal_error`.
    static func batchErrorEntry(name: String, error: Error) -> JSONValue {
        var body: [String: JSONValue]
        if let err = error as? DispatchError {
            body = ["code": .string(err.code.rawValue), "message": .string(err.message)]
            if let requires = err.requires { body["requires"] = .string(requires) }
            if let data = err.data { body["data"] = data }
        } else {
            body = ["code": .string(MailboxErrorCode.internalError.rawValue),
                    "message": .string(String(describing: error))]
        }
        return .object(["ok": .bool(false), "name": .string(name), "error": .object(body)])
    }

    // MARK: - Result post-processing (one path, top level and batch steps)

    /// Post-process a tool result (native or from the extension). A
    /// `browser_batch` result (`runBatch`) has each step's result
    /// post-processed by the SAME `postProcessStep` as a top-level call, with
    /// that step's own `input` as its params. A top-level `save_to_disk` save
    /// failure throws; inside a batch the step has already run, so the
    /// failure is reported on that step instead (`saveError`) and the image
    /// is kept.
    /// An image over the inline budget has no inline copy to keep, so its
    /// save failure is always reported on its result, never thrown.
    ///
    /// The whole call (every step of a batch) shares one
    /// `SavedOutputStore.CallScope`: no prune removes a file this call wrote
    /// until it returns. After all saves, `confirmSavedFiles` drops the file
    /// fields of any file that has vanished anyway (session end, external
    /// deletion), so a returned path always existed when the call returned.
    ///
    /// The whole call also shares one `InlineImageBudget`: the reply carries
    /// at most `inlineImageLimit` decoded image bytes inline, and an image
    /// over what is left goes to disk instead (`moveImageToDisk`). The budget
    /// lives here, not in `MCPServer.buildContentBlocks`, because moving an
    /// image needs the save (`screenshotStore` + this call's `CallScope`);
    /// the lifter then lifts whatever `dataUrl` is left, unchanged.
    ///
    /// And one `InlineTextBudget`: the reply's text blocks carry at most
    /// `inlineTextLimit` bytes of result JSON, and a result (or batch step)
    /// over what is left is saved to a file and replaced by its path and a
    /// note (`fitText`). Images are not counted in it. A batch reply whose
    /// text would still exceed `batchReplyCeiling` is saved whole
    /// (`fileWholeBatch`).
    ///
    /// The call's activity fields (`activityFields`: bounded by
    /// construction, `maxActivityBytes` over every tab) are measured and
    /// reserved in that budget first, so the result is fitted into what is
    /// left of it; they are always inline (`attachPageActivity`), and a
    /// result filed for lack of room keeps them. The call's `pageDiff` is
    /// reserved too, at the cheaper of its two forms (`pageDiffReserve`:
    /// inline, or a saved copy's fields), so whichever form it then takes
    /// fits; after the result is fitted the reservation is given back and
    /// the diff goes into what is left (`attachPageDiff`). For a batch this
    /// happens before the reply ceiling is checked, so the ceiling counts
    /// those fields too.
    private func postProcess(toolName: String, params: JSONValue, result: JSONValue,
                             pageDiff: PageDiffReport? = nil, activity: PageActivity? = nil) throws -> JSONValue {
        let scope = SavedOutputStore.CallScope()
        defer { scope.end() }
        var images = InlineImageBudget(limit: inlineImageLimit)
        var text = InlineTextBudget(limit: inlineTextLimit)
        let reported = activityFields(activity)
        text.charge(Self.fieldBytes(reported))
        let diffReserve = pageDiffReserve(pageDiff)
        text.charge(diffReserve)
        if toolName == "browser_batch",
           let batch = postProcessBatch(params: params, result: result, pageDiff: pageDiff, diffReserve: diffReserve,
                                        activityFields: reported, scope: scope, images: &images, text: &text) {
            return batch
        }
        let step = postProcessStep(toolName: toolName, params: params, result: result, scope: scope,
                                   images: &images, text: &text)
        let fitted = fitText(toolName: toolName, step: step, scope: scope, budget: &text) {
            Self.replyTextBytes(of: $0)
        }
        let (processed, goneError) = confirmSavedFiles(fitted, toolName: toolName, scope: scope)
        if let error = step.saveError ?? goneError { throw error }
        let withActivity = attachPageActivity(reported, to: processed)
        text.release(diffReserve)
        let reply = attachPageDiff(pageDiff, to: withActivity, toolName: toolName, scope: scope, budget: &text)
        let replyBytes = Self.replyTextBytes(of: reply)
        if replyBytes > inlineTextLimit {
            let limit = inlineTextLimit
            logger.error("\(toolName, privacy: .public): reply of \(replyBytes) text bytes is over the \(limit)-byte limit")
        }
        return reply
    }

    // MARK: - Inline text budget

    /// The most UTF-8 bytes of result JSON one reply carries in its text
    /// blocks, summed over the whole reply (every step of a
    /// `browser_batch`). MCP clients refuse a tool reply of more than about
    /// 25,000 tokens, so anything bigger is saved to a file and the reply
    /// carries only its path and a note. Images are budgeted separately
    /// (`maxInlineImageBytes`). Mirrored by `INLINE_RESULT_MAX_BYTES` in
    /// `src/shared/full-output.ts`; the two must stay equal.
    static let maxInlineTextBytes = 50_000

    /// The inline text limit this dispatcher applies. Test seam: tests set a
    /// small value instead of building 50 KB results.
    var inlineTextLimit = ToolDispatcher.maxInlineTextBytes

    /// The activity byte limit this dispatcher applies
    /// (`ToolDispatcher.maxActivityBytes`). Test seam, like `inlineTextLimit`.
    var activityByteLimit = ToolDispatcher.maxActivityBytes

    /// The running inline text budget of one reply, counted in step order.
    /// A result is admitted iff its text cost is at most what is left, so a
    /// result exactly filling the rest fits. Text that must be sent whatever
    /// its size (a filed result's replacement, a result no larger than that
    /// replacement, a batch error entry, the batch's own fields) is charged
    /// without admission, so a later result is admitted only into what is
    /// really left.
    struct InlineTextBudget {
        let limit: Int
        private(set) var used = 0
        /// Which tools' over-limit guidance the reply already carries.
        var notes = OverLimitNotes()

        init(limit: Int) {
            self.limit = limit
        }

        mutating func admit(_ bytes: Int) -> Bool {
            guard bytes <= limit - used else { return false }
            used += bytes
            return true
        }

        mutating func charge(_ bytes: Int) {
            used += bytes
        }

        /// Give back `bytes` charged earlier as a reservation (the page
        /// diff's, held while the result is fitted).
        mutating func release(_ bytes: Int) {
            used -= bytes
        }

        /// What is left of the limit (negative when overrun).
        var room: Int { limit - used }
    }

    /// What one result costs in the reply's text: the UTF-8 bytes of its
    /// JSON without the image `dataUrl` the lifter moves into an image block
    /// (`MCPServer.buildContentBlocks`).
    static func replyTextBytes(of result: JSONValue) -> Int {
        MCPServer.jsonData(textPart(of: result)).count
    }

    /// `result` without a liftable image `dataUrl` (`InlineImage`): the part
    /// that goes into a text block.
    static func textPart(of result: JSONValue) -> JSONValue {
        guard InlineImage(result: result) != nil, case var .object(fields) = result else { return result }
        fields.removeValue(forKey: "dataUrl")
        return .object(fields)
    }

    /// The bytes `"step": <index>` adds to a batch step's text block
    /// (`,"step":<index>`). Charged for every step, whether or not the batch
    /// is laid out one text block per step, as an upper bound on the comma
    /// that separates entries in the single-block layout.
    static func stepMarkerBytes(_ index: Int) -> Int {
        ",\"step\":".utf8.count + String(index).utf8.count
    }

    /// Longest string a filed result keeps from the original (UTF-8 bytes).
    static let retainedStringMaxBytes = 256

    /// Fields the dispatcher itself adds to a result; a filed result keeps
    /// them whatever their size.
    static let dispatcherFields: Set<String> = [
        "path", "imageNote", "saveError",
        "fullOutputPath", "fullOutputBytes", "fullOutputTruncated", "fullOutputNote",
        "pageDiff", "pageDiffPath", "pageDiffBytes", "consoleMessages", "failedRequests"
    ]

    /// `fullOutputNote` of a result over the inline limit that was saved,
    /// before any tool-specific guidance (`overLimitSavedNote(for:)`).
    static let overLimitSaved = "The result exceeded the inline size limit and was saved to fullOutputPath, "
        + "a temporary file."

    /// `fullOutputNote` of a result over the inline limit that could not be
    /// saved (the reason is in `saveError`), before the tool-specific advice.
    static let overLimitUnsaved = "The result exceeded the inline size limit and could not be saved (see saveError), "
        + "so it is not in this reply."

    /// `read_page`'s `overLimitSaved`. Worded to hold for every reason a tree
    /// is filed: over `max_chars`, over the inline limit, over what is left
    /// of a batch reply's budget, or a walk stopped by its time limit.
    static let readPageSaved = "The accessibility tree is not in this reply; it was saved to fullOutputPath, "
        + "a temporary file."

    /// `read_page`'s `overLimitUnsaved`.
    static let readPageUnsaved = "The accessibility tree could not be saved (see saveError), so it is not in "
        + "this reply."

    /// The short saved note of `toolName` (without guidance).
    static func overLimitSavedBase(for toolName: String) -> String {
        toolName == "read_page" ? readPageSaved : overLimitSaved
    }

    /// The short could-not-be-saved note of `toolName` (without advice).
    static func overLimitUnsavedBase(for toolName: String) -> String {
        toolName == "read_page" ? readPageUnsaved : overLimitUnsaved
    }

    /// Advice for reading less of a page with `read_page`.
    static let readPageSmallerTreeAdvice = "For a smaller tree, call `find`, or `read_page` with `ref_id`, "
        + "a smaller `depth`, or `filter: \"interactive\"`."

    /// Tool-specific guidance after `overLimitSavedBase(for:)`.
    static let overLimitSavedGuidance: [String: String] = [
        "read_page": "Its refIds are valid: pass one as `ref` or `ref_id`. " + readPageSmallerTreeAdvice,
        "get_page_text": "To act on something you find there, call `find` with its text, or `read_page` to get element refs.",
        "javascript_tool": "Read that file for the value, or re-run with an expression that returns only the part you need."
    ]

    /// Tool-specific advice after `overLimitUnsavedBase(for:)`; other tools
    /// get `overLimitUnsavedDefault`.
    static let overLimitUnsavedGuidance: [String: String] = [
        "read_page": readPageSmallerTreeAdvice,
        "get_page_text": "To read part of the page, call `find` with its text, or `read_page` with a `ref_id`.",
        "javascript_tool": "Re-run with an expression that returns only the part you need."
    ]

    static let overLimitUnsavedDefault = "Request less at once."

    static func overLimitSavedNote(for toolName: String) -> String {
        let base = overLimitSavedBase(for: toolName)
        guard let guidance = overLimitSavedGuidance[toolName] else { return base }
        return base + " " + guidance
    }

    static func overLimitUnsavedNote(for toolName: String) -> String {
        overLimitUnsavedBase(for: toolName) + " " + (overLimitUnsavedGuidance[toolName] ?? overLimitUnsavedDefault)
    }

    /// The `fullOutputNote`s of one reply's over-limit results. Each tool's
    /// guidance (`overLimitSavedNote(for:)` / `overLimitUnsavedNote(for:)`)
    /// goes on its FIRST over-limit result in the reply only; later ones of
    /// the same tool (in a `browser_batch`) get the tool's short note
    /// (`overLimitSavedBase(for:)` / `overLimitUnsavedBase(for:)`). A
    /// top-level call has one result, so it always gets the guidance.
    struct OverLimitNotes {
        private var guided = Set<String>()

        mutating func saved(for toolName: String) -> String {
            defer { guided.insert(toolName) }
            return guided.contains(toolName) ? ToolDispatcher.overLimitSavedBase(for: toolName)
                : ToolDispatcher.overLimitSavedNote(for: toolName)
        }

        mutating func unsaved(for toolName: String) -> String {
            defer { guided.insert(toolName) }
            return guided.contains(toolName) ? ToolDispatcher.overLimitUnsavedBase(for: toolName)
                : ToolDispatcher.overLimitUnsavedNote(for: toolName)
        }
    }

    /// The could-not-be-saved note that replaces `savedNote` when a saved
    /// file vanished: the short one for the short one, the batch one for the
    /// batch one, else the tool's guided one.
    static func unsavedNote(replacing savedNote: JSONValue?, toolName: String) -> String {
        if savedNote == .string(overLimitSavedBase(for: toolName)) { return overLimitUnsavedBase(for: toolName) }
        if savedNote == .string(batchSavedNote) { return batchUnsavedNote }
        return overLimitUnsavedNote(for: toolName)
    }

    /// Admit `step`'s result into the reply's text `budget`, measured by
    /// `cost` (a top-level result alone, or a batch step's whole entry), or
    /// file it (`fileOversizedResult`). A result at or under what is left is
    /// returned unchanged and uses that much.
    ///
    /// Otherwise its stand-in is costed first, without saving anything: the
    /// replacement filing would send, with a worst-case path
    /// (`Filing.estimate`). A result that costs no more than that stand-in is
    /// still sent unchanged and no file is written, since filing it would
    /// save nothing; a larger one is filed. Either way what is sent is
    /// charged without admission, so a later result is admitted only into
    /// what is really left. The charge is the smaller of the result and its
    /// worst-case stand-in, except when the save fails and its `saveError`
    /// is longer than the path it replaces.
    private func fitText(toolName: String, step: StepOutcome, scope: SavedOutputStore.CallScope,
                         budget: inout InlineTextBudget, cost: (JSONValue) -> Int) -> JSONValue {
        let bytes = cost(step.result)
        if budget.admit(bytes) { return step.result }
        var probe = budget.notes
        let estimate = fileOversizedResult(toolName: toolName, step: step, filing: .estimate, notes: &probe)
        if bytes <= cost(estimate) {
            budget.charge(bytes)
            return step.result
        }
        let filed = fileOversizedResult(toolName: toolName, step: step, filing: .save(scope), notes: &budget.notes)
        budget.charge(cost(filed))
        let used = budget.used, limit = budget.limit
        logger.info("\(toolName, privacy: .public): result of \(bytes) text bytes over the inline budget (\(used) of \(limit) used); filed")
        return filed
    }

    /// How `fileOversizedResult` treats a result that has no file yet.
    private enum Filing {
        /// Save nothing; put worst-case file fields in the stand-in.
        case estimate
        /// Save the result's own JSON in this call's scope.
        case save(SavedOutputStore.CallScope)
    }

    /// The replacement for a result over the inline text budget: only its
    /// cheap identifying scalars (`retainedFields`), the file fields and a
    /// note. The file is the result's `_fullOutput` when it had one (already
    /// saved by `persistFullOutput`; never a second file), otherwise the
    /// result's own JSON (without its inline image; a `read_page` tree keeps
    /// its `refId`s), saved as `.json` through `pageReadStore`. A failed
    /// save gives `saveError` and the could-not-be-saved note: the content
    /// is never sent inline instead. A result whose content came in
    /// `_fullOutput` already carries its file fields (or `saveError`) and
    /// note from `persistFullOutput`, which `retainedFields` keeps.
    private func fileOversizedResult(toolName: String, step: StepOutcome, filing: Filing,
                                     notes: inout OverLimitNotes) -> JSONValue {
        var filed = Self.retainedFields(of: step.result)
        switch step.fullOutput {
        case .saved, .failed:
            break
        case .none:
            let label = toolName.isEmpty ? "result" : toolName
            switch filing {
            case .estimate:
                filed["fullOutputPath"] = .string(worstCaseSavePath(label: label))
                filed["fullOutputBytes"] = .int(Int64.max)
                filed["fullOutputTruncated"] = .bool(false)
                filed["fullOutputNote"] = .string(notes.saved(for: toolName))
            case .save(let scope):
                filed.merge(saveOwnJSON(toolName: toolName, label: label, result: step.result, scope: scope,
                                        notes: &notes)) { $1 }
            }
        }
        return .object(filed)
    }

    /// Save `result`'s own JSON (`fileOversizedResult`): the file fields and
    /// note, or `saveError` and the could-not-be-saved note.
    private func saveOwnJSON(toolName: String, label: String, result: JSONValue, scope: SavedOutputStore.CallScope,
                             notes: inout OverLimitNotes) -> [String: JSONValue] {
        let data = MCPServer.jsonData(Self.textPart(of: result))
        do {
            let url = try pageReadStore.save(data, stem: "\(label)-\(pageReadStore.nowMilliseconds)", ext: "json",
                                             session: mcpUuid, scope: scope)
            return [
                "fullOutputPath": .string(url.path),
                "fullOutputBytes": .int(Int64(data.count)),
                "fullOutputTruncated": .bool(false),
                "fullOutputNote": .string(notes.saved(for: toolName))
            ]
        } catch {
            let message = Self.fullOutputSaveError(toolName: label, error)
            logger.error("\(message, privacy: .public)")
            return ["saveError": .string(message), "fullOutputNote": .string(notes.unsaved(for: toolName))]
        }
    }

    /// The longest path a save named after `label` into `store` (by default
    /// `pageReadStore`) can return: the store's directory and
    /// `<mcpUuid>-<label>-<stamp>-999.json` with the largest 64-bit stamp (a
    /// taken name bumps the stamp; `-999` covers the collision suffix of a
    /// stem without one). A directory that cannot be resolved counts as
    /// `PATH_MAX` bytes. A `.txt` name is as long.
    func worstCaseSavePath(label: String, store: SavedOutputStore? = nil) -> String {
        let dir = (try? (store ?? pageReadStore).directoryURL().path) ?? String(repeating: "d", count: Int(PATH_MAX))
        return "\(dir)/\(mcpUuid)-\(label)-\(Int64.max)-999.json"
    }

    /// The fields a filed result keeps: every top-level field of the
    /// original whose value is `null`, a boolean, a number, or a string of
    /// at most `retainedStringMaxBytes` UTF-8 bytes, except reserved `_`
    /// fields; plus, whatever their size, the dispatcher's own fields
    /// (`dispatcherFields`) and an image `dataUrl` the image budget already
    /// admitted (images are budgeted separately). Arrays, objects and longer
    /// strings are dropped. A result that is not an object keeps nothing.
    static func retainedFields(of result: JSONValue) -> [String: JSONValue] {
        guard case let .object(fields) = result else { return [:] }
        let hasInlineImage = InlineImage(result: result) != nil
        var kept: [String: JSONValue] = [:]
        for (key, value) in fields where dispatcherFields.contains(key) || (key == "dataUrl" && hasInlineImage)
            || (!key.hasPrefix("_") && isCheapScalar(value)) {
            kept[key] = value
        }
        return kept
    }

    private static func isCheapScalar(_ value: JSONValue) -> Bool {
        switch value {
        case .null, .bool, .int, .double: return true
        case .string(let text): return text.utf8.count <= retainedStringMaxBytes
        case .array, .object: return false
        }
    }

    /// A full-output save failure as the `saveError` text.
    private static func fullOutputSaveError(toolName: String, _ error: Error) -> String {
        let reason = (error as? SavedOutputStore.SaveError)?.message ?? String(describing: error)
        return "\(toolName): could not save the result: \(reason)"
    }

    // MARK: - Batch reply ceiling

    /// How far a `browser_batch` reply's text may run past the inline limit
    /// before the whole batch is saved to one file (`fileWholeBatch`). The
    /// running budget can be overrun only by text that must be sent whatever
    /// its size (filed steps' stand-ins, a tiny step sent because filing it
    /// would save nothing, the error or stop entry, the batch's own fields);
    /// this bounds that overrun however many steps the batch has.
    static let batchCeilingMarginBytes = 8_000

    /// The most text bytes a `browser_batch` reply carries:
    /// `maxInlineTextBytes` + `batchCeilingMarginBytes` (58,000).
    static let maxBatchReplyTextBytes = maxInlineTextBytes + batchCeilingMarginBytes

    /// The ceiling margin this dispatcher applies. Test seam, like
    /// `inlineTextLimit`.
    var batchCeilingMargin = ToolDispatcher.batchCeilingMarginBytes

    /// The batch reply text ceiling this dispatcher applies.
    var batchReplyCeiling: Int { inlineTextLimit + batchCeilingMargin }

    /// `fullOutputNote` of a batch saved whole.
    static let batchSavedNote = "The batch reply exceeded the inline size limit and was saved to fullOutputPath, "
        + "a temporary file, as JSON: "
        + "every step's entry as it would have been sent, without image data. Files saved for "
        + "single steps remain valid; their paths are in that file. The `inlineImages` images after this text are "
        + "those of the entries marked `inlineImage: true` there, in step order."

    /// `fullOutputNote` of a batch that could not be saved whole.
    static let batchUnsavedNote = "The batch reply exceeded the inline size limit and could not be saved (see "
        + "saveError), so its steps' results are not in this reply. Run fewer steps at once."

    /// Entry field marking, in a batch saved whole, the steps whose images
    /// follow the stand-in's text block.
    static let inlineImageEntryField = "inlineImage"

    /// A post-processed batch whose reply text would exceed
    /// `batchReplyCeiling`, saved whole: the batch JSON (every entry as it
    /// would have been sent, step results without image data, entries whose
    /// image is still sent marked `inlineImage: true`) saved as `.json`
    /// through `pageReadStore` in this call's scope. Returns the stand-in: the batch's own fields
    /// (`stoppedAt`), `steps`, `inlineImages`, the file fields and
    /// `batchSavedNote`, or `saveError` and `batchUnsavedNote`. Images the
    /// image budget admitted are still sent, in step order, after the
    /// stand-in's text block: they travel in `MCPServer.filedBatchImagesField`,
    /// which `MCPServer.buildContentBlocks` lifts and removes.
    private func fileWholeBatch(_ batch: [String: JSONValue], items: [JSONValue],
                                scope: SavedOutputStore.CallScope) -> JSONValue {
        var saved = batch
        var images: [JSONValue] = []
        saved["results"] = .array(items.map { item in
            guard case var .object(entry) = item, let stepResult = entry["result"] else { return item }
            if InlineImage(result: stepResult) != nil, case let .object(fields) = stepResult, let dataUrl = fields["dataUrl"] {
                images.append(.object(["dataUrl": dataUrl]))
                entry[Self.inlineImageEntryField] = .bool(true)
            }
            entry["result"] = Self.textPart(of: stepResult)
            return .object(entry)
        })
        var standIn = batch
        standIn.removeValue(forKey: "results")
        standIn["steps"] = .int(Int64(items.count))
        standIn["inlineImages"] = .int(Int64(images.count))
        let data = MCPServer.jsonData(.object(saved))
        do {
            let url = try pageReadStore.save(data, stem: "browser_batch-\(pageReadStore.nowMilliseconds)", ext: "json",
                                             session: mcpUuid, scope: scope)
            standIn["fullOutputPath"] = .string(url.path)
            standIn["fullOutputBytes"] = .int(Int64(data.count))
            standIn["fullOutputTruncated"] = .bool(false)
            standIn["fullOutputNote"] = .string(Self.batchSavedNote)
        } catch {
            let message = Self.fullOutputSaveError(toolName: "browser_batch", error)
            logger.error("\(message, privacy: .public)")
            standIn["saveError"] = .string(message)
            standIn["fullOutputNote"] = .string(Self.batchUnsavedNote)
        }
        var (checked, _) = confirmSavedFiles(.object(standIn), toolName: "browser_batch", scope: scope)
        if !images.isEmpty, case var .object(fields) = checked {
            fields[MCPServer.filedBatchImagesField] = .array(images)
            checked = .object(fields)
        }
        return checked
    }

    // MARK: - Error size bound

    /// The most UTF-8 bytes of a tool error's message, and of its `data` as
    /// JSON (as `MCPServer.jsonData` encodes it, escapes included), that a
    /// reply carries (top-level errors and a `browser_batch` error or stop
    /// entry). Longer text is cut at a code-point boundary and ends with
    /// `…[cut: N more bytes]`, the marker counted inside the bound.
    static let maxErrorTextBytes = 4_000

    /// `text` within `maxErrorTextBytes` UTF-8 bytes, cut marker included.
    /// The one bound for error text (`boundedErrorData` uses it too).
    static func boundedErrorText(_ text: String) -> String {
        boundedCut(text) { $0.utf8.count }
    }

    /// Error `data` whose JSON is at most `maxErrorTextBytes`, unchanged;
    /// larger data becomes a string, its JSON text cut so that the string's
    /// own JSON (escapes and cut marker included) is at most
    /// `maxErrorTextBytes`.
    static func boundedErrorData(_ data: JSONValue) -> JSONValue {
        let json = String(decoding: MCPServer.jsonData(data), as: UTF8.self)
        guard json.utf8.count > maxErrorTextBytes else { return data }
        return .string(boundedCut(json) { MCPServer.jsonData(.string($0)).count })
    }

    /// `text` unchanged when `cost(text)` is at most `maxErrorTextBytes`;
    /// else its longest leading part, cut on a code-point boundary, that with
    /// the `…[cut: N more bytes]` marker costs at most that. `cost` grows by
    /// at least one byte with each byte kept, which outweighs the marker's
    /// count shrinking by at most one digit, so the search is monotone.
    private static func boundedCut(_ text: String, cost: (String) -> Int) -> String {
        guard cost(text) > maxErrorTextBytes else { return text }
        func cut(keeping bytes: Int) -> String {
            let (kept, _) = prefix(text, maxUnits: bytes, utf16: false)
            return kept + "…[cut: \(text.utf8.count - kept.utf8.count) more bytes]"
        }
        var low = 0, high = min(text.utf8.count, maxErrorTextBytes)
        while low < high {
            let middle = (low + high + 1) / 2
            if cost(cut(keeping: middle)) <= maxErrorTextBytes { low = middle } else { high = middle - 1 }
        }
        return cut(keeping: low)
    }

    /// A `browser_batch` error or stop entry with its `error.message` and
    /// `error.data` bounded; anything else unchanged.
    static func boundedErrorEntry(_ item: JSONValue) -> JSONValue {
        guard case var .object(entry) = item, case var .object(error)? = entry["error"] else { return item }
        if case let .string(message)? = error["message"] { error["message"] = .string(boundedErrorText(message)) }
        if let data = error["data"] { error["data"] = boundedErrorData(data) }
        entry["error"] = .object(error)
        return .object(entry)
    }

    /// The longest leading part of `text` of at most `maxUnits` UTF-16 code
    /// units (`utf16: true`) or UTF-8 bytes, cut at a code-point boundary
    /// (never inside a surrogate pair or a multi-byte sequence), and whether
    /// it cut.
    static func prefix(_ text: String, maxUnits: Int, utf16: Bool) -> (String, Bool) {
        if utf16 {
            guard text.utf16.count > maxUnits else { return (text, false) }
            return (prefix(text, view: text.utf16, maxUnits: maxUnits), true)
        }
        guard text.utf8.count > maxUnits else { return (text, false) }
        return (prefix(text, view: text.utf8, maxUnits: maxUnits), true)
    }

    private static func prefix<View: BidirectionalCollection>(_ text: String, view: View, maxUnits: Int) -> String
        where View.Index == String.Index {
        var end = view.index(view.startIndex, offsetBy: max(0, maxUnits))
        while end.samePosition(in: text.unicodeScalars) == nil {
            end = view.index(before: end)
        }
        return String(text.unicodeScalars[..<end])
    }

    // MARK: - Inline image budget

    /// The most decoded image bytes one reply carries inline as MCP image
    /// blocks, summed over the whole reply (every step of a `browser_batch`).
    /// MCP replies cannot be split, and a client closes the connection on a
    /// reply that is too large.
    static let maxInlineImageBytes = 5_000_000

    /// The inline image limit this dispatcher applies. Test seam: tests set a
    /// small value instead of building multi-megabyte images.
    var inlineImageLimit = ToolDispatcher.maxInlineImageBytes

    /// `imageNote` on a result whose image was over the inline budget and was
    /// saved to `path` instead.
    static let imageNoteSaved = "Image exceeded the inline size limit and was saved to path, a temporary file."

    /// `imageNote` on a result whose image was over the inline budget and
    /// could not be saved (the reason is in `saveError`).
    static let imageNoteUnsaved = "Image exceeded the inline size limit and could not be saved (see saveError), "
        + "so it is not in this reply. Take a smaller screenshot (zoom into a region) to see it."

    /// The running inline image budget of one reply, counted in step order.
    /// An image is admitted iff its decoded size is at most what is left
    /// (`limit` minus the bytes already admitted), so an image exactly
    /// filling the rest fits; only admitted images use up the budget, so a
    /// later smaller image can still fit after one that did not.
    struct InlineImageBudget {
        let limit: Int
        private(set) var inlined = 0

        init(limit: Int) {
            self.limit = limit
        }

        mutating func admit(_ bytes: Int) -> Bool {
            guard bytes <= limit - inlined else { return false }
            inlined += bytes
            return true
        }
    }

    /// An image over the reply's remaining inline budget: save it to
    /// `screenshotStore` whether or not `save_to_disk` was asked (the same
    /// save as `save_to_disk`, so the same `path` naming, policy and
    /// `CallScope` protection), and remove its `dataUrl` so no image block
    /// is sent for it. Adds `path` + `imageNote`; if the save fails, adds
    /// `saveError` + `imageNote` instead. Never throws: the image is never
    /// sent inline as a fallback, so the result fields are the only report.
    private func moveImageToDisk(_ result: JSONValue, bytes: Int, budget: InlineImageBudget,
                                 scope: SavedOutputStore.CallScope) -> JSONValue {
        guard case var .object(obj) = result else { return result }
        do {
            if case let .object(saved) = try saveScreenshotToDisk(result: result, scope: scope) { obj = saved }
            obj["imageNote"] = .string(Self.imageNoteSaved)
            logger.info("image of \(bytes) bytes over the inline budget (\(budget.inlined) of \(budget.limit) used); saved to disk")
        } catch {
            let saveError = Self.screenshotSaveError(error)
            logger.error("image of \(bytes) bytes over the inline budget not saved: \(saveError.message, privacy: .public)")
            obj["saveError"] = .string(saveError.message)
            obj["imageNote"] = .string(Self.imageNoteUnsaved)
        }
        obj.removeValue(forKey: "dataUrl")
        return .object(obj)
    }

    /// A screenshot save failure as the `DispatchError` a call reports.
    private static func screenshotSaveError(_ error: Error) -> DispatchError {
        if let err = error as? DispatchError { return err }
        return .internalError("computer.screenshot: \(error.localizedDescription)")
    }

    /// The `fullOutput*` fields `persistFullOutput` adds together.
    static let fullOutputFileFields = ["fullOutputPath", "fullOutputBytes", "fullOutputTruncated", "fullOutputNote"]

    /// Check, after all of a call's saves, that the files named by one
    /// result's `fullOutputPath` / `path` (only ones `scope` wrote) still
    /// exist. A vanished full-output file (its content is not in the reply)
    /// gets `saveError` and the could-not-be-saved note instead of its file
    /// fields. A vanished screenshot or GIF export loses `path` (and a GIF its
    /// `filename`) and is reported as a failed save: the
    /// returned error, or, for an image moved to disk for being over the
    /// inline budget (it has `imageNote` and no inline copy), `saveError`
    /// and the unsaved `imageNote` on the result.
    private func confirmSavedFiles(_ result: JSONValue, toolName: String,
                                   scope: SavedOutputStore.CallScope) -> (JSONValue, DispatchError?) {
        guard case var .object(obj) = result else { return (result, nil) }
        let isGone: (JSONValue?) -> String? = { value in
            guard case let .string(path)? = value, scope.wrote(path),
                  !FileManager.default.fileExists(atPath: path) else { return nil }
            return path
        }
        if let path = isGone(obj["fullOutputPath"]) {
            logger.warning("saved full output vanished before the call returned: \(path, privacy: .public)")
            let note = obj["fullOutputNote"]
            for field in Self.fullOutputFileFields { obj.removeValue(forKey: field) }
            obj["saveError"] = .string("\(toolName): the saved file was removed before the call returned: \(path)")
            obj["fullOutputNote"] = .string(Self.unsavedNote(replacing: note, toolName: toolName))
        }
        var error: DispatchError?
        if let path = isGone(obj["path"]) {
            obj.removeValue(forKey: "path")
            var label = "computer.screenshot"
            if toolName == "gif_creator" {
                // A GIF export's `filename` names the same vanished file.
                obj.removeValue(forKey: "filename")
                label = toolName
            }
            let gone = DispatchError.internalError("\(label): the saved file was removed before the call returned: \(path)")
            if obj["imageNote"] != nil {
                logger.error("\(gone.message, privacy: .public)")
                obj["saveError"] = .string(gone.message)
                obj["imageNote"] = .string(Self.imageNoteUnsaved)
            } else {
                error = gone
            }
        }
        return (.object(obj), error)
    }

    /// The per-result post-processing shared by top-level calls and batch
    /// steps:
    ///   1. Full-output side channel: ALWAYS strip `_fullOutput` so the
    ///      complete page content or script result never reaches the MCP
    ///      client inline; save
    ///      it and add the file fields (`persistFullOutput`).
    ///   2. GIF side channel: ALWAYS strip `_gifData`; for `gif_creator`, save
    ///      the GIF and add `path` + `filename` (`persistGifExport`). A failed
    ///      save is the step's save error (thrown at the top level).
    ///   3. Inline image budget: a result with an image `dataUrl` (one
    ///      `MCPServer.buildContentBlocks` would lift, `InlineImage`) that does
    ///      not fit what is left of `budget` is saved and loses its
    ///      `dataUrl` (`moveImageToDisk`), whatever the tool and whether or
    ///      not `save_to_disk` was asked.
    ///   4. Otherwise, `computer` screenshot / zoom with `save_to_disk: true`:
    ///      write the PNG and add `path` (`postProcessScreenshot`).
    /// Returns the processed result, what became of its `_fullOutput`, and,
    /// when a `save_to_disk` save of an image kept inline failed, the error
    /// (the result then has no `path`). The caller then fits the result into
    /// the reply's text budget (`fitText`).
    private func postProcessStep(toolName: String, params: JSONValue, result: JSONValue,
                                 scope: SavedOutputStore.CallScope,
                                 images: inout InlineImageBudget, text: inout InlineTextBudget) -> StepOutcome {
        let (withoutFullOutput, fullOutput) = persistFullOutput(toolName: toolName, result: result, scope: scope,
                                                                notes: &text.notes)
        let (stripped, gifError) = persistGifExport(toolName: toolName, params: params, result: withoutFullOutput,
                                                    scope: scope)
        if let gifError { return StepOutcome(result: stripped, saveError: gifError, fullOutput: fullOutput) }
        if let image = InlineImage(result: stripped) {
            let bytes = image.decodedByteCount
            if !images.admit(bytes) {
                return StepOutcome(result: moveImageToDisk(stripped, bytes: bytes, budget: images, scope: scope),
                                   saveError: nil, fullOutput: fullOutput)
            }
        }
        guard toolName == "computer" else { return StepOutcome(result: stripped, saveError: nil, fullOutput: fullOutput) }
        do {
            return StepOutcome(result: try postProcessScreenshot(result: stripped, params: params, scope: scope),
                               saveError: nil, fullOutput: fullOutput)
        } catch {
            return StepOutcome(result: stripped, saveError: Self.screenshotSaveError(error), fullOutput: fullOutput)
        }
    }

    /// One result after `postProcessStep`.
    private struct StepOutcome {
        let result: JSONValue
        /// A failed `save_to_disk` save of an image kept inline, or a failed
        /// `gif_creator` export save.
        let saveError: DispatchError?
        let fullOutput: FullOutputSave
    }

    /// What `persistFullOutput` did with a result's `_fullOutput`.
    private enum FullOutputSave {
        /// The result had no `_fullOutput`, or one on a tool not in
        /// `fullOutputTools` (dropped).
        case none
        /// Saved: the result has the `fullOutput*` fields.
        case saved
        /// Malformed or not saved: the result has `saveError` and the
        /// could-not-be-saved note.
        case failed
    }

    /// One `browser_batch` entry after its saves: the entry (its `result`
    /// replaced when it was post-processed) and any screenshot save error.
    private struct BatchStep {
        var item: JSONValue
        let processed: Bool
        let saveError: DispatchError?
    }

    /// Post-process every successful step of a `browser_batch` result
    /// (`results[i]` ran `actions[i]`; a stop entry, such as navigate's
    /// `invalid_url`, sits at the index of the action that stopped), or
    /// `nil` when the result is not batch-shaped (it is then processed as
    /// one result). All steps are saved first, then every saved file is
    /// confirmed. A step whose `save_to_disk` screenshot could not be saved
    /// (or vanished) gets `saveError` (the message a top-level call would
    /// have thrown) on its result and keeps its image.
    ///
    /// Steps are processed in order against the reply's one inline image
    /// budget and one inline text budget. The batch's own fields
    /// (`{"results":[],…}`) are charged to the text budget first; then each
    /// entry costs its JSON (result without its inline image) plus
    /// `stepMarkerBytes`. An entry with a result that does not fit what is
    /// left is filed, or sent anyway when filing would save nothing
    /// (`fitText`); an entry without one (an error or stop entry, its
    /// message and data bounded by `boundedErrorEntry`) is never filed and is
    /// charged as is. Each tool's over-limit guidance goes on its first
    /// over-limit step only (`OverLimitNotes`).
    ///
    /// Then the batch's activity fields (already reserved in `text` by
    /// `postProcess`, before any step was fitted) are added
    /// (`attachPageActivity`) and its `pageDiff` is fitted into what is left
    /// (`attachPageDiff`). Last,
    /// the reply text the batch would make (`MCPServer.replyTextBytes`, the
    /// same layout `buildContentBlocks` sends) is measured, those fields
    /// included; over `batchReplyCeiling` the whole batch is saved to one
    /// file instead (`fileWholeBatch`), whose stand-in keeps them.
    private func postProcessBatch(params: JSONValue, result: JSONValue, pageDiff: PageDiffReport?, diffReserve: Int,
                                  activityFields: [String: JSONValue], scope: SavedOutputStore.CallScope,
                                  images: inout InlineImageBudget, text: inout InlineTextBudget) -> JSONValue? {
        guard case var .object(batch) = result, case let .array(items)? = batch["results"] else {
            return nil
        }
        var actions: [JSONValue] = []
        if case let .object(paramsObj) = params, case let .array(list)? = paramsObj["actions"] {
            actions = list
        }
        var shell = batch
        shell["results"] = .array([])
        text.charge(MCPServer.jsonData(.object(shell)).count)
        var steps: [BatchStep] = []
        steps.reserveCapacity(items.count)
        for (index, item) in items.enumerated() {
            steps.append(saveBatchStep(item, index: index, action: index < actions.count ? actions[index] : nil,
                                       scope: scope, images: &images, text: &text))
        }
        let confirmed = steps.enumerated().map { index, step in
            confirmBatchStep(step, index: index, scope: scope)
        }
        batch["results"] = .array(confirmed)
        let withActivity = attachPageActivity(activityFields, to: .object(batch))
        text.release(diffReserve)
        if case let .object(withDiff) = attachPageDiff(pageDiff, to: withActivity, toolName: Self.batchToolName,
                                                       scope: scope, budget: &text) {
            batch = withDiff
        }
        let replyBytes = MCPServer.replyTextBytes(toolName: "browser_batch", result: .object(batch))
        guard replyBytes > batchReplyCeiling else { return .object(batch) }
        let ceiling = batchReplyCeiling
        logger.info("browser_batch: reply of \(replyBytes) text bytes over the \(ceiling)-byte ceiling; saving the whole batch")
        return fileWholeBatch(batch, items: confirmed, scope: scope)
    }

    /// Pass 1 of a batch: post-process one step's result with its action's
    /// `input` as params, then fit it into the text budget. A step without a
    /// string `name` is processed as an unknown tool (so `_fullOutput` is
    /// still stripped). Entries without a `result` pass through with their
    /// error bounded (`boundedErrorEntry`), charged to the text budget as
    /// they are.
    private func saveBatchStep(_ item: JSONValue, index: Int, action: JSONValue?, scope: SavedOutputStore.CallScope,
                               images: inout InlineImageBudget, text: inout InlineTextBudget) -> BatchStep {
        let marker = Self.stepMarkerBytes(index)
        guard case var .object(entry) = item, let stepResult = entry["result"] else {
            let bounded = Self.boundedErrorEntry(item)
            text.charge(MCPServer.jsonData(bounded).count + marker)
            return BatchStep(item: bounded, processed: false, saveError: nil)
        }
        var stepName = ""
        if case let .string(name)? = entry["name"] { stepName = name }
        var stepParams: JSONValue = .object([:])
        if case let .object(actionObj)? = action, let input = actionObj["input"] {
            stepParams = input
        }
        var outcome = postProcessStep(toolName: stepName, params: stepParams, result: stepResult,
                                      scope: scope, images: &images, text: &text)
        // The `saveError` a failed save_to_disk adds (`confirmBatchStep`) is
        // put in now, so the text budget counts it.
        if let saveError = outcome.saveError, case var .object(obj) = outcome.result {
            obj["saveError"] = .string(saveError.message)
            outcome = StepOutcome(result: .object(obj), saveError: saveError, fullOutput: outcome.fullOutput)
        }
        let shell = entry
        let fitted = fitText(toolName: stepName, step: outcome, scope: scope, budget: &text) { candidate in
            var costed = shell
            costed["result"] = Self.textPart(of: candidate)
            return MCPServer.jsonData(.object(costed)).count + marker
        }
        entry["result"] = fitted
        return BatchStep(item: .object(entry), processed: true, saveError: outcome.saveError)
    }

    /// Pass 2 of a batch: confirm one post-processed step's files and attach
    /// `saveError` when its screenshot was not saved.
    private func confirmBatchStep(_ step: BatchStep, index: Int, scope: SavedOutputStore.CallScope) -> JSONValue {
        guard step.processed, case var .object(entry) = step.item, let stepResult = entry["result"] else {
            return step.item
        }
        var stepName = ""
        if case let .string(name)? = entry["name"] { stepName = name }
        let (checked, goneError) = confirmSavedFiles(stepResult, toolName: stepName, scope: scope)
        var confirmed = checked
        if let saveError = step.saveError ?? goneError {
            logger.error("browser_batch step \(index): \(saveError.message, privacy: .public)")
            if case var .object(obj) = confirmed {
                obj["saveError"] = .string(saveError.message)
                confirmed = .object(obj)
            }
        }
        entry["result"] = confirmed
        return .object(entry)
    }

    // MARK: - Full output side channel (`_fullOutput`)

    /// Reserved result field the extension uses to carry the complete output
    /// of a `read_page` whose tree is over `max_chars` or the inline limit,
    /// or whose walk was stopped by its time limit (the tree JSON, every node
    /// with its `refId`), or of a
    /// `get_page_text` / `javascript_tool` result over the inline limit (see
    /// `src/shared/full-output.ts`). Never forwarded to the MCP client.
    static let fullOutputField = "_fullOutput"

    /// The tools whose results may carry `_fullOutput`, always in place of
    /// their content (a `read_page` result carrying one has no `root`): when
    /// it cannot be saved (or is malformed) the result reports it with
    /// `saveError` and the could-not-be-saved note, since the content is
    /// nowhere else.
    static let fullOutputTools: Set<String> = ["read_page", "get_page_text", "javascript_tool"]

    /// The most a `_fullOutput`'s content may hold: `read_page` JSON in
    /// UTF-16 code units (JS string length), other content in UTF-8 bytes.
    /// Mirrors `FULL_OUTPUT_MAX` in `src/shared/full-output.ts`, which the
    /// extension already applies in the same units (it cuts `read_page` at
    /// node boundaries, so its file is always valid JSON within the cap).
    /// The app re-applies it only as a defensive bound, so a forged side
    /// channel cannot make it write more: for content from the extension
    /// it never cuts.
    static let fullOutputMax = 5_000_000

    /// The full-output cap this dispatcher applies. Test seam.
    var fullOutputLimit = ToolDispatcher.fullOutputMax

    /// Where full outputs and every other result over the inline limit are
    /// saved (`Caches/page-reads/`, session-scoped; the directory keeps the
    /// name it had when it held page reads only). Tests point
    /// `directoryOverride` / `nowOverride` at fixtures.
    let pageReadStore = SavedOutputStore(policy: .pageReads)

    /// Remove `_fullOutput` from one tool result. When it is well-formed and
    /// the tool is in `fullOutputTools`, cut its content to `fullOutputLimit`
    /// (`prefix`, a defensive bound the extension's own cap never reaches; a
    /// cut JSON content is saved as `.txt`, being no longer JSON, and flagged
    /// `fullOutputTruncated`), write it via
    /// `pageReadStore` and add `fullOutputPath`, `fullOutputBytes`,
    /// `fullOutputTruncated` and `fullOutputNote` (the tool's over-limit
    /// note). A failed write (including a refusal because this session has
    /// already ended) is logged without the content, and the result, whose
    /// content is only in the side channel, gets `saveError` and the
    /// could-not-be-saved note, as it does when its `_fullOutput` is
    /// malformed. A `_fullOutput` on any other tool is dropped.
    private func persistFullOutput(toolName: String, result: JSONValue, scope: SavedOutputStore.CallScope,
                                   notes: inout OverLimitNotes) -> (JSONValue, FullOutputSave) {
        guard case var .object(obj) = result,
              let side = obj.removeValue(forKey: Self.fullOutputField) else {
            return (result, .none)
        }
        let isFullOutputTool = Self.fullOutputTools.contains(toolName)
        guard isFullOutputTool,
              case let .object(fields) = side,
              case let .string(rawContent)? = fields["content"],
              case let .string(rawExt)? = fields["ext"],
              rawExt == "json" || rawExt == "txt" else {
            logger.warning("\(toolName, privacy: .public): dropped a malformed or unexpected \(Self.fullOutputField, privacy: .public) field")
            guard isFullOutputTool else { return (.object(obj), .none) }
            let message = "\(toolName): could not save the result: the extension sent a malformed \(Self.fullOutputField) field"
            obj["saveError"] = .string(message)
            obj["fullOutputNote"] = .string(notes.unsaved(for: toolName))
            return (.object(obj), .failed)
        }
        let (content, cut) = Self.prefix(rawContent, maxUnits: fullOutputLimit, utf16: toolName == "read_page")
        let ext = cut ? "txt" : rawExt
        let data = Data(content.utf8)
        let stem = "\(toolName)-\(pageReadStore.nowMilliseconds)"
        do {
            let url = try pageReadStore.save(data, stem: stem, ext: ext, session: mcpUuid, scope: scope)
            obj["fullOutputPath"] = .string(url.path)
            obj["fullOutputBytes"] = .int(Int64(data.count))
            obj["fullOutputTruncated"] = .bool(cut || fields["truncated"] == .bool(true))
            obj["fullOutputNote"] = .string(notes.saved(for: toolName))
            return (.object(obj), .saved)
        } catch {
            let message = Self.fullOutputSaveError(toolName: toolName, error)
            logger.error("\(message, privacy: .public)")
            obj["saveError"] = .string(message)
            obj["fullOutputNote"] = .string(notes.unsaved(for: toolName))
            return (.object(obj), .failed)
        }
    }

    /// Post-process a `computer` tool result. When the params requested
    /// `action: "screenshot"` OR `action: "zoom"` (both return a
    /// screenshot-shaped `{ imageId, format:"png", dataUrl, … }` result) and
    /// `save_to_disk: true`, decode the `dataUrl` from the result, write the
    /// PNG bytes to a `screenshots/` subdirectory inside the app's Caches
    /// directory, and inject a `path` field into the result object. `zoom`
    /// is treated identically to `screenshot` for the on-disk save.
    ///
    /// **Location, retention, backup exclusion, collision handling:** all via
    /// `screenshotStore` (`SavedOutputPolicy.screenshots`): the sandbox
    /// container's `Caches/screenshots/`, 24 h / 100 files, written 0600 in a
    /// 0700 directory and excluded from backups. Pruning errors are logged and
    /// ignored — they never fail the screenshot call.
    ///
    /// `MCPServer.buildContentBlocks` strips `dataUrl` into a separate MCP
    /// image content block and stringifies the rest (including `path`) into
    /// the text content block — so `path` surfaces in the tool result text
    /// exactly as the schema promises.
    ///
    /// The same store and save (`saveScreenshotToDisk`) also take any image
    /// over the reply's inline budget (`moveImageToDisk`), with or without
    /// `save_to_disk`.
    ///
    /// Tests point `screenshotStore.directoryOverride` / `nowOverride` /
    /// `pruneOverrideForTest` at fixtures.
    let screenshotStore = SavedOutputStore(policy: .screenshots)

    /// Where a `pageDiff` over the reply's text limit is saved
    /// (`Caches/page-diffs/`, `SavedOutputPolicy.pageDiffs`, session-scoped
    /// and counted apart from `pageReadStore`; see `attachPageDiff`). Tests
    /// point `directoryOverride` / `nowOverride` at fixtures.
    let pageDiffStore = SavedOutputStore(policy: .pageDiffs)

    /// Where `gif_creator` exports are saved (`Caches/recordings/`,
    /// `SavedOutputPolicy.recordings`; see `persistGifExport`). Tests point
    /// `directoryOverride` / `nowOverride` at fixtures.
    let recordingStore = SavedOutputStore(policy: .recordings)

    /// The GIF export cap this dispatcher applies. Test seam.
    var gifExportLimit = ToolDispatcher.gifExportMaxBytes

    private func postProcessScreenshot(result: JSONValue, params: JSONValue,
                                       scope: SavedOutputStore.CallScope) throws -> JSONValue {
        // Only act on screenshot/zoom + save_to_disk: true. Both actions
        // return a screenshot-shaped result (imageId + png dataUrl), so the
        // on-disk save path is identical for them.
        guard case let .object(paramsObj) = params,
              case .bool(true)? = paramsObj["save_to_disk"] else {
            return result
        }
        let isSaveableAction: Bool
        if case .string("screenshot")? = paramsObj["action"] {
            isSaveableAction = true
        } else if case .string("zoom")? = paramsObj["action"] {
            isSaveableAction = true
        } else {
            isSaveableAction = false
        }
        guard isSaveableAction else { return result }
        return try saveScreenshotToDisk(result: result, scope: scope)
    }

    /// Write the screenshot's `dataUrl` PNG bytes to the Caches/screenshots/
    /// directory and return an updated result object with a `path` field
    /// added. The one image save: `save_to_disk` and the inline budget both
    /// use it. Only PNG is accepted (the `.screenshots` policy prunes `.png`
    /// files only).
    private func saveScreenshotToDisk(result: JSONValue, scope: SavedOutputStore.CallScope) throws -> JSONValue {
        guard case var .object(resultObj) = result else {
            throw DispatchError.internalError(
                "computer.screenshot: expected object result for save_to_disk"
            )
        }

        // Extract the data URL.
        guard case let .string(dataUrl)? = resultObj["dataUrl"] else {
            throw DispatchError.internalError(
                "computer.screenshot: save_to_disk requested but result has no dataUrl"
            )
        }

        // Strip the `data:image/png;base64,` prefix.
        let base64Prefix = "data:image/png;base64,"
        guard dataUrl.hasPrefix(base64Prefix) else {
            throw DispatchError.internalError(
                "computer.screenshot: dataUrl has unexpected format (expected data:image/png;base64, prefix)"
            )
        }
        let base64String = String(dataUrl.dropFirst(base64Prefix.count))

        // Decode base64 → raw PNG bytes. Decode STRICTLY (no
        // `.ignoreUnknownCharacters`): a valid `data:image/png;base64,` prefix
        // followed by a body containing junk/garbage characters must fail the
        // malformed-dataUrl branch and write NO file, rather than silently
        // stripping the junk and persisting a corrupt PNG.
        guard let pngData = Data(base64Encoded: base64String) else {
            throw DispatchError.internalError(
                "computer.screenshot: failed to base64-decode dataUrl"
            )
        }

        // Choose the filename stem: prefer imageId from the result (e.g.
        // "img_xxx.png"), fall back to a timestamp-based name. imageId is
        // sanitised before use as a path component: only [A-Za-z0-9._-]
        // accepted, ".." and any path separator or null byte rejected. Use the
        // fallback on validation failure. The store adds ".png" and resolves
        // collisions (`-1`, `-2`, …) without following symlinks.
        let fallbackStem = "screenshot_\(screenshotStore.nowMilliseconds)"
        let stem: String
        if case let .string(rawId)? = resultObj["imageId"], !rawId.isEmpty {
            // Strip exactly one trailing ".png" if present so we don't double-extend.
            let stripped = rawId.hasSuffix(".png") ? String(rawId.dropLast(4)) : rawId
            let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
            let unsafe = stripped == ".." || stripped.contains("/") || stripped.contains("\0")
                || stripped.unicodeScalars.contains(where: { !allowed.contains($0) })
            stem = unsafe ? fallbackStem : stripped
        } else {
            stem = fallbackStem
        }

        let finalURL: URL
        do {
            finalURL = try screenshotStore.save(pngData, stem: stem, ext: "png", scope: scope)
        } catch let err as SavedOutputStore.SaveError {
            throw DispatchError.internalError("computer.screenshot: \(err.message)")
        }

        // Inject the path field into the result object and return.
        resultObj["path"] = .string(finalURL.path)
        return .object(resultObj)
    }

    /// Send a tool_request to the Safari extension's background JS and
    /// await the response. This is the "default path" of `call()` factored
    /// out so the native fast-path (e.g. ref-based clicks that need to
    /// resolve a DOM element rect before synthesizing a CGEvent) can
    /// re-enter the JS path without recursing into `tryNativeDispatch`.
    ///
    /// When `dispatchViaSafariOverride` is set (test seam), ALL calls go
    /// through the override — including the mouse-click fall-through from
    /// `dispatchComputerNatively`. This makes the override a complete
    /// replacement for the real IPC path, not just the `resolveOnly` hop.
    ///
    /// `timeout` bounds the wait for the response (default `requestTimeout`,
    /// 30 s); the page-diff snapshot hop passes `snapshotTimeout` and a
    /// `gif_creator` `stop_recording` or `export` passes `gifDrainTimeout`,
    /// and its `start_recording` `gifStartTimeout`.
    ///
    /// `mayLaunch: false` (the diagnostic hop after a failed action) sends
    /// once or not at all: when Safari is not running nothing is sent
    /// (`dispatchMessage` itself would launch it) and the call is
    /// `browser_unavailable`; there is no cold-launch wait, no launch-and-retry
    /// when the send fails (that is `browser_unavailable` too), and no
    /// re-send on a startup hello.
    func dispatchViaSafari(name: String, params: JSONValue, timeout: TimeInterval? = nil,
                           mayLaunch: Bool = true) async throws -> JSONValue {
        let responseTimeout = timeout ?? requestTimeout
        // Test seam: the override replaces the entire IPC path.
        if let override = dispatchViaSafariOverride {
            return try await override(name, params)
        }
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
        // wait up to 25s for a startup hello newer than the one we last saw:
        // the bg page's proactive hello (mcpUuid: nil), which
        // `SafariWebExtensionHandler` broadcasts to every socket in
        // `<App Group>/mailboxes/`. Each MCP server's `IPCMailbox.deliver`
        // advances its hello generation and wakes `waitForStartupHello`.
        //
        // 25s gives generous headroom (empirically Safari + extension +
        // bg page bootstrap in 7-13s under cold load) while leaving 5s for
        // the actual dispatchMessage round-trip under the 30s total timeout.
        //
        // When Safari IS running we do NOT wait first: the page's startup
        // hello came long ago and will not repeat. A page that is loading
        // anyway (first load after an install, or a restart) can accept
        // `dispatchMessage` without error yet drop it; its startup hello
        // then triggers a re-send (`resendOnStartupHello`) after the send.
        //
        // The pre-check is only meaningful when the mailbox is actually
        // listening. In unit tests that exercise only the native dispatch
        // fast-path, the mailbox is constructed but never started — the
        // pre-check would wait forever for a Hello that can never arrive.
        // Skip entirely in that case.
        //
        // The hello generation is read BEFORE asking whether Safari runs: a
        // Safari launched (by anyone) right after that check, whose page sends
        // its startup hello before we park, still counts, instead of costing
        // the full 25 s wait.
        if !mayLaunch, !isSafariRunning() {
            throw DispatchError.browserUnavailable("Safari is not running; \(name) was not sent")
        }
        let launchGeneration = mailbox.startupHelloGeneration
        if mayLaunch, Self.needsColdLaunchPreCheck(mailboxListening: mailbox.isListening,
                                                   safariRunning: isSafariRunning()) {
            logger.notice(
                "Cold-launch pre-check: Safari not running (not in the running-application list, and no Safari process seen running since) — launching Safari and waiting up to 25s for a startup hello after generation \(launchGeneration, privacy: .public)"
            )
            // Fire-and-forget: if the launch fails, dispatchMessage will
            // also fail and the error-triggered fallback handles it. We
            // don't block on the launch itself because failing-fast on a
            // launch error would miss the case where Safari is already
            // starting up (race condition with startup timing).
            openSafari { [weak self] launchError in
                if let launchError {
                    self?.logger.warning(
                        "Cold-launch: Safari launch returned error (may already be starting): \(String(describing: launchError), privacy: .public)"
                    )
                }
            }
            // Wait for the new bg page's startup hello (any hello newer than
            // `launchGeneration`, even one that lands before we park).
            //
            // 25s timeout: generous for Safari cold launch (empirically 7-13s)
            // while keeping 5s headroom for the subsequent dispatchMessage.
            do {
                _ = try await mailbox.waitForStartupHello(after: launchGeneration, timeout: 25.0)
                logger.notice("Cold-launch pre-check: bg page ready — proceeding to dispatchMessage")
            } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
                logger.warning(
                    "Cold-launch pre-check: bg page did not become ready within 25s — proceeding anyway"
                )
                // Proceed: dispatchMessage may still succeed if the extension
                // loaded but the hello was missed, or it will fail fast and
                // the retry path will wait for a hello again.
            } catch {
                logger.warning(
                    "Cold-launch pre-check: waitForStartupHello error: \(String(describing: error), privacy: .public) — proceeding anyway"
                )
            }
        }

        // Default path: push the tool_request to the Safari extension's
        // background JS via SFSafariApplication.dispatchMessage.
        // The API launches Safari if it isn't already running.
        let id = UUID().uuidString
        let request = ToolRequest(id: id, mcpUuid: mcpUuid, tool: name, params: params)

        // Every message travels as fragments (app/Shared/Fragment.swift): one
        // dispatchMessage per fragment, whose userInfo is the fragment's
        // Foundation-tree form. The extension reassembles them; a small
        // request is a single fragment, so a single dispatchMessage.
        let userInfos: [[String: Any]]
        do {
            userInfos = try MailboxFraming.fragments(for: .toolRequest(request))
                .map(FragmentCodec.foundationObject)
        } catch {
            throw DispatchError.internalError("Request encode failed: \(error)")
        }

        // Register the response waiter, and wait until it IS registered,
        // BEFORE the first send — eliminates the race where a very fast
        // response arrives before we'd registered.
        //
        // The multi-hop response chain (dispatchMessage → Safari routes to
        // .appex → .appex's SafariWebExtensionHandler calls beginRequest →
        // MailboxClient connects → writes frame → disconnects) can complete
        // in under 10ms in practice, and an `async let` child registers after
        // an arbitrary scheduler hop, so starting it is not enough: we wait
        // for its `onRegistered`. Being registered before any send also lets
        // `resendOnStartupHello` read `isAwaitingResponse == false` as
        // "settled" (delivered, timed out or cancelled), never as "not yet
        // registered".
        //
        // A failed dispatch leaves the waiter parked; the 30s timeout (or the
        // cancellation when this scope throws) cleans it up.
        let (registration, registered) = AsyncStream<Never>.makeStream()
        async let response: ToolResponse = mailbox.awaitResponse(
            id: id, timeout: responseTimeout, onRegistered: { registered.finish() }
        )
        for await _ in registration {}

        // Read the hello generation BEFORE sending: a startup hello counted
        // after this point means the page (re)opened its port around or
        // after our send and may have dropped it (see `resendOnStartupHello`).
        let firstGeneration = mailbox.startupHelloGeneration
        let firstError = await dispatchFragments(userInfos)
        logDispatch(id: id, fragments: userInfos.count, error: firstError, generation: firstGeneration, attempt: .first)
        if firstError is CancellationError { throw CancellationError() }
        let sentGeneration: UInt64
        if let firstError, !mayLaunch {
            throw DispatchError.browserUnavailable("dispatchMessage failed: \(firstError.localizedDescription)")
        } else if let firstError {
            // dispatchMessage failed — extension not installed/enabled or
            // Safari could not be launched. Launch Safari via NSWorkspace and
            // retry the whole fragment sequence up to 3 times with jitter (an
            // identical re-sent fragment is ignored by the extension's
            // reassembler). Its hello waits consume the hellos up to its
            // successful attempt, so the hello re-send below starts from there
            // and never re-sends for a hello the retry path already acted on.
            logger.warning(
                "dispatchMessage failed: \(String(describing: firstError), privacy: .public). Attempting Safari launch fallback."
            )
            sentGeneration = try await launchSafariAndRetryDispatch(
                id: id, userInfos: userInfos, since: firstGeneration
            )
        } else {
            sentGeneration = firstGeneration
        }

        // Await the response while re-sending on each new startup hello. Once
        // the response settles (delivered, timed out, or cancelled with this
        // call) the re-sender is cancelled and awaited, so no hello waiter
        // outlives this call. That await is prompt: every wait and send in
        // the re-sender ends at cancellation — a `dispatchMessage` already
        // handed to Safari still goes, but its completion is not awaited.
        let resender = mayLaunch ? Task {
            await self.resendOnStartupHello(id: id, userInfos: userInfos, after: sentGeneration)
        } : nil
        let outcome: Result<ToolResponse, Error>
        do {
            outcome = .success(try await response)
        } catch {
            outcome = .failure(error)
        }
        resender?.cancel()
        await resender?.value

        let resp: ToolResponse
        do {
            resp = try outcome.get()
        } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
            throw DispatchError.mailboxTimeout(
                "Tool \(name) did not respond within \(Int(responseTimeout))s"
            )
        } catch is CancellationError {
            throw CancellationError()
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
            throw DispatchError.toolError(err.code, err.message, err.requires, err.data)
        } else {
            throw DispatchError.internalError("Malformed tool response")
        }
    }

    // MARK: - dispatchMessage helpers

    /// Re-send a request's fragments each time a startup hello newer than
    /// `generation` arrives while its response is still awaited, at most
    /// `maxStartupHelloResends` times. Returns when the cap is reached or the
    /// task is cancelled (the caller cancels it once the response settles:
    /// delivered, timed out, or cancelled with the call).
    ///
    /// Why: while the extension's background page is loading (first load
    /// after an install, or a restart), `dispatchMessage` can complete
    /// without error yet reach no `port.onMessage` listener, and nothing
    /// else would ever re-send. The page's startup hello marks the moment it
    /// can receive.
    ///
    /// When a re-send can start: only after `isAwaitingResponse` said the
    /// response is still awaited. The waiter registered before the first
    /// send (`dispatchViaSafari`), so `false` always means settled, and a
    /// re-send starts within `requestTimeout` (30 s) of the first send. The
    /// check and the send are not atomic: the response or the deadline can
    /// land between them, so one re-send can begin just after the response
    /// arrived. The cancellation that follows stops it before its next
    /// fragment, and the call does not wait for the `dispatchMessage`
    /// already in flight (`dispatchOne`).
    ///
    /// Double execution: a page that already received the request ignores
    /// the copy. Its fragment reassembler lives as long as the page (it
    /// survives port reconnects) and treats every fragment of a message it
    /// completed within the last 60 s as a duplicate (`completed` memory in
    /// src/shared/fragment.ts), and fragments of a partly received request
    /// are byte-identical, so the request is still assembled and run once.
    /// Accepted residual risk: if the page restarted in between (unloaded
    /// and loaded again), the new page has no record of the first copy; if
    /// the old page had already started the tool, the new page runs it
    /// again.
    private func resendOnStartupHello(id: String, userInfos: [[String: Any]], after generation: UInt64) async {
        var seen = generation
        for resend in 1...Self.maxStartupHelloResends {
            guard let next = try? await mailbox.waitForStartupHello(after: seen, timeout: nil),
                  !Task.isCancelled, mailbox.isAwaitingResponse(id: id) else { return }
            seen = next
            let error = await dispatchFragments(userInfos)
            logDispatch(id: id, fragments: userInfos.count, error: error, generation: next, attempt: .resend(resend))
            if error is CancellationError { return }
        }
    }

    /// Which send of a request a `logDispatch` line reports.
    private enum SendAttempt: CustomStringConvertible {
        /// The first send in `dispatchViaSafari`.
        case first
        /// Attempt n of the Safari-launch retry (`launchSafariAndRetryDispatch`).
        case retry(Int)
        /// Re-send n on a startup hello (`resendOnStartupHello`).
        case resend(Int)

        var description: String {
            switch self {
            case .first: return "first"
            case .retry(let attempt): return "retry-\(attempt)"
            case .resend(let attempt): return "resend-\(attempt)"
            }
        }
    }

    /// The one log line per send of a request's fragment sequence, whichever
    /// path sent it. Never logs payload contents.
    private func logDispatch(id: String, fragments: Int, error: Error?, generation: UInt64, attempt: SendAttempt) {
        let errorText = error.map { String(describing: $0) } ?? "nil"
        logger.info(
            "dispatchMessage id=\(id, privacy: .public) send=\(attempt.description, privacy: .public) fragments=\(fragments, privacy: .public) error=\(errorText, privacy: .public) helloGeneration=\(generation, privacy: .public)"
        )
    }

    /// Send a request's fragments in order, one `dispatchMessage` each,
    /// stopping at (and returning) the first failure. `nil` = all sent.
    /// A cancelled task gets `CancellationError` before its next fragment,
    /// or at once while one is in flight (see `dispatchOne`).
    private func dispatchFragments(_ userInfos: [[String: Any]]) async -> Error? {
        for userInfo in userInfos {
            if Task.isCancelled { return CancellationError() }
            if let error = await dispatchOne(userInfo) { return error }
        }
        return nil
    }

    /// One `SFSafariApplication.dispatchMessage`, or `dispatchMessageOverride`
    /// when a test set it. Returns the completion handler's error — or
    /// `CancellationError` as soon as the task is cancelled, without waiting
    /// for that completion (Safari still delivers a message it was already
    /// handed; its late completion is ignored). A task cancelled before the
    /// send never sends.
    private func dispatchOne(_ userInfo: [String: Any]) async -> Error? {
        let completion = DispatchCompletion()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { (cont: CheckedContinuation<Error?, Never>) in
                guard completion.park(cont) else { return }
                if let override = dispatchMessageOverride {
                    override(userInfo) { completion.settle($0) }
                    return
                }
                SFSafariApplication.dispatchMessage(
                    withName: "tool_request",
                    toExtensionWithIdentifier: AppConstants.extensionBundleId,
                    userInfo: userInfo
                ) { completion.settle($0) }
            }
        } onCancel: {
            completion.settle(CancellationError())
        }
    }

    /// Open Safari via NSWorkspace (or `openApplicationOverride`) without
    /// activating it; `completion` gets the launch error, if any.
    private func openSafari(completion: @escaping (Error?) -> Void) {
        if let openOverride = openApplicationOverride {
            return completion(openOverride())
        }
        let safariURL = URL(fileURLWithPath: "/Applications/Safari.app")
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.addsToRecentItems = false
        NSWorkspace.shared.openApplication(at: safariURL, configuration: config) { _, launchError in
            completion(launchError)
        }
    }

    /// `openSafari(completion:)`, awaited.
    private func openSafari() async -> Error? {
        await withCheckedContinuation { (cont: CheckedContinuation<Error?, Never>) in
            openSafari { cont.resume(returning: $0) }
        }
    }

    /// Safari launch + multi-attempt retry of the fragment sequence. Called
    /// when the first attempt fails (typically because Safari was not running
    /// or the extension wasn't found). We open Safari via NSWorkspace, wait
    /// for the bg page's proactive startup hello to arrive (which the appex
    /// broadcasts to every socket in `<App Group>/mailboxes/`), and then retry
    /// up to 3 times with jitter between attempts. Each attempt re-sends the
    /// whole sequence; fragments the extension already holds are identical
    /// duplicates, which its reassembler ignores.
    ///
    /// The bg-page readiness wait (up to 15s for the initial wait, 0.5s between
    /// subsequent attempts) is the same mechanism as the cold-launch primary
    /// path: `AppexForwarder.broadcast` fans out the undirected hello to all
    /// listening MCP servers; `IPCMailbox` reassembles it and advances its
    /// startup-hello generation, waking `waitForStartupHello`. The initial
    /// wait accepts any hello newer than `generation` (read before the failed
    /// first send), so a hello that landed before we got here is not missed;
    /// each re-check accepts any hello since the previous failed attempt.
    ///
    /// Returns the hello generation read just before the successful attempt,
    /// from which `dispatchViaSafari` watches for further hellos. Each attempt
    /// logs one `logDispatch` line, like every other send of the request.
    ///
    /// 15s timeout for the initial readiness wait (vs. 25s on the primary
    /// path): the primary path's `awaitResponse` is already in-flight with
    /// the full `requestTimeout` budget. The retry path contributes to that
    /// budget, so a shorter wait here leaves more headroom for the subsequent
    /// `dispatchMessage` round-trips.
    ///
    /// Between attempts a jittered sleep of 150ms ± 50ms is inserted to
    /// prevent lockstep races when multiple in-flight calls all fail at once.
    /// Worst-case additional latency for the retry loop: ~1.3s
    /// (2 jitter sleeps × ~150ms + 2 readiness re-checks × 500ms),
    /// on top of the existing 15s initial launch wait.
    private func launchSafariAndRetryDispatch(
        id: String, userInfos: [[String: Any]], since generation: UInt64
    ) async throws -> UInt64 {
        if let launchError = await openSafari() {
            logger.error(
                "Safari launch fallback failed: \(String(describing: launchError), privacy: .public)"
            )
            throw DispatchError.browserUnavailable(
                "Safari is not running and could not be launched: \(launchError.localizedDescription)"
            )
        }

        // Safari is launching. Wait for the bg page's proactive startup hello
        // before retrying. Timeout is `retryInitialReadinessTimeout` (15s in
        // production; tests fire the injected scheduler).
        do {
            _ = try await mailbox.waitForStartupHello(after: generation, timeout: retryInitialReadinessTimeout)
            logger.info("launchSafariAndRetryDispatch: bg page ready — beginning dispatch retry loop")
        } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
            logger.warning(
                "launchSafariAndRetryDispatch: bg page did not become ready within \(self.retryInitialReadinessTimeout)s — retrying dispatchMessage anyway"
            )
        } catch {
            logger.warning(
                "launchSafariAndRetryDispatch: waitForStartupHello error: \(String(describing: error), privacy: .public) — retrying anyway"
            )
        }

        // Up to 3 attempts in the retry path.
        let maxAttempts = 3
        let retryStart = Date()
        var lastError: Error?
        var failedGeneration = generation

        for attempt in 1...maxAttempts {
            if attempt > 1 {
                // 150ms ± 50ms jitter: uniform random in [100ms, 200ms].
                let jitterNs = UInt64.random(in: 100_000_000...200_000_000)
                try? await retrySleep(jitterNs)

                // Short re-synchronisation wait: go at once if the page
                // (re)opened its port since the previous failed attempt, else
                // give it a moment. A timeout here is non-fatal — we attempt
                // the dispatch regardless.
                do {
                    _ = try await mailbox.waitForStartupHello(
                        after: failedGeneration, timeout: retryBetweenAttemptReadinessTimeout
                    )
                } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
                    logger.info(
                        "launchSafariAndRetryDispatch: attempt \(attempt) readiness re-check timed out — proceeding anyway"
                    )
                } catch {
                    logger.info(
                        "launchSafariAndRetryDispatch: attempt \(attempt) readiness re-check error: \(String(describing: error), privacy: .public) — proceeding anyway"
                    )
                }
            }

            let attemptGeneration = mailbox.startupHelloGeneration
            let dispatchError = await dispatchFragments(userInfos)
            logDispatch(id: id, fragments: userInfos.count, error: dispatchError,
                        generation: attemptGeneration, attempt: .retry(attempt))
            guard let dispatchError else { return attemptGeneration }
            if dispatchError is CancellationError { throw dispatchError }
            lastError = dispatchError
            failedGeneration = attemptGeneration
        }

        let totalMs = Int(Date().timeIntervalSince(retryStart) * 1000)
        logger.error(
            "launchSafariAndRetryDispatch: all \(maxAttempts) dispatch attempts failed (total=\(totalMs)ms): \(String(describing: lastError), privacy: .public)"
        )
        throw DispatchError.browserUnavailable(
            "Safari extension is not reachable after launch: \(lastError?.localizedDescription ?? "unknown error")"
        )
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
                return try await dispatchResizeWindowNatively(params: params)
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
    /// can serve the action).
    ///
    /// **Mouse fast-path (6 scoped actions):** `left_click`, `right_click`,
    /// `double_click`, `triple_click`, `hover`, and `scroll` attempt a
    /// trusted CGEvent dispatch via the HID event tap
    /// (`event.post(tap: .cghidEventTap)`) when a key-window predicate
    /// is satisfied:
    ///
    ///   1. `inputBridge` is wired.
    ///   2. Accessibility is granted (plain Bool check — NOT `requireAccessibility()`
    ///      which throws and would surface `permission_denied`).
    ///   3. `SafariUIQueries.isSafariFrontmost()` — cheap NSWorkspace check,
    ///      no Apple Events; returns false quickly when Safari is backgrounded.
    ///   4. `resolveOnly()` returns non-nil `screenCoordinate` AND
    ///      `windowMatchURL`.
    ///   5. `isTargetWindowKey(matchingTabURL:)` — confirms front Safari
    ///      window's current tab URL matches the resolved URL.
    ///   6. `requireSafariPid()` + CGEventBridge method at `screenCoordinate`.
    ///
    /// Any miss at 1–5 or throw at 6 → `os_log` + `return nil` → unchanged
    /// JS path. The fast-path being unavailable must never fail a tool call.
    /// Result carries `method: "native"` when the fast-path fires.
    ///
    /// `left_click_drag` shares this predicate via `dispatchDragNatively`
    /// (a two-coordinate resolve hop). `scroll_to` remains JS-only.
    ///
    /// **Keyboard** (`type`, `key`): native CGEvent.postToPid (isTrusted:true),
    /// regardless of window focus. The JS _resolveOnly hop provides the
    /// target tab URL for the AE window-stack reorder.
    ///
    /// All other actions (screenshot, wait, zoom, etc.) are served by JS.
    private func dispatchComputerNatively(params: JSONValue) async throws -> JSONValue? {
        guard case let .object(obj) = params else { return nil }
        guard case let .string(action)? = obj["action"] else { return nil }
        // Resolve-only requests are dispatcher-internal. If MCPServer
        // sanitization is bypassed somehow, refuse to recurse into
        // native dispatch and defer to JS instead.
        if case .bool(true)? = obj["_resolveOnly"] { return nil }

        switch action {
        // Mouse actions: attempt trusted CGEvent fast-path when the target
        // window is passively detected to be the key window; fall back to
        // JS synthetic DOM events otherwise. `left_click_drag` shares the
        // same predicate (via `dispatchDragNatively`); `scroll_to` remains
        // JS-only (not within the scoped-action set).
        case "left_click", "right_click", "double_click", "triple_click",
             "hover", "scroll":
            return try await dispatchMouseNatively(action: action, obj: obj)

        case "left_click_drag":
            // Trusted drag fast-path: same key-window predicate as the click
            // family, gated on a two-coordinate (start + end) resolve hop.
            // Any predicate miss falls back to JS synthetic DOM events.
            return try await dispatchDragNatively(action: action, obj: obj)

        case "scroll_to":
            return nil

        case "type":
            // Keyboard input: native CGEvent path (isTrusted: true).
            guard let bridge = inputBridge else { return nil }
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
            try requireAccessibility()
            // Type/key keyboard delivery uses CGEvent.postToPid which targets
            // Safari's process regardless of which window is frontmost in
            // Safari. To route keystrokes to the requested tab we (1) activate
            // the tab in its window via the JS resolve hop, (2) reorder
            // Safari's window stack via Apple Events so the target tab's
            // window is at index 1, and (3) verify pre-/post-delivery that
            // the target tab is still active. Any verify mismatch returns a
            // `tab_mismatch` error rather than silently misdelivering.
            logger.debug(
                "type dispatch: length=\(text.count) targetPid=\(pid) tabId=\(String(describing: obj["tabId"]), privacy: .public)"
            )
            try await focusTargetWindow(action: action, tabId: obj["tabId"])
            try await verifyActiveTab(action: action, tabId: obj["tabId"], phase: .pre)
            try await bridge.type(text: text, targetPid: pid)
            try await verifyActiveTab(
                action: action,
                tabId: obj["tabId"],
                phase: .post,
                bestEstimateMisdeliveredChars: text.count
            )
            return successPayload(obj: obj, action: action, extra: [
                "typed":  .bool(true),
                "method": .string("native")
            ])

        case "key":
            // Keyboard input: native CGEvent path (isTrusted: true).
            guard let bridge = inputBridge else { return nil }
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
            try requireAccessibility()
            logger.debug(
                "key dispatch: text=\(text, privacy: .public) times=\(times) targetPid=\(pid) tabId=\(String(describing: obj["tabId"]), privacy: .public)"
            )
            try await focusTargetWindow(action: action, tabId: obj["tabId"])
            try await verifyActiveTab(action: action, tabId: obj["tabId"], phase: .pre)
            // Total key/type events emitted, for the post-verify
            // best-estimate when focus is stolen mid-sequence.
            var emittedEvents = 0
            for _ in 0..<times {
                for token in tokens {
                    switch token {
                    case .press(let keyCode, let modifiers):
                        try await bridge.pressKey(keyCode, modifiers: modifiers, times: 1, targetPid: pid)
                        emittedEvents += 1
                    case .typeChars(let chars):
                        // Bare-single-char fall-through (M-01 part 2): the
                        // piece isn't in the symbolic-key table AND has no
                        // modifiers, so we synthesise it as a Unicode `type`
                        // burst. Equivalent ergonomically to
                        // `computer.type text: chars`.
                        try await bridge.type(text: chars, targetPid: pid)
                        emittedEvents += chars.count
                    }
                }
            }
            try await verifyActiveTab(
                action: action,
                tabId: obj["tabId"],
                phase: .post,
                bestEstimateMisdeliveredChars: emittedEvents
            )
            return successPayload(obj: obj, action: action, extra: [
                "pressed": .string(text),
                "repeat":  .int(Int64(times))
            ])

        default:
            // All other actions (screenshot, wait, scroll, scroll_to,
            // hover, zoom, and any future additions) are served by the
            // JS handler in src/extension/capture/computer.ts.
            return nil
        }
    }

    /// Attempt trusted CGEvent mouse dispatch for one of the 6 scoped
    /// actions (`left_click`, `right_click`, `double_click`, `triple_click`,
    /// `hover`, `scroll`). Returns a success payload with
    /// `method:"native"` when the fast-path fires; returns nil to fall
    /// back to the JS path on any predicate miss or error.
    ///
    /// Gate order (cheap-first):
    ///   1. `inputBridge != nil`
    ///   2. `PermissionsHelper.isAccessibilityGranted()` as plain Bool
    ///   3. `SafariUIQueries.isSafariFrontmost()` (NSWorkspace, no AE)
    ///   4. `resolveOnly(...)` → non-nil `screenCoordinate` AND `windowMatchURL`,
    ///      and `visible` not reported `false` (a ref that resolves to a
    ///      zero-area element — `display: none`, collapsed, off-screen — is a
    ///      predicate miss, so the JS path serves it and reports `visible:false`
    ///      rather than a trusted event landing on whatever is at that point)
    ///   5. `isTargetWindowKey(matchingTabURL:)` (one AE round-trip)
    ///   6. `requireSafariPid()` + CGEventBridge method
    private func dispatchMouseNatively(action: String, obj: [String: JSONValue]) async throws -> JSONValue? {
        // Gate 1: bridge wired?
        guard let bridge = inputBridge else {
            mouseLogger.debug("\(action, privacy: .public): gate1 miss — no inputBridge; JS fallback")
            return nil
        }
        // Gate 2: accessibility granted? (plain Bool — must NOT throw)
        guard PermissionsHelper.isAccessibilityGranted() else {
            mouseLogger.debug("\(action, privacy: .public): gate2 miss — accessibility not granted; JS fallback")
            return nil
        }
        // Gate 3: Safari frontmost? (cheap NSWorkspace check, no AE)
        guard SafariUIQueries.isSafariFrontmost() else {
            mouseLogger.debug("\(action, privacy: .public): gate3 miss — Safari not frontmost; JS fallback")
            return nil
        }
        // Gate 4: resolveOnly hop → screenCoordinate + windowMatchURL
        //
        // Bug-1 fix: forward the incoming `coordinate` ([x,y] viewport point)
        // as `viewport:` so the JS _resolveOnly handler emits a `screenCoordinate`
        // in its response. With `viewport: nil` and no `ref`, JS returned no
        // `screenCoordinate`, so gate 4 always missed for coordinate-based actions.
        // Ref-based calls pass `ref:` and `viewport: nil` (unchanged). If neither
        // is present, gate 4 will correctly miss (no screenCoordinate) → JS fallback.
        let incomingViewport: CGPoint?
        if case let .array(arr) = obj["coordinate"] ?? .null, arr.count == 2,
           let x = (try? numericDouble(arr[0], context: "coordinate[0]")),
           let y = (try? numericDouble(arr[1], context: "coordinate[1]")) {
            incomingViewport = CGPoint(x: x, y: y)
        } else {
            incomingViewport = nil
        }
        let resolved: ResolveOnlyResult
        do {
            resolved = try await resolveOnly(
                action:   action,
                tabId:    obj["tabId"],
                ref:      obj["ref"],
                viewport: incomingViewport
            )
        } catch {
            mouseLogger.debug("\(action, privacy: .public): gate4 miss — resolveOnly threw: \(String(describing: error), privacy: .public); JS fallback")
            return nil
        }
        guard let screenCoordinate = resolved.screenCoordinate else {
            mouseLogger.debug("\(action, privacy: .public): gate4 miss — no screenCoordinate in resolve result; JS fallback")
            return nil
        }
        guard let windowMatchURL = resolved.windowMatchURL else {
            mouseLogger.debug("\(action, privacy: .public): gate4 miss — no windowMatchURL in resolve result; JS fallback")
            return nil
        }
        // A ref-bearing resolve reports `visible`; `false` is a zero-area
        // element, whose centre is not a place to post a trusted event.
        // Absent (coordinate-based resolve) is not a miss.
        if resolved.visible == false {
            mouseLogger.debug("\(action, privacy: .public): gate4 miss — resolved element not visible; JS fallback")
            return nil
        }
        // Gate 5: confirm the front Safari window's tab URL matches
        guard isTargetWindowKey(matchingTabURL: windowMatchURL) else {
            mouseLogger.debug("\(action, privacy: .public): gate5 miss — front window URL does not match \(windowMatchURL, privacy: .public); JS fallback")
            return nil
        }
        // Gate 6: get Safari PID + post CGEvent
        do {
            let pid = try requireSafariPid()
            // Parse the optional `modifiers` string (e.g. "cmd+shift") once
            // for the whole click family. The MCP `computer` schema carries
            // cmd/ctrl/shift/alt click modifiers in the DEDICATED `modifiers`
            // field — SEPARATE from `text` (which is keyboard text/keys for
            // the type/key actions and is NOT a click-modifier source). The
            // JS synthetic-event fallback reads `modifiers`, so the native
            // trusted path must too. Unknown tokens throw (caught by gate-6's
            // `do/catch` → JS fallback). `scroll`/`hover` ignore modifiers
            // (they carry none on the wire).
            let modifiers = try parseModifiers(obj["modifiers"])
            // Success fields the native fast-path returns: the click family
            // and `hover` report `clicked:true` / `hovered:true`. A trusted
            // HID-tap event DID post, so reporting that is truthful.
            // `scroll` reports no distance: the wheel event is delivered
            // asynchronously and nothing here observes how far (or whether)
            // the page moved, so `scrolledX` / `scrolledY` (which the JS
            // synthetic path reports) are absent on this path.
            // `method:"native"` is added below to discriminate the trusted path.
            switch action {
            case "left_click":
                try await bridge.leftClick(at: screenCoordinate, modifiers: modifiers, targetPid: pid)
            case "right_click":
                try await bridge.rightClick(at: screenCoordinate, modifiers: modifiers, targetPid: pid)
            case "double_click":
                try await bridge.doubleClick(at: screenCoordinate, modifiers: modifiers, targetPid: pid)
            case "triple_click":
                try await bridge.tripleClick(at: screenCoordinate, modifiers: modifiers, targetPid: pid)
            case "hover":
                try await bridge.mouseMove(to: screenCoordinate, targetPid: pid)
            case "scroll":
                // Bug-2 fix: the MCP contract uses scroll_direction (up|down|left|right)
                // and scroll_amount (default 3), not deltaX/deltaY. Translate to pixel
                // deltas in DOM convention (down/right = positive), matching the JS
                // fallback path (injected-scroll.ts). Direction sign mapping:
                //
                //   "down"  → dy = +(stepPx * amount)   DOM-convention positive = down
                //   "up"    → dy = -(stepPx * amount)   DOM-convention negative = up
                //   "right" → dx = +(stepPx * amount)   DOM-convention positive = right
                //   "left"  → dx = -(stepPx * amount)   DOM-convention negative = left
                //
                // NOTE: CGEvent scroll-wheel sign is INVERTED relative to DOM convention.
                // CGEventBridge.scroll() negates both axes when constructing the
                // CGEvent so the on-screen scroll direction matches this DOM-convention
                // mapping and the JS fallback. Do NOT negate here — negate in the bridge.
                // Native scroll only engages when an anchor coordinate was supplied (so
                // incomingViewport is non-nil and gate 4 produced a screenCoordinate);
                // without it gate 4 misses and this branch is never reached.
                // Fix 1: compute pixel delta in Double first, then round to nearest
                // Int — preserves fractional amounts (e.g. 1.9 → 190px, matching the
                // JS path's `stepPx * amount` which keeps full Double precision).
                // Truncating with Int(v) first (old code) would give 1 → ×100 = 100px,
                // a 9px divergence from JS for amount=1.9.
                let stepPx = 100.0
                let amount: Double = {
                    switch obj["scroll_amount"] {
                    case .int(let v)?:    return max(1.0, Double(v))
                    case .double(let v)?: return max(1.0, v)
                    default:              return 3.0
                    }
                }()
                // Fix 2: missing or unknown scroll_direction → gate miss → JS fallback.
                // The JS path raises InvalidParamsError for a missing/invalid direction;
                // the native path must not silently no-op with (0,0) and return success.
                guard case let .string(dir)? = obj["scroll_direction"] else {
                    mouseLogger.debug("\(action, privacy: .public): gate6 miss — scroll_direction absent; JS fallback")
                    return nil
                }
                let deltaX: Int
                let deltaY: Int
                switch dir {
                case "down":  deltaX = 0; deltaY = +Int((stepPx * amount).rounded())
                case "up":    deltaX = 0; deltaY = -Int((stepPx * amount).rounded())
                case "right": deltaX = +Int((stepPx * amount).rounded()); deltaY = 0
                case "left":  deltaX = -Int((stepPx * amount).rounded()); deltaY = 0
                default:
                    mouseLogger.debug("\(action, privacy: .public): gate6 miss — unknown scroll_direction '\(dir, privacy: .public)'; JS fallback")
                    return nil
                }
                try await bridge.scroll(at: screenCoordinate, deltaX: deltaX, deltaY: deltaY, targetPid: pid)
            default:
                // Should not happen given the caller's switch.
                return nil
            }
            mouseLogger.info("\(action, privacy: .public): fast-path succeeded at screenCoordinate=(\(screenCoordinate.x, format: .fixed(precision: 1)), \(screenCoordinate.y, format: .fixed(precision: 1))) pid=\(pid)")
            return successPayload(
                obj: obj,
                action: action,
                extra: mouseSuccessFields(action: action, obj: obj)
            )
        } catch {
            mouseLogger.warning("\(action, privacy: .public): gate6 error — \(String(describing: error), privacy: .public); JS fallback")
            return nil
        }
    }

    /// Attempt a trusted CGEvent drag for `left_click_drag`. Resolves BOTH
    /// the drag-start (`start_coordinate`) and drag-end (`coordinate`)
    /// viewport points to screen space in a single resolve hop, then posts a
    /// real OS drag (mouseDown→dragged→mouseUp) via `bridge.mouseDrag`.
    /// Returns a `method:"native"` success payload on success; returns nil to
    /// fall back to the JS synthetic-DOM path on any predicate miss or error.
    ///
    /// Gate order mirrors `dispatchMouseNatively` exactly (cheap-first):
    ///   1. `inputBridge != nil`
    ///   2. accessibility granted (plain Bool — must NOT throw)
    ///   3. Safari frontmost (NSWorkspace, no AE)
    ///   4. `resolveOnly(...)` → non-nil `screenCoordinate` (end),
    ///      `screenEndCoordinate` (start), AND `windowMatchURL`
    ///   5. `isTargetWindowKey(matchingTabURL:)` (one AE round-trip)
    ///   6. `requireSafariPid()` + `bridge.mouseDrag`
    ///
    /// JS resolve contract (`doResolveOnly`): the request's `coordinate`
    /// resolves to `screenCoordinate` and `start_coordinate` resolves to
    /// `screenEndCoordinate`. We therefore pass the drag END as `viewport:`
    /// and the drag START as `viewportEnd:` so the resolved `screenCoordinate`
    /// is the END and `screenEndCoordinate` is the START. The bridge call is
    /// `mouseDrag(from: start, to: end)`.
    /// Naming trap: `start_coordinate` is passed in the `viewportEnd:` slot of
    /// `resolveOnly`, which the JS reports back as `screenEndCoordinate`; that is
    /// why the local `screenStart` reads from `resolved.screenEndCoordinate` (the
    /// "end" field) and `screenEnd` reads from `resolved.screenCoordinate`.
    private func dispatchDragNatively(action: String, obj: [String: JSONValue]) async throws -> JSONValue? {
        // Gate 1: bridge wired?
        guard let bridge = inputBridge else {
            mouseLogger.debug("\(action, privacy: .public): gate1 miss — no inputBridge; JS fallback")
            return nil
        }
        // Gate 2: accessibility granted? (plain Bool — must NOT throw)
        guard PermissionsHelper.isAccessibilityGranted() else {
            mouseLogger.debug("\(action, privacy: .public): gate2 miss — accessibility not granted; JS fallback")
            return nil
        }
        // Gate 3: Safari frontmost? (cheap NSWorkspace check, no AE)
        guard SafariUIQueries.isSafariFrontmost() else {
            mouseLogger.debug("\(action, privacy: .public): gate3 miss — Safari not frontmost; JS fallback")
            return nil
        }
        // Gate 4: resolve BOTH endpoints. The drag needs explicit start +
        // end viewport coordinates; if either is missing the JS path owns it.
        let startViewport: CGPoint?
        if case let .array(arr) = obj["start_coordinate"] ?? .null, arr.count == 2,
           let x = (try? numericDouble(arr[0], context: "start_coordinate[0]")),
           let y = (try? numericDouble(arr[1], context: "start_coordinate[1]")) {
            startViewport = CGPoint(x: x, y: y)
        } else {
            startViewport = nil
        }
        let endViewport: CGPoint?
        if case let .array(arr) = obj["coordinate"] ?? .null, arr.count == 2,
           let x = (try? numericDouble(arr[0], context: "coordinate[0]")),
           let y = (try? numericDouble(arr[1], context: "coordinate[1]")) {
            endViewport = CGPoint(x: x, y: y)
        } else {
            endViewport = nil
        }
        guard let startViewport = startViewport, let endViewport = endViewport else {
            mouseLogger.debug("\(action, privacy: .public): gate4 miss — drag needs both start_coordinate and coordinate; JS fallback")
            return nil
        }
        let resolved: ResolveOnlyResult
        do {
            // Pass END as `viewport:` (→ screenCoordinate) and START as
            // `viewportEnd:` (→ screenEndCoordinate), per the JS contract.
            resolved = try await resolveOnly(
                action:      action,
                tabId:       obj["tabId"],
                ref:         obj["ref"],
                viewport:    endViewport,
                viewportEnd: startViewport
            )
        } catch {
            mouseLogger.debug("\(action, privacy: .public): gate4 miss — resolveOnly threw: \(String(describing: error), privacy: .public); JS fallback")
            return nil
        }
        guard let screenEnd = resolved.screenCoordinate else {
            mouseLogger.debug("\(action, privacy: .public): gate4 miss — no screenCoordinate (end) in resolve result; JS fallback")
            return nil
        }
        guard let screenStart = resolved.screenEndCoordinate else {
            mouseLogger.debug("\(action, privacy: .public): gate4 miss — no screenEndCoordinate (start) in resolve result; JS fallback")
            return nil
        }
        guard let windowMatchURL = resolved.windowMatchURL else {
            mouseLogger.debug("\(action, privacy: .public): gate4 miss — no windowMatchURL in resolve result; JS fallback")
            return nil
        }
        // Gate 5: confirm the front Safari window's tab URL matches.
        guard isTargetWindowKey(matchingTabURL: windowMatchURL) else {
            mouseLogger.debug("\(action, privacy: .public): gate5 miss — front window URL does not match \(windowMatchURL, privacy: .public); JS fallback")
            return nil
        }
        // Gate 6: get Safari PID + post the drag.
        do {
            let pid = try requireSafariPid()
            // Honor cmd/ctrl/shift/alt modifiers carried in the dedicated
            // `modifiers` field (parity with the click family and the JS
            // synthetic-event fallback) — NOT `text`, which is keyboard
            // text/keys and not a drag-modifier source.
            let modifiers = try parseModifiers(obj["modifiers"])
            try await bridge.mouseDrag(from: screenStart, to: screenEnd, modifiers: modifiers, targetPid: pid)
            mouseLogger.info("\(action, privacy: .public): fast-path drag from=(\(screenStart.x, format: .fixed(precision: 1)), \(screenStart.y, format: .fixed(precision: 1))) to=(\(screenEnd.x, format: .fixed(precision: 1)), \(screenEnd.y, format: .fixed(precision: 1))) pid=\(pid)")
            // Match the JS synthetic drag result shape (`{clicked:true,
            // coordinate:[endX,endY]}`) so the result is identical regardless
            // of which path delivered the drag. `coordinate` echoes the END
            // viewport point (the JS path echoes `[args.endX, args.endY]`).
            var dragExtra: [String: JSONValue] = [
                "method":  .string("native"),
                "clicked": .bool(true)
            ]
            if let endCoord = obj["coordinate"] {
                dragExtra["coordinate"] = endCoord
            }
            return successPayload(obj: obj, action: action, extra: dragExtra)
        } catch {
            mouseLogger.warning("\(action, privacy: .public): gate6 error — \(String(describing: error), privacy: .public); JS fallback")
            return nil
        }
    }

    /// Returns `true` iff Safari is frontmost AND the URL of the current
    /// tab of its front window equals `matchingTabURL` (non-empty exact
    /// string match). Any thrown error from the AppleScript round-trip
    /// yields `false` — the predicate is best-effort.
    ///
    /// Call this ONLY after `SafariUIQueries.isSafariFrontmost()` has
    /// returned `true` (it is not re-checked here to avoid a TOCTOU gap).
    private func isTargetWindowKey(matchingTabURL: String) -> Bool {
        guard !matchingTabURL.isEmpty else { return false }
        // Require a wired bridge; missing bridge → predicate false.
        guard let bridge = windowBridge else {
            mouseLogger.debug("isTargetWindowKey: no windowBridge wired; predicate false")
            return false
        }
        // `try?` on a throwing call that returns `String` yields `String?`.
        guard let currentURL = try? bridge.frontWindowCurrentTabURL() else {
            mouseLogger.debug("isTargetWindowKey: frontWindowCurrentTabURL threw; predicate false")
            return false
        }
        let match = !currentURL.isEmpty && currentURL == matchingTabURL
        mouseLogger.debug("isTargetWindowKey: frontURL=\(currentURL, privacy: .public) targetURL=\(matchingTabURL, privacy: .public) match=\(match)")
        return match
    }

    /// Resolve the target tab's URL and ask Safari (via Apple Events) to
    /// make the window whose current tab matches that URL the front-most
    /// one. Used by `type` / `key` (no coordinate input) where the
    /// resolve hop is only there to (1) activate the tab in its window
    /// and (2) tell us which Safari window to reorder.
    ///
    /// Error policy (H-02): the AE window reorder is REQUIRED for safe
    /// keyboard delivery — without it, keystrokes may land in a different
    /// Safari window than the one hosting the target tab. We therefore
    /// propagate `bringTargetWindowFront` failures up to the dispatcher
    /// rather than swallowing them (a previous "log + proceed" policy was
    /// promoted to "raise" as part of the silent-misdelivery fix). The
    /// resolve hop itself is still best-effort — if JS returns no URL
    /// (e.g. about:blank during load) we proceed without reorder; the
    /// follow-up verify step catches any resulting mismatch.
    private func focusTargetWindow(action: String, tabId: JSONValue?) async throws {
        let resolved: ResolveOnlyResult
        do {
            resolved = try await resolveOnly(action: action, tabId: tabId, ref: nil, viewport: nil)
        } catch {
            logger.warning(
                "focusTargetWindow: resolveOnly failed for \(action); proceeding without window focus: \(String(describing: error), privacy: .public)"
            )
            return
        }
        guard let matchingTabURL = resolved.windowMatchURL else {
            // JS couldn't supply a URL (tab queried in a state where
            // chrome.tabs.get returned no url, e.g. about:blank during
            // load). Proceed without window-focus correction — the verify
            // step still catches any active-tab mismatch.
            return
        }
        // Propagate AE reorder errors: the post-verify hop catches focus
        // theft AFTER delivery, but a reorder failure BEFORE delivery
        // means the wrong window is at index 1 and keystrokes will land
        // in some other tab. Surface as a structured `tab_mismatch`
        // rather than blindly typing.
        try bringTargetWindowFront(matchingTabURL: matchingTabURL, action: action)
    }

    /// Wrapper around `WindowControlBridge.setSafariWindowFront` that
    /// (H-02) propagates Apple Events reorder failures up to the
    /// dispatcher instead of swallowing them.
    ///
    /// Previously this method logged + continued ("events reach Safari,
    /// possibly the wrong window" was deemed acceptable). That policy
    /// silently misdelivered keystrokes when a sibling window's tab
    /// shared focus contention. The new policy surfaces the failure so
    /// the caller can return a structured error to the MCP client.
    private func bringTargetWindowFront(matchingTabURL: String?, action: String) throws {
        guard let matchingTabURL = matchingTabURL else { return }
        guard let bridge = windowBridge else {
            // No bridge wired (e.g. unit tests injecting a stub) — leave
            // the window stack alone but don't fail; the verify step
            // catches any resulting mismatch in production. Logged at
            // warning so test setups that genuinely WANT to exercise the
            // AE path notice the missing bridge.
            logger.warning(
                "bringTargetWindowFront: no windowBridge wired (testing without AE); skipping reorder for \(action)"
            )
            return
        }
        do {
            try bridge.setSafariWindowFront(matchingTabURL: matchingTabURL)
            logger.debug(
                "bringTargetWindowFront: AE window reorder succeeded for \(action, privacy: .public) url=\(matchingTabURL, privacy: .public)"
            )
        } catch {
            logger.warning(
                "bringTargetWindowFront: AE reorder failed for \(action); propagating: \(String(describing: error), privacy: .public)"
            )
            throw error
        }
    }

    /// Verification phase for `verifyActiveTab`. `pre` runs after the AE
    /// reorder but before any keystrokes; `post` runs after delivery to
    /// catch focus theft mid-typing.
    enum VerifyPhase: String {
        case pre
        case post
    }

    /// Pre-/post-verify hop for the native keyboard fast-path. Issues a
    /// non-activating mailbox round-trip back to JS asking for the
    /// `(activeTabIdInWindow, activeUrlInWindow)` pair of the requested
    /// tab's window. If the active tab is NOT the requested tab, throws
    /// `DispatchError.toolError(.tabMismatch, …)`.
    ///
    /// `phase: .pre` runs after `focusTargetWindow` but before any
    /// keystrokes are synthesised; a mismatch means the requested tab
    /// failed to become active (e.g. window was closed, tab was moved,
    /// another agent stole focus between resolve and verify). No
    /// keystrokes are delivered when pre-verify fails.
    ///
    /// `phase: .post` runs after delivery. A mismatch means focus was
    /// stolen mid-typing; the dispatcher returns `tab_mismatch` with the
    /// supplied `bestEstimateMisdeliveredChars` so the caller knows the
    /// upper bound on keystrokes that may have landed elsewhere.
    ///
    /// The JS hop uses `_resolveOnly: true` + `_skipActivate: true` so
    /// the verify itself does NOT activate the tab — only reads state.
    /// If the resolve hop itself fails (transient executeScript error,
    /// tab gone), the verify is treated as INCONCLUSIVE: pre-verify
    /// throws `tab_mismatch` (safe default — no delivery happens);
    /// post-verify swallows the error since delivery already occurred
    /// and there's no way to recover.
    private func verifyActiveTab(
        action: String,
        tabId: JSONValue?,
        phase: VerifyPhase,
        bestEstimateMisdeliveredChars: Int? = nil
    ) async throws {
        // No tabId to verify against → nothing to do (legacy paths that
        // pre-date per-tab routing). This shouldn't happen for `type`/`key`
        // in production (MCPServer enforces the schema), but we don't want
        // to throw on a path that historically didn't verify.
        guard let tabId = tabId else { return }
        let verify: VerifyOnlyResult
        do {
            verify = try await verifyOnly(action: action, tabId: tabId)
        } catch {
            // Resolve hop itself failed (e.g. tab closed between resolve
            // and verify). Pre-verify treats as a mismatch (safer to not
            // type than to type into an unknown tab); post-verify
            // swallows.
            switch phase {
            case .pre:
                logger.warning(
                    "verifyActiveTab(pre): verify hop threw — treating as mismatch: \(String(describing: error), privacy: .public)"
                )
                let requestedTabId = jsonNumberToInt64(tabId)
                throw DispatchError.toolError(
                    .tabMismatch,
                    "computer.\(action): pre-delivery verify hop failed; refusing to type into an unknown tab",
                    nil,
                    .object([
                        "code":           .string(MailboxErrorCode.tabMismatch.rawValue),
                        "message":        .string("pre-delivery verify hop failed"),
                        "phase":          .string(phase.rawValue),
                        "requestedTabId": requestedTabId.map { .int($0) } ?? .null,
                        "reason":         .string("verify_hop_failed"),
                        "hint":           .string("computer.\(action): JS verify path threw; check that the requested tab is still alive")
                    ])
                )
            case .post:
                logger.warning(
                    "verifyActiveTab(post): verify hop threw — leaving result as ok (delivery already happened): \(String(describing: error), privacy: .public)"
                )
                return
            }
        }
        // Decide whether the active tab matches the requested one.
        let requestedTabId = jsonNumberToInt64(tabId)
        let isMatch: Bool
        if let active = verify.activeTabIdInWindow, let requested = requestedTabId {
            isMatch = active == requested
        } else if verify.activeTabIdInWindow == nil {
            // JS couldn't determine the active tab in the target window
            // (e.g. tab not found, query failed). Treat the same as a
            // resolve-hop failure: pre throws, post swallows.
            switch phase {
            case .pre:
                logger.warning(
                    "verifyActiveTab(pre): JS reported no activeTabIdInWindow — treating as mismatch"
                )
                throw DispatchError.toolError(
                    .tabMismatch,
                    "computer.\(action): cannot verify active tab; refusing to type",
                    nil,
                    .object([
                        "code":           .string(MailboxErrorCode.tabMismatch.rawValue),
                        "message":        .string("cannot verify active tab"),
                        "phase":          .string(phase.rawValue),
                        "requestedTabId": requestedTabId.map { .int($0) } ?? .null,
                        "reason":         .string("active_tab_unavailable")
                    ])
                )
            case .post:
                logger.warning(
                    "verifyActiveTab(post): JS reported no activeTabIdInWindow — leaving result as ok"
                )
                return
            }
        } else {
            // requestedTabId was unparseable (shouldn't happen) — treat
            // as inconclusive.
            isMatch = true
        }
        if isMatch { return }
        // Mismatch — raise `tab_mismatch`.
        var extras: [String: JSONValue] = [
            "code":           .string(MailboxErrorCode.tabMismatch.rawValue),
            "message":        .string("requested tab is not the active tab in its window"),
            "phase":          .string(phase.rawValue),
            "requestedTabId": requestedTabId.map { .int($0) } ?? .null
        ]
        if let active = verify.activeTabIdInWindow {
            extras["activeTabIdInWindow"] = .int(active)
        }
        if let activeUrl = verify.activeUrlInWindow {
            extras["activeUrlInWindow"] = .string(activeUrl)
        }
        if let requestedUrl = verify.requestedUrl {
            extras["requestedUrl"] = .string(requestedUrl)
        }
        if phase == .post, let estimate = bestEstimateMisdeliveredChars {
            extras["bestEstimateMisdeliveredChars"] = .int(Int64(estimate))
        }
        logger.warning(
            "verifyActiveTab(\(phase.rawValue, privacy: .public)): tab_mismatch for \(action, privacy: .public) — requested=\(String(describing: requestedTabId), privacy: .public) active=\(String(describing: verify.activeTabIdInWindow), privacy: .public)"
        )
        throw DispatchError.toolError(
            .tabMismatch,
            Self.tabMismatchMessage(action: action, requested: requestedTabId, active: verify.activeTabIdInWindow,
                                    phase: phase, misdelivered: bestEstimateMisdeliveredChars),
            nil,
            .object(extras)
        )
    }

    /// The `tab_mismatch` message of a `type` / `key` whose tab was not (or
    /// stopped being) the active tab of its window: what happened to the
    /// input, and what to do.
    static func tabMismatchMessage(action: String, requested: Int64?, active: Int64?, phase: VerifyPhase,
                                   misdelivered: Int?) -> String {
        let tab = "tab \(requested.map(String.init) ?? "?")"
        let other = active.map { "tab \($0)" } ?? "another tab"
        switch phase {
        case .pre:
            return "computer.\(action): \(tab) could not be made the active tab of its window (\(other) is); "
                + "nothing was sent. Retry."
        case .post:
            let unit = action == "type" ? "characters" : "key presses"
            let amount = misdelivered.map { "up to \($0) \(unit)" } ?? "some \(unit)"
            return "computer.\(action): \(tab) stopped being the active tab of its window during the call; "
                + "\(amount) may have gone to \(other). Check that tab before retrying."
        }
    }

    /// Coerce a JSONValue carrying a numeric (int|double) tabId to Int64.
    /// Returns nil for non-numeric inputs.
    private func jsonNumberToInt64(_ value: JSONValue?) -> Int64? {
        switch value {
        case .int(let v)?:    return v
        case .double(let v)?: return Int64(v)
        default:              return nil
        }
    }

    /// Result of a `_verifyOnly` JS hop. Mirrors the keys returned by
    /// `doResolveOnly` when invoked with `_skipActivate: true`.
    struct VerifyOnlyResult {
        let activeTabIdInWindow: Int64?
        let activeUrlInWindow: String?
        let requestedUrl: String?
        /// WebExtension window id of the requested tab.
        let windowId: Int64?
    }

    /// Ask the JS-side `computer` handler to report `(activeTabIdInWindow,
    /// activeUrlInWindow, requestedUrl)` for the target tab WITHOUT
    /// activating the tab. The dispatcher uses this for the pre-/post-
    /// delivery verify on the native keyboard fast-path.
    ///
    /// The `_skipActivate: true` flag suppresses the `tabs.update({active:
    /// true})` side-effect that `_resolveOnly` would otherwise perform —
    /// otherwise the verify would itself re-activate the requested tab and
    /// always "succeed".
    private func verifyOnly(action: String, tabId: JSONValue) async throws -> VerifyOnlyResult {
        let verifyParams: [String: JSONValue] = [
            "action":        .string(action),
            "tabId":         tabId,
            "_resolveOnly":  .bool(true),
            "_skipActivate": .bool(true)
        ]
        let result = try await dispatchViaSafari(name: "computer", params: .object(verifyParams))
        guard case let .object(resp) = result else {
            throw DispatchError.internalError(
                "verifyOnly: JS returned non-object for action \(action)"
            )
        }
        var activeTabId: Int64?
        switch resp["activeTabIdInWindow"] {
        case .int(let v)?:    activeTabId = v
        case .double(let v)?: activeTabId = Int64(v)
        default:              break
        }
        var activeUrl: String?
        if case let .string(v)? = resp["activeUrlInWindow"], !v.isEmpty {
            activeUrl = v
        }
        var requestedUrl: String?
        if case let .string(v)? = resp["windowMatchURL"], !v.isEmpty {
            requestedUrl = v
        }
        return VerifyOnlyResult(
            activeTabIdInWindow: activeTabId,
            activeUrlInWindow: activeUrl,
            requestedUrl: requestedUrl,
            windowId: jsonNumberToInt64(resp["windowId"])
        )
    }

    /// Payload returned by the JS `_resolveOnly` short-circuit.
    ///
    /// Used by both the `type`/`key` keyboard path and the 6-action
    /// mouse key-window fast-path.
    ///
    /// Fields on `ResolveOnlyResult`:
    ///
    /// - `screenCoordinate`: The JS-computed screen-space point Swift
    ///   dispatches `CGEvent.postToPid` to. Required for all scoped-mouse
    ///   fast-path actions (`left_click`, `right_click`, `double_click`,
    ///   `triple_click`, `hover`, `scroll`) when the key-window predicate
    ///   is satisfied. Absent for `type`/`key` resolves (only
    ///   `windowMatchURL` matters there).
    /// - `screenEndCoordinate`: End point for drag actions (not on the
    ///   scoped-mouse fast-path; retained for parse-compatibility).
    /// - `viewportCoordinate`: Viewport-space echo for ref-bearing resolves;
    ///   returned verbatim to the MCP caller.
    /// - `windowMatchURL`: Active for both keyboard and mouse paths.
    ///   Keyboard: AppleEvent window-reorder match key (`setSafariWindowFront`).
    ///   Mouse: key-window predicate URL match (`isTargetWindowKey`).
    /// - `visible`: Present for ref-bearing resolves: `false` when the element
    ///   has a zero-area bounding rect. The mouse fast-path treats `false` as a
    ///   predicate miss (JS fallback). Absent for coordinate-based resolves.
    struct ResolveOnlyResult {
        let screenCoordinate: CGPoint?
        let screenEndCoordinate: CGPoint?
        let viewportCoordinate: CGPoint?
        let windowMatchURL: String?
        let visible: Bool?
    }

    /// Ask the JS-side `computer` handler to translate viewport coords
    /// to screen coords (and optionally resolve a `ref`'s rect-center)
    /// for the target tab WITHOUT dispatching synthetic events. Used by
    /// every native CGEvent dispatch (click-family, drag, type, key) to:
    ///   1. Compute the screen-coordinate point Swift should dispatch
    ///      to — JS knows `window.screenX/Y` for the target tab's
    ///      window and is the only sandbox-compatible source of truth.
    ///   2. Resolve any `ref` to its bounding-rect center.
    ///   3. Activate the target tab in its window via
    ///      `chrome.tabs.update({active: true})` so subsequent
    ///      keystrokes land in the right place.
    ///   4. Return the target tab's URL so Swift can ask Safari
    ///      (via Apple Events) to find the window whose current tab
    ///      matches that URL and reorder it to index 1.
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
        ref: JSONValue?,
        viewport: CGPoint?,
        viewportEnd: CGPoint? = nil,
        skipActivate: Bool = false
    ) async throws -> ResolveOnlyResult {
        // Modifiers, text, etc. are deliberately OMITTED from the
        // resolve-only payload. The JS resolve path doesn't dispatch
        // DOM events — it only computes geometry and (optionally)
        // resolves a ref — so it would do nothing with those fields.
        // Keeping the payload minimal also avoids exposing
        // dispatcher-side state (modifier mask) to the page-world
        // resolution code.
        var resolveObj: [String: JSONValue] = [
            "action":       .string(action),
            "_resolveOnly": .bool(true)
        ]
        // `_skipActivate: true` suppresses the `tabs.update({active: true})`
        // side-effect that `doResolveOnly` would otherwise perform. Callers
        // that only need the tab's *window* resolved (e.g. `resize_window`
        // targeting) — and must NOT foreground the tab — set this; the
        // mouse/keyboard fast-path resolves leave it false so the tab is
        // activated for event delivery.
        if skipActivate {
            resolveObj["_skipActivate"] = .bool(true)
        }
        if let tabId = tabId { resolveObj["tabId"] = tabId }
        if let ref = ref { resolveObj["ref"] = ref }
        if let viewport = viewport {
            resolveObj["coordinate"] = jsonCoordinate(viewport)
        }
        if let viewportEnd = viewportEnd {
            resolveObj["start_coordinate"] = jsonCoordinate(viewportEnd)
        }

        let result = try await dispatchViaSafari(name: "computer", params: .object(resolveObj))

        guard case let .object(resp) = result else {
            throw DispatchError.internalError(
                "resolve-only: JS returned non-object for action \(action)"
            )
        }

        // `screenCoordinate` is the primary output — JS-computed
        // screen-space point Swift dispatches CGEvent at. Required for
        // all click/drag paths; absent for type/key resolves where only
        // the windowMatchURL matters.
        var screenCoord: CGPoint?
        if case let .array(arr)? = resp["screenCoordinate"], arr.count == 2 {
            let x = try numericDouble(arr[0], context: "resolve-only screenCoordinate[0]")
            let y = try numericDouble(arr[1], context: "resolve-only screenCoordinate[1]")
            screenCoord = CGPoint(x: x, y: y)
        }
        var screenEnd: CGPoint?
        if case let .array(arr)? = resp["screenEndCoordinate"], arr.count == 2 {
            let x = try numericDouble(arr[0], context: "resolve-only screenEndCoordinate[0]")
            let y = try numericDouble(arr[1], context: "resolve-only screenEndCoordinate[1]")
            screenEnd = CGPoint(x: x, y: y)
        }
        // Viewport coordinate echoed back for ref-bearing resolves so
        // the dispatcher can return it to the MCP caller verbatim.
        var viewportCoord: CGPoint?
        if case let .array(arr)? = resp["coordinate"], arr.count == 2 {
            let x = try numericDouble(arr[0], context: "resolve-only coordinate[0]")
            let y = try numericDouble(arr[1], context: "resolve-only coordinate[1]")
            viewportCoord = CGPoint(x: x, y: y)
        }
        // Target tab URL — the cross-runtime window-match key for the
        // AE reorder (see `AppleScriptBridge.setSafariWindowFront(
        // matchingTabURL:)`). JS reads it from `chrome.tabs.get(tabId).url`;
        // present whenever JS could read the tab's URL.
        var windowMatchURL: String?
        if case let .string(v)? = resp["windowMatchURL"], !v.isEmpty {
            windowMatchURL = v
        }

        var visible: Bool?
        if case let .bool(v)? = resp["visible"] {
            visible = v
        }

        return ResolveOnlyResult(
            screenCoordinate: screenCoord,
            screenEndCoordinate: screenEnd,
            viewportCoordinate: viewportCoord,
            windowMatchURL: windowMatchURL,
            visible: visible
        )
    }

    /// Look up Safari's PID; throw `BridgeError.safariNotRunning` if
    /// Safari isn't currently running. The dispatcher's cold-launch
    /// pre-check normally takes care of launching Safari before we reach
    /// the native fast-path, but tool calls that go directly to native
    /// dispatch (e.g. unit tests, or warm-Safari paths after a recent
    /// quit) can still hit this — surface a clean
    /// `browser_unavailable` rather than letting `postToPid(0)` silently
    /// fail. A Safari whose process could not be identified gives no pid
    /// either (`BridgeError.safariProcessUnverified`), so keys never go to a
    /// pid another program may have been given.
    private func requireSafariPid() throws -> pid_t {
        try SafariUIQueries.safariInputPid()
    }

    /// Check Accessibility (Input Monitoring for CGEvent purposes). The
    /// grant is required to POST CGEvents to another process. We check
    /// up-front so the user gets a `permission_denied` error rather
    /// than a silent no-op when the post is gated by macOS.
    private func requireAccessibility() throws {
        guard PermissionsHelper.isAccessibilityGranted() else {
            throw BridgeError.accessibilityDenied
        }
    }

    /// Maximum characters accepted by `computer.type` in a single tool
    /// invocation. Picked so that even a worst-case (one CGEvent pair per
    /// grapheme) burst stays bounded. Larger payloads should be split by
    /// the caller — that's also nicer for screen-reader / IME flows.
    static let maxTypeLength = 16384

    /// Native `resize_window`, the only implementation: the extension's
    /// handler refuses the tool (`browser.windows.update` does not resize the
    /// real window), and this never falls through to it — a missing window
    /// bridge is a typed `not_supported`, not a hand-off.
    ///
    /// Safari's AppleScript window ids are not the WebExtension window ids,
    /// so the window is identified by the URL of its selected tab. One
    /// `_resolveOnly` + `_skipActivate` hop (a benign `hover` carrying only
    /// `tabId`) reports the tab's URL, its WebExtension `windowId` and the
    /// selected tab of its window; the bridge then resizes the one window
    /// showing that URL as its selected tab. Nothing is resized, and the
    /// error is `tab_mismatch` (`data.reason` says why), when the window
    /// cannot be pinned to the tab:
    ///   - the tab has no readable URL or window id yet (`tab_url_unavailable`,
    ///     `tab_window_unavailable`);
    ///   - the tab is not the selected tab of its window, so its URL does not
    ///     identify its window (`tab_not_selected_in_window`);
    ///   - no Safari window, or more than one, shows that URL as its selected
    ///     tab (`no_window_matches`, `several_windows_match` — from the bridge).
    /// An unknown tab is `tab_not_found`; Automation denied is
    /// `permission_denied` with `requires: apple_events_grant`.
    ///
    /// The reply carries the size read back from Safari after the resize, so
    /// a clamped or refused resize shows in `width` / `height`.
    private func dispatchResizeWindowNatively(params: JSONValue) async throws -> JSONValue {
        guard case let .object(obj) = params else {
            throw BridgeError.invalidInput("resize_window: params must be an object")
        }
        guard let bridge = windowBridge else {
            throw DispatchError.toolError(
                .notSupported,
                "resize_window needs the app's Safari window bridge, which is not available here",
                "native_bridge",
                .object(["tool": .string("resize_window")])
            )
        }

        let width = try parsePositiveInt(obj["width"], field: "width")
        let height = try parsePositiveInt(obj["height"], field: "height")
        let tabId = try parseResizeTabId(obj["tabId"])

        let target = try await resizeTarget(tabId: tabId)
        let size = try bridge.resizeSafariWindow(matchingTabURL: target.url, width: width, height: height)

        return .object([
            "windowId": .int(target.windowId),
            "tabId":    .int(tabId),
            "width":    .int(Int64(size.width)),
            "height":   .int(Int64(size.height))
        ])
    }

    /// `resize_window`'s required `tabId`: a number with an integer value.
    private func parseResizeTabId(_ value: JSONValue?) throws -> Int64 {
        switch value {
        case .int(let v)?:
            return v
        case .double(let v)? where v.isFinite && v == v.rounded() && abs(v) < 9e15:
            return Int64(v)
        default:
            throw BridgeError.invalidInput("tabId is required and must be an integer")
        }
    }

    /// The URL and WebExtension window id of the window `resize_window`
    /// should resize, once the hop has shown that URL identifies the tab's
    /// window. See `dispatchResizeWindowNatively`.
    private func resizeTarget(tabId: Int64) async throws -> (url: String, windowId: Int64) {
        // `hover` is a benign computer action accepted by the JS resolve hop;
        // `_skipActivate` reads the tab's window without foregrounding the tab.
        let hop = try await verifyOnly(action: "hover", tabId: .int(tabId))
        guard let url = hop.requestedUrl else {
            throw resizeNotIdentified(tabId, "tab_url_unavailable", "the tab has no readable URL yet")
        }
        guard let windowId = hop.windowId else {
            throw resizeNotIdentified(tabId, "tab_window_unavailable", "Safari reports no window for the tab")
        }
        guard hop.activeTabIdInWindow == tabId else {
            throw resizeNotIdentified(
                tabId, "tab_not_selected_in_window",
                "the tab is not the selected tab of its window, so its URL does not identify its window",
                advice: "Make it the active tab of its window first (a computer screenshot of it does), then retry."
            )
        }
        return (url, windowId)
    }

    /// The `tab_mismatch` error for a `resize_window` whose window cannot be
    /// pinned to its tab, with `advice` (what to do) when there is any.
    private func resizeNotIdentified(_ tabId: Int64, _ reason: String, _ why: String,
                                     advice: String? = nil) -> DispatchError {
        logger.warning("resize_window: window not identified (\(reason, privacy: .public)); nothing resized")
        return .toolError(
            .tabMismatch,
            "resize_window: the window of tab \(tabId) cannot be identified: \(why). Nothing was resized."
                + (advice.map { " " + $0 } ?? ""),
            nil,
            .object(["reason": .string(reason), "requestedTabId": .int(tabId)])
        )
    }

    // MARK: - Native dispatch helpers

    /// Build the per-action `extra` success fields for the native mouse
    /// fast-path. Always includes `method:"native"` (the trusted-path
    /// discriminator) plus the contract success field(s):
    ///
    ///   - click family (`left_click`/`right_click`/`double_click`/
    ///     `triple_click`): `clicked:true`, plus the echoed `coordinate`
    ///     when the call supplied one (the coordinate path; ref-based calls
    ///     carry no `coordinate` on the wire, mirroring the JS handler which
    ///     only echoes `coordinate` when present).
    ///   - `hover`: `hovered:true`.
    ///   - `scroll`: none. The JS path's `scrolledX`/`scrolledY` are absent:
    ///     the wheel event is delivered asynchronously, so the distance the
    ///     page moved is not known when the call returns, and the connector
    ///     reports nothing it did not observe.
    ///
    /// A trusted HID-tap event DID post, so reporting that is truthful — the
    /// only things the JS path adds that the native path can't are the
    /// `visible`/`defaults` introspection of the synthetic DOM dispatch and
    /// the scroll deltas.
    private func mouseSuccessFields(
        action: String,
        obj: [String: JSONValue]
    ) -> [String: JSONValue] {
        var extra: [String: JSONValue] = ["method": .string("native")]
        switch action {
        case "left_click", "right_click", "double_click", "triple_click":
            extra["clicked"] = .bool(true)
            if let coord = obj["coordinate"] {
                extra["coordinate"] = coord
            }
        case "hover":
            extra["hovered"] = .bool(true)
        default:
            break
        }
        return extra
    }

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

    /// Parse a `[x, y]` JSON array into a `CGPoint`. Throws on malformed input.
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
    ///
    /// Used by the native click + `left_click_drag` fast-path (the click
    /// family carries cmd/ctrl/shift/alt modifiers in its dedicated
    /// `modifiers` field — separate from `text` — which this decodes and
    /// applies to the posted CGEvents so the trusted path matches the JS
    /// synthetic-event fallback). `type`/`key` keyboard dispatch decode
    /// modifiers per-token via `parseKeySpec`, not here.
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
    ///
    /// Shifted punctuation (`?`, `:`, `/`, …) decomposes via
    /// `bridge.decodeKeyName(_:)` into a base key plus implicit `.maskShift`,
    /// which is OR-ed into any user-specified modifiers. `cmd+?` resolves to
    /// `cmd+shift+/` (i.e. the Mac-native composition).
    private func parseKeySpec(_ raw: String, bridge: InputEventBridge) throws -> (CGKeyCode, CGEventFlags) {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else {
            throw BridgeError.invalidInput("key text is empty")
        }
        // Don't split on a literal "+" key — `parseSplitKeySpec` looks for
        // modifier tokens before each "+". A bare "+" or a single trailing
        // "+" (e.g. `shift++`) is handled there.
        let parts = trimmed.split(separator: "+", omittingEmptySubsequences: false).map { String($0) }
        // Edge case: trimmed value IS literally "+" — that's just the plus
        // key with no modifiers.
        if trimmed == "+" {
            let (key, impl) = try bridge.decodeKeyName("+")
            return (key, impl)
        }
        // Drop the trailing empty piece if `trimmed` ended with "+" (i.e.
        // the last token is the literal "+" key, e.g. `shift++`). split
        // with omittingEmptySubsequences:false yields ["shift", "", ""]
        // for "shift++"; we want ["shift", "+"].
        var workingParts = parts
        if workingParts.last == "", workingParts.count >= 2 {
            workingParts.removeLast()
            if let lastIdx = workingParts.indices.last, workingParts[lastIdx] == "" {
                workingParts[lastIdx] = "+"
            }
        }
        // Also drop leading empties from a bare "+".
        while workingParts.first == "" && workingParts.count > 1 {
            workingParts.removeFirst()
        }
        guard let last = workingParts.last else {
            throw BridgeError.invalidInput("key text has no key name")
        }
        var flags: CGEventFlags = []
        for token in workingParts.dropLast().map({ $0.lowercased() }) {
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
        let (keyCode, implicitFlags) = try bridge.decodeKeyName(last)
        return (keyCode, flags.union(implicitFlags))
    }

    /// One token of a `key` action sequence after parsing. Either a
    /// (keycode, modifiers) keypress or a fall-through `type` synthesis
    /// for a bare single-character that has no symbolic mapping.
    ///
    /// The fall-through path makes `computer.key text:"é"` equivalent to
    /// `computer.type text:"é"` instead of throwing `unsupportedKey` —
    /// matches the Chrome-connector ergonomics where models reach for the
    /// `key` tool when they want "press exactly this character".
    enum KeyToken {
        case press(CGKeyCode, CGEventFlags)
        case typeChars(String)
    }

    /// Parse a `key` action's `text` field. The schema explicitly allows
    /// space-separated sequences (e.g. "Backspace Backspace Delete") in
    /// addition to single keys ("Return") and modifier+key combos
    /// ("cmd+a"). Splits on whitespace first, then parses each token via
    /// `parseKeySpec`. Returns at least one entry; throws on empty input.
    ///
    /// **Fall-through rule (M-01 part 2):** when a piece is a single
    /// non-whitespace character that's NOT in the keycode table AND has no
    /// modifiers ("é", "ü", "中", etc.), emit `.typeChars(piece)` instead of
    /// throwing `unsupportedKey`. Bare-char `computer.key` becomes
    /// equivalent to `computer.type` for that character. Anything with
    /// modifiers (`cmd+é`) or multi-char names (`Frobnitz`) still throws
    /// `unsupportedKey` — those are user typos, not "press this glyph".
    private func parseKeySequence(_ raw: String, bridge: InputEventBridge) throws -> [KeyToken] {
        // Split on any run of whitespace, then drop empty pieces (handles
        // leading/trailing/double spaces gracefully).
        let pieces = raw.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !pieces.isEmpty else {
            throw BridgeError.invalidInput("computer.key: text is empty")
        }
        var out: [KeyToken] = []
        out.reserveCapacity(pieces.count)
        for piece in pieces {
            // Try the symbolic parse first. If it throws and the piece is a
            // bare single-character with no modifiers, fall through to
            // `type` synthesis.
            do {
                let (keyCode, modifiers) = try parseKeySpec(piece, bridge: bridge)
                out.append(.press(keyCode, modifiers))
            } catch let bridgeErr as BridgeError {
                let isBareSingleChar = piece.count == 1
                    && !piece.contains("+")
                if isBareSingleChar, case .unsupportedKey = bridgeErr {
                    // Fall-through: treat as `type` synthesis for that char.
                    out.append(.typeChars(piece))
                } else {
                    throw bridgeErr
                }
            }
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
        case "tab_mismatch":         code = .tabMismatch
        default:                     code = .internalError
        }
        var data: [String: JSONValue] = [:]
        // The machine-readable `requires` taxonomy entry (see docs/PROTOCOL.md
        // "Error data: the requires field") is lifted to the DispatchError's
        // dedicated `requires` slot — NOT nested inside `data` — so it
        // converges on the same top-level `_meta.requires` channel as the
        // JS-served path (the TS `SafariConnectorError.toJSON()` strips
        // `requires` out of `data`). The human-readable `hint` stays in `data`
        // so existing UI that surfaces it verbatim doesn't regress.
        var requires: String?
        switch error {
        case .accessibilityDenied:
            requires = "accessibility_grant"
            data["hint"] = .string("Open System Settings > Privacy & Security > Accessibility and grant access to MCP Connector.")
        case .appleEventsDenied(let bundleId):
            requires = "apple_events_grant"
            data["hint"] = .string("Open System Settings > Privacy & Security > Automation and allow MCP Connector to control \(bundleId).")
            data["bundleId"] = .string(bundleId)
        case .appleScriptFailed(_, let osCode):
            data["appleScriptCode"] = .int(Int64(osCode))
        case .windowNotIdentified(let failure):
            data["reason"] = .string(failure.rawValue)
        default:
            break
        }
        let payload: JSONValue? = data.isEmpty ? nil : .object(data)
        return .toolError(code, error.description, requires, payload)
    }
}

/// Resumes one `dispatchOne` continuation exactly once: with the
/// `dispatchMessage` completion's error, or with `CancellationError` when the
/// task is cancelled first (the later completion is then ignored). The
/// cancellation handler can run before the continuation exists (task already
/// cancelled); `park` then resumes it at once and the send never starts.
private final class DispatchCompletion: @unchecked Sendable {
    private enum State {
        case idle
        case parked(CheckedContinuation<Error?, Never>)
        case settledEarly(Error?)
        case finished
    }
    private let lock = NSLock()
    private var state = State.idle

    /// Park `continuation`; false (and `continuation` already resumed) if
    /// the result came first, i.e. the task was cancelled before sending.
    func park(_ continuation: CheckedContinuation<Error?, Never>) -> Bool {
        let early: Error?? = lock.withLock {
            if case .settledEarly(let result) = state {
                state = .finished
                return .some(result)
            }
            state = .parked(continuation)
            return .none
        }
        guard let early else { return true }
        continuation.resume(returning: early)
        return false
    }

    /// Deliver the result; only the first call counts.
    func settle(_ result: Error?) {
        let parked: CheckedContinuation<Error?, Never>? = lock.withLock {
            switch state {
            case .idle:
                state = .settledEarly(result)
                return nil
            case .parked(let continuation):
                state = .finished
                return continuation
            case .settledEarly, .finished:
                return nil
            }
        }
        parked?.resume(returning: result)
    }
}
