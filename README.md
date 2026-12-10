# MCP Connector

> Port of Anthropic's Claude in Chrome to Safari, distributed as a single Mac App Store `.app`.

## What it is

MCP Connector exposes 20 MCP tools that mirror Anthropic's
`mcp__claude-in-chrome__*` connector, but drives Safari instead of Chrome.
The tools are registered under the prefix `mcp__claude-in-safari__*` and
have **character-for-character identical** names, descriptions, and JSON
schemas — so any model that already knows Claude in Chrome can drive this
connector without prompt changes. Because it's a standard MCP stdio
server, any MCP client — Claude Code, Claude Desktop, Codex, opencode,
Cursor, and others — can drive it.

The whole thing ships as one Mac App Store-style `.app`. That bundle
embeds a Safari Web Extension (`.appex`) and the .app's main binary
doubles as both the SwiftUI settings/onboarding UI **and** the stdio MCP
server that your MCP client spawns. Switching modes happens at launch
based on whether stdin is a TTY.

Wins over the Chrome connector:

- **Auto-launches Safari** if it isn't running — no manual setup.
- **Sees every open tab**, not just tabs the connector opened itself.
- Native bridges (Accessibility / Apple Events) drive real OS-level
  mouse, keyboard, and JavaScript so the `computer` tool works against
  any page, not just connector-loaded pages.

## Status

Active development. Version `0.1.0`.
Targets **Safari 16+** and **macOS 13+**.

## Install (eventual)

Mac App Store link: _TBD — will be added on first AppStore release._

## Install (developer)

Prerequisites:

- **Xcode 15+** with the macOS 13 SDK.
- **Bun ≥ 1.3.12.**
- **Homebrew tools:**

  ```bash
  brew install xcodegen swift-format swiftlint
  ```

Build and install:

```bash
git clone https://github.com/hughescr/claude-safari-connector.git
cd claude-safari-connector
bun install
bun run build                    # builds the TS bundle into app/Extension/Resources/
cd app
xcodegen generate                # regenerates ClaudeSafariConnector.xcodeproj
open ClaudeSafariConnector.xcodeproj
```

Build the `ClaudeSafariConnector` target in Xcode (or run
`xcodebuild -scheme ClaudeSafariConnector build` from `app/`).

