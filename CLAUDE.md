# claude-safari-connector — project notes for Claude

## What this project is

A Safari port of Anthropic's `claude-in-chrome` MCP connector, packaged
as a single Mac App Store-style `.app`. The `.app` embeds a Safari Web
Extension (`.appex`) and the main binary doubles as the stdio MCP
server. It exposes 20 tools whose names and schemas exactly mirror
`mcp__claude-in-chrome__*`; the only externally visible difference is
the prefix swap to `mcp__claude-in-safari__*` at the MCP-server
registration layer.

## Two-language layout

- `src/` — TypeScript. Builds the Safari Web Extension JavaScript
  bundle (non-persistent background page + content scripts).
- `app/` — Swift / Xcode. Two targets:
  - `ClaudeSafariConnector` (`application`) — the main `.app`. Hosts
    the SwiftUI onboarding/settings/logs UI **and** the stdio MCP
    server. Mode is selected at launch in `App.swift`.
  - `Extension` (`app-extension`) — the Safari Web Extension `.appex`.
    Its JavaScript payload is built from `src/extension/` by `bun run
    build` and lands in `app/Extension/Resources/`.
- `tests/` — Bun test suite (TS), with the contract fixture corpus
  under `tests/contract/fixtures/`.
- `tools/`, `scripts/` — Bun-runnable build & maintenance helpers.
- `docs/` — public-facing documentation. Notable entries:
  - [`docs/PROTOCOL.md`](docs/PROTOCOL.md) — wire protocol spec and the
    "known information leaks" surface table.
  - [`docs/PRIVACY.md`](docs/PRIVACY.md) — human-readable privacy policy
    (the file the App Store privacy-policy field points to).
  - [`docs/MANUAL_SMOKE.md`](docs/MANUAL_SMOKE.md) — manual end-to-end
    smoke procedure for release sign-off.

The TS bundle landing zone (`app/Extension/Resources/`) is the only
cross-language coupling at build time. P7 owns that pipeline.

## Wire protocol contract

The envelope shape used between the TS extension and the Swift app is
the project's load-bearing invariant. It is defined twice — once per
language — and the two definitions must stay in lockstep:

- TS: [`src/shared/envelope.ts`](src/shared/envelope.ts) — types + Zod
  schemas + `parseEnvelope` / `serializeEnvelope`.
- Swift: [`app/Shared/MailboxProtocol.swift`](app/Shared/MailboxProtocol.swift)
  — `Envelope` enum + `Codable` + `MailboxFraming`.

The fixture corpus under
[`tests/contract/fixtures/`](tests/contract/fixtures/) is the executable
spec: every example must round-trip through both parsers. The
cross-language gate is
[`app/scripts/validate-fixtures.swift`](app/scripts/validate-fixtures.swift),
runnable as `bun run validate:swift-fixtures`. Any change to one side
that the other doesn't match makes that script fail.

See [`docs/PROTOCOL.md`](docs/PROTOCOL.md) for the public protocol
documentation.

## Tool surface

20 tools, registered in
[`src/extension/background/dispatch.ts`](src/extension/background/dispatch.ts)
via `buildProductionRegistry`. The closed set of names lives in
[`src/shared/protocol.ts`](src/shared/protocol.ts) (`TOOL_NAMES`).

The schema snapshot used by both languages is
[`tests/fixtures/tool-schemas.snapshot.json`](tests/fixtures/tool-schemas.snapshot.json),
loaded by:

- the TS side via `import ... with { type: 'json' }` in `protocol.ts`;
- the Swift side from the .app bundle's Resources at runtime
  (`tool-schemas.snapshot.json`, copied in by `project.yml`).

The snapshot is character-for-character verbatim from the upstream
`mcp__claude-in-chrome__*` tools. Renaming the prefix to
`mcp__claude-in-safari__*` happens **only** at the MCP-server
registration layer (Swift `MCPServer.swift`); descriptions, schemas,
and parameter shapes pass through untouched so models trained on the
Chrome connector work without prompt changes.

## Module boundaries (TS)

