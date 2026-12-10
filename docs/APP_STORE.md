# App Store Connect — Submission Content

This document captures the human-authored copy and assets for the App Store Connect listing. Each section maps to a specific field in App Store Connect. Copy/paste into App Store Connect at submission time.

---

## App identity

- **App Name** (30 char max): MCP Connector
- **Subtitle** (30 char max): MCP automation for Safari
- **Bundle ID**: com.rungie.claude-in-safari
- **Primary Category**: Developer Tools
- **Secondary Category**: Utilities
- **Age Rating**: 4+ (all none on questionnaire)

The **Developer Tools** primary category is appropriate because the connector's sole purpose is to expose browser-automation primitives to an AI development client (Claude Code / Claude Desktop) via the MCP stdio protocol — it is infrastructure for developers, not a consumer productivity app. **Utilities** as secondary reflects that the companion SwiftUI UI (onboarding, permissions, status) is a lightweight management utility, not a featured application in its own right.

---

## Promotional text (170 char)

_This field is updatable without resubmission._

> Let Claude, Codex & other MCP clients drive Safari. 20 tools — navigate, click, type, screenshot, read DOM, capture console + network — same surface as Claude in Chrome.

Character count: 169 (under 170 limit).

---

## Full description

MCP Connector brings Safari into the tool surface of any MCP-compatible AI client. It exposes 20 browser-automation tools — navigate, click, type, screenshot, read DOM, capture console output, inspect network activity — over a local MCP (Model Context Protocol) stdio channel. Any MCP client — Claude Code, Claude Desktop, Codex, opencode, and others — that registers the connector gains the same browser-control capabilities that Claude in Chrome provides, but targeting Safari instead.

The connector ships as a single Mac app. That app embeds a Safari Web Extension that bridges the browser side and a SwiftUI interface for first-launch setup and permissions management. The app's binary doubles as the MCP server that your client spawns; no separate daemon is required.

**What you can do with it**

- Navigate Safari tabs to any URL, open and close tabs, and inspect every open tab across the current profile — not just tabs the connector opened.
- Read the DOM of any page as a structured tree, extract text, and find elements by their visible text or label.
- Click, type, scroll, and drag with OS-level trusted events (when Accessibility permission is granted) or synthetic DOM events as a fallback.
- Capture screenshots of the visible viewport on demand.
- Drain the page console and intercept page-initiated network requests (fetch / XHR).
- Batch multiple tool calls in a single round-trip with `browser_batch`.

**Setup in three steps**

1. Launch the app. For Claude Code or Claude Desktop, click "Connect to Claude" to register the MCP server automatically; any other MCP client (Codex, opencode, and more) connects by pointing its MCP config at the app's binary — the app shows the full path.
2. In Safari → Settings → Extensions, enable the MCP Connector extension.
3. Restart your MCP client session. The `mcp__claude-in-safari__*` tools appear immediately.

**Works with any MCP client**

MCP Connector is a standard MCP stdio server, so any client that speaks MCP can drive it — Claude Code, Claude Desktop, Codex, opencode, Cursor, and more. Tool names, descriptions, and parameter shapes are character-for-character identical to the upstream `mcp__claude-in-chrome__*` connector, so any model or prompt already tuned for Claude in Chrome works without changes — only the prefix switches from `mcp__claude-in-chrome__` to `mcp__claude-in-safari__`. The connector also auto-launches Safari if it is not already running, and sees every open tab rather than only connector-managed ones.

**Privacy**

No analytics, no telemetry, and no outbound network calls. The connector is a local IPC bridge: Safari → the app → your MCP client (over stdio). Data flows only through the user's locally-installed MCP client. Nothing is stored on disk beyond the MCP server registration, a security-scoped bookmark for the config file, and the screenshots, GIF recordings and oversized tool results it saves for your client in its Caches folder and deletes automatically. See the full privacy policy at the URL listed in this submission.

**Source**

MIT-licensed and open-source. Source available at https://github.com/hughescr/claude-safari-connector.

Not affiliated with Anthropic, OpenAI, or any other client vendor. Claude, Codex, Cursor, and other product names are trademarks of their respective owners, referenced here only to describe interoperability.

---

## Keywords (100 char, comma-separated)

```
claude,anthropic,codex,opencode,cursor,cline,browser,developer,scripting,webextension,llm,ai,agent
```

Character count: 98 (under 100 limit).

**Keyword rationale:** The app name (MCP Connector) and subtitle (MCP automation for Safari) already cover `mcp`, `automation`, and `safari` — Apple indexes name and subtitle separately, so repeating them here would waste characters. The freed space goes to specific MCP-client names the connector works with: `claude`, `anthropic`, `codex`, `opencode`, `cursor`, and `cline`. `browser`, `developer`, and `scripting` cover the functional category; `llm`, `ai`, and `agent` target the AI-workflow audience; `webextension` covers Safari-extension-automation searches.

