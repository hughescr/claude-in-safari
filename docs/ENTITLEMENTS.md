# Entitlements & Permissions

This document explains every entitlement in
[`app/ClaudeSafariConnector/ClaudeSafariConnector.entitlements`](../app/ClaudeSafariConnector/ClaudeSafariConnector.entitlements),
why we adopted the runtime permission strategy we did, and what to change
if you add a new Apple-Events target. It captures lessons that are not
recoverable from Apple's official docs because those docs are spread
across forum threads, archived TQAs, and several conflicting "modern"
versus "legacy" pages.

If you're modifying entitlements, the bridges in
[`app/ClaudeSafariConnector/Bridges/`](../app/ClaudeSafariConnector/Bridges/),
or the System-Settings deep-link UI, read this end-to-end first.

## 1. The problem

macOS Apple-Events access from an App-Sandbox + Hardened-Runtime app is
gated by **three overlapping but distinct layers**:

1. **Hardened Runtime** — gates capabilities at code-signing time. Bits
   like `com.apple.security.automation.apple-events` are read from the
   signed entitlement set and either enable or block the capability
   wholesale.
2. **App Sandbox** — runtime container. Sandboxed processes can only
   reach resources, bundle IDs, and IPC endpoints the sandbox profile
   has been told about. This is where
   `com.apple.security.temporary-exception.apple-events` lives.
3. **TCC (Transparency, Consent, and Control)** — the user-facing
   per-app, per-target consent database. This is what surfaces the
   "App X would like to control App Y" prompt and the Privacy &
   Security panes in System Settings.

Apple's own documentation tends to describe each layer in isolation,
making it easy to assume the "modern" boolean entitlement
(`com.apple.security.automation.apple-events`) supersedes the older
array entitlement (`com.apple.security.temporary-exception.apple-events`).
It does not. They gate **different layers** and a sandboxed app
typically needs both.

> **Related — TCC responsible-process attribution (which app a grant is
> filed under) for the terminal-launched stdio MCP server:** see
> [`TCC_RESPONSIBILITY.md`](TCC_RESPONSIBILITY.md). It documents the
> removed `responsibility_spawnattrs_setdisclaim` ("disclaim") trick and
> the App-Store-compliant SMAppService replacement that is now **built**
> — a thin terminal-spawned **shim** (zero TCC-protected work) that
> relays JSON-RPC over the App-Group socket to a launchd-parented
> **worker** (`SMAppService.agent` +
> `AssociatedBundleIdentifiers=com.rungie.claude-in-safari`), so both
> Apple Events and Post-Event grants file under our bundle. See the
> "Shim / SMAppService-worker split" subsection below (§9).

## 2. Our entitlements, annotated

Each key in our entitlement plist:

### `com.apple.security.app-sandbox` (true)

Mac App Store requirement. Engages the sandbox container; everything
else in this list is meaningful only in that context. We keep this on
unconditionally — both for App Store eligibility and because the
sandbox is also what enforces the App-Group container we use for the
extension-↔-app mailbox.

### `com.apple.security.application-groups` (`group.com.rungie.claude-in-safari`)

Shared container for the Unix-domain mailbox that brokers IPC between
the main `.app` (MCP-server side) and the embedded Safari Web
Extension `.appex` (browser-automation side). Without this, the two
processes can't share files.

