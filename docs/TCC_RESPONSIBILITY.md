# TCC Responsible-Process Attribution for the stdio MCP Server

This document records a piece of institutional knowledge that no longer
exists in the codebase: the `responsibility_spawnattrs_setdisclaim`
("disclaim") re-exec trick that 'MCP Connector' used to clean up TCC
permission attribution for its terminal-launched stdio MCP server. The
trick was **removed** because it relies on a non-public Apple symbol and
that got the app rejected from the Mac App Store under Guideline 2.5.1.

The disclaim mechanism is documented here in full for posterity, along
with **why** it was removed, the **App-Store-compliant replacement that
has been chosen** (status: PROPOSED / approved-for-research, not yet
built), the alternatives that were weighed against it, and the concrete
next steps that gate the replacement.

> **Companion doc:** see [`ENTITLEMENTS.md`](ENTITLEMENTS.md) for the
> three-layer (Hardened Runtime / App Sandbox / TCC) permission model
> and the per-entitlement annotations. This file is specifically about
> *responsible-process attribution* — i.e. which app a TCC grant gets
> filed under — for the stdio path, which is orthogonal to whether the
> entitlements themselves are correct.

---

## 1. The problem — TCC responsible-process attribution

When 'MCP Connector' runs as a stdio MCP server, it is **not** launched
by the user double-clicking the app. It is spawned as a **child of a
terminal**, or of Claude Code's Node.js host. (libuv wires up stdio with
`socketpair(AF_UNIX)`, which is why `stdinSuggestsMCPMode()` accepts both
`S_IFIFO` *and* `S_IFSOCK` when sniffing whether it was launched in MCP
mode.)

macOS TCC computes the **"responsible process"** for a permission prompt
by walking the parent process chain up to the nearest application it
recognizes. For a process that is a child of a terminal, that nearest
recognized app is the terminal itself. The consequences:

- The user sees the consent prompt worded as **"iTerm would like to
  control Safari"** (or whichever terminal / host launched the session),
  not "MCP Connector".
- The grant is recorded **against the terminal**. 'MCP Connector' never
  appears cleanly under `com.rungie.claude-in-safari` in
  **System Settings → Privacy & Security → Automation** (or
  **Accessibility**).

This single attribution decision governs **both** TCC services the app
needs:

- **Apple Events / Automation** — used to script Safari.
- **PostEvent / Accessibility** — used to post synthetic input via
  `CGEvent`, gated by `CGRequestPostEventAccess`.

Both get filed under the terminal instead of our bundle.

**Scope note (verified):** this responsible-process problem is
**exclusive to the stdio path**. The Safari Web Extension (`.appex`) was
**never** disclaimed and is **already correctly attributed** under its
own bundle id, because it is launched by launchd / xpcproxy, never as a
terminal child. The entitlements and `CGRequestPostEventAccess` are
public, sandbox-safe, and bundle-static, so they apply unchanged
regardless of how the process is parented.

---

## 2. The old disclaim approach (full mechanism, for posterity)

> **This code no longer exists.** It is reproduced in prose here so the
> design and its hard-won details are not lost. Do **not** reintroduce
> it into the MAS build — it is the exact thing that got the app
> rejected (see §3).

**Removed mechanism:** the `responsibility_spawnattrs_setdisclaim`
("disclaim") re-exec trick.

**What it was.** It lived in
`app/ClaudeSafariConnector/DisclaimRelaunch.swift` as
`enum DisclaimRelaunch`. It was called as the **first statement** of
`runMCPServerMode()` in `App.swift` (~line 81), and was referenced again
in the show-UI `notify_register` comment (~line 252).

**Why it existed.** As described in §1, a terminal-spawned stdio server
inherits the terminal as its TCC responsible process. The disclaim trick
severed the terminal from the chain so that the spawned worker became its
own responsible process, and TCC attributed Apple Events and PostEvent to
`com.rungie.claude-in-safari` instead of to the terminal.

**How it worked — the re-exec / `posix_spawn` / `waitpid` dance:**

