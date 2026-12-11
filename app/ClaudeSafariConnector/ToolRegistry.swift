import Foundation
import os.log

/// Registry of MCP tools, loaded from the `tool-schemas.snapshot.json` file
/// the .app's project.yml copies into the bundle Resources.
///
/// Each tool definition carries:
/// - `name`: bare tool name (e.g. `"navigate"`). MCP clients construct the
///   prefixed display name from the server name themselves.
/// - `description`: human-readable description forwarded verbatim.
/// - `inputSchema`: the raw JSON-Schema dictionary preserved verbatim. We
///   don't re-validate against `inputSchema` on the .app side — the TS
///   handlers do that — but we expose it on `tools/list` so clients can.
final class ToolRegistry {

    /// One MCP tool entry. Mirrors the `Tool` shape MCP serializes for
    /// `tools/list`: `{ name, description, inputSchema }`.
    struct ToolDefinition: Sendable {
        let name: String
        let description: String
        /// The raw JSON-Schema fragment as a JSONValue (so it round-trips
        /// through `JSONSerialization` without us having to model every
        /// keyword).
        let inputSchema: JSONValue
    }

    /// All tools, in snapshot order.
    let tools: [ToolDefinition]

    private let lookup: [String: ToolDefinition]
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                category: "ToolRegistry")

    /// Load and decode the snapshot from the .app bundle. Throws if the
    /// resource is missing or malformed — this is fatal for the MCP server
    /// (no tools means an empty `tools/list`).
    init(bundle: Bundle = .main, resourceName: String = AppConstants.toolSchemasResourceName) throws {
        let url = bundle.url(forResource: resourceName, withExtension: "json")
        guard let url else {
            throw RegistryError.snapshotMissing(resourceName: resourceName)
        }
        let data = try Data(contentsOf: url)
        let decoded = try JSONDecoder().decode(Snapshot.self, from: data)
        let defs = decoded.tools.map { t in
            ToolDefinition(name: t.name, description: t.description, inputSchema: t.inputSchema)
        }
        tools = defs
        lookup = Dictionary(uniqueKeysWithValues: defs.map { ($0.name, $0) })
        logger.info("Loaded \(defs.count, privacy: .public) tools from \(resourceName, privacy: .public)")
    }

    /// Bare-name lookup. Returns `nil` for unknown tools; the dispatcher
    /// translates that into the wire `unknown_tool` error.
    func getTool(name: String) -> ToolDefinition? {
        lookup[name]
    }

    /// The one argument check of a tool call, for a top-level call
    /// (`MCPServer`, a JSON-RPC -32602 error) and for every `browser_batch`
    /// step (`ToolDispatcher.runBatch`, an `invalid_params` step error):
    /// `arguments` validated against the tool's OVERLAID schema, the same
    /// schema `tools/list` serves. Returns `nil` when they are valid (or the
    /// tool is unknown), else the message naming the failing path.
    func argumentProblem(name: String, arguments: JSONValue) -> String? {
        guard let def = getTool(name: name) else { return nil }
        let schema = Self.applyOverlay(name: name, base: def.inputSchema)
        guard case let .invalid(path, message) = SchemaValidator.validate(arguments, against: schema) else {
            return nil
        }
        return "Invalid params for tool '\(name)': \(path): \(message)"
    }

    // MARK: - Safari-specific description addenda

    /// The element-ref contract, stated in the `find` and `read_page`
    /// addenda.
    static let refLifetimeNote = "Element refs (`refId`, `ref_N`) are permanent: an element keeps its ref for "
        + "as long as it stays in the page, every `find` and `read_page` call (from any session) returns that "
        + "same ref for it, and later calls never invalidate earlier refs. Ref numbers are unique across all "
        + "tabs and never reused. A ref resolves only in the tab that issued it: one sent with another tab's "
        + "`tabId`, from a closed tab, from before a navigation (unless back/forward restores that page), or "
        + "for an element since removed returns `[ref_stale]` (call `find` or `read_page` again for a new "
        + "one); a ref never issued returns `[ref_unknown]`."

    /// The `gif_creator` addendum: how `export` delivers the GIF on Safari
    /// (a saved file, `ToolDispatcher.persistGifExport`) and its limits.
    static let gifCreatorNote: String = {
        let policy = SavedOutputPolicy.recordings
        return "`start_recording` / `stop_recording` / `clear` manage the per-tab frame buffer (about 5 frames a "
            + "second while recording; at 6000 frames or 20 minutes the recording stops by itself and keeps its "
            + "frames). A frame is captured only while the tab is the active tab of its window, and the recorder "
            + "never brings the tab to the front: while another tab is showing, no frames are added. `export` "
            + "encodes the captured frames into an animated GIF and saves it to a file; there is no browser download "
            + "and no `downloadId`. The result has `path` (absolute path of the saved GIF), `filename` (the saved "
            + "file's name: your `filename` with every character other than letters, digits, spaces, `.`, `_` and "
            + "`-` replaced by `_`, leading dots removed, cut to \(ToolDispatcher.gifFilenameStemMaxBytes) bytes, "
            + "ending in `.gif`, with `-1`, `-2`, … added if that name is taken; "
            + "`recording-[timestamp].gif` if you supply none) and `gifSize` (bytes). `download: false` encodes the "
            + "GIF and returns only `gifSize`, saving nothing. A GIF over \(ToolDispatcher.gifExportMaxBytes) bytes "
            + "is not saved: `export` returns `[invalid_state]` and keeps the frames (clear and record a shorter "
            + "clip). If the file cannot be written, `export` returns `[internal_error]` (a `browser_batch` step gets "
            + "`saveError` instead). Saved GIFs are in a `recordings` folder in the app's sandbox Caches, readable "
            + "only by your user account, and are removed after \(Int(policy.maxAge / 3600)) hours, or sooner, "
            + "oldest first, once there are more than \(policy.maxCount) or they total over "
            + "\((policy.maxTotalBytes ?? 0) / 1_000_000) MB: copy one elsewhere to keep it. Divergence from the "
            + "Chrome connector: the visual overlays — click indicators, drag-path arrows, action labels, progress "
            + "bar, and Claude watermark (the `options.show*` fields) — are NOT rendered; WebExtensions has no CDP "
            + "frame-compositing path, so the GIF shows the raw captured viewport frames. `options.quality` (1-30) "
            + "IS honored. `export` with no captured frames returns `[invalid_state]`. The captured frames live in "
            + "the (non-persistent) background page, so a long idle gap between `stop_recording` and `export` can "
            + "lose them — export promptly."
    }()

    /// Per-tool description addenda appended to the upstream Chrome
    /// description when the tool is served on Safari. Keyed by the bare
    /// tool name (e.g. `"tabs_context"`).
    ///
    /// Why a serving-layer override instead of editing the snapshot? The
    /// snapshot is the upstream-pin source of truth (verified by
    /// `tests/schemas/upstream-pin.test.ts`); mutating it would either
    /// drift from upstream or break the pin. By appending Safari-specific
    /// addenda at `tools/list` time we keep the schema-pin tests green
    /// while giving the model a Safari-correct mental model of each tool.
    ///
    /// Each addendum is a free-form Markdown string; it is appended to the
    /// upstream description with a leading newline so the original sentence
    /// remains the lede.
    static let safariDescriptionAddenda: [String: String] = [
        "browser_batch": "**Safari note**: the reply-text limit below is shared by the whole batch reply, counted in step order (each step's entry as JSON, its image excluded, plus a few bytes for its step number). A step whose entry fits what is left is sent inline and uses up that much. A step that does not fit is saved to its own file, as an over-limit result of that tool called alone would be (one with no file of its own saved as its JSON), and replaced by its short top-level values, file fields and `fullOutputNote`; a step no larger than that replacement would be is sent as it is instead, and nothing is saved for it. Either way it still counts, but a later, smaller step can still be sent inline. Only the first over-limit step of each tool gets that tool's advice in its `fullOutputNote`; later ones get a short note. Error and stop entries are always sent, their `message` and `data` (as JSON) each cut to \(ToolDispatcher.maxErrorTextBytes) bytes. If the batch reply's text would still be over \(ToolDispatcher.maxBatchReplyTextBytes) bytes, the whole batch is saved to one JSON file instead (every entry as it would have been sent, without image data; files saved for single steps stay valid and their paths are in it), and the reply's text holds only `stoppedAt` (if the batch stopped), `steps` (the number of entries), `inlineImages`, the file fields and `fullOutputNote`; the images that fit their budget are still sent after that text, in step order: those of the entries marked `inlineImage: true` in the file. A `read_page` step whose tree is over `max_chars` or the limit has no tree inline and gets its own file of the complete tree, as when called alone. No file saved by a batch is removed before the batch returns, even past the caps for saved results (50 files per session, 100 MB in all), the 100-file cap for saved screenshots, or the \(SavedOutputPolicy.recordings.maxCount)-file and \((SavedOutputPolicy.recordings.maxTotalBytes ?? 0) / 1_000_000) MB caps for saved GIF recordings (a `gif_creator` `export` step); after that, later saves can remove the oldest (other sessions' saves only by age or total size). A returned path always names a file that existed when the batch returned. Images (`computer` `screenshot` / `zoom` steps) share ONE inline budget for the whole batch reply: \(ToolDispatcher.maxInlineImageBytes) decoded image bytes, counted in step order. A step's image is sent inline when it fits in what is left of the budget (an image exactly filling it fits), and then uses up that much. An image that does not fit is not sent and uses none of the budget (so a later, smaller image can still be sent inline): it is saved to disk even without `save_to_disk`, and that step's result gets `path` (the saved PNG) and `imageNote`; if that save fails, the step gets `saveError` and `imageNote` and no image. Its `imageId` still works with `upload_image`, which does not depend on the image being sent. If a batched screenshot with `save_to_disk: true` that fits the budget cannot be saved, that step gets `saveError` and keeps its image instead of failing the batch.",
        "computer":"**Safari note**: mouse interactions (left_click, right_click, double_click, triple_click, hover, scroll) use a dual-path strategy. When Safari is the key window and the front window's tab URL matches the target tab, events are dispatched as trusted CGEvents via the HID event tap (`isTrusted: true`); the response will include `method: \"native\"` so callers can confirm which path was taken. When the key-window predicate is not satisfied, events fall back to synthetic DOM events injected into the page (`isTrusted: false`). Sites that gate on `event.isTrusted` (anti-bot protections, native menus, browser-gated dialogs) may not respond on the fallback path. `left_click_drag` uses the SAME dual-path strategy as the click family: a trusted CGEvent drag (`isTrusted: true`, `method: \"native\"`) when Safari is the key window and the front tab URL matches, else a JS-synthetic fallback (`isTrusted: false`). The click family and `left_click_drag` honor the dedicated `modifiers` field (ctrl/shift/alt/cmd) — this is distinct from the keyboard `text` field used by `type`/`key`. Keyboard input (type, key) is real OS-level CGEvent input with `isTrusted: true`. Typing and plain (unmodified) keys such as Tab, Backspace and Enter, with `repeat`, reach Safari whether or not it is the active app. A chord with the command key (e.g. `cmd+a`, `cmd+c`, `cmd+v`) reaches the page as a trusted key event but takes effect (select-all, copy, paste) only while Safari is the active app; the connector does not activate Safari, so bring Safari forward first or use another route (for select-all, `triple_click` or `javascript_tool`). The following actions cannot be performed at all: native file picker dialogs (use the `upload_image` tool with a `ref` to a file input instead; `file_upload` is not supported), WebAuthn/passkey prompts, beforeunload dialogs, autoplay/fullscreen/clipboard-paste user-activation gates, and native OS drag-and-drop targets. The `zoom` action IS implemented on Safari: it captures the viewport and crops to the requested `region` (x0, y0, x1, y1), DPR-correct, and honors `save_to_disk` exactly like `screenshot`. A reply carries at most \(ToolDispatcher.maxInlineImageBytes) decoded image bytes inline (a budget separate from the reply-text limit below, which counts only the result's other fields): a `screenshot` or `zoom` image over that is not sent as an image; it is saved to disk even without `save_to_disk`, and the result gets `path` (the saved PNG) and `imageNote` instead. If that save fails, the result gets `saveError` and `imageNote`, and no image. The `imageId` still works with `upload_image` either way: its bytes are kept by the extension, not taken from the reply. Use `zoom` on a smaller region to see part of a page whose screenshot is over the limit. The `screenshot` action raises the target tab to the front of its window before capture, matching the behaviour of the upstream claude-in-chrome connector. Under heavy multi-agent contention (3 or more agents driving the same Safari instance and all taking screenshots concurrently), agents repeatedly steal tab-front from one another, the post-capture verify-and-retry check keeps failing, and throughput drops toward zero — by design, `screenshot` returns a `tab_activation_lost` error rather than silently serving wrong-tab content. Serialize screenshot calls (a shared lock or queue) when multiple agents share a Safari instance; treat `tab_activation_lost` as transient and retry with backoff. The `key` action accepts modifier combos as a single key string (e.g., `text: \"cmd+z\"`, `\"ctrl+shift+t\"`, `\"cmd+shift+a\"`) — pass the full chord in ONE call rather than chaining modifiers via separate `key` calls.",
        "file_upload": "**Safari note**: not implemented on Safari. The native bridge does not expose host-filesystem reads to the extension. Returns `[not_supported]`. Workaround: use Safari's standard file picker UI manually.",
        "find": "**Safari note**: despite the \"natural language\" phrasing, matching is literal and case-insensitive — each candidate element's text content, `aria-label`, `title`, `placeholder`, and `alt` are scored by exact match (100), prefix match (50), or substring match (25); there is no semantic, fuzzy, or synonym matching. Phrase the query as words that literally appear in or label the target (e.g. \"Add to cart\", \"Search\"), not an abstract description. Interactive elements (links, buttons, inputs, ARIA-role elements) rank slightly higher than non-interactive elements with the same text score. \(ToolRegistry.refLifetimeNote)",
        "get_page_text": "**Safari note**: returns all visible text in document order; does NOT detect or prioritize article content. On pages with prominent navigation or sidebars (e.g., Wikipedia), expect chrome text to appear before the article body. Use `find` or `javascript_tool` with explicit selectors if you need only the main content. A result over the reply-text limit below has no `text`: the page text is saved to a plain-text (`.txt`) file of up to 5,000,000 bytes of UTF-8, cut at a character boundary (`fullOutputTruncated: true` if cut), and the result holds `url`, `title`, `truncated: true` and the file fields. In a `browser_batch`, such a step that does not fit what is left of the limit keeps `url` and `title` only when each is at most \(ToolDispatcher.retainedStringMaxBytes) bytes, and a step whose text fits the limit but not what is left is saved as its result's JSON (`.json`, the text in its `text` field). To act on something you find in the file, call `find` with its text, or `read_page` to get element refs.",
        "gif_creator": "**Safari note**: \(ToolRegistry.gifCreatorNote)",
        "javascript_tool": "**Safari note**: on strict-CSP sites that block `unsafe-eval`, falls back to a `<script>` tag injection path with nonce sniffing and a CustomEvent return channel. The fallback path has slightly reduced privilege vs eval (caller-visible event channel) and only supports expressions, not statements. The response includes `method: \"eval\"` (default path) or `method: \"csp_fallback\"` so callers can distinguish which path executed. On pages that enforce Trusted Types (`require-trusted-types-for 'script'` — notably YouTube and YouTube Music), BOTH paths fail: eval is blocked, and the `<script>`-tag fallback throws `TypeError: This assignment requires a TrustedScript` because the extension's MAIN-world bootstrap cannot register a Trusted Types policy that the page's `trusted-types` allowlist would accept. On those pages javascript_tool returns a structured `TypeError` envelope — use `read_page`, `find`, `get_page_text`, or `read_console_messages` instead, which work because they run in the ISOLATED world (governed by the extension's CSP, not the page's). The value is returned as serialised: arrays and objects cut to their first 50 items or keys and to 6 levels of nesting (deeper values become `\"[Truncated]\"`). A result whose JSON (`{\"result\":…,\"method\":…}`) is over the reply-text limit below returns no part of the value: `result` is then `{_truncated: true, originalSize}`, where `originalSize` is the byte size of the value's JSON, and the serialised value is saved to a file of up to 5,000,000 bytes of UTF-8 (cut at a character boundary): a string result as plain text (`.txt`), anything else as JSON (`.json`, or `.txt` if it had to be cut). In a `browser_batch`, a step whose result fits the limit but not what is left of it is saved as its result's JSON instead (`.json`, `{\"result\":…,\"method\":…}`).",
        "navigate": "**Safari note**: returns after the new page has loaded, so the next call runs in it; if the load has not finished within 10 seconds (or the tab is closed meanwhile), the result carries `waitedForLoad: false` and the tab may still show the old page. Only `http`, `https`, `file` and `data` URLs and `about:blank` are accepted, and names ending in `.invalid` are refused (`[invalid_url]`); `localhost`, `*.localhost`, `.test` names and single-label hostnames are accepted. Navigating to a *bare-host* URL with no path (e.g. `https://dashboard.cloudflare.com`) can land on a server-side interstitial or an out-of-process redirect that the WebKit content script cannot bind to — a subsequent `read_page` / `find` on that tab then fails with `[internal_error] Extension does not have access to this frame`. `navigate` itself still reports success because the top-level frame did load; the failure surfaces only on the next content-script tool call. Workaround: prefer the canonical *path-prefixed* URL (e.g. `https://dashboard.cloudflare.com/login` rather than the bare host). If a bare-host navigate is followed by a frame-access error, re-`navigate` to a path under the same host and retry.",
        "read_network_requests": "**Safari note**: the capture buffer persists across navigation (including cross-domain). Page-level network entries from before a navigation remain readable until you call this tool with `clear: true` or until the tab closes. This deliberately differs from the Chrome connector's auto-clear-on-domain-change behavior — agents typically benefit from seeing pre-navigation network state. Also: `limit: N` returns the N most recent requests (not the oldest); the default is **250** on Safari (upstream: 100) so ad-heavy sites still leave a meaningful payload after the `excludeHosts` filter trims tracker noise. `excludeHosts` supports the bare-`*` wildcard as a 'drop every captured request' sentinel (e.g. `excludeHosts: [\"*\"]`), alongside literal hostnames and the `*.foo.com` subdomain form. When both `limit` and `urlPattern`/`excludeHosts` are provided, filters are applied first and `limit` caps the **post-filter** result count. Safari adds an optional `details` parameter that shapes each returned entry: `\"all\"` (default — full `responseHeaders` + `responseBody`, identical to the upstream connector), `\"headers\"` (drops `responseBody`, keeps `responseHeaders`), or `\"none\"` (drops both `responseHeaders` and `responseBody`). Use `details: \"none\"` first when reconnaissance-grepping a busy page; switch to `\"headers\"` or `\"all\"` only after `urlPattern`/`excludeHosts` have narrowed the result set to a handful of entries you actually want to inspect.",
        "read_page": "**Safari note**: \(ToolRegistry.refLifetimeNote) Each node can carry a `state` object (present only when it has a key) with the element's live state: `checked` for checkboxes and radios, `disabled`, `readonly`, `required`, `selectedText`, `invalid` with `validationMessage`, `contenteditable`, the `aria-*` states (`aria-expanded`, `aria-selected`, `aria-checked`, `aria-pressed`, `aria-current`, `aria-disabled`, `aria-invalid`, `aria-busy`, `aria-haspopup`, `aria-modal`) under their attribute names, `focused`, `open` for `<details>` and `<dialog>`, `inert`, `hidden` for an element that is not rendered, and `scroll` (`x`, `y`, `scrollWidth`, `scrollHeight`, `clientWidth`, `clientHeight`) on the page's `<body>` node and on scrollable regions; compare two reads to see what an action changed. A tree over `max_chars` characters of JSON, or a result over the reply-text limit below, is NOT an error on Safari, but no tree is returned inline: the result has `truncated: true`, `chars`, `url`, `title` and no `root`, and the complete tree, every node with its `refId`, is saved to a JSON file of up to 5,000,000 characters (`fullOutputPath`, `fullOutputBytes`, `fullOutputTruncated` and `fullOutputNote`). The saved `refId`s are valid: read the file and pass one as `ref` or `ref_id`. For a smaller tree, call `find`, or `read_page` with `ref_id`, a smaller `depth`, or `filter: \"interactive\"`. A tree too long for the file is cut at node boundaries: the file is always valid JSON of at most 5,000,000 characters, with `fullOutputTruncated: true` when cut. A walk stopped by the 3-second limit is also returned as a file, with `truncated: true`; one stopped before its first node returns `root: null`, `truncated: true` inline. If the file cannot be written, the result gets `saveError` and `fullOutputNote` instead of the file fields. In a `browser_batch`, a `read_page` step that fits the limit but not what is left of it is saved like any other step (see `browser_batch`), as its own JSON with every `refId`.",
        "resize_window": "**Safari note**: the app resizes the window with AppleScript, because Safari's WebExtension `windows.update` does not resize the real window. That needs Apple Events / Automation permission for Safari; without it the call fails with `[permission_denied]` (`requires: apple_events_grant`) and nothing is resized. Safari's window ids are not the extension's, so the app finds the tab's window by the URL of its selected tab: `tabId` must be the selected tab of its window, and exactly one Safari window may have that URL as its selected tab's URL. Otherwise the call fails with `[tab_mismatch]` (`data.reason`: `tab_not_selected_in_window`, `tab_url_unavailable`, `tab_window_unavailable`, `no_window_matches` or `several_windows_match`) and resizes nothing; it never resizes some other window. In particular, two windows whose selected tabs show the same URL cannot be told apart, so a resize aimed at either is refused. The window keeps its top-left position on the screen; only its size changes. On success it returns `{windowId, tabId, width, height}`: `windowId` is the extension's id for the window of `tabId`, and `width` / `height` are the window's size read back from Safari right after the resize, so a size Safari clamped (to the screen or to its minimum window size) shows up as different from the one requested.",
        "shortcuts_execute": "**Safari note**: not supported on Safari (there is no macOS Shortcuts.app integration). Returns `[not_supported]`.",
        "shortcuts_list": "**Safari note**: not supported on Safari (there is no macOS Shortcuts.app integration). Returns `[not_supported]`.",
        "switch_browser": "**Safari note**: not supported on Safari (single-instance). This tool always returns NotSupportedError on Safari.",
        "tabs_context": "**Safari note**: this connector returns ALL open tabs in your Safari profile (not just MCP-managed ones — Safari has no equivalent of Chrome's tab-group concept). This is a deliberate enhancement over the Chrome connector for better cross-session discovery.",
        "upload_image": "**Safari note**: the `ref` path IS supported. Supply a `ref` (from `read_page` / `find`) that points at a file `<input type=\"file\">` plus an `imageId` from a `computer` `screenshot` / `zoom` taken in the CURRENT session; the connector resolves the ref to the file input and populates it with the captured screenshot via a synthesized `DataTransfer` (dispatching `input` + `change`). On success it returns `{applied: true, ref, imageId, filename}`. The `imageId` bytes are retained only in the (non-persistent) background page for the current session — an unknown / evicted `imageId` returns `[invalid_params]` (take a fresh screenshot). A `ref` stays valid for as long as its element is in the page, whatever `find` / `read_page` calls follow; a `ref` from another tab, from before a navigation (unless back/forward restores that page) or for an element since removed returns `[ref_stale]` (call `find` or `read_page` again for a new one), and a ref never issued returns `[ref_unknown]`. The `coordinate` (drag & drop to a visible location) path is NOT supported — it needs a trusted native drag the connector cannot synthesize — and returns `[not_supported]`; use the `ref` path against the page's file input instead. `ref` and `coordinate` are mutually exclusive (supplying both returns `[invalid_params]`).",
    ]

    /// The sentence every tool's Safari note ends with: the reply's inline
    /// text limit (`ToolDispatcher.maxInlineTextBytes`), which applies to
    /// every tool's result. Appended by `applyAddendum`, the one code path
    /// that builds the served descriptions.
    static let inlineLimitNote = "Every result is limited to \(ToolDispatcher.maxInlineTextBytes) bytes of reply text "
        + "(its JSON in UTF-8; images are budgeted separately). A larger result is not sent (unless what would "
        + "replace it is no smaller): it is saved to a file, as its JSON unless this note says otherwise above, "
        + "and the result keeps only its top-level numbers, booleans, nulls and strings of up to "
        + "\(ToolDispatcher.retainedStringMaxBytes) bytes and any `path`, `imageNote` or `saveError` the connector "
        + "added (an image in it is still sent), plus `fullOutputPath` "
        + "(absolute path of the file), `fullOutputBytes`, `fullOutputTruncated` (true if the file itself was cut) and "
        + "`fullOutputNote` (what to do next). If the file cannot be written, the result gets `saveError` and "
        + "`fullOutputNote` instead and its content is not in the reply. These files are deleted when the MCP session "
        + "ends, and can be removed sooner, oldest first: once about 1 hour old, when this session has saved more "
        + "than 50, or when all sessions' saved results pass 100 MB in total, so read them soon."

    /// The tools whose served description carries `pageDiffNote`: those whose
    /// calls can carry `pageDiff` (`ToolDispatcher.actingTabId`), and
    /// `browser_batch`.
    static let pageDiffNoteTools: Set<String> = ToolDispatcher.pageDiffTools.union(["computer", "browser_batch"])

    /// The `pageDiff` result field, stated once for every tool that can carry
    /// it. Appended by `applyAddendum`, before `inlineLimitNote`.
    static let pageDiffNote: String = {
        let actions = ToolDispatcher.pageDiffComputerActions.sorted().map { "`\($0)`" }.joined(separator: ", ")
        let tools = ToolDispatcher.pageDiffTools.sorted().map { "`\($0)`" }.joined(separator: ", ")
        return "A call that acts on a page (`computer` \(actions); \(tools); or a `browser_batch` with at least one "
            + "such step) returns `pageDiff`: a line diff of its tab's page, read once just before the action and "
            + "once \(ToolDispatcher.settleNanoseconds / 1_000_000) ms after it. The page is read as `read_page` reads "
            + "it with `filter: \"all\"`, one element per line: two spaces per level of depth, then the node's JSON "
            + "without `children`; the `refId`s on added and unchanged lines are valid refs. `pageDiff` is "
            + "`[diff — N% changed]` (N = changed lines over the lines of both reads) followed by the changes: lines "
            + "prefixed `- ` (removed), `+ ` (added) or two spaces (unchanged), two unchanged lines around each "
            + "change, hunks separated by `---`; or `(no changes)`. When a read is cut (over 5,000,000 characters, or "
            + "stopped by the 3-second walk limit), both reads are compared only up to line N, where it was cut (the "
            + "earlier cut if both were), and the header (or `(no changes)`) adds "
            + "`tree truncated — changes past line N not shown`. A `browser_batch` gets "
            + "one diff, from before its "
            + "first step to after its last (a batch that stops at a failing step included), with one `tab <id>:` "
            + "section per tab when its steps act on several tabs; a tab that did not exist when the batch began is "
            + "left out. `pageDiff` uses what is left of the reply-text limit below after the result itself: a diff "
            + "that does not fit is saved to a plain-text (`.txt`) file, `pageDiff` is then "
            + "`[diff — N% changed; B bytes; saved to pageDiffPath]`, and `pageDiffPath` (absolute path) and "
            + "`pageDiffBytes` are added. There is no diff, and `pageDiff` is `[diff skipped: <reason>]`, when the "
            + "action loaded a new page (the reason gives its URL and title), the tab was closed, the page could not "
            + "be read before or after the action, or a diff over the limit could not be saved. A call that returns "
            + "an error has no `pageDiff`. When the result itself is saved to a file, `pageDiff` and its file fields "
            + "stay in the reply."
    }()

    /// Resolved description used for `tools/list` responses. Returns the
    /// upstream description verbatim, followed (after a blank line) by the
    /// tool's Safari note: its addendum, if one is registered, the shared
    /// `pageDiffNote` for the tools in `pageDiffNoteTools`, and the shared
    /// `inlineLimitNote`.
    ///
    /// Unknown tools return `nil` so the caller can choose whether to fall
    /// back to the wire `unknown_tool` error or skip the entry.
    func displayDescription(for name: String) -> String? {
        guard let def = lookup[name] else { return nil }
        return Self.applyAddendum(name: name, base: def.description)
    }

    /// Internal helper used by `displayDescription(for:)` and any direct
    /// callers that already hold a `ToolDefinition`. Pure: same inputs
    /// always produce the same output.
    static func applyAddendum(name: String, base: String) -> String {
        var parts = [safariDescriptionAddenda[name] ?? "**Safari note**:"]
        if pageDiffNoteTools.contains(name) { parts.append(pageDiffNote) }
        parts.append(inlineLimitNote)
        return base + "\n\n" + parts.joined(separator: " ")
    }

    // MARK: - Safari-specific schema overlays

    /// Targeted overlay for one named property's `oneOf` arm list AND its
    /// description prose. Both are optional so a given overlay can append
    /// arms without re-writing the prose, or revise prose without changing
    /// shape.
    ///
    /// `appendOneOf` arms are appended, but each arm is deep-equality
    /// checked against the existing `oneOf` and SKIPPED if an equal arm is
    /// already present. JSON-Schema `oneOf` is XOR (exactly-one match), so
    /// two equal arms make every value matching that arm fail validation
    /// at every conforming client. The dedupe makes the overlay safe under
    /// a future `bun run snapshot:upstream` that pulls in upstream which
    /// already declares one of our extension arms — the overlay degrades
    /// to a no-op for the duplicated arm rather than producing a
    /// 5-arm-with-duplicate `oneOf`. The merge target is required to
    /// already declare a `oneOf`; if it doesn't, the overlay is a no-op.
    /// Similarly the property must exist in the upstream schema or the
    /// overlay is a no-op (defensive: a `PropertyOverlay` only revises a
    /// property upstream already declares; properties that are absent
    /// upstream are introduced via `SchemaOverlay.addProperties`).
    struct PropertyOverlay: Sendable {
        let appendOneOf: [JSONValue]
        let description: String?

        init(appendOneOf: [JSONValue] = [], description: String? = nil) {
            self.appendOneOf = appendOneOf
            self.description = description
        }
    }

    /// Top-level overlay applied to a tool's `inputSchema` at `tools/list`
    /// time. Two mutations are supported: `propertyOverlays` revise
    /// properties upstream already declares, and `addProperties` introduce
    /// whole optional properties upstream lacks. The struct leaves room to
    /// grow (e.g. `requiredAdditions` or top-level `description`) without
    /// churning every call site.
    ///
    /// `addProperties` maps a property name to its complete JSON-Schema
    /// fragment. A property is inserted ONLY if the base schema does not
    /// already declare that name: if a future upstream snapshot declares it
    /// itself, upstream wins and the overlay is a no-op for it. Added
    /// properties are never added to `required`, so they stay optional.
    struct SchemaOverlay: Sendable {
        let propertyOverlays: [String: PropertyOverlay]
        let addProperties: [String: JSONValue]

        init(propertyOverlays: [String: PropertyOverlay] = [:],
             addProperties: [String: JSONValue] = [:]) {
            self.propertyOverlays = propertyOverlays
            self.addProperties = addProperties
        }
    }

    /// Per-tool schema-shape overrides applied at `tools/list` time. Same
    /// rationale as `safariDescriptionAddenda`: the snapshot resource is
    /// the upstream-pin source of truth and stays untouched. The overlay
    /// produces the Safari-correct schema served to MCP clients while
    /// keeping the upstream pin clean.
    ///
    /// Schema-shape divergences:
    /// - `form_input.value` additionally accepts `string[]` on Safari so
    ///   the `<select multiple>` REPLACE-semantics path in
    ///   `injected-form-input.ts` is reachable from the wire. Without the
    ///   overlay the page-world array branch would be unreachable dead
    ///   code: a model that passes `value: ["a", "b"]` would be rejected
    ///   at the boundary by clients honoring the upstream-only `oneOf`.
    /// - `computer.coordinate` / `start_coordinate` descriptions state the
    ///   viewport coordinate system.
    /// - `read_network_requests` gains the Safari-only optional `details`
    ///   parameter (absent upstream, implemented by the TS handler) and a
    ///   `limit` description stating the Safari default of 250.
    ///
    /// See `docs/PROTOCOL.md` "Safari-specific schema differences" for
    /// the public contract.
    static let safariSchemaOverlays: [String: SchemaOverlay] = [
        "form_input": SchemaOverlay(propertyOverlays: [
            "value": PropertyOverlay(
                appendOneOf: [
                    .object([
                        "type": .string("array"),
                        "items": .object(["type": .string("string")])
                    ])
                ],
                description: "The value to set. For checkboxes use boolean, for selects use option value or text, for other inputs use appropriate string/number. For <select multiple>, may be an array of strings to select multiple options under REPLACE semantics (every listed option selected, every other option deselected; this is a Safari-only extension over the Chrome connector)."
            )
        ]),
        "computer": SchemaOverlay(propertyOverlays: [
            // Clarify the coordinate system. The upstream description
            // ("pixels from the left/top edge") is ambiguous about which
            // edge — screen, window, or viewport. The Safari native
            // bridge synthesizes CGEvents at viewport coordinates
            // translated via the WebArea screen rect, so any coordinate
            // outside the viewport (e.g. into Safari's URL bar) maps
            // to a meaningless screen point. Make the viewport semantics
            // explicit so the model doesn't ask for clicks above y=0.
            "coordinate": PropertyOverlay(
                description: "(x, y): The x (pixels from the left edge) and y (pixels from the top edge) of the browser viewport — the same coordinate system as JavaScript's `event.clientX` and `event.clientY`. (0, 0) is the top-left of the page content area; coordinates above the viewport (e.g., into Safari's URL bar or tab bar) are NOT supported. Required for `left_click`, `right_click`, `double_click`, `triple_click`, and `scroll`. For `left_click_drag`, this is the end position."
            ),
            "start_coordinate": PropertyOverlay(
                description: "(x, y): The starting coordinates for `left_click_drag`, in the same viewport coordinate system as `coordinate` — pixels from the top-left of the page content area, matching JavaScript's `event.clientX`/`event.clientY`."
            )
        ]),
        // `details` is implemented by the TS handler (`ReadNetworkDetails`
        // in `src/extension/drains/handlers.ts`) and documented in the
        // Safari description addendum, but absent from the upstream
        // snapshot. Declare it so clients and the pre-IPC validator see
        // it. The default limit is 250 on Safari (`DEFAULT_NETWORK_LIMIT`).
        "read_network_requests": SchemaOverlay(
            propertyOverlays: [
                "limit": PropertyOverlay(
                    description: "Maximum number of requests to return: the most recent N after urlPattern and excludeHosts have been applied. Defaults to 250. Increase only if you need more results."
                )
            ],
            addProperties: [
                "details": .object([
                    "type": .string("string"),
                    "enum": .array([.string("none"), .string("headers"), .string("all")]),
                    "description": .string("How much of each request to return. 'all' (default) returns every field, including responseHeaders and responseBody. 'headers' omits responseBody but keeps responseHeaders. 'none' omits both responseHeaders and responseBody. Use 'none' or 'headers' to keep the result small on busy pages.")
                ])
            ]
        )
    ]

    /// Resolved input-schema used for `tools/list` responses. Returns the
    /// upstream `inputSchema` verbatim if no overlay is registered, or a
    /// copy with the registered overlay applied. Unknown tools return
    /// `nil` so the caller can route to the wire `unknown_tool` error.
    func displayInputSchema(for name: String) -> JSONValue? {
        guard let def = lookup[name] else { return nil }
        return Self.applyOverlay(name: name, base: def.inputSchema)
    }

    /// Internal helper used by `displayInputSchema(for:)` and any direct
    /// callers that already hold a `ToolDefinition`. Pure: same inputs
    /// always produce the same output.
    ///
    /// The function is defensive: if the upstream schema doesn't have the
    /// shape the overlay expects (e.g. `properties.<name>.oneOf` is
    /// missing), the overlay's append step is silently skipped for that
    /// property. This keeps a future upstream snapshot refresh from
    /// crashing the server even if it deletes the property the overlay
    /// targeted; instead the divergence simply stops applying. The
    /// `safariSchemaOverlays` map should be re-reviewed when the snapshot
    /// is refreshed.
    static func applyOverlay(name: String, base: JSONValue) -> JSONValue {
        guard let overlay = safariSchemaOverlays[name] else {
            return base
        }
        return apply(overlay: overlay, to: base)
    }

    private static func apply(overlay: SchemaOverlay, to schema: JSONValue) -> JSONValue {
        guard case var .object(schemaDict) = schema else {
            return schema
        }
        guard case var .object(properties) = schemaDict["properties"] ?? .null else {
            return schema
        }
        for (propName, propOverlay) in overlay.propertyOverlays {
            guard case var .object(propDict) = properties[propName] ?? .null else {
                // Property absent or not an object — defensively skip.
                continue
            }
            // Append arms onto an existing `oneOf` array. We do NOT
            // create a `oneOf` from scratch: if the upstream property
            // doesn't declare one, the overlay's contract was that we'd
            // be ADDING arms to a disjunction, which is meaningless if
            // the disjunction doesn't exist. Treat that as a no-op so
            // a future upstream change can't crash us.
            //
            // Each arm is deep-equality checked against the existing
            // `oneOf` (via `JSONValue: Equatable`) and SKIPPED if already
            // present. This guards against a future upstream snapshot
            // refresh that pulls in an upstream version which already
            // declares one of our extension arms — without dedupe the
            // overlay would produce a `oneOf` with two equal arms, which
            // JSON-Schema XOR rejects against every value matching that
            // arm. With dedupe the overlay degrades to a no-op for the
            // duplicated arm and the rest still apply.
            if !propOverlay.appendOneOf.isEmpty {
                if case var .array(existing) = propDict["oneOf"] ?? .null {
                    for arm in propOverlay.appendOneOf where !existing.contains(arm) {
                        existing.append(arm)
                    }
                    propDict["oneOf"] = .array(existing)
                }
            }
            if let desc = propOverlay.description {
                propDict["description"] = .string(desc)
            }
            properties[propName] = .object(propDict)
        }
        // Introduce properties absent upstream. An existing declaration
        // always wins, so a future upstream snapshot that declares the
        // property itself turns this into a no-op. `required` is left
        // untouched: added properties are optional.
        for (propName, propSchema) in overlay.addProperties where properties[propName] == nil {
            properties[propName] = propSchema
        }
        schemaDict["properties"] = .object(properties)
        return .object(schemaDict)
    }

    // MARK: - Errors

    enum RegistryError: Error, CustomStringConvertible {
        case snapshotMissing(resourceName: String)

        var description: String {
            switch self {
            case .snapshotMissing(let n):
                return "Tool schemas resource \(n).json not found in app bundle"
            }
        }
    }

    // MARK: - Snapshot decoding

    private struct Snapshot: Decodable {
        let tools: [SnapshotTool]
    }

    private struct SnapshotTool: Decodable {
        let name: String
        let description: String
        let inputSchema: JSONValue
    }
}
