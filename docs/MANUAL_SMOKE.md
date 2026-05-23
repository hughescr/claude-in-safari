# Manual smoke test

End-to-end smoke for the connector after a developer-build install. CI
covers the TS gates and the Swift fixture validator; this document
covers the parts that need a real Safari, real macOS permission grants,
and a real Claude Code session.

Each step is annotated:

- **[OK]** known-working in v0.1.0.
- **[PERM]** requires a one-time permission grant.
- **[PARTIAL]** known-degraded in v0.1.0; see notes.
- **[STUB]** not yet implemented; included so you can confirm the
  rejection is wired through correctly.

## Quick install (notarized) — recommended

```bash
app/scripts/build-and-install.sh
```

This is the **recommended install path** for release testing and
day-to-day use. The script:

1. Rebuilds the TypeScript extension bundle (`bun run build`).
2. Regenerates the Xcode project (`xcodegen generate`).
3. Builds the **Release** configuration, signed with the
   `Developer ID Application` cert.
4. Notarizes the .app via `xcrun notarytool` (keychain profile
   `claude-safari-notary`). The `--wait` flag blocks until Apple
   finishes — typically **30 seconds to 5 minutes**.
5. Staples the notarization ticket and validates it.
6. Unregisters stale build artifacts from LaunchServices.
7. Installs to `/Applications/ClaudeSafariConnector.app`.
8. Refreshes the LaunchServices registration for the new copy.

After this completes, Safari loads the extension **WITHOUT** the
"Develop → Allow Unsigned Extensions" toggle. Skip steps 1–2 below
and go directly to step 3.

Prerequisites: Developer ID Application cert in the login keychain,
and notary credentials stored as keychain profile `claude-safari-notary`
(see `app/README.md` "Notarization setup").

## 1. Manual / Debug install (faster, requires toggle) [OK]

> **This path is for inner-loop development** where the notarization
> round-trip (30 s – 5 min) is too slow. The Debug build is signed
> with an `Apple Development` cert, so Safari's "Allow Unsigned
> Extensions" toggle (step 2 below) is **always required**.

From a clean checkout:

```bash
bun install
bun run build
cd app
xcodegen generate
xcodebuild \
  -project ClaudeSafariConnector.xcodeproj \
  -scheme ClaudeSafariConnector \
  -configuration Debug \
  -derivedDataPath "${TMPDIR}/claude-safari-build" \
  build
```

