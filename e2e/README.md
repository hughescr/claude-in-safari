# e2e — manual end-to-end regression suite

A **manual**, opt-in regression suite that drives real `tools/call` requests
through the **installed** `MCP Connector.app` (the shim → SMAppService worker
path) into **real Safari**, and asserts the responses.

It is the only test tier that exercises the whole stack on-device:

```
bun (this suite)  →  MCP SDK stdio client  →  installed binary (shim, no args)
                  →  SMAppService worker    →  Safari Web Extension  →  Safari
```

It is **NOT** part of `bun test`, `test:contract`, `test:full`, or CI. The root
`bunfig.toml` pins `[test] root = "./tests"`, so plain `bun test` never sees
`e2e/**`. This suite runs **only** via `bun run test:e2e`, and even then it
**auto-skips** unless launched from an interactive terminal where a human
confirms (see the safety gate below).

## ⚠ This suite drives your REAL mouse and keyboard

When confirmed, it will:

- move and click the **real** mouse, and type on the **real** keyboard;
- bring **Safari to the foreground** (an AppleScript `activate`, which opens
  no window) and **hide Safari** (System Events hides its process, so the app
  that was behind it comes to the front) repeatedly, and at the end make
  Safari visible again if the suite hid it and restore your frontmost app.
  Hiding Safari needs the Automation permission for System Events that the
  foreground probe already uses;
- open and close **browser tabs** in your real Safari profile.

**Do not touch the mouse/keyboard while it runs.** Close anything you do not
want clicked or typed into. The mouse/keyboard tier is the reason for the
confirmation gate — there is no way to drive trusted native input invisibly.

## Safety gate (the sole guard)

In the global preload (`e2e/preload.ts`), **before anything connects or
spawns**:

- If `stdin` is **not** an interactive TTY (agents, CI, pipes, redirected
  input) → the entire suite **auto-skips**. Nothing connects, nothing is
  driven. This is what makes the suite safe to have in the repo: an agent on
  this machine has no interactive TTY, so it physically cannot fire it.
- If `stdin` **is** a TTY → a prominent multi-line warning prints, and you must
  type `yes` (read from `/dev/tty`, robust against stdin redirection) to
  proceed. Anything else skips.

There is **no environment-variable override**. The TTY confirm is the only way
to run it.

## Preconditions (run on a fully set-up machine)

1. **Install the app** (notarized, no Safari toggle needed):

   ```bash
   app/scripts/build-and-install.sh
   ```

2. **Enable the Safari extension**: Safari → Settings → Extensions → enable
   "MCP Connector". For a **debug** build also enable Develop → Allow Unsigned
   Extensions (resets on every Safari restart).

3. **Allow the background worker**: System Settings → General → Login Items &
   Extensions → "Allow in Background" for MCP Connector. A fresh install can
   need one toggle to load the launchd job.

4. **Grant TCC**: Automation (Apple Events → Safari) and Accessibility, granted
   to MCP Connector (System Settings → Privacy & Security). The first run may
   surface the system permission prompts.

If any precondition is missing, the **preflight** classifies the failure and
**fails** the run: you confirmed a real run, so every test goes red with the
category and a one-line remediation (it never passes silently). Categories:
`NOT_INSTALLED`, `WORKER_UNREACHABLE`, `WRONG_BINARY`,
`EXTENSION_NOT_CONNECTED`, `EXTENSION_ERROR`.

## How to run

```bash
bun run test:e2e
# → prints the REAL-INPUT warning, waits for you to type "yes"
```

The resolved invocation is:

```
BUN_CONFIG_PATH=./e2e/bunfig.toml bun test ./e2e \
  --preload ./e2e/preload.ts --timeout 60000 --seed 1
```