---

## What's New (first App Store release)

Initial release.

- 20 MCP browser-automation tools for Safari, mirroring the Claude in Chrome connector surface.
- Navigate, read DOM, click, type, scroll, drag, and screenshot any Safari tab.
- Full tab visibility: `tabs_context` returns every open tab in the current Safari profile, not just connector-managed ones.
- OS-level trusted mouse and keyboard input via CGEvent when Accessibility is granted; synthetic DOM event fallback otherwise.
- Console and network drains: capture `console.*` output and page-initiated fetch / XHR calls per tab.
- `browser_batch`: execute multiple tool calls in a single round-trip.
- Auto-launches Safari on first tool call if Safari is not running.
- First-launch UI registers the MCP server in your Claude config file automatically (Claude Code and Claude Desktop supported).
- Works as a standard MCP server with any MCP client — Codex, opencode, Cursor, and more — by adding the app's binary to that client's MCP config.
- Multi-session support: multiple MCP clients can share the same Safari instance simultaneously.

---

## URLs

- **Privacy Policy URL**: https://rungie.com/apps/claude-safari-connector/privacy
  (Hugo page in the `misc.rungie.com` site project — must be live before submission. No trailing slash: CloudFront normalizes it.)
- **Support URL**: https://rungie.com/apps/claude-safari-connector/support
  (Hugo page in the `misc.rungie.com` site project — must be live before submission. No trailing slash: CloudFront normalizes it.)
- **Marketing URL** (optional): https://rungie.com/apps#claude-safari-connector

---

## Screenshot spec (6 shots, 1280×800 min / 2560×1600 ideal)

All screenshots are for the **Mac** platform, 16:10 aspect ratio. Capture at 2560×1600 on a Retina display for maximum quality. Use a clean macOS desktop with no personal data visible.

### Shot 1 — Setup: first-launch onboarding

**What's shown:** The app's first-launch window open, with the "Connect to Claude" button visible and the status row showing the MCP server is not yet registered.

**Caption:** "One-click setup. Pick your Claude config file and the MCP server registers itself."

**Why this shot:** Every reviewer and potential user wants to know setup is simple. The UI makes it concrete: one button, no terminal required.

---

### Shot 2 — Status: Claude tools live

**What's shown:** The app's Status tab after successful registration. The "Claude installs" list shows a green checkmark next to the config file path and the binary path. The 20 `mcp__claude-in-safari__*` tool names are visible in the tools list below.

**Caption:** "20 tools registered and ready. Claude Code sees the full browser-automation surface immediately after restart."

**Why this shot:** Shows the payoff of setup and lets developers confirm tool names match what they expect from the Chrome connector.

---

### Shot 3 — Claude prompt + Safari response side by side

**What's shown:** Split view: on the left, a Claude Code terminal with a prompt like `Take a screenshot of my current Safari tab.`; on the right, Safari is open to a real page and a screenshot thumbnail appears in the Claude response panel.

**Caption:** "Ask Claude to see your browser. The screenshot arrives in the conversation — no manual copy-paste."

**Why this shot:** The most compelling single-image demo of what the product does. Concretely shows the end-to-end loop.

---

### Shot 4 — DOM read and click

**What's shown:** Claude Code conversation where the user asked `Find the search box on the page and type "Model Context Protocol".` The Claude response shows a `find` tool call returning a `ref_1` for the input, followed by a `form_input` call with the text, followed by Safari visibly showing the typed text in the search field.

**Caption:** "Find elements by their text, then interact. Claude drives Safari like a user would."

**Why this shot:** Illustrates the ref-based interaction model — the most technically distinctive capability — in a concrete, readable way.

---

### Shot 5 — Permissions pane

**What's shown:** The app's Permissions tab with three status rows: Accessibility (granted, green), Apple Events for Safari (granted, green), and Extension Enabled (green). System Settings → Privacy & Security → Accessibility is visible behind the app window with MCP Connector listed.

**Caption:** "Clear permission status. Grant each capability once from the in-app Permissions pane."

**Why this shot:** Preempts the most common support question ("why doesn't clicking work?") and reassures reviewers that the app surfaces permissions honestly rather than silently failing.

---

### Shot 6 — Multi-tab `tabs_context` result

**What's shown:** Claude Code response to `What tabs do I have open?` — a structured list showing 5–6 Safari tab entries with titles and URLs (use safe example URLs like GitHub, MDN, Apple Docs). The terminal and a Safari window with those tabs open are visible side by side.

**Caption:** "Claude sees every open tab — not just the ones it opened. Perfect for cross-tab research workflows."

**Why this shot:** Highlights the key differentiator over Chrome connector tab scoping and suggests a concrete developer use case.

---

## App Preview video spec (30s, 1080p+, loops)

