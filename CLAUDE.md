# claude-safari-connector — project notes for Claude

## What this project is

A Safari port of Anthropic's `claude-in-chrome` MCP connector, packaged
as a single sandboxed `.app`, signed with a Developer ID, notarized, and
installed to `/Applications` by `app/scripts/build-and-install.sh`. The
`.app` embeds a Safari Web
Extension (`.appex`) and the main binary doubles as the stdio MCP
server. It exposes 15 of the `mcp__claude-in-chrome__*` tools under the
`mcp__claude-in-safari__*` prefix: their names and parameter schemas match
the Chrome connector's wherever it has the same tool or parameter (so callers
trained on it send the same calls), except that the three tab tools drop its
`_mcp` suffix (`tabs_create`, `tabs_close`, `tabs_context`); the schema
additions are listed in `docs/PROTOCOL.md` "Schema additions". Their
descriptions are the project's own, minimal and budget-tested. The Chrome
connector's `upload_image`, `file_upload`, `switch_browser`,
`shortcuts_list` and `shortcuts_execute` are not served.

## Language layout

- `src/` — TypeScript. Builds the Safari Web Extension JavaScript
  bundle (non-persistent background page + content scripts).
- `wasm/gif-encoder/` — Rust, compiled to WebAssembly: the `gif_creator`
  recording's streaming GIF encoder. See "GIF encoder (Rust → WebAssembly)" below.
- `app/` — Swift / Xcode. Two targets:
  - `ClaudeSafariConnector` (`application`) — the main `.app`. Hosts
    the SwiftUI onboarding/settings/logs UI **and** the stdio MCP
    server. The single binary selects one of **four** roles at launch
    in `App.swift main()` (arg checks BEFORE stdin sniffing):
    `--mcp-stdio` (hermetic direct-stdio smoke seam), `--worker`
    (the launchd-parented SMAppService worker that does all
    TCC-protected work — MachServices demand-launched, idle-exits),
    terminal-pipe stdin (the thin **shim** that XPC-wakes then
    relays JSON-RPC to the worker over the App-Group socket), else the
    SwiftUI UI. See "Permissions & entitlements" below and
    `docs/TCC_RESPONSIBILITY.md` for why the shim/worker split exists.
  - `Extension` (`app-extension`) — the Safari Web Extension `.appex`.
    Its JavaScript payload is built from `src/extension/` by `bun run
    build` and lands in `app/Extension/Resources/`.
- `tests/` — Bun test suite (TS), with the contract fixture corpus
  under `tests/contract/fixtures/`.
- `e2e/` — manual end-to-end suite (`bun run test:e2e`): asserts the
  published tool contract against the installed app and real Safari, behind
  a TTY confirmation. See [`e2e/README.md`](e2e/README.md).