(The CLI flags are belt-and-braces: the installed Bun 1.3.x does not honor
`preload`/`timeout`/`randomize` from a `BUN_CONFIG_PATH`-selected bunfig, so we
pass them explicitly. `--seed 1` gives the deterministic order that the
bunfig's `randomize = false` declares. See `e2e/bunfig.toml`.)

### Reading the log

Each test prints `▶ <name>` when it starts and `✓`/`✗ <name> (<ms>ms)` when it
ends. Indented `↳` lines between them say what the harness did: a tab
opened, reused or closed; a page load, with the milliseconds from `navigate`
until the page was ready; a foreground switch (Safari brought to the front or
hidden), with its milliseconds. At the end
of a run the preload prints a timing summary: the time in tests, in foreground
switches (and how many foreground probes needed no switch), in page loads, and
the 10 slowest tests.

### Pointing at a non-default binary

By default the suite spawns
`/Applications/MCP Connector.app/Contents/MacOS/MCP Connector` (mirroring
`FirstLaunch.swift`). Override with:

```bash
CSC_E2E_BINARY="/path/to/MCP Connector.app/Contents/MacOS/MCP Connector" bun run test:e2e
```

## CI exclusion

This tree is excluded from CI two ways, belt-and-braces:

- the root `bunfig.toml` `[test] root = "./tests"` keeps `bun test` (and thus
  CI) away from `e2e/**`; and
- the TTY safety gate auto-skips in any non-interactive context (CI has no
  TTY), so even an accidental `bun run test:e2e` in CI is a clean skip.

## Determinism caveats

This suite touches the real OS and a real browser, so it is **best-effort**, not
hermetic:

- `navigate` returns once the new page has loaded, or after a 10 s load wait
  with `waitedForLoad: false`; tests still poll a read-back until the expected
  content/URL appears before asserting, to cover that slow case. A readiness
  poll must not use `get_page_text`'s `text`: on a page whose text is over the
  50,000-byte inline limit the result carries no `text` (it is filed).
- `computer` mouse results fall back from trusted-native delivery to
  synthetic DOM events when Safari owns no on-screen window; the tests set the
  foreground themselves (Safari in front, then Safari hidden) and prove
  delivery, and which path delivered it, via a **page side-effect** read-back
  (the event logs and counters the fixtures record, including `isTrusted`),
  never the tool return value alone. Safari in front means Safari is the
  frontmost process and owns the topmost on-screen window. Safari hidden
  means the suite hid it through System Events (`set visible of process
  "Safari" to false`): Safari is then not the frontmost process and owns no
  on-screen window, while AppleScript still counts its windows and tabs, so
  tabs stay addressable. The app that was behind Safari takes the front, and
  the topmost window may belong to any app other than Safari, or to none. Before
  acting, every such test proves its foreground with one probe (one `osascript`
  that reads both the frontmost process and the owner of the topmost on-screen
  window, what the product's mouse predicate reads); only when the probe does
  not already show the wanted state does it activate or hide Safari, and a
  switch counts only once both facts agree on two reads in a row; a failed
  probe never counts as the wanted state. Otherwise the test fails as a
  "foreground switch failed", never as a wrong-path assertion. The suite
  records that it hid Safari: activating Safari un-hides it, and the end of
  each hidden block and the teardown (also on SIGINT/SIGTERM) un-hide it with
  System Events (without activating it); the teardown then restores your
  frontmost app. The tests of each foreground
  state are registered in a `describe` of their own (nested in their shared
  page's `describe`, where they have one), so one state's tests run together
  and Safari is activated or hidden about once per block, not once per test.
  Keyboard cases click the field with Safari frontmost first (a script
  `focus()` sets `document.activeElement` but need not give the page the OS
  keyboard focus), then hide Safari, and on failure print the page's focus
  state and key log.
- A transient `tab_activation_lost` (multi-window contention) is **retried**
  a bounded number of times; still failing after the retries fails the test.
- Tests that use the same fixture page **share one loaded tab**: each such
  group is its own `describe` with a `sharedPage(...)`
  (`harness/shared-page.ts`). The first test of the group (in the seeded
  order) opens and loads the page; each later one first checks, in one call,
  that the tab still shows that loaded page and, for a page that records what
  tests do to it, calls the page's `window.__e2eReset()`, which puts it back
  as it loaded. A test that fails or times out leaves the next one a new tab
  with a new load. Bun shuffles the tests inside a `describe` (`--seed 1` fixes
  the order but it is not source order), so every shared test holds in any
  order. Per-tab console/network buffers **bleed** across navigations and
  cases, so a test that changes a buffer another test's assertion depends on,
  navigates, opens other tabs, or is about how a load or a new tab starts,
  keeps its own tab (`withTab`); the header of each file with shared pages
  says which tests share and which do not. Refs do not
  bleed: a ref resolves only in the tab that issued it, numbers are never
  reused (one high-water mark across all tabs), and a ref from before a
  navigation (unless back/forward restores that page) or from another tab is
  `ref_stale`, never a silent match. On a shared page an element keeps the
  ref an earlier test's call gave it, so no test assumes a fresh numbering.
- `tabs_context` returns **all** of your real Safari tabs; tests filter to their
  own tabId and never assert a total tab count.
- One test navigates to `https://example.com`. The test file probes
  example.com from the test process when it loads; only if this machine cannot
  reach it is that test registered as skipped (the reason is in its name).
  Otherwise it asserts unconditionally.
- The `resize_window` test resizes the Safari window of its own tab and puts
  it back at its original size afterwards. The window keeps its position.
- `page-diff.e2e.test.ts` asserts `pageDiff`, which reads the page right before
  and right after each call, with no wait. A link click's own diff depends on
  how far the navigation got by the "after" read, so that case asserts only
  that its `pageDiff` is one of the contract's forms and that the new page then
  loads. The new-page note is asserted on a `wait` of 5 s during which a page
  timer navigates 2 s after the previous call; that relies on the `wait`'s
  "before" read coming within those 2 s and the loopback page loading within
  the remaining 3 s.
- `activity.e2e.test.ts` asserts `consoleMessages` / `failedRequests`. A
  request is recorded when it completes and the "after" read has no wait, so
  the click that logs an error and fetches a missing path runs as a batch of
  the click and a 1 s `wait`, whose one report covers both. The `navigate`
  case relies on the page's load-time error reaching the extension before
  `navigate` returns (the page logs it from a script in its `<head>`). The
  unload case follows a link while the page's fetch of a path the fixture
  server never answers is pending, and asserts the cancelled request is not
  reported as failed. Safari rejects that fetch when the navigation starts and
  hides the page (`pagehide`) a few milliseconds later; it depends on the
  content script's page-hidden notice reaching the background after the
  failed entry and within the 1 s `wait` (the background then re-records it
  as `AbortError: the page was unloading: …`).

## Layout

```
e2e/
  bunfig.toml              e2e-only test config (root/randomize/preload intent)
  preload.ts               global beforeAll/afterAll: TTY gate, fixture server,
                           one MCP client, preflight, signal/exit teardown
  harness/
    config.ts              binary-path resolution + timeout/host constants
    mcp-client.ts          E2EClient + ToolResult (the frozen client surface)
    fixture-server.ts      loopback HTTP fixtures (no CSP, no-store) + routes,
                           with a window.__e2eReset() on the pages tests share
    preflight.ts           preflight stages + failure categories + remediation
    context.ts             getClient/getBaseUrl/withTab + gatedDescribe/gatedIt/
                           gatedItUnless + foreground control (ensureForeground)
    timing.ts              the ↳ timing lines and the end-of-run timing summary
    assertions.ts          expectOk/expectToolError/pollUntil/readBack* helpers
    page.ts                waitForTitle/refByElementId/NEVER_ISSUED_REF + shared
                           poll budgets
    shared-page.ts         sharedPage: one loaded fixture page per describe
    png.ts                 minimal PNG decoder for the screenshot/zoom checks
  tools/
    *.e2e.test.ts          the per-tool suites
```

Per-tool files import from `harness/` (never `bun:test`'s `describe`/`it`
directly — use `gatedDescribe`/`gatedIt` so the TTY-gate skip and the
preflight failure are honored).
