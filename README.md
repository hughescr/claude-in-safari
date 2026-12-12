# MCP Connector

> Port of Anthropic's Claude in Chrome to Safari, packaged as a single sandboxed, notarized Developer ID `.app`.

## What it is

MCP Connector exposes 15 MCP tools modelled on Anthropic's
`mcp__claude-in-chrome__*` connector, but drives Safari instead of Chrome.
The tools are registered under the prefix `mcp__claude-in-safari__*`. Their
names and parameter schemas match the Chrome connector's wherever the Chrome
connector has the same tool or parameter (the three tab tools drop its `_mcp`
suffix, and a few parameters are additions; see
[`docs/PROTOCOL.md`](docs/PROTOCOL.md) "Tool schemas"), so a model that
already knows Claude in Chrome sends the same calls. The descriptions are
this project's own. Because it's a standard MCP stdio
server, any MCP client — Claude Code, Claude Desktop, Codex, opencode,
Cursor, and others — can drive it.

The whole thing is one sandboxed `.app`, signed with a Developer ID and
notarized. That bundle embeds a Safari Web Extension (`.appex`) and the
.app's main binary doubles as both the SwiftUI settings/onboarding UI
**and** the stdio MCP server that your MCP client spawns. The binary
picks its role at launch:
`--mcp-stdio` (direct stdio server, for smoke tests), `--worker` (the
background helper that does all Apple Events and CGEvent work), piped stdin
(a thin shim that relays to the worker), or else the UI. See
[`app/README.md`](app/README.md).

Wins over the Chrome connector:

- **Auto-launches Safari** if it isn't running — no manual setup.
- **Sees every open tab**, not just tabs the connector opened itself.
- Native bridges (Accessibility / Apple Events) drive real OS-level
  mouse, keyboard, and JavaScript so the `computer` tool works against
  any page, not just connector-loaded pages.

## Status

Active development. The version is the git tag (`git describe --tags`).
Requires **macOS 13+** (the deployment target in `app/project.yml`) on
Apple Silicon.

## Install

`app/scripts/build-and-install.sh` builds the Release configuration, signs
it with a Developer ID, notarizes and staples it, and installs
`MCP Connector.app` into `/Applications`. Safari loads the extension from
that copy without the "Allow Unsigned Extensions" toggle. See
[`docs/MANUAL_SMOKE.md`](docs/MANUAL_SMOKE.md) for the steps.

## Install (developer)

Prerequisites:

- **Xcode 15+** with the macOS 13 SDK.
- **Bun ≥ 1.3.12.**
- **Rust through rustup** (https://rustup.rs, or `brew install rustup`): the
  `gif_creator` encoder is Rust compiled to WebAssembly. The toolchain and the
  `wasm32-unknown-unknown` target that `wasm/gif-encoder/rust-toolchain.toml`
  pins install on the first build. The build fails unless the compiler it
  would use is that exact release and commit, so a `cargo` that is not
  rustup's (a Homebrew `rust` formula's) is refused.
- **Homebrew tools:**

  ```bash
  brew install xcodegen swift-format swiftlint
  ```

Build and install:

