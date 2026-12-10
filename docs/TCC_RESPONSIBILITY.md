# TCC Responsible-Process Attribution for the stdio MCP Server

This document records a piece of institutional knowledge that no longer
exists in the codebase: the `responsibility_spawnattrs_setdisclaim`
("disclaim") re-exec trick that 'MCP Connector' used to clean up TCC
permission attribution for its terminal-launched stdio MCP server. The
trick was **removed** because it relies on a non-public Apple symbol and
that got the app rejected from the Mac App Store under Guideline 2.5.1.

The disclaim mechanism is documented here in full for posterity, along
with **why** it was removed, the **App-Store-compliant replacement that
has been chosen and BUILT** (status: IMPLEMENTED on
`feat/smappservice-worker`; the load-bearing attribution spike has
passed on-device — see §4 and §6), the alternatives that were weighed
against it, and the on-device validation gate that remains before
release sign-off.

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
on `DisclaimRelaunch`. The `CSC_DISCLAIMED` sentinel, its single test, and
the `DisclaimRelaunch.swift` file have all been removed — a repo-wide grep
finds the symbol names only in this posterity document.

**Added verification check (do not skip).** After removal, confirm
**empirically** — via `nm -u` / `strings` / `otool -L` on the **final
Release MAS binary** *and* the **embedded `Extension.appex`** — that no
`responsibility_spawnattrs_setdisclaim` (or other known-private) symbol
remains. Do **not** infer whole-binary cleanliness from the source delete
alone; a transitively-linked flagged symbol could still trip 2.5.1.

---

## 4. Compliant replacement (BUILT — implemented on `feat/smappservice-worker`)

**Status:** IMPLEMENTED. The mandatory on-device attribution spike
(step 1 below) has **passed** — `spike/tcc-attribution` proved that
`SMAppService.agent` + `AssociatedBundleIdentifiers=com.rungie.claude-in-safari`
re-homes **both** Apple Events **and** Post-Event TCC attribution to our
bundle for a sandboxed launchd worker (`ppid==1`). The full refactor
(shim + **demand-launched** multiplex worker + transport seam + symbol scan) is
landed in the working tree. The worker is **MachServices demand-launched**
and **idle-exits** (NOT a resident `KeepAlive` agent — see §4.2 and the
lifecycle note below). The only remaining gate is the non-hermetic on-device
end-to-end validation in [`MANUAL_SMOKE.md`](MANUAL_SMOKE.md) §21
(demand-launch + idle-exit/re-activation + grant-persists-across-re-launch),
required for release sign-off.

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
   consent dialogs can render. **As built:** the worker is **demand-launched
   via MachServices and idle-exits** — NOT resident. The plist sets
   `RunAtLoad=false` / `KeepAlive=false` and declares a `MachServices` entry
   (`group.com.rungie.claude-in-safari.worker.xpc` — the app-group prefix is
   REQUIRED so the sandboxed shim may `bootstrap_look_up` it with no extra
   entitlement; a bare `com.rungie.…` name is silently lookup-denied and the
   worker never demand-launches; the LaunchAgent `Label` stays
   `com.rungie.claude-in-safari.worker`); launchd arms that Mach port at
   load and spawns the worker on the shim's first XPC `wake` message
   (`WorkerXPCListener` vends it; `MCPShim.sendWorkerWakeup` triggers it). XPC
   carries ONLY the wakeup/ready signal — no JSON-RPC. Once awake the worker
   **self-binds** the in-container rendezvous (`worker.accept.sock`) and
   multiplexes per-`mcpUuid` sessions — one accept loop on that single
   well-known socket, and one per-session quartet (`IPCMailbox` on
   `<mcpUuid>.sock`, an `MCPSocketListener` on `<mcpUuid>.mcp.sock`, a
   `ToolDispatcher` keyed on that same `mcpUuid`, and an `MCPServer` over a
   `MailboxTransport`) built per shim session. Transient accept failures
   (including fd/memory pressure) retain the listener and retry with 100 ms
   exponential backoff capped at 1 s; errno-bearing error logs are limited
   to one per 5 s. An explicit stop clears XPC readiness before closing.
   An unexpectedly closed/invalid listener also clears readiness, then exits
   non-zero for launchd recovery on the next wake. This drops live sessions
   rather than attempting an in-process rebind over suspect fd lifecycle
   state; resource-pressure errors do not trigger that recovery path. The
   worker process also hosts the SwiftUI window, so this fatal exit closes any
   open connector window too (deliberate), and launchd's default
   `ThrottleInterval` (10 s) after a non-zero exit can delay the relaunch by up
   to ~10 s; the shim's bounded not-accepting retry covers that.
   After its **last** session drops, the worker **idle-exits** (`exit(0)`, ~5 s grace via
   `WorkerSessionManager`; gated on a `mayIdleExit` predicate so it never
   exits while a connector UI window is open — the timer re-arms when the
   window closes; the exit decision latches a `shuttingDown` flag under the
   session lock so no session can be admitted once it is made — see §7) so
   launchd reclaims it; the next XPC wakeup
   demand-relaunches a fresh process that re-binds the rendezvous. Grant
   persistence does NOT depend on residency: a re-launched worker carries the
   same `AssociatedBundleIdentifiers`, so prior Apple-Events / Post-Event TCC
   grants apply unchanged (this supersedes the earlier resident-`KeepAlive`
   plan and its "resident-grant-persistence" gate). The earlier
   socket-activation (`Sockets`/`SockPathName`) idea was rejected — the
   App-Group socket path is per-user and the plist is signed read-only inside
   the bundle, so a baked `SockPathName` is unshippable; `MachServices` (a
   path-free Mach service name) is Apple-DTS's documented on-demand mechanism
   for SMAppService agents and is what this build uses.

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
length-prefixed `MailboxFraming` carrying the fragment layer, so no message
size limit, ~microsecond latency per frame; MCP JSON-RPC is strictly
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

