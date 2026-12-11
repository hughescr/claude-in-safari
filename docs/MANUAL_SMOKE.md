# Manual smoke test

End-to-end smoke for the connector after a developer-build install. CI
covers the TS gates and the Swift fixture validator; this document
covers the parts that need a real Safari, real macOS permission grants,
and a real Claude Code session.

Each step is annotated:

- **[OK]** expected to work.
- **[PERM]** requires a one-time permission grant.
- **[PARTIAL]** works with a known limitation; see notes.
- **[STUB]** not supported; included so you can confirm the
  rejection is wired through correctly.

## Quick install (notarized) — recommended

```bash
app/scripts/build-and-install.sh
```

This is the **recommended install path** for release testing and
day-to-day use. The script:

1. Prints `git describe --tags --dirty` and refuses a dirty source tree.
   Commit changes first; `--allow-dirty` is a development-only escape.
   Untracked-only dirtiness adds `+untracked` to the displayed source version
   (not the bundle version). Missing release tags or untracked directory/
   symlink/nested-repo paths get clear diagnostics. A cheap preflight validates
   all timeout settings and rejects live processes without `--yes` if stdin
   and stdout are not both TTYs, before the slow build/notarization.
2. Unregisters stale LaunchServices copies without deleting other builds,
   rebuilds the TypeScript bundle (`bun run build`), and regenerates the Xcode
   project (`xcodegen generate`). Generator changes stop the build and list
   files even with `--allow-dirty`; commit/fix the output before retrying.