```bash
git clone https://github.com/hughescr/claude-safari-connector.git
cd claude-safari-connector
bun install
bun run build                    # builds the TS bundle and the GIF encoder into app/Extension/Resources/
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

A Debug build signs the embedded extension automatically with the
configured team's `Apple Development` certificate and leaves the host .app
unsigned (`project.yml` sets `CODE_SIGNING_ALLOWED: NO` for the Debug host
so the unsigned test bundle can load into it). **All local Debug builds —
including paid-team ones — require the Safari "Allow Unsigned Extensions"
toggle** (Develop menu → Allow Unsigned Extensions), because Safari treats
`Apple Development` signing as untrusted. The toggle resets on each Safari
restart. See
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

15 tools. Their names and parameters match the Claude in Chrome connector's,
except that `tabs_create`, `tabs_close` and `tabs_context` drop its `_mcp`
suffix and three parameter schemas are additions (`form_input` `value` as an
array, `read_network_requests` `excludeHosts` and `details`); their
descriptions are this project's own, kept short (see
[`docs/PROTOCOL.md`](docs/PROTOCOL.md) "Tool schemas").

| Tool | Category | Status | Notes |
| --- | --- | --- | --- |
| `navigate` | Navigation | implemented | Returns once the new page has loaded (`waitedForLoad: false` if that takes over 10 s). Accepts `http`, `https`, `file`, `data` and `about:blank`; refuses names ending in `.invalid`. |
| `tabs_create` | Tabs | implemented | |
| `tabs_close` | Tabs | implemented | |
| `tabs_context` | Tabs | implemented | Lists all open tabs, not just connector-opened ones. |
| `read_page` | DOM | implemented | |
| `get_page_text` | DOM | implemented | |
| `find` | DOM | implemented | |
| `javascript_tool` | DOM | implemented | |
| `form_input` | Input | implemented | DOM-level. |
| `resize_window` | Misc | implemented | Served by the app through AppleScript; needs the Automation (Apple Events) grant. Resizes only the window whose selected tab is the target tab and returns the size measured afterwards. |
| `read_console_messages` | Drains | implemented | Drained from per-tab buffer populated by the content-script shim. The `pattern` filter is a regex matched in an off-thread worker. |
| `read_network_requests` | Drains | degraded | Only sees requests made via `fetch` / `XHR` from page JS — not browser-initiated requests (image, CSS, navigation). |
| `gif_creator` | Capture | degraded | Captures the visible viewport at its size in CSS pixels, only while the tab is the active tab of its window; no click/label overlays. `export` saves the GIF to a file in the app's Caches (up to 50 MB) and returns its `path`; Safari has no browser download. |
| `computer` | Capture/Input | mouse fast-path: requires Accessibility; keyboard: requires Accessibility | Mouse actions (click/drag/scroll/hover) use a dual-path strategy: trusted CGEvent via HID tap (`isTrusted: true`, `method: "native"`) when Safari is the key window and the tab URL matches; synthetic DOM events (`isTrusted: false`) otherwise. `left_click_drag` uses the same dual-path strategy as the click family. Keyboard (`type`, `key`) always uses native CGEvent (`isTrusted: true`) and requires Accessibility grant; typing and plain keys reach Safari whether or not it is the active app, but a `cmd` chord (e.g. `cmd+a`) takes effect only while Safari is the active app. Input actions run one at a time, so concurrent sessions never interleave events. |
| `browser_batch` | Misc | implemented | Runs in the app: each step, in order, goes through the same path as that tool called alone (native bridge included); stops at the first error; refuses nested calls and unknown tool names before any step runs. |

Categories at a glance:

- **Tabs / navigation** — `navigate`, `tabs_create`, `tabs_close`,
  `tabs_context`.
- **DOM** — `read_page`, `get_page_text`, `find`, `javascript_tool`.
- **Input** — `form_input` (DOM), `computer` (mouse: trusted CGEvent fast-path when Safari is key window, synthetic DOM fallback; keyboard: native CGEvent).
- **Capture** — `gif_creator`.
- **Drains** — `read_console_messages`, `read_network_requests`.
- **Batch / misc** — `browser_batch`, `resize_window`.

The Chrome connector's `upload_image`, `file_upload`, `switch_browser`,
`shortcuts_list` and `shortcuts_execute` are not served.

## Limitations

- **`read_network_requests` only catches page-initiated traffic.** Safari
  Web Extensions don't expose the equivalent of Chrome's
  `chrome.webRequest`, so we instrument `fetch` and `XMLHttpRequest`
  in-page. Browser-initiated requests (image loads, CSS, navigation
  itself) do not appear in the drain. A mitmproxy-style companion is
  out of scope.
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
- **AppleScript-driven paths** need a granted **Apple Events**
  (Automation) permission for Safari; the Permissions pane requests it, and
  it is also asked for on first use. `resize_window`, the window ordering
  that `type` / `key` use, and the mouse fast-path's front-window URL check
  use it. No tool runs JavaScript through Apple Events, so Safari's "Allow
  JavaScript from Apple Events" setting is not needed.
- **No file uploads.** No tool puts a file into a file input; a click on
  one opens Safari's file picker on the user's screen.
- **Coordinates must lie in the page viewport.** A `computer` click, hover,
  scroll or drag at a point outside it returns `invalid_params` and sends
  nothing.
- **Refs belong to one tab's current page.** An element keeps its `ref_N`
  for as long as it stays in the page, and numbers are never reused in any
  tab. A ref sent with another tab's `tabId`, or one issued before a
  navigation (unless back/forward restores that page), returns `ref_stale`;
  a ref that was never issued returns `ref_unknown`. A client-side route
  change (`history.pushState`) keeps the document, so refs to elements
  still in it keep working. See
  [`docs/PROTOCOL.md`](docs/PROTOCOL.md#limitations) for the full list.

## Develop

```bash
bun run dev                       # watch-mode TS rebuild into app/Extension/Resources/
bun run build                     # one-shot build
bun run test                      # TS unit + integration tests
bun run test:contract             # wire-protocol contract tests
bun run validate:swift-fixtures   # cross-language fixture validator
bun run test:rust                 # GIF encoder crate: cargo fmt --check, clippy -D warnings, cargo test
bun run test:full                 # ast-grep + lint + installer script tests + typecheck + test:rust + tests + validator + dead-code + dup
bun run test:e2e                  # manual end-to-end suite against installed app and real Safari (see e2e/README.md)
cd app && xcodebuild test         # Swift unit tests (flags and derived-data path: app/README.md, "Testing")
```

`bun run test:full` is the all-green TS and Rust gate; a clean run means
every TS-side and Rust-side check passes (lint runs with `--max-warnings 0` —
any warning is a failure). The Swift unit tests and the e2e suite run
separately.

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
results to the user's local MCP client, and stores nothing persistently
except the user-selected MCP server registration and the files it saves
for the client in the app's Caches directory (screenshots, GIF exports and
results too large to send inline, all pruned automatically). See
[`docs/PRIVACY.md`](docs/PRIVACY.md) for the full policy and
[`docs/PROTOCOL.md#known-information-leaks`](docs/PROTOCOL.md#known-information-leaks)
for the technical leak surface.

## License

MIT. See [`package.json`](package.json). The `gif_creator` encoder compiles in
third-party Rust crates; their licences are in
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