> **Build status (all IMPLEMENTED on `feat/smappservice-worker`):**
> steps 1–10 are landed in the working tree. Step 1 (spike) passed
> on-device. Steps 2–7 are the shim + **demand-launched** multiplex worker
> (MachServices wakeup + idle-exit) + transport seam + per-session quartet +
> reaper split. Step 8's
> `app/scripts/verify-no-private-symbols.sh` exists and is wired into
> `build-and-install.sh` + a CI note. Step 9 (`ENTITLEMENTS.md`,
> `CLAUDE.md`, `app/README.md`, `smoke-mcp.sh`) and step 10 (no
> `DisclaimRelaunch.swift` / `CSC_DISCLAIMED` anywhere — verified by
> grep) are done. The remaining gate is the non-hermetic on-device
> validation in [`MANUAL_SMOKE.md`](MANUAL_SMOKE.md).

1. **MANDATORY ATTRIBUTION SPIKE — DONE, PASSED.** (Branch
   `spike/tcc-attribution`: `SpikeAttribution.swift`,
   `com.rungie.claude-in-safari.spike-worker.plist`,
   `run-spike-attribution.sh`.) Built a minimal `SMAppService.agent` whose plist sets
   `AssociatedBundleIdentifiers=com.rungie.claude-in-safari`, register it
   from the sandboxed app, and have the agent send one
   `tell application "Safari" to count windows` (Apple Events) **and** one
   `CGRequestPostEventAccess` + `CGEvent` post (PostEvent). Confirm via
   `log stream --predicate 'subsystem=="com.apple.TCC"'` + System Settings
   that **both** the Automation prompt **and** the Accessibility/Post-Event
   grant name "MCP Connector" and persist under
   `com.rungie.claude-in-safari` (NOT iTerm), and that the agent's `ppid`
   is launchd (1). **RESULT: PASSED** — both services re-homed to our
   bundle for the sandboxed worker; `ppid==1` confirmed. The single
   remaining load-bearing assumption is validated, so the full refactor
   below was built.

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
   **As built:** demand-launch via `MachServices` (`RunAtLoad=false` /
   `KeepAlive=false`) + **idle-exit** after the last session drops (~5 s
   grace; held off while a connector UI window is open via the `mayIdleExit`
   predicate), with launchd re-launching on the next XPC wakeup. This replaced
   the resident-`KeepAlive` shape: grant persistence is bundle-attributed,
   not residency-dependent, so a re-launched worker keeps prior grants, and
   idle-exit avoids a permanently-resident login agent for an on-demand stdio
   server. The shim hardens the narrow idle-exit/mid-handshake race with a
   deadline-bounded XPC-wakeup-then-handshake retry with exponential back-off
   (`MCPShim.driveHandshake`).
   Reuse `UIWindowClaim`-style `flock` so concurrent shims coalesce onto one
   demand-launched worker.

   **Startup order (`runWorkerMode`):** the worker serves first and reaps
   second. It binds `worker.accept.sock`, resumes the XPC wakeup listener, and
   only then hands the bulk socket/lock sweep (`reaperSweep`) to a utility-QoS
   queue (`WorkerStartup.serveThenSweep`), so a cold launch accepts sessions
   immediately however many orphans have accumulated (66k stale files once took
   ~21 s, long enough to time out the first shim). Nothing has to precede the
   bind: `MCPSocketListenerBringup.bind` replaces a stale `worker.accept.sock`
   itself under the rendezvous flock, and a live prior worker makes the bind
   fail instead. Only the two-unlink legacy `mailbox.sock` removal stays
   synchronous. The concurrent sweep (`ReaperStrategy.lockOnly`) is safe beside
   live sessions because it **never connect-probes** (a probe could be accepted
   as a live `<uuid>.mcp.sock` listener's one relay connection, which then reads
   EOF and tears the real session down) and decides ownership with the sidecar
   flock alone. Every live socket owner (`IPCMailbox`, `MCPSocketListener`)
   takes `<sock>.lock` before it creates the socket and holds it until after it
   has unlinked it, so the sweep: lstats the socket; takes the sidecar lock with
   `SocketLockFile.openLocked(createIfMissing: false)` (flock `LOCK_EX|LOCK_NB`
   plus the inode-identity re-check); a contended lock means a live owner and
   the entry is skipped; holding the lock it re-lstats and unlinks the socket
   (a socket an owner recreated after the first lstat is covered, because that
   owner holds the lock), then applies the five-minute sidecar age rule and
   releases. A socket with no sidecar is skipped: nothing proves it has no
   owner, and creating a sidecar would make a starting owner see a contended
   lock. Owners create the sidecar before the socket and only remove it with
   the socket already gone, so this state is not produced in practice. A
   starting owner that races the few syscalls the sweep holds the lock for sees
   a contended lock and its `{mcpUuid}` request is refused
   (`{"ready": false, "reason": "mailbox_unavailable"}` or
   `channel_unavailable`); the shim retries. The sweep also never touches `worker.accept.sock`
   (`workerStartupSweepFilter`). The synchronous MCP-server-mode reaper keeps
   the probe-then-lock strategy, which is safe only because it runs before that
   process creates its own sockets. It logs one summary line (listed, scanned,
   sockets/locks removed, skipped by reason, duration).

   **Idle-exit versus session admission.** The idle timer decides to exit and
   `handleAcceptConnection` admits a session under the same `sessionsLock`. When
   the timer fires it re-checks `sessions.isEmpty` and latches a one-way
   `shuttingDown` flag in one critical section; session admission checks the
   flag and inserts in one critical section. A session therefore either is in
   the map when the decision is made (no exit) or is refused afterwards, however
   long `onIdleExit` blocks cancelling the sweep (`SweepControl`, after the
   in-flight entry; the next launch continues the sweep). A refused session gets
   `{"ready": false, "reason": "shutting_down"}` on its accept connection
   (before binding anything if the latch is already set, or after tearing the
   freshly built quartet down if the latch was set during construction). The
   worker never closes a handshake without a reply: the shim reads silent
   closes as a pre-fragment worker (`docs/PROTOCOL.md` "Versions").

   **Shutdown stops advertising readiness.** The same commit that latches
   `shuttingDown` also calls `stopAcceptLoop()` (before `onIdleExit` can block),
   and `isAcceptListenerBound` is false once the latch is set. So while the
   worker is parked cancelling the sweep, its XPC `wake` replies `ready ==
   false` (the shim classifies `.repliedUnbound`) and the rendezvous socket is
   closed and unlinked, so a racing connect fails fast (ENOENT/ECONNREFUSED)
   instead of handshaking into EOF. The stop goes through the explicit stop
   token, so the accept loop ends as a requested stop, never the fatal
   "unexpected end" exit, and admission atomicity is unchanged (the latch is
   still the gate).

   **Shim retry.** `MCPShim` treats a pre-`{ready}` refusal (a non-ready
   reply, a reset, a single EOF from a worker that exited mid-handshake, or
   the sweep briefly holding a reused uuid's sidecar flock so the bind
   reports `addressInUse`) as transient. A raw unfragmented reply means the
   worker is an older build: the shim stops at once with the "older version"
   error. Silent closes are transient too until 8 s
   (`MCPShim.silentCloseOutdatedAfter`, the worker's 5 s idle grace + 3 s)
   have passed since the first silent close of an unbroken run (any other
   outcome restarts the run); a silent close after that is an older worker
   that is not idle-exiting, and gets the same error (`MCPShim.SilentCloseRun`,
   §7 "Timing"). Otherwise it re-sends the XPC wakeup
   (launchd relaunches the exited worker) and repeats the handshake. The retry
   is bounded by the shared 50 s call deadline, not by an attempt count:
   `MCPShim.driveHandshake` pauses 100 ms after the first refusal, doubling to a
   1 s cap (`transientBackoffMicros`, capped to the time left), and gives up when
   under 1 s remains (or after the `handshakeMaxIterations` = 64 spin guard) with
   the transient "retry" error. The clock and sleeper are injected, so the tests
   run the whole sequence with recorded sleeps.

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

- **Current state:** `DisclaimRelaunch` is removed AND the §4 compliant
  replacement is **BUILT** on `feat/smappservice-worker`. The
  terminal-spawned binary is now a thin **shim** (owns stdin/stdout
  JSON-RPC, does zero TCC-protected work, answers `initialize` locally),
  and all Apple Events + `CGEvent` work runs in a **demand-launched
  SMAppService launchd worker** (`com.rungie.claude-in-safari.worker`,
  `AssociatedBundleIdentifiers=com.rungie.claude-in-safari`,
  `RunAtLoad=false` / `KeepAlive=false`, MachServices
  `group.com.rungie.claude-in-safari.worker.xpc` — app-group-prefixed so the
  sandboxed shim may look it up with no extra entitlement) that multiplexes
  per-`mcpUuid`
  sessions over the App-Group Unix-domain socket mailbox and **idle-exits**
  ~5 s after its last session drops (deferred while a connector UI window is
  open). launchd re-launches it on the next
  shim XPC wakeup; grants persist across re-launch (bundle-attributed). The
  appex path is unchanged and was always correctly attributed.

- **Chosen replacement:** §4 — SMAppService-registered launchd worker +
  thin stdio shim over the App-Group mailbox, **MachServices demand-launch +
  idle-exit** (NOT resident). Status: **IMPLEMENTED.**
  Files: `App.swift` (4-way launch discriminator: `--mcp-stdio` /
  `--worker` / shim / UI; resumes the worker's `WorkerXPCListener` before
  `NSApp.run()`), `MCPShim.swift` (XPC wakeup + bounded handshake retry),
  `WorkerXPCListener.swift` (the MachServices wakeup seam / `WorkerWakeProtocol`),
  `WorkerService.swift` (`machServiceName` constant + idempotent
  registration — `.enabled` is a no-op, no plist migration) +
  `com.rungie.claude-in-safari.worker.plist` (RunAtLoad/KeepAlive false,
  MachServices), `WorkerSessionManager.swift` (per-session quartet + idle-exit),
  `MCPTransport.swift` (`StdioTransport` / `MailboxTransport`),
  `app/Shared/MCPSocketChannel.swift`, plus the background-helper
  onboarding surface in `UI/{AppState,PermissionsView,StatusView}.swift`
  (SMAppService `.status` read off the main thread, §41 UI-hang fix).

- **Attribution spike:** **PASSED** (on the throwaway branch once named
  `spike/tcc-attribution`). SMAppService + `AssociatedBundleIdentifiers`
  re-homes **both** Automation **and** Post-Event to our bundle for the
  sandboxed worker (`ppid==1`).

  > **Note on the spike branch:** `spike/tcc-attribution` was a **deleted
  > throwaway** branch (recoverable via `git reflog` if needed); it no longer
  > exists in `git branch -a`. It proved attribution under `RunAtLoad=true`, but
  > did **NOT** cover (a) the MachServices **demand-launch** path or (b)
  > `register()`-on-`.enabled` **approval persistence**. Both gaps are now closed
  > by the post-sleep self-heal work (§7) and its on-device probe (macOS 26,
  > 2026-06-04). Wherever this doc cites `spike/tcc-attribution` as proof, read it
  > as "the original attribution spike," not a live branch.

- **Empirical symbol scan:** `app/scripts/verify-no-private-symbols.sh`
  (`nm -u` / `strings` / `otool -L` on the final Release `.app` binary
  **and** the embedded `Extension.appex`) is built and wired into
  `build-and-install.sh` + CI.

- **Remaining gate (release sign-off, NOT CI):** the non-hermetic
  on-device end-to-end validation in [`MANUAL_SMOKE.md`](MANUAL_SMOKE.md) §21
  — register + approve the Login Item, drive a real `tools/call` through
  shim → worker → appex and confirm the prompt attributes to "MCP
  Connector" (task #37 re-run through the XPC demand-launch path), run two
  concurrent shims with distinct `mcpUuid`s, confirm the worker **idle-exits**
  ~5 s after the last session (with the connector UI window closed — an open
  window holds off idle-exit) and **re-activates** on the next connect with
  the TCC grant **persisting across the re-launch** (task #40 superseded —
  persistence is bundle-attributed, not residency-dependent). If a re-launched
  worker re-prompts, the bundle-stable-grant assumption is broken — escalate
  (it invalidates the demand-launch model).

  There is intentionally NO upgrade/plist-migration step.
  `WorkerService.ensureRegistered()` treats `.enabled` as a **steady-state
  no-op** rather than speculatively re-registering on every shim startup: this
  is a single-installer, pre-App-Store tool with no fleet of old resident-plist
  installs to migrate, and an unconditional `register()` on an already-`.enabled`
  job does NOT re-submit the launchd job (it just succeeds / no-ops), so it would
  be pure churn on the happy path.

  > **Corrected (2026-06-04):** an earlier version of this note (and the matching
  > comment in `WorkerService.swift`) claimed that "re-registering a Login Item
  > DROPS its Allow-in-Background approval, bouncing the agent back to
  > `.requiresApproval`." **That claim is FALSE.** Verified on-device (macOS 26,
  > isolated probe): `unregister()` followed by `register()` on an approved agent
  > returns straight to `.enabled` with **no new approval prompt** — approval is
  > **preserved**. That approval-preserving `unregister()`+`register()` is the
  > self-heal for the post-sleep enabled-but-unloaded wedge described in §7
  > below; it is run **only** from the shim on a confirmed wedge, never on the
  > steady-state `.enabled` path.

