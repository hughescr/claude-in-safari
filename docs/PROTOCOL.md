# Wire Protocol

This document is the source of truth for the JSON envelope protocol shared
between the Swift MCP server / app-extension handler and the TypeScript
WebExtension. Both implementations must encode and decode the same shapes.

The reference implementations are:

- **TypeScript:** [`src/shared/envelope.ts`](../src/shared/envelope.ts) — types
  + Zod schemas + `parseEnvelope` / `serializeEnvelope`.
- **Swift:** [`app/Shared/MailboxProtocol.swift`](../app/Shared/MailboxProtocol.swift)
  — `Envelope` enum + `Codable` conformances + `MailboxFraming`.

The fixture corpus under [`tests/contract/fixtures/`](../tests/contract/fixtures)
is the executable spec — every example there must round-trip through both
parsers (see [Contract tests](#contract-tests) below).

## Envelope versioning

Every envelope carries `v: 2`. Bumping the protocol version means a coordinated
change to both sides plus a fixture refresh.

```ts
export const PROTOCOL_VERSION = 2;
```

```swift
public let mailboxProtocolVersion = 2
```

**v=1 → v=2 change summary:**
- `tool_request` and `tool_response` gained a mandatory `mcpUuid` field
  (12-character Crockford base32 string) identifying the MCP server instance
  that originated the request. This is the key that routes responses back to
  the correct per-instance Unix socket.
- `hello` gained an optional `mcpUuid` field for "directed hellos" (see
  [Multi-MCP support](#multi-mcp-support) below).
- The per-instance socket path changed from a single `mailbox.sock` to
  `<App Group>/mailboxes/<mcpUuid>.sock`.

## Discriminator: `kind`

The top-level envelope is a discriminated union on `kind`:

| `kind`            | Direction                | Required fields                                                              |
|-------------------|--------------------------|------------------------------------------------------------------------------|
| `tool_request`    | dispatcher → extension   | `v`, `id`, `kind`, `mcpUuid`, `tool`, `params`                               |
| `tool_response`   | extension → dispatcher   | `v`, `id`, `kind`, `mcpUuid`, `ok`, `result`/`error`                         |
| `hello`           | extension → dispatcher   | `v`, `id`, `kind`, `extensionVersion`, `userAgent`; optional: `mcpUuid`      |
| `heartbeat`       | extension → dispatcher   | `v`, `id`, `kind`, `uptimeMs`                                                |

### `mcpUuid` field

`mcpUuid` is a 12-character [Crockford base32](https://www.crockford.com/base32.html)
string. It identifies the MCP server instance that owns the request/response
exchange. The alphabet is `0-9A-HJKMNPQRSTVWXYZ` (excludes `I`, `L`, `O`, `U`
to avoid visual confusion and accidental obscenity). Generated at MCP server
startup via `SecRandomCopyBytes` (Swift) or `crypto.randomUUID`-derived entropy
(TypeScript tests).

`mcpUuid` is **required** on `tool_request` and `tool_response`. It is
**optional** on `hello`: when present, the hello is a "directed hello" — the
.appex is greeting a specific MCP server for the first time (see
[Multi-MCP support](#multi-mcp-support) below). It is absent on `heartbeat`.

Example `tool_request` (v=2):

```json
{
  "v": 2,
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "kind": "tool_request",
  "mcpUuid": "A1B2C3D4E5F6",
  "tool": "tabs_context",
  "params": {}
}
```

Example `tool_response` (v=2, success):

```json
{
  "v": 2,
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "kind": "tool_response",
  "mcpUuid": "A1B2C3D4E5F6",
  "ok": true,
  "result": { "tabs": [] }
}
```

Example directed `hello` (v=2):

```json
{
  "v": 2,
  "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "kind": "hello",
  "extensionVersion": "1.0.0",
  "userAgent": "Mozilla/5.0 ...",
  "mcpUuid": "A1B2C3D4E5F6"
}
```

## Multi-MCP support

As of v=2, multiple MCP server instances (e.g. Claude Desktop plus one or more
Claude Code sessions) can connect to the same Safari extension simultaneously.
Each instance:

1. Generates a fresh `mcpUuid` at startup via `SecRandomCopyBytes` → Crockford
   base32.
2. Binds its own Unix socket at `<App Group>/mailboxes/<mcpUuid>.sock`.
3. Holds an advisory `flock(LOCK_EX)` on `<App Group>/mailboxes/<mcpUuid>.sock.lock`
   for the lifetime of the process.

The `.appex` extension handler reads `mcpUuid` from incoming response envelopes
and routes each response back to the originating MCP server's socket. There is
no coordinator daemon; routing is purely by `mcpUuid` keying.

**Proactive startup hello (undirected):** when the bg page boots it emits a
`hello` envelope with `mcpUuid: nil` before any tool request arrives. The
`.appex`'s `SafariWebExtensionHandler` receives this undirected hello and
broadcasts it to every socket in `<App Group>/mailboxes/` (one connect → send →
disconnect cycle per `.sock` file). Each MCP server's `IPCMailbox` receives the
hello and marks itself ready (`isBgPageReady = true`), unblocking the
`waitForBgPageReady` call in `ToolDispatcher`'s cold-launch path. Sockets that
are no longer listening (`ECONNREFUSED` / `ENOENT`) are skipped silently.

**Directed hello:** when the `.appex` encounters a `tool_request` carrying a
`mcpUuid` it has not seen before, it sends a directed `hello` (with `mcpUuid`
set) on that MCP server's socket before processing the request. The host's
`IPCMailbox` receives the directed hello and also marks that instance as ready.

**Routing summary:**
- Undirected lifecycle envelopes (`hello` with `mcpUuid: nil`, `heartbeat`) →
  broadcast to every socket in `<App Group>/mailboxes/`.
- Directed envelopes (`hello` with `mcpUuid` set, `tool_response`) → routed to
  the specific `<mcpUuid>.sock` identified by the envelope's `mcpUuid` field.

**Stale socket cleanup:** on startup, each MCP server runs a connect-probe
reaper that scans `<App Group>/mailboxes/*.sock`. For each socket where
`connect(2)` returns `ECONNREFUSED` or `ENOENT` AND the sidecar `.lock` file
can be exclusively locked (indicating the previous owner is gone), the reaper
unlinks both `.sock` and `.sock.lock`. This is the authoritative cleanup path
for processes killed with `SIGKILL`.

**Ref-map isolation:** the background ref-map is keyed by `(tabId, mcpUuid)`.
Two MCP servers operating on the same tab get independent ref namespaces; a
`find` call from MCP A does not invalidate or collide with refs held by MCP B.
The ref-map storage key is `csc:refmap:v2` (bumped from v1 on the v=2 protocol
migration; old v1 data is silently dropped on first hydrate since refs are
ephemeral).

`tool_response` has an inner discriminator on `ok`:

- `ok: true` carries `result: unknown` (any JSON value).
- `ok: false` carries `error: { code, message, data? }`.

`code` is one of the wire-level error codes enumerated in
[`src/errors/codes.ts`](../src/errors/codes.ts) and mirrored in
`MailboxErrorCode` (Swift). Adding a code requires updating both files and the
contract tests.

## Error data: the `requires` field

`tool_response.error.data` is an open-shape object whose contents are scoped
per error. One key is standardized across tools:

| Field      | Type             | Purpose                                                    |
|------------|------------------|------------------------------------------------------------|
| `requires` | string, optional | Machine-readable indicator of why the tool is unavailable. |

Defined values for `requires`:

| Value                            | Meaning                                                                                                                                                                                                                                              |
|----------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `"native_bridge"`                | The tool needs the Swift host's native bridge (e.g. `CGEventBridge` for OS-level input synthesis, `AppleScriptBridge` for Apple-Events-driven Safari control). Available when the .app is signed and the bridge classes are wired in; not present in some build configurations. |
| `"platform_specific_capability"` | The tool exposes a capability that does not translate to Safari (e.g. `switch_browser` is a Chrome-only concept — Safari has a single browser instance and a single extension).                                                                       |
| `"gif_encoder_bundle"`           | The tool needs the bundled gif.js encoder, which is not yet wired into the v1 build. Frame collection works; export does not.                                                                                                                       |
| `"accessibility_grant"`          | The tool requires the user to grant Accessibility permission via System Settings → Privacy & Security → Accessibility. Used by mouse/keyboard actions in the `computer` tool whose native CGEvent path was rejected by `AXIsProcessTrusted`. The accompanying `hint` field carries a one-line user-facing instruction. |
| `"apple_events_grant"`           | The tool requires the user to grant Apple Events / Automation permission for Safari (System Settings → Privacy & Security → Automation), and may additionally require Safari's "Develop > Allow JavaScript from Apple Events" toggle. Used by the AppleScript bridge for `resize_window`'s native fallback and for the `do JavaScript` escape hatch. The `data` payload carries `bundleId` (typically `com.apple.Safari`) alongside `hint`. |
| `"unminimize_target_window"`     | The Safari window that owns the target tab is minimized. macOS silently ignores `AXUIElementSetAttributeValue(kAXMainAttribute)` on minimized windows, so keyboard and mouse actions cannot be routed there. Remediation: unminimize the window (click it in the Dock, or press Cmd-M while it is frontmost) and retry. |
| `"switch_to_target_window_space"` | The Safari window for the target tab exists but cannot be made the key window — most likely because it is fullscreen in a different Mission Control Space. The dispatcher detects this by re-reading `kAXMainAttribute` after writing it; if the write did not take effect, this value is emitted. Remediation: switch to the Mission Control Space containing that Safari window and retry. |

Stub and partial handlers that emit `requires` today:

| Tool / action                                               | `requires` value                |
|-------------------------------------------------------------|---------------------------------|
| `file_upload`                                               | `native_bridge`                 |
| `upload_image`                                              | `native_bridge`                 |
| `switch_browser`                                            | `platform_specific_capability`  |
| `shortcuts_execute`                                         | `native_bridge`                 |
| `shortcuts_list`                                            | `native_bridge`                 |
| `gif_creator` (action: `export`)                            | `gif_encoder_bundle`            |
| `computer` (action: `key`)                                  | `native_bridge`                 |
| `computer` (action: `type`, fallback failure)               | `native_bridge`                 |
| `computer` (action: `left_click_drag` with `ref` endpoint)  | `native_bridge`                 |
| `computer` (any natively-routed action, Accessibility denied) | `accessibility_grant`         |
| `computer` (`left_click`, `right_click`, `double_click`, `triple_click`, `left_click_drag`, `type`, `key` — target window is minimized) | `unminimize_target_window` |
| `computer` (`left_click`, `right_click`, `double_click`, `triple_click`, `left_click_drag`, `type`, `key` — target window is on another Mission Control Space) | `switch_to_target_window_space` |
| `resize_window` (AppleScript fallback, Automation denied)   | `apple_events_grant`            |

OS-permission-denial paths emit through the dispatcher's `mapBridgeError`
(`app/ClaudeSafariConnector/ToolDispatcher.swift`): when the underlying
bridge throws `BridgeError.accessibilityDenied` the response carries
`requires: "accessibility_grant"` plus a `hint`; when it throws
`BridgeError.appleEventsDenied(bundleId)` the response carries
`requires: "apple_events_grant"` plus `hint` and `bundleId`. The wire code
remains `permission_denied` for both — `requires` is the disambiguator
that lets callers route the user to the right System Settings pane
without parsing the `hint` string.

Callers that know about `requires` can present a clearer message to the user
(e.g. distinguishing "this needs a permission grant we haven't asked for yet"
from "this concept doesn't exist on Safari, ever") instead of treating every
`not_supported` the same way.

## TCC attribution: Automation permission prompt

When `ClaudeSafariConnector` is launched as an MCP server (a stdio child of
Claude Code or a terminal), macOS must decide which app is "responsible" for
TCC permission requests — specifically the Apple Events / Automation permission
required by tools like `resize_window` that drive Safari via AppleScript.

Without intervention, macOS walks the parent process chain and attributes Apple
Event requests to the upstream terminal (e.g. iTerm, Claude Code's Node.js host).
The user then sees "iTerm would like to control Safari" rather than
"ClaudeSafariConnector would like to control Safari", and the app never appears
in System Settings → Privacy & Security → Automation.

**The fix — disclaim relaunch:** At MCP-mode startup, the app checks for a
`CSC_DISCLAIMED=1` environment variable. If absent, it re-execs itself using
`responsibility_spawnattrs_setdisclaim` (from `libSystem`) so the new process
becomes its own responsible process. The disclaimed child inherits stdin/stdout/
stderr (preserving the JSON-RPC pipe to Claude Code) and the parent exits.
`CSC_DISCLAIMED=1` is set in the child's env to prevent re-exec loops.
See `app/ClaudeSafariConnector/DisclaimRelaunch.swift`.

**User-facing experience on first use:**

1. Fire any tool that drives Safari (e.g. `resize_window`).
2. macOS shows a dialog: "ClaudeSafariConnector would like to control Safari."
   Click **Allow**.
3. `ClaudeSafariConnector` now appears in System Settings → Privacy & Security →
   Automation → ClaudeSafariConnector with a **Safari** toggle.

**If permission was previously denied:**

Open System Settings → Privacy & Security → Automation →
ClaudeSafariConnector and toggle **Safari** on.

**Underlying entitlements rationale:** Native bridges
(`resize_window`, AppleScript-backed fallbacks for the `javascript`
tool) require the main app to ship with both
`com.apple.security.automation.apple-events` and
`com.apple.security.temporary-exception.apple-events` for
`com.apple.Safari`. The first-launch UI walks the user through the
TCC consent; the two entitlements are explained in detail (and why
both are needed) in [`docs/ENTITLEMENTS.md`](ENTITLEMENTS.md).

## Result data: the `defaults` field on `computer` clicks

`tool_response.result` for the click-family `computer` actions
(`left_click`, `right_click`, `double_click`, `triple_click`,
`left_click_drag`) carries an optional `defaults` object alongside the usual
`action` / `tabId` / `coordinate` keys when the JS-path click dispatcher ran
(i.e. the click was synthesized via the page-world `clickInjected` helper,
not the native CGEvent bridge).

Shape:

```ts
defaults?: {
    pointerdown?: boolean
    mousedown?:   boolean
    pointerup?:   boolean
    mouseup?:     boolean
    /** `click` for left/double/triple, `contextmenu` for right. */
    click?:       boolean
    contextmenu?: boolean
    /** Set for `double`/`triple` after the second cycle. */
    dblclick?:    boolean
}
```

Each flag is `true` if a page-side listener called `preventDefault()` on the
corresponding event, `false` if not, or absent if that step was skipped (the
legacy fallback path skips pointer events when `PointerEvent` is unavailable
in the page world). The TS reference shape is `InjectedClickDefaults` in
[`src/extension/capture/injected-scroll.ts`](../src/extension/capture/injected-scroll.ts).

**Purpose:** lets the model see whether its click was canceled by
page-side handlers — useful when the click visually "did nothing" because
the page suppressed it for input throttling, drag prevention,
focus-stealing protection, or anti-bot reasons. Without this signal the
model cannot tell a successful click from a silently-cancelled one.

The conservative policy is to dispatch the full pointer / mouse / click
sequence regardless of cancellation (matching real browsers' behavior for
non-trusted events) and report each step's result; the caller chooses
whether to short-circuit on the flag.

## Known information leaks

The connector's design balances information density to the model against
the principle of least surprise for page authors. The following surfaces
expose page-internal observable state to the model and are documented here
so they are not mistaken for accidental:

| Surface                              | What leaks                                                                                                                             | Severity | Notes |
|--------------------------------------|----------------------------------------------------------------------------------------------------------------------------------------|----------|-------|
| `computer.*click*.result.defaults`   | Whether page handlers called `preventDefault()` on each step of a synthetic click sequence.                                            | Low      | Functionally equivalent to the model running `el.addEventListener('click', e => console.log(e.defaultPrevented))` itself via `javascript_tool`; the field just surfaces it without an explicit eval. |
| `read_console_messages`              | Page-emitted `console.log/info/warn/error/debug` after the content script attaches.                                                    | Low      | Documented in the README's Limitations as part of the drain's contract; pages already know `console.*` is observable from devtools. |
| `read_network_requests`              | Page-initiated `fetch` / `XHR` URL, status, headers, and (truncated) body.                                                             | Low      | Browser-initiated requests (image/CSS/nav, `<link rel=preload\|prefetch>`), `WebSocket`, `EventSource`, and `navigator.sendBeacon` are not exposed; documented limitation. |
| `read_page` / `find` `data-claude-ref` markers | The connector adds `data-claude-ref` attributes to elements it has handed out as refs; pages that mutation-observe their own DOM can see this. | Low | Marker is namespaced and cleared on top-frame URL navigation only — SPA `history.pushState` / `replaceState` does NOT fire `tabs.onUpdated.changeInfo.url`, so refs (and the underlying attributes on any nodes that survive the route) persist past a SPA route change; refs from before `pushState` may resolve to stale elements and surface as `InvalidRefError` at use time (see [Limitations](#limitations) below). See `src/shared/ref-map.ts`. |
| `tabs_context` returns ALL open tabs | URLs and titles of every tab in the current Safari profile, including tabs unrelated to the model's session. | Medium | Intentional UX win over Chrome's tab-group scoping (documented in the plan); the model gains visibility into the user's full browsing context rather than only connector-managed tabs. Mitigation today: the user closes sensitive tabs before invoking the connector. A future per-domain consent flow could narrow this surface. Also surfaced in the README's tool-status table (`tabs_context` row) so callers know to expect cross-tab visibility. |

If a future surface adds a higher-severity leak (e.g. cross-origin DOM
exfiltration, credential surfacing) it must be added here and reviewed
before landing.

The user-facing privacy policy that complements this technical table —
covering retention, third parties, and user controls — lives at
[`docs/PRIVACY.md`](PRIVACY.md). When App Store submission asks for a
privacy-policy URL, that file is what it points to.

## Limitations

The wire protocol carries enough information to drive every tool, but the
underlying browser APIs have known gaps. Tools surface these gaps as
graceful failures or partial results rather than wire-level errors.

| Limitation                                          | Affected tools                                          | Behavior |
|-----------------------------------------------------|---------------------------------------------------------|----------|
| **SPA `history.pushState` does not fire `tabs.onUpdated`** | `read_page`, `find`, `computer` (any `ref`-based action) | The background ref-map clears on top-frame URL changes via `tabs.onUpdated`'s `changeInfo.url`. Single-page applications that route via `history.pushState` / `replaceState` do **not** fire that event, so refs allocated against the pre-pushState DOM remain in the map. They will fail at use-time with `InvalidRefError` if the element is gone (graceful degradation), but the model may need to re-call `read_page` / `find` after a SPA route change. There is no `webNavigation` permission in the manifest by design. |
| **Browser-initiated network requests invisible**    | `read_network_requests`                                 | Safari Web Extensions don't expose Chrome's `chrome.webRequest` (and there's no `chrome.debugger`-equivalent); the network drain works by monkey-patching page-world `fetch` and `XMLHttpRequest` (see `src/extension/shims/network.ts`). The following are **NOT** intercepted and never surface in `read_network_requests`: `WebSocket` connections (no events, no frames); `EventSource` (Server-Sent Events / `text/event-stream` streams); `navigator.sendBeacon` (Beacon API used for analytics on unload); background-initiated requests (the document HTML itself, image/CSS/font loads, `<script src>`, `<link rel=preload\|prefetch>`, prefetch hints, service-worker-initiated requests, navigation requests). Any tool that needs visibility into these surfaces would require a permission Safari Web Extensions don't grant. See README's Limitations section. |
| **Synthetic events are not `isTrusted`**            | `form_input`, `computer` (JS `hover` fallback path)         | DOM-dispatched events have `isTrusted: false`; sites that gate on `event.isTrusted` (anti-bot, native-menu triggers) ignore them. Click-family `computer` actions (`left_click`, `right_click`, `double_click`, `triple_click`, `left_click_drag`) and `key`/`type` go through the native CGEvent bridge — including the ref-based click path, which resolves the ref's bounding rect via the JS handler then synthesizes a real CGEvent at the resolved coordinate via `CGEvent.postToPid(safariPid)`. Real OS events carry `isTrusted: true`. Safari is NOT brought to the foreground when these events fire — the user's terminal / editor never receives them. `type` and `key` are also routed through CGEvent (`postToPid` → real keyDown/keyUp events with `isTrusted: true`); only `hover` and `form_input` remain synthetic in v1. |
| **`gif_creator` viewport-only, no encoder yet**     | `gif_creator`                                           | Visible-viewport frames collected; export deferred. See `requires: gif_encoder_bundle`. |
| **`gif_creator` bounded buffer (auto-stop)**        | `gif_creator`                                           | Recording sessions are capped at `MAX_FRAMES = 6000` (~20 minutes at the ~5 fps capture rate) AND `MAX_RECORDING_MS = 20 * 60 * 1000` (20-minute wall-clock ceiling). When either cap is reached the next interval tick clears the timer and flips `recording = false`; existing frames are retained. A subsequent `stop_recording` returns them with a normal success envelope (the already-stopped state short-circuits the final-frame capture). The auto-stop is silent (no audit log; structured logger pending P5/P6) — callers detect it by comparing returned `frameCount` / `durationMs` against the cap values. See `src/extension/capture/gif-creator.ts`. |
| **Stub tools require native bridge**                | `file_upload`, `upload_image`, `shortcuts_*`            | Documented via the `requires` field on the error response. |
| **Bg-page unload — brief ref-ID staleness window**  | All `ref`-based tools (`computer`, `form_input`, `find`) | Safari may unload the nonpersistent background page during idle periods. The bg page persists refMap and buffer state to `chrome.storage.local` on every mutation (debounced, ~1.5 s window) and on explicit flush triggers (native-port disconnect, `tabs.onRemoved`, `runtime.onSuspend`). On wake-up, the bg page reads those snapshots back (`hydrateBackgroundState`). A narrow window exists where mutations written after the last flush but before unload are lost — this is a best-effort persistence model. Additionally, `gif_creator` recording state is not persisted (the raw frame buffers would immediately exceed the 5 MB `chrome.storage.local` per-extension quota); an in-progress recording is silently abandoned on bg-page unload. |
| **Cold-launch: first tool call may take 8–15 s**    | All tools routed via `dispatchMessage` (most tools)     | When Safari is not running, the Swift host launches it pro-actively and waits up to 25 s for the extension's background page to send its Hello handshake before dispatching the tool request. This ensures the `port.onMessage` listener is wired before the payload arrives (fixing the prior behavior where the first call always timed out and only the retry succeeded). Total cold-launch round-trip is typically 8–15 s; subsequent calls on a warm Safari session are unaffected. If the extension is not installed or not enabled, the 25 s wait will time out and the tool returns `browser_unavailable`. |
| **Viewport coordinates assume page zoom = 100%**    | `computer` (`left_click`, `right_click`, `double_click`, `triple_click`, `left_click_drag`) | The viewport pixel coordinates the model supplies (and the ones it reads back from `read_page` / `find` element rects) are CSS pixels at the page's native zoom level. When the user has zoomed the page via `View ▸ Zoom In/Out` (Cmd-=/Cmd--), Safari's `AXWebArea` and `getBoundingClientRect()` report DIFFERENT effective scales — AX gives the physical-pixel rect, while `clientX`/`clientY` are in CSS pixels at the zoomed scale. The dispatcher uses the AX WebArea origin without a zoom-correction factor; clicks land in the wrong place at zoom levels other than 100%. There is no plan to fix this in v1: detecting the zoom factor from the AX side requires private API, and surfacing it through the JS hop would still leave us guessing for cross-frame elements. Workaround: keep the affected tab at 100% zoom (Cmd-0) when using `computer` clicks. |
| **Multi-window AX fallback can mis-route**           | `computer` clicks/drag when the JS resolve hop fails    | If the page world hides `window.screenX/Y` (cross-origin iframe lockdown), the dispatcher falls back to AX front-window `AXWebArea` for coordinate translation. In multi-window Safari sessions the front window may not be the target tab's window — the click can land in the wrong window. Practical impact is small because the JS resolve hop only fails on heavily-locked-down page worlds, and in the common case (top-level frame, normal site) the hop returns the per-tab window rect and Swift uses AX to find the precise WebArea inside that window. |
| **AX-driven main-window write silently ignored on off-Space windows** | `computer` (`type`, `key`, click/drag) | macOS ignores `AXUIElementSetAttributeValue(kAXMainAttribute)` writes on minimized or fullscreen-in-another-Space windows. The dispatcher pre-checks `kAXMinimizedAttribute` and post-verifies the `kAXMainAttribute` write; failures surface as `browser_unavailable` with `requires = unminimize_target_window` or `switch_to_target_window_space`. Detecting Mission Control Space membership in advance is not reliably possible from sandboxed code; the post-set verify is the cheapest signal we have. |

When adding a new tool, document any new limitation here so callers can
plan around it.

## Identifiers

`id` is a UUID v4 string (`crypto.randomUUID()` in TS, `UUID().uuidString` in
Swift). For request/response pairs the value correlates the two; for `hello`
and `heartbeat` it is informational.

## Framing

The two transports use different framing because their carriers differ:

### TS extension ↔ Swift Safari extension handler

- Carrier: WebExtensions `runtime.connectNative` Port.
- Framing: managed by Safari/macOS native messaging — every
  `port.postMessage(obj)` corresponds to exactly one `port.onMessage` callback
  on the other side. We pass plain JSON-able objects; no length prefix is
  required at the JS layer.

### Swift app ↔ Swift Safari extension handler

- Carrier: Unix domain socket inside the App Group container. Each MCP server
  instance binds its own socket at
  `<groupContainer>/mailboxes/<mcpUuid>.sock`.
- Framing: each frame is `[u32 BE length][UTF-8 JSON bytes]`. Implemented in
  `MailboxFraming.encode` / `MailboxFraming.decodeOne`. Frames are capped at
  16 MiB; oversize frames terminate the connection.

## Per-tool shapes

Every one of the 20 registered tools has at least one fixture under
`tests/contract/fixtures/<tool>.json`. Each fixture file has:

```jsonc
{
  "tool": "navigate",
  "examples": [
    {
      "name": "happy-path",
      "request": { "v": 2, "id": "...", "kind": "tool_request", "mcpUuid": "A1B2C3D4E5F6", "tool": "...", "params": {...} },
      "responseOk": { "v": 2, "id": "...", "kind": "tool_response", "mcpUuid": "A1B2C3D4E5F6", "ok": true, "result": {...} }
    },
    {
      "name": "tab-not-found",
      "request": { ... },
      "responseErr": { "v": 2, "id": "...", "kind": "tool_response", "mcpUuid": "A1B2C3D4E5F6", "ok": false, "error": {...} }
    }
  ]
}
```

The 20 tools (matching `TOOL_NAMES` in `src/shared/protocol.ts`):

```
navigate, tabs_create, tabs_close, tabs_context,
read_page, get_page_text, find, javascript_tool, form_input,
file_upload, read_console_messages, read_network_requests,
gif_creator, computer, resize_window, shortcuts_execute,
shortcuts_list, browser_batch, upload_image, switch_browser
```

## Safari-specific schema differences

### Intentional divergence: tool naming

The three tab-management tools drop the vestigial `_mcp` suffix that the
upstream Chrome connector uses. The Safari connector exposes them as
`tabs_create`, `tabs_close`, and `tabs_context` (not `tabs_create_mcp`,
`tabs_close_mcp`, `tabs_context_mcp`). The snapshot and all fixture files
reflect this renamed set. The `upstream-pin.test.ts` gate likewise tests
against the Safari names. This is a deliberate ergonomic improvement; the
`_mcp` suffix was an implementation artifact that added noise to prompts
without conveying new information.

### Runtime overlays

The schema snapshot at `tests/fixtures/tool-schemas.snapshot.json` is the
**upstream-pin source of truth** for the remaining 17 tools; it reflects
the renamed tabs tools described above. Safari-specific runtime divergences
beyond tool naming are applied at runtime by two parallel overlays in
`app/ClaudeSafariConnector/ToolRegistry.swift`, NOT by mutating the
snapshot file. The overlays run on **both** code paths that touch the
schema:

- `tools/list` — advertisement to the model. The overlaid schema is
  serialized into the `tools/list` response.
- `tools/call` — pre-IPC validation. `MCPServer.handleToolsCall` runs
  `SchemaValidator.validate(arguments, against: ToolRegistry.applyOverlay(...))`
  before dispatching, so the same view served to clients is the one used
  to fast-reject obvious garbage on the Swift side.

Note that `SchemaValidator` (the minimal validator wired in pre-IPC) is
deliberately a subset of JSON-Schema: it understands `type`, `required`,
`properties`, `items`, `enum`, range / length / pattern keywords, and
recurses, but **silently ignores** `oneOf` / `anyOf` / `allOf`. The TS
Zod path on the receiving end enforces the full shape (including the
`oneOf` disjunction); the Swift validator is just a fast reject for
obvious garbage. Today this asymmetry is invisible to callers because
Zod is the gate that actually rejects; if a future change moves more
validation to the Swift side it must teach `SchemaValidator` about
`oneOf` first.

- **`safariDescriptionAddenda`** — per-tool prose appended to the
  upstream tool description (separated by a blank line). Used when
  Safari behavior diverges from the description's wording (e.g.
  `tabs_context` returns all profile tabs, `switch_browser` is
  unsupported single-instance).

- **`safariSchemaOverlays`** — per-tool `inputSchema` deltas applied
  via the `SchemaOverlay` / `PropertyOverlay` value types. Today the
  overlay supports two orthogonal mutations:
    1. `appendOneOf` — append additional arms to an existing
       `properties.<name>.oneOf` array. The upstream property MUST
       already declare `oneOf`; if it doesn't, the append is silently
       skipped (defensive: prevents a future snapshot refresh from
       changing schema shape under the overlay). Each arm is also
       deep-equality checked against the existing `oneOf` and SKIPPED
       if already present, so a future upstream that already declares
       one of our extension arms degrades the overlay to a no-op for
       that arm rather than producing a `oneOf` with two equal arms
       (which JSON-Schema XOR rejects against every value matching
       that arm).
    2. `description` — replace the property's description prose with
       a Safari-aware version that mentions the appended arm.

Both overlays are pure functions (`ToolRegistry.applyAddendum` and
`ToolRegistry.applyOverlay`); they return new `JSONValue`s without
mutating the registry's stored definitions.

The currently-registered overlay-driven divergences:

| Tool        | Field               | Upstream                                | Safari (served at `tools/list`)                                                                  | Why                                                                                                                                                                                                  |
|-------------|---------------------|-----------------------------------------|-----------------------------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `form_input` | `value`            | `oneOf: [string, boolean, number]`      | `oneOf: [string, boolean, number, string[]]` (overlay appends the array arm)                       | The Safari `<select multiple>` REPLACE-semantics path needs an array form to select multiple options in one call; without the overlay the page-world array branch is unreachable dead code. See `src/extension/input/injected-form-input.ts` and the type guard `isStringArray` in `src/extension/input/handlers.ts`. The runtime handler accepts the Safari 4-arm view; the snapshot's 3-arm view is exposed only via `tests/schemas/upstream-pin.test.ts` (the byte-pinning test) so the upstream-pin invariant stays green while the model and pre-IPC validator both see the 4-arm Safari view.  |
| `computer` | `coordinate`, `start_coordinate` | "pixels from the left/top edge" (ambiguous about which edge — screen, window, viewport) | "pixels from the left/top edge of the browser viewport — same coordinate system as `event.clientX` / `event.clientY`. Coordinates above the viewport (Safari URL bar, tab bar) are NOT supported." | The Safari native CGEvent path translates the supplied coordinate through Safari's `AXWebArea` screen rect, so the only valid coordinate space is the viewport (CSS pixels relative to the page content area's top-left). The overlay nails this down so the model doesn't ask for clicks at y<0 (which the upstream wording technically permits). |

The upstream-pin test (`tests/schemas/upstream-pin.test.ts`) validates
shape only — name set, count, presence of `description` and `inputSchema`
— so it stays green as long as the snapshot bytes match upstream
verbatim. The overlays live in code, not in the snapshot, so they
don't trip the pin. The `WireProtocolClarityTests` Swift suite verifies
both that the upstream pin remains 3-arm AND that the overlaid view
reaches the model with the 4th arm. If a future change needs to add or
remove a tool, that's a Schema-level change that requires upstream-pin
test updates as well.

When the snapshot is refreshed from upstream (`bun run snapshot:upstream`),
the `safariSchemaOverlays` map should be re-reviewed to make sure it
still targets fields that exist in the new snapshot. The overlay's
defensive no-op on missing fields means a stale overlay degrades to
upstream behavior rather than crashing the server.

## Contract tests

Three layers keep the protocol from drifting:

1. **TS handler-level contract test** —
   [`tests/contract/wire.test.ts`](../tests/contract/wire.test.ts)
   exercises every tool through `dispatch()` against a production-shaped
   registry, and round-trips both the request and response envelopes through
   `parseEnvelope`. Covers happy and error paths.

2. **Fixture validation (TS)** —
   [`tests/contract/fixture-validation.test.ts`](../tests/contract/fixture-validation.test.ts)
   loads every fixture and asserts that:
   - the file name matches the tool;
   - every example's `request` is a valid `tool_request` envelope;
   - every example carries exactly one of `responseOk` / `responseErr`;
   - request and response IDs match.

3. **Fixture validation (Swift)** —
   [`app/scripts/validate-fixtures.swift`](../app/scripts/validate-fixtures.swift)
   is a standalone Swift script that decodes each fixture envelope through
   the Swift `Envelope` Codable, round-trips it through the encoder, and
   re-decodes the result. This is what `bun run validate:swift-fixtures` runs.

   The script duplicates the Codable types from `MailboxProtocol.swift` for
   ease of execution outside the Xcode build graph. When `MailboxProtocol.swift`
   changes shape, this script must be updated to match. The XCTest target
   `app/Tests/ContractTests/` is the long-term home for this check; the script
   is a CI-friendly stop-gap.

Running locally:

```bash
bun run test:contract             # TS contract + fixture validation tests
bun run validate:swift-fixtures   # Swift cross-language validator
bun run test:full                 # all gates including the above
```

## Authoring guide

The protocol has accumulated a few conventions. New tools and new fields
should follow them so callers see consistent shapes.

### Adding a new tool

1. **Snapshot the upstream schema** — `bun run snapshot:upstream`. Names
   and parameter shapes pass through verbatim from
   `mcp__claude-in-chrome__*`.
2. **Register the literal name** in `TOOL_NAMES`
   (`src/shared/protocol.ts`); the closed set drives fixture counts.
3. **Add Swift codes** (if new). Any new wire-level error code must be
   mirrored in `MailboxErrorCode` (`app/Shared/MailboxProtocol.swift`)
   and `src/errors/codes.ts`.
4. **Implement the handler** under the right module
   (`src/extension/{dom,input,capture,drains,...}`) and register it in
   `buildProductionRegistry` (`src/extension/background/dispatch.ts`).
5. **Add a fixture** at `tests/contract/fixtures/<tool>.json` with at
   least one happy-path and one error-path example. Fixtures are the
   executable spec — both languages round-trip them.
6. **Add a contract case** under `CONTRACTS` in
   `tests/contract/wire.test.ts`.
7. **Run `bun run test:full`** — the tool-count check and
   fixture-validation tests will fail until every step lands.

### Field conventions

- **`requires`** (on `tool_response.error.data`) — see
  [Error data: the `requires` field](#error-data-the-requires-field).
  Use it for actionable unavailability (missing bridge, missing encoder,
  platform-specific concept); do not invent new values without updating
  the table.
- **`defaults`** (on `computer` click results) — see
  [Result data: the `defaults` field on `computer` clicks](#result-data-the-defaults-field-on-computer-clicks).
  New event-dispatching actions should surface `defaultPrevented` the
  same way; do not silently drop the signal.
- **`ok` discriminator** — `tool_response` is a discriminated union on
  `ok`. Never carry both `result` and `error` on one response.
- **`tabId` echo** — actions taking a `tabId` echo it on the result so
  the caller can correlate.
- **`_`-prefix is the reserved namespace for dispatcher-internal
  sentinels.** Any top-level or nested key in `tools/call`
  `arguments` that starts with `_` is stripped by
  `MCPServer.sanitizeMCPArguments` before the dispatcher sees it.
  The strip is recursive (descends into nested objects and arrays).
  Use this convention when adding a Swift-internal flag like
  `_resolveOnly`: MCP clients cannot reach it, but dispatcher-internal
  re-entrant calls (e.g. `dispatchViaSafari` from inside
  `ToolDispatcher`) can. Do not invent public field names with this
  prefix.

### Documenting limitations and leaks

Surfaces that deviate from upstream Chrome behavior or depend on
browser-API gaps go in [Limitations](#limitations). Surfaces that expose
page-internal observable state to the model go in
[Known information leaks](#known-information-leaks). Both lists are part
of the protocol contract.

### Snapshot drift

`tests/fixtures/tool-schemas.snapshot.json` ships in both the TS bundle
and the .app's Resources. Drift between the bundled copy and the TS
import surfaces as a startup-time mismatch in `MCPServer.swift`.