Screenshot output from `computer { action: "screenshot", save_to_disk: true }` (and
any screenshot or zoom over the reply's inline image limit),
`gif_creator` `export` GIFs, and
every tool result over the reply's inline result limit are deliberately
written to the per-app sandbox-container Caches directory
(`~/Library/Containers/<bundle-id>/Data/Library/Caches/screenshots/`,
`…/Caches/recordings/` and `…/Caches/page-reads/`, via `SavedOutputStore`),
not to this App Group container.
The sandbox container is the right surface: these files are single-process output
(no cross-process sharing needed), OS-evictable, and the per-app isolation is
stronger than the shared App Group path.

### `com.apple.security.network.client` (true)

Required because the macOS sandbox treats Unix sockets — including the
IPC socket between the `.appex` Safari Web Extension and the host app —
as network operations. No outbound network access is ever performed; the
entitlement is consumed solely by local Unix-socket IPC. We do NOT need
`network.server` — we never accept inbound TCP/UDP.

### `com.apple.security.automation.apple-events` (true)

Hardened-Runtime / TCC boolean: unlocks the consent-prompt path for
Apple Events. Required, but **not sufficient by itself** in a
sandboxed app. With only this entitlement set,
`AEDeterminePermissionToAutomateTarget(com.apple.Safari, askUserIfNeeded:true)`
returns `procNotFound (-600)` synchronously, before tccd is consulted
— the user never sees a consent prompt because the sandbox blocked
bundle-id resolution upstream of TCC.

### `com.apple.security.temporary-exception.apple-events` (array: `com.apple.Safari`)

App-Sandbox per-target whitelist: tells the sandbox profile which
bundle IDs are legitimate Apple-Events targets. Required IN ADDITION
to the boolean above. The "temporary" in the name is purely
historical; this entitlement remains the documented path for
sandboxed apps targeting bundles that don't publish a
`com.apple.security.scripting-targets` access group — which is the
case for Safari today. App Store Review accepts it when justified
(per-target need, no modern alternative).

### `com.apple.security.files.user-selected.read-write` (true)

Security-scoped bookmarks for `~/.claude.json` and
`~/Library/Application Support/Claude/claude_desktop_config.json`,
written by the first-launch onboarding flow so the user only has to
grant access once. The sandbox blocks blind reads of `~`; the
NSOpenPanel-issued bookmark is the only way to read those files.

## 3. The Apple-Events saga (today's lesson)

The state of the art for sandboxed Apple-Events permission is poorly
documented in Apple's first-party material and surprisingly contested
in third-party blogs. Here is what we verified empirically.

### 3.1 The two-layer model

Sending an Apple Event from a sandboxed app traverses:

1. **Sandbox bundle-id resolution.** The sandbox profile inspects the
   target's bundle id. If the id is not in
   `com.apple.security.temporary-exception.apple-events` and the
   target publishes no matching `scripting-targets` group, the call
   fails with `procNotFound (-600)` immediately. tccd is never
   consulted. There is no UI feedback.
2. **TCC user consent.** Once the sandbox lets the call through, tccd
   checks its database. If no decision is recorded, it shows the
   "App X would like to control App Y" prompt (provided the calling
   process has a UI session — see §3.3). The user's answer is
   persisted per (app, target) pair.

Both layers must say yes for an Apple Event to succeed. We learned
this the hard way: commit `0d13cd7` (2026-05-13) removed the array
entitlement on the assumption that the boolean was sufficient on
macOS 10.15+. Apple-Events to Safari stopped working with
`procNotFound`; the diagnostic logging in `94abe81` confirmed the
fault was at layer 1, not layer 2. The fix is to keep both
entitlements present.

### 3.2 Why we don't use `AEDeterminePermissionToAutomateTarget`

It's the obvious API for "ask if I can drive this app, prompt if
needed". Unfortunately:

- **Hang bugs.** Apple has acknowledged that the call can hang
  indefinitely on macOS 10.15 and later. Open Feedback IDs:
  - FB8919870
  - FB9030678
  - FB9126429
  - FB5345023 (open since 2018, never fixed across multiple macOS
    majors)
- **No usable silent-status mode.** With `askUserIfNeeded: false`, the
  call returns `errAEEventWouldRequireUserConsent (-1744)` whenever
  TCC has no decision. There is no way to distinguish "denied" from
  "not yet asked" without prompting.
- **Sandbox-layer mishandling.** As noted above, in a sandboxed app
  the call can synthesize `procNotFound (-600)` at the sandbox layer
  and return it as if it were a Carbon AE error from tccd, conflating
  two very different failure modes.

The practitioner-recommended alternative — endorsed by Apple staff in
forum threads — is to skip the pre-check entirely.

### 3.3 The "natural-trigger" pattern we adopt

`PermissionsHelper.executeProbeScript` runs a minimal, side-effect-free
AppleScript against the target:

```applescript
tell application "Safari" to count windows
```

via `NSAppleScript.executeAndReturnError`. The first invocation,
provided the process has a UI session, causes TCC to display the
system consent prompt. On subsequent invocations the persisted
decision applies. We translate the result:

> **Gotcha: the probe script MUST require actual Apple Event
> communication.** Scripts like `tell application "X" to return its
> name` resolve statically against the AppleScript dictionary and don't
> send an Apple Event at all — TCC never sees the request, so the
> prompt doesn't fire and we get a false `.granted` result. Always use
> a command or property that requires the target app to actually respond
> (e.g. `count windows`, `name of front window`,
> `URL of current tab of front window`). This false-positive was
> confirmed empirically: clicking "Request Apple Events access" returned
> a green checkmark, but `MCP Connector` never appeared in
> System Settings → Privacy & Security → Automation and no TCC prompt
> was ever displayed.

- Success → `.granted`.
- `errAEEventNotPermitted (-1743)` → `.denied`.
- Anything else → `.notDetermined` (a deliberately conservative
  bucket: `procNotFound (-600)` if Safari fails to launch,
  `errAEEventWouldRequireUserConsent (-1744)` while a prompt is
  pending, syntax errors during refactors, …).

`AppleScriptBridge.executeAppleScript` no longer pre-checks permission;
it runs the real script and converts the same error codes via
`AppleScriptBridge.mapAppleScriptErrorCode`. This means the consent
prompt fires the very first time a user runs a tool that touches
Safari (typically `resize_window`), which is the documented user
experience for sandboxed Apple-Events.

Two consequences worth knowing:

1. **`refreshPermissions()` in the UI no longer auto-probes Apple
   Events status.** A silent probe would mean popping the consent
   dialog every time the user opens the app. The UI shows
   `.notDetermined` until the user clicks "Request Apple Events
   access".
2. **The worker must have a UI session for the first prompt to
   render.** The SMAppService worker (and the `--mcp-stdio` direct
   path) set `.accessory` activation policy (see
   `App.swift:runWorkerMode` / `runDirectStdioMCP`), which keeps the
   process headless while preserving the ability to display
   system-mediated TCC dialogs. `.prohibited` would block them. The
   shim is also `.accessory` but does NO TCC-protected work, so it
   never triggers a prompt under the terminal's responsibility. See §9.

### 3.4 Error-code reference

A small cheat sheet for the codes you'll see in
`mapAppleScriptErrorCode`, `executeProbeScript`, and Console.app:

| Code   | Symbol                              | Meaning                                                                                        |
| ------ | ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| -1743  | `errAEEventNotPermitted`            | User explicitly denied this app the right to send AE to this target.                           |
| -10005 | `errAENotPermittedToSend`           | Older variant of the same denial; surfaces in some inter-app paths.                            |
| -1744  | `errAEEventWouldRequireUserConsent` | `askUserIfNeeded:false` + no decision recorded yet. Treat as "ask again later".                |
| -600   | `procNotFound`                      | Target isn't running AND/OR sandbox blocked bundle-id resolution. Inspect entitlements first.  |
| 1002   | (context-dependent)                 | Only meaningful from a `do JavaScript` Safari call: "Develop > Allow JavaScript from AE" off.  |

## 4. Adding a new Apple-Events target

1. Add the target's bundle id to the
   `com.apple.security.temporary-exception.apple-events` array in
   `app/ClaudeSafariConnector/ClaudeSafariConnector.entitlements`.
2. Add a `case "<bundle id>": appName = "<Localized App Name>"` arm
   to `PermissionsHelper.executeProbeScript`. AppleScript's
   `tell application` resolves by name; the bundle id alone is not
   enough.
3. Rebuild + reinstall (e.g. `app/scripts/build-and-install.sh`). The
   next tool call that touches the new target will trigger a fresh
   TCC consent prompt.
4. Document the new target in this file's §2 list.

## 5. App Store Review considerations

Both `com.apple.security.automation.apple-events` and
`com.apple.security.temporary-exception.apple-events` are acceptable
on the Mac App Store. Reviewers may ask for justification of the
latter; the answer for this project is:

- Safari is our only AppleScript target, used for browser automation
  (specifically window resizing via `AppleScriptBridge.resizeSafariWindow`,
  window-stack reordering via `AppleScriptBridge.setSafariWindowFront`
  for the `computer` tool's `type`/`key` routing, and an AppleScript
  fallback for `do JavaScript`).
- Safari does not publish a `com.apple.security.scripting-targets`
  access group, so the modern `scripting-targets` mechanism doesn't
  apply.
- The functionality the user is consenting to is also gated by TCC at
  runtime, so the user retains per-target opt-in.

Reference sources:

- Apple TQA QA1888 — when to use `temporary-exception.apple-events`.
- Apple `EntitlementKeyReference` (archive) — the legacy/temporary
  page that still documents the entitlement.
- Apple Forums thread 766021 (Quinn "The Eskimo!") — recommends
  `NSAppleScript.executeAndReturnError` over
  `AEDeterminePermissionToAutomateTarget`.

## 6. Sources

- Apple TQA QA1888 — <https://developer.apple.com/library/archive/qa/qa1888/_index.html>
- Apple `EntitlementKeyReference` (Archive) — <https://developer.apple.com/library/archive/documentation/Miscellaneous/Reference/EntitlementKeyReference/Chapters/AppSandboxTemporaryExceptionEntitlements.html>
- Lapcat — Hardened Runtime and Sandboxing — <https://lapcatsoftware.com/articles/hardened-runtime-sandboxing.html>
- Felix Schwarz — New Apple Event APIs in macOS Mojave — <https://www.felix-schwarz.org/blog/2018/08/new-apple-event-apis-in-macos-mojave>
- Jesse Squires — Executing AppleScript in a Mac App on macOS Mojave — <https://www.jessesquires.com/blog/2018/11/17/executing-applescript-in-mac-app-on-macos-mojave/>
- Apple Forums 766021 — Eskimo on `NSAppleScript` natural-trigger — <https://developer.apple.com/forums/thread/766021>
- Apple Forums 666528 — `AEDetermine…` hang bug discussion — <https://developer.apple.com/forums/thread/666528>

## 7. TCC and LaunchServices hygiene

### The problem

A subtle gotcha we hit while debugging Apple-Events on a development
machine: when multiple copies of the same bundle ID are registered
with LaunchServices at different paths (typical when you have a
`/Applications/...` install and one or more
`${TMPDIR}/.../DerivedData/...` debug builds), tccd attributes Apple
Events to whichever instance LS chose at consent-prompt time. The
result is a System-Settings → Privacy → Automation entry that points
at a stale build and silently denies events from the current build.
This triggered a 3-hour debugging session on 2026-05-14 where 4 stale
registrations across different build paths caused TCC attribution to
silently fail.

### Automated cleanup (build-and-install.sh)

`app/scripts/build-and-install.sh` now runs a pre-build stale
registration cleanup automatically (step 0) before any `xcodebuild`
invocation. It delegates to `app/scripts/clean-registrations.sh` which
scans all known dev build paths and removes every non-`/Applications`
registration of `com.rungie.claude-in-safari` and
`com.rungie.claude-in-safari.Extension`.

If you only want the cleanup without a full build, run:

```bash
app/scripts/clean-registrations.sh
```

To skip the cleanup (e.g. in CI where you know the machine is clean):

```bash
app/scripts/build-and-install.sh --skip-clean
```

### Resetting TCC consent

If you see "User denied" behavior that doesn't match any prompt you
remember dismissing — meaning TCC recorded consent against a stale
build path — you can reset the decision:

```bash
app/scripts/build-and-install.sh --reset-tcc
```

This runs:

```bash
tccutil reset AppleEvents com.rungie.claude-in-safari
tccutil reset Accessibility com.rungie.claude-in-safari
```

After the reset, the next tool call that exercises Apple Events
(e.g. `resize_window`) or Accessibility (e.g. `computer`) will
re-trigger the system consent prompt, this time attributed to the
canonical `/Applications/MCP Connector.app`.

You can also run `tccutil reset ...` directly without rebuilding.
No `sudo` is required on standard macOS developer machines; the command
modifies only the current user's TCC database.

### IMPORTANT — Spotlight / TMPDIR gotcha

**`lsregister -u` does not work for bundles under `$TMPDIR`
(`/private/var/folders/...`).**

Spotlight excludes `/private/var/folders/` from its index. When LS
tries to unregister via `-u <path>`, it cannot resolve the path
through the Spotlight index and returns error `-10814`. The operation
silently fails.

The correct pattern for TMPDIR-based bundles is:

```bash
# 1. Delete the bundle so LS has no anchor.
rm -rf /path/to/TMPDIR/Build/Products/Debug/MCP Connector.app

# 2. Garbage-collect the now-pathless LS record.
lsregister -gc
```

For bundles **outside** TMPDIR (DerivedData, `app/build/`), the
standard `lsregister -u <path>` works fine.

`clean-registrations.sh` handles both cases automatically: it calls
`rm -rf` for TMPDIR paths and `lsregister -u` for all others, then
runs `lsregister -gc` at the end.

### Extension.appex must be handled separately

Unregistering a parent `.app` does not always cascade to its embedded
`.appex`. Both are registered independently in the LS database, and
both can independently anchor a stale TCC attribution. The cleanup
scripts explicitly unregister both:

```
com.rungie.claude-in-safari          (MCP Connector.app)
com.rungie.claude-in-safari.Extension  (Extension.appex)
```

### If you see "User denied" after a clean install

1. Run `app/scripts/clean-registrations.sh` to verify only
   `/Applications/MCP Connector.app` is registered.
2. Check `pluginkit -mAvvv -p com.apple.Safari.web-extension` —
   output should show exactly one entry with path under `/Applications`.
3. Run `app/scripts/build-and-install.sh --reset-tcc` to reset TCC
   and re-prompt with the canonical app path.

## 8. Accessibility (CGEvent) and the sandbox-vs-AX constraint

The CGEvent path (`computer` tool) is gated by **Accessibility**, not
Apple-Events. There is no entitlement for Accessibility access; it is granted
by the user via System Settings → Privacy & Security → Accessibility.

### Two permissions, one Settings pane: Full AX vs. Post Event access

macOS surfaces **two distinct privileges** under the **same** System Settings
pane (Privacy & Security → Accessibility). Conflating them was a real bug,
fixed on **2026-06-02**:

| | Full Accessibility | **Post Event access (what we use)** |
|---|---|---|
| Purpose | READ / control other apps' UI (`AX*` element trees) | POST synthesized `CGEvent`s to other apps |
| Query | `AXIsProcessTrusted()` | `CGPreflightPostEventAccess()` |
| Request / prompt | `AXIsProcessTrustedWithOptions(prompt:true)` + `kAXTrustedCheckOptionPrompt` | `CGRequestPostEventAccess()` |
| Sandbox / Mac App Store | **BLOCKED** — prompt never fires, app never added to the list | **Compatible** (since macOS 10.15) |
| Used by this app | NO — must not be reintroduced | YES — gate is `PermissionsHelper.isAccessibilityGranted()` |

This app is **sandboxed** (bundle id `com.rungie.claude-in-safari`) and ONLY
posts events — keyboard via `CGEvent.postToPid`, mouse via the HID tap — and
never reads another app's AX tree. Therefore it MUST use **Post Event access**,
not Full Accessibility.

**Diagnostic signature of the old bug:** Automation/Apple-Events worked fine,
but the app **never appeared in the Accessibility list** even after a clean
`tccutil reset Accessibility com.rungie.claude-in-safari`, and the
"Request Accessibility access" button did nothing visible. That is the
fingerprint of calling the sandbox-blocked `AXIsProcessTrusted*` APIs instead
of the Post-Event APIs. The runtime gate now uses
`CGPreflightPostEventAccess()` (silent check) and `CGRequestPostEventAccess()`
(prompts AND lists the app) in `PermissionsHelper`.

⚠️ **Do NOT reintroduce `AXIsProcessTrusted` /
`AXIsProcessTrustedWithOptions` / `kAXTrustedCheckOptionPrompt` for the grant.**
They request Full Accessibility, which the sandbox blocks. (The separate
constraint on cross-app AX *reads* failing under the sandbox — even when the
grant is shown — is documented below and remains accurate.)

**Keyboard actions (`type`, `key`) always require Accessibility.** Without the
grant, `requireAccessibility()` throws `BridgeError.accessibilityDenied`, which
surfaces as a `permission_denied` response with `data.requires: "accessibility_grant"`.

**Mouse actions have a dual-path model.** When the key-window predicate passes
(Safari is frontmost AND the front window's current-tab URL matches the target),
the trusted CGEvent fast-path is taken and Accessibility IS required — the
dispatcher checks `PermissionsHelper.isAccessibilityGranted()` as gate 2 of the
predicate. If the grant is missing the fast-path silently falls back to JS
synthetic DOM events; no `accessibility_grant` error is emitted on the mouse
path. When the predicate misses for any other reason (Safari backgrounded, URL
mismatch, etc.) the JS fallback is taken unconditionally. See the
"Mouse: key-window fast-path + JS synthetic DOM events fallback" subsection
below for the full gate sequence and residual risks.

### Why `CGEvent.postToPid` instead of the foreground HID tap

Earlier versions called `event.post(tap: .cghidEventTap)` which routes
synthesized events to whatever app currently owns keyboard focus. When
the user is reading their terminal or editor while the tool issues a
`computer.type "hello"`, those keystrokes land in the user's
foreground app — NOT Safari. Today's smoke testing reproduced exactly
that bug.

The current implementation calls `event.postToPid(safariPid)` instead,
which delivers events directly to the Safari process regardless of
which app has foreground focus. Same `isTrusted: true` semantics
(sites can't distinguish from real input); same Accessibility gate
(macOS still requires the grant before posting).

### Why a sandboxed app CANNOT use cross-app AX for coordinate translation

A critical constraint discovered empirically and confirmed by Apple DTS
(Apple Developer Forums threads
[794253](https://developer.apple.com/forums/thread/794253) and
[805556](https://developer.apple.com/forums/thread/805556)):

**A sandboxed macOS app cannot use cross-app Accessibility APIs, even
with TCC granted.**

`AXUIElementCopyAttributeValue` on *another* process silently fails at the
sandbox-IPC layer below TCC. No error is returned; the call simply produces no
data. This is not a TCC denial (System Settings may show the permission as
granted); it is a fundamental sandbox boundary. (This is why we never query
`AXIsProcessTrusted()` either — see the two-permissions table above — and gate
on `CGPreflightPostEventAccess()` instead.)

In practice: even if the user grants Accessibility access, `computer`
tool click dispatch cannot use AX to:

- Read Safari's `AXWebArea` screen rect to translate viewport coords.
- Write `kAXMainAttribute = true` to route keystrokes to a specific
  Safari window.

Both operations silently fail on sandboxed callers.

### Mouse: key-window fast-path + JS synthetic DOM events fallback

Mouse events are delivered via `event.post(tap: .cghidEventTap)` — the HID
event tap — which routes to the frontmost/key window. The ToolDispatcher
key-window gate ensures Safari is that window before any mouse method is
called. `CGEvent.postToPid` was originally used for mouse events but was
found not to work: even with the correct coordinate embedded in the event and
the cursor warped to the target, WebKit does not reliably hit-test `postToPid`
mouse events at the intended location. The HID tap route resolves this because
the OS uses the real cursor position (which we warp beforehand) for hit-testing.
No new entitlement is required — Accessibility is already held. Mouse events
cannot be delivered via `postToPid`; keyboard events cannot use the HID tap
(they must reach Safari's pid regardless of which app is frontmost).

**Fast-path (when the target window IS already the key window):** For the
6 scoped actions (`left_click`, `right_click`, `double_click`, `triple_click`,
`hover`, `scroll`), the dispatcher runs a passive key-window predicate and,
when it passes, dispatches via the HID event tap (`isTrusted: true`):

1. `inputBridge != nil` and `PermissionsHelper.isAccessibilityGranted()` —
   accessibility gate checked as a plain Bool (no throw, no `permission_denied`
   surface on the mouse path).
2. `SafariUIQueries.isSafariFrontmost()` — cheap `CGWindowListCopyWindowInfo`
   check using window owner-PID and layer metadata (session-independent, no
   Screen Recording TCC grant needed), no Apple Events. Deliberately avoids
   `NSWorkspace.frontmostApplication`, which returns unreliable results from
   the sessionless MCP stdio subprocess context. Returns false immediately
   when Safari is backgrounded (the common case), skipping the AppleScript
   round-trip.
3. `resolveOnly()` JS hop — returns `screenCoordinate` and `windowMatchURL`.
4. `AppleScriptBridge.frontWindowCurrentTabURL()` — reads the URL of the
   current tab of Safari's front window (already-granted AE channel;
   `isJavaScriptCall: false`). Matches against `windowMatchURL`.
5. On match: `requireSafariPid()` + `CGEventBridge.<method>(at: screenCoordinate)`.
   Result carries `method: "native"`.
6. Any miss or throw at any gate → `os_log` + `return nil` → JS fallback.

**Strict no-activate invariant:** The mouse fast-path MUST NEVER call
`setSafariWindowFront`, `activate`, or any foreground-raising mechanism.
`frontWindowCurrentTabURL()` is a passive read-only call; it does not contain
`activate`. The key-window predicate only reads state — it never changes it.

**Cursor warp and restore:** The trusted mouse fast-path calls
`CGWarpMouseCursorPosition` to move the hardware cursor to the target
coordinate before posting events via the HID tap. The button is held down
between events (30 ms after each mouseDown before its mouseUp, and between the
clicks of a double/triple click; for a drag, 30 ms after the mouseDown, 8 ms
between the interpolated moves and 30 ms before the mouseUp), because WebKit
asks the system which buttons are pressed when it handles an event. After the
final mouseUp the fast-path waits 10 ms (so WebKit can dequeue and hit-test the
click against the warped position) and then restores the cursor to the
position it held before the action. The net visible effect is a brief pointer
jump to the target followed by a return to the original position: ~40 ms after
the mouseDown for a single click, ~126 ms for a default drag.
This only occurs when Safari is already the key/frontmost window, matching
real automated-click behavior. `CGWarpMouseCursorPosition` requires only
Accessibility permission (already held for the fast-path); no extra
entitlement is needed. If event construction throws after the warp, the
cursor is restored immediately (no settle) before the error propagates. A
click or drag with `modifiers` then clears each modifier it added that the
system state still holds (see "Keyboard caveats" below for why).

**Residual risks (accepted best-effort):**
- Chrome or a sheet may steal first-responder between the predicate check and
  the HID tap post (check→post TOCTOU race). Worst case: a swallowed click
  the model can retry.
- Two Safari windows with the same current-tab URL → first match wins (same
  collision case as `setSafariWindowFront`, documented in `AppleScriptBridge`).
- Modal sheets and drawer windows may prevent the click from reaching the
  content area even when the predicate passes.

**JS fallback (all other cases):** all mouse actions fall back to synthetic
DOM events dispatched by the JS content-script world:
1. The JS handler at `src/extension/capture/computer.ts` receives the click
   action and dispatches to `coordinateClickInjected` (for coordinate-based
   clicks) or `clickInjected` (for ref-based clicks) in the page world.
2. These functions use `document.elementFromPoint(x, y)` or `document.querySelector`
   to resolve the target, then dispatch a faithful pointer/mouse event sequence:
   `pointerover → pointerenter → pointermove → mouseover → mouseenter → mousemove →
   pointerdown → mousedown → focus → pointerup → mouseup → click` (or `contextmenu`
   for right-click; multiple cycles for double/triple).
3. Events have `isTrusted: false`. Sites with anti-bot protections that gate on
   `event.isTrusted` may not respond.

`left_click_drag` and `scroll_to` are always JS-only (not in the scoped-action set).

### Keyboard: JS resolve hop then CGEvent.postToPid

For `type` and `key`, the CGEvent path is still used:

1. **Look up Safari's PID** via `NSWorkspace.runningApplications`
   (`SafariUIQueries.safariPid()`).
2. **JS resolve hop** — send a `_resolveOnly: true` request to the
   target tab's content world via `SFSafariApplication.dispatchMessage`.
   The JS handler returns `{ windowMatchURL }` — the URL of the target
   tab, used to identify which Safari window needs to be reordered.
3. **Window reorder** — the dispatcher calls
   `AppleScriptBridge.setSafariWindowFront(matchingTabURL:)` which runs:
   ```applescript
   tell application "Safari"
     repeat with w in windows
       if URL of current tab of w is "<windowMatchURL>" then
         set index of w to 1
         exit repeat
       end if
     end repeat
   end tell
   ```
   This iterates Safari's windows, finds the one whose current tab URL
   matches the URL returned by the JS resolve hop, and reorders that
   window to index 1 — WITHOUT activating Safari at the macOS app level.
   URL matching is used (not AppleScript window ids) because Web Extension
   `chrome.windows` ids and Safari AppleScript window ids are different
   numbers with no mapping between them.
   Empirically verified: `set index of w to 1` does not bring Safari to
   the foreground (terminal stays frontmost). `activate` would — we
   deliberately use the index-set form.
4. **CGEvent dispatch** — synthesize the CGEvent and route it via
   `postToPid(safariPid)`. Delivers `isTrusted: true` OS-level events
   regardless of which app is in the foreground.

Safari stays in the background throughout; the user's terminal never
receives the keyboard input.

#### Keyboard caveats (verified empirically 2026-06-02 via live MCP exercise)

The Post-Event-access fix (above) was confirmed working end-to-end: `type`,
`key`, and the mouse fast-path all returned `method: "native"` with the grant
in place. While exercising them, two behaviors are worth recording so callers
don't mistake them for failures:

- **`type` and PLAIN `key` presses work regardless of focus.** Because they
  post raw events via `postToPid(safariPid)`, ordinary characters, `Backspace`,
  arrows, `Enter`, `Tab`, etc. (and the `repeat` count) deliver to Safari's
  focused element whether or not Safari is the active app.

- **Cmd-modified menu key-equivalents only fire when Safari is the ACTIVE app.**
  Shortcuts like `cmd+a` (select-all), `cmd+c`/`cmd+v`, etc. are resolved through
  the app's key-equivalent / responder chain, which macOS only runs for the
  *active* application. The keyboard flow reorders the target Safari *window* to
  front (step 3) but deliberately does NOT `activate` Safari at the app level —
  so when Safari is backgrounded a posted `cmd+a` is delivered but NOT
  interpreted as select-all (it no-ops). Confirmed: `cmd+a` was a no-op with
  Safari backgrounded and worked once Safari was frontmost. Implication: don't
  rely on Cmd-based editing shortcuts unless Safari is frontmost — prefer
  explicit selection (`triple_click` to select a field's contents) or
  character-level edits (`Backspace` with `repeat`), which work regardless.

- **Every posted event carries exactly the modifiers its call asked for.**
  Events are built from a `.hidSystemState` `CGEventSource`, and a new event
  starts with that source's current modifier state. Measured on macOS 27.2: an
  event posted at the HID tap OVERWRITES that state
  (`CGEventSource.flagsState` and `keyState` alike) with the event's own
  modifier flags — a cmd-click while the user held right Shift left the state
  at cmd only — and the state stays so across later connector events until
  the next real hardware event (any mouse move or key press), which restores
  exactly what the user holds; the user's own typing is not affected.
  `postToPid` posts do not change the state. So `CGEventBridge` sets the
  modifier flags of every event it builds explicitly, keeping the other bits
  CoreGraphics gives the event: none for `type`, plain keys, moves, scrolls
  and unmodified clicks; the chord's own on both events of `key "cmd+a"`; the
  `modifiers` on every event of a modified click or drag. A modified click or
  drag then ends — after its final mouseUp, the cursor settle and the cursor
  restore, and also when it fails part-way — by reading the state again and,
  for each modifier the action added (asked for and not set before it) that
  is still set, posting a `flagsChanged` key-up at the HID tap whose flags are
  the current ones minus what it clears (with those keys' left/right device
  bits). It never posts a modifier that is not currently set and never tries
  to restore the user's keys; their next hardware event does that. A chord
  needs no release: nothing on the keyboard path is posted at the HID tap.
  Because a plain mouse action posts explicit empty flags at the HID tap, a
  modifier the user is holding drops out of the state until their next
  hardware event puts it back.

- **One input action at a time.** All `CGEventBridge` input actions (each
  click variant, drag, hover, scroll, key press and `type`) run under one
  lock per bridge, held for exactly that action — its cursor restore and
  modifier release included — and released before it returns, so two MCP
  sessions sharing the worker's bridge never interleave their events, and a
  `browser_batch` holds it per step, never across steps. Waiting suspends
  (no thread is blocked), the pauses inside an action suspend too, and a
  call cancelled while waiting stops waiting without taking the lock.

- **Pre-delivery tab-verify guard.** Before posting keystrokes the dispatcher
  runs a verify hop to confirm the target tab is still the resolvable front tab.
  If it cannot — e.g. a native context menu from a prior `right_click` is open,
  or focus moved to a non-web surface — it REFUSES with
  `[tab_mismatch] computer.key: pre-delivery verify hop failed; refusing to type
  into an unknown tab` rather than blindly delivering input somewhere unintended.
  This is intentional safety, not a bug. Dismiss the intercepting UI (click
  elsewhere, or let Safari background so a native menu closes) and retry.

### AppleEvents: the sandbox-compatible window-focus escape hatch

`com.apple.security.temporary-exception.apple-events` (see §2) is
what makes step 3 above possible. Apple Events cross the sandbox
boundary because the sandbox profile explicitly whitelists
`com.apple.Safari` as an Apple-Events target. AX does not have an
equivalent whitelist mechanism — it is blocked wholesale for cross-
process operations from sandboxed callers.

Why `set index of w to 1` instead of `activate`:

- `activate` is the standard AppleScript command that brings an
  application to the macOS foreground — exactly what we want to avoid.
- `set index of w to 1` reorders Safari's internal window stack (the
  order the `windows` property returns them) without changing macOS
  app-level focus. Safari stays backgrounded; the matched window
  becomes Safari's "window 1" for internal routing purposes.
  Empirically confirmed across multiple macOS / Safari version
  combinations during smoke testing.

Practical notes:

- `CGRequestPostEventAccess()` shows the system prompt AND adds this
  sandboxed app to the Accessibility (Post-Event) list, then returns the
  current grant. The "Request Accessibility access" UI button calls it and
  ALSO opens System Settings as a fallback, so a user who already dismissed
  the prompt (or wants to re-toggle the grant) has a reliable next step. See
  `AppState.requestAccessibilityAccess`. (Do NOT revert to
  `AXIsProcessTrustedWithOptions` — under the sandbox its prompt never fires
  and the app is never listed; see the two-permissions table in §8.)
- `PermissionsHelper.accessibilityOverride` is a test seam that lets
  XCTest force a known result without granting real Accessibility
  access to the xctest binary. Used heavily by `CGEventBridgeTests`.
- `PermissionsHelper.openAccessibilitySettings` uses the
  `x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`
  URL scheme. The Automation pane uses `?Privacy_Automation`.
- `SafariUIQueries.safariPidOverride` is a test seam that lets unit
  tests stub the PID without a running Safari.
- `SafariUIQueries.safariFrontmostOverride` is a test seam that lets
  unit tests force the `isSafariFrontmost()` return value. Dispatcher
  tests set it to `false` in `setUp` so existing mouse-action tests
  exercise the predicate-miss (JS fallback) branch deterministically.

## 9. Shim / SMAppService-worker split (TCC responsible-process)

This is the entitlements-side companion to
[`TCC_RESPONSIBILITY.md`](TCC_RESPONSIBILITY.md) §4 (the full design and
the on-device spike result). It records *which process holds which grant*
under the built architecture.

The single `MCP Connector` binary now selects one of **four** roles in
`App.swift main()` (arg checks BEFORE stdin sniffing, so a launchd-spawned
worker can never misroute on stdin shape):

| Role | Trigger | TCC-protected work | Responsible process |
|---|---|---|---|
| **shim** | `stdinSuggestsMCPMode()` (terminal child) | **none** — pure JSON-RPC relay; answers `initialize` locally | the terminal (harmless — it never sends an AE or posts a `CGEvent`) |
| **worker** | `--worker` (launchd MachServices demand-launch, `ppid==1`; idle-exits) | **all** Apple Events + `CGEvent` | **`com.rungie.claude-in-safari`** (re-homed by SMAppService) |
| **direct-stdio** | `--mcp-stdio` (hermetic smoke seam) | all, in-process | whatever launched it (test only) |
| **UI** | none of the above | onboarding probes | the app itself (Finder/Terminal launch) |

**Why this fixes attribution.** The old terminal-spawned stdio server did
its Apple Events / `CGEvent` work directly, so TCC walked the parent chain
to the terminal and filed the grant there. Now that work lives only in the
worker, which is a **direct launchd child** registered via
`SMAppService.agent(plistName:)` whose plist sets
`AssociatedBundleIdentifiers=com.rungie.claude-in-safari`. The original
on-device attribution spike (a **deleted throwaway** branch once named
`spike/tcc-attribution`, recoverable via `git reflog`; no longer in
`git branch -a`) confirmed this re-homes **both** the Automation prompt
**and** the Post-Event (Accessibility) grant to our bundle for the sandboxed
worker, with `ppid==1`. That spike proved attribution under `RunAtLoad=true`;
it did NOT cover demand-launch or `register()`-on-`.enabled` approval
persistence — those are covered by the post-sleep self-heal work (see
`docs/TCC_RESPONSIBILITY.md` §7). The shim's terminal-attributed responsibility
is harmless because the shim does zero protected work.

**Worker lifecycle: MachServices demand-launch + idle-exit (NOT resident).**
The plist sets `RunAtLoad=false` / `KeepAlive=false` and declares a
`MachServices` entry (`group.com.rungie.claude-in-safari.worker.xpc` — the
app-group prefix is REQUIRED so the sandboxed shim may `bootstrap_look_up` the
service with NO `temporary-exception.mach-lookup.global-name` entitlement; a
bare `com.rungie.…` name is silently lookup-denied. The LaunchAgent `Label`
stays `com.rungie.claude-in-safari.worker`.). launchd arms
that Mach port at load and demand-launches the worker on the shim's first XPC
`wake` message (`MCPShim.sendWorkerWakeup` → `WorkerXPCListener`); the worker
then self-binds the in-container rendezvous and serves N concurrent shims, and
**idle-exits** (`exit(0)`, ~5 s grace in `WorkerSessionManager`) after its last
session drops — gated on no connector UI window being open (a `mayIdleExit`
predicate wired from `runWorkerMode()`; the timer re-arms when the window
closes). launchd re-launches it on the next wakeup. This does NOT affect
attribution or entitlements: a re-launched worker is the same signed bundle
with the same `AssociatedBundleIdentifiers`, so **prior Apple-Events /
Post-Event grants persist across the idle-exit/re-launch** — grant persistence
is bundle-attributed, never residency-dependent. (The Mach service NAME is a
launchd-registered string, not a filesystem path, so it imposes no `sun_path`
budget and no per-user path; the App-Group socket constraint below still
governs the Unix rendezvous/relay sockets, which the worker self-binds.)

**The appex was always correctly attributed.** The Safari Web Extension
(`.appex`) is launched by launchd / Safari, never as a terminal child, so
its Apple Events and `CGRequestPostEventAccess` grants have always filed
under `com.rungie.claude-in-safari.Extension`. It was never disclaimed and
needs no change — the split above is exclusively about the stdio path.

**App-Group socket is a HARD sandbox constraint, not a `/tmp` nicety.**
The shim↔worker JSON-RPC channel (`<mcpUuid>.mcp.sock`) and the worker
accept rendezvous (`worker.accept.sock`) **must** live inside
`/Library/Group Containers/group.com.rungie.claude-in-safari/mailboxes/`
(the App-Group container backed by the
`com.apple.security.application-groups` entitlement, §2), alongside the
existing appex `<mcpUuid>.sock`. A Unix socket bridging the non-sandboxed
terminal-side shim to the sandboxed worker is only sandbox-permitted when
both ends are same-team and the socket is in the shared App-Group
container. The worker **hard-gates** on this: if the App-Group container
resolves to nil it exits non-zero rather than falling back to `$TMPDIR`
(a `/tmp` socket would silently break appex routing AND would be rejected
by App Store review if exposed via a path temporary-exception). Do **not**
introduce any `/tmp` or temporary-exception-path socket.

**Background-helper onboarding.** SMAppService registration surfaces a
one-time, user-visible Login Item ("allow in background") approval. The
onboarding UI exposes its status and a register/approve affordance in
`UI/PermissionsView.swift` (a "Background helper" row) and
`UI/StatusView.swift`; `UI/AppState.backgroundHelperStatus` drives it and
is folded into `isFullyOnboarded`. Both the shim startup and the UI button
converge on the idempotent `WorkerService.ensureRegistered(log:)`.

**No new entitlement.** The worker is the **same signed bundle** as the
app, so it inherits the existing Apple Events entitlements (§2) and
`CGRequestPostEventAccess` (§8) unchanged; SMAppService and
`AssociatedBundleIdentifiers` are public, sandbox-compatible, macOS-13+
APIs. The compliant path carries **no** private symbol — verified
whole-binary by `app/scripts/verify-no-private-symbols.sh` (`nm -u` /
`strings` / `otool -L` on the final Release `.app` binary AND the embedded
`Extension.appex`).
