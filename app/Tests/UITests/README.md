# UI tests

XCTest sources for the SwiftUI surface. **Wired** into the
`ConnectorTests` xctest bundle (`project.yml`). Run via:

```bash
cd app
xcodebuild test -scheme ClaudeSafariConnector -destination 'platform=macOS' \
  CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO
```

## What's covered

- `FirstLaunchTests` — pure JSON-merge logic in `FirstLaunchManager`,
  including:
  - Merging into an empty config.
  - Merging without clobbering other top-level keys.
  - Preserving other MCP servers under `mcpServers`.
  - Replacing an existing `claude-in-safari` entry.
  - Rejecting non-object roots.
  - JSON round-trip through `JSONSerialization`.
  - Fallback shell-command formatting (quotes paths with spaces).
  - Standard installs list shape.

## What's NOT covered

- `registerMcpServer(for:)` — opens an `NSOpenPanel`, requires user
  interaction, and writes to a security-scoped URL. Manual smoke during
  release verification.
- Live SwiftUI rendering — visual smoke during release verification.
- AppKit notification observation in `AppState` — stateful, requires a
  running NSApplication.