The TS side enforces an architectural hierarchy via
[`eslint-boundaries.config.mjs`](eslint-boundaries.config.mjs). Roughly:

1. `shared`, `utils`, `errors`, `config` (independent).
2. Per-subsystem modules under `src/extension/{bridge,tabs,dom,input,capture,shims,drains,batch,stubs}`.
3. `ext-content` (orchestration), `ext-bg` (composition root for the
   background page), `app` (final entry-points: the background-page
   composition root `src/extension/background/index.ts`, the
   content-script composition root `src/extension/content/index.ts`,
   and the build-time `src/extension/manifest.ts`).

Don't add new `src/` subdirectories without updating that config — the
ESLint rule will refuse the import otherwise. Only `index.ts` is a
public entry-point per module; deeper paths are private.

## Testing pyramid

1. **TS unit tests** (`bun test`) — per-module behaviour (run `bun test`
   for the current count).
2. **TS contract tests** (`bun run test:contract`) — every tool
   round-trips through `dispatch()` and the parsed envelopes must match
   the fixtures.
3. **Swift fixture validator** (`bun run validate:swift-fixtures`) — a
   CLI Swift script that decodes/re-encodes the same fixtures via the
   Swift `Envelope` Codable. This is the cross-language drift gate.
4. **Swift unit tests** (`xcodebuild test`, ~271 tests across 17 suites) —
   sources live under `app/Tests/{BridgeTests, SwiftIPCTests, UITests}/`,
   wired into the `ConnectorTests` xctest target via `project.yml` and the
   `ClaudeSafariConnector` scheme's `test` action. The
   `app/Tests/ExtensionTests/` suite remains deferred — unit-testing a
   `bundle.app-extension` target requires test-host plumbing that conflicts
   with the App Group / sandbox model. See [`app/README.md`](app/README.md)
   for the per-suite breakdown, and the top-of-file comment in
   `app/Tests/ExtensionTests/SafariWebExtensionHandlerTests.swift` for the
   deferred-suite rationale and wiring instructions.

`bun run test:full` runs everything on the TS side; the Swift XCTest
suites run separately via `cd app && xcodebuild test …`.

## Build & run quickstart

See [`README.md`](README.md) — "Install (developer)" and "Develop"
sections.

### Canonical install (notarized — no toggle needed)

```bash
app/scripts/build-and-install.sh
```

Builds the Release configuration, signs with `Developer ID Application`,
notarizes, staples, installs to `/Applications`, and refreshes
LaunchServices. Safari loads the extension **without** the
"Develop → Allow Unsigned Extensions" toggle. Takes 1–5 minutes due
to the notary round-trip. See `docs/MANUAL_SMOKE.md` "Quick install
(notarized)" for the step-by-step breakdown.

### Debug / inner-loop builds

Command-line `xcodebuild` invocations should use
`-derivedDataPath "${TMPDIR}/claude-safari-build"` (not `./build` or
any other project-relative path). Note: despite being under `${TMPDIR}`,
macOS LaunchServices **does** auto-index this location — if the wrong
extension copy appears in Safari, run `app/scripts/clean-registrations.sh`
to unregister stragglers. Debug builds also require the
"Develop → Allow Unsigned Extensions" toggle in Safari (resets on
every Safari restart).

## Permissions & entitlements

Apple-Events + Accessibility entitlement requirements and the
sandboxed-TCC permission model are documented in
[`docs/ENTITLEMENTS.md`](docs/ENTITLEMENTS.md). Non-obvious rules:

- **Do not remove `com.apple.security.temporary-exception.apple-events`
  from the main app's entitlements.** Both `automation.apple-events`
  AND `temporary-exception.apple-events` are required for sandboxed
  Apple Events to reach Safari; they protect different layers (TCC vs
  sandbox bundle-id resolution).
- **Do not use `AEDeterminePermissionToAutomateTarget`.** It has
  unfixed hang bugs and conflates sandbox-layer failures with TCC
  failures. The codebase uses the NSAppleScript natural-trigger
  pattern instead (`PermissionsHelper.executeProbeScript`).
