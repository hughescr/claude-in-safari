# Wire Protocol

This document is the source of truth for the JSON envelope protocol shared
between the Swift MCP server / app-extension handler and the TypeScript
WebExtension. Both implementations must encode and decode the same shapes.

The reference implementations are:

- **TypeScript:** [`src/shared/envelope.ts`](../src/shared/envelope.ts) — types
  + Zod schemas + `parseEnvelope` / `serializeEnvelope`.
- **Swift:** [`app/Shared/MailboxProtocol.swift`](../app/Shared/MailboxProtocol.swift)
  — `Envelope` enum + `Codable` conformances + `MailboxFraming`.

Every envelope travels below this layer as one or more fragments — see
[Fragment layer](#fragment-layer) (`src/shared/fragment.ts` ↔
`app/Shared/Fragment.swift`).

The fixture corpus under [`tests/contract/fixtures/`](../tests/contract/fixtures)
is the executable spec — every example there must round-trip through both
parsers — and the golden fragments under
[`tests/contract/fragments/`](../tests/contract/fragments) do the same for the
fragment layer (see [Contract tests](#contract-tests) below).

## Envelope versioning

Every envelope carries `v: 2`. Bumping the protocol version means a coordinated
change to both sides plus a fixture refresh.

```ts
export const PROTOCOL_VERSION = 2;
```

```swift
public let mailboxProtocolVersion = 2
```

**What v=2 adds to the envelope:**
- `tool_request` and `tool_response` carry a mandatory `mcpUuid` field
  (12-character Crockford base32 string) identifying the MCP server instance
  that originated the request. This is the key that routes responses back to
  the correct per-instance Unix socket.
- `hello` carries an optional `mcpUuid` field for "directed hellos" (see
  [Multi-MCP support](#multi-mcp-support) below).
- Each instance has its own socket, `<App Group>/mailboxes/<mcpUuid>.sock`.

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
extension's background page is greeting a specific MCP server for the first time (see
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

Multiple MCP server instances (e.g. Claude Desktop plus one or more
Claude Code sessions) can connect to the same Safari extension simultaneously.
Each instance:

1. Generates a fresh `mcpUuid` at startup via `SecRandomCopyBytes` → Crockford
   base32.
2. Binds its own Unix socket at `<App Group>/mailboxes/<mcpUuid>.sock`.
3. Holds an advisory `flock(LOCK_EX)` on `<App Group>/mailboxes/<mcpUuid>.sock.lock`
   for the lifetime of the process.

The `.appex` extension handler reads `mcpUuid` from each incoming fragment
(never the payload) and routes it to the originating MCP server's socket. There
is no coordinator daemon; routing is purely by `mcpUuid` keying.

**Proactive startup hello (undirected):** each time the bg page opens its
`connectNative` port (when it boots, and on every port reconnect) it emits a
`hello` envelope with `mcpUuid: nil` before any tool request arrives. The
`.appex`'s `SafariWebExtensionHandler` receives this undirected hello and
broadcasts it to every socket in `<App Group>/mailboxes/` (one connect → send →
disconnect cycle per `.sock` file). Each MCP server's `IPCMailbox` counts it
(its startup-hello generation; directed hellos and heartbeats do not count) and
wakes `waitForStartupHello`, which `ToolDispatcher` uses to wait for the page
after launching Safari and to re-send an in-flight request the page may have
missed (see [Sending](#sending)). Sockets that are no longer
listening (`ECONNREFUSED` / `ENOENT`) are skipped silently.

**Directed hello:** when the extension's background page receives a
`tool_request` carrying an `mcpUuid` it has not greeted before (its greeted
set lives in `chrome.storage.session`), it sends a directed `hello` (with
`mcpUuid` set) to that MCP server before handling the request. The appex
routes it to that server's socket like any directed message, and the host's
`IPCMailbox` marks that instance as ready.

**Routing summary:** the appex routes on the **fragment's** `mcpUuid` and
never opens the payload (see [Fragment layer](#fragment-layer)). The
extension sets that routing key from the envelope it splits:
- Undirected lifecycle envelopes (`hello` with `mcpUuid: nil`, `heartbeat`) →
  fragments carry the sentinel `000000000000` → broadcast to every socket in
  `<App Group>/mailboxes/`.
- Directed envelopes (`hello` with `mcpUuid` set, `tool_response`) → fragments
  carry the envelope's `mcpUuid` → routed to that `<mcpUuid>.sock`.

**Stale socket cleanup:** on startup, each MCP server runs a connect-probe
reaper that scans `<App Group>/mailboxes/*.sock`. For each socket where
`connect(2)` returns `ECONNREFUSED` or `ENOENT` AND the sidecar `.lock` file
can be exclusively locked (indicating the previous owner is gone), the reaper
unlinks both `.sock` and `.sock.lock`. This is the authoritative cleanup path
for processes killed with `SIGKILL`.

**Shared refs:** element refs belong to the tab, not to an MCP session. Two
MCP servers operating on the same tab see the same `ref_N` for the same
element, and nothing either does (`find`, `read_page`) invalidates the
other's refs. See [`ref_id` namespace](#ref_id-namespace).

`tool_response` has an inner discriminator on `ok`:

- `ok: true` carries `result: unknown` (any JSON value).
- `ok: false` carries `error: { code, message, requires?, data? }`.

`code` is one of the wire-level error codes enumerated in
[`src/errors/codes.ts`](../src/errors/codes.ts) and mirrored in
`MailboxErrorCode` (Swift). Adding a code requires updating both files and the
contract tests.

`requires` (optional, string) is a top-level **sibling** of `code`/`message`
identifying the missing capability. See
[Error data: the `requires` field](#error-data-the-requires-field) for the
canonical token list. The TS dispatcher's `SafariConnectorError.toJSON()`
lifts a string-valued `data.requires` to the top level on the wire, so the
top-level location is the single source of truth. Constructors throughout the
codebase pass it inside `data` for ergonomic reasons; the lift is a wire-layer
concern.

`data` is an open-shape object holding error-specific extras (`tool`,
`action`, `reason`, `hint`, `bundleId`, etc.). Keep payloads JSON-safe.

## Error data: the `requires` field

`tool_response.error.requires` is a top-level optional string. One key is
standardized across tools:

| Field      | Type             | Purpose                                                    |
|------------|------------------|------------------------------------------------------------|
| `requires` | string, optional | Machine-readable indicator of why the tool is unavailable. |

Defined values for `requires`:

| Value                            | Meaning                                                                                                                                                                                                                                              |
|----------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `"native_bridge"`                | The tool needs the Swift host's native bridge (e.g. `CGEventBridge` for OS-level input synthesis, `AppleScriptBridge` for Apple-Events-driven Safari control). Available when the .app is signed and the bridge classes are wired in; not present in some build configurations. |
| `"gif_encoder_bundle"`           | The tool needs the bundled GIF encoder — its worker `gif-worker.js`, found with `runtime.getURL`, which holds the WebAssembly module embedded in it — and the worker is missing or cannot be started, the module is missing from it or is not WebAssembly, or the module cannot be compiled (the manifest lacks `'wasm-unsafe-eval'`): a misbuilt or misinstalled extension. The GIF is encoded while the recording runs, so `start_recording` fails and nothing is recorded. |
| `"accessibility_grant"`          | The tool requires the user to grant Accessibility permission via System Settings → Privacy & Security → Accessibility. Used by keyboard actions (`type`, `key`) in the `computer` tool whose native CGEvent path was rejected by the Post-Event-access check (`CGPreflightPostEventAccess`). For mouse actions (`left_click`, `right_click`, etc.), Accessibility is checked as part of the trusted fast-path predicate (key-window gate); a missing grant causes the fast-path to skip silently to the JS synthetic-DOM fallback — no `accessibility_grant` error is emitted on the mouse path. The accompanying `hint` field carries a one-line user-facing instruction. |
| `"apple_events_grant"`           | The tool requires the user to grant Apple Events / Automation permission for Safari (System Settings → Privacy & Security → Automation). Used by the AppleScript bridge for `resize_window` and for the window ordering behind `type` / `key`. The `data` payload carries `bundleId` (typically `com.apple.Safari`) alongside `hint`. |
| `"regex_worker"`                 | The off-thread regex match worker could not be constructed in this runtime (no `Worker` / no `runtime.getURL`), or it errored at runtime (its `error` event fired, e.g. the worker script failed to load). Emitted by `read_console_messages` when a `pattern` filter is requested; re-call `read_console_messages` without `pattern` to read logs unfiltered (then filter the returned messages yourself). The off-thread worker exists to bound catastrophic-backtracking patterns, so the handler refuses to fall back to a same-thread match. |

Stub and partial handlers that emit `requires`:

| Tool / action                                               | `requires` value                |
|-------------------------------------------------------------|---------------------------------|
| `gif_creator` (action: `start_recording`, encoder missing)  | `gif_encoder_bundle`            |
| `computer` (action: `key`)                                  | `native_bridge`                 |
| `computer` (action: `type`, fallback failure)               | `native_bridge`                 |
| `computer` (action: `left_click_drag` with `ref` endpoint)  | *(no requires tag — `invalid_params` error; supply `start_coordinate` + `coordinate` instead)* |
| `computer` (action: `type` or `key`, Accessibility denied)   | `accessibility_grant`          |
| `resize_window` (Automation denied)                         | `apple_events_grant`            |
| `resize_window` (the extension refuses it; the app serves it) | `native_bridge`               |
| `browser_batch` (the extension refuses it; the app runs it) | `native_bridge`                 |
| `read_console_messages` (with `pattern`, regex worker unavailable) | `regex_worker`            |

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

When `MCP Connector` is launched as an MCP server (a stdio child of
Claude Code or a terminal), macOS must decide which app is "responsible" for
TCC permission requests — specifically the Apple Events / Automation permission
required by tools like `resize_window` that drive Safari via AppleScript.

Without intervention, macOS walks the parent process chain and attributes Apple
Event requests to the upstream terminal (e.g. iTerm, Claude Code's Node.js host).
The user then sees "iTerm would like to control Safari" rather than
"MCP Connector would like to control Safari", and the app never appears
in System Settings → Privacy & Security → Automation.

**The fix — shim + SMAppService worker:** the terminal-spawned process runs as
a thin **shim** that owns the stdin/stdout JSON-RPC pipes, answers `initialize`
locally, and relays every other message over the App-Group socket to a separate
**worker**. The shim does zero TCC-protected work, so its terminal-attributed
responsibility is harmless. All Apple Events / `CGEvent` work runs in the
worker — a direct launchd child registered via `SMAppService.agent(plistName:)`
whose plist sets `AssociatedBundleIdentifiers=com.rungie.claude-in-safari`, so
TCC files both the Automation prompt and the Post-Event grant under our bundle.
It uses only public API; the private
`responsibility_spawnattrs_setdisclaim` ("disclaim") call must never come
back. See `app/ClaudeSafariConnector/MCPShim.swift` /
`WorkerService.swift`, and `docs/TCC_RESPONSIBILITY.md` for the full design.

**User-facing experience on first use:**

1. Fire any tool that drives Safari (e.g. `resize_window`).
2. macOS shows a dialog: "MCP Connector would like to control Safari."
   Click **Allow**.
3. `MCP Connector` now appears in System Settings → Privacy & Security →
   Automation → MCP Connector with a **Safari** toggle.

**If permission was previously denied:**

Open System Settings → Privacy & Security → Automation →
MCP Connector and toggle **Safari** on.

**Underlying entitlements rationale:** Native bridges that use Apple Events
(`resize_window`, the window ordering behind `type` / `key`, and the mouse
fast-path's front-window URL check) require the main app to ship with both
`com.apple.security.automation.apple-events` and
`com.apple.security.temporary-exception.apple-events` for
`com.apple.Safari`. The first-launch UI walks the user through the
TCC consent; the two entitlements are explained in detail (and why
both are needed) in [`docs/ENTITLEMENTS.md`](ENTITLEMENTS.md).

## Result data: `computer` click responses — dual-path shapes

The click-family `computer` actions (`left_click`, `right_click`,
`double_click`, `triple_click`) and `left_click_drag` produce one of two
response shapes depending on which dispatch path fired:

**Fast-path (trusted CGEvent via HID tap):** when Safari is the key window and
the target tab's URL matches, Swift delivers a real OS-level mouse event and
returns `method: "native"` alongside the usual `action` / `tabId` /
`coordinate` keys. The `defaults` field is **absent** on this path — there is
no synthetic DOM sequence to report on. The button stays down for 30 ms
between press and release (a drag's moves are paced too), because WebKit asks
the system which buttons are held when it handles an event; page handlers
therefore see the right `MouseEvent.buttons`. Every event carries exactly the
modifier flags of its own call, and a click or drag with `modifiers` clears
the modifiers it added once it finishes. Input actions run one at a time (one
lock in the app, held per action and per `browser_batch` step), so concurrent
MCP sessions never interleave mouse or keyboard events.

**`scroll` result.** On the fast-path the call posts a wheel event and returns
`{ ok, action, tabId, method: "native" }` with **no** `scrolledX` / `scrolledY`:
the wheel event is delivered and applied asynchronously, so how far the page
moved (or whether it moved at all, e.g. when the event is swallowed by a
sheet or a page that takes the wheel) is not known when the call returns, and
the connector reports nothing it did not observe. Read the page's scroll
position (`read_page` `state.scroll`, or `javascript_tool`) to see the effect.
On the fallback path `scrolledX` / `scrolledY` are the signed pixel offset
(down and right positive) that the synthetic wheel event carried and that
`scrollBy` was asked to apply, 100 px per `scroll_amount` tick; a page already
at its boundary still reports it.

**Fallback (synthetic DOM events):** any predicate miss falls through to the
JS page-world helper (`clickInjected` or `coordinateClickInjected`). On this
path `defaults` is present and carries the per-event `defaultPrevented` flags.

The `defaults` shape (fallback path only):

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

## `computer` coordinates and the viewport guard

`coordinate`, `start_coordinate` and `region` are CSS pixels in the page
viewport, the space of `event.clientX` / `event.clientY` and
`getBoundingClientRect()`. The pointer actions `left_click`, `right_click`,
`double_click`, `triple_click`, `hover`, `scroll` and `left_click_drag` refuse a
coordinate that lies outside the viewport (a point is inside when
`0 <= x < innerWidth` and `0 <= y < innerHeight`; for a drag, both
`start_coordinate` and `coordinate` are checked). The call fails with
`invalid_params`, and nothing is dispatched or posted:

```json
{
  "code": "invalid_params",
  "message": "computer.left_click: coordinate (10, -5) is outside the viewport (800×600 CSS pixels); scroll the target into view or use its ref.",
  "data": { "tool": "computer", "action": "left_click", "coordinate": [10, -5], "viewport": { "width": 800, "height": 600 } }
}
```

`data` names the offending parameter (`coordinate` or, for a drag's start
point, `start_coordinate`) and the viewport size. When the page hides its size
(`innerWidth` / `innerHeight` not numbers), nothing is refused. Ref-based
actions are unaffected: the point comes from the element's own box.

The check (`viewportMiss`, `src/extension/capture/synthetic-events.ts`) runs
in each page-world injected function before it acts, including the resolve
hop of the native fast-path (`windowScreenOriginInjected` takes `{ points }`
and, for a point outside, returns `outsideViewport` and no origin). The
resolve hop runs that check before it activates the target tab
(`tabs.update({ active: true })`), against the tab's viewport as it is then,
the size the JS path checks too; it reads the screen origin with a second
injection after the activation. A tab that is already the active tab of its
window has nothing to activate, so for it the one injection after the
activation does both. The resolve hop's injections run in the ISOLATED world
(a page script cannot overwrite `innerWidth` there); the JS path's pointer
functions check in the page's own world, where they act. So a refused call
changes nothing: no tab is selected, no event is dispatched. The app never receives a screen point for
such a coordinate and posts no real mouse event; the call falls back to the
JS path, which refuses it too. No click can land on Safari's toolbar or tab
bar through a coordinate above the viewport.

### Image size: `screenshot` and `zoom`

A `screenshot` image is exactly the viewport's size in CSS pixels
(`innerWidth` × `innerHeight` of the captured tab), whatever the display, so a
position read off the image is a valid `coordinate` as it is. Safari's capture
is not always at `devicePixelRatio` (some versions capture at 1×), so the
extension compares the capture's pixel size (read from the PNG header) with the
viewport's and resamples, with high-quality smoothing, only when they differ;
a capture already at the viewport's size is returned as captured. A capture
whose aspect differs from the viewport's by more than rounding (the window was
resized during the call, or the capture is not of the viewport) is returned as
captured too, never stretched, and so is a capture when the viewport's size
cannot be read. The viewport's size is read in the extension's ISOLATED world,
where a page script cannot overwrite `innerWidth`.

When the image returned is at the viewport's size the result has no size
field: the image is the statement of its size. When it is not, positions read
off it are not coordinates as they are, and the result says so with one field,
`imageScale`: the image's pixels per CSS pixel (its width over the viewport's:
`2` for an image twice the viewport's width), or `null` when that is unknown
because the viewport's size could not be read. Divide a position read off the
image by `imageScale` to get a coordinate.

`zoom` returns its `region` at the capture's full resolution; the
region's CSS pixels are mapped into capture pixels by the same measured scale.
`save_to_disk` and the inline image budget apply to the image returned.

## `computer` `type` / `key`: `tab_mismatch`

Keyboard actions are delivered natively to Safari, so the app checks that the
target tab is the active tab of its window (`verifyActiveTab`) before it sends
anything and again after. A failed check is `tab_mismatch`:

| Phase | Message |
|-------|---------|
| Before delivery | `computer.type: tab 12 could not be made the active tab of its window (tab 15 is); nothing was sent. Retry.` |
| After delivery | `computer.type: tab 12 stopped being the active tab of its window during the call; up to 37 characters may have gone to tab 15. Check that tab before retrying.` |

For `key` the unit is "key presses". Without an estimate the text is "some
characters" / "some key presses"; when the active tab is unknown it is "another
tab". `data` carries `phase` (`pre` / `post`), `requestedTabId`, and, when
known, `activeTabIdInWindow`, `activeUrlInWindow`, `requestedUrl` and, after
delivery, `bestEstimateMisdeliveredChars`.

## Result data: `computer` screenshot with `save_to_disk`

When `save_to_disk: true` is passed to `computer { action: "screenshot" }`,
the Swift `ToolDispatcher` post-processes the JS result after it returns from
the Safari extension:

1. The `dataUrl` (`data:image/png;base64,...`) is decoded to raw PNG bytes.
2. The bytes are written to a hidden temp file (exclusive create, mode `0600`
   from the start, never through a symlink) and then renamed to the final name
   without replacing anything (`renameatx_np` with `RENAME_EXCL`), so a final
   name only ever holds a complete file. A failed write removes the temp file.
   The file lives in a `screenshots/` subdirectory inside the
   app's sandbox-container Caches directory. The binary is always App-Sandboxed,
   so the path is:
   `~/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/screenshots/`.
   Files are marked `isExcludedFromBackup = true` so they are not included in
   Time Machine or iCloud backups.
3. The filename is `<imageId>.png` (e.g. `img_abc123.png`); if `imageId` is
   absent, `screenshot_<unix-ms>.png` is used.
4. A top-level `"path"` field (absolute filesystem path string) is injected into
   the result object before it passes to `MCPServer.buildContentBlocks`.

`MCPServer.buildContentBlocks` strips `dataUrl` into a separate MCP image
content block and stringifies the remaining fields (including `path`) into the
text content block — so the tool result text carries:

```json
{
  "action": "screenshot",
  "tabId": 1,
  "imageId": "img_abc123",
  "format": "png",
  "saveToDiskRequested": true,
  "path": "/Users/you/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/screenshots/img_abc123.png"
}
```

The `dataUrl` is still present in the JS result (it arrives in the MCP image
content block), so the model receives both the file path and the inline image
— unless the image is over the reply's inline limit (see
[Result data: inline image limit](#result-data-inline-image-limit)), in which
case the saved file is the only copy and the result says so in `imageNote`.

**Retention policy:** the write goes through `SavedOutputStore`
([`app/ClaudeSafariConnector/SavedOutputStore.swift`](../app/ClaudeSafariConnector/SavedOutputStore.swift))
under `SavedOutputPolicy.screenshots`. After each successful write it prunes the
`screenshots/` directory's `.png` files in two passes (errors in either pass are
logged and ignored — they never fail the overall `save_to_disk` call):

- **Age cap:** files whose filesystem modification date is older than 24 hours
  are deleted. Files whose modification date is unavailable are excluded from
  the age pass but still subject to the count cap.
- **Count cap:** if more than 100 files remain after the age pass, the oldest
  files by modification date are deleted until 100 remain, the just-written
  file included.

Pruning never deletes a file written by a tool call that has not returned yet:
the just-written file, every earlier file of the same call (a `browser_batch`
is one call), and the files of other calls in flight in the same process. They
count against the caps, so one call can leave more than 100 files. Pruning also
removes the store's own hidden temp files (`.saving-…`) older than 24 hours,
left by a crash or kill between write and rename, and when the worker starts
it removes every such temp file modified before its start
(`SavedOutputStore.sweepAtWorkerStart`; the `.png` files keep the retention
above). Hidden files are never counted.
Files are written `0600` in a `0700` directory; a name that is already taken
(including by a symlink, which is never followed) gets a `-1`, `-2`, … suffix.
The `screenshots/` directory is opened without following symlinks: if a symlink
stands in its place, nothing is written and the save fails.

**Error policy:** if `save_to_disk: true` is requested but the screenshot cannot
be saved, the call throws `internal_error` — the call is meant to return a path and the
caller must know persistence failed. (An image over the inline limit is the
exception: its save failure is reported in the result as `saveError` plus
`imageNote`, never thrown; see
[Result data: inline image limit](#result-data-inline-image-limit).) The message starts with
`computer.screenshot: ` and then says why:

- `could not create screenshots directory at <path>: <reason>`;
- `screenshots directory at <path> is not a real directory: <reason>` (a
  symlink in its place);
- `failed to write PNG to <path>: <reason>`, where `<reason>` is the system
  error text (`strerror`, e.g. `No space left on device`);
- `could not find a free filename after 1000 attempts`;
- `the saved file was removed before the call returned: <path>` (the file
  vanished before post-processing finished);
- the system's description of the error when the Caches directory itself
  cannot be found;
- a malformed result (`expected object result for save_to_disk`, no `dataUrl`,
  a `dataUrl` without the `data:image/png;base64,` prefix, or base64 that does
  not decode).

Pruning errors are best-effort only and do not affect the call result.

**Inside `browser_batch`:** a `computer` screenshot or zoom step with
`save_to_disk: true` goes through the same post-processing as a top-level call
(the step's own `input` is its params): the PNG is saved and the step's result
gets `path`. A failed save does not fail the step — the app has already
run it and the rest of the batch — so the step's result instead gets
`saveError` (the message a top-level call would have thrown), keeps its image,
and has no `path`. Each step's image that fits the reply's inline limit
reaches the client as an image block; see
[MCP content blocks for a batch with images](#mcp-content-blocks-for-a-batch-with-images)
and [Result data: inline image limit](#result-data-inline-image-limit).

## Result data: `gif_creator` export

Safari has no `downloads` WebExtension API (`browser.downloads` is
undefined), so the extension does not ask for the `downloads` permission and
an `export` GIF is saved by the app instead:

1. The extension encodes the recording with its WebAssembly GIF encoder in a
   Web Worker while it is captured (see "How the GIF is made" below), and
   `export` hands over the GIF: the one `stop_recording` finished, or, for a
   recording still running, the GIF of the captures so far. Unless
   `download` is `false`, it
   puts the GIF's bytes, standard padded base64, in the reserved result field
   `_gifData` (a string) beside `tabId`, `action`, `frameCount`, `durationMs`
   and `gifSize`. A recording's GIF never grows past `GIF_EXPORT_MAX_BYTES` =
   **50,000,000 bytes** (the recording stops first, see below); a GIF over it
   would not be sent (`invalid_state`, `data.gifSize`, `data.limit`). The
   fragment layer carries the bytes like any other result (no message size
   limit; the base64 of a GIF at the cap is about 67 MB).
2. The Swift `ToolDispatcher` always removes `_gifData` before a result goes
   to the MCP client — at the top level of every tool result and inside every
   `browser_batch` step result (`persistGifExport`, in `postProcessStep`). On
   a tool other than `gif_creator` it is dropped and nothing is written.
3. For `gif_creator` it decodes the base64 strictly, refuses more than
   `ToolDispatcher.gifExportMaxBytes` (the same 50,000,000, checked from the
   base64 length before decoding; a defensive bound — the extension never
   sends more) and anything not starting `GIF87a` / `GIF89a`, and writes the
   bytes through `SavedOutputStore` under `SavedOutputPolicy.recordings`:
   `~/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/recordings/`,
   written like screenshots (hidden temp file, exclusive rename, `0600` in a
   `0700` directory, never through a symlink, excluded from backups).
4. The file name comes from the call's `filename` parameter (the step's own
   `input` in a batch): a trailing `.gif` (any case) is dropped, every
   character other than a letter, digit, space, `.`, `_` or `-` becomes `_`
   (so no path separator survives), leading dots and surrounding spaces are
   removed, the stem is cut to 200 UTF-8 bytes at a character boundary, and
   `.gif` is added. No `filename` (or nothing left) gives
   `recording-<unix ms>.gif`. A taken name gets `-1`, `-2`, ….
5. The result gets `path` (absolute path of the saved file), `filename` (its
   name) and `gifSize` (the bytes written):

```json
{
  "tabId": 1,
  "action": "export",
  "frameCount": 12,
  "durationMs": 2400,
  "gifSize": 183442,
  "path": "/Users/you/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/recordings/demo.gif",
  "filename": "demo.gif"
}
```

There is no `downloadId`. An export whose GIF a cap ended also carries
`stoppedBy` and `limit`, one of a recording with skipped captures
`skippedFrames`, and one of a recording that could capture nothing for a while
`uncapturedMs` (see "Limits" below). The counts and the duration on
`stop_recording` and `export` mean:

| Field           | Meaning |
|-----------------|---------|
| `frameCount`    | Captures taken into the recording: those added to the GIF and those byte-identical to the capture before (shown by holding it); not skipped or refused ones. It is not the number of images in the file: the encoder writes an unchanged screen as one image, so a still page recorded for 20 s gives about 70 captures and one image. |
| `durationMs`    | How long the GIF plays (the sum of its frame delays, as the encoder wrote them), in ms. It covers the whole recording: from `start_recording` to the stop (`stop_recording`, or the cap that ended it; for `max_gif_bytes`, the time of the refused capture), or, for an `export` of a running recording, to the moment the export was asked for. A frame shown for less than 0.02 s (the shortest GIF delay browsers honour) counts for 0.02 s, so it can exceed that time by a few hundredths of a second: a final frame captured at the stop that changed the page adds 20 ms. With no GIF (nothing captured), the recording's time. |
| `skippedFrames` | Present only when not 0: captures taken but left out because the queue of captures waiting for the encoder was full; each time the frame before stayed on screen longer. |
| `uncapturedMs`  | Present only when not 0: ms of the GIF during which nothing could be captured (the tab was not the active tab of its window, a capture failed or did not answer in time, or a capture could not be read); the GIF shows the frame captured before through them (before the first capture, the first frame). Each such stretch runs from the capture attempt that took nothing to the next capture (or the GIF's end). |

`download: false` returns the same fields without `_gifData` and saves
nothing (the size of a GIF over the cap is still reported). Every export of a
stopped recording hands over the same finished GIF without encoding again, so
a second export, or one with `download: false`, costs no encoding.

**`options.quality` is the recording's.** The encoder starts with
`start_recording`'s `options.quality`, so an `export` cannot change it. An
`export` whose `options.quality` is another quality (after rounding to a whole
number) still succeeds, with the GIF as recorded and a `note`:

```json
{"tabId": 1, "action": "export", "frameCount": 2, "durationMs": 0, "gifSize": 42,
 "note": "options.quality is fixed when the recording starts (start_recording's options); this GIF was encoded at quality 10."}
```

**How the GIF is made** (`src/extension/capture/gif-creator.ts`,
`gif-stream.ts`, `gif-frames.ts`, `gif-encoder.ts`, `gif-worker.ts`,
`tick-worker.ts`, `tick-timer.ts`; the
encoder is the Rust crate `wasm/gif-encoder/`):

- **The GIF is encoded while recording.** `start_recording` starts the
  recording's encoder worker (a broken or missing encoder bundle fails it as
  `not_supported`, see `requires` above). A capture tick checks the tab, calls
  `captureVisibleTab` (a PNG at device resolution) and offers the capture to
  the recording: a capture byte-identical to the last one that went to the
  encoder (the same PNG data, compared length first, then content) is not
  decoded or queued at all, and the frame before it stays on screen; any other
  capture waits, as its PNG bytes, in a queue bounded by
  `MAX_QUEUED_CAPTURE_BYTES` = 100,000,000 bytes (about 50 captures of a
  2056 × 1238 page at 2×) until the worker decodes it and adds it to the
  growing GIF; its bytes are released then. A capture that does not fit in the
  queue (the encoder is behind) is skipped and counted; a capture whose PNG
  header cannot be read is skipped like a capture that failed. A recording's
  memory in the background page is that queue, one capture's PNG data for the
  byte-identical check (dropped once the recording stops or fails), and its
  GIF; the worker's is under Limitations.
- **One recording at a time per tab, and late work never touches the next.**
  Each `start_recording` makes a new recording; its ticks, its stop and an
  export of it act on it alone. A recording stops once, whoever stops it
  (`stop_recording`, a cap, a failure): at once, before any wait, its timer
  is cleared, no tick captures any more and the time it stopped (where its GIF
  ends) is fixed; every
  `stop_recording` that arrives while it stops gets the same result. A
  `stop_recording` during `start_recording`'s setup waits for it, and reports
  `notStarted` when the start failed (a start that fails leaves no recording,
  worker or timer: `export` is then `invalid_state`); a `start_recording`
  during a stop waits for the stop to end, at most 5 s
  (`GIF_BROWSER_WAIT_TIMEOUT_MS`), then starts a new recording. A stop that
  takes longer fails the start with `invalid_state` and starts nothing
  (`gif_creator: the previous recording of this tab is still being finished;
  retry start_recording`, `data.timeoutMs: 5000`). A `clear`, or the tab
  closing or navigating, cancels every start still waiting for a stop of the
  tab, as it cancels one in setup (`invalid_state`, `gif_creator:
  start_recording was canceled by a concurrent clear()/start_recording call`):
  nothing starts that was asked for before the `clear`.
- **Every wait on the browser is bounded.** A tab check, a capture, the
  viewport-size script, turning a capture into bytes, a page-side decode, a
  start's wait for its first frame, and a stop's wait for the capture in
  progress and for its final capture each last at most
  `GIF_BROWSER_WAIT_TIMEOUT_MS` = 5 s. A capture past it takes nothing
  (counted in `uncapturedMs`); a
  tab check at `start_recording` past it fails the start (`internal_error`,
  `data.phase: "check that the tab exists"`, `data.timeoutMs`); a page-side
  decode past it fails the recording (`data.phase: "decode a capture on the
  background page"`). So `stop_recording` always ends, and a
  `start_recording` ends within `GIF_START_MAX_MS` = 35 s (a wait for a stop,
  the tab check and the first frame, 5 s each, and the worker's open, 20 s).
- **Captures never overlap.** A deadline ends the wait, not the browser's
  capture: a recording has at most one capture at a time, and a
  `captureVisibleTab` call Safari has not answered still counts as one, past
  its deadline too. Until it settles, that recording's ticks take no capture
  (like a tick that comes while a capture is in progress: nothing is counted)
  and its `stop_recording` takes no final frame; the time from that capture's
  start counts in `uncapturedMs` once its wait has run out. A capture whose wait ran out
  is discarded whenever it comes: never added or counted, whether the
  recording is running, stopping or stopped, and also when it was the first
  frame of a `start_recording` that already answered (with `frameCount: 0`).
  The rule is per recording: a call Safari never answers holds back only its
  own recording, never a later recording of the tab, so at most one such call
  is left per recording.
- **Limits.** A recording stops by itself at 6,000 frames
  (`max_frames`; ~20 minutes at ~5 captures a second), after 20 minutes
  (`max_duration`), or when the encoder refuses a frame because it would take
  the finished GIF past 50,000,000 bytes (`max_gif_bytes`; the GIF ends at the
  time of that frame). The first two are checked at the start of each tick,
  and `stop_recording` takes no final frame past either. The recording then
  ends like `stop_recording` without its final frame, its GIF is finished,
  and the results of `stop_recording` and `export` name the cap that decided
  where the GIF ends, with two more fields, present only then (a refused
  frame counts over any other cap, also when it was still queued when the
  recording stopped; a fresh `start_recording` forgets it; the second
  `stop_recording`, which is `notStarted`, has neither):

  | Field       | Type   | Meaning |
  |-------------|--------|---------|
  | `stoppedBy` | string | `max_frames`, `max_duration` or `max_gif_bytes`. |
  | `limit`     | number | The cap's value, in the unit of its reason: frames, milliseconds, bytes. |

  ```json
  {"tabId": 1, "action": "stop_recording", "frameCount": 1, "durationMs": 200,
   "stoppedBy": "max_gif_bytes", "limit": 50000000}
  ```

  A recording whose queue skipped captures says how many in `skippedFrames`
  (a number, present only when it is not 0) on `stop_recording` and `export`;
  each time the frame before stayed on screen longer:

  ```json
  {"tabId": 1, "action": "stop_recording", "frameCount": 1, "durationMs": 5000, "skippedFrames": 2}
  ```

  A recording that could capture nothing for part of its time says for how
  long in `uncapturedMs` (present only when it is not 0); the GIF still plays
  for the whole recording, holding the frame before. A 4 s recording whose
  tab was not the active tab of its window from 2.2 s on:

  ```json
  {"tabId": 1, "action": "stop_recording", "frameCount": 11, "durationMs": 4000, "uncapturedMs": 1800}
  ```

  `frameCount`, `durationMs`, `skippedFrames` and `uncapturedMs` are defined
  in the table above.
- **`stop_recording` and `export` wait for the queue.** `stop_recording` stops
  the timer, waits for the capture in progress, takes the final frame, seals
  the recording (a capture still being prepared then is left out and not
  counted), waits until the worker has added every queued capture, finishes
  the GIF (the trailer is written then) and keeps it until `clear`, a new
  `start_recording` of the tab, navigation or tab close; the worker is
  released. An `export` of a recording still running is a snapshot: it hands
  over the GIF of the captures offered before it, once the worker has added
  them, ending (its last frame held) at the moment it was asked for, and its
  `frameCount`, `durationMs`, `skippedFrames` and `uncapturedMs` are those of
  that moment (only a refusal or failure of one of those captures changes
  them); the recording goes on, and later exports include later frames. Two
  exports at once are served one after the other.
- **One size for the whole GIF, at the page's size.** The first capture of a
  recording fixes the GIF's size: the viewport's size in CSS pixels, by the
  same rule as `computer`'s `screenshot`, or, when the viewport's size cannot
  be read or its aspect is not the capture's, the capture's own size. The
  viewport is read for the first capture and again only when a capture's
  pixel size (from its PNG header) differs from the one before it (the window
  was resized or moved to another display), not for every frame. Each frame
  records the size it is drawn at: the GIF's size, or, for a capture of another
  size, the largest size inside the GIF's that keeps its aspect ratio (up or
  down), centred over black: a window resized mid-recording never changes the
  GIF's size or stretches a frame. A change of the page's zoom that leaves the
  capture's pixel size as it was is not noticed; its frames keep the first
  frame's scale.
- **Each capture is decoded in the GIF worker.** The page turns
  the capture's base64 text into its PNG bytes (`Uint8Array.fromBase64`; an
  engine without it, and text it refuses such as percent-escaped padding,
  `fetch`es the data URL) and transfers their buffer to the
  worker with the capture's drawn size. A capture that fills the GIF at
  exactly 1, 2 or 3 times its size on both sides (a 2× display's capture of
  the viewport is 2) goes through the encoder's **capture pass**, one pass in
  WebAssembly, which reads the PNG itself (no PNG library; `fdeflate` inflates
  the image data): the image data are inflated into a small window and each
  row unfiltered from where it was inflated, a row at a time (chunk CRCs and
  the Adler-32 are not verified), each GIF pixel is the mean of its `k × k`
  block per channel, rounded half up (a pixel that is not fully opaque is
  first put over black, `(c × a + 127) / 255`), and each finished row is
  compared with the frame before, so the changed rectangle is known when the
  last row is. The pass keeps the last capture's rows as stored (filter type
  byte first, the inflater's output) for the next: a row stored byte for byte
  as before, whose filter type does not read the row above or whose row above
  was proven the same way (from the first row down), has the pixels it had,
  and a GIF row whose input rows all do is the frame before's, so it is not
  averaged or compared again (its input rows are still unfiltered when a
  later row that is decoded reads them); any other row is decoded as above
  (from the kept rows, the rows above it first when it needs them, no row
  twice). Nothing is
  compared for the first capture, after a capture refused once its header
  was taken (a damaged row, too few rows), after a
  frame the encoder refused or that was decoded elsewhere, or when the
  capture's size or pixel format changed. Before decoding, the
  pass walks the PNG's chunk headers (no chunk's data is read but the
  `IHDR`'s) and decides by which chunks are present: it takes 8-bit RGB or
  RGBA that is not interlaced, animated (`acTL`, `fcTL`, `fdAT`),
  colour-managed (`iCCP`, `cICP`, or `gAMA` or `cHRM` without `sRGB`) or keyed
  transparent (`tRNS`) and has no unknown critical chunk; ancillary chunks
  such as the `eXIf` Safari's captures carry are judged by their type alone,
  never read. It refuses any other PNG, a damaged one (an invalid `IHDR`, a
  `PLTE` that is not the only one, comes after the image data or is not 1 to
  256 entries of 3 bytes, a damaged deflate stream or filter type, too few
  rows), and an incomplete one (a chunk running past the end, `IDAT` chunks
  apart, no zero-length `IEND` last or bytes after it: every cut-short
  capture), and a PNG of more than 100,000,000 bytes (the capture queue's
  bound), without changing the GIF. No output is produced beyond the last row
  and the stream need not finish (surplus rows or zlib output are not
  inflated, bytes after the zlib stream are not checked); a malformed block that
  the inflater examines while filling the last row's output, which depends on
  where the `IDAT` boundaries fall, can still refuse the capture. A
  refused capture is decoded as every other capture is: in one native call (`createImageBitmap`
  with `resizeWidth`, `resizeHeight` and `resizeQuality: "high"`; none when
  the frame is drawn at its own size), drawn centred on a black
  `OffscreenCanvas` of the GIF's size, read back once with `getImageData` and
  given to the encoder in the same thread; every bitmap is closed. The two
  decoders scale differently (a box filter against the browser's
  high-quality resampler), so their pixels differ at sharp edges. A capture
  the pass refuses part-way (a bad filter type in a late row) has had its
  first rows decoded by the pass before the browser decodes it. A capture
  whose bytes are damaged but still inflate gives wrong pixels in its frame
  rather than an error, and a wrong checksum is not noticed (nothing is
  verified); it comes from the browser in the same process a moment before. Which API does the rest of the work is
  decided at run time: the worker's answer to `open` says whether it has
  `createImageBitmap` and `OffscreenCanvas` (else the page decodes each
  capture on a canvas, scaling by repeated halving then a final draw, and
  transfers the pixel buffer; the capture pass is not used) and whether
  `createImageBitmap` honours the resize options (else the worker scales its
  decoded bitmap with the same halving draws). No result says which; when a
  recording is finished, the background page's console logs one line
  (`console.info`) with its captures, how many were decoded (fused decodes
  in the capture pass, the GIF rows the pass skipped as unchanged since the
  capture before in the frames the encoder took (a capture it refused for the
  size limit is a fused decode, with no rows counted), fallback decodes with
  the browser's decoder, and
  how many captures the pass refused, with the first reason), byte-identical
  (not decoded), identical after decoding (folded by the encoder) and
  skipped, the local palettes written (how many in the carried palette, in a
  patched one, in one newly made for their frame), the GIF's bytes and the decode path,
  then where the capture ticks came from (`ticks from the tick worker`, or
  `ticks from the page's own timer (fallback: <category>)`, the category one of
  `unavailable`, `worker-start-failed`, `worker-error`,
  `worker-messageerror`, `worker-silent`) and how many ticks fired, started a
  capture and were passed over. The line is a diagnostic: a failure to write it
  or to read the tick source changes nothing of the recording. No tool result
  carries any of it.
- **Delays are the recorded times.** Times come from a clock that never goes
  backwards (`performance.now()`, and no reading earlier than the one before),
  in ms since the recording started, and are clamped to 20 minutes (the
  duration cap) and, for a capture that finishes while the recording stops, to
  the stop's time. The GIF starts when the recording started: its first frame
  is shown from then, even when it was captured later (the tab was not active
  at first). Each frame is shown from its capture to the capture of the next
  frame that changed something (rounded to hundredths of a second, at least
  0.02 s per frame the encoder is given); the last until the GIF's end: the
  stop (or the cap that ended the recording), or an `export`'s moment for a
  running recording. A stretch with no frames (the tab was not active, a
  capture failed or did not answer, captures were skipped or byte-identical)
  lasts as long in the GIF as it did, so the GIF never ends early, and so does
  a still page however long it lasts: a
  delay past what one GIF frame holds (65,535 hundredths of a second, 655.35 s)
  continues in 1 × 1 fully transparent frames at the top left, each carrying
  the rest of it, and the last of them is never shorter than 0.02 s (65,536 is
  written as 65,534 + 2: browsers show a shorter delay as 0.1 s). The GIF
  loops forever.
- **Palettes, only what changes the picture.** The global 255-colour palette
  is learned with NeuQuant from the first frame (the encoder cannot see later
  ones). Each later frame is written as the rectangle of pixels that changed,
  with the unchanged ones inside it transparent; a frame identical to the one
  before adds its time to that frame instead of being written. Each pixel
  written is matched to the palette colour of least squared RGB error (the
  lowest index among equals). A changed frame may be written in six
  palettes, tried in this order: the global one; the carried one, the last
  local palette a frame was written in; the exact one, when the changed
  pixels hold at most 255 distinct colours: exactly those colours; the
  patched one, the global or the carried palette with the colours it lacks
  put in (below); the learned one, when they hold more: learned by NeuQuant
  from at most 65,536 × `quality` of them, one from each run of consecutive
  changed pixels, at offsets spread evenly from run to run; and the learned
  one patched the same way. A palette is good enough when its mean squared
  error per colour channel over every changed pixel (its true error) is at
  most 36 (an RMS error of 6 levels, `LOCAL_PALETTE_MSE`), and it leaves at
  most 16 changed pixels (`FAR_PIXELS`) far from the colour they are written
  as: a squared RGB error above 12,288 (3 × 64², a distance of about 111,
  `FAR_ERROR`), plainly another colour, not a shade off; a mean alone would
  let a few dozen pixels of a new colour in a large change be drawn in a
  wrong one. Measured on what the encoder wrote before the far test, the most
  such pixels in a frame the mean rule accepted were 7 on a wiki page, 1 on a
  scrolled photo and none on video and text, so photo and video frames keep
  the palettes they had. A patch starts from whichever of the global and the
  carried palette has the least true error of those it could make good
  enough (the squared error of its pixels that are not far, summed, within
  the mean rule's limit for all the changed pixels; its far ones in at most
  64 cells of RGB space, 8 levels a side): the far pixels are grouped by cell
  and, in order of their error, each group's mean colour is put in a free
  entry, or in the entry freed by merging the two entries whose merge costs
  least (Ward's criterion, weighted by the changed pixels each serves: at
  first those it is the nearest colour of in the frame; a group's far pixels
  then leave those entries for the colour that takes them, and a merged entry
  serves the pixels of both; an entry that serves no changed pixel costs
  nothing), while the group's error pays for it; a frame that would need
  more than 16 colours added is a new scene, and a palette is learned
  instead. A frame written in any but the global palette carries it as its
  own local colour table, with
  the same transparent index (unused entries repeat its first colour), and an
  exact, patched or learned one becomes the carried palette once its frame is
  written. So a colour that appears only later (a dialog, a new page, a
  scroll into a photo, a small badge) is drawn in colours of its own, a
  scroll is written in the palette its first frame was given, patched when a
  colour it lacks comes into view, without learning another; a later frame of
  more than 255 colours is approximated, like the first. Which palette is
  matched first is predicted from a sample of the changed pixels (all of them
  up to 16,384, `DECISION_SAMPLES`; else one from each run, at an offset
  hashed from the run's number): the global or the carried one if good
  enough on the sample, else the exact one, else the one a patch looks able
  to fix, else the learned one if good enough there, else the one of least
  error there. The matching pass tallies the true error and the far pixels
  over every changed pixel; when the palette tried is not good enough, each
  other one in the order is tried (a patched or exact one matched at once,
  any other summed only until it shows it can neither be good enough, nor
  beat the best so far, nor be patched), one good enough is written at once,
  and when none is, the one of least true error is written. Guarantee: a
  later frame is written in a palette that is good enough whenever one of
  the six (those there are for it) is, else in the one of least true error;
  so every frame after the first meets the mean rule with at most 16 changed
  pixels farther than 111 from the colour they show unless no palette tried
  can, and a change of at most 255 colours is written exactly unless the
  global or the carried palette is good enough already. A feature of more
  than 16 pixels that far from every colour of the palettes is drawn in a
  wrong colour only where neither a patch (its colours in too many cells,
  more than 16 to add, or not worth an entry in a palette whose every entry
  serves many pixels) nor learning keeps it; one of 16 pixels or fewer may
  be. The
  encoder keeps the colour the GIF shows at every pixel: when more
  than a fifth of the sample would be written as the colour already shown
  there (on video, about half its changed pixels), every pixel of the frame
  that would is written transparent instead, the frame's rectangle shrinks to
  the pixels left, and the picture is the same (such frames are about a
  quarter smaller); a frame left with nothing to write adds its time to the
  frame before, as an identical one does.
- **`options.quality`** (1–30, default 10, from `start_recording`) is
  NeuQuant's sampling factor: a palette is learned from one pixel in
  `quality`, so 1 is the most faithful palette and the slowest, 30 the
  fastest.
- The encoder runs in a dedicated Worker (`gif-worker.js`, started with
  `runtime.getURL` and listed in `web_accessible_resources`) that holds the
  WebAssembly module embedded in its bundle as base64 at build time; no
  `.wasm` file ships. The manifest's extension-page policy allows
  `'wasm-unsafe-eval'` (compiling WebAssembly, nothing else). One worker
  serves one recording, from `start_recording` until the recording is
  finished, cleared or its tab closes; captures are fed to it one at a time,
  in capture order. A failure to start it, or a module missing from or not
  WebAssembly in the bundle, is `not_supported` with
  `requires: "gif_encoder_bundle"` from `start_recording`. A failure while
  recording (the worker fails, even while it waits for the next frame with no
  request in flight, a capture cannot be decoded, or the encoder cannot have
  the memory a frame or the GIF needs, even with the capture pass's kept rows
  let go: its message says so) stops the recording at
  once and releases the worker; the next `stop_recording` and every `export`
  then fail with `internal_error` naming what was being done (`data.phase`,
  e.g. `decode and add a frame`, or `wait for the next frame`). Releasing the
  worker on purpose (`clear`, a new recording) is not a failure. A failure
  during `start_recording`'s setup fails the start. Each request to the worker
  (start, adding a frame, finish) waits at most 20 s for its reply; a worker
  that stays silent fails the recording the same way (`data.phase`,
  `data.timeoutMs`) and is terminated. The limit is per request, so the
  length of a recording never reaches it.
- **Captures are paced by a tick worker.** A timer on the background page
  itself fires about 100 ms late in Safari unless another event wakes the page
  first, so a 200 ms interval would tick about every 300 ms (about 3.4 captures
  a second, not 5); a message from a Worker wakes the page at once. Each
  recording starts a dedicated Worker of its own, `tick-worker.js` (started with
  `runtime.getURL` and listed in `web_accessible_resources`), that posts a tick
  message every 200 ms (`CAPTURE_INTERVAL_MS`), and the page starts a capture on
  each one. The worker keeps a schedule of deadlines (start + n × 200 ms on its
  own clock): after each tick it reads its clock, and that reading picks the
  next deadline the clock has not reached and the wait for it, so a late tick
  does not shift the ones after it, and a deadline already passed when the
  worker is ready to wait for it is skipped, not ticked late. Ticks have no
  minimum spacing: after a late tick the next deadline still comes on time, so
  two ticks can be less than 200 ms apart. The page takes a message as a tick
  only when its deadline number is a positive whole number greater than the
  last one it took. The rest of the pacing is the same as for any timer: one
  capture at a time, a tick that comes while one is outstanding takes none,
  the caps and the stop are checked at each tick. The worker is terminated
  whenever the recording's timer is cleared (stop, a cap, a failure, `clear`,
  the tab's closing), and a tick that arrives after is ignored. It is never
  needed: a page that cannot start it, a worker that raises an `error` or
  `messageerror` event before or during the recording, or a worker whose
  ticks do not reach the page for 5 intervals (1 s) after its start or its
  last tick and then for one interval more (a grace period for ticks already
  queued behind the page's own timer, as after a stretch in which the page
  could not run), leaves the recording ticking from the page's own timer from
  that moment, and no tool result, schema or wire shape tells the difference
  (the finished-recording log line above does).
- **`stop_recording` and `export` wait up to 5 minutes for their reply**
  (`ToolDispatcher.gifDrainTimeout`, not the 30 s of every other call),
  because they first wait for the queued captures. A full queue (about 50
  captures of a 2056 × 1238 page) drains in about 15 s: the encoder takes up
  to about 110 ms a capture at quality 10 and 140 ms at quality 1 (measured
  for a 2056 × 1238 page scrolling in new colours, the costliest case: every
  frame changes everywhere and gets its own palette; 8 ms for an unchanged
  frame), and the worker's decode was not measured on Safari. The limit allows
  twenty times that. **`start_recording` waits up to 50 s**
  (`ToolDispatcher.gifStartTimeout`): the extension's 35 s at most
  (`GIF_START_MAX_MS`, above), the background page's wait of up to 5 s for its
  state to be restored before it runs any tool, and 10 s for the hops. Every
  other `gif_creator` action waits the usual 30 s. A `browser_batch` step
  waits as long as the same call alone.
- The module needs WebAssembly SIMD (Safari 16.4 and later).

**No frames.** `export` with no frames to encode fails with `invalid_state`
(`data.frameCount: 0`): `gif_creator: export has no frames to encode —
start_recording and capture at least one frame first (frames are captured only
while the tab is the active tab of its window). Frames are also lost when
Safari unloads the extension's background page after a while idle: export soon
after stop_recording.`

**Retention:** 24 hours, at most 20 files and 250 MB in the directory
(oldest deleted first, after each save); not tied to the MCP session. As with
every saved file, no prune removes a file of a call that has not returned, and
the worker's startup sweep removes leftover hidden temp files.

**Error policy:** a GIF that cannot be saved (malformed `_gifData`, over the
cap, not a GIF, a write failure, or the file removed before the call returned)
fails a top-level call with `internal_error`, message `gif_creator: could not
save the GIF: <reason>` (or `gif_creator: the saved file was removed before
the call returned: <path>`); the result has no `path`. In a `browser_batch`
the step keeps its result without `path` / `filename` and gets that message as
`saveError`; the batch goes on.

**Frames:** each frame is captured only while the tab is the active tab of its
window, checked with `tabs.get` just before and just after `captureVisibleTab`
(which captures whatever tab is active in the window); a frame failing either
check is skipped. The two checks cannot see the window switch to another tab
and back between them: a capture taken in that moment holds the other tab's
pixels. The recorder never activates the tab. A tab moved to another window
is captured there.

## Result data: inline image limit

An MCP reply cannot be split, and a client closes the connection on a reply
that is too large (a screenshot of an incompressible page can be tens of
megabytes). So one reply carries at most
`ToolDispatcher.maxInlineImageBytes` = **5,000,000 decoded image bytes**
inline, summed over the whole reply: a top-level call, or every step of a
`browser_batch`. The budget covers every result that
`MCPServer.buildContentBlocks` would lift into an image block — a top-level
`dataUrl` of the form `data:image/<type>;base64,<data>` (`InlineImage`, the one
parser of that field). Today that is the `computer` `screenshot` and `zoom`
results; no other tool returns one. Sizes are the decoded byte counts computed
from the base64 length.

The rule, applied by `ToolDispatcher.postProcess` to the results in step order:

- An image whose size is at most what is left of the budget (5,000,000 minus
  the bytes of the images already sent inline in this reply; an image that
  exactly fills it fits) is sent inline, unchanged, and uses up its size.
  `path` is present only if `save_to_disk` was requested.
- Any other image — including one larger than the whole budget by itself —
  is saved to `screenshots/` by the same save as `save_to_disk` (same naming,
  retention and protection; see above), **whether or not `save_to_disk` was
  requested**, and its `dataUrl` is removed, so no image block is sent and no
  image data appears in any text block. Its result gets `path` (the saved
  file) and `imageNote: "Image exceeded the inline size limit and was saved to
  path, a temporary file."`. It uses none of the budget, so a later, smaller image in the same
  batch is still sent inline if it fits what is left.
- If that save fails (or the file is removed before the call returns), the
  result gets `saveError` (the same messages as above) and an `imageNote`
  saying the image exceeded the inline size limit and could not be saved. The
  image is never sent inline as a fallback, and the call does not fail.

Only PNG images can be saved (the `screenshots/` policy keeps `.png` files
only); an over-limit image of another type gets `saveError` (`dataUrl has
unexpected format …`). Files saved this way belong to the call's
`SavedOutputStore.CallScope` like every other file of the call, so no prune
removes them before the call returns and a returned `path` always names an
existing file.

The budget lives in the dispatcher's post-processing, not in
`buildContentBlocks`, because moving an image needs the save, which needs the
call's scope; `buildContentBlocks` then lifts whatever `dataUrl` is left,
unchanged. The saved file is named after the screenshot's `imageId`.

## Result data: inline result limit

MCP clients refuse a tool reply of more than about 25,000 tokens, so every
reply carries at most `ToolDispatcher.maxInlineTextBytes` = **50,000 bytes of
result text in total**: the UTF-8 bytes of the reply's JSON exactly as
`MCPServer` encodes it into the reply's text block(s) (`MCPServer.jsonData`,
the one reply encoder) — the result's own fields together with the
dispatcher's [activity report](#result-data-console-and-request-activity) and
[page diff](#result-data-page-diff) — without an image `dataUrl` that the
lifter moves into an image block (images have their own budget; see
[Result data: inline image limit](#result-data-inline-image-limit)). The limit
applies to all 15 tools, to single calls and `browser_batch` steps alike, and
to native-bridge results too: every successful result goes through
`ToolDispatcher.postProcess`. Tool errors are bounded separately (see
**Errors** below). `INLINE_RESULT_MAX_BYTES` in `src/shared/full-output.ts`
mirrors the constant for the extension, which uses it only to decide when to
attach the side channel below; `tests/contract/inline-limits-parity.test.ts`
fails if the two (or the two copies of `FULL_OUTPUT_MAX`) differ.

A result that fits beside the call's activity report and page diff (what
they leave of the 50,000 bytes; see below) is sent byte for byte unchanged.
A result that does not is not sent, not even in part: it is saved to a file,
and the reply carries in its place only the **retained fields** of the result
plus the fields below. The one exception: before filing, the dispatcher costs that
stand-in with a worst-case `fullOutputPath` (the store's directory and the
longest name a save can get) and no file; a result that costs no more than
its stand-in is sent unchanged, since filing it would save nothing, and no
file is written. In practice that is only a small `browser_batch` step that
does not fit what is left of the budget (a result over the whole limit on
its own would need hundreds of short top-level fields).

The limit is on the final reply text, the dispatcher's own fields included.
The [activity report](#result-data-console-and-request-activity) and the
[page diff](#result-data-page-diff) are reserved before the result is
fitted (the diff at the cheaper of its two forms: inline, or a saved copy's
fields with a worst-case path), so the result is fitted into what they leave,
and the diff then always has room for one of its forms. That one exception
above is the only way a reply's text can run past 50,000 bytes. So a result
that fits the limit on its own, such as a `javascript_tool` value the
extension did not file, can still be filed by the app when the report and
the diff take room. For example, a `javascript_tool` call that changes
nothing has the `pageDiff` `(no changes when the call returned)`, 49 bytes
with its key (`,"pageDiff":"…"`); its result `{"result":"…","method":"eval"}`
is a string value's characters plus 29 bytes, so with no activity report a
value of up to 49,922 ASCII characters stays inline and one of 49,923 is
filed.

| Field                 | Type    | Meaning |
|-----------------------|---------|---------|
| `fullOutputPath`      | string  | Absolute path of the file. |
| `fullOutputBytes`     | number  | Size of the file in bytes. |
| `fullOutputTruncated` | boolean | `true` when the saved content itself was cut at 5,000,000 (see [Size cap](#result-data-inline-result-limit) below). |
| `fullOutputNote`      | string  | `The result exceeded the inline size limit and was saved to fullOutputPath, a temporary file.`, followed for `get_page_text` and `javascript_tool` by advice on acting on the file (see the per-tool notes below). `read_page` has its own wording for the first sentence (`ToolDispatcher.readPageSaved` / `readPageUnsaved`, which hold for every reason a tree is filed) followed by its own advice. In a `browser_batch` only the first over-limit result of each tool carries that advice; later ones of the same tool get the short sentence alone (`ToolDispatcher.OverLimitNotes`). |

The retained fields are every top-level field of the result whose value is
`null`, a boolean, a number, or a string of at most 256 UTF-8 bytes
(`ToolDispatcher.retainedStringMaxBytes`), except reserved `_` fields; plus,
whatever their size, the dispatcher's own fields (`path`, `imageNote`,
`saveError`, `fullOutput*`, `pageDiff*`) and an image `dataUrl` the image
budget already admitted (`pageDiff` is added after the result is fitted; see
[Result data: page diff](#result-data-page-diff)). Arrays, objects and longer strings are dropped: `url`, `title`,
`tabId`, `truncated`, `chars`, `method` or `total` survive; `root`, `text`,
`requests` or `messages` do not. A result that is not an object keeps nothing.

**What is saved.** If the result carried the `_fullOutput` side channel
(below) — `read_page`'s tree, `get_page_text`'s text, `javascript_tool`'s
value — that is the file, saved once; nothing else of the result is saved.
Otherwise the result's own JSON (as it would have been sent, without its
inline image) is saved as `.json`. A saved `read_page` tree keeps its
`refId`s, and they are valid refs (see [`ref_id` namespace](#ref_id-namespace)).

**Save failure.** If the file cannot be written, the result gets its retained
fields, `saveError` (`<tool>: could not save the result: <reason>`) and a
`fullOutputNote` saying the result exceeded the inline size limit and could
not be saved, so it is not in this reply, with advice on requesting less
(only on the first such result of each tool in a batch; later ones get the
note's first sentence alone). `read_page` has its own wording for both notes
(`ToolDispatcher.readPageSaved` / `readPageUnsaved`, below). The content is never
sent inline as a fallback, and the call does not fail. A file removed before
the call returns (its session ended, or something outside the connector
removed it) is reported the same way, with `saveError` `<tool>: the saved
file was removed before the call returned: <path>`.

**Errors.** A tool error carries no result to file, so its size is bounded
instead, in one place (`ToolDispatcher.boundedErrorText` /
`boundedErrorData`, `maxErrorTextBytes` = 4,000): the message is cut at a
code-point boundary so that it, with its `…[cut: N more bytes]` marker, is at
most 4,000 UTF-8 bytes; `data` whose JSON is over 4,000 bytes becomes a
string, its JSON text cut the same way so that the string's own JSON (its
escapes and the marker included) is at most 4,000 bytes. This applies to
a top-level error (`[code] message` text and `_meta.data`, built by
`MCPServer.toolErrorResult`; the JSON-RPC `-32603` internal-error message
too) and to a `browser_batch` error or stop entry's `error.message` and
`error.data`.

**`read_page`.** The page is walked once (same `ref_id` root, `depth` and
`filter`), with refs, up to 5,000,000 characters of tree JSON. Each node is
`{ refId, tagName, role, name, value?, attributes, state?, children }`; every
attribute value, every source of `name` (`aria-label`, `placeholder`, `alt`,
`title`) and the `value` is cut to 2,000 characters with a visible
`…[cut: N more chars]` marker (a `data:` URI in `src` or a huge `<textarea>`
can otherwise run to megabytes), so one oversized field never forces a file
by itself. A `name` is the first of `aria-label`, `aria-labelledby`,
`placeholder` (inputs and textareas), `alt` and `title` that yields text; with
none, it is the element's text. A control or other interactive element (a
link, button, form field, `option`, `label`, `summary`, `details`, an ARIA
widget role, or any element with an `onclick` handler or a `tabindex`) is
named by the text of its whole subtree, since its label often sits in a child
`<span>`. Any other element whose children are walked is named by its own
text only: its direct child text nodes, in order, each child element between
them being a word break (`<p>foo<b>bar</b>baz</p>` names the `<p>` "foo baz").
The text inside a child element is that child's own `name` (the walk emits
every element), so no text repeats at every level of the tree: a changed
word changes the `name` of the node that carries it, and of each control
ancestor whose first 80 characters of subtree text include it. An element
whose children are not all walked (the `depth` limit, or a size, ref or time
budget that stopped the walk there) is named by the text of its whole
subtree instead, so the text below it is not lost. An element whose
children are walked, with no label and no own text, has the `name` `""`. Every `name` has each run of
whitespace collapsed to one space and is trimmed. A `name` from
`aria-labelledby` is collected boundedly (at most 32 ids) and ends
`…[cut: more chars]`, with no count, when it was cut or ids were left unread;
the text fallback for a `name` stays 80 characters plus `…` and is collected
boundedly (at most 1,000 nodes and 10,000 scanned characters per name, a
skipped child element counting as a node). With `depth` or a budget
cutting the walk, the text of the elements it did not reach is in the tree
only as the first 80 characters in the `name` of the element it stopped at.
The walk stops after 3 seconds on the page's clock and
keeps what it collected. The extension serialises the tree, cutting at node
boundaries to 5,000,000 characters so it stays valid JSON
(`serializeTreeWithinBudget` in `src/extension/dom/full-output.ts`), and
then:

- **Inline**, when the walk was not stopped early and nothing was cut, the tree's JSON is at most `max_chars`
  characters (default 50,000, at most 5,000,000) and the whole result's JSON is at most 50,000 UTF-8 bytes: the
  result is `{ root, truncated: false, chars, url, title }`, `chars` being
  the JavaScript string length of the tree's JSON.
- **File**, otherwise: the result has **no `root`**; it is
  `{ truncated: true, chars, url, title }` with the whole tree (refs
  included) in `_fullOutput` (`ext: "json"`, `truncated: true` when the walk
  or the serialisation stopped early), and `chars` is the length of that
  JSON. This is also the form of a walk stopped by the 3-second limit: no
  `root`, `truncated: true`, the collected tree in the file, and
  `fullOutputTruncated: true`. The file is always valid JSON of at most
  5,000,000 characters (cut at node boundaries, never as plain text); the
  app's own re-cap of the same size is a defensive bound that extension
  output never reaches. The app saves it and adds the four file fields;
  `fullOutputNote` is `ToolDispatcher.readPageSaved` (*The accessibility tree
  is not in this reply; it was saved to fullOutputPath, a temporary file.*, true whatever made
  the tree go to a file, including a `browser_batch` step that fits the
  limit but not what is left of the reply budget) followed, on the first over-limit `read_page` result of a
  reply, by the advice (`ToolDispatcher.overLimitSavedGuidance`): *Its refIds
  are valid: pass one as `ref` or `ref_id`. For a smaller tree, call `find`,
  or `read_page` with `ref_id`, a smaller `depth`, or `filter:
  "interactive"`.* Later `read_page` steps of the same `browser_batch` get
  `readPageSaved` alone. The refs in the file are ordinary refs: use them
  with any ref-taking tool, or call `read_page` with `ref_id` or
  `filter: "interactive"` for a smaller part of the page inline. If the file
  cannot be written, or `_fullOutput` is malformed, the result has `saveError`
  and `fullOutputNote` is `ToolDispatcher.readPageUnsaved` (*The accessibility
  tree could not be saved (see saveError), so it is not in this reply.*) followed, on the first such
  result of a reply, by the smaller-tree advice alone.
- **No tree**: a walk with nothing to report, or one stopped before its first
  node, is inline as `{ root: null, truncated, chars: 4, url, title }`, with
  `truncated: true` when it was stopped; no file is saved.

**`state`** is the element's live state, read from its properties (a ticked
checkbox is `checked: true` whether or not it has a `checked` attribute), so
two reads of a page show what an action changed. A node has it only when it
has at least one key; every key is written only as follows, and the object
counts toward `max_chars` and the walk's size budget like any other field
(`src/extension/dom/element-state.ts`).

| Key | Written |
|-----|---------|
| `checked` | Always, as a boolean, for `<input>` checkbox and radio. `indeterminate: true` only when set. |
| `disabled`, `readonly`, `required` | `true` when the element matches `:disabled` (so a control inside `<fieldset disabled>` has it), or its `readOnly` / `required` property is true. |
| `selectedText`, `multiple` | `<select>`: the selected option's text (a string, absent when nothing is selected), or an array of the selected texts with `multiple: true` for a multiple select. Each text is cut like every other field (2,000 characters). |
| `invalid`, `validationMessage` | `invalid: true` and the cut message, for an `<input>`, `<select>` or `<textarea>` that takes part in validation (`willValidate`) and fails it. |
| `contenteditable` | `true` on an editing host: the element's own `contenteditable` attribute is present and is neither `false` nor `inherit`. |
| `aria-expanded`, `aria-selected`, `aria-checked`, `aria-pressed`, `aria-current`, `aria-disabled`, `aria-invalid`, `aria-busy`, `aria-haspopup`, `aria-modal` | The attribute's string value, as it is (cut at 2,000 characters), when the attribute is present, so `"aria-expanded": "false"` is reported. The keys keep the `aria-` prefix, which keeps them apart from `disabled`, `checked` and `invalid`. |
| `focused` | `true` on the focused element: `document.activeElement`, or the focused element inside an open shadow root when the active element is its host. Never `<body>` or `<html>`. |
| `open` | Always, as a boolean, for `<details>` and `<dialog>`. |
| `inert` | `true` when the element's own `inert` property is true. |
| `hidden` | `true` when `el.checkVisibility({ visibilityProperty: true })` is false: the element is not rendered (`display: none`, own or inherited, so every descendant of such an element has it; the `hidden` attribute; a closed `<dialog>`), is `visibility: hidden` or `collapse`, or is the content of a closed `<details>` (its `<summary>` is not). An element with `display: contents` (no box of its own) has it only when its parent has it, by the same rule. Hidden elements stay in the tree. `opacity: 0`, off-screen position, zero size, `aria-hidden`, `inert` and being covered by another element do not set it. No key when the element has no `checkVisibility` method. |
| `scroll` | `{ x, y, scrollWidth, scrollHeight, clientWidth, clientHeight }`, whole pixels. Always on the page root (the `<body>` node: from `document.scrollingElement`), and on any scrollable region: content larger than its box in an axis whose computed `overflow` is `auto`, `scroll` or `overlay`. A walk rooted (`ref_id`) at another element has no page scroll. |

The walk also stops (marked truncated) before it would issue more than
106,484 new ref numbers in one call (see "Allocation is serialised" under
[`ref_id` namespace](#ref_id-namespace)); the 5,000,000-character budget
stops it first.

A standalone `read_page` result is therefore never over the limit. In a
`browser_batch`, a `read_page` step that fits the limit but not what is left
of the batch budget can still be filed by the app like any other step: the
tree from `_fullOutput` when it had one, otherwise its own JSON, refs kept.

**`get_page_text`.** The page-world function returns the visible text cut at
5,000,000 UTF-8 bytes on a code-point boundary. When the result's JSON would
be over the limit the extension sends no `text`: the result is
`{ url, title, truncated: true }` with the text in `_fullOutput`, saved as
`.txt`; `url` and `title` are kept whatever their length, since that result
fits the limit. Its note says to act on something found there by calling
`find` with its text, or `read_page` to get element refs. In a
`browser_batch`, such a step that does not fit what is left of the budget
keeps `url` and `title` only when each is at most 256 bytes, and a step whose
whole result (text included) fits the limit but not what is left is saved as
that result's JSON (`.json`, the text in its `text` field), like any other
tool's.

**`javascript_tool`.** The value is first serialised in the page world
(`serializeValue`): arrays and objects are cut to their first 50 items or
keys, and a cut is marked (an array over 50 items ends with a last item
`"[Truncated: N more items]"`; an object over 50 keys gets an extra last key
`"[Truncated]": "N more keys"`, or `"[Truncated 2]"`, `"[Truncated 3]"`, …
when a kept key already has that name, so no real key is overwritten),
values nested deeper than 6 levels become
`"[Truncated]"`, cycles
`"[Circular]"`, functions `"[Function: name]"`, bigints `"<n>n"`; dates,
regexps and errors become strings or `{name, message}`. That serialised value
is what is returned inline and what any file holds. The extension's limit applies to the
result actually sent, `{"result":<value>,"method":<method>}` (27 bytes more
than the value's JSON for `eval`, 35 for `csp_fallback`): the page world
returns a value whose own JSON is at most the limit (a cheap transfer guard),
and the handler then checks the wrapped result with `exceedsInlineLimit` and,
if it is over, turns it into the over-limit shape itself. A result at most the
limit is returned by the extension unchanged; the app still files it (as its
result's JSON, `.json`) when it does not fit what the call's
[activity report](#result-data-console-and-request-activity) and
[page diff](#result-data-page-diff) leave of the 50,000 bytes. A page
expression that throws is not a tool error: the result is
`{ "error": { "name", "message" }, "method" }`, and the activity report goes
beside it like any result's. Over it, both execution paths
(`method: "eval"` and `method: "csp_fallback"`) return no part of the value:

```json
{ "result": { "_truncated": true, "originalSize": 22000002 }, "method": "eval" }
```

plus the four file fields. `originalSize` is the size in bytes of the value's
JSON. The file holds the serialised value: a string result as plain text
(`.txt`) rather than a JSON-escaped copy, any other value as its JSON
(`.json`) — or as `.txt` when the 5,000,000-byte cap cuts it, because a cut
JSON text is no longer JSON. Its note says to read the file for the value, or
re-run with an expression that returns only the part needed. In a
`browser_batch`, a step whose result fits the limit but not what is left of
the budget is saved as its result's JSON instead (`.json`,
`{"result":…,"method":…}`). The value crosses no size-limited hop on the way
to the file: the `csp_fallback` path's `CustomEvent` is dispatched and handled
in the page's main world (no structured clone), and both paths return the
file content (at most 5,000,000 bytes) as the `executeScript` return value. A
value whose JSON cannot be produced at all (`JSON.stringify` throws) still
returns `{ _truncated: true, reason: "stringify-failed" }` with no file.

The page world builds its result from own properties only (`full` is always
an own property of its internal result, and its limits are read with
`Object.getOwnPropertyDescriptor`), so a page that sets
`Object.prototype.full` or `Object.prototype.fullMaxBytes` cannot inject a
side channel; and the handler forwards `full` as `_fullOutput` only beside
the `_truncated` sentinel, never beside an inline value.

**Every other tool** (`read_network_requests` with bodies,
`read_console_messages`, `find`, `tabs_context`, …): the result's JSON is the
file.

**`browser_batch`: one budget per reply, in step order.** The batch's own
fields are charged first: the JSON of the batch result with `results` emptied
(for example `{"results":[],"stoppedAt":3}`). Then each entry, in order,
costs its JSON (`{"ok":true,"name":…,"result":…}`, the result without its
inline image) plus the bytes of `,"step":<index>` (8 + the index's digits). An
entry with a `result` that costs at most what is left is sent unchanged and
uses that much. Otherwise (`ToolDispatcher.fitText`):

- the entry its filed stand-in would make is costed first, with a worst-case
  `fullOutputPath` and nothing saved;
- if the entry costs no more than that stand-in, it is sent unchanged and no
  file is written (filing it would save nothing);
- otherwise its result is filed exactly as above.

Either way what is sent is charged without admission (so a later, smaller
step can still be sent inline): per step, the smaller of the entry and its
worst-case stand-in, except a stand-in whose `saveError` is longer than the
path it replaces. Entries without a `result` (error and stop entries, bounded
as in **Errors** above) are always sent as they are and charged.

**The batch reply ceiling.** The budget can be overrun only by text that must
be sent whatever its size (the charges above made after it ran out, the error
or stop entry, the batch's own fields), and that overrun grows with the
number of steps. So after every step is processed and every file confirmed,
the dispatcher measures the reply text the batch would make, exactly
(`MCPServer.replyTextBytes`: the text blocks of `buildContentBlocks`'s own
layout, image data not copied). Over `ToolDispatcher.maxBatchReplyTextBytes`
= the limit + `batchCeilingMarginBytes` = **58,000 bytes**, the whole batch is
saved to one file (`ToolDispatcher.fileWholeBatch`): the batch JSON
(`{"results":[…],"stoppedAt":…}`) with every entry as it would have been
sent — filed steps as their stand-ins, so the paths of the files already
saved for single steps are in it and those files stay valid — step results
without image data (`read_page` trees keep their refs), and
`"inlineImage": true` on each entry whose image is still sent. It is saved as
`<mcpUuid>-browser_batch-<unix-ms>.json` through the same store and call scope.
The reply's text is then one block holding only the batch's own fields
(`stoppedAt` when the batch stopped), `steps` (the number of entries),
`inlineImages` (how many images follow), the four file fields and
`fullOutputNote` (`ToolDispatcher.batchSavedNote`: *The batch reply exceeded
the inline size limit and was saved to fullOutputPath, a temporary file, as
JSON: …*, then that files saved for single steps remain valid and their paths
are in it, and that the images after the text are those of the entries marked
`inlineImage: true`, in step order). If that file cannot be
written, the text holds `saveError` and `batchUnsavedNote` instead of the file
fields. The images the image budget admitted are still sent, as image blocks
right after that text block, in step order (they are already within their
own 5,000,000-byte budget; dropping them would lose them, since they were
not saved).

**Exact accounting and worst case.** With one or more images the batch is
laid out one text block per step (see
[MCP content blocks for a batch with images](#mcp-content-blocks-for-a-batch-with-images)):
each block is exactly the charged entry cost, and the trailing block of batch
fields is 13 bytes (`"results":[],`) smaller than the charged batch fields
(and absent when the batch has no other fields).
Without images it is one block: the charged batch fields, the entries, and one
comma between entries, each comma under-running its charged
`,"step":<index>` (at least 9 bytes). So the reply's text never exceeds what
was charged, plus a `saveError` and note substituted when a saved file
vanishes before the call returns — and the ceiling check measures the actual
text, those included. Worst case, therefore:

- a single (non-batch) call: the limit (50,000 bytes), or the stand-in of a
  result over it (its retained fields, a path and a note);
- a `browser_batch`: **58,000 bytes** of text. A batch saved whole sends far
  less: its stand-in is 126 bytes of JSON syntax and key names (113 without
  `stoppedAt`) + the 359-byte note + the path + the digits of
  `fullOutputBytes`, `inlineImages`, `steps` and `stoppedAt` — under 1,600
  bytes even for a `PATH_MAX` path; with `saveError` it holds the 156-byte
  unsaved note and the error message (which names at most a couple of paths)
  instead of the note and file fields.

**Where and how long:** `~/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/page-reads/`
(the directory kept the name it had when it held page reads only), named
`<mcpUuid>-<tool>-<unix-ms>.json` or `.txt` (a step without a tool name is
`result`; a taken name gets a `-N` suffix; never anything derived from the
page), written `0600` in a `0700` directory and excluded from backups
(`SavedOutputPolicy.pageReads`). Files are deleted:

1. when the MCP session that wrote them ends (worker session teardown, or exit
   of the `--mcp-stdio` process). The store records the session as ended under
   the same lock its writes take, so a tool call still in flight then saves
   nothing (its result has no file fields);
2. by pruning on every write, oldest first: older than 1 hour (any
   session's), beyond 50 files of the writing session (the count cap counts
   and removes only that session's own files, so one session's many saves —
   a 55-step batch, a busy agent — never push out another session's unread
   files), or beyond 100 MB in total across all sessions. Pruning never
   deletes a file of a tool call that has not returned yet (the file just
   written, earlier files of the same call — a `browser_batch` is one call —
   and files of other calls in flight); those count against the caps, so one
   call can exceed them. Once a call has returned, a later save of the same
   session can remove its file by count, and any session's by age or total
   size, before the session ends. The
   files are written like screenshots (hidden temp file, then an exclusive
   rename; see above), and pruning also removes leftover hidden temp files
   older than 1 hour;
3. by a sweep when the worker starts, which deletes every file modified before
   that worker's start time unless its `<mcpUuid>-` prefix names a session
   this worker has admitted (`WorkerSessionManager.hasAdmittedSession`), so
   it never deletes a file of a session of this worker, even if the clock
   stepped back or the sweep runs late. What it deletes belongs to sessions of
   earlier processes (crashed, killed, or exited on a stdout fault). The same
   sweep deletes every hidden temp file (`.saving-…`) modified before that
   worker's start, which holds the full text of a save that a crash or kill
   cut off between write and rename.

**The side channel.** The extension carries the content to save to the app
in one reserved result field, `_fullOutput: { content: string, ext: "json" | "txt",
truncated: boolean }` (`FullOutput` in `src/shared/full-output.ts`):
`read_page` attaches it, in place of `root`, whenever its tree does not go
inline (over `max_chars` or the limit); `get_page_text` and `javascript_tool`
only when over the limit, in place of their content. The Swift `ToolDispatcher` always removes
`_fullOutput` before a result goes to the MCP client — at the top level of
every tool result and inside every `browser_batch` step result — writes
`content` through `SavedOutputStore`, and adds the four fields above. A
`_fullOutput` on a tool other than those three is removed and nothing is
written. A malformed one (not an object, `content` not a string, `ext` not
`json` / `txt`) is removed and nothing is written, and since the content is
only in the side channel, the result gets `saveError`
(`<tool>: could not save the result: the extension sent a malformed
_fullOutput field`) and the could-not-be-saved note, never an
empty-looking success. The wire envelope is unchanged; results are opaque
to it.

**Size cap.** One plain constant, `FULL_OUTPUT_MAX` = 5,000,000
(`src/shared/full-output.ts`), whatever else is in the response and
however many results a `browser_batch` holds — every filed result gets its
own file. The extension applies it, and the app re-applies it to every
`_fullOutput` it saves (`ToolDispatcher.fullOutputMax`, in the same units:
UTF-16 code units for `read_page`, UTF-8 bytes otherwise; cut at a code-point
boundary, a cut JSON content saved as `.txt`, `fullOutputTruncated: true`) as
a defensive bound, so a forged side channel cannot make the app write more;
content from the extension is already within it and is never cut by the app:

- `get_page_text` and `javascript_tool`: the file holds at most 5,000,000
  bytes of UTF-8, cut at a code-point boundary (never inside a multi-byte
  sequence or a surrogate pair).
- `read_page`: the file holds at most 5,000,000 characters (JavaScript string
  length) of JSON. A longer tree is cut in document order and the open brackets
  are closed, so the file is always valid JSON. The file is UTF-8, so its size
  in bytes (`fullOutputBytes`) can exceed its character count, up to three
  bytes per character: every name cut at 80 characters ends in `…` (U+2026,
  three bytes), so a capped tree of plain-ASCII text is still a little over
  5,000,000 bytes.
- A result saved as its own JSON is saved whole (it already arrived whole
  from the extension; `fullOutputTruncated: false`).

Content longer than the cap is cut and reported with `fullOutputTruncated:
true`.

## Result data: page diff

After every call that acts on a page, the reply carries `pageDiff`: a line
diff of the tab's whole element tree, at full depth, read right before the
call and right after it returns. The calls that act on a page
(`ToolDispatcher.pageDiffComputerActions` / `pageDiffTools`):

- `computer` with `left_click`, `right_click`, `double_click`,
  `triple_click`, `left_click_drag`, `hover`, `scroll`, `scroll_to`, `type`,
  `key` or `wait`;
- `form_input`, `javascript_tool`, `resize_window`;
- `browser_batch` with at least one such step that can run (see below).

Every other call (`computer` `screenshot` / `zoom`, `find`, `read_page`,
`get_page_text`, `tabs_*`, the console and network reads, `navigate` and
`gif_creator`) makes no snapshot hop and has no `pageDiff`.

**What a diff shows.** Every call takes its own two snapshots, nothing is
carried over from an earlier call, and the "after" read is sent as soon as
the action returns: there is no wait. So the diff shows exactly what had
changed in the page when it was read right after the call. An effect that
lands later (a navigation, a network response, a timer, an animation) is not
in it, and `(no changes when the call returned)` does not mean the action did nothing: a following
`wait` (which returns its own diff, of what changed during the wait) or
`read_page` shows it. To see what a sequence of actions did as one diff, put
them in one `browser_batch`.

**Flow.** The app runs it (`ToolDispatcher.runWithPageDiff`,
`app/ClaudeSafariConnector/PageDiffDispatch.swift`), around the single-tool
path or the batch loop, so native CGEvent actions and extension actions are
covered alike:

1. "before" snapshot: one hop per tab;
2. the action (or every step of the batch);
3. "after" snapshot: one hop per tab whose "before" succeeded, with `_since`
   set to the "before" hash;
4. the diff (`PageDiff`, `app/ClaudeSafariConnector/PageDiff.swift`).

That is two round trips per acting call, two per distinct `tabId` among a
batch's acting steps, and none otherwise (apart from the cursor-only hops of
[console and request activity](#result-data-console-and-request-activity),
e.g. for `navigate`). A batch gets one diff, from before
its first step to after its last (a batch that stops at a failing step
included). The diff of one tab is its text alone, with no heading, whatever
the call, a batch included (a batch whose other acting tab was left out, or
whose acting steps name one tab, is one tab's diff); when it covers more than
one tab, each tab's section, a skip note included, follows a `tab <id>:` line,
one per tab, in the order the tabs were first acted on.

A batch has no `pageDiff` when none of its steps acts on a page, when it
names an unknown tool (it fails before any step runs), when every acting
step comes at or after the first step whose arguments fail their check (the
batch stops there, so they never run; only the tabs of acting steps before
that step are read), or when every acting tab's "before" hop finds no such
tab: such a tab (one created inside the batch) is left out of the diff.

No snapshot is taken when sending a request would first have to launch
Safari (the same check, `ToolDispatcher.needsColdLaunchPreCheck`, that
decides the cold-launch wait: the mailbox is listening and Safari is not
running); `pageDiff` is then `[diff skipped: Safari was not running, so the
page was not read]`.

Each phase is timed and logged on one line (os_log subsystem
`com.rungie.claude-in-safari`, category `PageDiff`: `before`, `action`,
`after`, `diff` in ms, plus `changed` and `lines`).

**The `_snapshot` hop.** `read_page` with the internal sentinels
`_snapshot: true` and, on the "after" hop, `_since: <hash>`; the app sends
only `tabId` with them. Like every `_`-prefixed argument they are stripped
from client arguments and batch steps (`MCPServer.sanitizeMCPArguments`).
The extension first probes the tab for its existence and URL (the same
pre-check as every `read_page` and `find`, see "No page" under
[`ref_id` namespace](#ref_id-namespace): a missing tab is `tab_not_found` and
a tab that reports no URL is `invalid_state` with `data.reason: "no_page"`,
both before anything is injected and with the ref mark not raised), then walks the whole page as an
allocation like any `read_page` (`RefHwm.allocate`, the same reserve, so the
lines carry valid refs), with `filter: "all"` and the deepest depth the
handler allows (100). Inside the same allocation turn, right after the walk,
it reads the tab's `status` and `url` through the same probe, so `tabUrl` is
never older than the document walked; a tab that closed during the walk is
`tab_not_found` too (the walk's counter is still folded into the mark). It
returns:

| Field        | Type    | Meaning |
|--------------|---------|---------|
| `lines`      | string  | The tree, one node per line (`printTreeLines`, `src/extension/dom/tree-lines.ts`): two spaces per level of depth, then `JSON.stringify` of the node without `children`, keys in the tree's order, and the keys of every nested object (`attributes`, `state`, `state.scroll`) in a canonical order whatever order Safari returned them in (see below). Lines are joined by `\n`; `JSON.stringify` escapes every line break inside a value. At most `FULL_OUTPUT_MAX` (5,000,000) characters, cut on a line boundary. Absent when `unchanged`. |
| `unchanged`  | `true`  | Only when `_since` equals the new `hash`: the page has not changed, and `lines` is not sent. |
| `lineCount`  | number  | Lines in the printout. |
| `truncated`  | boolean | The walk or the printout stopped early: over 5,000,000 characters of tree, the walk's 3 s time limit, or the walk's ref reserve (`maxRefs`: no new ref number above the mark plus the reserve). |
| `url`, `title` | string | The walked document's. |
| `documentId` | number  | The document's `performance.timeOrigin`: a navigation or reload makes a new one; a page restored by back/forward keeps its own. |
| `hash`       | string  | Hex SHA-256 of `lines` (computed only in the extension). |
| `loading`    | boolean | The tab's `status` was `loading` when read, right after the walk. |
| `tabUrl`     | string  | The tab's own `url` from that read (`""` when the tab reports none). |

**Timing of a hop.** The app waits at most 8 s for a snapshot hop's response
(`ToolDispatcher.snapshotTimeout`, instead of the 30 s request timeout). The
hop goes through the ordinary send path, so when its first `dispatchMessage`
fails (the extension cannot be reached although Safari runs), it first goes
through the same launch-and-retry path as any request: up to 15 s waiting for
the background page's startup hello, then up to three sends about 150 ms
apart, each followed by up to 0.5 s of waiting for a hello; the 8 s response
timeout runs from before the first send, so such a hop ends when that path
ends (up to about 17 s). In the extension, the snapshot's allocation turn has
its own limits (`SNAPSHOT_LIMITS` in `src/extension/dom/handlers.ts`, mirrored
by `SNAPSHOT_TURN_BUDGET_MS` = 8 s): its injected walk is waited for at most
5 s, and a turn that waited for earlier `find` / `read_page` turns so long
that the walk could not end within 8 s of the turn being queued fails at once
without running (`internal_error`, marked numbering nothing, so the mark is
not raised), and the "before" or "after" read is reported skipped. The write
of the mark after a walk (normally milliseconds, bounded at 4 s) is not
counted in those 8 s. A walk whose `executeScript` rejects raises the mark by
the reserve, like any allocating call: a rejection does not show reliably
whether the page ran the walk.

**`pageDiff` values.**

| Value | When |
|-------|------|
| `[diff — 25% changed]` then the hunks | The page changed. The percentage is `round(100 × (removed + added) / (before lines + after lines))`; a change that rounds to 0 is `<1%`. Each hunk line is `- ` (removed), `+ ` (added) or two spaces (unchanged) followed by the snapshot line; two unchanged lines surround each change, hunks whose context meets are merged, and hunks are separated by `---` lines. |
| `(no changes when the call returned)` | Nothing had changed between the two reads. |
| `[diff — 87% changed; 412,031 bytes; saved to pageDiffPath, a temporary file]` | The diff did not fit the reply (see **Size**). `[diff — 1,203 bytes; saved to pageDiffPath, a temporary file]` for saved sections with no changed line (several tabs' notes). |
| `[diff skipped: <reason>]` | No diff. Reasons: `the action loaded a new page: <url> — <title>` (the documents' ids differ); `the action started loading a new page: <url>` (same document, and a navigation is under way: the tab's `loading` is false in the "before" snapshot and true in the "after" one, or the "after" snapshot's `tabUrl` is non-empty and differs from its `url` while the "before" snapshot's did not (its `tabUrl` was empty or equal to its `url`); a page whose `tabUrl` and `url` already differ in the "before" snapshot, e.g. because Safari writes the two differently, is diffed as usual, as is a same-document URL change such as `history.pushState` or a `location.hash` change, where the two agree; `<url>` is the "after" `tabUrl`, or its `url` when `tabUrl` is empty); `the tab was closed` (the "after" hop found no tab); `the tab reports no URL (a new tab, or a site the extension has no access to)` (the "before" hop's `invalid_state` / `no_page` refusal: the tab reports no URL, which Safari does for a new tab and for a real page of a site the extension has no website access to; then there is no "after" hop) or `the tab reports no URL after the action (a new tab, or a site the extension has no access to)` (the same refusal on the "after" hop); `could not read the page before the action (<code>)` (then there is no "after" hop; any other failure); `could not read the page after the action (<code>)`; `Safari was not running, so the page was not read`; or a diff over the limit that could not be saved. URLs and titles are each cut to 256 bytes. |

A same-document URL change (`history.pushState`: the tab and the document
agree on the new URL) is diffed normally. A tab that was already loading at
the "before" read is diffed unless its URL and the document's disagree.

When a snapshot is truncated, both are compared only up to line N, the
earlier cut, and the header adds `; tree truncated — changes past line N not
shown`; an unchanged truncated page is `(no changes when the call returned;
tree truncated — changes past line N not shown)`. Lines near the cut can show as removed or
added only because they moved across it. The comparison interns lines to
integers, trims the common prefix and suffix, and compares the middle with
Myers' greedy O((N+M)·D) algorithm (`MyersDiff`), which finds a shortest edit
script whatever the page size, so a few scattered changes on a page of tens of
thousands of lines are an exact small diff. The cost is bounded by the amount
of difference D (removed plus added lines), not by the size of the page: when D
is over 2,000 (`MyersDiff.maxEditDistance`; at most about 8 MB of trace and
tens of milliseconds, measured at 100,000 lines per side) the middle is
reported as all removed then all added. A middle that has lines on one side
only is exact at any size.

**Key order.** Safari returns the keys of an `executeScript` result's nested
objects in no fixed order (a different one on each call), so the extension
prints them in one canonical order, and two snapshots of an unchanged page are
the same text and the same `hash`. The top-level keys of a node are always
`refId`, `tagName`, `role`, `name`, `value`?, `attributes`, `state`? (the node
is rebuilt in that order by `nodeFields`). `attributes` keys follow
`ATTRIBUTE_KEYS` (`id`, `name`, `type`, `href`, `src`, `placeholder`, `value`,
`aria-label`, `role`, `alt`, `title`); `state` keys follow `STATE_KEY_ORDER`
(`src/extension/dom/element-state.ts`: form state, the `aria-*` states,
`focused`, `open`, `inert`, `hidden`, `scroll`); `scroll` keys are `x`, `y`,
`scrollWidth`, `scrollHeight`, `clientWidth`, `clientHeight`. A key not in
these lists is printed after them, sorted; so is every key of any other
object nested in a value, at any depth (an array keeps its order). The saved
full-output tree (`serializeTreeWithinBudget`) uses the same order. The
inline `root` is not part of this: the app re-encodes it for the client in
its own key order.

**Failures.** The diff never turns a successful action into a failure. An
action that throws returns its error with no "after" snapshot hop and no
diff, its `data` carrying the [console and request
activity](#result-data-console-and-request-activity) report when there is
one; cancellation propagates with no diff.

**Size.** Before the result is fitted ([Result data: inline result
limit](#result-data-inline-result-limit)), the diff's room is reserved in the
same 50,000-byte text budget (`ToolDispatcher.pageDiffReserve`): the cheaper
of its inline form and what a saved copy would add (the summary, a worst-case
`pageDiffPath` and `pageDiffBytes`). After the result is fitted the
reservation is given back and `pageDiff` goes into what is left
(`ToolDispatcher.attachPageDiff`), whatever its form (hunks, `(no changes
when the call returned)`, a skip note, several tabs' sections): inline when
it fits, and for a batch only if the reply then stays within the 58,000-byte
batch ceiling; inline also when it is no larger than a saved copy's fields
(saving it would save nothing; the reservation was then this form, so it
fits), in practice a single skip note or `(no changes when the call
returned)`. Otherwise it is saved as `.txt` through the `.pageDiffs` store,
and `pageDiff` becomes the one-line summary with `pageDiffPath` (absolute
path) and `pageDiffBytes` (UTF-8 bytes) added, which fit what is left because
the reservation was their worst case. A diff that cannot be saved becomes a
skip note naming why, the reason cut to what is left. Whatever is sent is
charged to the budget, and the reply's text stays within 50,000 bytes. For a batch
this happens before the batch reply ceiling is checked, so the ceiling counts
the `pageDiff` fields; a batch then over the ceiling is saved whole and its
stand-in keeps them. `pageDiff`, `pageDiffPath` and `pageDiffBytes` are
dispatcher fields, kept when the result itself is filed.

Saved diffs are temporary files with their own folder and caps
(`SavedOutputPolicy.pageDiffs`):
`~/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/page-diffs/`,
named `<mcpUuid>-pageDiff-<ms>.txt`, `0600`, excluded from backups. Like
`page-reads/` files they are deleted when the session ends, after 1 hour, and
by the worker's startup sweep; each session keeps at most 20 of them and the
folder at most 50 MB (oldest first; a call's own files are protected until it
returns). They are counted apart from `page-reads/`, so saving diffs never
removes a `read_page` / `get_page_text` file or any other filed result.

## Result data: console and request activity

Beside `pageDiff`, a call that acts on a page (the calls listed under
[Result data: page diff](#result-data-page-diff)) and `navigate` (which has
no `pageDiff`) report what the extension recorded for the tab while they
ran:

- `consoleMessages`: console entries of level `warn` or `error` (uncaught
  exceptions and unhandled rejections are `error` entries);
- `failedRequests`: page `fetch` / XHR requests answered with a status of 400
  or more, or that failed with no response (network error, CORS refusal,
  timeout). A request the page aborted (`AbortError`: `AbortController.abort()`
  on a fetch, `abort()` on an XHR) is not a failure; a fetch aborted with a
  reason of the page's own rejects with that reason and is counted. Nor is a
  request its page's unloading cancelled (a link followed, a reload or a
  `navigate` cancels the old document's pending requests): such a request's
  `error` is re-recorded as `AbortError: the page was unloading: <its own
  error>`, which `read_network_requests` also shows. Only a request that
  ended with no response is re-recorded: an XHR that ended by `error` with
  status 0, or a fetch that failed with no response. A request that timed out
  by its own timer (an XHR `timeout`, a `TimeoutError` such as from
  `AbortSignal.timeout`) and one the page aborted keep their own error, and a
  timeout is reported.

  **How a cancelled request is told apart.** Safari (measured in 27.2) fails
  the old page's pending requests when the navigation starts (a fetch rejects
  `TypeError: Load failed`, an XHR fires `error` with status 0, the same as a
  network failure) and hides the page only when the new page commits: a
  trusted `pagehide` 1 to 26 ms later, or as long after as the new page's
  server takes to answer. A same-site navigation fires `beforeunload` about
  1 ms before the failure; a cross-site one fires none. So when the request
  fails nothing yet says why, and the decision is made when the page is
  hidden, never from the error's text. The content script (in its isolated
  world, where a page cannot forge `isTrusted` or wrap the listener) sends
  the background a notice on each trusted `pagehide` fired at the window (the
  at-target phase; Safari fires it with the document as `target`), and the
  background re-records every request of that tab that ended with no
  response in the 3 s (`UNLOAD_CANCEL_WINDOW_MS`) up to the notice
  (`BufferStore.markUnloadCancelled`), by the times the entries carry (the
  request's start plus its duration, on the same clock); one whose entry
  arrives after the notice is re-recorded as it is received, and one that
  ended after the notice (a page shown since, or the next page) is not
  touched. A synthetic `pagehide` dispatched by page script, or one seen
  from a descendant, changes nothing, and a page script cannot send the
  notice (the trampoline relays only captured entries, and a message from
  the page world has no sender tab).

  What this cannot tell apart:

  - a request that really failed with no response (a network error, a CORS
    refusal, a fetch a page wrapper made throw synchronously) in the 3 s
    before its page was hidden is re-recorded as cancelled, so it is not
    reported;
  - a request cancelled by a navigation whose new page commits more than 3 s
    later is reported as failed;
  - a report read between the failure and the `pagehide` includes the
    cancelled request: an acting call whose "after" read comes before the old
    page is hidden (a click on a link with no `wait` after it, when the new
    page is slow to answer);
  - a navigation that does not replace the page (a download, a `204`
    answer) fires no `pagehide`, so any request it cancelled is reported.

Each field appears only when it has an entry; with nothing to report there
is no field. A tab's value is `{entries, total?, note?}`: `entries` are the
first 10 recorded, oldest first (the ones closest to what the action set off;
later ones are often its consequences); with more, `total` is how many were
recorded and `note` says `first 10 shown; use read_console_messages for the
rest` (or `read_network_requests`). A console entry is `{level, text}`: its
arguments joined by spaces (strings as they are, anything else as JSON); a
request is `{method, url, status}` or `{method, url, error}`. `text`, `url`
and `error` are cut at 300 characters, `…` marking a cut (the app cuts them
further when an entry's encoded size is over its bound; see **Size**). The
buffers hold no
source location for a console call (a capture stack only, which
`read_console_messages` returns); an uncaught error's text includes its stack,
whose first frame is where it was thrown.

**Shape.** It depends on the kind of call, never on how many tabs were read.
A single acting call or `navigate` has the one tab's value as the field:

```json
{"applied": true, "pageDiff": "…",
 "consoleMessages": {"entries": [
   {"level": "error", "text": "Uncaught TypeError: cart.total is not a function"},
   {"level": "warn", "text": "deprecated API"}]}}
```

A `browser_batch` always has, for each kind, a list of the tab values with
`tabId` on every item, only for the tabs that have that kind, whether the
batch read one tab or twenty. Here over tabs 12 and 15, the first with more
than 10 console entries:

```json
{"results": […], "pageDiff": "tab 12:\n…\ntab 15:\n…",
 "consoleMessages": [{"tabId": 12, "entries": [/* 10 */], "total": 14,
   "note": "first 10 shown; use read_console_messages for the rest"}],
 "failedRequests": [{"tabId": 15, "entries": [
   {"method": "GET", "url": "https://example.com/api/cart", "status": 404}]}]}
```

`pageDiff` has its own rule, unchanged: the diff of one tab is its text alone,
with no heading, in a batch too; when the diff covers more than one tab, each
tab's section, a skip note included, follows a `tab <id>:` line (as in the
`pageDiff` above).

**The interval.** The extension numbers every entry as its background page
receives it (`BufferStore.position` / `arrivalOf`); the cursor is that count
plus an id of the background-page instance. A console entry is received when
it is logged; a request when it completes (the shim records it then), so a
request reported is one that completed in the interval, wherever it started.
Every snapshot hop returns the cursor (`activityCursor`) at its end, also in
the `data` of a hop that failed or was refused (`no_page`), so a tab with no
URL (a new tab before `navigate`) still has one; the "after" hop sends the
"before" cursor back as `_activitySince` and returns the report for the
entries received after it, up to the hop's own end. There is no wait: an
entry received after the "after" hop is not reported (the next call's report,
or `read_*`, has it). For an acting call this costs no hop: the cursor and
report ride the snapshot hops. A tab with no "after" snapshot hop (its "before"
snapshot failed but returned a cursor) and a tab `navigate` loads get a
cursor-only hop before and after the call instead: `read_page` with
`_activity: true` (and `_activitySince`), which only probes that the tab
exists (`tab_not_found` otherwise), injects nothing and numbers no ref.
`_activity` and `_activitySince` are stripped from client arguments like
every `_` argument. A `browser_batch` gets one report, from before its first
step to after its last, per tab (its acting steps' tabs and its `navigate`
steps' tabs), in the shape above. No hop is sent when it would cold-launch
Safari, so then there is no report.

**The interval is per tab, not per MCP session.** The report is what the
tab's buffers received between the two reads, whoever caused it: another MCP
session (or the user, or the page itself) acting on the same tab in the
interval shows up in this call's report, and a call can be given entries its
own action did not cause. Each session's report covers its own interval; two
sessions acting on one tab at the same time both report what happened.

**A failed call.** A call whose action fails with a tool error (a single
call that throws, such as a `form_input` on a stale ref, or a `navigate` to
a URL the extension refuses) still gets its report, in the error's `data`,
under the same field names and shapes (`consoleMessages` / `failedRequests`,
the single-tab form): the call's tabs that have a cursor each get a
cursor-only hop right after the failure (no tree walk and no diff, so a
failed call has none of the page's snapshots). Those hops are diagnostic:
each is sent at most once and never launches Safari (when Safari is not
running nothing is sent; a send that fails is not retried and no startup
hello re-sends it), and all of them together get at most 3 s
(`ToolDispatcher.failureActivityDeadline`); a hop still running then is
abandoned. After a failure that says Safari or the channel to it is gone or
stuck (`browser_unavailable`, `mailbox_timeout`, such as a `navigate` that
times out) no hop is sent at all, so such an error has no report. The report
is fitted to what `maxErrorTextBytes` (4,000) leaves after the error's own
data, so the bound on error `data` never turns it into text. When no entry
fits, a kind still appears as `entries: []` with `total` and `note`, if that
fits; when not even that fits, or the data is not an object, there is no
report. A failing or abandoned hop never replaces the original error, and the
error's code, message and `requires` are always its own (the error reaches
the client as it would without the report, minus the report); cancellation
still propagates. An error that had no `data` slot gets one. A
`javascript_tool` whose page expression throws does not fail: its result is
`{ error: { name, message }, method }`, and the report goes beside it, as for
any result. A failed step of a `browser_batch` is not a failed call: the
batch returns its stop entry, and its one report covers the batch up to the
failure, like the diff.

**Edge cases.** The buffers outlive navigation, so a page the action loaded
is reported (the diff is skipped, the report is not). A tab closed by the
action reports nothing (its buffers are dropped). A tab whose "before" hop
got no cursor (a timeout, a tab created inside a batch) reports nothing.
Entries evicted from a full buffer (1,000 console, 2,000 network entries per
tab) or removed by `read_*` with `clear: true` between the two hops are not
reported; entries restored from storage after a background-page restart are
never reported, and a cursor from before such a restart counts every entry
received since. Reading changes nothing: the entries stay in the buffers for
`read_console_messages` / `read_network_requests`, which are unchanged.

**Size.** The fields are bounded by construction, measured as the bytes they
take in the reply (the JSON as the one encoder writes it, escapes and
non-ASCII included, with the field names):

- **Per entry**, at most 600 bytes (`ToolDispatcher.maxActivityEntryBytes`):
  an entry over it has its longest strings (`text`, `url`, `error`) cut, on a
  character boundary, to the most that fits, `…` marking a cut.
- **Per reply**, over every tab and both kinds, at most 8,000 bytes
  (`ToolDispatcher.maxActivityBytes`). The complete report is sent when it
  fits. Otherwise each kind of each tab starts from its cheapest form (no
  entries with `total` and `note`, or the fewest entries that cost no more,
  such as one short entry that needs neither), and entries are added one at a
  time in rounds (in tab order, console before requests); a kind that shows
  fewer than were recorded says so with `total` (how many were recorded) and
  `note` (`first N shown; use read_console_messages for the rest`, or `none
  shown; use …`). When the tabs are so many that even those cheapest forms do
  not fit, the last tabs' items of that kind are replaced by one summary item:
  `entries` empty, `tabId` of the first of those tabs, `total` the sum of
  theirs, and `note` `none shown for this tab and N more; use … for each`. A
  report that fits nothing (an error's `data` with no room even for that) is
  left out.

The fields are measured and reserved in the reply's text budget before the
result is fitted (`ToolDispatcher.postProcess`), so the result is fitted into
what is left of the 50,000 bytes and the reply stays within them: a result
that no longer fits is filed as usual and the fields stay inline beside the
file fields. The `pageDiff` is reserved beside them (see [Result data: page
diff](#result-data-page-diff)), so it too fits what is left. They are dispatcher
fields: a filed result, and a batch saved whole (whose stand-in is at most the
8,000 bytes plus its own fields, however many tabs the batch read), keep
them. The data is what `read_console_messages` and `read_network_requests`
already return for the tab, cut shorter.

## Known information leaks

The connector's design balances information density to the model against
the principle of least surprise for page authors. The following surfaces
expose page-internal observable state to the model and are documented here
so they are not mistaken for accidental:

| Surface                              | What leaks                                                                                                                             | Severity | Notes |
|--------------------------------------|----------------------------------------------------------------------------------------------------------------------------------------|----------|-------|
| `computer.*click*.result.defaults`   | Whether page handlers called `preventDefault()` on each step of a synthetic click sequence.                                            | Low      | Functionally equivalent to the model running `el.addEventListener('click', e => console.log(e.defaultPrevented))` itself via `javascript_tool`; the field just surfaces it without an explicit eval. |
| `read_console_messages`              | Page-emitted `console.log/info/warn/error/debug` after the content script attaches; also uncaught exceptions (`window` `'error'` event) and unhandled promise rejections (`'unhandledrejection'`) surfaced as `level: 'error'` entries (Chrome `onlyErrors` parity). | Low      | Documented in the README's Limitations as part of the drain's contract; pages already know `console.*` is observable from devtools. |
| `read_network_requests`              | Page-initiated `fetch` / `XHR` URL, status, headers, and (truncated) body.                                                             | Low      | Browser-initiated requests (image/CSS/nav, `<link rel=preload\|prefetch>`), `WebSocket`, `EventSource`, and `navigator.sendBeacon` are not exposed; documented limitation. **Safari divergence:** the capture buffer persists across navigation, including cross-domain navigation. Entries from before a nav remain readable until `clear: true` is passed or the tab is closed. The Chrome connector auto-clears on cross-domain navigation; this connector does not — agents benefit from seeing pre-navigation network state. `limit: N` returns the **N most recent** requests (tail of the buffer), not the oldest. |
| `read_page` / `find` ref registry | The connector keeps its element refs in `__csc_ref_registry__v3` (a `WeakMap` element → number plus a `Map` number → `WeakRef`, with the methods that number and look up elements) on the **ISOLATED** content-script world's `globalThis` — NOT the page's `window`. The page cannot read, enumerate, or write to this registry; pre-plant attacks (page writing the global, or replacing its methods, before `installRefRegistry` runs) and post-tamper attacks (writing to `idToRef`, observing `counter`) are impossible because the ISOLATED world has a completely separate global scope from the page. The DOM is never modified (no attributes stamped). **Cross-world bridge:** because the registry lives in ISOLATED, every ref-consuming injected helper (`form_input`, `computer.left_click`/`right_click`/`double_click`/`triple_click`/`hover` with `ref:`, `scroll_to`, plus `_resolveOnly` for the HID fast-path) runs in `world: 'ISOLATED'`. Synthetic DOM events dispatched from ISOLATED reach the page's listeners normally because both worlds share the same live DOM. The background stores only ONE number for all tabs (the ref mark, the highest number ever issued), `csc:refhwm:v1` in `storage.local`, never element data. | None | A new document (top-frame navigation) has a fresh ISOLATED `globalThis` and so a fresh registry, which continues numbering above the ref mark: an old ref is `ref_stale`, never another element. Back/forward is the exception: when Safari restores a page from its back/forward cache, the old document returns with its registry, and its refs resolve again, to the same elements. An SPA route change (`history.pushState`) keeps the document, so refs to elements still in it keep working. See [`ref_id` namespace](#ref_id-namespace), `src/shared/refs.ts` and `src/extension/dom/ref-hwm.ts`. |
| Saved over-limit results (every tool) | Any tool result over the 50,000-byte inline result limit is written to `Caches/page-reads/` in the app's sandbox container instead of being sent: a page's tree or text (up to 5,000,000 bytes of text or 5,000,000 characters of tree JSON), a script's value (up to 5,000,000 bytes), and any other result as its JSON — network requests with their headers and bodies, console output and tab lists. A `pageDiff` over what is left of the limit (lines of the page tree) is written to `Caches/page-diffs/` (1 hour / 20 files per session / 50 MB in all, otherwise handled the same way). The tree of a `read_page` that does not go inline (over `max_chars` or the limit) is written there too, with its element refs. So that content sits on disk outside the conversation. | Low | The content is what the tool already read or the script already returned; only its persistence is new. The client gets the path so it can open the file. Files are `0600`, excluded from backups, named from the session id and tool only, and deleted at session end, by pruning (1 hour / 50 files per session / 100 MB in all; any session's save can prune another's older file by age or total size, but never one of a call that has not returned), or by the worker's startup sweep. A `browser_batch` whose reply would exceed 58,000 bytes of text is saved whole there too. See [Result data: inline result limit](#result-data-inline-result-limit). |
| `computer` screenshot files over the inline image limit | A `screenshot` / `zoom` image that does not fit the reply's 5,000,000-byte inline image budget is written to `Caches/screenshots/` in the app's sandbox container even though the client did not pass `save_to_disk`, so pixels of the tab sit on disk outside the conversation. | Low | The image is what the tool already captured; it is saved instead of being sent, and the client gets the path. Same handling as `save_to_disk` files: `0600`, excluded from backups, named from the `imageId`, pruned at 24 h / 100 files (never while the call that wrote it is in flight). See [Result data: inline image limit](#result-data-inline-image-limit). |
| `gif_creator` export files | An `export` GIF (the recorded tab's visible pixels over the recording) is written to `Caches/recordings/` in the app's sandbox container and outlives the MCP session, so pixels of the tab sit on disk outside the conversation for up to 24 hours. | Low | Safari has no browser download channel, so the file is the export. Frames are only of the recorded tab while it is the active tab of its window. `0600`, excluded from backups, named from the caller's sanitized `filename`, pruned at 24 h / 20 files / 250 MB. See [Result data: `gif_creator` export](#result-data-gif_creator-export). |
| `tabs_context` returns ALL open tabs | URLs and titles of every tab in the current Safari profile, including tabs unrelated to the model's session. | Medium | Intentional UX win over Chrome's tab-group scoping; the model gains visibility into the user's full browsing context rather than only connector-managed tabs. Mitigation: the user closes sensitive tabs before invoking the connector. Also surfaced in the README's tool-status table (`tabs_context` row) so callers know to expect cross-tab visibility. |

If a future surface adds a higher-severity leak (e.g. cross-origin DOM
exfiltration, credential surfacing) it must be added here and reviewed
before landing.

The user-facing privacy policy that complements this technical table —
covering retention, third parties, and user controls — lives at
[`docs/PRIVACY.md`](PRIVACY.md).

## Limitations

The wire protocol carries enough information to drive every tool, but the
underlying browser APIs have known gaps. Tools surface these gaps as
graceful failures or partial results rather than wire-level errors.

| Limitation                                          | Affected tools                                          | Behavior |
|-----------------------------------------------------|---------------------------------------------------------|----------|
| **Very large responses cost one native round-trip per 512 KiB** | Any tool with a multi-MB result (big `read_page` / `get_page_text` / `javascript_tool`, `computer` screenshots, `gif_creator` `export`; in a `browser_batch` each step is its own response) | No message size limit applies (see [Fragment layer](#fragment-layer)), but the extension sends a response's fragments one at a time, each acked by the appex before the next, so a 20 MiB response is ~40 sequential `port.postMessage` → appex → mailbox round-trips. If one fragment cannot be delivered the call fails at once with an `internal_error` naming the cause, rather than at the 30 s request timeout; if the native port dropped, that error response goes out right after the extension reconnects. Responses over the 256 MiB safety ceiling are refused the same way, and an MCP result over it (worker → shim) fails only that request with a JSON-RPC error. The MCP reply to the client carries at most 5,000,000 decoded bytes of images and 50,000 bytes of result text inline; larger images and results are saved to disk and returned as a path and a note (see [Result data: inline image limit](#result-data-inline-image-limit) and [Result data: inline result limit](#result-data-inline-result-limit)), so transport of a multi-MB result from the extension still costs these round-trips even when it does not go into the reply. A large *request* (a long `javascript_tool` text) sent while Safari is cold-launching has not been verified on device; see [Sending](#sending). |
| **SPA route changes keep refs** | `read_page`, `find`, `computer` (any `ref`-based action), `form_input` | A ref names an element, not a page view. Single-page applications that route via `history.pushState` / `replaceState` keep the document, so a ref to an element that survived the route change still works, and a ref to an element the app removed is `ref_stale` (with `data.reason`). Nothing needs to detect the route change. Call `read_page` / `find` to see what the new view contains. See the [`ref_id` namespace section](#ref_id-namespace) and ["Ref-resolution errors"](#ref-resolution-errors). |
| **Browser-initiated network requests invisible**    | `read_network_requests`                                 | Safari Web Extensions don't expose Chrome's `chrome.webRequest` (and there's no `chrome.debugger`-equivalent); the network drain works by monkey-patching page-world `fetch` and `XMLHttpRequest` (see `src/extension/shims/network.ts`). The following are **NOT** intercepted and never surface in `read_network_requests`: `WebSocket` connections (no events, no frames); `EventSource` (Server-Sent Events / `text/event-stream` streams); `navigator.sendBeacon` (Beacon API used for analytics on unload); background-initiated requests (the document HTML itself, image/CSS/font loads, `<script src>`, `<link rel=preload\|prefetch>`, prefetch hints, service-worker-initiated requests, navigation requests). Any tool that needs visibility into these surfaces would require a permission Safari Web Extensions don't grant. See README's Limitations section. |
| **`read_network_requests` buffer persists across navigation; `limit` returns newest** | `read_network_requests` | **Safari divergence from Chrome connector.** The per-tab network capture buffer is **not** cleared on navigation, including cross-domain navigation. Entries from before a navigate remain readable until the caller passes `clear: true` or the tab closes. The Chrome connector auto-clears on cross-domain navigation; this connector intentionally does not, since agents typically benefit from seeing pre-navigation requests alongside post-navigation ones. `limit: N` returns the **N most recent** requests (the tail of the FIFO buffer — equivalent to `slice(-N)`), not the N oldest. To get the oldest N entries, drain without a limit and slice client-side. |
| **`read_network_requests` saturation on ad-heavy sites** | `read_network_requests` | Pages that issue dozens of tracker/analytics requests per page-load can saturate both the per-tab buffer (`maxNetworkBufferPerTab`, default 2000) and the per-call `limit` (default 250). Mitigations baked in: (1) the FIFO buffer cap is 2000, which extends the visible window; (2) the default per-call `limit` is 250 (upstream: 100); (3) `read_network_requests` accepts an `excludeHosts: string[]` param to drop noisy hosts at filter time (BEFORE the limit slice) so the visible budget is spent on requests the caller actually wants. Entries are case-insensitive literal hostnames (`"foo.com"`) or left-anchored wildcards (`"*.foo.com"`). Match cost is bounded by `MAX_EXCLUDE_HOSTS = 64` entries of ≤253 chars each. Composes with `urlPattern` (intersection — both must allow the entry through). |
| **`read_network_requests` entry `captureError`**    | `read_network_requests`                                 | Optional string on a returned entry, **additive to the upstream entry shape** (absent on the normal path). It means the fetch shim skipped or failed an observation of that request; the page's request, result, error and timing were NOT affected, but fields the skipped stage would have filled may be missing or partial. It is distinct from `error`, which is the request's own failure (network error / abort). **`error` text:** built without running page code: `name: message`, where `message` is an own data string property (or a native `DOMException`'s message) and `name` is an own data property or a data property a few prototypes up; a string rejection reason is used as is; capped at 256 characters; any other reason is the literal `<non-error rejection>`. **Format:** `<stage>: <reason>`, multiple items joined with `; `, capped at 256 characters (whole items only). Both parts come from a fixed vocabulary and never contain page text (no error messages, header values, URLs or bodies). **Stages:** `request-meta` (URL / method / `init` members), `request-headers`, `request-body`, `response` (the value the page's `fetch` returned), `response-headers`, `response-body`, `dispatch` (the full entry could not be posted; the entry that arrived is a slim retry without headers or bodies), `capture` (an internal failure). **Reasons:** `threw`, `natives unavailable`, `input not a native Request or URL` (the URL is then the literal `<unreadable>`), `init.<method\|headers\|body> skipped (not an own data property)`, `init.<method\|headers\|body> skipped (unsupported value)` (a skipped `init.method` makes the entry's `method` the literal `<unknown>`; `GET` is reported only when neither `init` nor the input supplies a method), `unsupported value skipped` (also: `init.headers` that is a Map or another non-array iterable, which is never iterated, and header lists or records over 256 entries, which are truncated), `already used`, `no readable stream`, `clone unavailable` (the clone was not a separate object with a separate body stream, so it was neither read nor cancelled), `timed out`, `non-native promise`, `not a native Response`. `response: natives unavailable` means the `Response` natives were missing at install, so no response is observed; `response: not a native Response` means the fulfilment value failed the brand check and was handed back untouched; `response: non-native promise` means the page's `fetch` did not return a native promise, so its outcome was not observed at all. **How the shim observes:** only through natives captured from the page realm at install (`Request`/`Response`/`URL`/`Headers`/`Promise`/`DOMException` prototype getters and methods, stream reader methods, `Date.now`, timers), invoked as brand checks, and through own data properties; it never runs a page getter, `toString`, an iterator, an overridden `clone`, or `.then` on the page's result. Exception: a Proxy passed as `init`, as `init.headers` or as a rejection reason sees its `getOwnPropertyDescriptor`, `ownKeys` and `getPrototypeOf` traps (descriptor reads cannot avoid them); a Proxy returned as the result sees `getPrototypeOf` / `ownKeys`. The size and time bounds rely on the natives captured at install: if the page replaced them before the shim was installed, the alias checks catch the detectable cases only. If the page's `fetch` returns anything other than an undecorated native promise, the page gets that same object back and the entry carries `response: non-native promise` with no response fields. On the normal path the page gets a promise derived with the native `then`: one extra microtask, the very same fulfilment value / rejection reason, and a fulfilment value with its own `then` member is re-assimilated as the Promise spec requires. **Redaction type:** the effective content type is derived as Fetch does: an explicit `content-type` in the effective (replacement) headers, trimmed of HTTP whitespace; else, for an own-data `init.body`, the body kind's type (`URLSearchParams` → form, string → `text/plain`). Replacement headers that are present but unreadable make the type unknown (the Request's old type is never used), and an unknown type is redacted conservatively, on both the request and the response side. **Bodies:** a native `Request` with a body is cloned with the native `clone` before the call, and a native `Response` likewise after it; the body is read from the clone only through the captured stream-reader natives (capped at 64 KiB and 5 s), only when the clone is a different object whose body stream differs from the original's, and not at all when the body is already used or the reader / cancel natives are missing. Side effects: the clone tees the body, so afterwards `request.body` / `response.body` is a new stream object (still unlocked, `bodyUsed` still `false`, every request byte still sent), a stream object the page obtained earlier is locked to the tee, and a later cancellation reaches the underlying source with the tee's combined reasons and timing (after both branches cancel). With N stacked shim wrappers a Request is teed N times; the outer wrappers cancel their branches immediately. **Fail-open:** the whole capture setup is one outer `try`/`catch` that only disables capture for that call; the page's `fetch` is called exactly once with the original receiver and arguments. **Layered wrappers:** when the page re-wraps `window.fetch` (e.g. zone.js / Angular), the innermost shim wrapper a call reaches synchronously produces the one entry for that request and every enclosing shim wrapper discards its own (cancelling its request-body clone), so the entry reflects the arguments actually sent and, when that wrapper sits on native `fetch`, the native response even if an outer page layer returns a non-native promise. Limits: a page wrapper that forwards to an earlier shim wrapper asynchronously (after its own synchronous body returned) yields two entries, one from each shim wrapper; a page wrapper that synchronously issues a different `fetch` through an earlier shim wrapper and forwards the main call elsewhere or later loses the entry for the main call; and when no earlier shim wrapper is reached and the page's `fetch` returns a non-native promise (e.g. the shim was injected after a Promise-replacing library had already wrapped `fetch`), the entry has no response fields and carries `response: non-native promise`. **Delivery:** a synchronous delivery failure triggers the slim retry; an asynchronous `runtime.sendMessage` rejection cannot be reported and the entry is lost. Kept by every `details` mode. Safari-side only; the wire envelope is unchanged (results are opaque to it). |
| **Synthetic events are not `isTrusted`** (fallback path only) | `form_input`, `computer` (mouse fallback path) | `computer` mouse actions (`left_click`, `right_click`, `double_click`, `triple_click`, `left_click_drag`, `hover`, `scroll`) use a dual-path strategy. **Fast-path**: when Safari is the key window AND the front window's tab URL matches the target tab, events are dispatched as trusted CGEvents via the HID event tap (`isTrusted: true`); the response carries `method: "native"`. **Fallback**: any predicate miss silently falls back to synthetic DOM events injected into the page via the JS handler (`isTrusted: false`). `form_input` is always synthetic. Sites that gate on `event.isTrusted` (anti-bot protections, native-menu triggers, browser-gated dialogs) may not respond on the fallback path. Keyboard input (`type`, `key`) is always native CGEvent (`isTrusted: true`); typing and plain (unmodified) keys reach Safari whether or not it is the active app, but a chord with the command key (e.g. `cmd+a`) takes effect only while Safari is the active app (the page still receives it as a trusted key event; the connector never activates Safari, so bring Safari forward first or use `triple_click` / `javascript_tool`). For `type` and `key` the dispatcher makes a `_resolveOnly` JS hop to look up the target tab's URL, then calls `AppleScriptBridge.setSafariWindowFront(matchingTabURL:)`, which iterates Safari's windows via AppleScript and matches on `URL of current tab of window N` to reorder the window stack WITHOUT activating Safari at the macOS app level. The mouse path never reorders windows or activates Safari. The following actions cannot be performed at all: native file picker dialogs, WebAuthn/passkey prompts, `beforeunload` dialogs, autoplay/fullscreen/clipboard-paste user-activation gates, and native OS drag-and-drop targets. |
| **`gif_creator` viewport-only, active tab only, export to a file** | `gif_creator`                              | Frames are the visible viewport at its size in CSS pixels, captured only while the tab is the active tab of its window, as checked just before and just after each capture (at other times nothing is captured: the GIF holds the frame before and `uncapturedMs` says for how long; the recorder never activates the tab, and selecting another tab of the window, which `tabs_create` and a `computer` `screenshot` of another tab both do, ends the captures until the tab is selected again; a switch to another tab and back between the two checks is not seen, and that capture holds the other tab's pixels); no click / label / progress overlays. The GIF is encoded while recording, and `export` saves it (at most 50,000,000 bytes: the recording stops before it grows past that) to `Caches/recordings/` and returns `path` — there is no browser download or `downloadId`. `options.quality` is read from `start_recording`. See [Result data: `gif_creator` export](#result-data-gif_creator-export). |
| **`gif_creator` bounded recording (auto-stop, skipped captures)** | `gif_creator`                                           | Recording sessions are capped at `MAX_FRAMES = 6000` (~20 minutes at the ~5 fps capture rate), `MAX_RECORDING_MS = 20 * 60 * 1000` (20-minute ceiling; every capture time and the GIF's end are clamped to it) and a GIF of `GIF_EXPORT_MAX_BYTES = 50,000,000` (the encoder refuses the frame that would pass it). When a cap is reached the recording stops (the timer is cleared at once) and the GIF so far is finished. A subsequent `stop_recording` returns its counts (no final frame is taken past a cap), and its result, like `export`'s, carries `stoppedBy` (`max_frames`, `max_duration`, `max_gif_bytes`: the cap that decided where the GIF ends, a refused frame over any other) and `limit` (the cap's value) so the caller can tell the recording ended early; both are absent when no cap was involved. Captures waiting for the encoder are bounded by `MAX_QUEUED_CAPTURE_BYTES = 100,000,000`; a capture that does not fit is skipped, the frame before stays on screen longer, and `skippedFrames` (present only when not 0) counts them. Time in which nothing could be captured is `uncapturedMs` (present only when not 0); the GIF holds the frame before through it. See `src/extension/capture/gif-creator.ts` and `gif-stream.ts`. |
| **`gif_creator` lifecycle quirks**                  | `gif_creator`                                           | Two idempotency flags surface in the result envelope so callers can disambiguate the lifecycle without pre-checking state: (1) `start_recording` against a tab that's *already* recording returns `{ok: true, alreadyRecording: true, ...counts}` with counts reflecting the pre-existing session (no new interval is scheduled); (2) `stop_recording` against a tab with no recording to stop returns `{ok: true, notStarted: true, frameCount: 0, durationMs: 0}` (no timer was scheduled or cleared). The `notStarted` case covers stop-without-start, a start that failed (a `stop_recording` during `start_recording`'s setup waits for it), AND **stop-after-stop**: once a `stop_recording` has reported a recording's stop, a later one returns the zeroed `notStarted` envelope, NOT the reported `frameCount` / `durationMs` (`stop_recording` calls that arrive while the recording is still stopping all get its counts). Callers wanting the just-stopped recording's frame count must read it from that `stop_recording` response or via `export`. Both flags are absent on the "normal" path — present `=== true` only on the edge case. **`durationMs` semantics:** on `stop_recording` and `export`, how long the GIF plays (the sum of its delays), which covers the recording from `start_recording` to the stop or the cap that ended it (for an `export` of a running recording, to the moment it was asked for), on `performance.now()` and never going backwards, at most 20 minutes, plus at most a few hundredths of a second for frames shown less than the shortest GIF delay (see [Result data: `gif_creator` export](#result-data-gif_creator-export)); on `start_recording` (and its `alreadyRecording` echo), the recording's time so far. There is no pause/resume API: a fresh `start_recording` after `stop_recording` is a clean slate (the previous GIF is dropped). **Background-page unload:** the recording (its timer, its worker, its GIF) lives in the background page's memory; if Safari unloads the page, the recording is gone: the next `stop_recording` reports `notStarted` and `export` is `invalid_state`. **Worker memory:** the encoder's WebAssembly memory grows to what the largest frame needs (three buffers of 4 bytes a pixel: the input, the frame before and the colours the GIF shows; the GIF so far; the palettes and their colour cells) and to the capture pass's kept rows (the last capture's rows as stored, about 4 bytes a pixel of the capture: 40.7 MB for a 4112 × 2476 capture, held from the first capture the pass decodes), and is not returned while the worker lives, which is until the recording stops: about 219 MB measured for a GIF of 4112 × 2476 pixels from six captures of that size, the GIF itself growing toward its 50 MB cap, and 108 MB for a GIF of 2056 × 1238 from 2× captures; it scales with the GIF's and the captures' pixel counts (the GIF is the viewport's size in CSS pixels, see above). When the browser will not let it grow further, the kept rows are let go for the rest of the recording (captures are then decoded whole, the GIF the same), and when even that is not enough the recording fails with an `internal_error` saying memory could not grow; it never aborts the worker. |
| **Trusted Types CSP blocks `javascript_tool` entirely** | `javascript_tool` | Distinct from the strict-CSP `unsafe-eval` block (which `javascript_tool` recovers from via the `<script>`-tag fallback): pages that enforce `require-trusted-types-for 'script'` (notably **YouTube** and **YouTube Music**) block BOTH `javascript_tool` paths. The primary `(0, eval)(text)` path is rejected by CSP as before, but the `<script>`-tag fallback ALSO fails — assigning a plain string to `scriptEl.textContent` throws `TypeError: This assignment requires a TrustedScript`. The extension's MAIN-world bootstrap cannot escape this: per the [WHATWG Trusted Types spec](https://w3c.github.io/trusted-types/dist/spec/) and MDN's `trusted-types` directive docs, `trustedTypes.createPolicy()` for a name NOT on the page's `trusted-types` allowlist throws and dispatches a `SecurityPolicyViolationEvent` — and MAIN-world `executeScript` runs subject to the *page's* CSP (only ISOLATED-world content scripts are exempt; confirmed on the chromium-extensions list and applicable to WebKit/Safari 26, which ships full Trusted Types enforcement). YouTube publicly states that non-compliant browser extensions stop working under its Trusted Types rollout — there is no extension carve-out. **Behavior:** when the page refuses the inline script itself, `javascript_tool` returns an error `{name, message}` whose `name` is the thrown error's name (e.g. `TypeError`) and whose `message` is `javascript_tool cannot run code on this page: it blocks eval and refused the inline script (<browser message>). Use read_page, find or get_page_text instead.` When the script is accepted but never reports back (the page's CSP blocked it, or the code is not a single expression: statements and declarations need eval), the result is an `EvalError` (a result, not a tool error): `This page blocks eval, so the code ran as an inline script, and it never reported back: either the page's CSP blocked it, or the code is not a single expression (statements and declarations need eval). Retry with one expression, e.g. (() => { …; return x; })(); if that also fails, use read_page, find or get_page_text.` **Workaround:** use `read_page`, `find`, `get_page_text`, or `read_console_messages` instead — those tools run their DOM walk in the **ISOLATED** content-script world, which is governed by the extension's CSP, not the page's, so Trusted Types enforcement does not reach them. This is a fundamental platform limit, parallel to the strict-CSP eval limit. |
| **A page the extension cannot script (e.g. a bare-host redirect step)** | `navigate` (and the next DOM-reading or page-acting call on that tab) | Navigating to a *bare-host* URL with no path (e.g. `navigate({url: "https://dashboard.cloudflare.com"})`) can resolve onto a server-side interstitial or an out-of-process redirect that the WebKit content script cannot bind to. `navigate` itself returns `{ok: true, ...}` — the top-level frame loaded — but the *next* call that runs the extension's script in that tab (`read_page`, `find`, `get_page_text`, `javascript_tool`, `form_input`, `computer` page work) fails. Every such failure for a tab that still exists is one `internal_error`, built in one place (`callExecuteScript`, `src/shared/execute-script.ts`; a missing tab is still `tab_not_found`): `<tool>: Safari would not run the extension's script in tab N (<Safari's message>). The tab may show a page extensions cannot script (a browser page, an error page or a redirect step); navigate it to an ordinary page (for a bare host, a path under it, e.g. /login) and retry.` The connector does NOT auto-detect-and-retry: the failure surfaces only on the follow-up call, not at `navigate` time, and `navigate` only waits for the load (see "`navigate` load wait"), it does not probe the frame. **Workaround:** prefer the canonical *path-prefixed* URL — `https://dashboard.cloudflare.com/login` rather than the bare host — or re-`navigate` to a path under the same host (e.g. `/login`, `/home`) and retry. |
| **Bg-page unload — best-effort persistence**  | All `ref`-based tools, `read_console_messages`, `read_network_requests` | Safari may unload the nonpersistent background page during idle periods. Refs themselves live in the page and are unaffected. The bg page persists the buffer state to `chrome.storage.local` on every mutation (debounced, ~1.5 s window) and on explicit flush triggers (native-port disconnect, `tabs.onRemoved`, `runtime.onSuspend`). The ref mark (one number for all tabs, `csc:refhwm:v1`) is not debounced: `find` / `read_page` write it through before returning and fail with `internal_error` when the write fails or does not finish within 4 s, so a number is never visible to the model before the mark covering it is stored (see "Allocation is serialised" under [`ref_id` namespace](#ref_id-namespace)). On wake-up, the bg page reads those snapshots back (`hydrateBackgroundState`; tool requests wait for it, at most 5 s). A narrow window exists where buffer mutations written after the last flush but before unload are lost — this is a best-effort persistence model. A number can be issued twice only if the bg page unloads at a bad moment: (1) a call whose mark write failed leaves numbers in its page that were never returned; if the unload comes before a later write stores a mark above them, the restored mark is below them, so another tab can be given the same numbers while that page still holds its own (a ref consumer that sees a higher counter writes it without waiting, which narrows but does not close that window); (2) a write that timed out may still land after a later, higher one, lowering the stored mark until the background writes the higher mark again, which it does as soon as the late write reports; (3) the bg page unloads (or is killed) in the middle of a `find` / `read_page` turn, after the injected call numbered elements in its page and before the mark covering them was stored (no ref from that turn was returned): the restored mark is below numbers that page holds. This includes the app re-sending the request to the restarted bg page: the re-sent call is given the restored, lower mark. In that same page it reissues nothing (the registry numbers above its own counter, and not at all once that counter is at or above the call's ceiling, in which case `find` leaves the matches out with `truncated` and `read_page` stops truncated), and its reply's counter raises the mark, stored before any ref is returned; but until a call in that tab reports the page's counter, a call in another tab can be given the restored mark and issue numbers that page already holds. No lease is written before the injected call runs (it would make ref numbers jump by `read_page`'s reserve, 106,484, after every bg-page unload), so this window stays open. **What the buffer snapshot holds:** console entries in full, and network entries *without* request or response bodies (`requestBody` strings, `responseBody`, and their `requestTruncated` / `responseTruncated` flags are dropped; a `requestBody` of `null`, meaning no body was sent, is kept). After a bg-page restart `read_network_requests` therefore returns restored entries with URL, status, headers and timing but no bodies — the same shape as `details: "headers"` / `"none"`; entries captured since the restart still carry bodies, as does everything while the page stays loaded. The snapshot is also capped at 4 MB (`DEFAULT_MAX_BYTES`) of serialized JSON: when it would be larger, the oldest entries across all tabs and both channels are dropped from the persisted copy (never from the live buffers), so the write fits Safari's 10 MB `storage.local` quota alongside the other keys. If a write is nevertheless rejected for quota (Safari does not credit the value being replaced against the quota, so a key already near the quota can never be overwritten), the bg page removes the stored value, then retries once with a snapshot pruned to at most half the rejected size; if that retry also fails, the key stays removed rather than keeping stale oversized data. Additionally, `gif_creator` recording state is not persisted (the encoder worker and a GIF of up to 50 MB do not fit the `storage.local` per-extension quota); an in-progress recording is silently abandoned on bg-page unload. |
| **Element adopted into a same-origin iframe keeps its ref** | All `ref`-based tools | The registry is per document and walks only the top frame, but a ref names the element object. An element moved into a same-origin iframe with `adoptNode` still resolves by its ref (it is connected, in another document); its coordinates are then relative to the iframe, not the top-frame viewport. |
| **Cold-launch: first tool call may take 8–15 s**    | All tools routed via `dispatchMessage` (most tools)     | When Safari is not running, `dispatchMessage` returns an error on the first attempt. The dispatcher then opens Safari via `NSWorkspace`, waits up to **15 s** for the extension background page to send its proactive startup Hello (any startup Hello since the failed send, including one that arrived before the wait began), and then retries `dispatchMessage` up to **3 total attempts** inside `launchSafariAndRetryDispatch`. Between attempts a jittered sleep of **100–200 ms** is inserted; each attempt after the first is preceded by a short (up to **500 ms**) wait for a startup Hello since the previous failed attempt (non-fatal if it times out — the dispatch proceeds regardless). When the dispatcher finds Safari not running before the first send, its cold-launch pre-check also launches Safari and waits up to **25 s** for a startup Hello (any since just before it checked whether Safari was running, including one that arrived before the wait began) before the very first `dispatchMessage` call (separate from the retry path). Safari counts as running while the running-application list has it; when the list is empty, while the Safari process the app saw last is alive (`kill(pid, 0)`) and the kernel names it `Safari` (one it names otherwise is not Safari, and one it has no entry for is gone); and otherwise, also when that pid's one-process name lookup fails (a transient `EINTR`, say), while the kernel's table of the user's processes (`sysctl` `KERN_PROC_UID`) has a process named `Safari`, the remembered pid preferred, so a pid reused by another program never counts (`RunningApplicationProbe`). Only when that table cannot be read and the remembered pid is alive but could not be named does Safari count as running by liveness alone (logged once at `notice`); its pid is then unverified and never given to native input: keyboard actions fail with `browser_unavailable` (`Safari's process could not be identified …`) and the mouse fast path's predicate misses, so it falls back to synthetic events. The list alone can leave a running Safari out for a moment while another process checks out of Launch Services (such as an `osascript` that sent an Apple Event, as it exits). If the process table cannot be read, an empty list with no live remembered pid reads as not running. The first answer from each source is logged once at `notice` (subsystem `com.rungie.claude-in-safari`, category `RunningApplicationProbe`). The native input paths read Safari's pid through the same probe. A startup Hello that arrives after a request was sent re-sends it (at most twice; see "Sending" under Fragment layer). Total cold-launch round-trip is typically 8–15 s; subsequent calls on a warm Safari session are unaffected. Worst-case retry overhead on top of the 15 s initial launch wait: ~1.3 s (2 jitter sleeps × ~150 ms + 2 readiness re-checks × 500 ms). If the extension is not installed or not enabled the 25 s primary-path wait and all retry attempts time out, and the tool returns `browser_unavailable`. |
| **Viewport coordinates assume page zoom = 100%**    | `computer` (`left_click`, `right_click`, `double_click`, `triple_click`, `left_click_drag`) | The viewport pixel coordinates the model supplies (and the ones it reads back from `read_page` / `find` element rects) are CSS pixels at the page's native zoom level. Mouse actions use `document.elementFromPoint(x, y)` and dispatch at the client coordinate, so the coordinate space is always the viewport (CSS pixels). Zoom level affects element positions but `elementFromPoint` operates in CSS pixels, so the coordinate supplied must match what `getBoundingClientRect()` returns (i.e. coordinates at the page's current zoom level). |
| **JS resolve hop required for native dispatch paths** | `computer` (type, key, mouse fast-path) | The Swift dispatcher makes a JS `_resolveOnly` hop into the target tab's content world for two distinct purposes. (1) **Keyboard** (`type`, `key`): looks up the target tab's URL for `setSafariWindowFront(matchingTabURL:)`; required because a sandboxed macOS app cannot use Accessibility APIs to read another process's window geometry. If the hop fails, the dispatcher proceeds with input synthesis anyway — events still reach Safari via postToPid, just possibly to the wrong window in multi-window sessions. (2) **Mouse fast-path** (`left_click`, `right_click`, `double_click`, `triple_click`, `hover`, `scroll`): translates viewport coordinates to screen coordinates (by reading `window.screenX/Y` + chrome insets) and fetches the target tab URL for window-key verification. If this hop fails the fast-path gate misses and the tool falls back to the JS synthetic path. |
| **`browser_batch` halts on first failure; `stoppedAt` reports where** | `browser_batch` | The batch executes actions sequentially and halts on the first failure, but the two failure kinds surface differently. A **runtime `ok: false` sub-action** breaks the batch at that entry: the failing entry IS recorded in the `results` array and the envelope carries `stoppedAt: number` (0-indexed position of the action where execution halted). By contrast, an **unknown sub-tool** fails the ENTIRE batch at the TOP LEVEL before any step runs (every name is checked first, so no step has acted): the reply is a tool error (`isError: true`, `_meta.code: "unknown_tool"`, `_meta.data: {tool, actionIndex}`) with NO `results` array and NO `stoppedAt` — the unknown tool is NOT recorded as a per-item `results` entry. For the runtime-failure case, `stoppedAt` is present **only when the batch did not run all actions to completion**, and when every action returns `ok: true` the field is absent. Use `stoppedAt` to recover and retry from the failing step without re-parsing the `results` tail for the boundary. |
| **`computer.screenshot` throughput collapses under heavy multi-agent contention** | `computer` (action: `screenshot`) | `computer.screenshot` raises the target tab to the front of its window before capture (matching the upstream Chrome connector), then runs a verify-and-retry loop (50 ms × 3 backoff) to confirm the captured tab is still the intended one. Under heavy multi-agent contention — **≥3 agents driving the same Safari instance and all taking screenshots concurrently** — agents continually steal tab-front from each other, so the verify step keeps failing and throughput drops to ~0%: nearly every call returns a structured `tab_activation_lost` error rather than a screenshot. **This is by design** — returning `tab_activation_lost` is strictly better than serving a screenshot of whichever tab happened to be front when the capture fired (silent wrong-tab content). **Recommendation:** when multiple agents share a Safari instance, serialize screenshot calls (a shared lock / queue) so each capture completes its verify window before the next agent raises a different tab. Callers that see `tab_activation_lost` should retry with backoff; the error is transient under contention, not a hard failure. |
| **`pageDiff` costs two hops; it shows only what changed by the time the call returned** | `computer` acting actions, `form_input`, `javascript_tool`, `resize_window`, `browser_batch` with such a step | Every acting call takes a whole-page snapshot before and after the action (each one a full `read_page` walk, up to 3 s and 5,000,000 characters), so it is slower than the action alone. The "after" read is taken as soon as the action returns, with no wait: an effect that lands later (a slow fetch, a timer, an animation) is not in the diff, and `(no changes)` does not mean the action did nothing; a following `wait` (with its own diff) or `read_page` shows it. A navigation the action starts but that has neither replaced the document nor shown in the tab's `status` / `url` by the "after" read is not seen as a new page: the diff is of the old page. A change of more than 2,000 lines (removed plus added, after the common prefix and suffix are trimmed) is shown as all removed then all added. With a truncated snapshot, lines near the cut can show as removed or added only because they moved across it. See [Result data: page diff](#result-data-page-diff). |
| **Extension-disabled mid-call: 30s timeout**        | All tools routed via `dispatchMessage`                  | If the user disables the Safari extension while a tool call is in flight, the host-side waiter in the MCP server does not detect the disconnect immediately. Instead, the call waits for the full 30-second `requestTimeout` before failing with a timeout error. The host (`.app` MCP-server) side leaves `pendingResponses` intact on disconnect (`IPCMailbox._closeClientLocked` in `app/ClaudeSafariConnector/IPCMailbox.swift`) because the appex opens one transient connection per fragment, so a disconnect is the normal end of every delivery, not a sign that the response is lost. In the rare case where the extension is truly gone (user disabled it), no reconnect happens and the waiter pins for the full timeout. **Mitigation:** if the user disables the extension and immediately notices tool calls hanging, they can quit and relaunch the MCP client (Claude Code / Claude Desktop) to abort the stuck call faster than the 30s timeout. |
| **`read_console_messages` and `read_network_requests` return `permission_denied` on privileged URLs** | `read_console_messages`, `read_network_requests` | When the target tab is on a URL scheme where content scripts cannot attach — `safari-web-extension://`, `about:`, `safari-extension://`, `chrome://`, `edge://`, `devtools://`, `data:`, `blob:`, or `view-source:` — `read_console_messages` and `read_network_requests` return a `permission_denied` wire error instead of an empty drain, but ONLY when the tab's raw buffer for that tool is empty. The drain cannot attach to these frames at all, so there are no entries to return. (A tab that logged or made requests on a normal page and then navigated to a privileged URL still has its buffered entries returned — `permission_denied` applies only when there is genuinely nothing to return.) Callers should check for `permission_denied` and inform the user that the connector cannot observe console output or network requests on privileged browser pages. |

When adding a new tool, document any new limitation here so callers can
plan around it.

## Confirmed behaviors

How the following surfaces behave, documented here so callers don't have to
rediscover them.

| Behavior                                            | Affected tools                                          | Detail |
|-----------------------------------------------------|---------------------------------------------------------|----------|
| **Shadow DOM traversal**                            | `read_page`, `find`, `get_page_text`, `computer` (`ref` paths) | The DOM walker descends into `element.shadowRoot.children` when present, so refs into open shadow trees resolve via the standard cross-world bridge. Both component-style web components (`<my-thing>`) and built-in shadow-using widgets (`<video>` chrome, `<details>`, etc.) are covered. Closed shadow roots are NOT enumerable by design (the underlying `shadowRoot` getter returns `null` for closed roots in every world) — those subtrees are invisible to the connector exactly as they are to page-level JS. |
| **Canvas-rendered editors are screenshot-only** | `read_page`, `find`, `form_input`, `computer.left_click(ref:…)` (canvas targets) | Editors that paint via `<canvas>` (Google Docs body, Figma canvas, code-editor virtualized text grids, OnlyOffice) expose no DOM tree the walker can read — `read_page` / `find` will list the surrounding chrome (toolbars, menus, sidebars) but not the canvas content. The model can still interact with canvas-rendered surfaces via screenshot-driven coordinate clicks (`computer.screenshot` to see, then `left_click` with `coordinate:[x,y]`), but cannot resolve refs into the canvas. Document this limitation in user-facing UX so the model knows to fall back to coordinates when refs return only chrome. |
| **`cmd+z`-style modifier combos work in a SINGLE `key` call** | `computer` (action: `key`) | Pass the full combo as one `text` value, e.g. `text: "cmd+z"`, `"cmd+shift+a"`, `"ctrl+alt+t"`. Do NOT chain modifiers via separate `key` calls — each `key` call is a discrete press sequence; chaining would press and release `cmd` between the modifier and the chord key, producing nothing. Parsed modifiers: `cmd` / `meta` (Mac Command), `ctrl`, `alt` / `option`, `shift`, `win` / `windows` (treated as `cmd` on macOS). Combine with `+`. Multiple chords can be separated by whitespace in `text` (`"cmd+a Delete"` = select all + delete) — each chord still fires as a single chord. |
| **Click family and `left_click_drag` accept a dedicated `modifiers` field** | `computer` (actions: `left_click`, `right_click`, `double_click`, `triple_click`, `left_click_drag`) | Pass held modifier keys as a **`modifiers`** field (NOT the `text` field, which does not apply here). Accepted tokens: `"ctrl"`, `"shift"`, `"alt"`, `"cmd"` (or `"meta"`), `"win"` (or `"windows"`); combinable with `"+"` (e.g. `"cmd+shift"`). On the trusted CGEvent fast-path the modifiers are applied as `CGEventFlags` to the synthesized mouse event. On the JS synthetic fallback path the modifier flags are passed to the `MouseEvent` constructor's `eventInitDict`. The `modifiers` field is independent of the key `text` field used by `key` / `type` actions. |
| **Per-tab capture-buffer isolation under concurrent load** | `read_console_messages`, `read_network_requests` | The per-tab `BufferStore` is keyed by `tabId` end-to-end: each tab's console/network entries live in their own FIFO buffers (`consoleByTab: Map<tabId, Entry[]>` / `networkByTab: Map<tabId, Entry[]>`). Concurrent activity in tab B never bleeds into tab A's drain, even under heavy load — the maps are independent and the per-call drain pulls only its tabId's slice. Cross-tab observers (e.g. a single console listener handling all tabs) are routed to the correct buffer via the `tabId` attached at capture-payload arrival. This holds across service-worker restarts thanks to the per-tab key persisting in `chrome.storage.local`. |
| **`find` matches literal text, not semantic descriptions** | `find` | `find`'s `query` argument is a *literal* substring match against rendered text content (and `aria-label` / `name` / `placeholder` attributes), NOT a semantic / fuzzy / intent-based query. A query like `"Subscribe button or sign-in"` returns **0 matches** because no element literally contains that phrase; a query like `"Premium"` returns however many elements literally render the word `Premium` (e.g. 15 on a YouTube page). To locate an element by purpose rather than text, pass the literal label the element actually displays (`"Subscribe"`, `"Sign in"`), or use `read_page` and filter the returned tree client-side by `role` / `name`. Do not phrase `find` queries as descriptions of intent. |
| **`read_page` `interactive` filter returns interactive elements AND their ancestors as nameless wrappers** | `read_page` | The `interactive` filter on `read_page` returns structural *context*, not a flat list of only interactive elements: it emits each interactive element (see `name` above for what counts), and every ancestor that has an interactive descendant as a wrapper node with an empty `name`, empty `attributes` and no `value`, so the tree stays connected. An element that is neither interactive nor an ancestor of an interactive one is not emitted, so the `<span>` / `<svg>` inside a `<button>` do not appear: the button's `name` is the text of its whole subtree. A wrapper's own text is not in the tree. Wrappers are told apart from interactive elements by their empty `name` and `attributes` (an interactive element with no text, label or attribute looks the same, so use `filter: "all"` when that matters). |
| **`tabs_context` `createIfEmpty` opens a new window when shaped entries are empty** | `tabs_context` | When `createIfEmpty: true` is passed and the shaped `entries` list is empty (i.e. the connector sees no eligible tabs in the current profile), `tabs_context` opens a **new window** via `browser.windows.create({})` rather than a new tab in an existing window. The emptiness check is gated on the shaped `entries` result (after any filtering), NOT on the raw whole-profile `tabs.query({})` count. This mirrors the upstream Chrome connector's behavior. On a non-empty shaped list, `createIfEmpty` is a no-op. |

## Identifiers

`id` is a UUID v4 string (`crypto.randomUUID()` in TS, `UUID().uuidString` in
Swift). For request/response pairs the value correlates the two; for `hello`
and `heartbeat` it is informational.

### `ref_id` namespace

`read_page` and `find` report elements as `ref_<digits>` (e.g. `ref_1`,
`ref_2`, …), which ref-consuming tools (`form_input`,
`computer.left_click(ref:)`, `computer.scroll_to`, `computer.hover(ref:)`,
`read_page(ref_id)`, …) use to point back at the element. The rules:

- **Permanent per element.** An element gets its number the first time any
  tool reports it and keeps it for as long as it exists: moving it,
  changing its text or attributes, and reading the page again (any number of
  `read_page` / `find` calls, in any order) do not change it. `find` and
  `read_page` share the numbers; neither resets or invalidates anything.
- **Never reused, unique across tabs.** Numbers count up across all tabs
  together: a number is issued once, in one tab, and never again anywhere,
  not after a navigation (the new document continues numbering above the
  highest number ever handed out), not after the tab closes (Safari may
  reuse its id for a new tab), and not after a background-page restart or
  in another MCP session. The background keeps ONE number for all tabs, the
  ref mark (`refHwm`, `RefHwm` in `src/extension/dom/ref-hwm.ts`): the
  highest number ever issued in any tab. It lives in memory and in
  `storage.local` (`csc:refhwm:v1`, `{ mark }`) and never falls. Every
  allocating injected call (`find`, `read_page`) is given it and numbers
  above it; every result of a registry-touching call carries the page's
  counter, which raises it (max wins). A stored value of either earlier
  shape (`{ tabs: [[tabId, n], …] }` with an optional `floor`) restores as
  the largest number in it, and the retired `csc:refmap:v2` / `v1` values
  raise the mark to the highest ref number or counter they hold (unparseable
  counts as 0) before they are removed, which happens only once that mark
  is stored, except when writing the mark is refused for quota: the retired
  keys (which may be what fills it) are then removed first and the write
  retried once. There is no per-tab ref state, so nothing is
  done when a tab closes. The mark is written through, not debounced: see
  "Allocation is serialised" below.
- **A ref resolves only in the tab that issued it.** The registry is per
  document, so the same number sent with another tab's `tabId` finds no
  element there (`ref_stale`, see below). A ref from before a navigation is
  stale too, unless Safari restores that page from its back/forward cache:
  the old document comes back with its registry, and its refs resolve again,
  to the same elements. Two MCP sessions working on the same tab see the
  same ref for the same element.
- **Top frame only.** Elements inside iframes are not walked or numbered.

The numbers live in the page, in `globalThis.__csc_ref_registry__v3` on the
**ISOLATED** content-script world (see the "Known information leaks" table
for the security rationale): an object holding
`elToId: WeakMap<Element, number>`, `idToRef: Map<number, WeakRef<Element>>`,
`counter` and sweep bookkeeping, plus its own methods, `refNumberFor` (number
an element, never above the ceiling the caller passes) and `elementForRef`
(look one up). One injected function,
`installRefRegistry` (`src/extension/dom/injected-ref-registry.ts`), creates
it, once per document; it is the only copy of that code. Every other
injected function only reads the global and calls the methods (injected
functions are serialised with `Function.prototype.toString` and cannot
import, but they can share an object in the ISOLATED world).
A ref-consuming tool passes the number to its injected function, which looks
the element up directly; there is no translation table in the background.
Every injected function that can hand out numbers is given the ref mark
(`hwm`) and starts above it; every one that touches the registry returns its
counter, which the background folds back into the mark (max wins).

When `find` or `read_page` finds no registry in the document, its injected
function does nothing and returns `{ registryMissing: true }`; the handler
then runs `installRefRegistry` in the same tab and ISOLATED world and calls
the function once more, inside the same allocation turn (below) and its time
limit. A page that already has a registry costs one call. If the second
call also finds no registry (the tab navigated in between, say), the tool
fails with `internal_error` (`<tool>: the page's ref registry could not be
installed; try again`). A consumer tool's function that finds no registry
reports the ref as not found, since no ref was ever issued in that document,
and gets the usual `ref_stale` / `ref_unknown` error; it never installs one.

A page that still holds an older build's data-only
`__csc_ref_registry__v2` (it was open across an extension update) does not
use it: its elements and numbers are ignored. The next `find` / `read_page`
there installs a `v3` registry whose counter starts at the old registry's
`counter` (when that is a positive finite number), so the page never issues a
number the old registry issued, and that counter is folded into the ref mark
like any other; refs issued by the older build are `ref_stale` in that page.

**No page, no allocation.** `read_page` (with or without `ref_id`), `find` and
the page-diff snapshot hop read the tab through the shared probe
(`requireTab`; the one helper `requireScriptableTab` in
`src/extension/dom/handlers.ts`) before they take their allocation turn. A
tab that is gone is `tab_not_found`. A tab that reports no URL, empty or
absent (a new tab or start page; a real page of a site the extension has no
website access to, for which Safari omits `tab.url`), is `invalid_state` with
`data: { reason: "no_page", tabId }` and the message `<tool>: tab N reports
no URL (a new tab, or a site the extension has no access to); navigate it to
a page, or grant the extension access to the site, and retry`. Nothing is
injected and the mark does not move: Safari will not run a script in such a
tab, so the call could only be rejected, and a rejected allocating call
raises the mark by its whole reserve (106,484 for `read_page`, 20 for `find`)
because a rejection does not prove the page numbered nothing. Only an empty or
missing URL counts; any URL, `about:blank` included, takes the normal path.
The other tools allocate no refs and are not pre-checked: on such a tab
`get_page_text`, `form_input`, `javascript_tool` and the page work of
`computer` run their injection as usual; when Safari rejects it, the one
shared `executeScript` mapping makes it an `internal_error` (see "A page the
extension cannot script" in the limitations table).

**Allocation is serialised and committed before the reply.** The section
"read the mark, run the injected call, observe the counter, persist the
mark" of `find` and `read_page` (including `read_page` with `ref_id`, and
each `browser_batch` step, which the app sends as its own request) runs one at a time
through a single promise chain in the background (`RefHwm.allocate`), so two
concurrent calls are never handed the same `hwm`, even across a navigation;
a failed call releases the chain. When the mark rose, the background awaits
the `storage.local` write of the new mark (`makeRefHwmStorage` in
`src/extension/background/ref-hwm-storage.ts`) before it returns the tool
result; it does not write when the mark did not rise. If that write fails,
or does not finish within 4 s, the tool fails with `internal_error`
(`<tool>: refs cannot be issued because extension storage did not save the
ref counter; try again`) instead of returning refs, and a warning is logged
to the background-page console. The mark in memory stays raised and the page
keeps its numbers, so the next call that stores the mark returns them. A
timed-out write does not hold up later writes.

Every allocating call is given, with the mark (`hwm`), its tool's reserve
`R`: 20 for `find` (its match cap) and 106,484 for `read_page` (a hard cap
above what its 5,000,000-character size budget allows). The reserve is
absolute: the call never issues a new number above `hwm + R`, even when the
page's counter is already above `hwm`. The registry's `refNumberFor` takes
that ceiling and numbers nothing above it. `read_page` stops, marked
truncated, before it would need a number above the ceiling. `find` leaves
out a match that has no number yet and would need one above it (a match is
never returned without a valid ref); its result then carries
`truncated: true` and a `note` (`find: N of the best matches could not be
given a ref in this call and were left out; call find again`). A page's
counter is above the `hwm` a call is given only when the page holds
numbers the stored mark lost (see the windows under "Bg-page unload" in the
limitations table), or for a late call (below); the page's counter is
folded into the mark, so the next call can number those matches.

No turn can hold the chain for long: the injected call gets 10 s. If it does
not answer in time (an `alert()` open in the tab, a wedged web process), the
tool fails with `internal_error` (`<tool>: the page did not respond in time;
try again`) and the next call runs. The abandoned call may still number
elements (a late call still runs), but never above `hwm + R`, even if newer
turns have numbered in its tab meanwhile, so the mark is first raised to
`hwm + R` in memory, and the next call numbers above anything the abandoned
one could issue. A write of the raised mark is attempted with a bounded
wait (4 s); if it fails, no ref is returned until a later write stores a
mark covering it (each call's own commit, above). A late result is still
folded in. The same happens when the injected call fails, since the
page may have numbered elements before the error; a tab-not-found or
no-access rejection is not told apart, because Safari's `executeScript`
rejection messages are no reliable sign that the function never ran. The
mark is not raised when the failure came while installing the registry, or
was a second `registryMissing`: up to the second call the page has provably
numbered nothing. A consumer
tool (`computer` ref actions, `form_input`) that sees a
higher counter writes it without waiting. Nothing is written before the
stored mark has been loaded (a lower mark must never overwrite it). The
mark key is never removed or pruned; when its write is refused for quota,
the retired ref-map keys are removed and the write is retried once
(their numbers are already in the mark being written). Allocating tools never number
from a mark that has not been loaded: they wait for hydration
(`hydrateBackgroundState`), and if the mark could not be loaded they re-read
the key directly, with a bounded wait; if that also fails they return
`internal_error` (`<tool>: refs cannot be issued because extension storage
is unreadable; try again`). Consumers do not wait; they use the mark only to
tell `ref_stale` from `ref_unknown`.

Each allocating call has a 24 s budget, counted from when it was queued.
Once its turn has come and the mark is loaded, a turn can still take 18 s:
the injected call (10 s), then one write of the mark, which may first wait
for a write already in flight (4 s each). So if the call has by then waited
more than 6 s (calls ahead of it ran long, or the load was slow), it fails
at once with `internal_error` (`<tool>: earlier find / read_page calls kept
this call waiting too long for it to finish in time, so it did not run; try
again`; `data.reason` `"queue-timeout"`), without running its injected call
and without raising the mark. No `find` / `read_page` reply therefore comes
more than 24 s after the background queued the call; with the background's
wait for hydration before it dispatches a request (at most 5 s), that is
inside the app's 30 s request timeout.

The table has no cap. Before a new number is handed out, once the table has
reached `max(1024, 2 × its size after the previous sweep)` entries, entries
whose element has been garbage-collected are deleted (entries for elements
that are merely detached stay, since the element may be re-attached), which
costs O(1) amortised per number.

### Ref-resolution errors

Tools that consume `ref_id`s emit two narrowly-scoped error codes
(plus the parse-time `invalid_ref` for malformed inputs):

A ref resolves when the page's registry has a live element with that number
and the element is connected to the document. When it does not:

- **`ref_stale`**: the number is at or below the ref mark (or the page
  registry's own counter), so it was issued, but it does not name an element
  in this tab's current document: the element was removed, the page
  navigated, its tab closed, or the ref was sent with another tab's `tabId`.
  The message is `<tool>: ref "ref_N" is stale — it does not name an element
  on this tab's current page (removed, navigated away, or issued in another
  tab); use read_page or find to get a current ref` (`refMissError` in
  `src/shared/refs.ts`). `data` is `{ ref, tabId, reason }`, `reason` being
  `"disconnected"` (the element still exists but is not in the document; it
  works again if re-attached) or `"element-not-found"` (this document has no
  element with that number).
- **`ref_unknown`**: the number is above the ref mark: it was never issued
  (invented). The message is `<tool>: ref "ref_N" was never issued`. `data`
  is `{ ref, tabId }`. Consumers do not wait for the stored mark to load, so
  right after a background-page restart, until it has loaded, a number issued
  in another tab can be reported `ref_unknown` instead of `ref_stale`.
- **`invalid_ref`**: parse-time rejection by `validateRefId` — the value
  didn't match `/^ref_\d+$/`; it never reaches the page.

A `read_page` with a `ref_id` that does not resolve fails with one of these
codes; it never falls back to reading the whole page.

The recovery in all three cases is the same — re-issue `read_page` /
`find` on the target tab — but the narrower codes let the model
diagnose what went wrong on its own behalf.

## Fragment layer

Every message on every hop is sent as one or more **fragments** and
reassembled on arrival. There is exactly one send path and one receive path,
exercised by every message (a small message is a single fragment), and no
message size limit in the protocol. The fragment layer sits *below* the
envelope: a fragment is not an envelope kind, and the envelope definitions
above are unchanged.

Implementations (one splitter and one reassembler per language, kept in
lockstep by the golden fixtures under
[`tests/contract/fragments/`](../tests/contract/fragments)):

- **TypeScript:** [`src/shared/fragment.ts`](../src/shared/fragment.ts) —
  `Fragment`, `zodFragment`, `splitMessage`, `FragmentReassembler`.
- **Swift:** [`app/Shared/Fragment.swift`](../app/Shared/Fragment.swift) —
  `Fragment`, `FragmentCodec`, `FragmentReassembler`.

### Format

```json
{ "kind": "fragment", "id": "<unique per split message>",
  "mcpUuid": "<session id, 000000000000 for undirected, or local on hop 4>",
  "seq": 0, "total": 3, "bytes": 1234567,
  "data": "<base64 of this slice of the message's UTF-8 bytes>" }
```

- The message being split is the exact UTF-8 JSON bytes of the original: an
  envelope on hops 1-3, a JSON-RPC line (or the small accept-handshake
  control object) on hop 4.
- `bytes` is the length of those bytes; `total` is the fragment count; both
  are identical on every fragment of a message. `seq` is 0-based. `data` is
  standard base64: padded to a multiple of 4, `=` only as trailing padding,
  no whitespace, and the unused bits before the padding zero (so `QR==` is
  refused; `QQ==` is the one encoding of `A`). Foundation and `atob` accept
  more than this, so both languages check the text first.
- `mcpUuid` lets the appex route a fragment without opening the payload. On
  hops 1-3 it is exactly 12 Crockford characters (full-string check: a
  trailing newline is refused): the session the message is for, or the
  undirected sentinel `000000000000` for the extension's startup `hello` and
  its `heartbeat`s. On hop 4 the socket is already per-session (or the accept
  rendezvous), so nothing routes on it and every fragment there carries the
  literal `local`, which is deliberately not a Crockford id (see
  [Versions](#versions)). Each reassembler accepts only its own hop's kind:
  a hop 1-3 reassembler refuses `local` and a hop-4 reassembler refuses
  everything else, both as `malformed`. Hop 4 is Swift-only, but the TS
  reassembler implements the same `channel` option so the golden fixtures
  pin the rule in both languages.

### Sending

- Senders cut **512 KiB** of raw bytes per fragment (the last may be
  shorter). A multi-byte UTF-8 character may straddle two fragments.
- The extension (hop 2) sends one message's fragments **one at a time**,
  each after the appex has acked the previous one. An error ack, a port
  disconnect, or 10 s without an ack fails the send at once. If the message
  was a `tool_response`, the extension then sends a small error
  `tool_response` (`internal_error`) for the same request id in its place,
  so the app fails the call promptly instead of at its request timeout. A
  message over the safety ceiling is never sent; the same error response
  goes instead. If the port is down (a disconnect cut the send off, or the
  response came while disconnected), that error response is queued and sent
  right after the next successful connect's `hello` has settled on that same
  connection (a `hello` from an older connection settling late never
  flushes the queue onto a newer one); the queue holds at most 32, oldest
  dropped first. If the appex refuses the error response itself, the app's
  request timeout is the last resort.
  - The queue lives in the background page's memory only. If the
    non-persistent background page unloads while error responses are
    queued, they are lost and those calls end at the app's request timeout.
  - Accepted edge: when a response's final fragment was delivered but its
    ack was lost to a disconnect, the extension cannot tell it arrived and
    queues the error response anyway. If that error reaches the app before
    the real response (for example while the appex is still forwarding the
    final fragment), the call fails although its result was sent, and the
    real response is then dropped as unsolicited. Nothing handles this.
- The app (hop 1) sends a request's fragments as one
  `SFSafariApplication.dispatchMessage` each, in order. Two things re-send
  the whole sequence:
  - **Send error:** if a `dispatchMessage` fails, the Safari-launch retry
    (up to 3 attempts; see Limitations, "Cold-launch").
  - **Startup hello:** a background page that is still loading (its first
    load after an install, or a restart) can accept `dispatchMessage`
    without error and still drop the request, because no `port.onMessage`
    listener exists yet. So while a request's response is awaited, each
    startup hello that arrives after the request was sent re-sends it, at
    most **2** times per request. A hello that arrived before the send, a
    directed hello and a heartbeat never trigger a re-send. A hello the
    Safari-launch retry already waited for does not cause a second re-send.
    The app registers its response waiter before the first send and starts
    a re-send only after checking that the response is still awaited, so a
    re-send starts within the 30 s request timeout. The check and the send
    are not atomic: the response, the timeout or a cancellation can land
    just before a re-send's first `dispatchMessage`. The call then returns
    without waiting for that `dispatchMessage` to complete, and the re-send
    stops before its next fragment.

  Fragments the extension already holds are identical duplicates and are
  ignored, and so is every fragment of a request the extension already
  completed in the last 60 s, so a re-sent request does not run twice on
  the same background page (see the completed-message rule below; its
  memory lives as long as the page and survives port reconnects). Accepted
  risk: if the page restarted between two sends, the new page has no record
  of the first, and a tool the old page had already started runs again.
- **Cold launch, not yet verified on device:** `dispatchMessage` gets no
  per-fragment acknowledgement from the extension. The appex keeps the
  `connectNative` port open for a cold-launch `dispatchMessage` only for
  300 ms after acking the startup hello (see [The ack exception](#the-ack-exception)).
  A request over 512 KiB (several fragments; in practice a long
  `javascript_tool` text) sent at cold launch may have
  later fragments dispatched after that window. If Safari drops them, the
  extension holds an incomplete message that expires after 30 s and the
  call fails at the app's request timeout (`mailbox_timeout`); it is never
  half-executed.

### Reassembly rules

A reassembler keys incomplete messages by (`mcpUuid`, `id`). Fragments may
arrive in any order (hop 3 uses a separate connection per fragment) and
interleaved with other messages.

- A duplicate `seq` with identical content is ignored.
- Any inconsistency rejects the fragment **and discards everything held for
  its message**: `total` or `bytes` differing between fragments of one id,
  `seq >= total`, a duplicate `seq` with different content, decoded sizes
  that do not sum to `bytes`, invalid base64, `total < 1`, or a fragment
  whose `total` is impossible for `bytes` (more fragments than bytes, or too
  few to carry `bytes` at 1 MiB each).
- When all `total` fragments are present the slices are concatenated in
  `seq` order, the length is checked against `bytes`, and the bytes go to
  the normal decode path exactly as if the message had arrived whole.
  Receivers log the inner message's kind and id, never its content.
- Incomplete messages are discarded after **30 s** without a new fragment
  (checked by a timer that re-arms while anything is incomplete, so a
  message may linger up to twice that), and when their mailbox, connection
  or bridge stops.
- **Completed messages are remembered.** For 60 s after a message completes
  (at most 4,096 keys, oldest forgotten first; injected clock in both
  languages) its (`mcpUuid`, `id`) is kept, and any later fragment for it is
  an ignored duplicate: a re-sent sequence never builds a new message. Hop 1
  is the only hop that re-sends a sequence: the Safari-launch retry, whose
  attempts follow the failed send by Safari's launch time plus at most
  about 16.4 s of waiting, and the startup-hello re-send, which starts
  within the app's 30 s request timeout (see [Sending](#sending)). After
  60 s the key is new again.
- A new multi-fragment message is refused (`too_many_incomplete` /
  `over_budget`) when the reassembler already holds 64 incomplete messages
  or when its declared `bytes` would take the declared sizes of all
  incomplete messages over 512 MiB. Single-fragment messages are never held,
  so they always pass.

### Limits

| Limit | Value | Meaning |
|---|---|---|
| Sender slice | 512 KiB raw | What senders cut; receivers must not rely on it. |
| Max decoded `data` per fragment | 1 MiB | The only per-fragment check a receiver makes. |
| Safety ceiling per message (`bytes`) | 256 MiB | A runaway guard against a bug or a hostile peer — **not** a protocol limit. No legitimate message comes near it. |
| Incomplete messages per reassembler | 64 | A new multi-fragment message beyond this is refused; single-fragment messages still pass. |
| Incomplete bytes per reassembler | 512 MiB | Sum of the declared `bytes` of incomplete messages; a new multi-fragment message that would exceed it is refused. |
| Reassembly timeout | 30 s idle | See above. |
| Completed-message memory | 60 s, 4,096 keys | See above. |
| Mailbox listen queue | `SOMAXCONN` (128) | Hop 3 opens one connection per fragment. The mailbox holds at most 16 accepted connections waiting behind the active one; when those are full it stops accepting (it never accepts and closes), so further connections wait in the kernel queue. |
| Socket frame (`MailboxFraming.maxFrameBytes`) | 2 MiB | One fragment per frame on hops 3-4; a longer length prefix drops the connection. |

### The ack exception

Each `port.postMessage` from the extension is one `beginRequest` in the
appex, whose reply comes back on the same port. That reply is a transport
**acknowledgement of one fragment**, not a message, so it is the one thing
on the wire that is never fragmented. It keeps the `tool_response` shape
plus one top-level field, `seq`, echoing the acked fragment's `seq`:
`{ "v": 2, "id": "<fragment id>", "kind": "tool_response", "mcpUuid": "<fragment mcpUuid>", "seq": 0, "ok": true, "result": null }`
on success, or `ok: false` with an `error` when the appex could not forward
the fragment (App Group unreachable, mailbox connect or write failure, or a
mailbox that keeps refusing). Every fragment of a message shares one `id`,
so the extension matches an ack to the fragment waiting for it by `id` and
`seq`: a duplicate or late ack can never release another fragment's wait.
An ack without `seq` is reported as a parse error and resolves nothing.

The appex tells "session gone" from "session busy" before acking:

- No socket file at `<mcpUuid>.sock` (`ENOENT`, or it disappears while
  retrying): the session has ended. The fragment is acked OK and dropped:
  no one is waiting for that session's traffic.
- The socket file exists but `connect(2)` is refused (`ECONNREFUSED`, which
  XNU also returns when the listen queue is full): the appex retries after
  10, 20, 40, 80 and 160 ms (about 0.3 s). If it is still refused while the
  file exists, the ack is an error (`internal_error`), so the extension
  fails the send and sends its error response instead of believing the
  fragment arrived. A socket left behind by a crashed session is reported
  the same way.

Fragments of the
startup hello / heartbeats (sentinel `mcpUuid`) are broadcast to every
session's mailbox and acked after a 300 ms delay that keeps the
`connectNative` port open for a cold-launch `dispatchMessage` (the same
fragments that always got that delay; the routing key identifies them
without opening the payload).

### The four hops

| Hop | Carrier | Per-fragment unit |
|---|---|---|
| 1. App → extension | `SFSafariApplication.dispatchMessage`; Safari delivers it on the `connectNative` port wrapped as `{ name, userInfo }` | `userInfo` is one fragment |
| 2. Extension → appex | `port.postMessage` | one fragment per post; the appex replies with the ack above |
| 3. Appex → app | Unix socket `<groupContainer>/mailboxes/<mcpUuid>.sock`, one transient connection per fragment | one `[u32 BE length][fragment JSON]` frame |
| 4. Worker ↔ shim | Unix sockets `<mcpUuid>.mcp.sock` (JSON-RPC) and `worker.accept.sock` (handshake), both directions | one `[u32 BE length][fragment JSON]` frame |

On hop 4 the fragment layer is applied inside `MCPSocketConnection` /
`MCPSocketClient` `send` / `receive`, so the shim handshake, wake, idle-exit
and retry logic above it sees whole messages. A frame that is not a fragment
at all surfaces as `MCPSocketChannelError.notFragment` (an older peer, see
below). A message over the safety ceiling is refused by `send` before any
byte is written (`messageTooLarge`), so the worker answers that one request
with a JSON-RPC error and the session goes on.

The worker answers every session request it has read: `{"ready": true}`, or
`{"ready": false, "reason": "<shutting_down | duplicate_session | …>"}`. It
never closes a handshake silently; the shim relies on that (below).

### Versions

The app, the appex and the extension's JavaScript ship in one bundle, and the
fragment layer has no version field: there is no mixed-version wire
compatibility to maintain within one installed copy. That is not a guarantee
that only one copy ever talks: Safari loads the extension from whichever copy
of the app LaunchServices registered (a Debug build in DerivedData and the
`/Applications` copy can both be registered), an already-running worker or
appex process can outlive an upgrade, and a background page loaded before an
upgrade keeps its old script until Safari reloads it. What happens when a
pre-fragment build (4187cd8 and earlier) meets this one:

- **New shim, old worker.** The worker is demand-launched and exits only
  after its last session ends, so an MCP client started before the update
  keeps the old worker running. The old worker reads the shim's first
  fragment frame as its `{"mcpUuid": …}` session request; the fragment's
  `mcpUuid` is `local`, which fails its Crockford check, so it refuses and
  closes without a reply. It binds nothing, and the refusal does not touch
  its idle timer. Because this build's worker always replies, the shim
  treats a raw (unfragmented) reply as an older worker at once. A silent
  close is first retried like any other refusal (re-wake, then a back-off of
  100 ms doubling to 1 s, inside the 50 s budget): after the usual update
  sequence (update the app, restart the MCP client) the old worker's last
  session has just ended, so it exits by itself 5 s later (its idle grace),
  launchd starts this build's worker on the next wake, that worker answers,
  and the call succeeds with no error. Only a silent close at least 8 s
  (`MCPShim.silentCloseOutdatedAfter`: the 5 s idle grace plus 3 s) after
  the first silent close of an unbroken run of them means an older worker
  that is staying; any other attempt outcome (a reply, a refusal in words,
  an accept miss, a timeout) ends the run, and the next silent close starts
  a new one. On the back-off above that verdict comes at the silent close
  about 8.5 s after the first (plus each attempt's wake and connect round
  trips). The MCP client then gets a JSON-RPC error: "MCP Connector's
  background helper is still running an older version of the app, so this
  MCP server cannot use it. Quit MCP Connector's background helper
  (Activity Monitor) or toggle it in System Settings → Login Items, then
  retry." The old worker exits by itself once the MCP clients started
  before the update have exited.
- **Old shim, new worker.** The old shim sends its request as a raw frame.
  The worker answers in the old format just long enough to fail fast: a raw
  `{"ready": true}`, then it accepts the shim's relay on `<mcpUuid>.mcp.sock`
  (waiting at most 10 s). A fresh old shim connects its relay on its first
  non-`initialize` line, `notifications/initialized`, so the worker skips
  lines without an `id` (at most 8) and answers the first request with a
  JSON-RPC error carrying that request's `id` ("MCP Connector was updated,
  but this MCP server process is still the older version. Restart Claude
  Code (or Claude Desktop) to pick up the new MCP server."), then closes.
  The old shim writes that error to its client and exits on the close, so
  the client's restart runs this build. The read is bounded: 10 s in total
  across the skipped lines; if no request arrives in time (or only
  notifications do) the worker closes without the error and the old shim
  exits on the close. No mailbox or session is created, a uuid with a live
  session is left alone, and afterwards the worker re-arms its idle-exit
  timer (when no session is live), so a worker that only ever answered old
  shims still exits.
- **Extension, appex and app (hops 1-3).** The old side cannot parse
  fragments, so calls fail with parse errors or time out; nothing is
  misdelivered. Recover by quitting the old processes (or re-running
  `app/scripts/clean-registrations.sh` for stale registrations) so every hop
  runs the same build.

Unreleased checkpoints between 4187cd8 and this build (fragments with the
undirected sentinel on hop 4, acks without `seq`) are not handled: mixing one
with this build stalls instead of failing fast.

## Per-tool shapes

Every one of the 15 registered tools has at least one fixture under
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

The 15 tools (matching `TOOL_NAMES` in `src/shared/protocol.ts`):

```
navigate, tabs_create, tabs_close, tabs_context,
read_page, get_page_text, find, javascript_tool, form_input,
read_console_messages, read_network_requests,
gif_creator, computer, resize_window, browser_batch
```

A call to any other name gets the ordinary unknown-tool error (JSON-RPC
`unknown_tool`).

## Tool schemas

`tests/fixtures/tool-schemas.snapshot.json` (`{ "tools": [...] }`) is the one
source of every tool's name, description and input schema. The app serves it
exactly as it is: `ToolRegistry` loads it from the app bundle's Resources,
`MCPServer` answers `tools/list` with each definition's `description` and
`inputSchema` unchanged, and `tools/call` validates the arguments
(`MCPServer.handleToolsCall`, `ToolRegistry.argumentProblem`) against that same
schema before dispatching, so the view served to clients is the one used to
fast-reject obvious garbage on the Swift side. The TS side reads the same file
(`src/shared/protocol.ts`). There are no addenda, shared notes or schema
overlays on top of it.

Tool names match the Chrome connector's, except that the three tab tools drop
its `_mcp` suffix (Chrome: `tabs_create_mcp`, `tabs_close_mcp`,
`tabs_context_mcp`; served: `tabs_create`, `tabs_close`, `tabs_context`).
Parameter names, types, enums, `required` lists and nesting match the Chrome
connector's wherever it has the same parameter; the three additions are listed
under [Schema additions](#schema-additions). Callers trained on that connector
therefore send the same arguments. `tests/schemas/tool-schemas.test.ts` pins
that structure against the frozen `tests/fixtures/tool-structure.json`.
Descriptions are short and this project's own; the same test caps the total
characters of all descriptions, tool and parameter, at 3,500 (about 2,268 are
served). Detail an agent or maintainer needs beyond a description is in this
document.

Note that `SchemaValidator` (the minimal validator wired in pre-IPC) is
deliberately a subset of JSON-Schema: it understands `type`, `required`,
`properties`, `items`, `enum`, range / length / pattern keywords, and
recurses. It also evaluates `oneOf` (recurses into each arm; exactly
one arm must match — standard JSON-Schema XOR semantics). `pattern` is
**fail-closed**: a regex that does not compile or does not match the value
causes the validator to reject. `anyOf` and `allOf` remain unsupported and
are **silently ignored**. The TS Zod path on the receiving end still
enforces the full shape and remains the definitive gate; the Swift validator
is a fast reject for obvious garbage. Callers relying on `anyOf` / `allOf`
for pre-IPC validation must be aware those keywords pass through unchecked.

### Schema additions

Three additions to the Chrome connector's schemas live directly in the snapshot:

| Tool        | Field               | Schema                                  | Why                                                                                                                                                                                                  |
|-------------|---------------------|-----------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `form_input` | `value`            | `oneOf: [string, boolean, number, string[]]` (the Chrome connector's three arms plus the array arm) | The `<select multiple>` path needs an array form to select several options in one call, with REPLACE semantics: exactly the listed options end up selected. See `src/extension/input/injected-form-input.ts` and the type guard `isStringArray` in `src/extension/input/handlers.ts`. |
| `read_network_requests` | `details` | `type: "string"`, `enum: ["none", "headers", "all"]`, optional (absent means `"all"`) | The TS handler (`ReadNetworkDetails` / `parseDetails` in `src/extension/drains/handlers.ts`) implements it: `"all"` returns `responseHeaders` + `responseBody`, `"headers"` drops `responseBody`, `"none"` drops both. Declaring it in the schema lets clients discover it and lets the pre-IPC validator reject out-of-enum values with `-32602`. |
| `read_network_requests` | `excludeHosts` | `type: "array"`, `items: { type: "string" }`, optional | Drops entries from noisy hosts before the `limit` slice, so the returned entries are the ones the caller wants (see the `read_network_requests` saturation row under [Limitations](#limitations)). |

The `WireProtocolClarityTests` Swift suite checks that arguments are validated
against the served schema, all three additions included. Because the structure
test pins the schemas against `tool-structure.json`, changing an addition
means updating that file too.

## `browser_batch` result shape

`browser_batch` runs in the app (`ToolDispatcher.runBatch`), never in the
extension: each step goes through the same path as that tool called alone —
its input stripped of `_`-prefixed sentinels and checked against the tool's
schema like a top-level call's arguments (a failure is an `invalid_params`
step error), then the native bridge where one applies (`computer` mouse and
keyboard actions, `resize_window`), else its own tool request to the
extension, with its own 30 s response timeout. Steps run one at a time, in
order, and a cancelled call stops before its next step. The params are checked before any step runs: `actions` must be a
non-empty array of `{name, input}` objects, and a nested `browser_batch` is
refused (`invalid_params`, the whole call). The extension answers a
`browser_batch` request with `not_supported`.

`browser_batch` returns `{ results: Array<BatchOk | BatchErr>, stoppedAt? }`.
Each element in the array is one of:

```ts
// Successful step
{ ok: true, name: string, result: unknown }

// Failed step (batch halts here; `stoppedAt` is its index)
{ ok: false, name: string, error: { code: string, message: string, requires?: string, data?: unknown } }
```

A failed step's `error` has the shape of a top-level tool error, whether it
came from the extension or a native bridge.

Each successful step's `result` is post-processed exactly like the same tool
called on its own: a `_fullOutput` is saved and gets its `fullOutput*` file
fields, a `gif_creator` export's `_gifData` is saved and gets `path` /
`filename` (or `saveError`; see [Result data: `gif_creator` export](#result-data-gif_creator-export)),
and screenshots / zooms with `save_to_disk: true` are saved and get `path` (or
`saveError`; see [Result data: `computer` screenshot with `save_to_disk`](#result-data-computer-screenshot-with-save_to_disk)).
The steps share the reply's one inline image budget and one inline text
budget, each in step order: an image over what is left is saved and gets
`path` + `imageNote` instead of being sent (see
[Result data: inline image limit](#result-data-inline-image-limit)), and a
step whose entry is over what is left of the 50,000 bytes of text is saved
and replaced by its retained fields, file fields and note, unless it is no
larger than that replacement (see
[Result data: inline result limit](#result-data-inline-result-limit)). Only
the first over-limit step of each tool carries that tool's advice in its
`fullOutputNote`. An error or stop entry's `message` and `data` are bounded
to 4,000 bytes each. A batch whose reply text would still exceed 58,000 bytes
is saved whole and replaced by one stand-in (see "The batch reply ceiling"
there).
A batch with at least one step that acts on a page also has a top-level
`pageDiff` (with `pageDiffPath` / `pageDiffBytes` when it was saved): one
diff for the whole batch, every tab its acting steps name read right before
the first step and right after the last, fitted after the steps into what is
left of the text budget, before the reply ceiling is checked (see
[Result data: page diff](#result-data-page-diff), which also lists when a
batch has none). To see what a sequence of actions did as one diff, put them
in one batch. In a batch laid out as one text block per step, it is in the
last block, with `stoppedAt`.
`results[i]` belongs to `actions[i]`, including a stop entry (an `invalid_url`
navigate stop sits at the navigate's index). A result that is not an object
passes through unchanged unless it does not fit the text budget, when it is
filed like any other.

The whole batch is one call for saved files: every step is saved first, and no
prune removes any of the batch's files until it returns, even past the caps
of the `page-reads/` folder (50 files per session, 100 MB in all), the
`page-diffs/` folder (20 files per session, 50 MB in all), the
100-file cap of the `screenshots/` folder or the caps of the `recordings/`
folder (20 files, 250 MB in all). Then every saved file is checked: a step whose file no
longer exists loses its file fields and gets `saveError` (`<tool>: the
saved file was removed before the call returned: <path>`) and the
could-not-be-saved `fullOutputNote` — or for a screenshot or a `gif_creator`
export its `path` (and the GIF its `filename`), which
becomes `saveError` (`computer.screenshot: the saved file was removed before
the call returned: <path>`, `gif_creator: …` likewise; an image saved for being over the inline limit
also gets the could-not-be-saved `imageNote`). A returned path always named an
existing file when the batch returned.

### MCP content blocks for a batch with images

A batch in which no step's result has an image `dataUrl` is returned like any
other tool result: one text block holding the whole result as JSON. When at
least one step's result has a top-level `dataUrl` of the form
`data:image/<type>;base64,<data>` (a `computer` screenshot or zoom that fit
the reply's [inline image limit](#result-data-inline-image-limit); an image
over it has already lost its `dataUrl` and gained `path` + `imageNote`), the
content is instead, in step order:

1. for each entry of `results`, one text block whose JSON is that entry plus
   `"step": <0-based index>`, with `dataUrl` removed from its `result`;
2. directly after that text block, when the step had an image, one image block
   `{ "type": "image", "data": "<base64>", "mimeType": "image/<type>" }`;
3. last, only when the batch has fields besides `results` (only
   `stoppedAt` exists), one text block holding exactly those fields, e.g.
   `{"stoppedAt":3}`.

So an image always belongs to the step in the text block just before it, and
no base64 image data is left in any text block. This is the same lifter that
turns a top-level `dataUrl` into a text block plus an image block
(`MCPServer.buildContentBlocks`).

A batch saved whole for exceeding the reply ceiling is instead one text block
(its stand-in) followed by one image block per image the image budget
admitted, in step order: those of the entries marked `"inlineImage": true` in
the saved file. The dispatcher hands those images to the lifter in the
reserved stand-in field `_inlineImages` (`MCPServer.filedBatchImagesField`),
which the lifter removes; it never appears in a text block.

### `navigate` load wait and the `waitedForLoad` flag

`navigate` (standalone, or as a `browser_batch` step) returns only once the
document it loads has finished loading, so the next call or step —
particularly `javascript_tool`, `read_page`, `find` or a `computer` ref
action — runs in the new page, never in the old one; a ref issued before the
navigation is then `ref_stale`. `tabs.update` / `goBack` / `goForward`
resolve as soon as the navigation is queued, and until the new document
commits the tab still holds the old one, so the handler arms a listener on
`tabs.onUpdated` / `tabs.onRemoved` *before* the navigation call
(`armTabLoadWait` in `src/extension/tabs/wait-for-complete.ts`) and returns
on the first `status: "complete"` that follows a sign that the navigation
started (`status: "loading"` or a `url` change). It does not probe the tab's
current status, which right after the call still describes the old page.

- Accepted URLs: `http`, `https`, `file`, `data` and `about:blank`
  (anything else is `invalid_url`, `data.reason` `"disallowed_scheme"`; that
  includes `javascript:`). A URL with no scheme gets `https://`; a path,
  `#fragment` or `?query` starting the string is resolved against the tab's
  current page. A host ending in `.invalid` is refused
  (`data.reason` `"reserved_tld"`); `localhost`, `*.localhost`, `.test`,
  `.example` and single-label hostnames are accepted.
- A fragment navigation within the current document (the URL equals the
  current one apart from its fragment, and has a fragment; or a bare `#…`)
  loads nothing: `navigate` returns at once and the page's refs stay valid.
- No `tabs.onUpdated` event at all within 1.5 s: for a URL, `navigate` fails
  with `invalid_url` (`data.reason` `"no_load_event"`; Safari accepted the
  URL but started no load), which also stops a `browser_batch`; for `back` /
  `forward`, it returns normally (a same-document history entry, or none to
  go to).
- A load that showed activity but did not finish within 10 s, or a tab closed
  mid-load: `navigate` returns with `waitedForLoad: false` in its result. The
  flag is never `true`; it is absent when the wait succeeded.

Example result when the wait timed out:

```json
{ "tabId": 42, "url": "https://example.com", "waitedForLoad": false }
```

After `waitedForLoad: false` the tab may still show the old page, and its
refs may still resolve until the new page commits. Polling
`document.readyState === "complete"` and `location.href` with
`javascript_tool` is the recommended recovery pattern.

## `resize_window` result and window identification

`resize_window` runs in the app (`ToolDispatcher.dispatchResizeWindowNatively`)
for a top-level call and for a `browser_batch` step alike, through
AppleScript: Safari's `browser.windows.update` does not resize the real
window. The extension answers a `resize_window` request with `not_supported`
(`requires: "native_bridge"`), and the app never sends it one: without a window
bridge the app itself fails with `not_supported`.

Safari's AppleScript window ids are not the WebExtension window ids, so the
window is identified by the URL of its selected tab. One extension hop reports
the tab's URL, its WebExtension `windowId` and the selected tab of its window;
the app then runs a single AppleScript that counts the Safari windows whose
selected tab has that URL and resizes only if exactly one does. The window is
addressed by its AppleScript id (never "front window") and is not reordered or
activated. The script reads the window's current bounds first and sets the new
ones from the same top-left corner, so the window keeps its position and only
its size changes.

On success the result is

```json
{ "windowId": 100, "tabId": 1, "width": 1280, "height": 800 }
```

- `windowId` — the WebExtension window id of `tabId`'s window.
- `width`, `height` — the window's size read back from Safari right after the
  resize, not the requested size: a size Safari clamped (to the screen or to
  its minimum window size) shows as different from the request.

Errors, with nothing resized:

| Code                | When                                                                                                                                                                  |
|---------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `invalid_params`    | `width`, `height` or `tabId` missing or not a positive number / integer.                                                                                              |
| `tab_not_found`     | `tabId` names no tab.                                                                                                                                                 |
| `permission_denied` | Automation for Safari not granted (`requires: "apple_events_grant"`).                                                                                                 |
| `tab_mismatch`      | The tab's window cannot be pinned down. `data.reason`: `tab_url_unavailable` (no readable URL yet), `tab_window_unavailable`, `tab_not_selected_in_window` (the tab is not the selected tab of its window, so its URL does not identify the window), `no_window_matches`, `several_windows_match` (two windows show the same URL as their selected tab). `data.requestedTabId` is set on all but the last two. |

The `tab_mismatch` message is `resize_window: the window of tab N cannot be
identified: <why>. Nothing was resized.`; for a tab that is not the selected
tab of its window, `<why>` is `the tab is not the selected tab of its window, so
its URL does not identify its window`, and the message ends `Make it the active
tab of its window first (a computer screenshot of it does), then retry.`, e.g.
`resize_window: the window of tab 7 cannot be identified: the tab is not the
selected tab of its window, so its URL does not identify its window. Nothing was
resized. Make it the active tab of its window first (a computer screenshot of
it does), then retry.`

A window the app cannot identify is never replaced by Safari's front window.

## Contract tests

Four layers keep the protocol from drifting:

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
   changes shape, this script must be updated to match.

4. **Golden fragment fixtures (TS + Swift)** — every file under
   [`tests/contract/fragments/`](../tests/contract/fragments) gives a message
   with the exact fragments the splitter must produce for it, and/or a
   sequence of fragments with the outcome a reassembler must give for each
   (`pending`, `duplicate`, `complete` + bytes, `rejected:<reason>`). The TS
   half is
   [`tests/contract/fragment-fixtures.test.ts`](../tests/contract/fragment-fixtures.test.ts);
   the Swift half,
   [`app/scripts/validate-fragment-fixtures/main.swift`](../app/scripts/validate-fragment-fixtures/main.swift),
   is compiled together with the production `app/Shared/Fragment.swift`
   (no duplicated types) by `bun run validate:swift-fixtures`.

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

1. **Add the tool to the snapshot** (`tests/fixtures/tool-schemas.snapshot.json`)
   with a short description of its own, keeping the total of all descriptions
   within the 3,500-character budget, and to the frozen
   `tests/fixtures/tool-structure.json` (the same test,
   `tests/schemas/tool-schemas.test.ts`, checks both).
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
  [Result data: `computer` click responses — dual-path shapes](#result-data-computer-click-responses--dual-path-shapes).
  New event-dispatching actions should surface `defaultPrevented` the
  same way; do not silently drop the signal.
- **`ok` discriminator** — `tool_response` is a discriminated union on
  `ok`. Never carry both `result` and `error` on one response.
- **`tabId` echo** — actions taking a `tabId` echo it on the result so
  the caller can correlate.
- **Missing tab** — a `tabId` that names no tab is `tab_not_found` for every
  tool that takes one. The extension decides it with one positive probe
  (`requireTab`, `src/shared/tab-probe.ts`) and never from the text of a
  `tabs.get` rejection, which differs between Chrome and Safari.
- **`_`-prefix is the reserved namespace for dispatcher-internal
  sentinels.** Any top-level or nested key in `tools/call`
  `arguments` that starts with `_` is stripped by
  `MCPServer.sanitizeMCPArguments` before the dispatcher sees it.
  The strip is recursive (descends into nested objects and arrays).
  Use this convention when adding a Swift-internal flag like
  `_resolveOnly` or `_snapshot`: MCP clients cannot reach it, but dispatcher-internal
  re-entrant calls (e.g. `dispatchViaSafari` from inside
  `ToolDispatcher`) can. Do not invent public field names with this
  prefix.

### Documenting limitations and leaks

Surfaces that deviate from upstream Chrome behavior or depend on
browser-API gaps go in [Limitations](#limitations). Surfaces that expose
page-internal observable state to the model go in
[Known information leaks](#known-information-leaks). Both lists are part
of the protocol contract.

### The tool snapshot

`tests/fixtures/tool-schemas.snapshot.json` is the one file both languages
read: the TS side imports it (`src/shared/protocol.ts`) and `project.yml`
copies it into the .app's Resources, where `ToolRegistry` loads it. Edit it
there; there is no second copy to keep in step.
