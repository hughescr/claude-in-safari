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

## 1. Build & install the .app (developer flow) [OK]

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
  -derivedDataPath build \
  build
```

This uses the team configured in `project.yml` (`GVYZ6YPF25` for the
maintainer's keychain) and produces a signed .app + signed embedded
.appex. Setting `-derivedDataPath build` puts the output at a
predictable spot: `app/build/Build/Products/Debug/ClaudeSafariConnector.app`
(otherwise xcodebuild buries it under `~/Library/Developer/Xcode/DerivedData/`
and you have to hunt for it).

Install into `/Applications/` with `ditto` from the command line —
**not** Finder drag (Finder can attach a quarantine xattr that triggers
Gatekeeper friction) and **not** `mv` (that removes the build artifact
so a re-install means a re-build):

```bash
ditto build/Build/Products/Debug/ClaudeSafariConnector.app \
      "/Applications/ClaudeSafariConnector.app"
```

`ditto` is the right tool here because it copies and preserves macOS
metadata (resource forks, extended attributes, code-signature
sidecars).

If you don't have access to the configured team and are building
ad-hoc / with a free personal team, append
`CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO`
to the `xcodebuild` invocation **and** complete step 2 below; otherwise
skip step 2.

## 2. Enable Develop → Allow Unsigned Extensions in Safari [PERM, fallback only]

**Skip this step entirely if step 1 used the configured paid team.**
Safari trusts extensions signed by paid Apple Developer teams
(including the configured `GVYZ6YPF25` for the maintainer's keychain)
and loads them with no developer-mode toggle.

Required only when the .appex was built **ad-hoc**
(`CODE_SIGN_IDENTITY=-`) or with a **free personal team** — Safari
treats both as "unsigned" for the purposes of this toggle.

1. Safari → Settings → Advanced → tick **Show Develop menu**.
2. **Develop → Allow Unsigned Extensions**.

Safari resets this every restart; re-toggle if you re-launch Safari.

## 3. Enable Develop → Allow JavaScript from Apple Events [PERM]

In the same Develop menu, tick **Allow JavaScript from Apple Events**.
This is required for the AppleScript-driven back-channel
(`AppleScriptBridge`).

## 4. Open the .app — UI appears [OK]

Launch `ClaudeSafariConnector` from Applications. The window appears
with the **Status** / **Permissions** / **Logs** / **Settings** tabs;
the Status tab is the entry point, there's no separate first-launch
flow.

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

## 7. `tabs_context_mcp` — Safari should auto-launch [OK]

In a new Claude Code session:

```text
Use mcp__claude-in-safari__tabs_context_mcp
```

Expected behaviour:

- If Safari isn't running, the .app's `BrowserLauncher` opens it.
- The tool returns a list of every open tab, each with `url`, `title`,
  and a tab id.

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

Subsequent calls succeed and synthesize real CGEvents at the
foreground app. The .app's Permissions pane has a "Grant access"
button that triggers the same prompt up-front so you don't have to
hit it inside a tool call.

## 14. Stubs — should reject cleanly [STUB]

```text
Use mcp__claude-in-safari__file_upload      # NotSupported
Use mcp__claude-in-safari__upload_image     # NotSupported
Use mcp__claude-in-safari__switch_browser   # NotSupported (single-browser connector)
Use mcp__claude-in-safari__shortcuts_list   # NotSupported
Use mcp__claude-in-safari__shortcuts_execute # NotSupported
```

Each returns a `tool_response` with `ok: false` and `error.code: "not_supported"`.
This is correct for v0.1.0 — see the README's Tools table.

## 15. Logs surface in the UI [OK]

Open the **Logs** tab in the .app. Tool dispatches, mailbox events,
and bridge errors all stream there in real time. Useful for diagnosing
extension-side issues without diving into Safari's Web Extension
inspector.

---

If a step diverges from the expected output above, capture the .app's
Logs tab content and the relevant Safari Develop → Web Extension
Background Page console output before filing a bug.