**Format:** 1920×1200 (16:10 Mac), H.264 or HEVC, 30 fps, no letterboxing. App Store allows 15–30 seconds; target 28–30 s. The video loops in the store listing — end on a frame that looks natural as a loop start.

**Narrative arc (six beats, ~5 s each):**

1. **(0–5 s) Setup.** The app's first-launch window is open. The user clicks "Connect to Claude". A file picker appears; the user selects `claude_desktop_config.json`. The Status tab updates to show a green checkmark. Text overlay: "One-click MCP setup."

2. **(5–10 s) Enable extension.** Cut to Safari → Settings → Extensions. The MCP Connector row is ticked on. Text overlay: "Enable the Safari extension."

3. **(10–15 s) First tool call.** Cut to a Claude Code terminal. The user types `Take a screenshot of my current Safari tab.` and presses Return. The cursor blinks. A screenshot thumbnail appears in the response. The visible tab in Safari is MDN or GitHub. Text overlay: "Claude sees your browser."

4. **(15–20 s) DOM interaction.** The user types `Find the search box and type 'Model Context Protocol'.` Claude issues `find` → `form_input`. Safari's search field fills in real-time. Text overlay: "Find, click, type — trusted OS-level events."

5. **(20–25 s) Tab visibility.** The user types `What tabs do I currently have open?` Claude responds with a structured list of 5 tab titles and URLs. Safari is visible in the background with those tabs. Text overlay: "Sees every open tab."

6. **(25–30 s) End card.** Cut to the app icon centered on a dark background. Text: "MCP Connector" + "Available on the Mac App Store." Hold 3 s; fade out to the opening frame so the loop is seamless.

**Production notes:**

- Record cursor movement naturally; avoid jumpiness. Use a standard macOS pointer — no custom cursor.
- Use a clean Safari profile with no sensitive data. Safe demo URLs: github.com, developer.mozilla.org, developer.apple.com.
- No voiceover required. Overlay text should be San Francisco (system font) in white on a semi-transparent dark pill background.
- The video is the single strongest demo asset. Prioritize the `screenshot` + `form_input` beats (beats 3 and 4) — those are the most visceral proof that Claude is actually driving the browser.

---

## App Review notes

_This section maps to App Store Connect → App Review Information → Notes. Copy the content below verbatim into that field._

---

### What this app does

MCP Connector is a local bridge that exposes Safari browser-automation capabilities to Anthropic's Claude AI client (Claude Code and Claude Desktop) via the Model Context Protocol (MCP) over stdio. It has two parts: a SwiftUI Mac app (which doubles as the MCP server binary) and an embedded Safari Web Extension. When Claude Code spawns the binary as a child process, the binary starts an MCP server. Tool calls from Claude Code flow over stdio → into the Swift MCP server → over a Unix-domain socket to the Safari Web Extension → into Safari's tabs and DOM → back through the same path as a response.

No data is transmitted to any server other than through the user's own Claude client. The connector has no network calls, no analytics, no telemetry, and no account system. It is MIT-licensed and open-source: https://github.com/hughescr/claude-safari-connector.

### How to test it

1. Install Claude Desktop from https://claude.ai/download (free account sufficient for testing).
2. Launch MCP Connector from /Applications.
3. Click "Connect to Claude" in the app's first-launch window. When the file picker appears, navigate to `~/Library/Application Support/Claude/` and select `claude_desktop_config.json`. The Status tab should show a green checkmark next to the config path.
4. Open Safari → Settings → Extensions and enable the MCP Connector extension. Ensure at least one tab is open (e.g. https://example.com).
5. Quit and relaunch Claude Desktop so it picks up the new MCP server entry.
6. In Claude Desktop, start a new conversation and type: `Take a screenshot of my current Safari tab.`
7. Claude issues a `computer` tool call and returns a screenshot of the visible Safari tab. The screenshot appears inline in the Claude Desktop conversation.

Optional extended test (DOM interaction):

8. In Claude Desktop, type: `What tabs do I have open in Safari?`
9. Claude calls `tabs_context` and returns a list of open tabs with titles and URLs.

If the Accessibility permission prompt appears during step 7, click Allow. This is required for OS-level mouse and keyboard event synthesis.

### Entitlement justifications

**`com.apple.security.temporary-exception.apple-events` for `com.apple.Safari`**

This entitlement is required because Safari does not publish a `com.apple.security.scripting-targets` access group, which is the modern mechanism for sandboxed Apple Events. Apple's own guidance (TQA QA1888, archived at https://developer.apple.com/library/archive/qa/qa1888/_index.html) documents `temporary-exception.apple-events` as the correct path for sandboxed apps targeting bundles that do not expose a scripting-targets group. This is a sandbox-layer entitlement that allows bundle-ID resolution to pass before TCC is consulted; runtime user consent is still required via the standard TCC automation prompt ("MCP Connector would like to control Safari"). The entitlement is scoped solely to `com.apple.Safari`. It is used by three code paths: `resize_window` (sets the Safari window frame via AppleScript), the keyboard-input window-ordering path in the `computer` tool (reorders Safari's internal window stack WITHOUT activating Safari at the macOS app level, so keystrokes reach the correct window regardless of which app is frontmost), and a read-only check of the front window's current-tab URL before a trusted mouse action. Full justification and source references: `docs/ENTITLEMENTS.md` in the project repository.