1. **The private symbol.**
   `responsibility_spawnattrs_setdisclaim(posix_spawnattr_t*, Int32)` is
   a **private, undocumented** C symbol re-exported by `libSystem`
   (origin: `libquarantine`; first surfaced via LLVM/LLDB). It was bound
   with `@_silgen_name("responsibility_spawnattrs_setdisclaim")` — no
   header, no linker-weak guarantee. If the symbol vanished on a future
   OS, the call site would crash. Setting the disclaim bit on a
   `posix_spawnattr_t` before `posix_spawn` marks the spawned child as
   its **own** responsible process (and responsible for its own
   children), severing the terminal from the chain.

2. **Sentinel.** Environment variable `CSC_DISCLAIMED=1`. On entry, if
   `CSC_DISCLAIMED == 1` the function returned immediately — we were
   already the disclaimed child.

3. **Parent path (no sentinel).** Copied the current environment and
   added `CSC_DISCLAIMED=1`; preserved `argv` verbatim (`argv[0]` kept
   as-passed, actual binary = `Bundle.main.executablePath`);
   `posix_spawnattr_init`;
   `responsibility_spawnattrs_setdisclaim(&attr, 1)`;
   `posix_spawn(&childPid, executablePath, file_actions=nil, &attr, argv, env)`.
   **No `file_actions` were used**, so the child **inherited all fds**
   (stdin/stdout/stderr) — the MCP pipes to Claude Code passed straight
   through to the disclaimed child.

4. **Parent does not exit.** After a successful spawn the parent did
   **not** exit (Claude Code tracks the original PID via
   `SIGCHLD`/`waitpid`; exiting would tear down the session). Instead it:
   freed the C strings; `close(0)`/`close(1)`/`close(2)` so it never
   raced the child on pipe I/O; `waitpid(childPid)` in an
   EINTR-restart loop; then **mirrored** the child's termination via
   `_exit` — `WIFEXITED` → `_exit(exitCode)`; `WIFSIGNALED` →
   `_exit(128 + sig)`; else `_exit(1)`. Decoded with the raw `sys/wait`
   formulas (`termSig = status & 0x7f`,
   `exitCode = (status >> 8) & 0xff`).

5. **Child path.** Saw `CSC_DISCLAIMED=1`, returned immediately, ran the
   normal MCP server. TCC now attributed Apple Events / PostEvent to
   `com.rungie.claude-in-safari`.

6. **Failsafe.** Any failure (attr init, the disclaim call, or the spawn)
   logged a warning and **returned without re-execing**, so the process
   ran non-disclaimed. TCC still functioned; attribution merely fell back
   to the terminal — the app never crashed on this path.

**Industry context.** This is the *de facto* industry pattern. LLDB,
Chromium, Firefox, iTerm2, Qt Creator, Ghostty, Meta's `sado`, and even
Claude.app's own `Contents/Helpers/disclaimer` all use it. But **every
one of those ships via Developer ID / direct download, not the Mac App
Store.** Apple DTS (Quinn "eskimo") has stated there is **no public API**
to manage TCC responsibility.

---

## 3. Why it was removed

**Mac App Store review rejected it under Guideline 2.5.1 (use of
non-public API)** because `responsibility_spawnattrs_setdisclaim` is a
private symbol, found in `Contents/MacOS` via a symbol scan.

- Submission `ea207308`, version **2.2.2**.
- Review date **2026-06-02**.

**Removing `DisclaimRelaunch` entirely is safe.** It was invoked only as
the first line of `App.swift` `runMCPServerMode()` and had an explicit
built-in failsafe (§2 step 6): on *any* error it already returned and the
server ran non-disclaimed. The app therefore never depended on it for
**correctness** — only for **clean TCC attribution**. Deleting the call
(and the file) is behaviorally identical to that already-handled failure
path.

**User-visible consequence** until the replacement is built and the
attribution spike passes (§4):