- `tools/`, `scripts/` — Bun-runnable build & maintenance helpers.
- `docs/` — public-facing documentation. Notable entries:
  - [`docs/PROTOCOL.md`](docs/PROTOCOL.md) — wire protocol spec and the
    "known information leaks" surface table.
  - [`docs/PRIVACY.md`](docs/PRIVACY.md) — human-readable privacy policy
    (the app's privacy policy).
  - [`docs/MANUAL_SMOKE.md`](docs/MANUAL_SMOKE.md) — manual end-to-end
    smoke procedure for release sign-off.

The extension landing zone (`app/Extension/Resources/`) is the only
cross-language coupling at build time. `tools/build-extension.ts` fills it
with the TS bundles; the GIF encoder module is embedded in `gif-worker.js`.

## Wire protocol contract

The envelope shape used between the TS extension and the Swift app is
the project's load-bearing invariant. It is defined twice — once per
language — and the two definitions must stay in lockstep:

- TS: [`src/shared/envelope.ts`](src/shared/envelope.ts) — types + Zod
  schemas + `parseEnvelope` / `serializeEnvelope`.
- Swift: [`app/Shared/MailboxProtocol.swift`](app/Shared/MailboxProtocol.swift)
  — `Envelope` enum + `Codable` + `MailboxFraming`.

Below the envelope, EVERY message on every hop (app → extension via
`dispatchMessage`, extension → appex, appex → app mailbox, worker ↔ shim)
travels as fragments and is reassembled on arrival — one send path, one
receive path, no message size limit. The fragment layer is part of the same
lockstep contract, one splitter + one reassembler per language (never add a
per-hop copy):

- TS: [`src/shared/fragment.ts`](src/shared/fragment.ts) — `Fragment`,
  `zodFragment`, `splitMessage`, `FragmentReassembler`.
- Swift: [`app/Shared/Fragment.swift`](app/Shared/Fragment.swift) —
  `Fragment`, `FragmentCodec`, `FragmentReassembler` (Foundation-only and
  self-contained: the fixture validator compiles it standalone).

The fixture corpus under
[`tests/contract/fixtures/`](tests/contract/fixtures/) is the executable
spec: every example must round-trip through both parsers. The golden
fragments under [`tests/contract/fragments/`](tests/contract/fragments/)
must split and reassemble identically in both languages. The
cross-language gate is
[`app/scripts/validate-fixtures.swift`](app/scripts/validate-fixtures.swift)
plus [`app/scripts/validate-fragment-fixtures/main.swift`](app/scripts/validate-fragment-fixtures/main.swift)
(compiled with the production `Fragment.swift`), both run by
`bun run validate:swift-fixtures`. Any change to one side
that the other doesn't match makes that script fail.

See [`docs/PROTOCOL.md`](docs/PROTOCOL.md) for the public protocol
documentation.

## Tool surface

15 tools, registered in
[`src/extension/background/dispatch.ts`](src/extension/background/dispatch.ts)
via `buildProductionRegistry`. The closed set of names lives in
[`src/shared/protocol.ts`](src/shared/protocol.ts) (`TOOL_NAMES`).

[`tests/fixtures/tool-schemas.snapshot.json`](tests/fixtures/tool-schemas.snapshot.json)
is the ONE source of every served tool: name, description, input schema.
The Swift side loads it from the .app bundle's Resources
(`tool-schemas.snapshot.json`, copied in by `project.yml`) and serves it
exactly as it is (`tools/list`, and `ToolRegistry.argumentProblem`
validates every call against the same schema); the TS side imports it in
`protocol.ts`. Never add description text, notes or schema changes
anywhere else.

- **Names and schemas** (tool names, parameter names, types, enums, bounds,
  `required`, nesting) match the Chrome connector's, except that the tab
  tools drop its `_mcp` suffix, plus three additions:
  `read_network_requests.details`, `read_network_requests.excludeHosts` and
  the `string[]` arm of `form_input.value`. `tests/schemas/tool-schemas.test.ts` pins them against
  the frozen `tests/fixtures/tool-structure.json`; change that fixture only
  on purpose.
- **Descriptions** are the project's own: what a tool does, and what a
  parameter means only where a model could not guess. No response formats,
  shared notes, constraints whose violation returns an informative error, or
  history; a parameter that needs nothing has no description. Results and
  errors explain themselves instead. The same test caps all descriptions
  together at 3,500 characters: shorten, never raise the cap. Detail an
  agent or maintainer still needs lives in `docs/PROTOCOL.md`.

## Module boundaries (TS)

The TS side enforces an architectural hierarchy via
[`eslint-boundaries.config.mjs`](eslint-boundaries.config.mjs). Roughly:

1. `shared`, `utils`, `errors`, `config` (independent).
2. Per-subsystem modules under `src/extension/{bridge,tabs,dom,input,capture,shims,drains,stubs}`.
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
   Swift `Envelope` Codable, then a validator compiled with the production
   `app/Shared/Fragment.swift` that checks the golden fragments under
   `tests/contract/fragments/` (which `tests/contract/fragment-fixtures.test.ts`
   checks on the TS side). This is the cross-language drift gate.
4. **Swift unit tests** (`xcodebuild test`, 836 tests across 40 suites) —
   sources live under `app/Tests/{BridgeTests, SwiftIPCTests, UITests}/`,
   wired into the `ConnectorTests` xctest target via `project.yml` and the
   `ClaudeSafariConnector` scheme's `test` action. The
   `app/Tests/ExtensionTests/` suite remains deferred — unit-testing a
   `bundle.app-extension` target requires test-host plumbing that conflicts
   with the App Group / sandbox model. See [`app/README.md`](app/README.md)
   for the per-suite breakdown, and the top-of-file comment in
   `app/Tests/ExtensionTests/SafariWebExtensionHandlerTests.swift` for the
   deferred-suite rationale and wiring instructions.
5. **Rust tests** (`bun run test:rust`) — the GIF encoder crate's own unit
   tests (`cargo test` on the host), plus `cargo fmt --check` and
   `cargo clippy -- -D warnings`. The TS tests also drive the built module
   (see "GIF encoder" below).

`bun run test:full` runs everything on the TS and Rust side; the Swift
XCTest suites run separately via `cd app && xcodebuild test …`.

Swift tests must not wait for wall-clock deadlines. Inject schedulers/sleepers
(`IPCMailbox.TimeoutScheduler`, `WorkerSessionManager.IdleScheduler`,
`ToolDispatcher.retrySleep`, `CGEventBridge.sleeper`, or the socket
accept poll seam) and advance them explicitly. Use mailbox DEBUG state
observers for waiter-registration / I/O barriers; a queue drain alone cannot
prove an unstarted child Task has registered. Expectation/semaphore timeouts
are hang guards only, not the event that makes a test pass.

## Tooling gates (TS)

- **Lint** (`bun run lint`): zero warnings enforced (`--max-warnings 0`). Any
  `eslint-disable` comment must include a `-- <description>` explanation
  (`@eslint-community/eslint-comments/require-description` is `warn`, so
  description-free disables fail the gate too).
- **`noUncheckedIndexedAccess`** is on in `tsconfig.json` (base config).
  Array/object indexed access yields `T | undefined`; guard before use.
- **Complexity threshold is 15** (`complexity` and
  `sonarjs/cognitive-complexity` are `warn` at 15 — "low = readable").
  Prefer extracting small helpers (in injected functions too: see "Injected
  functions" below). Functions that genuinely cannot be split carry
  justified `eslint-disable` comments instead.
- **ast-grep Safari/e2e rules** (`bun run check:ast-grep`, `.ast-grep/*.yml`;
  a hit fails the gate; exempt one site with `// ast-grep-ignore: <rule-id> --
  <reason>` on the line above). `no-detached-browser-api-method`: no
  `browser.*` / `chrome.*` method, event `addListener` / `removeListener`, or
  port `postMessage` / `disconnect` read into a value, destructured, or passed
  as a callback (it loses `this` on Safari); call it on its owner or
  `.bind(owner)`; test fakes use `ownerChecked`
  (`tests/helpers/owner-checked.ts`), which throws when called detached.
  `no-error-message-matching` (`src/extension/**`): no deciding on an error's
  message text (`/…/.test(err.message)`, `.message.includes(...)`,
  `String(err)` matched); wording differs per browser. `no-direct-execute-script`:
  `*.executeScript(...)` only in `src/shared/execute-script.ts` and
  `background/inject-page-world.ts`. `no-direct-tabs-get-probe`: `tabs.get(...)`
  only inside `requireTab` (`src/shared/tab-probe.ts`).
  `no-unavailable-webextension-namespace`: no `browser.<ns>` / `chrome.<ns>`
  outside what Safari 27.2's background page lists (action, alarms,
  permissions, scripting, storage, tabs, windows, i18n, runtime, dom,
  extension). e2e tests (`e2e/**/*.e2e.test.ts`): `no-e2e-swallowed-assertion`
  (an `expect*` call in a `try` whose `catch` does not rethrow),
  `no-e2e-vacuous-assertion` (`toBeGreaterThanOrEqual(0)`),
  `no-e2e-either-outcome` (an `if`/`else` or ternary with `expectToolError` in
  one branch and `expectOk` in the other).
- **Clones** (`bun run clones`, jscpd over `src/`): the `.jscpd.json`
  `threshold` is 0, so any clone fails the gate. Share the code instead:
  types and `executeScript` plumbing live in `src/shared/`
  (`execute-script.ts`, `network-entry.ts`), which every extension module may
  import. The one shared `executeScript` wrapper, `callExecuteScript`, is
  exempt from "unexported" in `tools/injected-call-sites.ts` by module and
  name; the `func` argument of each of its callers is checked instead.

## Injected functions: helpers written once, inlined by the build

Functions passed to `executeScript({ func })` are serialized with
`Function.prototype.toString`, so each must be self-contained at runtime.
That is met by a build step, never by copies: **duplicating source is
forbidden** (no `jscpd:ignore` fences, no `sonarjs/no-identical-functions`
disables). Injected functions are the exported top-level `function`
declarations (`export function` or a local `export { f }`) of every
`src/extension/**/injected-*.ts`; `export default`, aliased or
function-valued-`const` exports and value re-exports are errors there, and
their parameters must be plain identifiers. Write each helper once,
as an ordinary top-level `function` or single-binding `const`, in the same
file or a normal module imported by a relative, un-aliased named import
(e.g. `capture/synthetic-events.ts`, `dom/non-content-tags.ts`,
`utils/utf8.ts`); call it like any function. A `const` helper is
re-evaluated on every call, so its initializer may only be literals,
template literals, arrays / plain objects of those, `new Set`/`new Map` of
an array of those, regex literals without `g`/`y`, arithmetic, bitwise and
logical operators, and other such `const`s (no calls, functions, spreads,
property reads). The inline-injected-helpers
transform, [`tools/inline-injected-helpers.ts`](tools/inline-injected-helpers.ts),
pastes every helper an injected function uses (transitively) into its body,
and its closed-function check fails on any free reference to module scope
that is left (or on an alias, a name clash, a `let`/class/enum), and on any
global outside `ALLOWED_INJECTED_GLOBALS` (never `chrome`/`browser`/`process`
— extend the list only for a Web global a function genuinely needs). It is ONE
implementation, run as a Bun plugin by `tools/build-extension.ts` (which
also opens each injected function in the bundles with `"use strict";` — Bun
drops it from source — and re-checks them there, the page-world bootstrap
included) and by the test preload `tests/setup.ts`, so tests run the code
that ships. Every `func` handed to `executeScript` (directly, through a
file-local wrapper, or through the shared `callExecuteScript`) must be an injected function imported from an injected
file: `tools/injected-call-sites.ts`, run by
`tests/tools/injected-call-sites.test.ts`. The element-ref
registry is not a helper: it is installed once per document and shared as
an object with methods (see "Element refs" below).

## Reproducible builds (no tracked build output)

No build, test or lint command may modify a tracked file — otherwise
`git describe --tags --dirty` stamps the product `-dirty`. In particular the
page-world bootstrap (`installPageWorldShim`) is a fixed stub in
`src/extension/background/page-world-fn.ts`; `tools/build-extension.ts`
generates the real module under `node_modules/.cache/csc-build/` and swaps it
in only while bundling `background.js` (Bun plugin), failing the build if the
stub survives. The inline-injected-helpers transform rewrites injected
modules in memory only. Never write generated text into `src/`.
`CFBundleShortVersionString` comes from `git describe --tags --dirty`; a
dirty tree must stay visibly `-dirty`. `CFBundleVersion` is intentionally a
monotonic build-time stamp and differs per build. Cargo builds into
`node_modules/.cache/csc-build/cargo-target/` (never `wasm/gif-encoder/target/`,
which is ignored for a bare `cargo` run), and the module is byte-identical
wherever the checkout, cargo home or toolchain lives (path remapping in
`tools/build-wasm.ts`). `app/Extension/Resources/` is purely generated
(everything but `.gitkeep` is ignored), and `bun run build` ends by removing
what it did not write that run (`tools/prune-outputs.ts`), so a retired
output never gets packaged into the `.appex`.

## GIF encoder (Rust → WebAssembly)

A `gif_creator` recording is encoded while it is captured, by a Rust crate
compiled to WebAssembly (`wasm/gif-encoder/`: `color_quant` + `fdeflate` and
its `simd-adler32`, the whole shipped dependency tree; `png`, `miniz_oxide`,
`gif` and `weezl` are dev-dependencies, test references only;
plain `extern "C"` over linear memory, no wasm-bindgen; `src/lib.rs` is the
interface, `src/stream.rs` the encoder: a global NeuQuant palette from the
first frame; for a changed frame, the changed pixels mapped once, a bit per
pixel (`src/changes.rs`), and the rule over six palettes, tried in the order
global, carried, exact, patched, learned, learned-patched: a palette is good
enough when its mean squared error per channel over every changed pixel (its
true error) is at most `LOCAL_PALETTE_MSE` and it leaves at most `FAR_PIXELS`
(16) changed pixels far, a squared RGB error above `FAR_ERROR` (3 × 64²) from
their colour (`src/patch.rs`; measured before the far test, the most such
pixels in a frame the mean rule accepted: 7 on a wiki page, 1 on a scrolled
photo, 0 on video and text; and 1,598 in a real scroll's frame written in a
carried palette that lacked a colour scrolled into view); the carried palette
is the last local palette a frame was written in (its cells and cache kept
warm, so a scroll learns once and is written in it frame after frame); the
exact palette is the changed pixels' colours when they are at most 255 (no
error, so always good enough); the patched palette is the global or the
carried palette (of those not good enough whose pixels that are not far have
a summed squared error within the mean rule's limit for all the changed
pixels and whose far pixels fall in at most `FAR_GROUPS` (64) cells, the one
of least true error) with each group of its far pixels by cell, in order of
cost, given its mean colour in a free entry or in the entry the cheapest Ward
merge frees (`n` the changed pixels each entry serves: at first those it is
the nearest colour of, counted exactly in the frame, the survey pass also
counting how many of each group's pixels each entry is the nearest colour of;
a group's far pixels then leave those entries for the colour that takes them,
the entry it is given or the colour added that serves a group skipped, and a
merged entry serves the pixels of both, Ward's convention, not a match again;
an entry that serves no pixel frees for nothing) while it pays, a group a
colour already added serves skipped, and more than `MAX_PATCHES`
(16) colours to add left to the learned palette; its cache and cells are
copies of its base's with every answer a changed entry could alter found
again (`Palette::patched`, `Cells::patched`); the learned palette is NeuQuant
over a stratified sample of the changed pixels whose offsets follow the
golden-ratio progression (`spread_offset`: measured, a palette 2–3 % closer
and matched 30 % faster than from hashed offsets), and the learned-patched one
is it patched the same way (a sample can miss a small feature). An exact,
patched or learned palette becomes the carried palette only once a frame
written in it is taken (a refused or folded frame changes nothing), so patches
build on each other and the mean rule bounds what merges blur (a 40-frame
drift test). A frame in any but the global palette carries it as its local
colour table (unused entries repeat its first colour, so every entry is one of
its colours). A stratified sample of at most `DECISION_SAMPLES` (16,384)
changed pixels (one per stratum, at an offset that is SplitMix64's hash of the
stratum's number) only predicts which palette to try first (the global or the
carried one if good enough on the sample, else the exact one, else the one a
patch looks able to fix, else the learned one if good enough there, else the
least there); the pass that writes each pixel also tallies the true error and
counts the far pixels (each cache entry keeps its colour's error, from the
cells' own score: one compare more a pixel, counted in locals; a call in the
loop for the rare far pixel measured 2.5 ms a frame on a scrolled photo), and
a patch's base has its far pixels grouped by cell and its entries' pixels
counted in one survey pass of its own; when the palette tried is not
good enough, each other one in the order is tried (the exact one and a
patched one matched at once; any other with its tally summed only until it
shows it is not good enough, no better than the best so far and not
patchable, `error_past`, which notes the cells its far pixels fall in, a bit
each, to see when they are too scattered to patch), one good enough or of
less true error is matched (a
tie keeps the one matched), one good enough is written at once, and when none
is the one of least true error is written. The guarantee: a later frame is
written in a good-enough palette whenever one of the six (those there are for
it) is, else in the one of least true error; so it meets the mean rule with
at most 16 pixels farther than 111 from their colour unless no palette tried
can, and a change of at most 255 colours is written exactly unless the global
or the carried palette is good enough already (the oracle test,
`src/stream/tests/decision.rs`, runs the six-palette rule by brute force over
generated sequences and asserts every way through it;
`src/stream/tests/patching.rs` holds the reviewed reproductions, a red column
one pixel wide at 1920 × 1080, the patched palette's answers against brute
force and the drift). `enc_carried_palettes` and `enc_patched_palettes` count
the frames written in the carried and in a patched palette
(`enc_local_palettes` all those with a table of their own), and the
finished-recording log line shows how many were carried, patched and newly
made. Each pixel is
written as the palette's colour of least squared RGB error, the lowest index
among equals (each palette's colour cache, then its cells, `src/cells.rs`: 32 × 32
× 32 cells, each filled on first use with the colours that can be the nearest
somewhere in it by an exact per-axis test, at most 8, scored at once, else
`src/nearest.rs`'s search); changed-rectangle sub-frames with unchanged
pixels transparent; the colour the GIF shows at every pixel kept, and when
more than `SHOWN_SHARE` (a fifth) of the sample would be written as the colour
already shown there, every such pixel written transparent too (colours
compared, never indices, so across any palette change the picture is the
same), the rectangle shrunk to the rest, and a frame left empty folded
(not counted in `enc_folded`); the GIF's blocks written by `src/blocks.rs`
(byte for byte as the `gif` crate writes them) and its image data by
`src/lzw.rs` (greedy LZW with a hash table, written as `weezl` writes it
except that every entry it adds can be matched, and runs of one index followed
without the hash table, the run's end found 16 indices at a time); frames timed
by capture time with identical ones folded into the previous delay, a pending
last frame, a refused frame, fold or finish (`ERR_FULL`) past the GIF's size
limit, measured on the frame encoded whole and changing nothing, and a
non-destructive `enc_finish(end_cs)` that also reports the finished GIF's
playing time, the sum of its delays, `enc_output_cs`). Memory, encode side:
the frame before (RGBA), the colour shown at each pixel (4 bytes a pixel:
10 MB at 2056 × 1238), the global palette's cells for the whole recording
(1 MiB of colours and 64 KiB of states, filled as pixels fall in them), the
carried palette's the same (never let go for memory, so a GIF made under a
memory ceiling stays the GIF made without one, byte for byte), a new
palette's cells and up to two patched palettes' (copies of their base's) while
its frame is encoded, a patch's survey (64 KiB: per far group, the pixels each
entry serves) while it is made, the change map (a bit a pixel), a
frame's indices (a byte a pixel; two sets while two palettes are matched) and
its LZW data, and the LZW tables (32 KiB, and up to 8 KiB of run codes an
index). Every buffer whose size follows the frame, the capture or
the GIF is had fallibly (`src/memory.rs`: `try_reserve`, then a 256 KiB
cushion still had, which the small fixed allocations made without a check
come out of; each call checks the cushion first), the capture pass's required
buffers before its optional kept rows; a refusal changes nothing, and the
session then lets the kept rows go for the rest of the GIF
(`RowStore::release`) and tries the call once more, else returns `ERR_MEMORY`
(9; `gif-wasm.ts` names it, and the recording fails with `internal_error`).
The module never traps on memory: `tests/unit/capture/gif-memory.test.ts`
caps its memory (`tests/helpers/wasm-memory-cap.ts` rewrites the memory
section's limits) from what it starts with to 48 MiB and checks every call
succeeds, byte for byte as with no cap, or returns a status; host tests
refuse every check in turn (`memory::fail_after`). `src/capture.rs` is
the capture pass (`enc_png_ptr` / `enc_add_png(len, scale, at_cs)`), which
reads the PNG itself, no PNG library: `src/png_file.rs` first walks the chunk
headers (no chunk's data read but the `IHDR`'s) and refuses by presence: the
list must be whole (`IHDR` first, of 13 bytes and valid, every length inside
the bytes, consecutive `IDAT`s, at most one `PLTE`, before them, of 1–256
3-byte entries, a zero-length `IEND` last with nothing after it), with no
`iCCP`, `cICP`, `tRNS`, `acTL` / `fcTL` / `fdAT`, `gAMA` or `cHRM` without
`sRGB`, or unknown critical chunk (ancillary ones such as the `eXIf` Safari's
captures carry are judged by type alone, never read); then it feeds the
`IDAT`s' data to `fdeflate`'s inflater (the one library step; CRCs and
Adler-32 not verified), which writes into a 256 KiB window that slides keeping
the 32 KiB a back-reference reaches (never less: `fdeflate` resumes a cut-off
copy unchecked and panics) and is never given room past the image's last
byte, and hands out each row where it was inflated. Rows unchanged since the
capture before are skipped (`RowStore` in `src/capture.rs`): every row of the
last capture is kept as stored (filter type byte first; 40.7 MB for a 4112 ×
2476 RGBA capture, made room for at the first capture and again only when the
capture's size or pixel format changes), each new row is compared with its
kept one (`rows::keep`, stopping at the first difference) and kept in its
place, and a row stored byte for byte as before is proven unchanged when its
filter type does not read the row above (None, Sub), it is the first row, or
the row above was proven unchanged: induction from the first row, never a
comparison of pixels. A GIF row whose `k` input rows are all proven is the
frame before's: not averaged or diffed (its input rows are unfiltered only if
a later row that is not proven reads them), and copied from the frame before
only where the changed rectangle covers it. The kept rows stop
describing a frame when a capture is refused once its header was taken, and
(`RowStore::forget`) when the encoder refuses the frame or is given pixels
decoded elsewhere; the capture after that, the first and one of another size
or format are compared with nothing; when memory for the kept rows cannot be
had, rows are unfiltered straight from the window and nothing is skipped. A
capture the encoder folds because it changes no colour the GIF shows (every
changed pixel written transparent) still becomes the frame before, so its kept
rows stay trusted (`a_capture_the_gif_cannot_show_still_leaves_its_rows_trusted`).
Any other GIF row:
`src/unfilter.rs` unfilters its rows, from the kept rows (this capture's by
then), into one of `max(k, 2)` row buffers, first unfiltering the skipped rows
above when the band's first row reads the row above: back to the nearest that
does not read the row above, or to the row after the last one unfiltered,
which its buffer still holds (no row is unfiltered twice, so a capture never
takes more unfiltering than with nothing kept; every None/Up layout of six
rows with two edited is tested); each GIF pixel is the mean of its `k × k`
block read straight from those buffers (`k` 1–3, rounded half up), which also
tells whether every pixel under the row is opaque (from the box's own loads in
the SIMD 1× and 2× kernels; the 3× band and the odd last output pixel of a 2×
row take the scalar box, then the scalar opacity check; when one is not, those
rows are put over black and averaged again), and each finished row is compared
with the frame before (`GifStream::add_compared_frame`). The tests
(`src/capture/skip_tests.rs`, and the capture-pass TS test through the SIMD
module) check that the GIF, every status and the frame before are the same
with rows kept or not, for every sequence they build; each rule that stops the
kept rows describing a frame, the induction, the walk back and the copy from
the frame before has a test whose captures come out wrong without it.
`enc_unchanged_rows` counts the GIF rows
skipped in the frames the encoder took (a capture it refuses adds none); the
stop log line reports it so. A PNG it does not take (not 8-bit
RGB/RGBA, interlaced, a chunk above, not exactly `k` × the GIF's size,
damaged, cut short) is refused with an `ERR_PNG_*` status and changes nothing
in the GIF. No output is produced beyond the last
row and the stream need not finish (surplus rows or zlib output are not
inflated; bytes after the zlib stream and damaged checksums are not checked);
a malformed block that the inflater examines while filling the last row's
output, which depends on where the `IDAT` boundaries fall, can still refuse
the capture. Tested against the `png` crate's decoding (a dev-dependency, the
reference in `src/capture/png_tests.rs`, with `miniz_oxide` checking the
deflate streams the tests build by hand): for every PNG those tests build
(every filter, width and scale, chunk lists, windows that slide with a row in
progress or a copy from 32 KiB back in flight, every single-byte damage of a
capture) the pixels and refusals are the crate's, but for these, each tested:
rows over 64 MiB (the crate's memory limit: damaged) are not the GIF's size
for 8-bit RGB/RGBA and a format not taken for any other; an ancillary chunk
over 64 MiB (the crate's limit) is taken; a `PLTE` of 3–768 bytes that is not
whole 3-byte entries, one after the image data, or a second one there (the
crate takes them) is damaged. `enc_png_ptr`
makes no room (null) past `MAX_PNG_BYTES`, 100,000,000 (the capture queue's
`MAX_QUEUED_CAPTURE_BYTES`; the capture-pass test checks the module against
it), or when memory cannot grow even with the kept rows let go; the wrapper
turns that into a refusal of the capture pass, not a failure.

- **SIMD.** `src/rows.rs` (RGB → RGBA, the opacity check, the 2 × 2 box
  average with the opacity check from its loads, its odd last output pixel
  and the 3 × 3 box scalar, the row diff),
  `src/unfilter.rs` (Up 16 bytes at a time; Sub for RGBA a prefix sum over
  four pixels; Average and Paeth a pixel at a time, Paeth's every test of the
  pixel to the left a compare with a bound worked out beforehand from the
  pixels above, so the chain through the row is four operations deep; four
  RGBA pixels whose row above is flat, `b = c`, are a Sub prefix sum, as
  Paeth predicts the left pixel there: 79 % of a text page's Paeth blocks,
  39 % of a photo's), `src/nearest.rs` (four palette colours per
  `i32x4.dot_i16x8_s` pair, over green-sorted blocks pruned by green
  distance), `src/cells.rs` (a cell's four `[r, g, b, index]` places per
  `i32x4.dot_i16x8_s` pair of absolute differences), `src/changes.rs` (four
  pixels per `i32x4.eq` bitmask) and `src/lzw.rs` (a run's end, 16 indices
  per `u8x16.eq` bitmask) use `core::arch::wasm32` under `target_feature =
  "simd128"`; each has a scalar twin, which is what the host's `cargo test`
  runs (and the SIMD kernels' tail). The SIMD paths are checked in the TS
  tests against results computed there from the definitions
  (`tests/unit/capture/gif-capture-pass.test.ts`, PNGs from
  `tests/helpers/png.ts`; Paeth over every left, above and above-left value
  of a spread of 24 bytes; `tests/unit/capture/gif-encode-exact.test.ts`,
  every pixel of the decoded frames against its palette's nearest colour;
  `tests/unit/capture/gif-pipeline-exact.test.ts`, the two together from
  capture PNGs: every frame's picture against the box average's nearest
  colours, and the same GIF with rows kept or not).
  Measured, not adopted (in bun's JavaScriptCore,
  on 4112 × 2476 captures encoded by ImageIO): a shortcut for one-colour
  blocks in the box average (0.3–0.5 ms a frame slower, at 83 % of a text
  page's blocks), unfiltering two Paeth rows side by side (1–2 ms slower),
  copying long back-references with `memory.copy` in the inflater (no
  faster: inflating is bound by decoding symbols, not by copying), inflater
  windows of 64 KiB to 1 MiB (alike from 128 KiB; 64 KiB 1 ms slower),
  `opt-level` 2 or `"s"` and thin LTO (each slower than the crate's profile),
  a base64 decoder in WebAssembly (the engine's own
  `Uint8Array.fromBase64` decodes a 2.9 MB capture in 0.45 ms), keeping the
  last capture's unfiltered rows too, so that no skipped row is unfiltered
  again (40.7 MB more, and a fully changed frame 1 ms slower than with the
  stored rows alone: writing them is the cost), and resuming the inflater
  after the deflate blocks a capture's compressed data shares with the
  capture before (exact, and on text pages it would save the inflating of
  the rows above an edit: 7 % of a frame's for an edit at the top, 88 % at
  the bottom, none for a scroll; but `fdeflate` neither reports block
  boundaries nor resumes at one, so it needs a patched inflater). Bulk memory,
  sign extension and non-trapping float-to-int need no flag: they are among
  the pinned toolchain's default features for the target (`rustc --print cfg
  --target wasm32-unknown-unknown`).

- **Build.** `tools/build-wasm.ts` runs `cargo build --release --locked
  --target wasm32-unknown-unknown` in the crate (the toolchain and target are
  pinned in its `rust-toolchain.toml`; `Cargo.lock` is tracked) with
  path-remapping and `+simd128` `CARGO_ENCODED_RUSTFLAGS` (the one place the
  build flags live: `bun run build`, Xcode and the tests all call it, so a bare
  `cargo build` is not the shipped module; `cargo test` runs on the host and
  needs none). The compiler is checked, not trusted: the build asks the
  `rustc` beside the chosen `cargo` for `rustc -vV` in the crate directory and
  fails unless the release and commit hash are the pin's (`channel` and the
  `# rustc-commit-hash:` comment of `rust-toolchain.toml`, the one place both
  live; a `cargo` that is not rustup's ignores that file). rustup's `cargo`
  (`$CARGO_HOME/bin`, `~/.cargo/bin`, Homebrew's rustup) is preferred over a
  bare one on `PATH`, because Xcode's pre-build phase has a minimal `PATH`; no
  Rust toolchain fails the build naming what to install.
  `tools/build-extension.ts` embeds the module in the worker: it writes a
  module exporting the bytes as base64 under `node_modules/.cache/csc-build/`,
  swaps it in for the tracked stub `capture/gif-wasm-bytes.ts` while bundling
  `src/extension/capture/gif-worker.ts` as `gif-worker.js` (the page-world
  swap again; the build fails if the bytes are not in the bundle), so no
  `.wasm` file ships.
- **Runtime.** `start_recording` starts one `gif-worker.js` Worker for the
  recording (`capture/gif-encoder.ts`; resolved with `runtime.getURL`, listed
  in `web_accessible_resources`; Safari refuses an unlisted Worker script from
  the background page, proven for the regex worker, whose smoke test notes it;
  a broken bundle fails `start_recording` as `not_supported`). The worker
  decodes its embedded bytes and compiles them with `new
  WebAssembly.Module(bytes)`, never `instantiateStreaming` (there is no served
  file). Each capture is offered to the recording's stream
  (`capture/gif-stream.ts`, the ONE pipeline): a capture byte-identical to the
  last one that went to the worker (data URL string equality: length, then
  content; exactly one previous capture's text is kept) is never decoded or
  queued; any other waits as its PNG's bytes (`Uint8Array.fromBase64` of the
  data URL, else, for text it refuses such as a percent-escaped `%3D`, a
  `fetch` of the data URL, `GifFramesApi.keep`; its size from the PNG header and the size it
  is drawn at, `capture/gif-frames.ts`) in a queue bounded by
  `MAX_QUEUED_CAPTURE_BYTES` (100 MB of PNG bytes; a capture that does not fit
  is skipped and counted as `skippedFrames`), and the worker takes them (their
  buffer transferred, never copied) in capture order,
  one at a time, through one promise chain that every worker call goes
  through, so a finish comes after every capture offered before it. A frame's
  delay comes from capture times (`atCs` on the recording's clock:
  `performance.now()` via the injected `GifTimerApi.now`, never read as going
  backwards, clamped to `MAX_RECORDING_MS` and, during a stop, to the stop's
  time; the encoder gives a frame the time until the next frame that changed
  something), so a skipped or byte-identical capture keeps the timing true.
  The GIF covers the WHOLE recording: the first frame queued is given time 0,
  and `finish(terminal, endMs)` ends the GIF at the time it is given (the
  stop, fixed in `beginStop` and clamped to `MAX_RECORDING_MS`; an export's
  moment), the last frame held until then, never "one interval after the
  last capture"; a refused frame (`max_gif_bytes`) ends it at that capture's
  time instead. `durationMs` on `stop_recording` / `export` is the encoder's
  sum of the delays (`FinishedGif.durationMs`, from `enc_output_cs`), so it
  is the file's playing time by construction. A capture attempt that takes
  nothing (tab not active, a capture rejected, timed out or unreadable)
  reports `GifRecordingStream.missed(attempt.startedAt)`; the stretch runs to
  the next capture offered (queued, byte-identical or skipped) or the GIF's
  end, and the stretches up to the end are `uncapturedMs` (present only when
  not 0; `skippedFrames` stays the separate count of captures the full queue
  dropped). Each `start_recording` makes a new `Recording`
  object (`gif-creator.ts`) with phases `starting` → `recording` → `stopping`
  → `stopped`; everything it does acts on that object alone, so late work
  never touches the recording that replaced it. It stops ONCE (`beginStop`,
  shared by concurrent `stop_recording` calls, a cap and a failure; `stopping`
  is entered synchronously, before any wait); setup and stop are serialized (a
  stop during setup waits for it; a failed start leaves no recording, worker
  or timer; a start during a stop waits for it at most
  `GIF_BROWSER_WAIT_TIMEOUT_MS`, then fails `invalid_state` asking for a
  retry; `clear` or the tab's drop cancels a start waiting for a stop, via the
  dropped recording's `dropped` flag). Every non-worker wait (tab check,
  capture, viewport script, `keep`, the page-side decode, a start's wait for
  its first frame, a stop's wait for the capture in progress and its final
  capture) is bounded by `GIF_BROWSER_WAIT_TIMEOUT_MS` (5 s) on the injected
  `GifTimerApi.startTimeout`; a start ends within `GIF_START_MAX_MS` (35 s),
  and the app waits `ToolDispatcher.gifStartTimeout` (50 s: that, the 5 s
  restore wait and 10 s of hops; the parity test checks the sum). A deadline
  ends the wait, never the browser's capture: a recording has ONE capture at a
  time (`inFlight`, a `CaptureAttempt`), and its `captureVisibleTab` call
  still unanswered past its deadline (`browserCapture`) counts as one, so no
  tick captures and no final frame is taken until it settles; a capture whose
  wait ran out is marked invalid and its frame discarded whenever it comes
  (checked before the offer and after `prepare`). The gate is per `Recording`,
  so a call that never settles never holds back a later recording. The
  recording is capped by `MAX_FRAMES`, `MAX_RECORDING_MS` and the GIF's size,
  `GIF_EXPORT_MAX_BYTES` (the encoder refuses a frame that would take the finished GIF past it, exactly, with room
  for continuation frames); `stop_recording` takes no final frame past a cap,
  and the cap that decided where the GIF ends (a refused frame over any other)
  is in `stoppedBy` / `limit` (`max_frames`, `max_duration`, `max_gif_bytes`)
  on `stop_recording` and `export`. `stop_recording` (and an auto-stop) waits
  for the queue, seals the stream (`finish(true, stop)`: a capture prepared
  after it is neither added nor counted), finishes the GIF, keeps its bytes
  for every later `export` (no re-encoding) and releases the worker; an
  `export` of a running recording is a snapshot (`finish(false, now)`: the
  GIF, counts and stretches with nothing captured of the captures offered
  before it, ending then), and the recording goes on.
  The stream keeps no capture once it is added, and drops the one capture
  text it keeps for the byte-identical check when it is sealed, closed or
  failed. `options.quality` is read from `start_recording`; an
  `export` asking for another gets a `note`. The GIF's size is fixed once, by
  the recording's first capture (the viewport in CSS pixels, else the
  capture's own size), the viewport is read again only when a capture's pixel
  size changes, and a frame of another size is drawn scaled to fit inside the
  GIF's size and centred over black, so no frame is ever drawn at another
  size. Each capture is decoded in the worker, decided per capture
  (`capture/gif-worker.ts`): one that fills the GIF at exactly 1, 2 or
  3 times its size (`boxScale`, `capture/gif-pixels.ts`) goes to the capture
  pass (`WasmGifEncoder.addPng`); any other, and one the pass refuses (the
  reply's `fusedMiss` says why; a refusal part-way, such as a bad filter type
  in a late row, comes after the pass decoded the rows before it, so that
  capture is decoded twice), takes `createImageBitmap(png, { resizeWidth,
  resizeHeight, resizeQuality: 'high' })` (decode and scale in one native
  call), one `OffscreenCanvas` read-back, the pixels straight to the encoder
  (the drawing and fit maths are `capture/gif-pixels.ts`, the ONE copy, shared
  with the page's fallback). The worker's answer to `open` says whether it has
  the image APIs; if not, the page decodes with the same code and sends pixels
  (no capture pass). Each `added` reply says who decoded the frame
  (`decodedBy`: `fused`, `image`, `page`). When a recording is finished the
  background page logs one `console.info` line (captures, decoded: fused
  decodes, the GIF rows of them the capture pass skipped as unchanged, and
  fallback decodes, and the capture pass's refusals with the
  first reason, a refusal whose fallback decode then failed the recording
  included, from the `error` reply's `fusedMiss`; byte-identical, folded, local palettes (how many carried
  from an earlier frame, patched with the colours they lacked, newly made for their frame), skipped, the finished
  GIF's length, decode path; then where the ticks came from, the tick worker or
  the page's own timer with its fallback category (`ticks from the page's own
  timer (fallback: worker-silent)`), and three plain counters on the
  `Recording`, ticks fired, ticks that started a capture and ticks passed
  over); no result carries it. The line is a diagnostic and changes nothing:
  the timer is cleared before its source is read, a source report that throws
  is no source, and a log sink that throws is ignored, so neither changes a
  stop's result, its cleanup or a later `export`. Each request to
  the worker waits at most `GIF_WORKER_REQUEST_TIMEOUT_MS` (20 s, per request
  never per recording) on an injected `startTimeout` (tests advance it by
  hand); a silent or failed worker — also one that fails with no request in
  flight, told through `GifEncodeSession.onFailure` (an intentional `close` is
  not a failure) — fails the recording, which stops at once, and the next
  `stop_recording` and every `export` are an `internal_error` naming the phase
  (`data.phase`). Draining a full queue takes about 15 s, so the app waits
  `ToolDispatcher.gifDrainTimeout` (5 min) for `stop_recording` and `export`,
  not 30 s. A delay past what one GIF frame holds (65,535 hundredths of a
  second) continues in 1 × 1 transparent frames (`stream.rs`; the last never
  under `MIN_DELAY_CS`, so 65,536 is 65,534 + 2), so no duration is lost.
- **Capture pacing (tick worker).** A timer on the background page fires about
  100 ms late in Safari unless another event wakes the page first, so a
  200 ms `setInterval` ticks about every 300 ms; a message from a Worker wakes
  the page at once. Each recording's capture ticks (every `CAPTURE_INTERVAL_MS`,
  200 ms) are therefore posted by a dedicated `tick-worker.js` Worker
  (`capture/tick-worker.ts`, bundled on its own by `tools/build-extension.ts`,
  resolved with `runtime.getURL`, listed in `web_accessible_resources`, run as
  a real Worker by the build smoke test), and the page starts a capture on
  each message: `captureTick` is the same code as for any timer, so one
  capture at a time, a tick during an outstanding capture passed over, the
  caps and the stop are unchanged. The page posts `{ start: intervalMs }` (the
  worker ignores a `start` whose interval is not a finite number of at least
  1 ms); the worker posts `{ tick: n }` at the deadlines `origin + n ×
  interval` on its own `performance.now()`. After each post it reads the clock
  once more, and that reading both picks the next deadline (the first the
  clock has not reached) and sets the `setTimeout` delay to it, so a late tick
  or a stalled post shifts nothing after it, there is no drift, and a deadline
  already reached when the worker arms is skipped, never posted late. There is
  no minimum spacing: a tick posted late is followed by the next deadline on
  time, so two ticks can be closer than one interval. The seam is unchanged:
  the recorder only uses the injected `GifTimerApi.setInterval` /
  `clearInterval`, and production's pair is `buildTickTimers`
  (`capture/tick-timer.ts`): `setInterval` starts a worker of its own (one per
  recording), `clearInterval` terminates it, and a tick that arrives after is
  ignored. The page takes a message as a tick (callback and watchdog re-arm)
  only when its `tick` is a positive safe integer greater than the last one it
  took. Each `Recording` owns its timer as a `CaptureTimer`: the clearer and
  the source report are bound, when the timer starts, to the `GifTimerApi`
  that started it, so every path that ends a recording (stop, an auto-stop at
  a cap, a failure, `clear`, the tab's drop, `resetGifStateForTesting`, any of
  them through another handler with another timer API) clears it through its
  own source (`clearTimer`), and no worker outlives its recording; a start
  that fails before its timer starts has started no worker. The tick worker is
  never required: a page with no `runtime.getURL` or `Worker`, a constructor or
  `postMessage` that throws, an `error` / `messageerror` event from the worker
  (before or during the recording), or a worker whose ticks are not delivered
  to the page for `WORKER_SILENCE_INTERVALS` (5 intervals, 1 s at 200 ms) after
  its start or its last tick and then for one interval of grace, makes the
  same timer go on from the page's own `setInterval`, from that moment, with
  the same callback. The watchdog is a `setTimeout` on the injected `TickHost`
  (the page's own, started with the worker, re-armed by every tick, cleared on
  stop and on fallback, and a stale one does nothing). It acts on ticks not
  delivered to the page, so it cannot tell a silent worker from a page that
  could not run: when the page resumes, its watchdog's timer and the worker's
  queued tick messages wait together in no promised order, so the bound only
  starts the grace period, in which any tick delivered re-arms the full wait,
  and only a grace period with no tick falls back. The bound is more than three
  times the longest healthy gap seen (about 300 ms: the page's timer and the
  worker's ticks each run up to about 100 ms late). The reason is a category
  (`TickFallbackReason`: `unavailable`, `worker-start-failed`, `worker-error`,
  `worker-messageerror`, `worker-silent`), never an error's text; after the
  fallback a late worker message is ignored and the worker is terminated, and a
  recording never fails because of the tick worker. `GifTimerApi.tickSource`
  reports whether the page's own timer took over and why; `clearTimer` keeps
  it on the `Recording` for the finished-recording line. Worker plumbing the GIF encoder shares
  (`runtime.getURL` called as a method of `runtime`, the `Worker` constructor)
  is `capture/worker-host.ts`.
- **CSP rule.** The manifest's `content_security_policy.extension_pages` is
  exactly `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`: without
  `'wasm-unsafe-eval'` Safari refuses every way of compiling a module.
  Nothing looser (no `'unsafe-eval'`, no remote source); the build manifest
  test pins it.
- **Tests.** `cargo test` covers the encoder core and the capture pass
  (scalar kernels; every cut-short PNG and every incomplete chunk list must
  be refused, damaged PNGs never panic; the LZW encoder's bytes against a
  textbook encoder written in the test and against `weezl`'s where `weezl`
  matches every entry it adds, its run path against its plain loop, decoded
  by `weezl`; the blocks against the `gif` crate's; the cells, and a patched
  palette's cells and cache, against brute force; the colours kept as shown
  against the decoded GIF);
  the TS tests load the module the build produces (`tests/helpers/gif-wasm.ts`
  runs the same cargo step, a no-op when current) and decode its output with
  the in-test parser `tests/helpers/gif-decode.ts`; the capture pass's SIMD
  kernels are checked there against references computed in the test;
  `tests/helpers/gif-worker-fake.ts` runs the real worker body in-process; the
  build smoke test runs the shipped `gif-worker.js` in a real Worker. Running
  the build or tests needs the Rust toolchain.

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

- **TCC attribution: shim does NO protected work; the SMAppService
  worker does ALL of it.** The terminal-spawned stdio process is a thin
  **shim** (`MCPShim.swift`) that only relays JSON-RPC over the App-Group
  socket and answers `initialize` locally — it never sends an Apple Event
  or posts a `CGEvent`, so its terminal-attributed TCC responsibility is
  harmless. All Apple Events + `CGEvent` work runs in a launchd-parented
  **worker** (`--worker`, registered via
  `SMAppService.agent(plistName:)` with
  `AssociatedBundleIdentifiers=com.rungie.claude-in-safari`), which
  re-homes BOTH the Automation prompt AND the Post-Event grant to our
  bundle (proven on-device by an attribution spike under `RunAtLoad=true`;
  demand-launch and register-on-`.enabled` approval persistence are covered
  by the post-sleep self-heal probe — see `docs/TCC_RESPONSIBILITY.md`
  §6/§7). The worker is
  **MachServices demand-launched, NOT resident**: the plist sets
  `RunAtLoad=false` / `KeepAlive=false` and declares a `MachServices` entry
  (`group.com.rungie.claude-in-safari.worker.xpc` — the app-group prefix is
  REQUIRED so the sandboxed shim is allowed to `bootstrap_look_up` the service
  with no extra entitlement; a bare `com.rungie.…` name is silently lookup-denied
  and the worker never demand-launches; the LaunchAgent `Label` stays
  `com.rungie.claude-in-safari.worker`); the shim's first XPC `wake`
  (`MCPShim.sendWorkerWakeup` → `WorkerXPCListener`) demand-launches it, and
  the worker **idle-exits** (`exit(0)`, ~5 s grace in `WorkerSessionManager`)
  after its last session drops — additionally gated on no connector UI window
  being open (a `mayIdleExit` predicate wired from `runWorkerMode()`; the
  timer re-arms when the window closes) — with launchd re-launching on the
  next wakeup.
  Grants persist across re-launch (bundle-attributed, not residency-dependent).
  The shim hardens the idle-exit/mid-handshake race with a deadline-bounded
  XPC-wakeup-then-handshake retry (`MCPShim.driveHandshake`: 100 ms doubling
  to a 1 s back-off until the 50 s call budget; the worker stops advertising
  readiness the moment idle-exit commits), and keeps
  a generous (~30 s) accept backoff for worker cold-launch. SMAppService
  `.status`/registration and the heartbeat read run OFF the main thread (the
  shim, not the UI, is the registrar) to avoid the first-launch UI hang. The
  app uses only public API: the private
  `responsibility_spawnattrs_setdisclaim` ("disclaim") call must never
  come back. **Never reintroduce any
  private symbol** — `app/scripts/verify-no-private-symbols.sh` gates
  this whole-binary (app + appex) in CI. The **appex is correctly
  attributed** (launchd/Safari-parented, never a terminal child) and needs
  no change. See `docs/TCC_RESPONSIBILITY.md` §4 + §6
  and `docs/ENTITLEMENTS.md` §9.
- **App-Group socket is a HARD sandbox constraint — never `/tmp`.** The
  shim↔worker channel (`<mcpUuid>.mcp.sock`) and the accept rendezvous
  (`worker.accept.sock`) MUST live in the App-Group container
  (`/Library/Group Containers/group.com.rungie.claude-in-safari/mailboxes/`),
  beside the appex `<mcpUuid>.sock`. A socket bridging the non-sandboxed
  shim to the sandboxed worker is only sandbox-permitted inside the
  shared App-Group container. The worker hard-gates on this: nil
  App-Group container → exit non-zero, NEVER a `$TMPDIR` fallback.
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
  `scroll` and `left_click_drag` use a key-window predicate: (1) `CGWindowList` owner-PID
  check (session-independent, no Screen Recording needed) — no Apple Events,
  (2) AppleScript read of front window's current-tab URL (already-granted
  channel; the only AppleEvents call on the hot path, bounded by a 200 ms
  timeout via `AppleScriptBridge.frontWindowURLProbeTimeout` — the probe
  runs on a background queue and a timeout throws `appleScriptFailed`,
  which the dispatcher `try?`s into a predicate miss so a wedged AE
  round-trip falls through to the JS synthetic fallback instead of
  freezing the mouse path); the resolve hop must also not report the
  target `visible:false` (a zero-area element is a predicate miss, served
  by the JS path). A coordinate outside the page viewport is never
  translated: every coordinate-taking injected function (the resolve hop's
  `windowScreenOriginInjected` included) checks its points with
  `viewportMiss` (`capture/synthetic-events.ts`) before acting, and the
  handler's `rejectOutsideViewport` turns that into `invalid_params`, so no
  real or synthetic event lands outside the page. On a match, mouse events are delivered via
  the HID event tap (`event.post(tap: .cghidEventTap)`, `isTrusted: true`)
  to the frontmost Safari window. The HID tap is required because
  `CGEvent.postToPid` does not reliably deliver mouse events into WebKit's
  hit-testing path. The cursor is warped to the target coordinate
  (`CGWarpMouseCursorPosition`) before posting, then restored 10 ms after the
  final mouseUp (a brief pointer jump). The button is held between events
  (`CGEventBridge.buttonHoldInterval`, 30 ms after each mouseDown before its
  mouseUp and between the clicks of a double/triple click; drag: after the
  down, 8 ms between moves, before the up) because WebKit reads the held
  buttons from the system (`+[NSEvent pressedMouseButtons]`) when it handles
  an event, not from the posted event. Every event `CGEventBridge` posts
  (mouse and keyboard) gets its modifier flags set explicitly (`stamp`, via
  `makeMouseEvent` / `makeKeyEvent`) — never inherited from the
  `.hidSystemState` source, whose modifier state every HID-tap post
  OVERWRITES with its own flags until the next real hardware event — or later
  `type` / `key` events arrive as chords. A click or drag with `modifiers`
  then clears only what it added and the state still holds
  (`releaseLeftoverModifiers`: re-read the state, post `flagsChanged` key-ups
  whose flags are current minus those); never post a modifier that is not
  currently set, never target the pre-action state, never try to restore the
  user's keys (their next hardware event does). Every public input action
  runs under the bridge's one `InputActionLock` (an async mutex: waiters
  suspend; never an `NSLock` held across `await`), held for exactly that
  action; the actions are `async` and pause through the injected async
  `sleeper`. Keyboard still uses `postToPid` (background
  delivery to Safari's pid; HID tap would send to whichever app is
  frontmost). ANY predicate miss silently falls back to JS synthetic DOM
  events (`isTrusted: false`). The dispatcher MUST NEVER call
  `setSafariWindowFront`, `activate`, or any other foreground-raising
  mechanism on the mouse path. Residual risks: chrome/sheet first-responder
  stealing, check→post TOCTOU race, identical-URL window collision, and
  rare AE-probe timeout under system stress — all accepted as best-effort
  (worst case: a swallowed click the model can retry).

## Out of scope

- Mac App Store distribution. The app ships only as the notarized
  Developer ID build.
- A mitmproxy-style companion for capturing browser-initiated network
  requests. `read_network_requests` sees page-initiated requests only.
- iOS Safari support. macOS only.

## Where to look first

- **Injected function needs a helper** — write it once in a normal module
  and call it; `tools/inline-injected-helpers.ts` (rules in its header)
  pastes it in at build and test time. A build or test failure naming an
  injected function and a module-scope name or a global comes from its
  closed-function check. Tests: `tests/tools/inline-injected-helpers.test.ts`
  and `tests/tools/injected-call-sites.test.ts`.
- **Add a tool** — start at `src/shared/protocol.ts` (`TOOL_NAMES`),
  the snapshot (description within the budget) and
  `tests/fixtures/tool-structure.json`, and
  `src/extension/background/dispatch.ts`. Then a
  fixture under `tests/contract/fixtures/<tool>.json` and a case in
  `tests/contract/wire.test.ts`. See `docs/PROTOCOL.md` "Adding a new
  tool".
- **Change the wire shape** — both `src/shared/envelope.ts` and
  `app/Shared/MailboxProtocol.swift`, then refresh fixtures and run
  the validator. For the fragment layer, both `src/shared/fragment.ts`
  and `app/Shared/Fragment.swift`, plus `tests/contract/fragments/`.
- **Debug the Safari side** — `src/extension/background/index.ts` is
  the background-page composition root; logs surface in Safari's
  Develop → Web Extension Background Pages inspector.
- **GIF recording / encoder** — the actions, caps and lifecycle in
  `src/extension/capture/gif-creator.ts`; the per-recording pipeline (the
  byte-identical shortcut, the bounded queue, the one chain of worker calls,
  full and failed endings) in `gif-stream.ts`; frame sizes and the page's
  fallback decode in `gif-frames.ts`; the Worker client in `gif-encoder.ts`,
  the Worker (which decoder takes a capture) in `gif-worker.ts`, the module
  glue in `gif-wasm.ts`, the capture pacing (the tick
  Worker and the page's timer pair over it) in `tick-worker.ts` and
  `tick-timer.ts`; the encoder (palettes, pending frame, size limit,
  finish) in `wasm/gif-encoder/src/stream.rs`, the far pixels and the patch
  (groups by cell, Ward merges) in `patch.rs`, the capture pass (bands of
  rows, box average, row diff) in `capture.rs`, its PNG reading (chunk list,
  header, inflating into rows) in `png_file.rs` and unfiltering in
  `unfilter.rs` (checked against the `png` crate in `capture/png_tests.rs`),
  its other SIMD kernels in `rows.rs`, the nearest-colour search in
  `nearest.rs` behind the cells of `cells.rs`, the changed-pixel map in
  `changes.rs`, the LZW encoder in `lzw.rs`, the GIF's blocks in `blocks.rs`,
  fallible allocation and the cushion in `memory.rs`;
  the build step in
  `tools/build-wasm.ts`. See "GIF encoder (Rust → WebAssembly)".
- **Storage persistence** — `src/extension/background/storage.ts`
  (`BackgroundStorage`, `DebouncedFlusher`, key constants) and
  `src/extension/background/hydrate.ts` (`hydrateBackgroundState`).
  Two things are persisted: the capture buffers (`csc:buffers:v1`), through
  the debounced flusher, and the ref mark (`csc:refhwm:v1`, `{ mark }`, the
  highest ref number issued in any tab), written through by
  `makeRefHwmStorage` (`src/extension/background/ref-hwm-storage.ts`) before
  `find` / `read_page` reply, never debounced (`hydrateBackgroundState`
  also accepts the two earlier shapes, taking the max number in them).
  The buffer flusher uses a 1.5 s debounce window plus immediate-commit
  triggers on disconnect, tab-close, and `runtime.onSuspend`. See
  `docs/PROTOCOL.md` Limitations for the known unload-loss surface.
- **Missing tab (`tab_not_found`)** — one probe, `requireTab`
  (`src/shared/tab-probe.ts`): any `tabs.get` rejection, or an `undefined` /
  `null` result, is `TabNotFoundError`. Never read a rejection's message
  (Chrome's "No tab with id" is not what Safari says); never write a
  per-file copy. A rejected `executeScript` is mapped in the one shared
  `callExecuteScript` (which takes the tool name last): the probe says
  whether the tab is gone, else the original error is rethrown unchanged.
  Test mocks reject Safari-style (`missingTabError` in
  `tests/helpers/mock-browser.ts`) so a message match cannot pass.
- **Element refs** — an element's `ref_N` is its permanent number in the
  page's ISOLATED-world registry (`globalThis.__csc_ref_registry__v3`),
  shared by every tool and MCP session; numbers are unique across all tabs
  and never reused anywhere, because the background keeps ONE ref mark, the
  highest number ever issued in any tab (`refHwm` in
  `src/extension/dom/ref-hwm.ts`; no per-tab state), passed as `hwm` to every
  allocating injected function (`find`, `read_page`) and folded back (max
  wins) from the counter every registry-touching injected function returns.
  A ref resolves only in the tab (document) that issued it (back/forward can
  restore an old document, and its refs, intact). Allocating calls
  run one at a time through `RefHwm.allocate` and the new mark is stored
  before the reply leaves; if the write fails the call fails
  (`internal_error`) rather than return refs. A call given `hwm` and its
  `reserve` R (`find` 20, `read_page` its walk's `maxRefs` cap) never issues
  a new number above `hwm + R`, whatever the page's counter: the ceiling is
  enforced in ONE place, `refNumberFor(el, hwm, ceiling)`, which returns
  `undefined` above it (`read_page` then stops truncated, `find` leaves the
  match out and reports `truncated` + `note`). Every turn is bounded (injected
  call 10 s, each mark write 4 s), so a hung tab or storage call never blocks
  the chain; when the injected call times out or rejects, the mark is raised
  to `hwm + R` in memory at once (the next call numbers above it) and its
  write is attempted with a bounded wait (refs are returned only once a
  covering mark is stored), unless the rejection is marked `nothingNumbered`
  (`src/shared/refs.ts`: the page provably numbered nothing). A call that
  waited so long for its turn that it could not finish within its 24 s
  budget (`REF_HWM_CALL_BUDGET_MS`) fails at once, `nothingNumbered`. A tab
  that reports no URL (empty or absent: a new tab, or a site the extension
  has no access to; `about:blank` and every other URL do not count) never
  reaches `allocate`: `requireScriptableTab` (`src/extension/dom/handlers.ts`,
  the ONE pre-check of `read_page`, `find` and the snapshot hop) reads the tab
  through `requireTab` first, a missing tab is `tab_not_found`, and one with no
  URL is `invalid_state` / `no_page`, so a rejected injection never raises the
  mark by the reserve there.
  `refMissError` in `src/shared/refs.ts` is the ONE
  `ref_stale` / `ref_unknown` rule (at or below the mark but not resolving
  in this tab: stale; above it: never issued). The registry's code exists
  ONCE: `installRefRegistry` (`src/extension/dom/injected-ref-registry.ts`;
  its counter starts at an older build's `__csc_ref_registry__v2` counter)
  puts an object with methods (`refNumberFor`, `elementForRef`, `counter`;
  type `RefRegistry` in `src/shared/refs.ts`) on the ISOLATED global, and
  every other injected function only reads the global and calls them. With
  no registry, `find` / `read_page` return `{ registryMissing: true }`
  having done nothing, and `runAllocating` (`src/extension/dom/handlers.ts`)
  installs it and retries once inside the same allocation turn (a second
  miss is `internal_error`; neither burns the reserve); a consumer treats a
  missing registry as a miss. Never inline registry code in another
  injected function. See `docs/PROTOCOL.md` "`ref_id` namespace".
- **`resize_window`** — served only by the app
  (`ToolDispatcher.dispatchResizeWindowNatively` + `AppleScriptBridge.resizeSafariWindow`);
  the extension's entry is a `not_supported` stub, and the app never forwards
  the tool to it. The window is identified by the URL of its selected tab
  (one extension hop for URL / `windowId` / selected tab, one AppleScript that
  resizes only if exactly one window matches); when it cannot be pinned to the
  tab the call is `tab_mismatch` and nothing is resized — never "the front
  window". The result's `width`/`height` are read back from Safari. See
  `docs/PROTOCOL.md` "`resize_window` result and window identification".
- **`pageDiff`** (the page diff an acting call returns) — the app runs it:
  `ToolDispatcher.call` wraps `dispatchTool` / `runBatch` in
  `runWithPageDiff` (`app/ClaudeSafariConnector/PageDiffDispatch.swift`;
  which calls act: `actingTabId`), so native and extension actions are
  covered alike. Per tab: a "before" snapshot hop, the action, then at once
  (no wait) an "after" hop with `_since`; every call takes its own two
  snapshots, nothing is carried between calls. No snapshot when a send would
  cold-launch Safari (`wouldColdLaunchSafari`). A snapshot hop is `read_page`
  with the internal `_snapshot` / `_since` sentinels and an 8 s response
  timeout (`dispatchViaSafari(…, timeout:)`; a failed first send still goes
  through the launch-and-retry path); the extension probes the tab's
  existence and URL (`requireScriptableTab`, the ONE pre-check of
  `read_page`, `find` and this hop, before the turn: a missing tab is
  `tab_not_found`; one that reports no URL — a new tab, or a site the
  extension has no access to — is `invalid_state` with `data.reason`
  `no_page`, which the app turns into
  `[diff skipped: the tab reports no URL (a new tab, or a site the extension
  has no access to)]`; neither injects or burns a ref reserve), walks the whole page as an allocation with the short
  `SNAPSHOT_LIMITS` (`RefHwmCallLimits`, budget mirrored as
  `SNAPSHOT_TURN_BUDGET_MS`), reads `loading` / `tabUrl` through the same
  probe inside the turn right after the walk, and prints it one node per line
  (`printTreeLines`, `src/extension/dom/tree-lines.ts`; `nodeFields` is the
  one key order, shared with `serializeTreeWithinBudget`: the node's own keys
  in fixed order and every nested object, `attributes` / `state` /
  `state.scroll`, in a canonical order, because Safari returns nested
  `executeScript` result keys in no fixed order — `ATTRIBUTE_KEYS` in
  `node-key-order.ts`, which the walker's `collectAttrs` also iterates, and
  `STATE_KEY_ORDER` / `SCROLL_KEY_ORDER` in `element-state.ts`; unknown keys
  sorted after them), with a SHA-256
  `hash` (computed only in TS) and `documentId` (`performance.timeOrigin`).
  `PageDiff.swift` is the one pure differ, over `MyersDiff.swift` (Myers'
  O((N+M)·D) shortest edit script on the interned lines; past
  `MyersDiff.maxEditDistance` = 2,000 changed lines the trimmed middle is all
  removed then all added; the cost follows D, never the page size, and a new
  state key must be added to `STATE_KEY_ORDER`). `postProcess` fits the result
  first, then `attachPageDiff` fits every `pageDiff` form into what is left
  (for a batch before the reply ceiling check), else saves it as `.txt` via
  `.pageDiffs`. A snapshot failure is a `[diff skipped: …]` note, never a
  failed call. Tests of other behaviour set `pageDiffEnabled = false` (their
  overrides answer every hop alike and assert exact hop lists). See
  `docs/PROTOCOL.md` "Result data: page diff".
- **`consoleMessages` / `failedRequests`** (console warnings / errors and
  failed requests recorded while an acting call or `navigate` ran) — ride the
  `pageDiff` hops: every snapshot hop returns `activityCursor` (in its error's
  `data` too, e.g. `no_page`), the "after" hop sends it back as
  `_activitySince`; a tab with no "after" snapshot hop, or that `navigate`
  loads, gets a cursor-only hop (`read_page` `_activity: true`, no walk, no
  refs). The cursor counts entries as `BufferStore` receives them
  (`position` / `arrivalOf`, plus `epoch`); the report (first 10 per kind,
  `total` / `note` past that, texts cut at 300) is built ONCE, in
  `src/extension/drains/activity.ts` (`buildActivityLog`), served by
  `src/extension/dom/snapshot-activity.ts`; the app groups it by tab (a
  `browser_batch` always grouped, a single call never), bounds it by
  construction — each entry at most `maxActivityEntryBytes` (600) encoded
  bytes, the whole report at most `maxActivityBytes` (8,000): the complete
  report when it fits, else each tab's kind from its cheapest form, fewer
  entries saying so through `total` / `note` — reserves its bytes in the text
  budget BEFORE the result is fitted (the `pageDiff` too, at the cheaper of
  its inline and saved forms: `pageDiffReserve`, so the final reply holds
  50,000), and adds it, always inline, before `pageDiff`
  (`app/ClaudeSafariConnector/PageActivity.swift`: `PageActivity.fitted`).
  When the action throws a tool error, `runWithPageDiff` takes cursor-only
  hops and puts the report in the error's `data` (`DispatchError.addingActivity`,
  fitted to what `maxErrorTextBytes` leaves; a failing hop never replaces the
  error, whose code, message and `requires` stay its own). Those hops are
  diagnostic: `mayLaunch: false` (never launch Safari, send once, no retry or
  hello re-send), all within `failureActivityDeadline` (3 s, on the injected
  `failureActivitySleep`), and none at all after `browser_unavailable` /
  `mailbox_timeout` (`isTransportFailure`).
  The interval is per tab, not per MCP session. Reading changes no buffer.
  A request its page's unloading cancelled is not a failure: Safari fails it
  BEFORE the page's `pagehide`, so the page-world shim records its own error
  and the content script decides, on a trusted at-target `pagehide`
  (`watchUnload` in `src/extension/shims/dispatch.ts`, isolated world): it
  sends the background a `{ kind: 'page-hidden' }` notice, and
  `BufferStore.markUnloadCancelled` re-records the tab's no-response failures
  that ended in the `UNLOAD_CANCEL_WINDOW_MS` (3 s) up to it, and any such
  entry that arrives later, as `AbortError: the page was unloading: …`
  (`endedLikeUnloadCancel` / `unloadCancelledError` in
  `src/shared/network-entry.ts`, the ONE rule); never decide from the error
  text. `shims/dispatch.ts` is in the page-world bundle too, so it must not
  import a value from `shared` (the barrel pulls zod into the page world and
  fails the build's injected-globals check).
  See `docs/PROTOCOL.md` "Result data: console and request activity".
- **Debug the Swift MCP server** — `app/ClaudeSafariConnector/MCPServer.swift`,
  `ToolDispatcher.swift`, `IPCMailbox.swift`. The transport is now an
  injected seam: `MCPTransport.swift` (`StdioTransport` / `MailboxTransport`).
  Use `app/test/smoke-mcp.sh` (drives the hermetic `--mcp-stdio` direct
  path over `StdioTransport`) to exercise the server end-to-end without a
  worker/launchd.
- **Files saved for the agent** — `app/ClaudeSafariConnector/SavedOutputStore.swift`
  is the ONE file-saving path (directory, collision-safe naming, 0600/0700,
  backup exclusion, pruning, session deletion, startup sweep), parameterised
  by `SavedOutputPolicy` (`.screenshots`, `.pageReads`, `.pageDiffs`,
  `.recordings`). Never
  write a second copy. A `gif_creator` `export` GIF travels from the extension
  in the reserved `_gifData` result field (base64, at most
  `GIF_EXPORT_MAX_BYTES` = `ToolDispatcher.gifExportMaxBytes`, 50,000,000
  bytes; Safari has no `downloads` API); `ToolDispatcher.persistGifExport`
  (`GifExport.swift`, called from `postProcessStep`, so batch steps too)
  always strips it, saves it via `.recordings` (`Caches/recordings/`, 24 h /
  20 files / 250 MB, not session-scoped) under the call's sanitized
  `filename`, and adds `path` / `filename` / `gifSize`. Every reply carries at most `ToolDispatcher.maxInlineTextBytes`
  (50,000) bytes of result text (mirrored by `INLINE_RESULT_MAX_BYTES` in
  `src/shared/full-output.ts`), for all tools, native results included: a
  result (or `browser_batch` step, against a running budget in step order)
  over what is left is filed by `ToolDispatcher.fitText` — saved via the
  `.pageReads` policy (`Caches/page-reads/`; the name predates this, kept for
  installed copies) and replaced by its short top-level scalars
  (`retainedFields`) plus `fullOutputPath` / `fullOutputBytes` /
  `fullOutputTruncated` / `fullOutputNote`, never a preview. The file is the
  reserved `_fullOutput` result field when the extension attached one
  (`FullOutput` / `FULL_OUTPUT_MAX`; `read_page`'s tree with its refs,
  `get_page_text`'s text, `javascript_tool`'s value; `ToolDispatcher`
  always strips it, re-caps it at `fullOutputMax`, and a tool may carry one
  only if it is in `ToolDispatcher.fullOutputTools`), else the result's own
  JSON. `read_page` walks once, with refs, up to `FULL_OUTPUT_MAX`
  (`shapeReadPageResult` in `src/extension/dom/handlers.ts`): a tree within
  `max_chars` and a result within the inline limit go inline; otherwise the
  result has no `root` and the whole tree goes in `_fullOutput`, so a
  standalone `read_page` is never filed by the app, only a `browser_batch`
  step of it. Saved `read_page` files keep their refs, and the refs are
  valid. A result no larger than its stand-in is sent as it is;
  each tool's advice note goes on its first over-limit result of a reply
  only (`OverLimitNotes`); a batch whose reply text would still exceed
  `maxBatchReplyTextBytes` (58,000) is saved whole (`fileWholeBatch`).
  Tool error text is bounded in one place (`boundedErrorText` /
  `boundedErrorData`). The `.pageReads` count cap is per session, the byte
  cap global. A `pageDiff` over what is left of the text budget is saved via
  `.pageDiffs` (`Caches/page-diffs/`, `ToolDispatcher.pageDiffStore`;
  session-scoped, 1 h / 20 files per session / 50 MB, counted apart from
  `.pageReads` so diffs never push out a page read). Reply text is measured with `MCPServer.jsonData`, the one reply
  encoder (`MCPServer.replyTextBytes` for a whole reply). See
  `docs/PROTOCOL.md` "Result data: inline result limit".
  `browser_batch` runs in the app, never in the extension:
  `ToolDispatcher.runBatch` is the ONE batch loop, and each step goes
  through `dispatchTool`, the same single-tool path (native bridge first,
  else its own request to the extension) as that tool called alone, after
  the same argument sanitization and schema check
  (`MCPServer.sanitizeMCPArguments`, `ToolRegistry.argumentProblem`). The
  extension's `browser_batch` entry is a `not_supported` stub.
  `ToolDispatcher.postProcess` / `postProcessStep` is the ONE result
  post-processing path (top-level calls and every `browser_batch` step), and
  `MCPServer.buildContentBlocks` the ONE `dataUrl` → image-block lifter (it
  also lays out batch steps; `InlineImage` is the one parser of an image
  `dataUrl`); never add a parallel copy for batches. The per-reply inline
  image budget (`ToolDispatcher.maxInlineImageBytes`, 5,000,000 decoded
  bytes over the whole reply, steps in order, separate from the text budget)
  is applied in `postProcessStep`: an image over what is left is saved via
  `saveScreenshotToDisk` (with or without `save_to_disk`) and loses its
  `dataUrl`, gaining `path` + `imageNote`, so the lifter only ever sees
  images that fit. See `docs/PROTOCOL.md` "Result data: inline image limit".
  Every note that names a saved file says the file is temporary (all three
  stores prune), so no description has to.
- **Shim / SMAppService worker (TCC attribution)** — the launch
  discriminator is `App.swift main()`; the shim is `MCPShim.swift`; the
  demand-launched multiplex worker + per-session quartet + idle-exit is
  `runWorkerMode()` + `WorkerSessionManager.swift`; the MachServices wakeup
  seam (`WorkerWakeProtocol`, demand-launch ack) is `WorkerXPCListener.swift`;
  SMAppService registration + the `machServiceName` constant + upgrade
  re-registration are `WorkerService.swift` + `com.rungie.claude-in-safari.worker.plist`
  (`RunAtLoad=false` / `KeepAlive=false` / `MachServices`); the
  Swift↔Swift JSON-RPC channel is `app/Shared/MCPSocketChannel.swift`. The
  background-helper onboarding surface lives in
  `UI/{AppState,PermissionsView,StatusView}.swift`. See
  `docs/TCC_RESPONSIBILITY.md` and `docs/ENTITLEMENTS.md` §9.
- **Native input / AppleScript** — `app/ClaudeSafariConnector/Bridges/`.
  See [`app/README.md`](app/README.md) for the permissions each bridge
  needs.
- **First-launch / onboarding** — `app/ClaudeSafariConnector/FirstLaunch.swift`
  and the SwiftUI views under `UI/`.
- **Toolbar button (show-UI)** — `src/extension/background/toolbar-action.ts`
  (TS side: fires the `csc:show-ui` native message on toolbar click) and
  `app/ClaudeSafariConnector/UIWindowClaim.swift` (Swift side: flock-based
  single-window arbitration so only one process opens the window).
