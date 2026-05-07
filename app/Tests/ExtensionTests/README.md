# Extension tests (deferred)

XCTest sources for the Safari Web Extension handler live here. Unlike
the sibling suites under `app/Tests/` (`BridgeTests/`,
`SwiftIPCTests/`, `UITests/`), these are **not** wired into the
`ConnectorTests` xctest bundle in `project.yml`. The bundle
explicitly excludes `ExtensionTests/**`.

## Why deferred

Both files use `@testable import Extension`, which requires the test
bundle to link against the `Extension` target — but `Extension` is a
`bundle.app-extension`, and unit-testing one through XCTest's
`BUNDLE_LOADER` / `TEST_HOST` mechanism doesn't sit cleanly with the
App Group / sandbox model the .appex relies on. The cleanest fix is
either:

1. Lift the unit-testable surface (`MailboxClient`,
   `decodeEnvelope` / `encodeToolResponseAsAny`) into a shared module
   both targets can link against, or
2. Configure a second xctest target with `TEST_HOST` pointing at the
   .appex's executable, plus `MACH_O_TYPE=mh_dylib` adjustments.

Either approach is meaningful refactoring. The wired suites already
cover the shared `MailboxFraming` round-trip (`SwiftIPCTests/`) and
the bridge / first-launch paths, so the gap here is the .appex-side
adapter only.

## What's covered (when wired)

- `MailboxClientTests` — full round-trip against an in-test fake
  Unix-domain-socket server: connect/disconnect lifecycle,
  request/response correlation by id, receive timeout, send-after-
  disconnect, and framing-fault recovery.
- `SafariWebExtensionHandlerTests` — codable surface tests for
  `decodeEnvelope(fromUserInfoValue:)` and
  `encodeToolResponseAsAny(_:)` covering both `[String: Any]` and
  `String` userInfo payload shapes, unknown-kind handling, and
  encoding of both `ok` and `err` responses.

## What's NOT covered (even when wired)

- `beginRequest(with:)` end-to-end: requires a live
  `NSExtensionContext`, which only Safari can hand out.
- Real Safari → .appex → .app traffic — needs an installed,
  developer-signed extension host enabled in Safari preferences.

## Pattern reference

When you wire this up, follow the same shape as `ConnectorTests` in
`project.yml`:

```yaml
ExtensionConnectorTests:
  type: bundle.unit-test
  platform: macOS
  sources:
    - path: Tests/ExtensionTests
  dependencies:
    - target: Extension
    # plus a host application target for TEST_HOST
  settings:
    base:
      BUNDLE_LOADER: "$(TEST_HOST)"
      TEST_HOST: "$(BUILT_PRODUCTS_DIR)/.../Extension.appex/Contents/MacOS/Extension"
```

Then add the new target to the scheme's `test.targets` list.