---

## 7. The post-sleep "enabled-but-unloaded" wedge and its self-heal

**Symptom (confirmed bug).** After a laptop sleep / standby cycle with a live
MCP session, the SMAppService worker's launchd job is **unloaded** — its
registered Mach port (`group.com.rungie.claude-in-safari.worker.xpc`)
disappears — while Background-Task-Management still reports
`SMAppService.status == .enabled`. On the next request the shim's XPC `wake`
fails `bootstrap_look_up` ("error 3: No such process"), so launchd never
demand-launches the worker, `worker.accept.sock` never binds, the shim burns
its accept backoff, and the MCP client (which has already timed out) sees the
late error write EPIPE (errno 32). Because `WorkerService.ensureRegistered()`
reads `.enabled` and no-ops, it **never re-submits the absent job** — so a
transient unload becomes a multi-hour outage that previously cleared only when
the user manually toggled Login Items "Allow in Background" (which makes `smd`
re-submit the job).

**Root cause.** `.status` **lies** `.enabled` while the launchd job is gone, so
status alone cannot detect the wedge, and the steady-state `.enabled` no-op is
right for the happy path but never recovers the unloaded case.

**The self-heal (`WorkerService.healWedgedJob`).** When the shim detects the
wedge it performs the programmatic equivalent of the manual Login-Items toggle:
`unregister()` then `register()`, forcing `smd` to re-submit the absent job and
re-arm the Mach port. Verified safe + effective on-device (macOS 26,
2026-06-04, isolated probe):

