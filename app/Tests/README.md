# Tests

XCTest sources for the Swift side. The `ConnectorTests` xctest bundle is
defined in `project.yml` and is wired into the `ClaudeSafariConnector`
scheme's `test` action.

Run with:

```bash
cd app
xcodebuild test -scheme ClaudeSafariConnector -destination 'platform=macOS' \
  CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO
```

## Layout

| Subdirectory | Status | Notes |
| --- | --- | --- |
| `BridgeTests/` | wired | Bridge error mapping, AppleScript escaping, CGEvent keycode tables. |
| `SwiftIPCTests/` | wired | `MailboxFraming` round-trip + alignment + recovery, `SchemaValidator` rules. |
| `UITests/` | wired | `FirstLaunchManager` JSON merge logic, UI window claim arbitration, deep-link routing, lifecycle predicates, status-view state derivation. |
| `ExtensionTests/` | **deferred** | `@testable import Extension` against a `bundle.app-extension` target requires test-host plumbing that doesn't sit cleanly with the App Group / sandbox model. The sources compile against the same shared `MailboxProtocol` types as the wired suites; wiring the .appex tests is a follow-up. See `ExtensionTests/README.md`. |

`ExtensionTests/` is excluded from the `ConnectorTests` target via
`project.yml`'s `excludes:` clause. The other three subdirectories
auto-include any `.swift` file you drop in — re-run `xcodegen generate`
after adding a file.

## Coverage

For the current test count, run:

```bash
xcodebuild test -scheme ClaudeSafariConnector \
  CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO \
  2>&1 | grep "Executed [0-9]" | tail -1
```

Wired suites (run `git ls-files 'app/Tests/**/*.swift' | grep -v ExtensionTests` for the authoritative file list):

**BridgeTests/**
- `AppleScriptBridgeTests` — string-escape correctness + error-code mapping
- `BridgeErrorTests` — wire-code mapping vs. `src/errors/codes.ts`
- `CGEventBridgeTests` — keycode table + permission gating
- `SafariUIQueriesTests` — PID lookup + frontmost-app predicate

**SwiftIPCTests/**
- `BgPageReadinessTests` — background-page readiness signalling
- `DisclaimRelaunchTests` — relaunch disclaimer flow
- `IPCMailboxTests` — server-side `EnvelopeWaiter`-by-id FIFO regression
- `MailboxFramingTests` — encode/decode + unaligned slice + recovery
- `MCPServerTests` — JSON-RPC stdio handler shape + version negotiation
- `MultiMCPTests` — multiple concurrent MCP client sessions
- `SchemaValidatorTests` — required / type / nested / enum
- `StdinMCPModeDetectionTests` — stdin mode-detection heuristics
- `ToolDispatcherRetryTests` — retry logic + backoff behaviour
- `ToolDispatcherTests` — native bridge routing + ref/coordinate dispatch
- `WireProtocolClarityTests` — error-code surface + `requires` field invariants

**UITests/**
- `DeepLinkRoutingTests` — deep-link URL routing to the right app view
- `FirstLaunchTests` — JSON merge + standard installs + shell-quote
  escaping + bookmark refresh on stale resolution
- `LifecyclePredicateTests` — app lifecycle state predicates
- `StatusViewHelperTests` — status-view state derivation
- `UIWindowClaimTests` — flock-based single-window arbitration logic

The cross-language envelope corpus under `tests/contract/fixtures/` is
exercised separately by `bun run validate:swift-fixtures` (driven by
`scripts/validate-fixtures.swift`).

## What's NOT covered (out of XCTest scope)

- Anything that requires a real Accessibility grant (synthesizing input
  events) or an Apple Events grant (driving Safari end-to-end).
- A live `NSExtensionContext` (only Safari can hand one out).
- Real Safari → .appex → .app traffic — needs an installed,
  developer-signed extension enabled in Safari preferences.
- `registerMcpServer(for:)` — opens an `NSOpenPanel`, requires user
  interaction, and writes to a security-scoped URL.
- Live SwiftUI rendering — visual appearance is verified manually.
- AppKit notification observation in `AppState` — stateful, requires a
  running `NSApplication`.

These paths are smoke-tested manually after first launch when
permissions are granted (see `docs/MANUAL_SMOKE.md`).
