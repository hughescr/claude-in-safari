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
    func leftClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func rightClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func doubleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func tripleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func mouseMove(to point: CGPoint, targetPid: pid_t) throws
    func scroll(at point: CGPoint, deltaX: Int, deltaY: Int, targetPid: pid_t) throws
    func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws
    func type(text: String, targetPid: pid_t) throws
    func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags, times: Int, targetPid: pid_t) throws
    func keyCode(forName name: String) throws -> CGKeyCode
    /// Like ``keyCode(forName:)`` but returns an `(keyCode, implicitFlags)`
    /// tuple so shifted punctuation (`?`, `:`, `/`, …) can decompose into a
    /// base key plus an implicit `.maskShift`. Callers OR the implicit flags
    /// into any user-specified modifiers — `cmd+?` resolves to `cmd+shift+/`.
    /// See `CGEventBridge.decodeKeyName(_:)`.
    func decodeKeyName(_ name: String) throws -> (CGKeyCode, CGEventFlags)
}

/// Manipulates the front Safari window. The dispatcher routes
/// `resize_window` through this bridge in preference to the WebExtension's
/// `browser.windows.update`, which Safari does not honor reliably from a
/// Web Extension context.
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
    func resizeSafariWindow(width: Int, height: Int) throws
    func setSafariWindowBounds(x: Int, y: Int, width: Int, height: Int) throws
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
///     attempts.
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
    /// Deliberately a function of ONLY these two inputs: `isBgPageReady` is false
    /// after every transient .appex disconnect, so gating on it would stall every
    /// warm-Safari call (the regression this signature guards against). Pure, so
    /// tests pin the decision without a running Safari.
    static func needsColdLaunchPreCheck(mailboxListening: Bool, safariRunning: Bool) -> Bool {
        mailboxListening && !safariRunning
    }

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

    /// Test seam for every `SFSafariApplication.dispatchMessage` call, including
    /// the initial attempt in `dispatchViaSafari` AND each retry-loop attempt in
    /// `launchSafariAndRetryDispatch`. When non-nil, the closure is invoked
    /// instead of the real Apple API for every dispatch attempt.
    ///
    /// The closure returns an optional `Error`: `nil` means success (no error),
    /// non-nil simulates a dispatchMessage completion-handler error. This matches
    /// the shape of the real completion-handler parameter.
    ///
    /// Used by `ToolDispatcherRetryTests` to exercise the initial dispatch and
    /// the multi-attempt retry loop through the public `call()` entry point,
    /// without a running Safari process. Production callers leave it nil.
    var dispatchMessageOverride: (([String: Any]) -> Error?)?

    /// Test seam for the `NSWorkspace.shared.openApplication` call inside
    /// `launchSafariAndRetryDispatch`. When non-nil, the real NSWorkspace call
    /// is skipped and this closure's return value is used as the launch error
    /// (nil = success). Production callers leave it nil.
    var openApplicationOverride: (() -> Error?)?

    /// Timeout (seconds) for the initial `waitForBgPageReady` call inside
    /// `launchSafariAndRetryDispatch`. Defaults to 15.0s (production). Tests
    /// fire the mailbox's injected timeout scheduler without real waiting.
    var retryInitialReadinessTimeout: TimeInterval = 15.0

    /// Production retains the jittered Task sleep; tests explicitly complete
    /// this seam without advancing wall-clock time.
    var retrySleep: (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) }

    /// Timeout (seconds) for the between-attempt `waitForBgPageReady` re-checks
    /// inside the retry loop in `launchSafariAndRetryDispatch`. Defaults to 0.5s
    /// (production). Tests fire the injected mailbox timeout scheduler.
    ///
    /// 0.5s is chosen because the bg page either re-readies quickly after a
    /// failed attempt or it's a deeper failure that a long wait won't fix.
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

        var result = try await dispatchViaSafari(name: name, params: params)

        // NOTE: postProcessScreenshot is only reached via dispatchViaSafari (JS path).
        // If `screenshot` is ever added to tryNativeDispatch, save_to_disk must be
        // handled there too — it will not reach this post-processing block.

        // Post-process: if this was a screenshot call with save_to_disk:true,
        // write the PNG to the Caches directory and inject a `path` field.
        if name == "computer" {
            result = try postProcessScreenshot(result: result, params: params)
        }

        return result
    }

    /// Post-process a `computer` tool result. When the params requested
    /// `action: "screenshot"` OR `action: "zoom"` (both return a
    /// screenshot-shaped `{ imageId, format:"png", dataUrl, … }` result) and
    /// `save_to_disk: true`, decode the `dataUrl` from the result, write the
    /// PNG bytes to a `screenshots/` subdirectory inside the app's Caches
    /// directory, and inject a `path` field into the result object. `zoom`
    /// is treated identically to `screenshot` for the on-disk save.
    ///
    /// **Location:** `FileManager.url(for:.cachesDirectory, in:.userDomainMask)`
    ///   + `screenshots/`. The binary is always App-Sandboxed (Mac App Store
    ///   requirement), so this resolves to the per-app sandbox container:
    ///   `~/Library/Containers/<bundle-id>/Data/Library/Caches/screenshots/`.
    ///   The sandbox container provides full per-app isolation; no additional
    ///   namespacing subdir is added.
    ///
    /// **Retention:** after each successful write, `pruneScreenshots` removes
    /// any file older than `screenshotMaxAgeSecs` and, if more than
    /// `screenshotMaxCount` files remain, the oldest excess files. Pruning
    /// errors are logged and ignored — they never fail the screenshot call.
    ///
    /// **Backup exclusion:** the written file has
    ///   `URLResourceValues.isExcludedFromBackup = true` applied so screenshots
    ///   do not bloat Time Machine / iCloud backups.
    ///
    /// `MCPServer.buildContentBlocks` strips `dataUrl` into a separate MCP
    /// image content block and stringifies the rest (including `path`) into
    /// the text content block — so `path` surfaces in the tool result text
    /// exactly as the schema promises.
    ///
    /// The `screenshotsDirOverride` lets unit tests inject a specific
    /// directory URL in place of the real Caches lookup. When nil (the
    /// default), the production path calls
    /// `FileManager.default.url(for:.cachesDirectory, in:.userDomainMask)`.
    var screenshotsDirOverride: URL? = nil

    /// Maximum number of screenshots kept in the `screenshots/` directory.
    /// Oldest files beyond this count are removed after each write.
    static let screenshotMaxCount = 100

    /// Maximum age (seconds) for retained screenshots. Files older than this
    /// are removed after each write regardless of total count.
    static let screenshotMaxAgeSecs: TimeInterval = 24 * 60 * 60  // 24 h

    /// Test seam for the "current time" used during pruning. Nil means use
    /// `Date()`. Tests inject a fixed date to exercise age-based pruning
    /// without wall-clock dependence.
    var screenshotNowOverride: Date? = nil

    /// Test seam that, when non-nil, REPLACES the real `pruneScreenshots`
    /// call. Lets tests simulate a prune failure without filesystem surgery.
    /// Production callers leave this nil.
    var pruneOverrideForTest: ((URL, URL) -> Void)? = nil

    /// Serializes the save-then-prune critical section so concurrent screenshot
    /// calls in the same process don't interleave directory enumeration and deletion.
    /// Insurance against documented multi-agent contention; not a correctness fix
    /// for the common single-caller case.
    private let screenshotLock = NSLock()

    private func postProcessScreenshot(result: JSONValue, params: JSONValue) throws -> JSONValue {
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
        return try saveScreenshotToDisk(result: result)
    }

    /// Write the screenshot's `dataUrl` PNG bytes to the Caches/screenshots/
    /// directory and return an updated result object with a `path` field added.
    private func saveScreenshotToDisk(result: JSONValue) throws -> JSONValue {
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

        screenshotLock.lock()
        defer { screenshotLock.unlock() }

        // Resolve the screenshots directory. The override is used by unit tests;
        // production resolves the system Caches directory and appends screenshots/.
        let screenshotsDir: URL
        if let override = screenshotsDirOverride {
            screenshotsDir = override
        } else {
            let cachesURL = try FileManager.default.url(
                for: .cachesDirectory,
                in: .userDomainMask,
                appropriateFor: nil,
                create: true
            )
            screenshotsDir = cachesURL.appendingPathComponent("screenshots", isDirectory: true)
        }

        // Create the screenshots/ subdirectory if it doesn't already exist.
        do {
            try FileManager.default.createDirectory(
                at: screenshotsDir,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: NSNumber(value: 0o700)]
            )
        } catch {
            throw DispatchError.internalError(
                "computer.screenshot: could not create screenshots directory at \(screenshotsDir.path): \(error.localizedDescription)"
            )
        }

        // Choose the filename: prefer imageId from the result (e.g. "img_xxx.png"),
        // fall back to a timestamp-based name. imageId is sanitised before use as
        // a path component: only [A-Za-z0-9._-] accepted, ".." and any path
        // separator or null byte rejected. Use the fallback on validation failure.
        let filename: String
        let fallbackFilename: String = {
            let ts = Int((screenshotNowOverride ?? Date()).timeIntervalSince1970 * 1000)
            return "screenshot_\(ts).png"
        }()
        if case let .string(rawId)? = resultObj["imageId"], !rawId.isEmpty {
            let safeId: String?
            // Strip exactly one trailing ".png" if present, then re-add it after
            // validation so we don't double-extend.
            let stripped = rawId.hasSuffix(".png") ? String(rawId.dropLast(4)) : rawId
            let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
            if stripped == ".." || stripped.contains("/") || stripped.contains("\0")
                || stripped.unicodeScalars.contains(where: { !allowed.contains($0) }) {
                safeId = nil
            } else {
                safeId = stripped
            }
            filename = safeId.map { "\($0).png" } ?? fallbackFilename
        } else {
            filename = fallbackFilename
        }

        // Resolve a non-colliding filename using lstat (no symlink follow).
        // lstat returns 0 for any existing entry — regular file, directory, or
        // symlink (including dangling). Using lstat rather than
        // FileManager.fileExists means a pre-planted symlink at the target name
        // is detected as "occupied" and we route to a suffixed name rather than
        // writing through it, closing the residual symlink-write vector beyond
        // the standardizedFileURL containment check.
        let resolvedDir = screenshotsDir.standardizedFileURL.path
        let finalURL: URL
        do {
            let maxAttempts = 1000
            var stem: String   // filename without ".png"
            var candidate: URL = screenshotsDir.appendingPathComponent(filename)
            // Initial containment assert (defence-in-depth).
            guard candidate.standardizedFileURL.path.hasPrefix(resolvedDir + "/") else {
                throw DispatchError.internalError(
                    "computer.screenshot: resolved file path escapes screenshots directory"
                )
            }
            // Extract stem by stripping exactly one trailing ".png".
            let base = filename.hasSuffix(".png") ? String(filename.dropLast(4)) : filename
            stem = base
            var attempt = 0
            while pathExistsNoFollow(candidate.path) {
                attempt += 1
                if attempt >= maxAttempts {
                    throw DispatchError.internalError(
                        "computer.screenshot: could not find a free filename after \(maxAttempts) attempts"
                    )
                }
                // Increment the trailing `-N` counter, or append `-1`.
                if let range = stem.range(
                    of: #"-(\d+)$"#,
                    options: .regularExpression
                ) {
                    let numStr = String(stem[range].dropFirst())  // drop the leading "-"
                    let next = (Int(numStr) ?? 0) + 1
                    stem = stem.replacingCharacters(in: range, with: "-\(next)")
                } else {
                    stem += "-1"
                }
                candidate = screenshotsDir.appendingPathComponent("\(stem).png")
                // Re-assert containment on every candidate (defence-in-depth).
                guard candidate.standardizedFileURL.path.hasPrefix(resolvedDir + "/") else {
                    throw DispatchError.internalError(
                        "computer.screenshot: candidate file path escapes screenshots directory"
                    )
                }
            }
            finalURL = candidate
        }

        do {
            try pngData.write(to: finalURL, options: .atomic)
        } catch {
            throw DispatchError.internalError(
                "computer.screenshot: failed to write PNG to \(finalURL.path): \(error.localizedDescription)"
            )
        }
        try? FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: 0o600)],
            ofItemAtPath: finalURL.path
        )

        // Exclude from backups (Time Machine / iCloud) — screenshots are
        // ephemeral and can be large; they should not bloat backup storage.
        var resValues = URLResourceValues()
        resValues.isExcludedFromBackup = true
        var mutableURL = finalURL
        try? mutableURL.setResourceValues(resValues)

        logger.info(
            "computer.screenshot: saved \(pngData.count) bytes to \(finalURL.path, privacy: .public)"
        )

        // Prune stale / excess screenshots after the fresh file is safely on
        // disk. Pruning is best-effort: errors are logged and ignored so a
        // cleanup glitch never fails the screenshot call itself.
        // Test seam: allow tests to replace the real prune with a synthetic failure.
        if let override = pruneOverrideForTest {
            override(screenshotsDir, finalURL)
        } else {
            pruneScreenshots(in: screenshotsDir, justWritten: finalURL)
        }

        // Inject the path field into the result object and return.
        resultObj["path"] = .string(finalURL.path)
        return .object(resultObj)
    }

    /// Remove screenshots older than `screenshotMaxAgeSecs` and, if more than
    /// `screenshotMaxCount` files remain after that, the oldest excess files.
    /// The `justWritten` file is never touched — it is skipped if it appears in
    /// the directory listing (e.g. when the imageId collides with a prior run).
    /// Any individual deletion error is logged and skipped; the overall prune
    /// is best-effort and must never propagate to callers.
    /// Returns true if anything exists at `path` WITHOUT following symlinks —
    /// i.e. true for regular files, directories, AND symlinks (including dangling
    /// ones). `FileManager.fileExists(atPath:)` follows symlinks and returns false
    /// for dangling links; this lstat-based helper does not.
    private func pathExistsNoFollow(_ path: String) -> Bool {
        var st = stat()
        return lstat(path, &st) == 0
    }

    private func pruneScreenshots(in dir: URL, justWritten: URL) {
        let fm = FileManager.default
        let resourceKeys: Set<URLResourceKey> = [.contentModificationDateKey]
        guard let entries = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: Array(resourceKeys),
            options: [.skipsHiddenFiles]
        ) else {
            logger.warning("computer.screenshot: pruneScreenshots could not list directory \(dir.path, privacy: .public)")
            return
        }

        let justWrittenPath = justWritten.standardizedFileURL.path
        let now = screenshotNowOverride ?? Date()
        let cutoff = now.addingTimeInterval(-Self.screenshotMaxAgeSecs)

        // Pair each .png file with its modification date for sorting and age checks.
        // nil date = modificationDate unavailable; skip age-prune; treat as recent for count-prune.
        struct Entry {
            let url: URL
            let date: Date?   // nil = modificationDate unavailable; skip age-prune; treat as recent for count-prune
        }
        var candidates: [Entry] = []
        for url in entries where url.pathExtension.lowercased() == "png" {
            // Never delete the file we just wrote.
            if url.standardizedFileURL.path == justWrittenPath { continue }
            let dateVal = (try? url.resourceValues(forKeys: resourceKeys))?.contentModificationDate
            candidates.append(Entry(url: url, date: dateVal))
        }

        // Sort oldest-first so we can apply both caps in a single pass.
        // Files with nil date sort as most recent (end of list = last to be count-pruned).
        candidates.sort { ($0.date ?? now) < ($1.date ?? now) }

        // Age cap: remove anything older than the cutoff (skip files with no date).
        var remaining: [Entry] = []
        for entry in candidates {
            if entry.date != nil && entry.date! < cutoff {
                do {
                    try fm.removeItem(at: entry.url)
                    logger.info("computer.screenshot: pruned old screenshot \(entry.url.lastPathComponent, privacy: .public)")
                } catch {
                    logger.warning("computer.screenshot: could not prune \(entry.url.lastPathComponent, privacy: .public): \(String(describing: error), privacy: .public)")
                }
            } else {
                remaining.append(entry)
            }
        }

        // Count cap: if still over the limit, drop the oldest excess.
        // Subtract 1 to account for the justWritten file not in `remaining`.
        let limit = max(0, Self.screenshotMaxCount - 1)
        if remaining.count > limit {
            let excess = remaining.prefix(remaining.count - limit)
            for entry in excess {
                do {
                    try fm.removeItem(at: entry.url)
                    logger.info("computer.screenshot: pruned excess screenshot \(entry.url.lastPathComponent, privacy: .public)")
                } catch {
                    logger.warning("computer.screenshot: could not prune excess \(entry.url.lastPathComponent, privacy: .public): \(String(describing: error), privacy: .public)")
                }
            }
        }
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
    private func dispatchViaSafari(name: String, params: JSONValue) async throws -> JSONValue {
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
        if Self.needsColdLaunchPreCheck(mailboxListening: mailbox.isListening,
                                        safariRunning: safariRunning) {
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
            // Test seam: dispatchMessageOverride covers both the initial attempt
            // here and the retry-loop attempts inside launchSafariAndRetryDispatch.
            // When set, invoke the override directly (synchronously) and handle
            // the result, so tests can drive the full call() → retry-loop path
            // without a running Safari process.
            if let override = dispatchMessageOverride {
                let error = override(userInfo)
                if let error {
                    self.logger.warning(
                        "dispatchMessage failed (override): \(String(describing: error), privacy: .public). Attempting Safari launch fallback."
                    )
                    self.launchSafariAndRetryDispatch(
                        userInfo: userInfo,
                        continuation: cont
                    )
                } else {
                    cont.resume()
                }
                return
            }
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
                    // or Safari could not be launched. Launch Safari via NSWorkspace
                    // and retry dispatchMessage up to 3 times with jitter.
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
            throw DispatchError.toolError(err.code, err.message, err.requires, err.data)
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

    /// Safari launch + multi-attempt retry of `dispatchMessage`. Called when
    /// the first `dispatchMessage` attempt returns an error (typically
    /// because Safari was not running or the extension wasn't found). We
    /// open Safari via NSWorkspace, wait for the bg page's proactive startup
    /// hello to arrive (which `SafariWebExtensionHandler` now broadcasts to
    /// every socket in `<App Group>/mailboxes/`), and then retry
    /// `dispatchMessage` up to 3 times with jitter between attempts.
    ///
    /// The bg-page readiness wait (up to 15s for the initial wait, 0.5s between
    /// subsequent attempts) is the same mechanism as the cold-launch primary
    /// path: `SafariWebExtensionHandler.broadcastLifecycleEnvelope` fans out
    /// the undirected hello to all listening MCP servers; `IPCMailbox` receives
    /// it and flips `isBgPageReady = true`, waking `waitForBgPageReady`.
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
        userInfo: [String: Any],
        continuation: CheckedContinuation<Void, Error>
    ) {
        // Test seam: bypass the real NSWorkspace.openApplication call.
        if let openOverride = openApplicationOverride {
            let launchError = openOverride()
            _performRetryTask(
                userInfo: userInfo,
                launchError: launchError,
                continuation: continuation
            )
            return
        }

        let safariURL = URL(fileURLWithPath: "/Applications/Safari.app")
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.addsToRecentItems = false

        NSWorkspace.shared.openApplication(at: safariURL, configuration: config) { [weak self] _, launchError in
            guard let self else {
                continuation.resume(throwing: DispatchError.internalError("ToolDispatcher deallocated"))
                return
            }
            self._performRetryTask(
                userInfo: userInfo,
                launchError: launchError,
                continuation: continuation
            )
        }
    }

    /// Inner async retry loop called after the Safari launch attempt completes.
    /// Factored out so the `openApplicationOverride` test seam can invoke it
    /// directly (avoiding the NSWorkspace callback).
    private func _performRetryTask(
        userInfo: [String: Any],
        launchError: Error?,
        continuation: CheckedContinuation<Void, Error>
    ) {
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

            // Initial readiness wait before the first attempt.
            // Timeout is `retryInitialReadinessTimeout` (15s in production;
            // overridden to a short value in tests).
            do {
                try await self.mailbox.waitForBgPageReady(timeout: self.retryInitialReadinessTimeout)
                self.logger.info("launchSafariAndRetryDispatch: bg page ready — beginning dispatch retry loop")
            } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
                self.logger.warning(
                    "launchSafariAndRetryDispatch: bg page did not become ready within \(self.retryInitialReadinessTimeout)s — retrying dispatchMessage anyway"
                )
            } catch {
                self.logger.warning(
                    "launchSafariAndRetryDispatch: waitForBgPageReady error: \(String(describing: error), privacy: .public) — retrying anyway"
                )
            }

            // Up to 3 dispatch attempts in the retry path.
            let maxAttempts = 3
            let retryStart = Date()
            var lastError: Error?

            for attempt in 1...maxAttempts {
                // Jittered sleep between attempts (skip before the first attempt).
                if attempt > 1 {
                    // 150ms ± 50ms jitter: uniform random in [100ms, 200ms].
                    let jitterNs = UInt64.random(in: 100_000_000...200_000_000)
                    try? await self.retrySleep(jitterNs)

                    // Short re-synchronisation wait so we re-confirm the bg page
                    // is still ready after the sleep. A timeout here is non-fatal
                    // — we attempt the dispatch regardless.
                    // Timeout is `retryBetweenAttemptReadinessTimeout` (0.5s in
                    // production; overridden to a short value in tests).
                    do {
                        try await self.mailbox.waitForBgPageReady(timeout: self.retryBetweenAttemptReadinessTimeout)
                    } catch let posix as POSIXError where posix.code == .ETIMEDOUT {
                        self.logger.info(
                            "launchSafariAndRetryDispatch: attempt \(attempt) readiness re-check timed out — proceeding anyway"
                        )
                    } catch {
                        self.logger.info(
                            "launchSafariAndRetryDispatch: attempt \(attempt) readiness re-check error: \(String(describing: error), privacy: .public) — proceeding anyway"
                        )
                    }
                }

                let latencyMs = Int(Date().timeIntervalSince(retryStart) * 1000)
                self.logger.info(
                    "launchSafariAndRetryDispatch: dispatch attempt \(attempt)/\(maxAttempts) (latency=\(latencyMs)ms)"
                )

                // Attempt dispatchMessage via a nested async/await bridge so the
                // result is captured before deciding to loop or resume. The
                // continuation is only resumed once: after the loop exits.
                // The test seam (`dispatchMessageOverride`) substitutes a
                // synchronous closure for the real Apple API, allowing tests to
                // control per-attempt success/failure without a running Safari.
                let dispatchError: Error?
                if let override = self.dispatchMessageOverride {
                    dispatchError = override(userInfo)
                } else {
                    dispatchError = await withCheckedContinuation { (innerCont: CheckedContinuation<Error?, Never>) in
                        SFSafariApplication.dispatchMessage(
                            withName: "tool_request",
                            toExtensionWithIdentifier: AppConstants.extensionBundleId,
                            userInfo: userInfo
                        ) { err in
                            innerCont.resume(returning: err)
                        }
                    }
                }

                let latencyAfterMs = Int(Date().timeIntervalSince(retryStart) * 1000)
                if let dispatchError {
                    self.logger.info(
                        "launchSafariAndRetryDispatch: attempt \(attempt)/\(maxAttempts) failed (latency=\(latencyAfterMs)ms): \(String(describing: dispatchError), privacy: .public)"
                    )
                    lastError = dispatchError
                    // Continue to next attempt (or exit loop if this was the last).
                } else {
                    self.logger.info(
                        "launchSafariAndRetryDispatch: attempt \(attempt)/\(maxAttempts) succeeded (latency=\(latencyAfterMs)ms)"
                    )
                    continuation.resume()
                    return
                }
            }

            // All attempts exhausted.
            let totalMs = Int(Date().timeIntervalSince(retryStart) * 1000)
            self.logger.error(
                "launchSafariAndRetryDispatch: all \(maxAttempts) dispatch attempts failed (total=\(totalMs)ms): \(String(describing: lastError), privacy: .public)"
            )
            continuation.resume(throwing: DispatchError.browserUnavailable(
                "Safari extension is not reachable after launch: \(lastError?.localizedDescription ?? "unknown error")"
            ))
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
            try bridge.type(text: text, targetPid: pid)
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
                        try bridge.pressKey(keyCode, modifiers: modifiers, times: 1, targetPid: pid)
                        emittedEvents += 1
                    case .typeChars(let chars):
                        // Bare-single-char fall-through (M-01 part 2): the
                        // piece isn't in the symbolic-key table AND has no
                        // modifiers, so we synthesise it as a Unicode `type`
                        // burst. Equivalent ergonomically to
                        // `computer.type text: chars`.
                        try bridge.type(text: chars, targetPid: pid)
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
    ///   4. `resolveOnly(...)` → non-nil `screenCoordinate` AND `windowMatchURL`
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
            // Contract success fields the native fast-path must return so its
            // result shape is IDENTICAL to the JS synthetic fallback (and the
            // contract fixtures) regardless of window focus: the click family
            // and `hover` report `clicked:true` / `hovered:true`, `scroll`
            // reports the DOM-convention pixel deltas as `scrolledX/scrolledY`.
            // A trusted HID-tap event DID perform the action, so reporting
            // success here is truthful. `method:"native"` is added below to
            // discriminate the trusted path. Captured here so it can be folded
            // into the `extra` payload after the dispatch switch.
            var scrollDeltaForResult: (x: Int, y: Int)?
            switch action {
            case "left_click":
                try bridge.leftClick(at: screenCoordinate, modifiers: modifiers, targetPid: pid)
            case "right_click":
                try bridge.rightClick(at: screenCoordinate, modifiers: modifiers, targetPid: pid)
            case "double_click":
                try bridge.doubleClick(at: screenCoordinate, modifiers: modifiers, targetPid: pid)
            case "triple_click":
                try bridge.tripleClick(at: screenCoordinate, modifiers: modifiers, targetPid: pid)
            case "hover":
                try bridge.mouseMove(to: screenCoordinate, targetPid: pid)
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
                try bridge.scroll(at: screenCoordinate, deltaX: deltaX, deltaY: deltaY, targetPid: pid)
                // Report the DOM-convention deltas (NOT the CGEvent-inverted
                // values the bridge posts), matching the JS path's
                // `{scrolledX, scrolledY}`.
                scrollDeltaForResult = (x: deltaX, y: deltaY)
            default:
                // Should not happen given the caller's switch.
                return nil
            }
            mouseLogger.info("\(action, privacy: .public): fast-path succeeded at screenCoordinate=(\(screenCoordinate.x, format: .fixed(precision: 1)), \(screenCoordinate.y, format: .fixed(precision: 1))) pid=\(pid)")
            return successPayload(
                obj: obj,
                action: action,
                extra: mouseSuccessFields(action: action, obj: obj, scrollDelta: scrollDeltaForResult)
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
            try bridge.mouseDrag(from: screenStart, to: screenEnd, modifiers: modifiers, targetPid: pid)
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
        let phaseDesc = phase == .pre ? "before" : "after"
        logger.warning(
            "verifyActiveTab(\(phase.rawValue, privacy: .public)): tab_mismatch for \(action, privacy: .public) — requested=\(String(describing: requestedTabId), privacy: .public) active=\(String(describing: verify.activeTabIdInWindow), privacy: .public)"
        )
        throw DispatchError.toolError(
            .tabMismatch,
            "computer.\(action): requested tab \(requestedTabId.map(String.init) ?? "?") is not the active tab in its window \(phaseDesc) delivery",
            nil,
            .object(extras)
        )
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
            requestedUrl: requestedUrl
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
    struct ResolveOnlyResult {
        let screenCoordinate: CGPoint?
        let screenEndCoordinate: CGPoint?
        let viewportCoordinate: CGPoint?
        let windowMatchURL: String?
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

        return ResolveOnlyResult(
            screenCoordinate: screenCoord,
            screenEndCoordinate: screenEnd,
            viewportCoordinate: viewportCoord,
            windowMatchURL: windowMatchURL
        )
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

    /// True iff `value` is nil-or-`.null` (the JSON `null` sentinel).
    /// Used by click-family routing to treat an explicit `null` the same
    /// as a missing field.
    private func isJSONNull(_ value: JSONValue?) -> Bool {
        guard let value = value else { return true }
        if case .null = value { return true }
        return false
    }

    /// Native `resize_window`. `resizeSafariWindow` always targets Safari's
    /// FRONT window, so before resizing we reorder Safari's window stack to
    /// put the window owning the requested `tabId` at index 1 — otherwise a
    /// tab in a background window silently resizes the wrong window.
    ///
    /// Targeting reuses the same URL-match mechanism as the keyboard
    /// fast-path: a `_resolveOnly` hop looks up the tab's current URL, then
    /// `setSafariWindowFront(matchingTabURL:)` reorders by URL (Web Extension
    /// window ids and Safari AppleScript window ids are different numbers, so
    /// the current-tab URL is the only cross-runtime match key). The hop uses
    /// a benign `hover` action carrying only `tabId` (no coordinate/ref), so
    /// `doResolveOnly` returns just `windowMatchURL`.
    ///
    /// Accepted caveat (documented, not over-engineered): two tabs at the
    /// SAME URL in different windows route to whichever window AppleScript's
    /// iteration matches first — see
    /// `AppleScriptBridge.setSafariWindowFront(matchingTabURL:)`. If JS can't
    /// supply a URL (e.g. about:blank during load) we skip the reorder and
    /// resize the front window as before — best-effort, never a hard failure.
    private func dispatchResizeWindowNatively(params: JSONValue) async throws -> JSONValue? {
        guard let bridge = windowBridge else { return nil }
        guard case let .object(obj) = params else { return nil }

        let width = try parsePositiveInt(obj["width"], field: "width")
        let height = try parsePositiveInt(obj["height"], field: "height")

        // Target the window owning `tabId` before resizing (front-window-only
        // resize would otherwise hit the wrong window for a background tab).
        // Best-effort: a resolve/reorder failure must not block the resize.
        if let tabId = obj["tabId"], !isJSONNull(tabId) {
            try await targetWindowForResize(tabId: tabId)
        }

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

    /// Resolve the URL of the window owning `tabId` and reorder Safari's
    /// window stack so that window is front, ahead of a `resize_window`.
    ///
    /// Targeting is best-effort with ONE exception: a genuine "no tab with
    /// this id" miss re-throws as `tab_not_found`. The JS resolve hop
    /// (`tryLookupTabURL` in `computer.ts`) distinguishes the two cases — it
    /// THROWS `TabNotFoundError` (surfaced here as
    /// `DispatchError.toolError(.tabNotFound, …)`) only for a genuinely
    /// unknown tabId, but RETURNS undefined for a real tab that simply has no
    /// readable URL yet (e.g. about:blank during load). The unknown-tabId case
    /// must honour the published `resize_window` contract by failing with
    /// `tab_not_found` rather than silently resizing the wrong (front) window;
    /// every OTHER targeting failure (about:blank no-URL via the
    /// `guard let matchingTabURL` below, AE reorder failure) stays best-effort
    /// so the resize still proceeds against the front window.
    private func targetWindowForResize(tabId: JSONValue) async throws {
        let resolved: ResolveOnlyResult
        do {
            // `hover` is a benign computer action accepted by the JS resolve
            // hop; with no coordinate/ref it returns only `windowMatchURL`.
            // `skipActivate: true` resolves the tab's WINDOW without the
            // `tabs.update({active: true})` foregrounding side-effect — the
            // JS resize path never activated the target tab, so neither
            // should this targeting hop.
            resolved = try await resolveOnly(action: "hover", tabId: tabId, ref: nil, viewport: nil, skipActivate: true)
        } catch let dispatchErr as DispatchError where dispatchErr.code == .tabNotFound {
            // Genuine unknown tabId: honour the contract, do NOT fall back to
            // the front window. `resize_window` with a tabId that names no
            // live tab is a hard `tab_not_found`, mirroring `navigate` /
            // `tabs_close`.
            logger.warning(
                "resize_window: tabId not found; surfacing tab_not_found instead of resizing front window"
            )
            throw dispatchErr
        } catch {
            logger.warning(
                "resize_window: tab-URL resolve failed; resizing front window instead: \(String(describing: error), privacy: .public)"
            )
            return
        }
        guard let matchingTabURL = resolved.windowMatchURL else {
            logger.debug("resize_window: no windowMatchURL for tab; resizing front window")
            return
        }
        do {
            try bringTargetWindowFront(matchingTabURL: matchingTabURL, action: "resize_window")
        } catch {
            logger.warning(
                "resize_window: AE window reorder failed; resizing front window instead: \(String(describing: error), privacy: .public)"
            )
        }
    }

    // MARK: - Native dispatch helpers

    /// Build the per-action `extra` success fields for the native mouse
    /// fast-path so its result shape is IDENTICAL to the JS synthetic
    /// fallback (and the `computer.json` contract fixtures) regardless of
    /// window focus. Always includes `method:"native"` (the trusted-path
    /// discriminator) plus the contract success field(s):
    ///
    ///   - click family (`left_click`/`right_click`/`double_click`/
    ///     `triple_click`): `clicked:true`, plus the echoed `coordinate`
    ///     when the call supplied one (the coordinate path; ref-based calls
    ///     carry no `coordinate` on the wire, mirroring the JS handler which
    ///     only echoes `coordinate` when present).
    ///   - `hover`: `hovered:true`.
    ///   - `scroll`: `scrolledX`/`scrolledY` (DOM-convention pixel deltas,
    ///     passed in via `scrollDelta`).
    ///
    /// A trusted HID-tap event DID perform the action, so reporting success
    /// here is truthful — the only thing the JS path could add that the
    /// native path can't is the `visible`/`defaults` introspection of the
    /// synthetic DOM dispatch, which has no native-event analogue and which
    /// the contract marks optional.
    private func mouseSuccessFields(
        action: String,
        obj: [String: JSONValue],
        scrollDelta: (x: Int, y: Int)?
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
        case "scroll":
            if let delta = scrollDelta {
                extra["scrolledX"] = .int(Int64(delta.x))
                extra["scrolledY"] = .int(Int64(delta.y))
            }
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
        case .appleEventsDenied(let bundleId, let overrideHint):
            requires = "apple_events_grant"
            // `overrideHint` (set on the 1002 path inside
            // `AppleScriptBridge.executeAppleScript`) wins over the default
            // System-Settings nudge so callers see Safari-specific remediation
            // instructions when the failure was Develop-menu-related, not a
            // TCC denial. The default covers -1743 and -10005.
            let hint = overrideHint
                ?? "Open System Settings > Privacy & Security > Automation and allow MCP Connector to control \(bundleId)."
            data["hint"] = .string(hint)
            data["bundleId"] = .string(bundleId)
        case .appleScriptFailed(_, let osCode):
            data["appleScriptCode"] = .int(Int64(osCode))
        default:
            break
        }
        let payload: JSONValue? = data.isEmpty ? nil : .object(data)
        return .toolError(code, error.description, requires, payload)
    }
}