- `register()` on an already-`.enabled` agent is **idempotent** (it succeeds; it
  does **not** throw `kSMErrorAlreadyRegistered`).
- `unregister()`+`register()` on an approved agent returns straight to
  `.enabled` with **no user prompt** — **approval is preserved**.
- After a `launchctl bootout` (status still `.enabled`, port gone), the
  `unregister()`+`register()` **re-arms** the Mach port and a subsequent XPC
  wake demand-launches the worker (`ppid==1`).

**Detection (`MCPShim.ensureRelayConnected`).** Each XPC `wake` is classified
into a `WakeOutcome`, and the reply's `ready` (rendezvous-bound) flag is part of
that classification. Only a wake that leaves the launchd job's existence in doubt
leads to a heal:

| Wake outcome | Meaning | Accept window | On accept miss |
|---|---|---|---|
| `.invalidated` (+ `.status == .enabled`) | Mach port gone: the real enabled-but-unloaded wedge | none — heal immediately | heal, re-wake, post-heal window |
| `.timedOut` | no reply within 5 s: inconclusive | ~15 s generous (covers the 7–15 s cold launch) | heal if `.status == .enabled` |
| `.replied` (`ready == true`) | worker alive, rendezvous reported bound | ~5 s | **no heal** — re-wake (bounded), then "running but not accepting" |
| `.repliedUnbound` (`ready == false`) | worker alive, accept loop down | ~3 s, ~1 s back-off before re-wake | **no heal** — re-wake (bounded), then "running but not accepting" |