- **Mouse fast-path is passively gated — do not add activation.**
  `left_click`, `right_click`, `double_click`, `triple_click`, `hover`,
  and `scroll` use a key-window predicate: (1) `CGWindowList` owner-PID
  check (session-independent, no Screen Recording needed) — no Apple Events,
  (2) AppleScript read of front window's current-tab URL (already-granted
  channel; the only AppleEvents call on the hot path, bounded by a 200 ms
  timeout via `AppleScriptBridge.frontWindowURLProbeTimeout` — the probe
  runs on a background queue and a timeout throws `appleScriptFailed`,
  which the dispatcher `try?`s into a predicate miss so a wedged AE
  round-trip falls through to the JS synthetic fallback instead of
  freezing the mouse path). On a match, mouse events are delivered via
  the HID event tap (`event.post(tap: .cghidEventTap)`, `isTrusted: true`)
  to the frontmost Safari window. The HID tap is required because
  `CGEvent.postToPid` does not reliably deliver mouse events into WebKit's
  hit-testing path. The cursor is warped to the target coordinate
  (`CGWarpMouseCursorPosition`) before posting, then restored ~10 ms later
  (a brief pointer jump). Keyboard still uses `postToPid` (background
  delivery to Safari's pid; HID tap would send to whichever app is
  frontmost). ANY predicate miss silently falls back to JS synthetic DOM
  events (`isTrusted: false`). The dispatcher MUST NEVER call
  `setSafariWindowFront`, `activate`, or any other foreground-raising
  mechanism on the mouse path. Residual risks: chrome/sheet first-responder
  stealing, check→post TOCTOU race, identical-URL window collision, and
  rare AE-probe timeout under system stress — all accepted as best-effort
  (worst case: a swallowed click the model can retry).

## Out of scope for v1

- App Store submission and signing certs (the .app builds and runs
  locally; release flow is documented in `app/README.md` but not
  exercised).
- A mitmproxy-style companion for capturing browser-initiated network
  requests. `read_network_requests` will keep its
  page-initiated-only limitation until a future milestone.
- iOS Safari support. macOS only.

## Where to look first

- **Add a tool** — start at `src/shared/protocol.ts` (`TOOL_NAMES`),
  the snapshot, and `src/extension/background/dispatch.ts`. Then a
  fixture under `tests/contract/fixtures/<tool>.json` and a case in
  `tests/contract/wire.test.ts`. See `docs/PROTOCOL.md` "Adding a new
  tool".
- **Change the wire shape** — both `src/shared/envelope.ts` and
  `app/Shared/MailboxProtocol.swift`, then refresh fixtures and run
  the validator.
- **Debug the Safari side** — `src/extension/background/index.ts` is
  the background-page composition root; logs surface in Safari's
  Develop → Web Extension Background Pages inspector.
- **Storage persistence** — `src/extension/background/storage.ts`
  (`BackgroundStorage`, `DebouncedFlusher`, key constants) and
  `src/extension/background/hydrate.ts` (`hydrateBackgroundState`).
  The flusher uses a 1.5 s debounce window plus immediate-commit triggers
  on disconnect, tab-close, and `runtime.onSuspend`. See
  `docs/PROTOCOL.md` Limitations for the known unload-loss surface.
- **Debug the Swift MCP server** — `app/ClaudeSafariConnector/MCPServer.swift`,
  `ToolDispatcher.swift`, `IPCMailbox.swift`. Use
  `app/test/smoke-mcp.sh` to drive the binary in MCP mode end-to-end.
- **Native input / AppleScript** — `app/ClaudeSafariConnector/Bridges/`.
  See [`app/README.md`](app/README.md) for the permissions each bridge
  needs.
- **First-launch / onboarding** — `app/ClaudeSafariConnector/FirstLaunch.swift`
  and the SwiftUI views under `UI/`.
- **Toolbar button (show-UI)** — `src/extension/background/toolbar-action.ts`
  (TS side: fires the `csc:show-ui` native message on toolbar click) and
  `app/ClaudeSafariConnector/UIWindowClaim.swift` (Swift side: flock-based
  single-window arbitration so only one process opens the window).