**`com.apple.security.automation.apple-events`**

The Hardened Runtime / TCC boolean that unlocks the user-facing consent-prompt path for Apple Events. Required in addition to the temporary-exception entitlement above; the two entitlements gate different layers (sandbox bundle-ID resolution vs. TCC user consent). Scoped to Safari only — the connector does not send Apple Events to any other application.

**Accessibility (runtime TCC, not a code-signing entitlement)**

Accessibility access — specifically macOS **Post Event access**, the privilege to post synthesized input events (sandbox- and App-Store-compatible, and distinct from the full Accessibility API for *reading* other apps' UI, which the sandbox blocks) — is requested at runtime via `CGRequestPostEventAccess()` and queried via `CGPreflightPostEventAccess()`, and granted by the user through System Settings → Privacy & Security → Accessibility. It is required by the `computer` tool for two purposes: (1) keyboard input synthesis (`type` and `key` actions) — keystrokes are delivered as trusted CGEvents via `CGEvent.postToPid(safariPid)`, reaching Safari regardless of which app is currently frontmost; (2) the mouse trusted fast-path — when Safari is already the frontmost window and the tab URL matches the target, mouse events are delivered via the HID event tap (`event.post(tap: .cghidEventTap)`), which requires Accessibility. If Accessibility is not granted, keyboard calls return a `permission_denied` error with `requires: "accessibility_grant"`, and mouse calls silently fall back to synthetic DOM events (`isTrusted: false`). The app never bypasses a denied Accessibility grant for keyboard actions.

**`nativeMessaging` Safari Web Extension permission**

The `nativeMessaging` permission in the extension's manifest allows the Safari Web Extension (`.appex`) to open a native-messaging port to its host application. In this connector, the host is the embedded `.app` in the same bundle (`com.rungie.claude-in-safari`). The port is a local Unix-domain socket inside the shared App Group container (`group.com.rungie.claude-in-safari`). No external native host is involved; this is entirely intra-bundle local IPC.

**`<all_urls>` host permission in the extension manifest**

The `<all_urls>` host permission is required because the connector's tool surface is tab-agnostic by design: the user can instruct Claude to read, click, or take screenshots on any tab regardless of which domain is loaded. Narrowing to `activeTab` would break the documented multi-tab UX — for example, `tabs_context` enumerates all open tabs, and `browser_batch` can sequence operations across multiple tabs in a single call. Restricting host access would render the connector's primary differentiator (full-profile tab visibility, not just the current tab) non-functional. The connector accesses tab content only on explicit tool invocation, never proactively.

### Privacy

The connector contains no analytics, no telemetry, and no outbound network calls of its own. Data flows exclusively through the user's locally-installed Claude client (Claude Code or Claude Desktop) over stdio. The MCP server delivers tool responses to the same Claude process that spawned it; from there, the data is subject to Anthropic's privacy policy for the Claude API (https://www.anthropic.com/legal/privacy). The connector persists nothing on disk beyond the user-selected MCP server registration, a security-scoped bookmark for the config file (`UserDefaults`), and the files it saves for the client in the app's sandbox Caches directory (screenshots, GIF recordings, and tool results too large to send inline; readable only by the user, excluded from backups, and deleted automatically within 24 hours or sooner). Tab snapshots, console buffers, network buffers, and screenshot frames live in the extension's memory (console and network buffers are also mirrored to the extension's own `storage.local`) and are cleared when the tab closes. Full policy: https://rungie.com/apps/claude-safari-connector/privacy (mirrors `docs/PRIVACY.md` in the repository).

### Source code

Full source is available for reviewer audit at https://github.com/hughescr/claude-safari-connector (MIT license). The entitlements file is at `app/ClaudeSafariConnector/ClaudeSafariConnector.entitlements`; the entitlement rationale document is at `docs/ENTITLEMENTS.md`.

### Trademark

Third-party product names ("Claude", "Codex", "Cursor", and others) are used solely to describe interoperability with those MCP clients. The listing description includes the not-affiliated disclaimer: "Not affiliated with Anthropic, OpenAI, or any other client vendor. Claude, Codex, Cursor, and other product names are trademarks of their respective owners, referenced here only to describe interoperability."

### Contact

**TO FILL IN AT SUBMISSION:**

- Support email: ___________________________
- Support phone (if required): ___________________________
