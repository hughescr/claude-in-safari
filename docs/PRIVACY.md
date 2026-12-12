# Privacy Policy — MCP Connector

_Last updated: see `git log docs/PRIVACY.md` for the authoritative timestamp._

This document describes what data MCP Connector accesses, how it
is used, and what controls the user retains. It is the human-readable
companion to the technical "Known information leaks" table in
[`docs/PROTOCOL.md`](PROTOCOL.md#known-information-leaks).

In one sentence: **the connector forwards what you ask Claude to see in
Safari, to Claude, and to nowhere else.**

## Threat model

This connector is designed to give Claude (the model) the same level of
control over Safari that the user has. The model is treated as a TRUSTED
actor, not a threat. It can:

- Navigate to any `http`, `https`, `file` or `data` URL (`navigate` refuses
  other schemes, including `javascript:`; `javascript_tool` runs script
  directly).
- Read all open tabs.
- Run arbitrary JavaScript in any page.
- Submit forms, click buttons (trusted CGEvent events when Accessibility
  is granted; JS synthetic DOM events otherwise), capture screenshots.
- Read cookies, `localStorage`, password fields via DOM access.

**The threat surface is NOT the model. It is:**

1. **Malicious web pages** — pages the user navigates to that try to
   confuse, exploit, or extract data from the connector itself. The
   connector defends against these via input validation, an element-ref
   registry kept in the extension's isolated content-script world (out of
   the page's reach), throwing-getter guards in serializers, redaction in
   capture buffers, and origin checks on `postMessage`.
2. **Malicious local processes** — apps on the user's machine that try
   to impersonate the IPC mailbox or read App Group state. The connector
   defends via App Group sandboxing and signed code requirements.
3. **Resource exhaustion bugs** — model bugs (typos, runaway loops) that
   could exhaust connector memory. The connector defends via bounded
   buffers, depth caps, and timeouts.

**Permissions the user must consciously grant:**

- **Accessibility** (for `computer` keyboard synthesis and the mouse
  trusted CGEvent fast-path) — System Settings → Privacy & Security →
  Accessibility. Keyboard (`type`, `key`) hard-requires this; mouse
  silently falls back to JS synthetic DOM events without it.
- **Apple Events for Safari** (for `resize_window`, the window ordering
  behind `type` / `key`, and the mouse fast-path's front-window URL check)
  — System Settings → Privacy & Security → Automation.

Without these grants, the corresponding tools either fail with
`permission_denied` and a `requires` field pointing to the relevant
grant, or degrade silently (mouse actions fall back to JS synthetic DOM
events when Accessibility is not granted). The connector never bypasses
or works around denied permissions for keyboard actions.

Reviewers (model-based or human) auditing this codebase should treat
"the model can do X via the connector" as by-design rather than a
finding. Concrete vulnerabilities arise only when one of the three
threat surfaces above can subvert connector internals (e.g. a malicious
page that reads or rewrites the isolated-world ref registry, or a local process that bypasses
App Group isolation).

## Data the connector accesses

The connector only accesses what is needed to fulfil a tool call the model
issues to it. Each item below is gated by an explicit tool invocation —
nothing is collected proactively.

| Surface | What is accessed | When |
| --- | --- | --- |
| **Open tabs** | URL, title, and tab id of every tab in the current Safari profile. | On `tabs_context` calls. |
| **Page DOM** | Rendered HTML of the active document, including text content, attribute values, and any `data-*` attributes. | On `read_page`, `get_page_text`, `find`, and `javascript_tool` calls. |
| **Page console output** | `console.log` / `info` / `warn` / `error` / `debug` from the active page after the content script attaches; also uncaught exceptions and unhandled promise rejections, surfaced as `level: 'error'` entries. Stored per-tab in a bounded ring buffer in the extension's background page. Cleared on tab close. | On `read_console_messages` calls; the warnings and errors recorded while a call that acts on a page, or `navigate`, ran are also returned with that call. |
| **Network activity (in-page)** | Page-initiated `fetch` and `XMLHttpRequest` calls — URL, method, status, and a truncated body. **Not** intercepted: navigation, image / CSS / font loads, `WebSocket`, `EventSource`, `navigator.sendBeacon`. Same per-tab ring-buffer pattern as console messages. | On `read_network_requests` calls; the method, URL and status or error of the failed requests recorded while a call that acts on a page, or `navigate`, ran are also returned with that call. |
| **Screenshots** | Visible-viewport pixels of the current Safari tab. Frames are collected only while a `gif_creator` recording is active or for an explicit `computer.screenshot` call; nothing is captured passively. | On `gif_creator` (`start_recording` / `stop_recording` / `export` / `clear`) and `computer.screenshot` calls. |
| **Synthetic input** | Mouse and keyboard events delivered to the active page. **Trusted CGEvent path** (keyboard `type`/`key` always; mouse fast-path when Safari is the key window and URL matches): OS-level events synthesized as CGEvents, which needs the Accessibility pane's Post Event access (`isTrusted: true`). **JS synthetic DOM path** (mouse fallback when the fast-path predicate misses): events injected into the page content world by the extension content script (`isTrusted: false`). The connector synthesizes — it does **not** observe — these events. | On `computer` calls. The trusted CGEvent path additionally requires Accessibility to be granted; the JS fallback runs regardless of Accessibility status. |
| **Bundle paths and config files** | The connector reads (and on first-launch consent, writes) the user's `~/.claude.json` or `~/Library/Application Support/Claude/claude_desktop_config.json` to register itself as an MCP server. The user picks the file via `NSOpenPanel`; the OS returns a sandboxed bookmark. | Once at first launch (or when the user clicks "Connect to Claude"). |

### Redaction

The console and network drains in
[`src/extension/shims/`](../src/extension/shims/) apply best-effort
redaction before buffering:

- `Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, and similar
  credential-bearing headers are replaced with the literal string
  `<redacted>` (lowercase, angle-bracketed) in the network drain. See
  the placeholder constant in
  [`src/extension/shims/network.ts`](../src/extension/shims/network.ts)
  for the authoritative source-of-truth.
- URL query parameters whose names match common credential conventions
  (`api_key`, `apikey`, `access_token`, `token`, `secret`, `password`,
  `auth`) are masked with the same `<redacted>` placeholder.
- Bodies are truncated to a configured byte cap to bound buffer size.

Redaction is best-effort and is **not** a substitute for closing
sensitive tabs before invoking the connector — see [User controls](#user-controls)
below.

## What the connector does with the data

- **Forwards on demand to the Claude model** the user is talking to (via
  the user's local Claude Code or Claude Desktop). The MCP server
  delivers the tool's response over stdio to the same process that
  spawned it.
- **Persists nothing on disk** beyond the user-configured MCP server
  registration (`~/.claude.json` / `claude_desktop_config.json`), the
  security-scoped bookmark used to re-open that config without
  re-prompting (`UserDefaults`), screenshot files written by `computer {
  action: "screenshot", save_to_disk: true }` (when the client explicitly
  requests it, or when a screenshot is too large to send back in the
  reply), GIF files written by `gif_creator` `export`, and any tool result
  too large to send back in the reply (see Data retention below).
- **Does not transmit to any third-party server.** All network egress is
  whatever Claude itself does with the response; the connector has no
  network calls of its own to non-Anthropic infrastructure.

## What the connector does NOT do

- **No analytics or telemetry.** The connector does not phone home,
  count tool calls, log usage, or report crashes to any service.
- **No persistent storage of captured content by default.** Tab snapshots
  and screenshot frames live only in the extension background page's
  process memory, as do request and response bodies of network entries.
  Console and network buffers are also mirrored to the extension's own
  Safari storage (`storage.local`, sandboxed to this extension) so they
  survive Safari unloading the idle background page; that mirror holds
  console entries and network entries without their request/response
  bodies, is capped at about 4 MB (oldest entries dropped first), and is
  cleared with the tab's buffer when the tab closes or the buffer's
  bounded capacity is exceeded. Three exceptions, all written to
  the app's sandbox-container Caches directory and deleted automatically
  (see Data retention below): a `gif_creator` `export` saves the GIF (unless
  `download` is `false`); if the client explicitly passes
  `save_to_disk: true` to `computer { action: "screenshot" }`, the PNG is
  saved, and a screenshot (or zoom) too large to send back in the reply —
  over 5,000,000 bytes of images in one reply — is saved there instead of
  being sent, even without `save_to_disk`; and any tool result that does
  not fit in the 50,000 bytes of text one reply carries (beside the page
  changes and console and request activity sent with it) — a page's tree
  or text, a script's
  value, network requests with their headers and bodies, console output,
  or anything else a tool returned — is saved there instead of being
  sent, so the client can read it from the file. So is the complete page
  tree of a `read_page` longer than the client's `max_chars`, and the
  whole reply of a batch of tool calls whose text would be over
  58,000 bytes.
- **No transmission to any server other than via Claude.** The connector
  is a local IPC bridge — Safari ↔ macOS app ↔ Claude (over stdio). The
  human-talking-to-Claude end of that chain is governed by the user's
  Claude Code / Desktop privacy settings and Anthropic's privacy
  policy, not ours.
- **No access to other apps.** The Apple Events entitlement is scoped
  to Safari only; the connector cannot drive Mail,
  Notes, your password manager, or any other app.
- **No background activity.** The extension's background page is
  spawned only when Safari has the extension enabled and a tool call
  arrives; it idles between calls.

## User controls

The user retains direct, immediate control at every level:

- **Close sensitive tabs** before invoking the connector. `tabs_context`
  returns every open tab in the current profile, including tabs the model
  did not open.
- **Decline Accessibility permission** to disable keyboard input synthesis
  (`type`, `key` return `permission_denied` with `requires:
  "accessibility_grant"`) and the trusted CGEvent mouse fast-path (which
  silently degrades to JS synthetic DOM events — mouse actions continue
  to work, but with `isTrusted: false`). To fully disable input synthesis,
  also disable the Safari extension (see below).
- **Decline Apple Events permission** for Safari to disable `resize_window`
  and the window ordering behind `type` / `key`; without it the mouse
  fast-path's front-window check fails and mouse actions use the JS
  fallback.
- **Disable the Safari extension** in Settings → Extensions to halt all
  tab/DOM/console/network access. The MCP server can still be
  registered with Claude, but every tool call will fail because the
  extension side of the IPC has nothing listening.
- **Quit the app** to close the IPC mailbox; subsequent tool calls fail
  fast.
- **Reset onboarding** via the SwiftUI Settings → Reset button to
  forget the saved bookmark and re-prompt next launch.
- **Inspect what is captured** via Safari → Develop → Web Extension
  Background Pages to see the live ring buffers in the background-page
  inspector.

## Data retention

| Surface | Retention |
| --- | --- |
| Per-tab console buffer | Bounded ring in background-page memory, mirrored to the extension's Safari `storage.local` (capped at about 4 MB across all buffers, oldest dropped first); cleared on tab close. |
| Per-tab network buffer | Same, except the `storage.local` mirror omits request and response bodies (they stay in memory only). |
| Recording frames (`gif_creator`) | In-memory only. Each capture (a PNG image at the browser's resolution) is encoded into the recording's GIF on your Mac, in a worker of the extension, as it is captured, and released then; until then it waits in a queue of at most 100 MB, and one capture's image data is kept to recognise an unchanged screen until the recording stops or fails. The GIF (at most 50 MB) is kept until `clear`, a new recording of the tab, navigation or tab close; a recording is bounded by `MAX_FRAMES` and `MAX_RECORDING_MS`. Frames are taken only while the recorded tab is the active tab of its window, checked just before and just after each capture; if you switch the window to another tab and back between those two checks (a fraction of a second), that one frame can hold the other tab's pixels. |
| Tool call inputs / outputs | Not buffered; pass through to Claude immediately (except the saved files below). |
| Bookmark to user's Claude config | Persisted in `UserDefaults` for the .app bundle. Cleared by the Settings "Reset" button. |
| MCP server registration | Persisted in the user's `~/.claude.json` or `claude_desktop_config.json`. The user controls this file. |
| Screenshot files (`save_to_disk: true`, or too large to send back) | Written to the app sandbox-container Caches (`~/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/screenshots/`) when the client explicitly requests it, and also, without a request, when a screenshot or zoom does not fit in the reply: one reply carries at most 5,000,000 bytes of images, and an image over that is saved and its file path returned instead. Readable only by your user account. Excluded from Time Machine / iCloud backups. Auto-pruned: files older than 24 hours are removed after each write, and the directory is capped at 100 files (oldest deleted first; a single request, such as one batch, can go over the cap). A save cut off by a crash or forced quit can leave a hidden partial file; it is removed when the app's background helper next starts, or by any later save once it is more than 24 hours old. No manual purge UI is provided; the OS may also evict this directory at any time as it is standard Caches storage. |
| GIF recordings (`gif_creator` `export`) | An exported recording (an animated GIF of the tab's visible pixels, at most 50,000,000 bytes) is written to the app sandbox-container Caches (`~/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/recordings/`) and its file path returned; nothing is written for an `export` with `download: false`. The file is named after the `filename` the client passed, else `recording-<timestamp>.gif`. Readable only by your user account. Excluded from Time Machine / iCloud backups. Auto-pruned: files older than 24 hours are removed after each export, and the directory is capped at 20 files and 250 MB (oldest deleted first). A save cut off by a crash or forced quit can leave a hidden partial file; it is removed when the app's background helper next starts, or by any later export once it is more than 24 hours old. No manual purge UI is provided; the OS may also evict this directory at any time. |
| Results too large to send back (any tool), and full page trees of a `read_page` longer than its `max_chars` | Written to the app sandbox-container Caches (`~/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/page-reads/`) whenever a tool's result does not fit in the 50,000 bytes of text one reply carries (beside the page changes and console and request activity sent with it), instead of being sent: the complete tree or text of a page (up to 5,000,000 bytes of text, or 5,000,000 characters of tree data, per file), the value a `javascript_tool` script returned, as the connector serialises it (up to 5,000,000 bytes), and for every other tool the whole result as it would have been sent — including network requests with their headers and bodies (`read_network_requests`), console output (`read_console_messages`), and tab titles and addresses (`tabs_context`). The complete tree of a `read_page` longer than its `max_chars` is saved there too, and so is the whole reply of a batch of tool calls (`browser_batch`) whose text would be over 58,000 bytes, without its images. File names contain only a random session id, the tool name and a timestamp, never the page's address or title. Readable only by your user account, and excluded from Time Machine / iCloud backups. Deleted when the Claude session that made the call ends; a call still finishing when its session ends saves nothing. Files older than 1 hour are also removed whenever another result is saved, and when the app's background helper starts it removes every file saved before it started, except files of sessions it is serving (which clears files left behind by a crash, including the hidden partial file of a save that a crash or forced quit cut off). Each Claude session keeps at most 50 files there and the directory at most 100 MB (oldest deleted first), so a later saved result can remove an older file before its session ends: by the same session once it has more than 50, or by any session when the total passes 100 MB. A single request (such as one batch) can go over the cap; its files are kept until it returns. The OS may also evict this directory at any time. |
| Page changes too large to send back (`pageDiff`) | After a tool call that acts on a page, the lines of the page's element tree that changed (element names, text, values and states) are sent back with the result; when they are over what is left of the 50,000-byte reply text limit they are written instead to the app sandbox-container Caches (`~/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/page-diffs/`) and the file path is returned. File names contain only a random session id, `pageDiff` and a timestamp. Readable only by your user account, and excluded from Time Machine / iCloud backups. Deleted when the Claude session that made the call ends; also removed after 1 hour, when the app's background helper starts (except files of sessions it is serving), and when a session keeps more than 20 of them or the directory passes 50 MB (oldest deleted first). The OS may also evict this directory at any time. |

No other page or user data lands on disk.

## Third-party services

**None.** The connector communicates only with:

- **Safari** (via the Web Extension API and Apple Events).
- **The user's Claude Code or Claude Desktop client** (via stdio MCP).
- **The local filesystem** for the user-selected config file and the
  bookmark store, both governed by the macOS sandbox and security-scoped
  bookmark grant, and for the saved screenshots, GIF recordings and results
  too large to send back in the app's own Caches directory (see Data
  retention).

Anthropic's Claude API receives whatever the model is shown — that
relationship is governed by Anthropic's own privacy policy
(<https://www.anthropic.com/legal/privacy>), not this document. The
connector does not have its own API key, account, or analytics
identifier.

## Reporting concerns

Privacy-related issues should be reported via the project's GitHub
issues tracker. If you discover a leak that materially diverges from
this document or from
[`docs/PROTOCOL.md`](PROTOCOL.md#known-information-leaks), please file
it; protocol-level surfaces require a documentation update before
landing.