A worker that answered the wake proves the launchd job is loaded and the Mach
port armed, so an `unregister()`+`register()` re-submit cannot help; the worker
exits when its accept loop dies and launchd relaunches it on the next wake. The
shim gives up on a live worker after `notAcceptingMaxMisses` (3) accept misses.
Every accept miss logs the last `connect()` errno: `ENOENT` (no socket file),
`ECONNREFUSED` (file present, nothing accepting or backlog full).

**Timing.** One `ensureRelayConnected` call runs under a single 50 s deadline
(`relayConnectBudget`) that is threaded through EVERY stage: each XPC wake reply
wait, every accept window and the relay connect (`MCPShim.connectWithRetry`
stops at the deadline), the accept-handshake `{ready}` receive, the transient
pre-ready-refusal back-offs (100 ms doubling to 1 s), the not-accepting
back-offs, and the heal. A heal only starts if ≥ 24 s remain
(heal probe 5 s + `unregister`/`register` 12 s + settle 0.75 s + re-wake 5 s),
and `healWedgedJob` re-checks that ≥ 12.75 s (`minRemainingToResubmit`) remain
after taking the heal lock and again after its probe, before it will
`unregister()`. Worst cases: invalidated fast wedge ≈ 40 s; `.timedOut` fallback
wedge ≈ 50 s (post-heal window shrinks to what is left); not-accepting ≈ 18 s;
transient pre-ready refusals (worker shutting down, sweep holding a flock) up
to the whole 50 s, ending with the transient "retry" error. An older
(pre-fragment) worker: a raw unfragmented reply ends the call at once with
the "older version" error; silent closes (how an older worker refuses this
build's request) are retried on the same back-off until 8 s
(`silentCloseOutdatedAfter` = the worker's 5 s idle grace + 3 s) have passed
since the first silent close of an unbroken run, so an older worker that
idle-exits within its grace is replaced by launchd's relaunch of this build
and the call succeeds; one that stays gets the "older version" error at the
first silent close at or past 8 s, about 8.5 s after the first on the
100 ms → 1 s back-off (plus each attempt's wake and connect round trips).
Any other attempt outcome (a reply, a refusal in words, an accept miss, a
receive timeout, a wedge-heal handshake) ends the run.
The only overshoot is bounded 0.5 s floors on the final step. All sit under
Claude Code's 60 s MCP tool-call timeout (`MCP_TOOL_TIMEOUT`), so a wedge either
recovers within budget OR emits a within-budget error the client's next request
retries (the **two-request recovery contract**). The wedge-related
client-facing error texts are distinct: "was unloaded … re-submitting"
(transient heal), "Approve … in Login Items" (post-heal approval needed), and
"running but not accepting connections" (live worker, no heal); the "older
version" text above is separate. The long-lived relay reader's `receive()`
is intentionally unbounded.

**Concurrency & safety.**

- The heal holds a `LOCK_EX` flock at `worker.heal.lock` in the App-Group
  container across the entire `unregister()`→`register()`→status-confirm, so
  concurrent shims serialize behind a single re-submit. The wait is **bounded
  by the call deadline** (a `LOCK_EX|LOCK_NB` poll loop, never an unbounded
  blocking `flock`): a cohort queued behind slow heals, or a suspended holder,
  gets `.notAttempted` (transient error, no cooldown) instead of hanging past
  the client timeout. The lock path **hard-gates** on the App-Group container
  (nil ⇒ refuse, never a `$TMPDIR` fallback — mirrors the worker's gate).
- A loser decides "a winner already healed" from real evidence, never from a
  probe timeout. The winner writes a **heal record** into the lock file after
  each *effective* `unregister()`+`register()` (`register()` returned without
  error and the post-heal status is `.enabled`; an ineffective heal publishes
  nothing, so it cannot defer other shims): exactly 41 ASCII bytes, a 20-digit
  generation, a space, and 20-digit epoch milliseconds of completion (the write
  `ftruncate`s to that length, then `pwrite`s, so no trailing junk survives).
  Every read goes through ONE bounded, strict decoder; empty or absent means
  generation 0, and anything else that is not a well-formed record (short,
  trailing junk, oversized, non-digit, overflow, non-regular file) is
  *malformed* and counts as **no evidence** — it never causes a skip, and the
  next completed heal rewrites it cleanly. The lock-free baseline read takes a
  non-blocking `LOCK_SH` on the file (no `O_CREAT`, `O_NOFOLLOW`, regular
  files only): while a writer holds `LOCK_EX` it reports *unavailable* (no
  generation), so it can never see the writer's truncate-then-write
  intermediate image as a bogus generation advance.
- The shim snapshots the generation (`WorkerService.healGenerationBaseline`)
  **before its first XPC wake / wedge detection** in `ensureRelayConnected` and
  passes it into `healWedgedJob`, so a heal published at any point since the
  shim started detecting (even one whose winner still holds the lock through
  its 750 ms settle) is seen as an advance. Under the lock a caller skips its
  re-submit if the generation differs from that baseline, if the last completed
  heal is younger than `healRecentWindow` (20 s: the 7–15 s documented
  cold-launch ceiling of ≈15 s plus one 5 s wake of slack, so a heal whose
  worker is still launching is not unregistered again), or if its probe got a
  worker reply (`.replied` / `.repliedUnbound`). A record stamped in the future
  (wall clock moved back) is ignored for both the generation and the recency
  test. A `.timedOut` probe with no such evidence
  is inconclusive (in the hung-lookup wedge nothing replies) and the caller
  heals.
- A shim process heals at most once per 60 s (`healCooldown`). A long-lived MCP
  client keeps one shim for its whole session, so there is no permanent
  per-process latch: after the cooldown a persisting wedge is healed again.
- The heal path **never** opens System Settings, even on a post-heal
  `.requiresApproval` — the actionable "Approve in Login Items" text is surfaced
  by the shim's client-facing JSON-RPC error instead, and any shim-path
  `openSystemSettingsLoginItems()` is flock+timestamp rate-limited so a cohort
  of shims opens at most one window.
- The shim does **no** TCC-protected work in the heal — it is pure SMAppService
  bookkeeping + an XPC wakeup. No private symbol is introduced; the MachService
  name, plist, `AssociatedBundleIdentifiers`, and entitlements are unchanged
  (the heal re-submits the *same* on-disk plist).

**Merge gate.** The on-device sleep-wedge repro (inject an unload via
`launchctl bootout`, and at least once via a real clamshell sleep with a live
session; confirm the shim auto-recovers without a manual toggle and no second
"Allow in Background" prompt appears) is the human merge gate and is not part of
CI.