- TCC still works and all tools still function.
- The **first** consent prompt for a terminal-spawned stdio session reads
  as the launching terminal / Claude Code host (e.g. *"iTerm wants to
  control Safari"*) instead of *"MCP Connector"*.
- The grant is attributed to the terminal rather than appearing cleanly
  under `com.rungie.claude-in-safari` in **System Settings → Privacy →
  Automation / Accessibility**.

**Unaffected.** The Safari extension (`.appex`) path is untouched —
verification confirmed it was never disclaimed and is already correctly
attributed under its own bundle id. No data, IPC, or build wiring depends
on `DisclaimRelaunch`. The `CSC_DISCLAIMED` sentinel and its single test
are the only other references to clean up.

**Added verification check (do not skip).** After removal, confirm
**empirically** — via `nm -u` / `strings` / `otool -L` on the **final
Release MAS binary** *and* the **embedded `Extension.appex`** — that no
`responsibility_spawnattrs_setdisclaim` (or other known-private) symbol
remains. Do **not** infer whole-binary cleanliness from the source delete
alone; a transitively-linked flagged symbol could still trip 2.5.1.

---

## 4. Recommended compliant replacement (PROPOSED — not yet built)

**Status:** approved-for-research, not yet implemented. A mandatory
on-device spike (step 1 below) gates the full refactor.

**Name.** SMAppService-registered launchd worker
(`AssociatedBundleIdentifiers`) + a thin stdio shim, bridged over the
existing App-Group Unix-socket mailbox. Single binary, both channels; the
MAS build carries **no** private symbol.

### 4.1 Summary

Switch the worker from being a terminal child to being a **genuine,
direct launchd child** — registered via
`SMAppService.agent(plistName:)` whose plist sets
`AssociatedBundleIdentifiers=com.rungie.claude-in-safari`. SMAppService
makes the worker a real launchd child **by construction** (the
Apple-DTS-named mechanism for exactly this responsible-process problem),
which is strictly stronger than re-parenting via `open(self)` — the
latter was the original recommendation and is now demoted to a fallback
(§5).

The shape is otherwise identical to what the disclaim trick achieved:

- The terminal-spawned binary stays a **thin SHIM** that owns
  `stdin`/`stdout` JSON-RPC pipes and does **zero** TCC-protected work.
  Its terminal-attributed responsibility is therefore harmless.
- A **launchd-parented WORKER** runs `MCPServer` / `ToolDispatcher` and
  performs all Apple Events + `CGEvent` work under
  `com.rungie.claude-in-safari`.
- The two talk over the project's **existing App-Group Unix-domain
  socket mailbox**.

Deployment target is already **13.0**, so SMAppService is available.

**Confidence:** *high* on App-Store compliance and on the IPC transport
(both confirmed). The one remaining unknown — whether SMAppService +
`AssociatedBundleIdentifiers` actually re-homes **both** Automation
**and** Post-Event prompts to our bundle for a **sandboxed** worker — is
gated behind the mandatory spike below.

### 4.2 Architecture — three roles of the single 'MCP Connector' binary

Selected at launch in `App.swift` `main()`:

1. **SHIM (terminal child)** — entered when `stdinSuggestsMCPMode()` is
   true. Owns fds 0/1/2. It: (a) generates the per-session `mcpUuid`;
   (b) ensures the SMAppService worker is registered + running
   (`SMAppService.agent(plistName:).register()` if `status != .enabled`;
   idempotent on first run, mirroring the existing one-time-approval UX);
   (c) connects to `<AppGroup>/mailboxes/<mcpUuid>.mcp.sock` with
   retry/backoff until the worker binds it (reusing the reaper/flock
   patterns); (d) pumps bytes bidirectionally — stdin lines → mailbox →
   worker, worker responses → mailbox → stdout. The shim is a dumb
   byte/frame relay: it never imports the bridges, never calls
   AppleScript, never posts `CGEvent`s. It answers the MCP `initialize`
   handshake itself (or proxies it fast) so the client does not time out
   while the worker cold-starts.

2. **WORKER (launchd-parented via SMAppService)** — the current
   `runMCPServerMode()` body **minus `DisclaimRelaunch`**, refactored to
   read JSON-RPC frames from the inbound mailbox channel instead of
   `FileHandle.standardInput`, and to write responses back over that
   channel instead of fd 1. Because SMAppService launches it directly
   under launchd with `AssociatedBundleIdentifiers=com.rungie.claude-in-safari`,
   TCC attributes its Apple Events (Safari) and PostEvent (`CGEvent`)
   prompts to our bundle. Keeps `.accessory` activation policy so TCC
   consent dialogs can render. Multiplexes per-`mcpUuid` sockets exactly
   as the appex already targets them, ref-counts active shim sessions,
   and tears down when the last shim disconnects (or stays resident per
   the agent lifecycle — whichever the spike shows is cleaner).

   **Agent vs daemon (resolve in spike): use `.agent`.** An
   `SMAppService.agent` runs in the **user session** (can show TCC UI,
   login-item-scoped, user-visible Login Item, one-time "allow in
   background" approval). An `SMAppService.daemon` runs as root pre-login
   — **not** appropriate here, because the worker needs a user session
   for TCC consent UI and Safari scripting. The user-visible Login Item +
   one-time approval is the accepted cost of the DTS-blessed path.

3. **UI mode** — unchanged (Finder/Terminal launch → `NSApplication`).

**IPC.** Reuse `IPCMailbox` / `MailboxClient` verbatim
(verifier-confirmed: `SOCK_STREAM` `AF_UNIX` in the App-Group container,
length-prefixed `MailboxFraming`, 16 MiB max frame, already carries
200–500 KiB screenshots, ~microsecond latency; MCP JSON-RPC is strictly
easier than what it already does). Add a `<mcpUuid>.mcp.sock` naming
convention for the shim↔worker JSON-RPC channel, distinct from the
`<mcpUuid>.sock` the appex writes `tool_responses` to — **or** frame
JSON-RPC inside the existing `MailboxFraming`.

> **Critical sandbox constraint.** The channel **must** be the App-Group
> container socket, **not** an arbitrary `/tmp` path. A socket bridging a
> non-sandboxed terminal process to the sandboxed worker is only
> supported when both ends are same-team and the socket lives in the App
> Group container. The shim (main app binary) and worker (same bundle)
> share `group.com.rungie.claude-in-safari`, so this holds. Do **not**
> introduce any `/tmp` or temporary-exception-path socket.

The appex path is untouched (always launchd/Safari-parented and correctly
attributed; no work needed there).

### 4.3 Why it's App-Store-compliant

- **No private/undocumented symbols** anywhere in the MAS binary.
  SMAppService (`.agent`/`.daemon` registration, the
  `AssociatedBundleIdentifiers` plist key) is fully public, documented,
  and available since macOS 13 (the project's deployment target).
- **Apple DTS explicitly recommends it.** Quinn names SMAppService +
  `AssociatedBundleIdentifiers` as the public-API answer to the TCC
  responsible-process problem: *"If you install it via SMAppService, TCC
  should be able to track responsibility from it to your app"* (Apple DTS
  forum thread 732291).
- **Sandboxed IPC is sanctioned.** Unix-domain sockets **inside the
  App-Group container** are the Apple-DTS-sanctioned sandboxed-IPC
  channel.
- **Entitlements are public + bundle-static.** The Apple Events
  entitlements (`automation.apple-events` +
  `temporary-exception.apple-events` for `com.apple.Safari`) and
  PostEvent access (`CGRequestPostEventAccess`) are public,
  sandbox-compatible, App-Store-acceptable, and bundle-static, so they
  apply unchanged to the worker (same signed bundle).
- Removing the `responsibility_spawnattrs_setdisclaim` `@_silgen_name`
  binding eliminates the exact 2.5.1 violation that was rejected — but
  confirm removal **empirically** (§3, §4.4 step 8).

### 4.4 Steps

1. **MANDATORY ATTRIBUTION SPIKE FIRST (hard blocker — gates the whole
   refactor).** Build a minimal `SMAppService.agent` whose plist sets
   `AssociatedBundleIdentifiers=com.rungie.claude-in-safari`, register it
   from the sandboxed app, and have the agent send one
   `tell application "Safari" to count windows` (Apple Events) **and** one
   `CGRequestPostEventAccess` + `CGEvent` post (PostEvent). Confirm via
   `log stream --predicate 'subsystem=="com.apple.TCC"'` + System Settings
   that **both** the Automation prompt **and** the Accessibility/Post-Event
   grant name "MCP Connector" and persist under
   `com.rungie.claude-in-safari` (NOT iTerm), and that the agent's `ppid`
   is launchd (1). This validates the single remaining load-bearing
   assumption. If SMAppService re-homes only **one** of the two services,
   or neither, **stop** and fall back (see risks).

2. Add a launch-role discriminator in `App.swift` `main()`: if
   `stdinSuggestsMCPMode()` → `runShim()`; the worker is started not by an
   env sentinel but by SMAppService/launchd (its plist points the launchd
   job at this same binary with a worker-mode argument or a distinct
   `ProgramArguments` entry). Else → `runUIMode()`. **Delete** the
   `DisclaimRelaunch.disclaimAndRelaunchIfNeeded()` call.

3. Author the SMAppService agent plist
   (`Contents/Library/LaunchAgents/<name>.plist`) with
   `AssociatedBundleIdentifiers=com.rungie.claude-in-safari` and
   `ProgramArguments` invoking the main binary in worker mode. Wire
   `SMAppService.agent(plistName:).register()` into `runShim()` startup
   (idempotent; check `.status` first), and surface the one-time "allow in
   background" approval through the existing onboarding UI.

4. Implement `runShim()`: generate `mcpUuid`; ensure worker registered +
   running; connect to `<mailboxes>/<mcpUuid>.mcp.sock` with bounded
   retry/backoff (reuse the connect-probe pattern from `reaperSweep`);
   answer/relay MCP `initialize` promptly; run a bidirectional pump (read
   `FileHandle.standardInput.availableData`, forward frames to the worker
   socket; forward worker socket frames to fd 1 via the existing
   serialized write path). On stdin EOF or socket EOF, tear down and
   signal the worker to drop this `mcpUuid` session.

5. Refactor `MCPServer` to read/write over an **injected transport**
   instead of hardcoding `FileHandle.standardInput` / `Darwin.write(1,...)`.
   Introduce a small transport protocol (`readLine`/`writeLine`) with two
   impls: `StdioTransport` (current behavior, used by smoke tests) and
   `MailboxTransport` (worker side). Keeps the existing test suite green
   and isolates the change.

6. Add the `<mcpUuid>.mcp.sock` channel in the App-Group container
   (distinct from the appex-targeted `<mcpUuid>.sock`), or multiplex over
   existing `IPCMailbox` framing. Bind it in the worker, connect from the
   shim. Reuse the reaper to clean stale `.mcp.sock` files and `flock` to
   arbitrate single-worker. **Never** place this socket outside the App
   Group container.

7. Worker lifecycle: ref-count active shim sessions (one per `mcpUuid`).
   Either keep the agent resident (launchd-managed) or tear down on
   last-disconnect — pick whichever the spike shows yields cleaner TCC
   persistence and re-launch behavior. Reuse `UIWindowClaim`-style `flock`
   so concurrent shims coalesce onto one worker.

8. **Empirical private-symbol verification in CI.** After removing
   `DisclaimRelaunch.swift` and the `CSC_DISCLAIMED` sentinel, run
   `nm -u`, `strings`, and `otool -L` on the final Release MAS binary
   **and** the embedded `Extension.appex`, asserting **no**
   `responsibility_spawnattrs_setdisclaim` (and no other known-private
   symbol) appears. Do not infer cleanliness from the source delete alone.

9. Update [`docs/ENTITLEMENTS.md`](ENTITLEMENTS.md) and `CLAUDE.md`:
   document the shim/SMAppService-worker split, that the appex path was
   always correctly attributed, the App-Group-socket sandbox constraint,
   and reference this doc's writeup of the removed disclaim trick. Update
   `app/test/smoke-mcp.sh` to drive the shim (or keep `StdioTransport` for
   a direct-worker smoke mode).

10. Remove `DisclaimRelaunch.swift` and its test(s); remove the
    `CSC_DISCLAIMED` sentinel references.

### 4.5 Risks

- **Spike-gated load-bearing unknown (downgraded but NOT eliminated).**
  No cited source demonstrates SMAppService + `AssociatedBundleIdentifiers`
  re-homing **both** Automation **and** Post-Event for a **sandboxed**
  worker specifically. Apple DTS endorses the mechanism in general; the
  sandboxed-worker, two-services case must pass the step-1 spike. If it
  re-homes Automation but not Post-Event (or vice versa), the click path
  falls back to JS-synthetic (already-handled best-effort), but the clean
  Accessibility row may not appear — accept or escalate per spike result.

- **SMAppService agent UX cost.** A user-visible Login Item + one-time
  "allow in background" approval, and a login-scoped persistent agent —
  heavier/awkward for an on-demand stdio MCP server that should come and
  go with the session. This is the accepted price of the DTS-blessed path;
  mitigate by registering lazily on first MCP launch and documenting the
  Login Item in onboarding.

- **Worker cold-start latency.** First tool call waits for SMAppService
  launch + worker bind + mailbox handshake. The appex cold-launch path
  already tolerates 7–15 s with a 30 s waiter, so the budget exists, but
  the shim **must** answer/proxy MCP `initialize` fast to avoid client
  timeouts. The mouse hot-path 200 ms AE-probe budget is unaffected (runs
  entirely inside the worker).

- **App-Group socket boundary is a HARD constraint, not a nicety.** Any
  socket outside
  `/Library/Group Containers/group.com.rungie.claude-in-safari/` will be
  blocked by the sandbox and rejected by review if exposed via a path
  temporary-exception. Keep the shim↔worker socket strictly inside the
  App Group container.

- **Empirical-symbol-scan dependency.** "Removed all private symbols" is a
  whole-binary property; a transitively-linked flagged symbol could still
  trip 2.5.1 even after the disclaim delete. CI `nm`/`strings`/`otool` on
  the final binary + appex is required, not optional.

- **Review residual.** Even an SMAppService self-relaunch-to-change-
  attribution could draw scrutiny, but this is the path Apple DTS itself
  names, so it is maximally defensible. A pre-submission DTS/forum note is
  still prudent. If reviewers somehow balk, the
  `open(self) + createsNewApplicationInstance` variant is the documented
  fallback with the identical shim↔worker shape.

### 4.6 Effort

**Medium. ~1.5–2.5 weeks.** The expensive parts already exist and are
verifier-confirmed reusable: the App-Group Unix-socket mailbox,
per-`mcpUuid` routing, the reaper, `flock` arbitration, and existing
`NSWorkspace.openApplication` usage. New work vs the original open-based
plan: authoring the `SMAppService.agent` plist + registration/approval UX
(modest), the `MCPServer` transport abstraction, the second App-Group
socket channel, worker session ref-counting, the empirical CI symbol scan,
and the mandatory attribution spike. Risk is concentrated in the
one-to-two-day on-device spike (step 1); if it passes, the rest is
mechanical reuse plus the SMAppService registration plumbing.

---

## 5. Alternatives considered

### 5.1 Stdio shim + `NSWorkspace.openApplication(self, createsNewApplicationInstance: true)` self-relaunch (the ORIGINAL recommendation, now the PRIMARY FALLBACK)

**Summary.** Identical shim↔worker IPC shape, but instead of SMAppService
the shim re-launches the **same** `.app` via `NSWorkspace.openApplication`
with `createsNewApplicationInstance=true` (or `open -n`) so LaunchServices
re-parents the worker under launchd. No Login Item, no background-approval
UX, comes and goes with the session — a better lifecycle fit for an
on-demand stdio server.

**Why not chosen (demoted to fallback).** Adversarial verification
downgraded its core attribution claim to **uncertain**: no cited source
demonstrates that a **sandboxed** app re-launched via `open(self)`
becomes its own TCC responsible process. Every confirming example
(Qt Creator, iTerm, Chromium, Ghostty) is a **non-sandboxed** launcher,
and `open` confers self-responsibility only as an **observed
side-effect**, whereas SMAppService confers it **by construction** and is
the path Apple DTS names. Two verifiers also flagged the **dedup trap**:
`open` against your own already-running bundle activates the existing
instance unless forced with `createsNewApplicationInstance` / `open -n`,
and it's unverified whether the sandbox permits forcing a second instance
of the same sandboxed bundle.

**Keep as the primary fallback.** If the SMAppService spike reveals the
Login-Item UX is unacceptable, run the open-variant spike (same step-1
checks) — its lighter lifecycle is genuinely preferable **if** its
attribution holds on-device.

### 5.2 Keep disclaim for direct-download only; build the compliant path for MAS only (two code paths)

**Summary.** Compile the private
`responsibility_spawnattrs_setdisclaim` re-exec into the notarized
direct-download build (notarization tolerates private symbols) and `#if`
it out for the MAS target, which uses the shim/worker path.

**Why not chosen.** You must build the compliant path for MAS regardless,
so it buys little. It leaves two divergent permission code paths to
maintain and test, keeps a latent fragility (the private symbol can break
on a future macOS, exactly as `DisclaimRelaunch.swift`'s own header
warned), and risks bit-rot. Since the recommended public path works for
the terminal-child case in **both** channels, prefer using it everywhere
and deleting disclaim entirely.

### 5.3 Do nothing about attribution; accept the terminal-named prompt

**Summary.** Remove disclaim, keep the single-binary stdio server. The
binary already has a stable bundle id (`com.rungie.claude-in-safari`) and
the Apple Events entitlements, so once granted the grant persists by
bundle id. The first prompt would read "iTerm wants to control Safari".

**Why not chosen.** Fast App-Store unblock (zero re-architecture) but does
**not** meet the stated goal: the app never appears cleanly under its own
name in Privacy → Automation / Accessibility for the stdio path; the grant
rows up under the terminal. Exactly the symptom the project flagged.
**This is precisely the current state** after the disclaim removal — i.e.
it is the documented interim while the recommended path (§4) is built.

### 5.4 Move all privileged work into the Safari appex (native-messaging path)

**Summary.** Have `SafariWebExtensionHandler` itself send Apple Events and
post `CGEvent`s, so work is credited to the appex bundle id (Safari /
launchd-launched, never a terminal child).

**Why not chosen.** The appex is **already** correctly attributed and
needs no change. But the appex is short-lived / per-request (the wrong
lifecycle for a persistent server), splits permission state across two
bundle ids (worsening the known appex-TCC-checkbox confusion), and
crucially does **nothing** for the stdio MCP server — which is the only
thing with the terminal-child problem. Relocating the server into it is
the wrong move.

---

## 6. Status & next steps

- **Current state (as of 2026-06-02):** `DisclaimRelaunch` is removed.
  The stdio MCP server runs **non-disclaimed**. TCC works and tools
  function, but the stdio path's first consent prompt and grant are
  attributed to the launching terminal, not to
  `com.rungie.claude-in-safari` (the §3 user-visible consequence, which is
  also alternative §5.3). The appex path is unaffected and correctly
  attributed.

- **Chosen replacement:** §4 — SMAppService-registered launchd worker +
  thin stdio shim over the App-Group mailbox. Status: **PROPOSED /
  approved-for-research, not yet implemented.**

- **Immediate gating action:** run the **mandatory attribution spike**
  (§4.4 step 1). It is a hard blocker: it confirms — or refutes — the one
  load-bearing claim no public source settles, namely that SMAppService +
  `AssociatedBundleIdentifiers` re-homes **both** Automation **and**
  Post-Event to our bundle for a **sandboxed** worker. If the spike
  passes, the rest of §4 is mechanical reuse. If it fails partially or
  fully, fall back to the open-variant spike (§5.1) or escalate.

- **Do not forget at the end:** the empirical CI symbol scan (§3, §4.4
  step 8) on the final Release MAS binary **and** the embedded
  `Extension.appex`.