The .app icon (asset catalog under
`app/ClaudeSafariConnector/Assets.xcassets/AppIcon.appiconset/`) and the
Safari Web Extension toolbar icon (manifest `icons` /
`action.default_icon`, sourced from `src/extension/assets/icons/`) are
checked in and wired up — no extra steps. See
[`app/README.md`](app/README.md#app-icon) for the layout.

Xcode signs the .app and embedded extension automatically using the
configured team. **All local developer builds — including paid-team
ones — require the Safari "Allow Unsigned Extensions" toggle** (Develop
menu → Allow Unsigned Extensions) because automatic signing uses an
`Apple Development` certificate, which Safari treats as untrusted. The
toggle resets on each Safari restart. See
[`app/README.md#code-signing`](app/README.md#code-signing) for the
full explanation and the distribution paths that skip the toggle.

## Configure your MCP client

The connector is a standard MCP stdio server, so any MCP client can use
it. The .app's first-launch UI offers two automatic ways to register it
with Claude Code or Claude Desktop:

1. **Security-scoped picker.** Click "Connect to Claude", pick your
   `~/.claude.json` (Claude Code) or
   `~/Library/Application Support/Claude/claude_desktop_config.json`
   (Claude Desktop), and the app merges its `mcpServers` entry in. The
   chosen file's bookmark is persisted so re-launches don't re-prompt.
2. **Clipboard fallback.** If you cancel the picker, the app copies a
   one-line `claude mcp add` command to your clipboard for you to paste
   in a terminal.

Manual fallback (no UI required):

```bash
claude mcp add claude-in-safari "/Applications/MCP Connector.app/Contents/MacOS/MCP Connector"
```

**Other MCP clients (Codex, opencode, Cursor, …).** Point the client's
MCP server config at the same binary path — `type: stdio`, no args:
`/Applications/MCP Connector.app/Contents/MacOS/MCP Connector`.
The connector behaves identically regardless of which client launches it.

The merged entry has three installer-owned keys: `type: "stdio"`
(transport discriminator required by Claude Code), `command`
(absolute path to this build's binary), and `args` (always empty for
v1). Other keys you set on the entry — `env`, `cwd`, `timeout`, etc. —
are preserved on every re-merge.

The Status tab's "Claude installs" list shows whether the entry is
already present and points at the running binary. If the .app moves
(e.g. dev build → /Applications copy), the row badges as "Path
mismatch" and clicking the now-relabelled "Update path…" button
re-runs the merge so `command` updates to the new location.

After registering, restart your MCP client session — the new tools
appear under the `mcp__claude-in-safari__*` prefix.

## Tools

20 tools, in five rough categories. Status reflects the v0.1.0 release.

| Tool | Category | Status | Notes |
| --- | --- | --- | --- |
| `navigate` | Navigation | implemented | |
| `tabs_create` | Tabs | implemented | |
| `tabs_close` | Tabs | implemented | |
| `tabs_context` | Tabs | implemented | Lists all open tabs, not just connector-opened ones. |
| `read_page` | DOM | implemented | |
| `get_page_text` | DOM | implemented | |
| `find` | DOM | implemented | |
| `javascript_tool` | DOM | implemented | |
| `form_input` | Input | implemented | DOM-level. |
| `resize_window` | Misc | implemented | |
| `read_console_messages` | Drains | implemented | Drained from per-tab buffer populated by the content-script shim. |
| `read_network_requests` | Drains | degraded | Only sees requests made via `fetch` / `XHR` from page JS — not browser-initiated requests (image, CSS, navigation). |
| `gif_creator` | Capture | degraded | Captures the visible viewport, only while the tab is the active tab of its window; no click/label overlays. `export` saves the GIF to a file in the app's Caches (up to 50 MB) and returns its `path`; Safari has no browser download. |
| `computer` | Capture/Input | mouse fast-path: requires Accessibility; keyboard: requires Accessibility | Mouse actions (click/drag/scroll/hover) use a dual-path strategy: trusted CGEvent via HID tap (`isTrusted: true`, `method: "native"`) when Safari is the key window and the tab URL matches; synthetic DOM events (`isTrusted: false`) otherwise. `left_click_drag` uses the same dual-path strategy as the click family. Keyboard (`type`, `key`) always uses native CGEvent (`isTrusted: true`) and requires Accessibility grant; typing and plain keys reach Safari whether or not it is the active app, but a `cmd` chord (e.g. `cmd+a`) takes effect only while Safari is the active app. |
| `browser_batch` | Misc | implemented | Runs in the app: each step, in order, goes through the same path as that tool called alone (native bridge included); stops at the first error; rejects nested calls. |
| `file_upload` | Stub | not yet | Native bridge work is deferred. |
| `upload_image` | Stub | not yet | Same. |
| `switch_browser` | Stub | not applicable | Single-browser connector. |
| `shortcuts_execute` | Stub | not yet | macOS Shortcuts bridge deferred. |
| `shortcuts_list` | Stub | not yet | Same. |

Categories at a glance:

- **Tabs / navigation** — `navigate`, `tabs_create`, `tabs_close`,
  `tabs_context`.
- **DOM** — `read_page`, `get_page_text`, `find`, `javascript_tool`.
- **Input** — `form_input` (DOM), `computer` (mouse: trusted CGEvent fast-path when Safari is key window, synthetic DOM fallback; keyboard: native CGEvent).
- **Capture** — `gif_creator`.
- **Drains** — `read_console_messages`, `read_network_requests`.
- **Batch / misc** — `browser_batch`, `resize_window`.
- **Deferred / stubs** — `file_upload`, `upload_image`, `switch_browser`,
  `shortcuts_*`.

## Limitations

- **`read_network_requests` only catches page-initiated traffic.** Safari
  Web Extensions don't expose the equivalent of Chrome's
  `chrome.webRequest`, so we instrument `fetch` and `XMLHttpRequest`
  in-page. Browser-initiated requests (image loads, CSS, navigation
  itself) do not appear in the drain. A mitmproxy-style companion is
  out of scope for v0.1.0.
- **`gif_creator` is visible-viewport-only**, records frames only while
  the tab is the active tab of its window, and draws no overlays. Safari
  has no `downloads` WebExtension API, so `export` saves the GIF (up to
  50 MB) to `recordings/` in the app's sandbox Caches and returns its
  `path`; saved GIFs are removed after 24 hours (or once there are more
  than 20, or 250 MB).
- **`computer` keyboard actions** (`type`, `key`) need **Accessibility**
  permission — they use native CGEvent (`isTrusted: true`). Typing and plain
  keys reach Safari whether or not it is the active app; a chord with the
  command key (e.g. `cmd+a`) takes effect only while Safari is the active app
  (the connector does not activate Safari, so bring it forward first, or use
  `triple_click` / `javascript_tool`). The Permissions
  pane in the .app's UI links you to System Settings; until granted, keyboard
  calls return `permission_denied`. **Mouse actions** (click/drag/scroll/hover)
  use a dual-path strategy: when Safari is the key window and the front
  window's tab URL matches the target, events are delivered as trusted CGEvents
  via the HID event tap (`isTrusted: true`); otherwise they fall back to
  synthetic DOM events (`isTrusted: false`). The fast-path also requires
  Accessibility; when not granted, mouse actions always use the JS fallback.
  `left_click_drag` uses the same dual-path strategy (trusted CGEvent fast-path
  when Safari is the key window and the URL matches; JS synthetic DOM fallback on a
  predicate miss). Sites that gate on `event.isTrusted` may not respond on the
  fallback path.
- **AppleScript-driven paths** (used as a back-channel for some Safari
  operations) require:
  - Safari → **Develop → Allow JavaScript from Apple Events**.
  - A granted **Apple Events** permission for Safari (the Permissions
    pane requests this on first use).
- **`file_upload` / `upload_image`** are not yet wired to the native
  bridge. They return `not_supported`.
- **SPA `pushState` does not invalidate refs.** Single-page apps that
  route via `history.pushState` / `replaceState` don't fire
  `tabs.onUpdated` with a URL change, so refs allocated against the
  pre-route DOM stay in the per-tab map. They fail gracefully at use
  time with `RefStaleError`; re-call `read_page` or `find` after a
  client-side route change. See
  [`docs/PROTOCOL.md`](docs/PROTOCOL.md#limitations) for the full list.

## Develop

```bash
bun run dev                       # watch-mode TS rebuild into app/Extension/Resources/
bun run build                     # one-shot build
bun run test                      # TS unit + integration tests
bun run test:contract             # wire-protocol contract tests
bun run validate:swift-fixtures   # cross-language fixture validator
bun run test:full                 # ast-grep + lint + typecheck + tests + validator + dead-code + dup
cd app && xcodebuild test         # Swift unit tests (XCTest target deferred — see app/README.md)
```

`bun run test:full` is the all-green TS gate; a clean run means
everything except the deferred Xcode test target is happy (lint runs
with `--max-warnings 0` — any warning is a failure).

## Architecture overview

See [`CLAUDE.md`](CLAUDE.md) for the per-directory layout and
[`docs/PROTOCOL.md`](docs/PROTOCOL.md) for the wire-protocol contract
between Swift and TypeScript.

## Troubleshooting

- **"Safari extension not loading."** First, in Safari → Settings →
  Extensions, tick the MCP Connector extension. If you built
  ad-hoc or with a free personal team (so the .appex isn't signed by a
  paid Apple Developer cert), you'll also need
  **Develop → Allow Unsigned Extensions** — see
  [`app/README.md#code-signing`](app/README.md#code-signing). Safari
  resets that flag every time it quits.
- **MCP server not appearing.** Restart your MCP client after
  registering the server. For Claude Code, verify the entry is present:
  `cat ~/.claude.json | jq '.mcpServers."claude-in-safari"'`.
- **Permissions not taking effect.** macOS caches TCC decisions
  per-binary. After moving the .app between locations, you may need to
  re-grant Accessibility / Automation. Open the Permissions pane in the
  .app to re-trigger the prompts, or use System Settings → Privacy &
  Security.
- **Toolbar button.** Clicking the extension's toolbar button in Safari
  raises the connector's UI window. It sends a fire-and-forget native
  message (`csc:show-ui`) to the app; the app broadcasts a Darwin
  notification and the running MCP-server process opens the window via
  `UIWindowClaim` flock arbitration (so only one window opens even when
  multiple client sessions are active). If no MCP-server process is
  running, the click is a silent no-op. See
  `src/extension/background/toolbar-action.ts` for the TS side and
  `docs/MANUAL_SMOKE.md §4` for the smoke-test step.

## Privacy

MCP Connector accesses tabs, page DOM, console output, and
in-page network calls only on explicit tool invocation, forwards the
results to the user's local MCP client, and stores nothing
persistently except the user-selected MCP server registration. See
[`docs/PRIVACY.md`](docs/PRIVACY.md) for the full policy and
[`docs/PROTOCOL.md#known-information-leaks`](docs/PROTOCOL.md#known-information-leaks)
for the technical leak surface.

## License

MIT. See [`package.json`](package.json).