This uses the team configured in `project.yml` (`GVYZ6YPF25` for the
maintainer's keychain) and produces a signed .app + signed embedded
.appex. Setting `-derivedDataPath "${TMPDIR}/claude-safari-build"` puts
the output at `${TMPDIR}/claude-safari-build/Build/Products/Debug/ClaudeSafariConnector.app`.
Note: despite being under `${TMPDIR}`, macOS LaunchServices **does**
auto-index this location — run `app/scripts/clean-registrations.sh`
if Safari shows phantom or duplicate extension entries.

Install into `/Applications/` with `ditto` from the command line —
**not** Finder drag (Finder can attach a quarantine xattr that triggers
Gatekeeper friction) and **not** `mv` (that removes the build artifact
so a re-install means a re-build):

```bash
ditto "${TMPDIR}/claude-safari-build/Build/Products/Debug/ClaudeSafariConnector.app" \
      "/Applications/ClaudeSafariConnector.app"
```

`ditto` is the right tool here because it copies and preserves macOS
metadata (resource forks, extended attributes, code-signature
sidecars).

If you previously built with `-derivedDataPath build` (the old default),
clean up any stale LaunchServices registration before proceeding:

```bash
app/scripts/clean-registrations.sh
```

This unregisters any `ClaudeSafariConnector.app` found under `app/build/`,
`${TMPDIR}/claude-safari-build/`, and
`~/Library/Developer/Xcode/DerivedData/ClaudeSafariConnector-*`.
Run it any time Safari shows a wrong-path extension or lists the
extension twice.

If you don't have access to the configured team and are building
ad-hoc / with a free personal team, append
`CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO`
to the `xcodebuild` invocation. Either way, proceed to step 2 below.

## 2. Enable Develop → Allow Unsigned Extensions in Safari [PERM]

> **Skip this step** if you installed via `app/scripts/build-and-install.sh`
> (the notarized Release path). The toggle is only needed for Debug
> builds signed with `Apple Development`.

This step is required for **all Debug / local builds** — including
paid-team builds. Safari does not trust the `Apple Development` cert
that automatic signing produces for local builds; `spctl -a` rejects it
with "origin=Apple Development: …". Free personal team and ad-hoc
builds (`CODE_SIGN_IDENTITY=-`) need the toggle for the same reason.

1. Safari → Settings → Advanced → tick **Show Develop menu**.
2. **Develop → Allow Unsigned Extensions**.

Safari resets this every restart; re-toggle if you re-launch Safari.

**Why:** Safari's Web Extension trust model only loads extensions
without this toggle when the host .app is either (a) distributed via
the Mac App Store, or (b) signed with a `Developer ID Application`
cert **and** notarized via `xcrun notarytool`. `Apple Development`
certs (what Xcode automatic signing picks for local development) are
treated as untrusted regardless of paid-team status. The notarized
Release install (`app/scripts/build-and-install.sh`) is path (b) — see
`app/README.md` "Code signing".

## 3. Enable Develop → Allow JavaScript from Apple Events [PERM]

In the same Develop menu, tick **Allow JavaScript from Apple Events**.
This is required for the AppleScript-driven back-channel
(`AppleScriptBridge`).

## 4. Open the .app — UI appears [OK]

Launch `ClaudeSafariConnector` from Applications. The window appears
with the **Status** / **Permissions** / **Logs** / **Settings** tabs;
the Status tab is the entry point, there's no separate first-launch
flow.

**Toolbar button (surfacing the UI from a live Claude session):** Once the
extension is enabled and Claude Code is running with `claude-in-safari` as an
MCP server, clicking the toolbar button in Safari raises the connector window.
The mechanism is a native-message signal, not a URL-scheme tab:

- **With a live Claude session (MCP-server process running):** The toolbar click
  sends `{ type: "csc:show-ui" }` to the native host via `sendNativeMessage`.
  The `.appex` handler detects this signal and calls `notify_post` to broadcast
  a Darwin notification across the App Group sandbox boundary. Every running
  MCP-server process receives the notification and calls `navigateTo(.status)`,
  which lazily builds the UI window and raises it. The JSON-RPC loop continues
  uninterrupted on its background thread.
- **No active Claude session (no MCP process running):** The `sendNativeMessage`
  call finds no running host and is a silent no-op. No window appears. This is
  expected — the toolbar button is only useful during an active session.

If the window does not appear when clicking the toolbar button while a Claude
session is active, run `app/test/smoke-toolbar.sh` to reproduce and diagnose
the regression.

The **Settings** tab's `Version` row should show the git-tag
revision and a 17-char build timestamp — e.g. `1.0.0 (2026.05.071230188)`
for a clean Release tag, `1.0.0-dirty-Debug (...)` for a dirty Debug
build. This is stamped by `app/Build Scripts/Set-Bundle-Version.zsh`
during `xcodebuild`; if you see `0.1.0 (1)` the script didn't run.

Click **Connect to Claude** on the **Status** tab (or any of the
per-install **Register…** buttons in the "Claude installs" section at
the bottom of the same tab):

- A **security-scoped open panel** appears, defaulting to the user's
  HOME with hidden files visible.
- Pick `~/.claude.json` (or `~/Library/Application Support/Claude/claude_desktop_config.json`
  for Claude Desktop).
- The .app merges its `mcpServers` entry into the file and persists a
  security-scoped bookmark so re-launches don't re-prompt.

If you cancel the panel, the app falls back to copying a `claude mcp add ...`
command to the clipboard and reports `copiedCommandToClipboard`.

## 5. Verify the entry was added [OK]

```bash
cat ~/.claude.json | jq '.mcpServers."claude-in-safari"'
```

Expected output:

```json
{
  "type": "stdio",
  "command": "/Applications/ClaudeSafariConnector.app/Contents/MacOS/ClaudeSafariConnector",
  "args": []
}
```

`type: "stdio"` is the transport discriminator newer Claude Code
versions require. The installer owns this key alongside `command`
and `args` and re-applies it on every registration.

After the entry is written, the **Status** tab reflects the new state
in two places: the detail card at the top shows
"Registered at /Users/.../.claude.json" with a green check, and the
"Claude installs" list at the bottom shows a green **Installed** badge
next to the install you just registered with the action button now
labelled "Re-register…". If the .app later moves (e.g. dev build →
/Applications copy), the badge turns into an orange **Path mismatch**
pill and the button becomes "Update path…", which re-runs the merge
so `command` points at the new binary.

## 6. Restart any running Claude Code session [OK]

Quit and re-open Claude Code so it picks up the new `mcpServers`
entry. Tools appear under `mcp__claude-in-safari__*`.

## 7. `tabs_context` — Safari should auto-launch [OK]

In a new Claude Code session, with Safari **quit**:

```text
Use mcp__claude-in-safari__tabs_context
```

Expected behaviour:

- If Safari isn't running, the host pro-actively launches it and waits
  up to 25 s for the extension's background page to send its Hello
  handshake (the "bg page is ready" signal).
- Once the bg page is ready the tool request is dispatched and returns
  a list of every open tab with `url`, `title`, and a tab id.
- Cold-launch total round-trip is typically 8–15 s (Safari boot +
  extension load + bg-page init), well within the 30 s request timeout.
  The **first** call no longer times out; retry is no longer needed.

This is the win-vs-Chrome moment: the Chrome connector only sees tabs
it opened itself. We see all of them.

## 8. `navigate` to a URL [OK]

```text
Use mcp__claude-in-safari__navigate { "url": "https://example.com" }
```

The active Safari tab loads `https://example.com` and the tool
resolves once the load completes.

## 9. `get_page_text` on the active tab [OK]

```text
Use mcp__claude-in-safari__get_page_text
```

Returns the visible text of the current page.

## 10. `javascript_tool` — run `1 + 1` [OK]

```text
Use mcp__claude-in-safari__javascript_tool { "code": "1 + 1" }
```

Returns `{ "result": 2 }` (or the structured equivalent — see the
upstream tool's schema). This exercises the content-script eval path.

## 11. `read_console_messages` after a `console.log` [OK / PARTIAL]

First, run a JS that produces a log:

```text
Use mcp__claude-in-safari__javascript_tool { "code": "console.log('hello from smoke')" }
```

Then drain:

```text
Use mcp__claude-in-safari__read_console_messages
```

Expected: an entry whose `args` contain `"hello from smoke"` and
whose `level` is `"log"`.

**[PARTIAL]:** Messages are captured by the content-script `console`
shim. Logs from before the content script loads on a page (i.e. before
the first navigate / before the extension reaches the tab) are not
captured. The shim hooks `log/info/warn/error/debug`.

## 12. `read_network_requests` — page-initiated only [PARTIAL]

```text
Use mcp__claude-in-safari__javascript_tool { "code": "fetch('https://example.com')" }
Use mcp__claude-in-safari__read_network_requests
```

Expected: one entry for the `fetch`. **Browser-initiated** requests
(image / CSS / nav itself) will NOT appear — the Safari Web Extension
API doesn't expose Chrome's `chrome.webRequest` equivalent and the
v0.1.0 connector instruments `fetch` / `XHR` only. See the README's
Limitations section.

## 13. `computer` — mouse / keyboard [PERM]

```text
Use mcp__claude-in-safari__computer { "action": "type", "text": "hi" }
```

First call: macOS shows the **Accessibility** prompt. Open System
Settings → Privacy & Security → Accessibility and tick
`ClaudeSafariConnector`. Re-run the tool.

**After granting, quit and relaunch the .app** so the Permissions tab
and the bridges pick up the new TCC state — `AXIsProcessTrusted()` is
cached per process and the in-app status won't refresh otherwise (the
Refresh button can't bypass the cache).

Subsequent calls succeed and synthesize real CGEvents delivered via
`CGEvent.postToPid(safariPid)` — Safari receives the keystrokes in the
background; the foreground app does not change. The .app's Permissions
pane has a "Grant access" button that triggers the same prompt up-front
so you don't have to hit it inside a tool call.

## 14. `computer` — trusted mouse (key-window fast-path) [OK]

When the **target tab's Safari window is already the key window** (frontmost
app, front Safari window), click/hover/scroll are dispatched via the HID
event tap (`event.post(tap: .cghidEventTap)`, `isTrusted: true`) rather than
synthetic DOM events. Sites that gate on `isTrusted` (anti-bot, native menus)
respect these events. The cursor is warped to the target coordinate before
posting and restored ~10 ms later.

### Verifying the fast-path fires

1. Navigate Safari to a test page (e.g. `about:blank`).
2. Keep Safari frontmost and the target tab's window at the front.
3. In Claude Code, open the JS console for that tab to monitor events.
4. Call a scoped mouse action:

```text
Use mcp__claude-in-safari__computer { "action": "left_click", "coordinate": [400, 300], "tabId": <id> }
```

Expected:
- Result object contains `"method": "native"`.
- The page's `mousedown` / `click` events show `event.isTrusted === true`.

Repeat with `right_click`, `double_click`, `triple_click`, `hover`
(CSS `:hover` now applies), and `scroll` (page scrolls at the cursor in
the requested direction — `scroll_direction: "down"` must scroll the page
DOWN, i.e. `window.scrollY` increases; `"up"` must decrease it).

### Verifying the JS fallback (backgrounded Safari)

5. Focus another app (e.g. the terminal), leaving Safari in the background.
6. Call the same `left_click` action.

Expected:
- Result object does **not** contain `"method": "native"`.
- The page sees `isTrusted: false` (JS synthetic DOM event — unchanged behavior).
- The user's focus is NOT stolen.

### Regression guard — no permission_denied on accessibility-denied machine

7. Revoke the Accessibility permission for `ClaudeSafariConnector` in
   System Settings → Privacy & Security → Accessibility.
8. Call `left_click` with Safari frontmost.

Expected:
- The tool **succeeds** via the JS fallback (no `permission_denied` error).
- The result has no `"method": "native"` key.

Re-grant Accessibility and relaunch the .app afterwards.

## 15. Stubs — should reject cleanly [STUB]

```text
Use mcp__claude-in-safari__file_upload      # NotSupported
Use mcp__claude-in-safari__upload_image     # NotSupported
Use mcp__claude-in-safari__switch_browser   # NotSupported (single-browser connector)
Use mcp__claude-in-safari__shortcuts_list   # NotSupported
Use mcp__claude-in-safari__shortcuts_execute # NotSupported
```

Each returns a `tool_response` with `ok: false` and `error.code: "not_supported"`.
This is correct for v0.1.0 — see the README's Tools table.

## 16. Logs surface in the UI [OK]

Open the **Logs** tab in the .app. Tool dispatches, mailbox events,
and bridge errors all stream there in real time. Useful for diagnosing
extension-side issues without diving into Safari's Web Extension
inspector.

## 17. `find` text cap — matches truncated at 100 code points [OK]

Navigate to a Wikipedia article that contains the word "the" (or any
other extremely common phrase):

```text
Use mcp__claude-in-safari__navigate { "url": "https://en.wikipedia.org/wiki/Safari_(web_browser)" }
Use mcp__claude-in-safari__find { "pattern": "the" }
```

Expected:
- Each match object's `text` field is at most ~100 characters
  (code points; the injected finder truncates at 100 code points and
  appends `…`).
- No `<script>` or `<style>` content appears in any `text` value —
  the finder skips non-visible nodes.

If `text` fields are longer than ~100 characters, the truncation
regression was introduced. If script/style text appears, the DOM
traversal filter regressed.

## 18. `browser_batch` navigate-then-JS sees the loaded page [OK]

```text
Use mcp__claude-in-safari__browser_batch {
  "actions": [
    { "name": "navigate", "input": { "url": "https://httpbin.org/get" } },
    { "name": "javascript_tool", "input": { "code": "document.location.host" } }
  ]
}
```

Expected:
- The `results` array has two entries, both with `ok: true`.
- The second entry's `result.result` is `"httpbin.org"` — not the
  prior page's host. This confirms the batch handler waits for the
  navigation to complete before executing the JS step.
- The first entry does **not** carry `waitedForLoad: false`
  (absence means the wait succeeded).

If the JS step returns the wrong host, the post-navigate load-wait is
broken. If the first result carries `waitedForLoad: false`, the tab
load timed out (increase the timeout or retry).

## 19. `read_network_requests` — `limit: N` returns the N most recent [OK]

Generate more than 100 fetch requests so the default limit applies,
then verify ordering:

```text
Use mcp__claude-in-safari__javascript_tool {
  "code": "for (let i = 0; i < 110; i++) await fetch(`https://httpbin.org/anything/${i}`)"
}
Use mcp__claude-in-safari__read_network_requests { "limit": 10 }
```

Expected:
- Exactly 10 entries are returned.
- The 10 URLs end with `/anything/100` through `/anything/109`
  (the 10 most recent — not `/anything/0` through `/anything/9`).
- `cleared: false` (the buffer is intact for a follow-up call).

If the 10 oldest requests appear instead of the 10 newest, the
`slice(-N)` tail-selection logic regressed.

## 20. Safari addenda appear on `tools/list` [OK]

```text
Use mcp__claude-in-safari__tabs_context  (then inspect the MCP tool list)
```

Or query the MCP server directly:

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  | /Applications/ClaudeSafariConnector.app/Contents/MacOS/ClaudeSafariConnector
```

Expected:
- The response includes tools with a "Safari note" addendum appended to
  their description. The authoritative list is
  `ToolRegistry.safariDescriptionAddenda` in
  `app/ClaudeSafariConnector/ToolRegistry.swift`; currently that covers
  15 tools: `computer`, `file_upload`, `find`, `get_page_text`,
  `gif_creator`, `javascript_tool`, `navigate`, `read_network_requests`,
  `read_page`, `resize_window`, `shortcuts_execute`, `shortcuts_list`,
  `switch_browser`, `tabs_context`, `upload_image`.
- Each addendum is separated from the upstream description by a blank
  line and begins with `**Safari note**:`.
- Tools not listed in `safariDescriptionAddenda` carry no addendum text
  (currently: `browser_batch`, `form_input`, and the six stub/batch tools
  not in the list above). Check the registry for the up-to-date set.

If a tool is missing its addendum, `ToolRegistry.safariDescriptionAddenda`
was not populated for that entry or `applyAddendum` is failing silently.

---

If a step diverges from the expected output above, capture the .app's
Logs tab content and the relevant Safari Develop → Web Extension
Background Page console output before filing a bug.
