# MCP Connector — Native macOS App

This directory contains the Swift / Xcode side of the project: a Mac App Store
`.app` that bundles a Safari Web Extension (`.appex`) and doubles as the MCP
server Claude Code talks to over stdio.

## Overview

Two targets, one shared bundle:

| Target | Type | Purpose |
| --- | --- | --- |
| `ClaudeSafariConnector` | `application` | Main `.app`. Hosts the SwiftUI settings/logs UI **and** doubles as the MCP server when Claude Code launches it with stdin/stdout piped. Embeds the extension. |
| `Extension` | `app-extension` | Safari Web Extension `.appex`. The JavaScript payload (built from `src/extension/` at the repo root) is dropped into `Extension/Resources/` by the TS build pipeline. |

The two communicate over an **App Group** container
(`group.com.rungie.claude-in-safari`) using a Unix-socket mailbox
(`IPCMailbox` in the main app, `MailboxClient` in the extension). Every
message on every hop travels as fragments (`Shared/Fragment.swift`; see
`docs/PROTOCOL.md` "Fragment layer").

`Shared/` is compiled into both targets: constants, the envelope protocol and
framing, the fragment layer, the appex's mailbox client and forwarder
(`MailboxClient.swift`, `AppexForwarder.swift` — here so the wired tests
cover them), and the shim↔worker socket channel.

### MCP-server startup: shim + SMAppService worker

When `MCP Connector` runs as an MCP server (stdin is a pipe or socket from a
terminal / Claude Code host), it runs as a thin **shim** (`MCPShim.swift`): it
owns the stdin/stdout JSON-RPC pipes, answers the MCP `initialize` handshake
locally, and relays every other frame over the App-Group Unix-domain socket to
a separate, launchd-parented **worker** process. The shim does **zero**
TCC-protected work — it never sends an Apple Event and never posts a `CGEvent`.

The worker is the **same binary** launched in `--worker` mode by macOS launchd,
registered via `SMAppService.agent(plistName:)` whose plist
(`com.rungie.claude-in-safari.worker.plist`) sets
`AssociatedBundleIdentifiers=com.rungie.claude-in-safari`. It is
**demand-launched** (`RunAtLoad=false` / `KeepAlive=false`): the shim's first
XPC wakeup via `MachServices` causes launchd to start the worker on demand; the
worker multiplexes per-`mcpUuid` sessions, runs `MCPServer` / `ToolDispatcher`,
performs all Apple Events + `CGEvent` work, and **idle-exits** after its last
session drops — launchd re-launches it on the next wakeup.

