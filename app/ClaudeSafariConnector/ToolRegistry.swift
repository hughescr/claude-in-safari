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

    // MARK: - Safari-specific description addenda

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
        "browser_batch": "**Safari note**: a batched `read_page` / `get_page_text` step that is truncated gets its own saved file, exactly as when called alone, however many steps the batch has. No file saved by a batch is removed before the batch returns, even past the 50-file / 100 MB cap for saved reads; after that, later reads (also by other sessions) can remove the oldest. A returned path always names a file that existed when the batch returned. If a batched screenshot with `save_to_disk: true` cannot be saved, that step gets `saveError` and keeps its image instead of failing the batch.",
        "computer":"**Safari note**: mouse interactions (left_click, right_click, double_click, triple_click, hover, scroll) use a dual-path strategy. When Safari is the key window and the front window's tab URL matches the target tab, events are dispatched as trusted CGEvents via the HID event tap (`isTrusted: true`); the response will include `method: \"native\"` so callers can confirm which path was taken. When the key-window predicate is not satisfied, events fall back to synthetic DOM events injected into the page (`isTrusted: false`). Sites that gate on `event.isTrusted` (anti-bot protections, native menus, browser-gated dialogs) may not respond on the fallback path. `left_click_drag` now uses the SAME dual-path strategy as the click family: a trusted CGEvent drag (`isTrusted: true`, `method: \"native\"`) when Safari is the key window and the front tab URL matches, else a JS-synthetic fallback (`isTrusted: false`). The click family and `left_click_drag` honor the dedicated `modifiers` field (ctrl/shift/alt/cmd) — this is distinct from the keyboard `text` field used by `type`/`key`. Keyboard input (type, key) always uses real OS-level CGEvent input with `isTrusted: true`, regardless of window focus. The following actions cannot be performed at all: native file picker dialogs (use `file_upload` / `upload_image` tools instead), WebAuthn/passkey prompts, beforeunload dialogs, autoplay/fullscreen/clipboard-paste user-activation gates, and native OS drag-and-drop targets. The `zoom` action IS implemented on Safari: it captures the viewport and crops to the requested `region` (x0, y0, x1, y1), DPR-correct, and honors `save_to_disk` exactly like `screenshot`. The `screenshot` action raises the target tab to the front of its window before capture, matching the behaviour of the upstream claude-in-chrome connector. Under heavy multi-agent contention (3 or more agents driving the same Safari instance and all taking screenshots concurrently), agents repeatedly steal tab-front from one another, the post-capture verify-and-retry check keeps failing, and throughput drops toward zero — by design, `screenshot` returns a `tab_activation_lost` error rather than silently serving wrong-tab content. Serialize screenshot calls (a shared lock or queue) when multiple agents share a Safari instance; treat `tab_activation_lost` as transient and retry with backoff. The `key` action accepts modifier combos as a single key string (e.g., `text: \"cmd+z\"`, `\"ctrl+shift+t\"`, `\"cmd+shift+a\"`) — pass the full chord in ONE call rather than chaining modifiers via separate `key` calls.",
        "file_upload": "**Safari note**: not implemented on Safari. The native bridge does not yet expose host-filesystem reads to the extension. Returns `[not_supported]`. Workaround: use Safari's standard file picker UI manually.",
        "find": "**Safari note**: despite the \"natural language\" phrasing, matching is literal and case-insensitive — each candidate element's text content, `aria-label`, `title`, `placeholder`, and `alt` are scored by exact match (100), prefix match (50), or substring match (25); there is no semantic, fuzzy, or synonym matching. Phrase the query as words that literally appear in or label the target (e.g. \"Add to cart\", \"Search\"), not an abstract description. Interactive elements (links, buttons, inputs, ARIA-role elements) rank slightly higher than non-interactive elements with the same text score. `refId`s are valid only until the next `find` or `read_page` call on the same tab. Each call re-allocates the ref namespace, so do not hold a `refId` across multiple read passes — re-read and pick the fresh ref.",
        "get_page_text": "**Safari note**: returns all visible text in document order; does NOT detect or prioritize article content. On pages with prominent navigation or sidebars (e.g., Wikipedia), expect chrome text to appear before the article body. Use `find` or `javascript_tool` with explicit selectors if you need only the main content. The text is capped at 100,000 bytes (UTF-8); a longer page returns the text cut at that limit with `truncated: true`, and the complete text is also saved to a file of up to 5,000,000 bytes of UTF-8 (cut at a character boundary). The result then adds `fullOutputPath` (absolute path), `fullOutputBytes`, `fullOutputTruncated` (true if even the file hit its cap), and `fullOutputNote`. To act on something you find in the file, call `find` with its text, or `read_page` to get element refs. The file is deleted when the MCP session ends. It can be removed sooner: once it is about 1 hour old, or when saved reads pass 50 files or 100 MB in total, oldest first. Reads by other sessions using the connector count too, so read the file soon. If the file cannot be written, the result has no `fullOutput*` fields.",
        "gif_creator": "**Safari note**: the full lifecycle works, including `export`. `start_recording` / `stop_recording` / `clear` manage the per-tab frame buffer; `export` encodes the captured frames into an animated GIF and delivers it via the browser's download manager when `download: true` (the default for `export`). The result carries `gifSize` (bytes), and on a download a numeric `downloadId` plus the resolved `filename` (`recording-[timestamp].gif` if you don't supply one). Two divergences from the Chrome connector: (1) the visual overlays — click indicators, drag-path arrows, action labels, progress bar, and Claude watermark (the `options.show*` fields) — are NOT rendered; WebExtensions has no CDP frame-compositing path, so the GIF shows the raw captured viewport frames. `options.quality` (1-30) IS honored. (2) Export is download-only: the encoded bytes are written through the download manager, not returned inline in the tool result. `export` with no captured frames returns `[invalid_state]`; capture at least one frame first. The retained frames live in the (non-persistent) background page, so a long idle gap between `stop_recording` and `export` can lose them — export promptly.",
        "javascript_tool": "**Safari note**: on strict-CSP sites that block `unsafe-eval`, falls back to a `<script>` tag injection path with nonce sniffing and a CustomEvent return channel. The fallback path has slightly reduced privilege vs eval (caller-visible event channel) and only supports expressions, not statements. The response includes `method: \"eval\"` (default path) or `method: \"csp_fallback\"` so callers can distinguish which path executed. On pages that enforce Trusted Types (`require-trusted-types-for 'script'` — notably YouTube and YouTube Music), BOTH paths fail: eval is blocked, and the `<script>`-tag fallback throws `TypeError: This assignment requires a TrustedScript` because the extension's MAIN-world bootstrap cannot register a Trusted Types policy that the page's `trusted-types` allowlist would accept. On those pages javascript_tool returns a structured `TypeError` envelope — use `read_page`, `find`, `get_page_text`, or `read_console_messages` instead, which work because they run in the ISOLATED world (governed by the extension's CSP, not the page's).",
        "navigate": "**Safari note**: navigating to a *bare-host* URL with no path (e.g. `https://dashboard.cloudflare.com`) can land on a server-side interstitial or an out-of-process redirect that the WebKit content script cannot bind to — a subsequent `read_page` / `find` on that tab then fails with `[internal_error] Extension does not have access to this frame`. `navigate` itself still reports success because the navigation was queued and the top-level frame did load; the failure surfaces only on the next content-script tool call. Workaround: prefer the canonical *path-prefixed* URL (e.g. `https://dashboard.cloudflare.com/login` rather than the bare host). If a bare-host navigate is followed by a frame-access error, re-`navigate` to a path under the same host and retry.",
        "read_network_requests": "**Safari note**: the capture buffer persists across navigation (including cross-domain). Page-level network entries from before a navigation remain readable until you call this tool with `clear: true` or until the tab closes. This deliberately differs from the Chrome connector's auto-clear-on-domain-change behavior — agents typically benefit from seeing pre-navigation network state. Also: `limit: N` returns the N most recent requests (not the oldest); the default is **250** on Safari (raised from the upstream 100) so ad-heavy sites still leave a meaningful payload after the `excludeHosts` filter trims tracker noise. `excludeHosts` supports the bare-`*` wildcard as a 'drop every captured request' sentinel (e.g. `excludeHosts: [\"*\"]`), alongside literal hostnames and the `*.foo.com` subdomain form. When both `limit` and `urlPattern`/`excludeHosts` are provided, filters are applied first and `limit` caps the **post-filter** result count. Safari adds an optional `details` parameter that shapes each returned entry: `\"all\"` (default — full `responseHeaders` + `responseBody`, identical to the upstream connector), `\"headers\"` (drops `responseBody`, keeps `responseHeaders`), or `\"none\"` (drops both `responseHeaders` and `responseBody`). Use `details: \"none\"` first when reconnaissance-grepping a busy page; switch to `\"headers\"` or `\"all\"` only after `urlPattern`/`excludeHosts` have narrowed the result set to a handful of entries you actually want to inspect.",
        "read_page": "**Safari note**: `refId`s are valid only until the next `find` or `read_page` call on the same tab. Each call re-allocates the ref namespace, so do not hold a `refId` across multiple read passes — re-read and pick the fresh ref. Output over the character limit is NOT an error on Safari: you get a trimmed tree with `truncated: true`. The complete tree is then also saved to a file of up to 5,000,000 characters of JSON, and the result adds `fullOutputPath` (absolute path), `fullOutputBytes`, `fullOutputTruncated` (true if even the file hit its cap), and `fullOutputNote`. The saved tree has no element refs: to act on an element you find there, call `find` with its text, or `read_page` with `ref_id` set to a nearby element from the inline result. The file comes from a second read, so it can differ slightly if the page changed in between; that read cuts each attribute value to 2,000 characters and stops after about 3 seconds (`fullOutputTruncated: true`). It is deleted when the MCP session ends. It can be removed sooner: once it is about 1 hour old, or when saved reads pass 50 files or 100 MB in total, oldest first. Reads by other sessions using the connector count too, so read the file soon. The result has no `fullOutput*` fields if the second read fails or takes over about 5 seconds, or if the file cannot be written.",
        "resize_window": "**Safari note**: production routing prefers the native `WindowControlBridge` path (AppleScript `set bounds of front window`), which requires Apple Events / Automation permission. When that permission is denied or the bridge is unavailable, the tool falls back to the WebExtension `browser.windows.update` path. Both paths return the same `{windowId, width, height}` success envelope. If a future build expands the Swift `WindowControlBridge` capabilities (e.g. multi-window targeting, screen-bounded clamping) this tool will continue to prefer the native path for higher fidelity.",
        "shortcuts_execute": "**Safari note**: not supported on Safari. A future release may surface macOS Shortcuts.app integration via the native bridge. Returns `[not_supported]`.",
        "shortcuts_list": "**Safari note**: not supported on Safari. A future release may surface macOS Shortcuts.app integration via the native bridge. Returns `[not_supported]`.",
        "switch_browser": "**Safari note**: not supported on Safari (single-instance). This tool always returns NotSupportedError on Safari.",
        "tabs_context": "**Safari note**: this connector returns ALL open tabs in your Safari profile (not just MCP-managed ones — Safari has no equivalent of Chrome's tab-group concept). This is a deliberate enhancement over the Chrome connector for better cross-session discovery.",
        "upload_image": "**Safari note**: the `ref` path IS supported. Supply a `ref` (from `read_page` / `find`) that points at a file `<input type=\"file\">` plus an `imageId` from a `computer` `screenshot` / `zoom` taken in the CURRENT session; the connector resolves the ref to the file input and populates it with the captured screenshot via a synthesized `DataTransfer` (dispatching `input` + `change`). On success it returns `{applied: true, ref, imageId, filename}`. The `imageId` bytes are retained only in the (non-persistent) background page for the current session — an unknown / evicted `imageId` returns `[invalid_params]` (take a fresh screenshot). A stale `ref` returns `[ref_stale]`; an unknown `ref` returns `[ref_unknown]`. The `coordinate` (drag & drop to a visible location) path is NOT supported — it needs a trusted native drag the connector cannot synthesize — and returns `[not_supported]`; use the `ref` path against the page's file input instead. `ref` and `coordinate` are mutually exclusive (supplying both returns `[invalid_params]`).",
    ]

    /// Resolved description used for `tools/list` responses. Returns the
    /// upstream description verbatim, with the Safari-specific addendum
    /// appended (separated by a blank line) if one is registered.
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
        guard let addendum = safariDescriptionAddenda[name] else {
            return base
        }
        return base + "\n\n" + addendum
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