3. Builds/exports **Release**, signed with `Developer ID Application`, then
   re-checks source fingerprints (Xcode's pre-build runs the generator too),
   unchanged HEAD, and that both app/appex short versions equal the starting
   git version. Any mismatch stops before notarization.
4. Notarizes the .app via `xcrun notarytool` (keychain profile
   `claude-safari-notary`). The `--wait` flag blocks until Apple
   finishes — typically **30 seconds to 5 minutes**.
5. Staples the notarization ticket and validates it.
6. Immediately before installation, lists Safari, Safari Technology Preview
   (conservatively included as a potential extension host), connector UI,
   worker, appex, and stdio shims with PIDs and parent clients, using executable
   identities rather than argv matching. Other builds/test-host processes are
   labelled separately as non-/Applications copies; approval also stops those
   listed processes. It asks once to close them. Browsers still running at the
   quit check receive a timeout-bounded graceful quit; a browser that will not quit
   (for example, an unsaved-work dialog) stops installation rather than being
   force-killed. The worker is booted out; remaining connector processes get
   TERM, then KILL after a bounded wait. Respawns are rechecked/retried;
   an appex-only respawn loop is stopped once more and replacement proceeds.
7. Installs to `/Applications/MCP Connector.app`, unregisters this build's
   archive/export app and appex paths, and runs the stale-registration cleanup
   again. Only the archive/export directories explicitly recreated by this
   invocation are deleted after copying. Other discovered build bundles,
   including parallel agents' TMPDIR products, are unregistered but never
   deleted. The notarized zip remains under `$TMPDIR`.
8. Force-registers the installed app and appex (`lsregister -f`, then
   `pluginkit -a` on the appex), then prints and checks `lsregister -dump` and
   all-version `pluginkit` results, retrying for registration-election lag.
   Only `/Applications` may remain. If the `/Applications` appex is still
   missing after the first check, the installer launches the installed app once
   hidden in the background (`open -g -j`), which makes PlugInKit discover the
   appex; it never launches the app when the appex is already registered. The
   check reports "expected registration missing" and "stale registration
   present" separately, naming the paths, and the final error gives the matching
   remedy (launch the app once and re-check with
   `pluginkit -m -A -v -i com.rungie.claude-in-safari.Extension`, or run
   `app/scripts/clean-registrations.sh`). A newly respawned appex process does
   not fail this check. Failed verification stops before any requested
   `--reset-tcc`, leaving existing consent untouched.
9. Summarizes the git version, installed version, notary submission ID,
   stopped processes, and reconnection/permission next steps.

Use `--yes` to approve shutdown without both stdin/stdout on TTYs (including
when piping output through `tee`). Otherwise a run with live processes fails
without stopping anything; the late re-check still protects against processes
starting after preflight. Cancelling requires re-running the installer; there
is no exported-build reuse mode. To inspect what would be closed without
building or changing anything:

```bash
app/scripts/build-and-install.sh --dry-run-processes
```

`--skip-clean` skips only the pre-build cleanup; post-install cleanup and
verification always run. `--reset-tcc` still opts into resetting Automation
and Accessibility consent after installation. Closing shims disconnects MCP
sessions: reconnect Claude Desktop, ChatGPT, and Claude Code (`/mcp`) after
installing. Reopen Safari and check Settings → Extensions → **MCP Connector**
is enabled, then approve any Automation, Accessibility, or background-helper
permission prompts.

After this completes, Safari loads the extension **WITHOUT** the
"Develop → Allow Unsigned Extensions" toggle. Skip steps 1–2 below
and go directly to step 3.

Prerequisites: Developer ID Application cert in the login keychain,
and notary credentials stored as keychain profile `claude-safari-notary`
(see `app/README.md` "Notarization setup").

## 1. Manual / Debug install (faster, requires toggle) [OK]

> **This path is for inner-loop development** where the notarization
> round-trip (30 s – 5 min) is too slow. The Debug build's extension is
> signed with an `Apple Development` cert (the host .app is left unsigned),
> so Safari's "Allow Unsigned Extensions" toggle (step 2 below) is
> **always required**.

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
maintainer's keychain) to sign the embedded .appex; the host .app is not
signed in Debug. Setting `-derivedDataPath "${TMPDIR}/claude-safari-build"` puts
the output at `${TMPDIR}/claude-safari-build/Build/Products/Debug/MCP Connector.app`.
Note: despite being under `${TMPDIR}`, macOS LaunchServices **does**
auto-index this location — run `app/scripts/clean-registrations.sh`
if Safari shows phantom or duplicate extension entries.

Install into `/Applications/` with `ditto` from the command line —
**not** Finder drag (Finder can attach a quarantine xattr that triggers
Gatekeeper friction) and **not** `mv` (that removes the build artifact
so a re-install means a re-build):

```bash
ditto "${TMPDIR}/claude-safari-build/Build/Products/Debug/MCP Connector.app" \
      "/Applications/MCP Connector.app"
```

`ditto` is the right tool here because it copies and preserves macOS
metadata (resource forks, extended attributes, code-signature
sidecars).

If you built with `-derivedDataPath build` (or any project-relative path),
clean up any stale LaunchServices registration before proceeding:

```bash
app/scripts/clean-registrations.sh
```

This unregisters any `MCP Connector.app` found under `app/build/`,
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
without this toggle when the host .app is signed with a
`Developer ID Application` cert **and** notarized via
`xcrun notarytool`. `Apple Development` certs (what Xcode automatic
signing picks for local development) are treated as untrusted regardless
of paid-team status. The notarized Release install
(`app/scripts/build-and-install.sh`) meets that — see
`app/README.md` "Code signing".

## 3. Enable the extension in Safari [PERM]

Safari → Settings → Extensions → tick **MCP Connector**. (No tool runs
JavaScript through Apple Events, so Safari's "Allow JavaScript from Apple
Events" setting stays off.)

## 4. Open the .app — UI appears [OK]

Launch `MCP Connector` from Applications. The window appears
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
revision and a 17-char build timestamp — e.g. `2.5.0 (2026.05.071230188)`
for a clean Release tag, `2.5.0-dirty-Debug (...)` for a dirty Debug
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
  "command": "/Applications/MCP Connector.app/Contents/MacOS/MCP Connector",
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
  The **first** call does not time out.

This is the win-vs-Chrome moment: the Chrome connector only sees tabs
it opened itself. We see all of them.

## 8. `navigate` to a URL [OK]

```text
Use mcp__claude-in-safari__navigate { "url": "https://example.com", "tabId": <id> }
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
Use mcp__claude-in-safari__javascript_tool { "action": "javascript_exec", "text": "1 + 1", "tabId": <id> }
```

Returns `{ "result": 2, "method": "eval", "pageDiff": "(no changes)" }`.
This exercises the content-script eval path (and, through `pageDiff`, the
`read_page` `_snapshot` hop before and after it; see §22).

## 11. `read_console_messages` after a `console.log` [OK / PARTIAL]

First, run a JS that produces a log:

```text
Use mcp__claude-in-safari__javascript_tool { "action": "javascript_exec", "text": "console.log('hello from smoke')", "tabId": <id> }
```

Then drain:

```text
Use mcp__claude-in-safari__read_console_messages { "tabId": <id> }
```

Expected: an entry whose `args` contain `"hello from smoke"` and
whose `level` is `"log"`.

**[PARTIAL]:** Messages are captured by the content-script `console`
shim. Logs from before the content script loads on a page (i.e. before
the first navigate / before the extension reaches the tab) are not
captured. The shim hooks `log/info/warn/error/debug`.

## 12. `read_network_requests` — page-initiated only [PARTIAL]

```text
Use mcp__claude-in-safari__javascript_tool { "action": "javascript_exec", "text": "fetch('https://example.com')", "tabId": <id> }
Use mcp__claude-in-safari__read_network_requests { "tabId": <id> }
```

Expected: one entry for the `fetch`. **Browser-initiated** requests
(image / CSS / nav itself) will NOT appear — the Safari Web Extension
API doesn't expose Chrome's `chrome.webRequest` equivalent and the
connector instruments `fetch` / `XHR` only. See the README's
Limitations section.

## 13. `computer` — mouse / keyboard [PERM]

```text
Use mcp__claude-in-safari__computer { "action": "type", "text": "hi" }
```

First call: macOS shows the **Accessibility** prompt. Open System
Settings → Privacy & Security → Accessibility and tick
`MCP Connector`. Re-run the tool.

**After granting, quit and relaunch the .app** so the Permissions tab
and the bridges pick up the new TCC state — the Post-Event-access grant
(`CGPreflightPostEventAccess()`) is cached per process and the in-app
status won't refresh otherwise (the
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
posting and restored 10 ms after the final mouseUp (the button is held ~30 ms
between a mouseDown and its mouseUp, so a single click takes ~40 ms in all).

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
(CSS `:hover` applies), and `scroll` (page scrolls at the cursor in
the requested direction — `scroll_direction: "down"` must scroll the page
DOWN, i.e. `window.scrollY` increases; `"up"` must decrease it).

### Verifying the JS fallback (backgrounded Safari)

5. Focus another app (e.g. the terminal), leaving Safari in the background.
6. Call the same `left_click` action.

Expected:
- Result object does **not** contain `"method": "native"`.
- The page sees `isTrusted: false` (JS synthetic DOM event).
- The user's focus is NOT stolen.

### Regression guard — no permission_denied on accessibility-denied machine

7. Revoke the Accessibility permission for `MCP Connector` in
   System Settings → Privacy & Security → Accessibility.
8. Call `left_click` with Safari frontmost.

Expected:
- The tool **succeeds** via the JS fallback (no `permission_denied` error).
- The result has no `"method": "native"` key.

Re-grant Accessibility and relaunch the .app afterwards.

## 15. Stubs — should reject cleanly [STUB]

```text
Use mcp__claude-in-safari__file_upload      # NotSupported
Use mcp__claude-in-safari__switch_browser   # NotSupported (single-browser connector)
Use mcp__claude-in-safari__shortcuts_list   # NotSupported
Use mcp__claude-in-safari__shortcuts_execute # NotSupported
Use mcp__claude-in-safari__upload_image { "coordinate": [10, 10], ... }  # NotSupported (the `ref` form works)
```

Each returns a `tool_response` with `ok: false` and `error.code: "not_supported"`.
See the README's Tools table.

## 16. Logs surface in the UI [OK]

Open the **Logs** tab in the .app. Tool dispatches, mailbox events,
and bridge errors all stream there in real time. Useful for diagnosing
extension-side issues without diving into Safari's Web Extension
inspector.

## 17. `find` text cap — matches truncated at 100 code points [OK]

Navigate to a Wikipedia article that contains the word "the" (or any
other extremely common phrase):

```text
Use mcp__claude-in-safari__navigate { "url": "https://en.wikipedia.org/wiki/Safari_(web_browser)", "tabId": <id> }
Use mcp__claude-in-safari__find { "query": "the", "tabId": <id> }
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
    { "name": "navigate", "input": { "url": "https://httpbin.org/get", "tabId": <id> } },
    { "name": "javascript_tool", "input": { "action": "javascript_exec", "text": "document.location.host", "tabId": <id> } }
  ]
}
```

Expected:
- The `results` array has two entries, both with `ok: true`.
- The second entry's `result.result` is `"httpbin.org"` — not the
  prior page's host. This confirms the `navigate` step returns only once
  the new page has loaded, before the JS step runs.
- The first entry's `result` does **not** carry `waitedForLoad: false`
  (absence means the wait succeeded).

If the JS step returns the wrong host, navigate's load wait is broken.
If the first entry's `result` carries `waitedForLoad: false`, the page
did not finish loading within 10 s (retry).

## 19. `read_network_requests` — `limit: N` returns the N most recent [OK]

Generate 110 fetch requests, then verify ordering:

```text
Use mcp__claude-in-safari__javascript_tool {
  "action": "javascript_exec",
  "text": "for (let i = 0; i < 110; i++) await fetch(`https://httpbin.org/anything/${i}`)",
  "tabId": <id>
}
Use mcp__claude-in-safari__read_network_requests { "limit": 10, "tabId": <id> }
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
  | "/Applications/MCP Connector.app/Contents/MacOS/MCP Connector" --mcp-stdio
```

> The `--mcp-stdio` flag drives the hermetic single-session direct-stdio
> path. Without it a piped stdin routes to the shim (`runShim()`), which
> needs the registered SMAppService worker — see §21.

Expected:
- The response includes tools with a "Safari note" addendum appended to
  their description. The authoritative list is
  `ToolRegistry.safariDescriptionAddenda` in
  `app/ClaudeSafariConnector/ToolRegistry.swift`; it covers 16 tools:
  `browser_batch`, `computer`, `file_upload`, `find`, `get_page_text`,
  `gif_creator`, `javascript_tool`, `navigate`, `read_network_requests`,
  `read_page`, `resize_window`, `shortcuts_execute`, `shortcuts_list`,
  `switch_browser`, `tabs_context`, `upload_image`.
- Each note is separated from the upstream description by a blank
  line and begins with `**Safari note**:`.
- The other four tools (`form_input`, `read_console_messages`,
  `tabs_create`, `tabs_close`) get a `**Safari note**:` holding only the
  shared sentences: the inline-limit sentence (`ToolRegistry.inlineLimitNote`),
  which every tool's note ends with, and, for `form_input`, the `pageDiff`
  sentences before it.
- The tools whose calls can carry `pageDiff` (`computer`, `form_input`,
  `upload_image`, `javascript_tool`, `resize_window`) and
  `browser_batch` have the shared `pageDiff` sentences
  (`ToolRegistry.pageDiffNote`) just before the inline-limit sentence; no
  other tool mentions `pageDiff`.

If a tool is missing its addendum, `ToolRegistry.safariDescriptionAddenda`
was not populated for that entry or `applyAddendum` is failing silently.

## 21. TCC re-attribution: shim → SMAppService worker [PERM / RELEASE GATE]

This is the **on-device validation gate** for the shim/SMAppService-worker
split that re-homes TCC attribution from the launching terminal to
`com.rungie.claude-in-safari` (see
[`TCC_RESPONSIBILITY.md`](TCC_RESPONSIBILITY.md) §4/§6 and
[`ENTITLEMENTS.md`](ENTITLEMENTS.md) §9). It is **non-hermetic** and
**not** run in CI — it requires a real signed install, a granted Login
Item, and a live Safari, so it is a manual release sign-off step.

The worker is **demand-launched via MachServices** (launchd registers the
`group.com.rungie.claude-in-safari.worker.xpc` Mach service — the app-group
prefix is REQUIRED so the sandboxed shim may `bootstrap_look_up` it without an
extra entitlement; a bare `com.rungie.…` name is silently lookup-denied and the
worker never spawns; the LaunchAgent `Label` stays
`com.rungie.claude-in-safari.worker`); the shim's first XPC
`wake` message spawns the worker, `ppid==1`), and the worker **idle-exits**
~5 s after its last shim session drops. It is NOT resident
(`RunAtLoad=false` / `KeepAlive=false`); launchd re-launches it on the next
XPC wakeup. The rendezvous (`worker.accept.sock`) and per-session quartet are
still self-bound by the worker inside the App-Group container.

The hermetic, automated half is already covered: the private-symbol scan
(`app/scripts/verify-no-private-symbols.sh`, invoked by
`build-and-install.sh`) and the `--mcp-stdio` smoke (`app/test/smoke-mcp.sh`).
This section validates the parts no automated test can: real TCC
attribution, the demand-launch/idle-exit lifecycle, and **grant persistence
across a re-launch** (which is bundle-attributed, NOT residency-dependent —
see [`TCC_RESPONSIBILITY.md`](TCC_RESPONSIBILITY.md) §4).

**Pre-flight.**

```bash
# Confirm the worker plist landed inside the bundle (signed inside-out):
ls "/Applications/MCP Connector.app/Contents/Library/LaunchAgents/"
# Expect: com.rungie.claude-in-safari.worker.plist
/usr/libexec/PlistBuddy -c 'Print :AssociatedBundleIdentifiers:0' \
  "/Applications/MCP Connector.app/Contents/Library/LaunchAgents/com.rungie.claude-in-safari.worker.plist"
# Expect: com.rungie.claude-in-safari

# Confirm the plist is the DEMAND-LAUNCH shape (not the old resident one):
PLIST="/Applications/MCP Connector.app/Contents/Library/LaunchAgents/com.rungie.claude-in-safari.worker.plist"
/usr/libexec/PlistBuddy -c 'Print :MachServices' "$PLIST"
# Expect: a dict with key group.com.rungie.claude-in-safari.worker.xpc => true
/usr/libexec/PlistBuddy -c 'Print :RunAtLoad'  "$PLIST"   # Expect: false (or "key does not exist")
/usr/libexec/PlistBuddy -c 'Print :KeepAlive'  "$PLIST"   # Expect: false (or "key does not exist")

# Reset per-bundle TCC and boot out any stale worker for a clean run:
tccutil reset AppleEvents com.rungie.claude-in-safari   || true
tccutil reset Accessibility com.rungie.claude-in-safari || true
launchctl bootout "gui/$(id -u)/com.rungie.claude-in-safari.worker" 2>/dev/null || true
```

(a) **Login Item approval.** Drive any tool from a terminal-launched MCP
session (the shim registers the worker via
`WorkerService.ensureRegistered`). Approve the one-time **"Allow in
Background"** Login Item prompt (or System Settings → General → Login Items
& Extensions). The connector UI's "Background helper" row
(`PermissionsView` / `StatusView`) should read **Enabled**.

(b) **Attribution — both services name "MCP Connector", not the terminal.**
Leave a log observer streaming in a separate terminal:

```bash
log stream --style compact --info --debug \
  --predicate 'subsystem == "com.apple.TCC" OR process == "tccd"'
```

Drive a real `tools/call` that forces an **Apple Event** (e.g.
`resize_window`) AND one that forces a **Post-Event** `CGEvent` (e.g.
`computer` mouse/keyboard). Confirm via System Settings → Privacy &
Security → **Automation** and **Accessibility** that **both** grants are
filed under **MCP Connector** (`com.rungie.claude-in-safari`), NOT iTerm /
node / Terminal. The first prompts should also say "MCP Connector". A
PASS request in the log names `com.rungie.claude-in-safari` as the
responsible/attributed bundle; a FAIL names iTerm/node/Terminal.

(c) **Demand-launch + `ppid==1`.** Before any MCP session, confirm NO worker
is running (it is not resident). Then drive one tool call from a terminal MCP
session — the shim's XPC `wake` demand-launches the worker — and confirm it
is now running as a direct launchd child:

```bash
# Before a session: no worker (demand-launch, RunAtLoad=false).
pgrep -f '/Contents/MacOS/MCP Connector --worker'   # expect: no match

# Drive a tool call in another terminal, THEN:
WPID=$(pgrep -f '/Contents/MacOS/MCP Connector --worker' | head -1)
ps -o ppid= -p "$WPID"   # expect 1 (launchd-spawned via MachServices)
```

(d) **Concurrent-session isolation (validates the §0 quartet).** Run TWO
concurrent terminal MCP sessions (two shims, distinct `mcpUuid`s; ONE
demand-launched worker multiplexes both) and confirm both route tool calls
correctly with no cross-talk — each shim's `tools/call` reaches Safari and
returns to the right client.

(e) **Idle-exit + re-activation, grant persists across re-launch.** The grant is
**bundle-attributed, not residency-dependent** — a freshly demand-launched
worker carries the same `AssociatedBundleIdentifiers`, so prior grants apply
unchanged ([`TCC_RESPONSIBILITY.md`](TCC_RESPONSIBILITY.md) §4). Verify:

1. **Idle-exit.** Disconnect the last session. Within ~5 s the worker exits:
   ```bash
   sleep 7; pgrep -f '/Contents/MacOS/MCP Connector --worker'   # expect: no match
   ```
   (The worker logs `[worker] idle 5.0s; exiting for launchd re-launch`.)
2. **Re-activation + grant persistence.** Start a SECOND session and drive a
   tool that needs Apple Events (`resize_window`) and one that needs
   Post-Event (`computer`). Confirm the shim's XPC wakeup demand-relaunches a
   FRESH worker (`ppid==1` again) AND that it drives Safari **WITHOUT
   re-prompting** — the Automation/Accessibility grants survived the
   idle-exit/re-launch because they are filed under the bundle, not the
   process. **If a re-launched worker re-prompts**, the grant is not
   bundle-stable across re-launch — capture the `tccd` log and escalate
   (this would invalidate the demand-launch model, not just a tuning knob).

PASS on (a)–(e) clears this gate for release.

> Note: there is intentionally NO upgrade/re-registration step.
> `WorkerService.ensureRegistered()` does NOT migrate an older plist — on
> `.enabled` it simply succeeds.
>
> Note: `unregister()`+`register()` on an approved agent is
> **approval-preserving** (verified on-device, macOS 26) — the agent
> returns straight to `.enabled` with no new user prompt. That is the
> mechanism the post-sleep self-heal (`WorkerService.healWedgedJob`) uses
> to re-arm the absent launchd job. See `docs/TCC_RESPONSIBILITY.md` §6/§7.

## 22. `pageDiff` after an acting call [OK]

On a page with a checkbox (`read_page` for its `ref`):

```text
Use mcp__claude-in-safari__form_input { "ref": "<checkbox ref>", "value": true, "tabId": <id> }
Use mcp__claude-in-safari__computer { "action": "wait", "duration": 1, "tabId": <id> }
Use mcp__claude-in-safari__navigate { "url": "https://example.com", "tabId": <id> }
```

Expected:
- `form_input`: `pageDiff` starts `[diff — N% changed]`, and the checkbox's
  line appears as a `- ` line with `"state":{"checked":false}` followed by a
  `+ ` line with `"state":{"checked":true}`.
- `wait`: `pageDiff` is `(no changes)` on a static page.
- `navigate`: no `pageDiff` field.
- Clicking a link with `computer` `left_click`: `pageDiff` is one of its forms
  (which one depends on how far the navigation got by the "after" read, e.g.
  `[diff skipped: the action started loading a new page: <url>]`); a
  following `read_page` shows the new page.
- `/usr/bin/log show --last 5m --info --predicate 'subsystem == "com.rungie.claude-in-safari" AND category == "PageDiff"'`
  shows one line per acting call with the `before`, `action`, `after` and
  `diff` times in ms.

The automated version is `e2e/tools/page-diff.e2e.test.ts`.

---

If a step diverges from the expected output above, capture the .app's
Logs tab content and the relevant Safari Develop → Web Extension
Background Page console output before filing a bug.