**Why this matters:** macOS computes the TCC "responsible process" by walking
the parent chain to the nearest recognized app. A terminal-spawned server is
filed under the terminal (iTerm, Claude Code's Node host, …), so the user never
sees a prompt for *our* app and we never appear in System Settings → Privacy &
Security → Automation / Accessibility. By moving all protected work into a
**direct launchd child** (the SMAppService worker), TCC files both the
Automation prompt and the Post-Event grant under `com.rungie.claude-in-safari`.
The `responsibility_spawnattrs_setdisclaim` ("disclaim") re-exec trick uses a
private Apple symbol and got the app rejected under App Store Guideline 2.5.1,
so this path carries **no** private symbol — verified whole-binary (app +
appex) by `app/scripts/verify-no-private-symbols.sh`.

The launch role is selected in `App.swift main()` (arg checks before stdin
sniffing): `--mcp-stdio` (hermetic direct-stdio smoke seam), `--worker`
(launchd worker), terminal-pipe stdin → shim, else the UI. See the project-root
[`docs/TCC_RESPONSIBILITY.md`](../docs/TCC_RESPONSIBILITY.md) for the full
design and on-device spike result, and
[`docs/ENTITLEMENTS.md`](../docs/ENTITLEMENTS.md) §9 for the
which-process-holds-which-grant breakdown.

### Why XcodeGen

We treat `project.yml` as the source of truth and **do not** check in the
generated `.xcodeproj`. This avoids merge conflicts on Xcode's project file
format and lets reviewers diff a single YAML file. The generated
`ClaudeSafariConnector.xcodeproj/` is gitignored (both here and at the repo
root).

## Prerequisites

- **Xcode 15.x or later** (macOS 13+ deployment target).
- **Homebrew tools:**

  ```bash
  brew install xcodegen swift-format swiftlint
  ```

- An **Apple Developer account** for code signing & distribution. The
  configured team (`GVYZ6YPF25`) is the maintainer's; forks should swap
  in their own. You can build & run locally without a paid developer
  account using the fallback flow described under "Code signing" below.

## Generating the Xcode project

From this directory:

```bash
cd app
xcodegen generate
open ClaudeSafariConnector.xcodeproj
```

Re-run `xcodegen generate` whenever you change `project.yml` or add/remove
Swift sources. (Files are auto-discovered by directory, so simply creating a
new `.swift` file under `ClaudeSafariConnector/`, `Extension/`, or `Shared/`
followed by `xcodegen generate` is enough.)

## Building

From the Xcode UI: select the `ClaudeSafariConnector` scheme and hit Run.

Or from the command line:

```bash
cd app
xcodebuild \
  -project ClaudeSafariConnector.xcodeproj \
  -scheme ClaudeSafariConnector \
  -configuration Debug \
  build
```

### Building the TS extension bundle

The extension's JavaScript is built from `src/extension/` at the repo root and
copied into `app/Extension/Resources/` by the build pipeline. From the
repo root:

```bash
bun run build
```

The Swift build will pick up whatever `.js`, `manifest.json`, and assets are
in `Extension/Resources/` at build time. The Extension target's pre-build
script also runs `bun run build`, so an Xcode build refreshes the bundle.

### Bundle version stamping

`Build Scripts/Set-Bundle-Version.zsh` is wired into both targets'
`postBuildScripts` (see `project.yml`). It writes the **built**
`Info.plist` files in place, before Code Sign:

- `CFBundleShortVersionString` ← `git describe --tags --dirty`,
  with a `-${CONFIGURATION}` suffix on non-Release builds (e.g.
  `1.0.0-Debug`, `1.0.0-dirty-Debug`). Falls back to a short hash
  then a literal `0.0.0-unknown` for tarball checkouts.
- `CFBundleVersion` ← a 17-char nanosecond timestamp
  (`YYYY.MM.DDHHMMSSnnn`), monotonic per App Store rules. The
  timestamp is computed once per `xcodebuild` invocation via a
  marker file in `${OBJROOT}` so the host app and embedded extension
  end up with **identical** values (the embedded-binary validator
  warns otherwise, and the App Store rejects).

The static `MARKETING_VERSION: "0.1.0"` and `CURRENT_PROJECT_VERSION: "1"`
in `project.yml` are kept as fallbacks for consumers that don't run
the build phase (e.g. raw `xcodebuild -showBuildSettings`); the live
build always overrides them.

### App icon

The .app bundle icon ships through the asset catalog at
`ClaudeSafariConnector/Assets.xcassets/AppIcon.appiconset/`. The catalog
holds eight pre-sized PNGs (`icon_16.png` … `icon_1024.png`) derived from
a single 1024×1024 RGBA master via `sips`; `Contents.json` maps each
slot of the macOS app-icon idiom (16/32/128/256/512 at 1× and 2×) onto
those files. `project.yml` wires the catalog in via
`ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon`, so Xcode picks up the
icon set without needing a per-target `Info.plist` entry.

### Toolbar icon

The Safari Web Extension's toolbar icon is a separate concern from the
app icon: extension PNGs are referenced by relative path inside
`manifest.json` (`icons` and `action.default_icon`) and are not part of
the asset catalog. The four sizes (16, 32, 48, 128) live as source files
under `src/extension/assets/icons/` and are copied verbatim into
`Extension/Resources/icons/` by `tools/build-extension.ts` during
`bun run build`. The TS manifest module (`src/extension/manifest.ts`)
is the source of truth for the manifest fields that point at them.

## Bundle IDs

Three IDs are referenced throughout. To rebrand for a fork, change them in
all four places listed:

| ID | Default | Where to change |
| --- | --- | --- |
| Main app | `com.rungie.claude-in-safari` | `project.yml` `targets.ClaudeSafariConnector.settings.base.PRODUCT_BUNDLE_IDENTIFIER`; `Shared/Constants.swift` (`appBundleId`) |
| Extension | `com.rungie.claude-in-safari.Extension` | `project.yml` `targets.Extension.settings.base.PRODUCT_BUNDLE_IDENTIFIER`; `Shared/Constants.swift` (`extensionBundleId`) |
| App Group | `group.com.rungie.claude-in-safari` | Both `.entitlements` files; `Shared/Constants.swift` (`appGroupId`) |

The `Info.plist` files reference these via `$(PRODUCT_BUNDLE_IDENTIFIER)` and
do not need to be edited.

## Code signing

`project.yml` sets `DEVELOPMENT_TEAM: GVYZ6YPF25` (the maintainer's Apple
Developer team) and a **dual signing strategy**:

| Configuration | Cert | Toggle needed? | Install path |
| --- | --- | --- | --- |
| **Debug** | Extension: `Apple Development` (Automatic signing). Host .app: unsigned (`CODE_SIGNING_ALLOWED: NO`, so the unsigned test bundle can load into it) | Yes — "Allow Unsigned Extensions" | Inner-loop dev only |
| **Release** | Archive built with Automatic signing, exported with `Developer ID Application` (`method: developer-id`) | **No** | `app/scripts/build-and-install.sh` |

### Debug builds (inner-loop development)

`spctl -a -vv` rejects an `Apple Development` signature ("origin=Apple
Development: …"). Safari treats it as untrusted regardless of paid-team
status and requires the toggle:

1. Safari → **Settings → Advanced → Show Develop menu**.
2. **Develop → Allow Unsigned Extensions** (Safari resets this every
   restart, so re-enable after each Safari launch).

### Release builds (Developer ID, notarized — no toggle)

The canonical Release install is:

```bash
app/scripts/build-and-install.sh
```

The script archives the Release configuration, exports it with Developer ID
signing, verifies the signature, notarizes via `xcrun notarytool` (keychain profile
`claude-safari-notary`), staples the ticket, and installs to
`/Applications`. After it completes, Safari loads the embedded
extension **without** the "Allow Unsigned Extensions" toggle.

The script prints `git describe --tags --dirty` before building and in its
summary; a checkout without a reachable tag gets a clear error. A dirty tree
is rejected unless `--allow-dirty` is explicit (development only). If only
untracked files make it dirty, the displayed source version also carries
`+untracked`; the bundle version remains the git description. Untracked
symlinks/directories/nested repos that cannot be fingerprinted are rejected
with a path-specific message rather than silently hashing outside the tree.
Source fingerprints are checked after `bun run build` / `xcodegen generate`
**and after archive/export**, before notarization: the archive's pre-build
script regenerates the TS bundle too. HEAD must not move, and both exported
app/appex short versions must equal the git version captured at startup.
Commit/fix any reported generator drift before rebuilding, even when using
`--allow-dirty`.

A cheap preflight validates wait settings and rejects live processes without
`--yes` when stdin **and stdout** are not both TTYs, before building/notarizing.
It does not stop anything. After notarization, immediately before replacement,
it inventories executable paths (not an argv-based prefilter), lists browser
hosts (Safari and conservatively any Safari Technology Preview), connector
UI, worker, appex, and shims with PIDs/parent clients, and asks once to close
them. Non-/Applications connector processes from other builds/test hosts are
shown in a separate labelled group; approving also stops those listed copies.
Browsers quit gracefully through a bounded Apple Event, only if still running.
The worker job is booted out and connector processes receive TERM then KILL
if needed. Retries handle respawns; an appex-only respawn loop does not strand
the install. A browser refusing to quit stops installation rather than losing
unsaved work. Piped output (including `| tee`) requires `--yes` if shutdown is
needed, avoiding a hidden prompt. Cancelling requires re-running the installer;
there is no exported-build reuse mode.

Stale LaunchServices registrations are cleaned before building and again
**after copying**. Discovered stray bundles are **unregistered, never deleted**,
including other agents' `$TMPDIR` build products. Only this invocation's
explicitly recreated archive/export output directories are removed after
copying. The installed app and appex are force-registered, then
`lsregister -dump` and all-version `pluginkit` listings are checked with a
bounded retry for registration-election lag. Only `/Applications` may remain.
If verification never succeeds, installation reports failure and an optional
`--reset-tcc` request is **not** performed; resolve registrations and rerun.
If macOS refuses to unregister another build, that build is still never
deleted: retire its products manually before retrying.
The notarized zip remains under `$TMPDIR`. Optional flags:

```bash
app/scripts/build-and-install.sh --dry-run-processes # read-only process inventory; no build
app/scripts/build-and-install.sh --yes          # approve process shutdown without prompting
app/scripts/build-and-install.sh --allow-dirty  # development-only dirty source escape
app/scripts/build-and-install.sh --skip-clean   # skip pre-build LS cleanup only (CI)
app/scripts/build-and-install.sh --reset-tcc    # also reset TCC consent
```

After installation, reopen Safari and check Settings → Extensions →
**MCP Connector** is enabled. Reconnect MCP clients (Claude Desktop,
ChatGPT, Claude Code `/mcp`) because stopping shims disconnects sessions.
Approve any Automation, Accessibility, and background-helper prompts.
Bounded waits use `INSTALL_PROCESS_POLL_SECONDS` (default 1),
`INSTALL_PROCESS_WAIT_POLLS` (10), `INSTALL_PROCESS_MAX_ATTEMPTS` (5),
`INSTALL_BROWSER_QUIT_TIMEOUT_SECONDS` (5), `INSTALL_REGISTRATION_MAX_ATTEMPTS`
(5), and `INSTALL_REGISTRATION_POLL_SECONDS` (1). Poll intervals may be 0
for deterministic tests with fake processes/services; counts/timeouts must
be positive integers. All settings are validated before building.
`bun run test:scripts` runs the committed installer regression tests plus
ShellCheck (also included in `test:full`). It requires `shellcheck`; the
tests use fake processes/build tools, an injected TTY predicate, zero-time
waits, isolated `$TMPDIR` directories, and automatic cleanup.
They never signal real processes, build, notarize, install, or contact
LaunchServices.

Before the slow notary round-trip the script runs
`app/scripts/verify-no-private-symbols.sh` against the freshly-exported
`.app` + embedded `Extension.appex`, failing the build if any banned
private symbol (notably `responsibility_spawnattrs_setdisclaim`) is
present — the App Store Guideline 2.5.1 gate (see
`docs/TCC_RESPONSIBILITY.md` §3/§4). It also `launchctl bootout`s any
registered `com.rungie.claude-in-safari.worker` agent before reinstall so
a stale worker can't pin the old binary, and the post-install "Next steps"
echo covers the one-time Login-Item "Allow in Background" approval for the
SMAppService worker.

> **CI note.** Wire `verify-no-private-symbols.sh` into any CI release job
> as a hard gate, invoked on the built bundle:
> `app/scripts/verify-no-private-symbols.sh "<path>/MCP Connector.app"`
> (exit non-zero = banned symbol found). It is whole-binary verification —
> do NOT infer 2.5.1 cleanliness from the source delete alone. The
> non-hermetic on-device TCC-attribution validation (Login Item, both-
> services attribution, `ppid==1`, concurrent-session isolation, resident
> grant persistence) is a manual release sign-off — see
> `docs/MANUAL_SMOKE.md` §21, not CI.

See `docs/ENTITLEMENTS.md` §7 and `docs/MANUAL_SMOKE.md` "Quick install
(notarized)" for details.

### Notarization setup (one-time prerequisites)

1. **Developer ID Application cert** — in Xcode: Settings → Accounts →
   select your Apple ID → Manage Certificates → `+` → Developer ID
   Application.

2. **App-specific password** — generate one at
   [account.apple.com](https://account.apple.com) under
   Sign-In and Security → App-Specific Passwords.

3. **Store notary credentials** in the keychain (substitute your own
   `<email>` for forks — the team ID `GVYZ6YPF25` is the maintainer's):

   ```bash
   xcrun notarytool store-credentials claude-safari-notary \
     --apple-id <email> \
     --team-id GVYZ6YPF25 \
     --password <app-specific-password>
   ```

   The profile name `claude-safari-notary` is what `build-and-install.sh`
   references. Run this command once; credentials are stored securely in
   the login keychain and persist across reboots.

### Headless / CI builds

You can override the team at the command line:

```bash
xcodebuild \
  -project ClaudeSafariConnector.xcodeproj \
  -scheme ClaudeSafariConnector \
  DEVELOPMENT_TEAM=YOURTEAMID \
  build
```

### Tests (any developer, any environment)

`xcodebuild test` is run with ad-hoc signing — see "Testing" below. The
flag set
(`CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO`)
propagates to the host app and embedded extension and avoids
provisioning churn during testing. This is independent of the
dev / archive signing path; you do not need any cert in the keychain to
run the test suite.

### Forks (without access to `GVYZ6YPF25`)

If you're forking and don't have access to the maintainer's team:

1. Change `DEVELOPMENT_TEAM` in `project.yml` to your own team ID
   (a paid Apple Developer account is recommended).
2. Update bundle IDs (see "Bundle IDs" above) so they match a
   namespace your team owns.
3. Change `teamID` in the `ExportOptions.plist` that
   `app/scripts/build-and-install.sh` writes, so the export signs with your
   own Developer ID Application identity.
4. Re-run `xcrun notarytool store-credentials claude-safari-notary ...`
   with your own Apple ID and team ID.
5. Re-run `xcodegen generate`, then run `app/scripts/build-and-install.sh`.

Debug / local builds without a Developer ID cert require the
unsigned-extensions toggle in Safari (see "Debug builds" above).

### Code signing for distribution (App Store)

For TestFlight or App Store distribution you need:

- A paid Apple Developer account.
- A **Mac App** distribution certificate **and** a **Mac Installer
  Distribution** certificate in your Keychain.
- Two App Store Connect provisioning profiles — one for the main app
  bundle id (`com.rungie.claude-in-safari`) and one for the
  extension bundle id (`com.rungie.claude-in-safari.Extension`).
  Both must enable the App Group capability for
  `group.com.rungie.claude-in-safari`.

Either let Xcode manage signing automatically (set
`DEVELOPMENT_TEAM`, leave `CODE_SIGN_STYLE: Automatic` as
`project.yml` already does), or override at archive time:

```bash
xcodebuild archive \
  -project ClaudeSafariConnector.xcodeproj \
  -scheme ClaudeSafariConnector \
  -archivePath build/ClaudeSafariConnector.xcarchive \
  DEVELOPMENT_TEAM=GVYZ6YPF25 \
  PROVISIONING_PROFILE_SPECIFIER="Mac App Store: ClaudeSafariConnector"
```

## Privacy

The connector accesses Safari tabs, page DOM, console output, and in-page
network calls only when an MCP tool call requires it; nothing is collected
passively or persisted. App Store reviewers and distribution maintainers:
see [`../docs/PRIVACY.md`](../docs/PRIVACY.md) for the full privacy policy
(this is the URL referenced from the App Store privacy-policy field).

## App Store distribution

Uploading does not go through Xcode; the flow uses App Store Connect's
zip-upload path:

1. `xcodebuild archive` to produce a `.xcarchive`.
2. Export a notarized `.pkg` (or `.app`) via `xcodebuild -exportArchive
   -exportOptionsPlist ExportOptions.plist`.
3. Upload the resulting bundle through the **Transporter** app or
   `xcrun altool --upload-package` — Apple performs review &
   notarization.

`app/scripts/build-and-upload-to-appstore.sh` does steps 1–3 for the Mac App
Store (Apple Distribution signing, a `.pkg`, upload with `xcrun altool`), and
`app/scripts/upload-to-appstore.sh` uploads an existing `.pkg`. Both read App
Store Connect API-key settings from `.env.local` (see `.env.local.example`).

Hardened runtime is already enabled (`ENABLE_HARDENED_RUNTIME: YES`).
The App Store flow does not require a separate notarization step — App
Store ingestion notarizes as part of review.

## Bundles and entitlements

The .app ships two separate bundles with separate entitlements files
because the App Group sandbox model demands it.

For the full rationale (in particular why we need BOTH
`automation.apple-events` AND `temporary-exception.apple-events`,
why we don't use `AEDeterminePermissionToAutomateTarget`, and how to
add a new Apple-Events target), see
[`docs/ENTITLEMENTS.md`](../docs/ENTITLEMENTS.md).

### Main app — `ClaudeSafariConnector.entitlements`

| Entitlement | Why |
| --- | --- |
| `com.apple.security.app-sandbox` | App Store requirement. |
| `com.apple.security.application-groups` (`group.com.rungie.claude-in-safari`) | Shared container for the Unix-domain mailbox between the .app and the extension. |
| `com.apple.security.network.client` | The sandbox treats Unix sockets as network use, so the local mailbox needs it. No outbound network traffic. |
| `com.apple.security.automation.apple-events` | Drive Safari via AppleScript (`AppleScriptBridge`). Necessary but NOT sufficient in sandboxed contexts; the array entitlement below is also required. See [`docs/ENTITLEMENTS.md`](../docs/ENTITLEMENTS.md). |
| `com.apple.security.temporary-exception.apple-events` (`com.apple.Safari`) | Sandbox bundle-id resolution gate for Apple Events. Required IN ADDITION to the boolean entitlement above — they protect different layers and are NOT redundant. The "temporary-exception" name is historical; the entitlement is App-Review acceptable with documented per-target need. See [`docs/ENTITLEMENTS.md`](../docs/ENTITLEMENTS.md). |
| `com.apple.security.files.user-selected.read-write` | Security-scoped bookmark for `~/.claude.json` / `claude_desktop_config.json` (first-launch onboarding). |

### Extension — `Extension.entitlements`

| Entitlement | Why |
| --- | --- |
| `com.apple.security.app-sandbox` | Required. |
| `com.apple.security.application-groups` (`group.com.rungie.claude-in-safari`) | Mailbox IPC with the main app. |

The extension does **not** request `automation.apple-events`. Only the
main app drives Safari directly; the extension's only external surface
is the Web-Extension JS API.

## Swift source map

| Area | Files |
| --- | --- |
| Project skeleton | `project.yml`, Info.plists, `.entitlements`, `Shared/Constants.swift`, `.gitignore`, format/lint config |
| MCP server | `App.swift`, `MCPServer.swift`, `ToolRegistry.swift`, `ToolDispatcher.swift`, `GifExport.swift`, `SavedOutputStore.swift`, `IPCMailbox.swift`, `Shared/MailboxProtocol.swift`; `app/test/smoke-mcp.sh` exercises it end to end |
| Extension handler | `Extension/SafariWebExtensionHandler.swift`, `Shared/MailboxClient.swift`, `Shared/AppexForwarder.swift` |
| Native bridges | `Bridges/CGEventBridge.swift`, `Bridges/InputActionLock.swift`, `Bridges/AppleScriptBridge.swift`, `Bridges/SafariUIQueries.swift`, `Bridges/PermissionsHelper.swift`, `Shared/BridgeError.swift` |
| UI | `FirstLaunch.swift`, `UI/ContentView.swift`, `UI/SettingsView.swift`, `UI/LogsView.swift`, `UI/PermissionsView.swift`, `UI/StatusView.swift`, `UI/AppState.swift`, `UI/LogStore.swift`, `UI/MCPHeartbeatReader.swift` |
| Contract tests | `scripts/validate-fixtures.swift`, `scripts/validate-fragment-fixtures/main.swift`, the fixture corpus under the repo's `tests/contract/` (`bun run validate:swift-fixtures`) |
| Multi-session and toolbar button | `McpInstanceId.swift`, `MCPServerCleanup.swift`, `MCPHeartbeat.swift`, `SchemaValidator.swift`, `UIWindowClaim.swift`; `test/smoke-multi-mcp.sh`, `test/smoke-toolbar.sh` |
| TCC attribution (shim and worker) | `MCPShim.swift`, `WorkerService.swift` + `com.rungie.claude-in-safari.worker.plist`, `WorkerSessionManager.swift`, `WorkerStartup.swift`, `WorkerXPCListener.swift`, `MCPTransport.swift`, `Shared/MCPSocketChannel.swift`, the 4-way launch discriminator in `App.swift`, background-helper onboarding in `UI/{AppState,PermissionsView,StatusView}.swift`, `scripts/verify-no-private-symbols.sh`; see `docs/TCC_RESPONSIBILITY.md` |

XCTest sources live under `app/Tests/`. Three of the four
subdirectories — `BridgeTests/`, `SwiftIPCTests/`, and `UITests/` —
are wired into the `ConnectorTests` xctest bundle in `project.yml` and
run as part of the scheme's `test` action (see "Testing" below).
`ExtensionTests/` is deferred because unit-testing a
`bundle.app-extension` target requires meaningful test-host
refactoring; see the top-of-file comment in
`app/Tests/ExtensionTests/SafariWebExtensionHandlerTests.swift`
for the rationale and wiring instructions.

## Generated Xcode project

`xcodegen generate` is the only supported way to produce the
`.xcodeproj`. It is gitignored (both here and at the repo root) on
purpose — `project.yml` is the source of truth.

Add new Swift files anywhere under `ClaudeSafariConnector/`,
`Extension/`, or `Shared/`, then run `xcodegen generate` to pick them
up. No editing of `.xcodeproj` files by hand.

## Testing

Two layers of Swift-side gates:

1. **Cross-language fixture validation** — runs from the repo root as
   part of the TS gate set:

   ```bash
   bun run validate:swift-fixtures
   ```

   Drives `app/scripts/validate-fixtures.swift` against
   `tests/contract/fixtures/*.json` to confirm the Swift `Envelope`
   types decode every fixture the TS side produces, then compiles
   `app/scripts/validate-fragment-fixtures/main.swift` with the
   production `Shared/Fragment.swift` and checks every golden fragment
   fixture under `tests/contract/fragments/` (same split, same
   reassembly outcomes as the TS side).

2. **XCTest** — wired via the `ConnectorTests` target in
   `project.yml` and registered on the `ClaudeSafariConnector`
   scheme. Run from this directory:

   ```bash
   cd app
   xcodegen generate
   xcodebuild test \
     -scheme ClaudeSafariConnector \
     -derivedDataPath "${TMPDIR}/claude-safari-build" \
     CODE_SIGN_IDENTITY="-" \
     CODE_SIGNING_REQUIRED=NO \
     CODE_SIGNING_ALLOWED=NO
   ```

   The three signing flags propagate to dependencies (the host app
   `ClaudeSafariConnector` and the embedded `Extension`) at the
   command-line level, so no per-target signing tweaks are needed for
   CI; the test bundle's own `project.yml` settings only cover the
   xctest target itself. Omitting `-destination` lets `xcodebuild`
   pick the host Mac. `app/test/smoke-mcp.sh` is a separate smoke test of
   the `--mcp-stdio` path (`initialize`, `tools/list`, `ping`); it needs no
   worker or launchd.

   For the current test count and suite listing, run the command above
   and look for the `Executed N tests` summary line, or run
   `git ls-files 'app/Tests/**/*.swift' | grep -v ExtensionTests`
   for the authoritative file list.

   The .appex-side `ExtensionTests/` suite is **deferred** — unit-
   testing a `bundle.app-extension` target requires test-host plumbing
   that conflicts with the App Group / sandbox model. See the top-of-file
   comment in `app/Tests/ExtensionTests/SafariWebExtensionHandlerTests.swift`
   for the rationale and the pattern for wiring it later.

## Native bridges

Each bridge under `app/ClaudeSafariConnector/Bridges/` corresponds to
a permission that macOS gates separately:

| Bridge | Permission | What it does |
| --- | --- | --- |
| `CGEventBridge` | **Accessibility — Post Event access** (`CGPreflightPostEventAccess` / `CGRequestPostEventAccess`; sandbox-compatible, NOT the AX-trust APIs) | Synthesizes OS-level input events for the `computer` tool. **Keyboard** (`type`, `key`): `CGEvent.postToPid(safariPid)` — delivers to Safari regardless of which app is frontmost, `isTrusted: true`; typing and plain keys take effect either way, but a chord with the command key (e.g. `cmd+a`) takes effect only while Safari is the active app (see `docs/ENTITLEMENTS.md` "Keyboard caveats"). **Mouse** (`leftClick`, `rightClick`, `doubleClick`, `tripleClick`, `mouseMove`, `scroll`, `mouseDrag`): `event.post(tap: .cghidEventTap)` — delivers to the key window via the HID event stream; only called when the ToolDispatcher key-window predicate passes (Safari frontmost + URL match). When the predicate misses, mouse actions fall back to content-script synthetic DOM events (`isTrusted: false`). `mouseDrag` is on the same trusted fast-path as the click family — `left_click_drag` posts a trusted HID-tap CGEvent when the key-window predicate passes, and falls back to JS synthetic DOM events on a miss. The mouse button is held 30 ms between press and release (drag moves are paced), so `MouseEvent.buttons` is correct. Every posted event carries exactly its own modifier flags, and a modified click or drag clears the modifiers it added afterwards. All input actions run under one `InputActionLock`, so concurrent sessions never interleave events (a `browser_batch` holds it per step). |
| `SafariUIQueries` | **None** (PID lookup via `NSWorkspace`; CGWindowList frontmost check — no AX/Post-Event grant needed) | Looks up Safari's running PID via `NSWorkspace`. No cross-app AX is performed — a sandboxed app cannot use cross-app AX to read another process's window geometry (`AXUIElementCopyAttributeValue` silently fails at the sandbox-IPC layer regardless of TCC grants; confirmed by Apple DTS threads 794253 and 805556). All viewport→screen coordinate translation is owned by the JS content-script world via the `_resolveOnly` dispatch hop. |
| `AppleScriptBridge` | **Apple Events** for Safari | Three roles: (1) `setSafariWindowFront(matchingTabURL:)` — iterates Safari's `windows` list via AppleScript, finds the window whose `URL of current tab` matches the URL returned by the JS `_resolveOnly` hop, then runs `set index of w to 1` to move that window to the front of Safari's internal window stack WITHOUT activating Safari at the macOS app level (`activate` would foreground Safari; `set index` does not — empirically confirmed). URL matching is used instead of AppleScript window ids because Web Extension `chrome.windows` ids and Safari AppleScript window ids are different numbers with no mapping between them. Called by the `computer` dispatcher for `type` / `key` actions to route keystrokes to the correct Safari window. (2) `frontWindowCurrentTabURL()` — a read-only probe (200 ms timeout) of the front window's current-tab URL, used by the mouse fast-path's key-window check. (3) `resizeSafariWindow(matchingTabURL:width:height:)` for `resize_window`: resizes the one window whose selected tab has that URL, keeping its top-left corner, and reads the size back. |
| `PermissionsHelper` | n/a | Static façade over `CGPreflightPostEventAccess` / `CGRequestPostEventAccess` (never `AXIsProcessTrusted`) and the NSAppleScript probe pattern (see `docs/ENTITLEMENTS.md`); deep-links into the relevant System Settings panes with `x-apple.systempreferences:` URLs. |

The .app's Permissions pane (`UI/PermissionsView.swift`) drives both
prompts so users don't hit a `permission_denied` error inside a tool
call before they've granted access. **Keyboard actions (`type`, `key`)
hard-require Accessibility** — denial returns `permission_denied`
(`requires: "accessibility_grant"`). **Mouse actions use a dual-path
model**: Accessibility is required for the trusted CGEvent fast-path;
without the grant, mouse actions silently degrade to JS synthetic DOM
events (`isTrusted: false`) — they still work, just without the HID
trust level. See `docs/ENTITLEMENTS.md §8` for the full rationale and
sandbox-vs-AX constraint.

## Toolbar button

Clicking the extension's toolbar button in Safari raises the connector's
UI window. The flow: the TS background page sends a fire-and-forget
native message `{ type: "csc:show-ui" }` → the `.appex` handler detects
it via `isShowUISignal` (bypassing the normal Envelope codec) and calls
`notify_post(AppConstants.showUINotificationName)` → every live
MCP-server process receives the Darwin notification and calls
`UIWindowClaim.tryAcquire()` → the first process to win the `flock`
calls `navigateTo(.status)` to build and raise the UI window; all others
stand down silently. If no MCP-server process is running, the native
message silently fails (cold launch; the URL-scheme path in `App.swift`
handles that case). See `test/smoke-toolbar.sh` for the smoke step.

## Layout

```
app/
├── project.yml                          # XcodeGen source of truth
├── .gitignore                           # Ignores generated .xcodeproj / build/
├── .swift-format                        # 4-space, 120-col, sort imports
├── .swiftlint.yml                       # Hygiene rules (advisory)
├── README.md                            # This file
├── Build Scripts/
│   └── Set-Bundle-Version.zsh           # Stamps CFBundleShortVersionString / CFBundleVersion
├── scripts/
│   ├── build-and-install.sh             # Notarized Release install into /Applications
│   ├── build-and-upload-to-appstore.sh  # Mac App Store build + upload
│   ├── upload-to-appstore.sh            # Upload an existing .pkg
│   ├── clean-registrations.sh           # Unregisters stray LaunchServices copies
│   ├── validate-fixtures.swift          # Cross-language fixture validator
│   ├── validate-fragment-fixtures/      # Golden fragment validator (compiled with Shared/Fragment.swift)
│   ├── verify-no-private-symbols.sh     # nm/strings/otool scan of .app + .appex (App Store 2.5.1 gate)
│   └── tests/                           # Installer regression tests (`bun run test:scripts`)
├── test/
│   ├── smoke-mcp.sh                     # End-to-end MCP smoke driver
│   ├── smoke-multi-mcp.sh               # Multi-session MCP smoke driver
│   └── smoke-toolbar.sh                 # Toolbar button smoke driver
├── ClaudeSafariConnector/
│   ├── Info.plist
│   ├── ClaudeSafariConnector.entitlements
│   ├── App.swift                        # @main; 4-way launch role: --mcp-stdio / --worker / shim / UI
│   ├── MCPServer.swift                  # JSON-RPC over an injected MCPTransport
│   ├── MCPTransport.swift               # Transport seam: StdioTransport / MailboxTransport
│   ├── MCPShim.swift                    # Thin terminal-side shim (relays to worker; zero TCC work)
│   ├── MCPHeartbeat.swift               # Heartbeat the MCP server publishes for the UI
│   ├── WorkerService.swift             # SMAppService.agent registration (ensureRegistered)
│   ├── WorkerSessionManager.swift      # Demand-launched worker accept loop + per-mcpUuid session quartet
│   ├── WorkerStartup.swift              # Worker startup: serve first, sweep stale sockets afterwards
│   ├── WorkerXPCListener.swift          # MachServices wakeup seam (demand-launch)
│   ├── com.rungie.claude-in-safari.worker.plist  # SMAppService LaunchAgent (→ Contents/Library/LaunchAgents/)
│   ├── ToolRegistry.swift               # Snapshot loader; Safari description notes and schema overlays
│   ├── ToolDispatcher.swift             # Routes calls to native bridges or the extension; batch loop; result post-processing
│   ├── SavedOutputStore.swift           # The one file-saving path: screenshots/ + page-reads/ + recordings/ in Caches
│   ├── GifExport.swift                  # gif_creator export: saves the extension's _gifData GIF (recordings/)
│   ├── IPCMailbox.swift                 # Unix-socket server
│   ├── FirstLaunch.swift                # ~/.claude.json onboarding
│   ├── McpInstanceId.swift              # Per-process MCP instance identity
│   ├── MCPServerCleanup.swift           # Graceful shutdown / cleanup helpers
│   ├── SchemaValidator.swift            # Runtime JSON-Schema validation
│   ├── UIWindowClaim.swift              # Flock-based single-window arbitration
│   ├── Bridges/
│   │   ├── CGEventBridge.swift          # Accessibility-gated input: keyboard via CGEvent.postToPid, mouse via the HID tap
│   │   ├── InputActionLock.swift        # Async mutex: one input action at a time
│   │   ├── SafariUIQueries.swift        # Safari PID + frontmost check (CGWindowList)
│   │   ├── AppleScriptBridge.swift      # Apple Events / NSAppleScript
│   │   └── PermissionsHelper.swift      # Permissions façade
│   └── UI/
│       ├── AppState.swift               # Observable app state
│       ├── ContentView.swift            # Top-level TabView
│       ├── StatusView.swift             # Connection / install status
│       ├── PermissionsView.swift        # Accessibility / Apple Events prompts
│       ├── SettingsView.swift           # Onboarding + reset
│       ├── LogsView.swift               # Live log stream
│       ├── MCPHeartbeatReader.swift     # Reads the MCP server heartbeat
│       └── LogStore.swift               # In-memory log ring buffer
├── Extension/
│   ├── Info.plist
│   ├── Extension.entitlements
│   ├── SafariWebExtensionHandler.swift  # appex entry-point: routes each fragment, acks it
│   └── Resources/                       # Populated by `bun run build`
├── Shared/
│   ├── Constants.swift                  # Bundle IDs / App Group / MCP name
│   ├── BridgeError.swift                # Shared error -> wire-code mapping
│   ├── Fragment.swift                   # Fragment layer: splitter + reassembler (every hop)
│   ├── AppexForwarder.swift             # appex fragment routing + undirected broadcast
│   ├── MailboxClient.swift              # appex send-only Unix-socket client
│   ├── MCPSocketChannel.swift           # Fragmented Swift↔Swift JSON-RPC channel (shim↔worker)
│   └── MailboxProtocol.swift            # Envelope + framing
└── Tests/                              # ConnectorTests xctest bundle
    ├── BridgeTests/                     # wired
    ├── SwiftIPCTests/                   # wired (framing + schema validator)
    ├── UITests/                         # wired (FirstLaunch merge)
    └── ExtensionTests/                  # deferred — rationale + wiring in ExtensionTests/SafariWebExtensionHandlerTests.swift (top-of-file comment)
```
