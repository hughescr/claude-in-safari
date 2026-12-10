import Foundation
import Darwin
import notify
import os.log
import AppKit
import SwiftUI

/// Process entry point.
///
/// The same executable serves two roles:
///
/// 1. **MCP-server mode (stdio):** When Claude Code spawns us with
///    `claude mcp add ... ClaudeSafariConnector`, our stdin is wired to
///    the parent process. `stdinSuggestsMCPMode()` detects this. We then
///    run the JSON-RPC server on stdin/stdout while running the AppKit event
///    loop on the main thread so deep-link URLs (e.g. from the toolbar button)
///    can raise the UI window in-process.
///
/// 2. **UI mode:** When the user opens the .app from /Applications or via
///    the Finder, stdin is /dev/null (a character device), and from a
///    Terminal it's a TTY. In neither case is stdin a pipe or socket, so
///    we fall through to NSApplication that hosts the SwiftUI scaffold.
///
/// We deliberately use the lower-level `@main` on a struct (rather than
/// SwiftUI's `App` protocol) because SwiftUI's main can't easily branch on
/// "are we a daemon?" semantics. UI mode hands off to `NSApplicationMain`
/// after the branch.
///
/// The earlier `isatty(0) == 0` heuristic misclassified Finder
/// double-clicks (stdin = /dev/null) as MCP mode, which silently
/// suppressed the UI. Detecting a pipe or socket explicitly via `fstat` is
/// the correct discriminator: only a parent process's spawn gives us a
/// FIFO or Unix socket on stdin.
@main
struct ClaudeSafariConnectorApp {
    /// Process-lifetime retain for the worker's MachServices wakeup listener
    /// (WorkerXPCListener). Held statically so the NSXPCListener and its Mach
    /// service survive for as long as the worker runs; dropping it would tear
    /// down the demand-launch service and break the next re-launch wakeup. Only
    /// set in `runWorkerMode()`.
    static var retainedWorkerXPCListener: WorkerXPCListener?

    static func main() {
        // Suppress SIGPIPE process-wide. All four roles write to sockets or
        // fd 1; without this the kernel delivers SIGPIPE (default: terminate)
        // before write(2) returns EPIPE, killing the process before any per-fd
        // or per-session error handling can run. SO_NOSIGPIPE on individual
        // socket fds is belt-and-braces for sockets created in
        // MCPSocketChannel.swift and IPCMailbox.swift; signal(SIG_IGN) covers
        // all fds (including fd 1 on the shim) and any future paths.
        signal(SIGPIPE, SIG_IGN)

        // Four roles in one binary (docs/TCC_RESPONSIBILITY.md §4, plan §8).
        // Arg checks come BEFORE stdin sniffing: a launchd-spawned worker must
        // never misroute by stdin shape (mirrors the spike's --worker-first
        // ordering).
        let args = CommandLine.arguments
        if args.contains("--mcp-stdio") {
            // Hermetic smoke-test / direct-stdio seam: a single MCP session
            // served over real stdin/stdout, no shim, no launchd, no worker.
            runDirectStdioMCP()
            return
        }
        if args.contains(WorkerService.workerArg) {
            // launchd demand-spawned worker (ppid == 1). Does ALL the
            // TCC-protected work; attribution re-homes to our bundle.
            runWorkerMode()
            return
        }
        if stdinSuggestsMCPMode() {
            // Terminal/node child: the stdio shim. Owns fds 0/1/2, relays MCP
            // JSON-RPC to the demand-launched worker, does ZERO TCC-protected work.
            runShim()
            return
        }
        // Finder / Terminal launch with no pipe → the SwiftUI UI.
        runUIMode()
    }

    /// Returns true iff stdin looks like a parent-process pipe, indicating
    /// MCP-server mode should be activated.
    ///
    /// Two fd types are recognised:
    /// - `S_IFIFO` — anonymous or named pipe; used when a shell pipes into
    ///   us (e.g. the `smoke-mcp.sh` integration test, or `echo | app`).
    /// - `S_IFSOCK` — Unix-domain socket; used when a Node.js/libuv parent
    ///   spawns us with `stdio: 'pipe'`. libuv calls `socketpair(AF_UNIX,
    ///   SOCK_STREAM)` rather than `pipe(2)`, so the child's stdin fd is a
    ///   socket, not a FIFO. Claude Code is a Node.js application and
    ///   triggers this path.
    ///
    /// Finder launches (stdin = /dev/null, `S_IFCHR`) and Terminal launches
    /// (stdin = a TTY, `isatty` returns true) both return false, letting the
    /// process fall through to UI mode.
    ///
    /// The `fd` parameter defaults to `STDIN_FILENO`; tests may pass a
    /// controlled fd (from `Darwin.pipe()` or `Darwin.socketpair()`) to
    /// exercise each branch without touching the real stdin.
    internal static func stdinSuggestsMCPMode(fd: Int32 = STDIN_FILENO) -> Bool {
        var st = stat()
        guard fstat(fd, &st) == 0 else { return false }
        let fileType = st.st_mode & S_IFMT
        // S_IFIFO: shell pipe / named pipe.
        // S_IFSOCK: libuv socketpair — Node.js parents (including Claude Code)
        //           use socketpair(AF_UNIX, SOCK_STREAM) for stdio: 'pipe'.
        return fileType == S_IFIFO || fileType == S_IFSOCK
    }

    // MARK: - Direct stdio MCP mode (hermetic smoke seam)

    /// Single-session MCP server over real stdin/stdout (the `--mcp-stdio`
    /// seam, plan §8). This is the OLD `runMCPServerMode()` body, unchanged
    /// except for the rename: it builds one `IPCMailbox(<mcpUuid>.sock)`, one
    /// `ToolDispatcher`, and one `MCPServer(transport: StdioTransport())`, and
    /// owns the whole process — so it KEEPS the `cleanupNow()` + `exit(1)`
    /// on-stdout-fault behavior (`MCPServer.onWriteFault` left nil). Used by
    /// `app/test/smoke-mcp.sh`; the production terminal path is `runShim()`.
    private static func runDirectStdioMCP() {
        // Use .accessory (no Dock icon, no app-switcher entry) rather than
        // .prohibited for the MCP-server process. .prohibited prevents the
        // process from creating any windows or being activated, which means
        // tccd has no UI session to host the Apple Events / Automation consent
        // prompt — it silently denies with AEEvent error -600 and the entry
        // never appears in System Settings → Privacy & Security → Automation.
        // .accessory keeps the process headless while preserving the ability
        // to display NSAlerts and system-mediated TCC dialogs (the standard
        // pattern for status-bar / agent apps). The UI-mode path (runUIMode)
        // sets .regular via NSApplication.shared; neither path interferes with
        // the other.
        NSApplication.shared.setActivationPolicy(.accessory)

        let logger = Logger(subsystem: "com.rungie.claude-in-safari", category: "Main")
        logger.info("Starting in MCP-server mode")

        // No explicit TCC priming. The natural-trigger pattern means tccd
        // will display its consent prompt the first time a tool actually
        // sends an Apple Event to Safari (e.g. `resize_window`). Earlier
        // versions called `AEDeterminePermissionToAutomateTarget` here as
        // a priming step, but that API has unresolved hang bugs and
        // returned `procNotFound` (-600) before tccd was ever consulted
        // in the sandboxed configuration. See `docs/ENTITLEMENTS.md`.

        let registry: ToolRegistry
        do {
            registry = try ToolRegistry()
        } catch {
            logger.error("Failed to load ToolRegistry: \(String(describing: error), privacy: .public)")
            FileHandle.standardError.write(
                Data("Fatal: \(error)\n".utf8)
            )
            exit(1)
        }

        // ── Step 1: Ensure <App Group>/mailboxes/ exists ──────────────────────
        let mailboxesDir: URL?
        if let dir = MailboxLocation.mailboxesDir(appGroupId: AppConstants.appGroupId) {
            do {
                try FileManager.default.createDirectory(
                    at: dir,
                    withIntermediateDirectories: true,
                    attributes: nil
                )
                mailboxesDir = dir
            } catch {
                logger.error(
                    "Failed to create mailboxes dir at \(dir.path, privacy: .public): \(String(describing: error), privacy: .public)"
                )
                mailboxesDir = nil
            }
        } else {
            FileHandle.standardError.write(
                Data("Warning: App Group container unavailable; mailbox will be inert (tools/call will return browser_unavailable)\n".utf8)
            )
            mailboxesDir = nil
        }

        // ── Step 2: One-shot legacy cleanup of mailbox.sock ──────────────────
        // Construct the legacy path directly without the removed overload.
        if let containerURL = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: AppConstants.appGroupId
        ) {
            let legacyURL = containerURL.appendingPathComponent(MailboxLocation.legacySocketFileName)
            let legacyPath = legacyURL.path
            let legacyLockPath = legacyPath + ".lock"
            if FileManager.default.fileExists(atPath: legacyPath) {
                do {
                    try FileManager.default.removeItem(atPath: legacyPath)
                    logger.info("Removed legacy mailbox socket at \(legacyPath, privacy: .public)")
                } catch {
                    logger.warning(
                        "Could not remove legacy socket at \(legacyPath, privacy: .public): \(String(describing: error), privacy: .public)"
                    )
                }
            }
            if FileManager.default.fileExists(atPath: legacyLockPath) {
                do {
                    try FileManager.default.removeItem(atPath: legacyLockPath)
                    logger.info("Removed legacy mailbox lock at \(legacyLockPath, privacy: .public)")
                } catch {
                    logger.warning(
                        "Could not remove legacy lock at \(legacyLockPath, privacy: .public): \(String(describing: error), privacy: .public)"
                    )
                }
            }
        }

        // ── Step 3: Reaper — unlink stale sockets from dead peers ────────────
        if let dir = mailboxesDir {
            reaperSweep(mailboxesDir: dir, logger: logger)
        }

        // ── Step 4: Generate per-process MCP UUID ────────────────────────────
        let mcpUuid = McpInstanceId.generate()
        logger.info("MCP instance UUID: \(mcpUuid, privacy: .public)")

        // ── Step 5: Construct IPCMailbox at <mailboxes>/<mcpUuid>.sock ────────
        let mailbox: IPCMailbox
        if let dir = mailboxesDir {
            let socketURL = dir.appendingPathComponent("\(mcpUuid).sock")
            mailbox = IPCMailbox(socketURL: socketURL)
        } else {
            // App Group unavailable — use an inert temp path.
            let socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("claude-safari-connector-\(mcpUuid).sock")
            mailbox = IPCMailbox(socketURL: socketURL)
        }
        do {
            try mailbox.start()
        } catch {
            logger.error("Mailbox failed to start: \(String(describing: error), privacy: .public)")
            // Non-fatal: tools/list can still work.
        }

        // ── Step 6: Register atexit / SIGTERM / SIGINT cleanup ───────────────
        // Best-effort: unlink our socket on graceful exit. SIGKILL bypasses
        // these; the startup reaper handles stragglers from killed processes.
        let socketPath = mailbox.socketPath
        let lockPath = socketPath + ".lock"
        // Store paths in a C-compatible form for the signal handler.
        // We use a global pair because C signal handlers can't capture closures.
        MCPServerCleanup.register(socketPath: socketPath, lockPath: lockPath)

        // Wire the native bridges. CGEventBridge synthesizes mouse/keyboard
        // events for the `computer` tool's click / drag / type / key
        // actions; AppleScriptBridge resizes the front Safari window for
        // `resize_window` (Safari's WebExtension `windows.update` doesn't
        // honor size changes from a Web Extension context, so we drive
        // the window from the host app via Apple Events).
        //
        // Both bridges check their respective TCC permissions per call and
        // throw `BridgeError.{accessibilityDenied,appleEventsDenied}` when
        // not granted; the dispatcher converts that to a
        // `permission_denied` MCP response carrying a hint pointing the
        // user at the relevant System Settings pane.
        let inputBridge: InputEventBridge = CGEventBridge()
        let windowBridge: WindowControlBridge = AppleScriptBridge()

        // ── Step 7: Construct ToolDispatcher + MCPServer ──────────────────────
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: inputBridge,
            windowBridge: windowBridge,
            mcpUuid: mcpUuid
        )

        let server = MCPServer(registry: registry, dispatcher: dispatcher)

        // ── Step 8: Construct the MCP-mode AppDelegate + start event loop ─────
        // The AppDelegate is constructed before the reader thread starts so
        // the NSApp delegate is set before any deep-link event could arrive.
        let delegate = AppDelegate(isMCPMode: true)
        NSApp.delegate = delegate

        // ── Step 9: Register Darwin notification listener for show-UI signal ──
        // The Safari Web Extension posts `notify_post(showUINotificationName)`
        // when the toolbar button is clicked. We receive it here and call
        // `navigateTo(.status)` to lazily build and raise the UI window.
        //
        // The handler runs on DispatchQueue.main so it can call navigateTo
        // directly without any additional thread-hopping.
        //
        // The token is retained for the entire process lifetime via the var
        // below — never cancelled, never torn down. The process exits when
        // the MCP session ends (or when the user closes the window), at which
        // point the kernel reclaims all notify tokens automatically.
        var showUIToken: Int32 = NOTIFY_TOKEN_INVALID
        notify_register_dispatch(
            AppConstants.showUINotificationName,
            &showUIToken,
            DispatchQueue.main
        ) { _ in
            logger.info("Received show-UI Darwin notification — entering window-claim arbitration")
            delegate.handleShowUIRequest()
        }

        // Launch the blocking JSON-RPC reader on a dedicated non-GCD thread.
        // We use Thread.detachNewThread rather than DispatchQueue.global().async
        // because FileHandle.standardInput.availableData is a blocking read(2)
        // call and must not occupy a shared GCD worker thread indefinitely.
        Thread.detachNewThread {
            // This call blocks until stdin EOF (or Darwin.exit on overflow).
            server.run()

            // ── EOF teardown — Step 1: clean up MCP resources (always) ───────
            // These must run regardless of whether a window is open.
            mailbox.stop()
            MCPServerCleanup.cleanupNow()
            // This session's saved page reads: marks the session ended (a
            // tool call still in flight can no longer save) and deletes its
            // files. A crash or stdout-fault exit skips this; the next
            // worker's startup sweep, or age pruning, removes them later.
            WorkerSessionManager.deleteSessionScopedFiles(mcpUuid)

            // ── EOF teardown — Step 2: decide window fate on main thread ─────
            DispatchQueue.main.async {
                delegate.mcpSessionEnded = true
                if delegate.window != nil {
                    // A connector window is open. Keep the process alive so
                    // the user can read the status. The process will exit when
                    // the user closes the window (applicationShouldTerminate
                    // AfterLastWindowClosed returns true because mcpSessionEnded
                    // is now true).
                    logger.info("MCP session ended — window open, staying alive until window closes")
                } else {
                    // No window open and no MCP session — nothing to do.
                    logger.info("MCP session ended — no window, exiting")
                    exit(0)
                }
            }
        }

        // Run the AppKit event loop on the main thread. This is what services
        // deep-link Apple Events (application(_:open:)) and allows the delegate
        // to raise a window when claude-safari-connector:// URLs arrive.
        // This call blocks until NSApp.terminate() or exit().
        NSApp.run()
    }

    // MARK: - Shim mode (terminal/node child; relays to the demand-launched worker)

    /// The stdio shim (plan §2 + §8 step `runShim`). Runs in the terminal/node
    /// child context that Claude Code spawns. It does ZERO TCC-protected work —
    /// no bridges, no AppleScript, no CGEvent — so it never triggers a consent
    /// prompt under the terminal's responsibility. Its job:
    ///
    ///  1. Generate an `mcpUuid` (the appex→worker routing key).
    ///  2. Ensure the SMAppService worker is registered + running (idempotent).
    ///  3. Answer the MCP `initialize` request LOCALLY from the static
    ///     `serverInfo`/`protocolVersion` constants so cold-start latency is
    ///     fully decoupled from the `initialize` timeout (plan §2 / G2).
    ///  4. On the first non-initialize frame, connect to `worker.accept.sock`,
    ///     send `{mcpUuid}`, await `{ready}`, then connect a relay to
    ///     `<mcpUuid>.mcp.sock` with bounded backoff (absorbs worker cold launch).
    ///  5. Pump bidirectionally: stdin lines → worker; worker frames → fd 1.
    ///  6. On stdin/socket EOF tear down (closing the relay → worker drops this
    ///     mcpUuid session) and exit 0; on transport fault exit 1.
    private static func runShim() {
        // .accessory: headless, no Dock icon. Does no protected work, so this
        // never triggers TCC under the terminal's responsibility.
        NSApplication.shared.setActivationPolicy(.accessory)

        let logger = Logger(subsystem: "com.rungie.claude-in-safari", category: "Shim")
        logger.info("Starting in shim mode (terminal/node child)")

        let mcpUuid = McpInstanceId.generate()
        logger.info("[shim] mcpUuid=\(mcpUuid, privacy: .public)")

        // Ensure the worker is registered (idempotent). On .requiresApproval
        // this opens Login Items for the one-time "Allow in Background" grant;
        // the shim continues regardless and logs a clear line if not enabled.
        let status = WorkerService.ensureRegistered()
        if status != .enabled {
            let msg = "MCP Connector: background helper status is \(WorkerService.describe(status)). " +
                "Approve it in System Settings → General → Login Items (\"Allow in Background\") " +
                "so Safari control works.\n"
            FileHandle.standardError.write(Data(msg.utf8))
        }

        let shim = MCPShim(mcpUuid: mcpUuid, logger: logger)
        shim.run()  // blocks until stdin/socket EOF; calls exit() itself.
    }

    // MARK: - Worker mode (SMAppService launchd agent)

    /// Demand-launched SMAppService worker entry point (launchd-spawned,
    /// `--worker`, ppid == 1). This is the body of `runMCPServerMode()` re-shaped
    /// per the TCC re-attribution plan (docs/TCC_RESPONSIBILITY.md §4): instead of
    /// one stdio-bound `MCPServer`, the worker binds a single well-known
    /// `worker.accept.sock` and multiplexes per-`mcpUuid` shim sessions, each
    /// driving its own `MCPServer` over a `MailboxTransport`.
    ///
    /// Lifecycle: the worker is no longer resident. launchd registers the
    /// `WorkerService.machServiceName` Mach service (plist `MachServices`,
    /// RunAtLoad=false / KeepAlive=false) and DEMAND-LAUNCHES this process on the
    /// first shim XPC wakeup. The worker self-binds the rendezvous on first start,
    /// serves its sessions, then idle-exits (`exit(0)`) ~5 s after the last
    /// session drops (WorkerSessionManager); launchd re-launches on the next
    /// wakeup. AssociatedBundleIdentifiers attribution is unchanged by the trigger
    /// mechanism — a fresh demand-launched process carries the same bundle id, so
    /// prior Apple-Events / Post-Event TCC grants persist (bundle-attributed, not
    /// residency-dependent).
    ///
    /// The worker side end-to-end (accept loop + per-session quartet +
    /// `MCPServer` over the mailbox transport, MachServices wakeup listener,
    /// `.accessory` + `NSApp.run()`). Reached from `main()`'s `--worker`
    /// discriminator; the stdio shim (`runShim()`) sends the XPC wakeup then
    /// connects here, and `WorkerService` handles the SMAppService registration
    /// that launchd uses to demand-spawn this mode.
    private static func runWorkerMode() {
        // Captured once, before any session can be accepted: the startup
        // sweep deletes session-scoped saved files modified before this,
        // except those of sessions this worker has admitted.
        let workerStartedAt = Date()

        // .accessory FIRST (mirrors the spike worker + runMCPServerMode): keep
        // the agent headless but able to host system-mediated TCC dialogs.
        NSApplication.shared.setActivationPolicy(.accessory)

        let logger = Logger(subsystem: "com.rungie.claude-in-safari", category: "Worker")
        logger.info("Starting in worker mode (SMAppService launchd agent)")
        raiseWorkerFileLimit(logger: logger)

        // --- Identity diagnostics (logged before any work) -------------------
        logger.info("[worker] getppid()=\(getppid(), privacy: .public) (expect 1 == launchd)")
        let bundleId = Bundle.main.bundleIdentifier
        if bundleId != "com.rungie.claude-in-safari" {
            // DISTINCT from "attribution went to the terminal": under
            // BundleProgram a launchd-spawned instance that fails to resolve a
            // bundle identity would make Safari AE return -600 before tccd. The
            // App-Group container also keys off bundle identity, so without it
            // the worker cannot reach the appex sockets — fail loudly.
            logger.error("[worker] bundle-identity-unresolved-under-BundleProgram: bundleIdentifier=\(bundleId ?? "<nil>", privacy: .public) (expected com.rungie.claude-in-safari); exiting")
            FileHandle.standardError.write(
                Data("Fatal: worker bundle identity \(bundleId ?? "<nil>") != com.rungie.claude-in-safari\n".utf8)
            )
            exit(2)
        }
        logger.info("[worker] bundleIdentifier=\(bundleId!, privacy: .public) (OK)")

        // ── Shared (process-global) registry ─────────────────────────────────
        // The registry is stateless w.r.t. routing and MAY be shared across
        // sessions (plan §0). The InputEventBridge / WindowControlBridge are
        // likewise shared. The IPCMailbox, ToolDispatcher, MailboxTransport,
        // and MCPServer are PER-SESSION.
        let registry: ToolRegistry
        do {
            registry = try ToolRegistry()
        } catch {
            logger.error("[worker] Failed to load ToolRegistry: \(String(describing: error), privacy: .public)")
            FileHandle.standardError.write(Data("Fatal: \(error)\n".utf8))
            exit(1)
        }

        // ── Hard gate: App-Group container MUST resolve in the worker ────────
        // A sandboxed agent with resolved bundle identity always has the
        // container. nil means an identity/entitlement failure; the worker MUST
        // NOT take the ${TMPDIR} fallback that runMCPServerMode uses — /tmp
        // would break appex routing silently (the appex resolves sockets under
        // the App-Group container, not /tmp).
        guard let mailboxesDir = MailboxLocation.mailboxesDir(appGroupId: AppConstants.appGroupId) else {
            logger.error("[worker] App Group container unavailable; refusing /tmp fallback; exiting")
            FileHandle.standardError.write(
                Data("Fatal: worker App Group container unavailable (identity/entitlement failure)\n".utf8)
            )
            exit(3)
        }
        do {
            try FileManager.default.createDirectory(
                at: mailboxesDir, withIntermediateDirectories: true, attributes: nil
            )
        } catch {
            logger.error("[worker] Failed to create mailboxes dir: \(String(describing: error), privacy: .public)")
            FileHandle.standardError.write(Data("Fatal: \(error)\n".utf8))
            exit(3)
        }

        // ── Legacy single-client mailbox.sock cleanup (one-shot) ─────────────
        if let containerURL = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: AppConstants.appGroupId
        ) {
            let legacyURL = containerURL.appendingPathComponent(MailboxLocation.legacySocketFileName)
            try? FileManager.default.removeItem(at: legacyURL)
            try? FileManager.default.removeItem(at: legacyURL.appendingPathExtension("lock"))
        }

        // ── Startup reapers — BOTH families (§7), run AFTER serving ──────────
        // The bulk sweep (appex `<uuid>.sock` + worker `<uuid>.mcp.sock`
        // stragglers and their orphan sidecars) is O(directory size): ~21 s with
        // 66k stale files. It is NOT a precondition for serving, so it is
        // scheduled at the bottom of this function, on a utility-QoS queue,
        // once the accept listener is bound and the XPC listener is resumed
        // (`WorkerStartup.serveThenSweep`). Nothing here has to precede the
        // bind: `MCPSocketListenerBringup.bind` itself replaces a stale
        // `worker.accept.sock` under the rendezvous flock (a live prior worker
        // makes the bind fail instead). The only sync cleanup is the two-unlink
        // legacy `mailbox.sock` removal above.
        //
        // Concurrency: the sweep runs in `ReaperStrategy.lockOnly`. It NEVER
        // connect-probes (a probe could be accepted as a live session's one
        // relay connection). Every live socket owner holds its `<sock>.lock`
        // flock for its whole life, so the sweep takes that lock first
        // (identity-verified, no create): contended = live, skip; held = no
        // owner can exist, so unlink under it. Fresh sidecars are under the
        // 5-minute age floor. Idle-exit stops it via `sweepControl`.
        // Runs on EVERY launchd re-launch (a new process per wakeup): a
        // SIGKILL'd prior worker's stragglers are reaped by the next launch;
        // anything an idle-exit cut short is continued by the one after.
        let sweepControl = SweepControl()

        // ── Shared native bridges (stateless w.r.t. routing) ─────────────────
        let inputBridge: InputEventBridge = CGEventBridge()
        let windowBridge: WindowControlBridge = AppleScriptBridge()

        // ── AppKit delegate + show-UI Darwin listener (process-global) ───────
        let delegate = AppDelegate(isMCPMode: true)
        NSApp.delegate = delegate
        var showUIToken: Int32 = NOTIFY_TOKEN_INVALID
        notify_register_dispatch(
            AppConstants.showUINotificationName,
            &showUIToken,
            DispatchQueue.main
        ) { _ in
            logger.info("[worker] Received show-UI Darwin notification — entering window-claim arbitration")
            delegate.handleShowUIRequest()
        }

        // ── Demand-launched multiplex accept loop ────────────────────────────
        // Bind the single well-known rendezvous listener. Self-bound by the
        // worker inside the App-Group container (never launchd-owned); its flock
        // is held for the worker's process lifetime — but that lifetime is now
        // BOUNDED by idle-exit: this is a fresh process per demand-launch that
        // re-binds the rendezvous, and WorkerSessionManager.exit(0)s ~5 s after
        // its last session drops, after which launchd re-launches on the next XPC
        // wakeup and a fresh process re-binds. The shim connects, sends
        // `{mcpUuid}`, awaits `{ready:true}`, then connects its JSON-RPC relay to
        // `<mcpUuid>.mcp.sock`. The rendezvous + per-session quartet stay self-
        // bound exactly as before; MachServices only changes WHEN this process
        // exists, not how it binds.

        // ── Window-open veto for idle-exit (FIX 4) ───────────────────────────
        // The idle-exit timer must NOT fire while the UI window is visible;
        // otherwise the worker would exit(0) mid-interaction, vanishing the
        // window without warning. We use a lock-protected boolean flag updated
        // by the AppDelegate window lifecycle hooks, readable off the main thread
        // by the idle timer's predicate. This avoids any main-thread blocking on
        // the idle queue.
        let windowOpenLock = NSLock()
        var windowIsOpen: Bool = false
        // The WorkerSessionManager reads this predicate from its idle queue
        // (NOT the main thread): returning false re-arms the timer.
        let mayIdleExitForWorker: () -> Bool = {
            windowOpenLock.lock()
            defer { windowOpenLock.unlock() }
            return !windowIsOpen
        }

        let acceptURL = mailboxesDir.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        let manager = WorkerSessionManager(
            registry: registry,
            inputBridge: inputBridge,
            windowBridge: windowBridge,
            mailboxesDir: mailboxesDir,
            logger: logger,
            onIdleExit: WorkerStartup.idleExit(cancelling: sweepControl),
            mayIdleExit: mayIdleExitForWorker
        )

        // Wire window-open/close lifecycle into the flag and trigger a
        // re-arm when the window closes so the worker exits promptly once
        // both the window and all sessions are gone. Hooks run on the main
        // thread (AppDelegate callbacks); flag writes are protected by the lock.
        delegate.onWindowOpened = {
            windowOpenLock.lock()
            windowIsOpen = true
            windowOpenLock.unlock()
        }
        delegate.onWindowClosed = { [weak manager] in
            windowOpenLock.lock()
            windowIsOpen = false
            windowOpenLock.unlock()
            // Re-arm idle-exit if no sessions are live so the worker doesn't
            // linger indefinitely after the window closes.
            manager?.rearmIdleExitIfNeeded()
        }
        // ── Demand-launch wakeup seam (MachServices) ─────────────────────────
        // Vend the Mach service launchd registered for us (File 1's MachServices
        // dict) so launchd's demand-launch check-in has a delegate to hand the
        // first XPC connection to. MUST be resumed AFTER the accept listener is
        // bound so any wakeup that arrives finds the rendezvous already bound —
        // the XPC ack tells the shim "rendezvous is up; connect to it." XPC
        // carries ONLY the wakeup signal; no JSON-RPC rides it (see
        // WorkerXPCListener). Retain for the worker's process lifetime: dropping
        // it tears down the Mach service and breaks the next re-launch wakeup.
        let xpcListener = WorkerXPCListener(
            rendezvousIsBound: { [weak manager] in manager?.isAcceptListenerBound ?? false },
            logger: logger
        )

        // Bind → resume XPC → schedule the bulk sweep, in that order. A cold
        // launch accepts sessions immediately however large the directory is.
        do {
            try WorkerStartup.serveThenSweep(
                manager: manager,
                acceptURL: acceptURL,
                resumeWakeupListener: {
                    logger.info("[worker] accept loop running at \(acceptURL.path, privacy: .public)")
                    xpcListener.resume()
                    ClaudeSafariConnectorApp.retainedWorkerXPCListener = xpcListener
                },
                scheduleSweep: WorkerStartup.utilitySweepScheduler(),
                sweep: {
                    reaperSweep(
                        mailboxesDir: mailboxesDir,
                        logger: logger,
                        strategy: .lockOnly,
                        filter: workerStartupSweepFilter,
                        runEntry: sweepControl.runEntry
                    )
                    // Saved page reads left by sessions of earlier processes
                    // (crash, SIGKILL, stdout-fault exit): everything modified
                    // before this worker started. Sessions are already being
                    // served by now; their files are spared by session id
                    // (`hasAdmittedSession`), not by date, so a clock step
                    // back or a late sweep cannot remove them. Also every
                    // kind's hidden temp files from before this worker
                    // started (a write cut off between write and rename).
                    _ = sweepControl.runEntry {
                        SavedOutputStore.sweepAtWorkerStart(
                            workerStartedAt: workerStartedAt,
                            isAdmittedSession: manager.hasAdmittedSession
                        )
                    }
                }
            )
        } catch {
            logger.error("[worker] Failed to bind accept listener: \(String(describing: error), privacy: .public)")
            FileHandle.standardError.write(
                Data("Fatal: worker accept listener bind failed: \(error)\n".utf8)
            )
            exit(4)
        }

        // Run the AppKit event loop on the main thread so tccd has a UI session
        // for Apple-Events / Post-Event consent dialogs, and so the show-UI
        // deep-link path works. Blocks until NSApp.terminate() / exit() — the
        // latter fired by WorkerSessionManager's idle-exit timer.
        NSApp.run()
    }

    // MARK: - Startup reaper

    /// Connect-probe reaper: scans `<mailboxesDir>/*.sock` and unlinks any
    /// socket whose peer is no longer accepting connections. This is the
    /// authoritative cleanup path for processes killed with SIGKILL.
    ///
    /// - ECONNREFUSED or ENOENT → peer gone; unlink `.sock` under flock.
    ///   Remove its sidecar only when old, unlocked, and the socket is absent.
    /// - Orphan `.sock.lock` → same age/flock checks, without a connect probe.
    /// - Successful connect → peer alive; close immediately, leave alone.
    /// - Other errors → log and leave alone (conservative).
    /// Internal visibility so tests can call this directly via `@testable import`.
    /// Default appex-channel file predicate: owns ONLY the `<uuid>.sock`
    /// family (Envelope traffic). `URL("X.mcp.sock").pathExtension == "sock"`
    /// is TRUE, so the old `pathExtension == "sock"` predicate would
    /// cross-unlink the worker-owned `<uuid>.mcp.sock` channels (§7). This
    /// matches "ends `.sock` but NOT `.mcp.sock`" — which still includes the
    /// legacy `mailbox.sock` and `worker.accept.sock` (both end `.sock`, not
    /// `.mcp.sock`); a live worker holds its flock so the probe leaves the
    /// accept socket alone.
    static func appexSockPredicate(_ url: URL) -> Bool {
        url.lastPathComponent.hasSuffix(".sock")
            && !url.lastPathComponent.hasSuffix(".mcp.sock")
    }

    /// Worker-channel file predicate: the per-session `<uuid>.mcp.sock`
    /// JSON-RPC channels and the well-known `worker.accept.sock`. Used by the
    /// worker's startup sweep (§7) to reap stragglers from a
    /// SIGKILL'd prior worker without the appex sweep ever touching them.
    static func workerSockPredicate(_ url: URL) -> Bool {
        url.lastPathComponent.hasSuffix(".mcp.sock")
            || url.lastPathComponent == MailboxLocation.acceptSocketFileName
    }

    /// Soft descriptor limit the worker asks for. A safety margin, NOT a
    /// substitute for fixing descriptor leaks.
    static let workerFileLimitCeiling: rlim_t = 4096

    /// Pure target computation for `raiseWorkerFileLimit`: the soft limit to
    /// request, or nil when no raise is needed. Never lowers `soft`; clamps to
    /// the hard limit (which may be `RLIM_INFINITY`, a huge number, so the
    /// fixed `workerFileLimitCeiling` bounds it) and, when known and positive,
    /// to `kern.maxfilesperproc` (Darwin rejects soft values above it even when
    /// the hard limit is infinity).
    static func workerFileLimitTarget(soft: rlim_t, hard: rlim_t, kernelMaxFilesPerProc: Int32?) -> rlim_t? {
        var target = min(hard, workerFileLimitCeiling)
        if let kernelMaxFilesPerProc, kernelMaxFilesPerProc > 0 {
            target = min(target, rlim_t(kernelMaxFilesPerProc))
        }
        return target > soft ? target : nil
    }

    /// Only the soft limit changes (see `workerFileLimitTarget`).
    static func raiseWorkerFileLimit(logger: Logger) {
        var limit = rlimit()
        guard getrlimit(RLIMIT_NOFILE, &limit) == 0 else {
            logger.warning("[worker] getrlimit(NOFILE) failed: \(errno, privacy: .public)")
            return
        }
        let old = limit.rlim_cur
        var kernelMax: Int32 = 0
        var size = MemoryLayout.size(ofValue: kernelMax)
        let hasKernelMax = sysctlbyname("kern.maxfilesperproc", &kernelMax, &size, nil, 0) == 0
        if let target = workerFileLimitTarget(
            soft: old, hard: limit.rlim_max, kernelMaxFilesPerProc: hasKernelMax ? kernelMax : nil
        ) {
            limit.rlim_cur = target
            // The target is already clamped to the hard limit and
            // kern.maxfilesperproc, so there is no smaller value that could
            // succeed where this fails; log it and keep the existing limit.
            if setrlimit(RLIMIT_NOFILE, &limit) != 0 {
                logger.warning("[worker] setrlimit(NOFILE → \(target, privacy: .public)) failed: \(errno, privacy: .public)")
            }
        }
        if getrlimit(RLIMIT_NOFILE, &limit) == 0 {
            logger.info("[worker] RLIMIT_NOFILE soft \(old, privacy: .public) → \(limit.rlim_cur, privacy: .public), hard \(limit.rlim_max, privacy: .public)")
        }
    }

    /// Sidecars are UUID-scoped and not reused by normal session startup. Leave
    /// recent files alone to protect a concurrent starter between open and flock;
    /// flock alone cannot detect that window. Hold the lock through unlink and
    /// verify inode identity so a replaced path is never removed. Reserved worker
    /// locks are stable rendezvous names and must NEVER be unlinked here.
    static let reaperLockMinimumAge: TimeInterval = 5 * 60

    /// Outcome of trying to remove one orphan `.lock` sidecar.
    private enum LockReapOutcome { case removed, recent, held, reserved, other, absent }

    /// The worker's startup-sweep filter: appex `<uuid>.sock` and worker
    /// `<uuid>.mcp.sock` stragglers, but NEVER `worker.accept.sock`. By the time
    /// the sweep runs the worker owns and serves that socket (and its bind already
    /// replaced any stale one under the rendezvous flock), so probing it would
    /// only connect the worker to itself.
    static func workerStartupSweepFilter(_ url: URL) -> Bool {
        url.lastPathComponent != MailboxLocation.acceptSocketFileName
            && (appexSockPredicate(url) || workerSockPredicate(url))
    }

    /// - Parameters:
    ///   - strategy: how a socket's liveness is decided (see `ReaperStrategy`).
    ///     A sweep that runs CONCURRENTLY with live session owners (the
    ///     worker's) must use `.lockOnly`; the default `.probeThenLock` is for
    ///     callers that run synchronously before they create sockets of their own.
    ///   - filter: which directory entries this sweep owns. Defaults to
    ///     `appexSockPredicate` so the existing MCP-server call site is unchanged.
    ///   - runEntry: runs one candidate's work; returning false stops the sweep
    ///     (idle-exit cancellation, see `SweepControl`). Defaults to always run.
    ///   - monotonicNow: clock for the summary's duration; injectable for tests.
    ///   - afterInspect: test seam for `.lockOnly`, called with the socket path
    ///     after the sweep's first lstat and before it takes the sidecar lock,
    ///     to simulate an owner replacing the socket in that window.
    /// - Returns: what the sweep did; the same summary is logged.
    @discardableResult
    static func reaperSweep(
        mailboxesDir: URL,
        logger: Logger,
        strategy: ReaperStrategy = .probeThenLock,
        filter: (URL) -> Bool = ClaudeSafariConnectorApp.appexSockPredicate,
        runEntry: (() -> Void) -> Bool = { $0(); return true },
        monotonicNow: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        afterInspect: @escaping (URL) -> Void = { _ in }
    ) -> ReaperSummary {
        let startedAt = monotonicNow()
        var summary = ReaperSummary()
        sweepDirectory(
            mailboxesDir: mailboxesDir, logger: logger, summary: &summary,
            strategy: strategy, filter: filter, runEntry: runEntry, afterInspect: afterInspect
        )
        summary.duration = monotonicNow() - startedAt
        logger.info("\(summary.logLine, privacy: .public)")
        return summary
    }

    private static func sweepDirectory(
        mailboxesDir: URL,
        logger: Logger,
        summary: inout ReaperSummary,
        strategy: ReaperStrategy,
        filter: (URL) -> Bool,
        runEntry: (() -> Void) -> Bool,
        afterInspect: @escaping (URL) -> Void
    ) {
        let fm = FileManager.default
        guard let contents = try? fm.contentsOfDirectory(
            at: mailboxesDir,
            includingPropertiesForKeys: nil
        ) else {
            logger.warning("Reaper: cannot list \(mailboxesDir.path, privacy: .public); nothing swept")
            return
        }
        summary.listed = contents.count

        let cutoff = Date().timeIntervalSince1970 - reaperLockMinimumAge
        let flockFn: @convention(c) (Int32, Int32) -> Int32 = unsafeBitCast(
            dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!,
            to: (@convention(c) (Int32, Int32) -> Int32).self
        )
        func reapOldLock(socketURL: URL, heldFD: Int32? = nil) -> LockReapOutcome {
            guard socketURL.lastPathComponent != MailboxLocation.acceptSocketFileName else { return .reserved }
            let lockPath = socketURL.path + ".lock"
            var before = stat()
            guard lstat(lockPath, &before) == 0, before.st_mode & S_IFMT == S_IFREG else { return .absent }
            guard Double(before.st_mtimespec.tv_sec) < cutoff else { return .recent }
            // Never create a missing sidecar solely to clean it up.
            let fd = heldFD ?? Darwin.open(lockPath, O_RDWR | O_NOFOLLOW | O_CLOEXEC)
            guard fd >= 0 else { return .other }
            defer { if heldFD == nil { Darwin.close(fd) } }
            if heldFD == nil, flockFn(fd, LOCK_EX | LOCK_NB) != 0 {
                return errno == EWOULDBLOCK ? .held : .other
            }
            var opened = stat()
            var current = stat()
            var companion = stat()
            guard fstat(fd, &opened) == 0, lstat(lockPath, &current) == 0,
                  opened.st_dev == current.st_dev, opened.st_ino == current.st_ino,
                  current.st_mode & S_IFMT == S_IFREG,
                  Double(current.st_mtimespec.tv_sec) < cutoff,
                  lstat(socketURL.path, &companion) != 0, errno == ENOENT else { return .other }
            return Darwin.unlink(lockPath) == 0 ? .removed : .other // still holding LOCK_EX
        }
        func tally(_ outcome: LockReapOutcome) {
            switch outcome {
            case .removed: summary.locksRemoved += 1
            case .recent: summary.skippedRecent += 1
            case .held: summary.skippedHeld += 1
            case .reserved: summary.skippedReserved += 1
            case .other: summary.skippedOther += 1
            case .absent: break
            }
        }

        // The old socket-only filter missed every orphan .sock.lock after stop()
        // removed its companion. Normalize sidecars to their companion path and
        // deduplicate so a socket + sidecar is probed only once.
        let sockFiles = Set(contents.compactMap { url -> URL? in
            let companion = url.pathExtension == "lock" ? url.deletingPathExtension() : url
            return filter(companion) ? companion : nil
        })

        // `.lockOnly` removal for a socket that exists: ownership is decided by the
        // sidecar flock alone, never by a probe. Every live owner (IPCMailbox,
        // MCPSocketListener via `SocketLockFile.openLocked`) takes that lock
        // BEFORE it creates or replaces the socket and holds it until after it has
        // unlinked the socket, so while we hold it no live owner can exist and a
        // socket we find now cannot be one. Socket replacement between our first
        // lstat and the lock is harmless: an owner that recreated it holds the
        // lock (we are contended and leave it alone), and we re-lstat under the lock.
        //
        // A socket with NO sidecar is skipped, not created-and-locked as the probing
        // sweep does: without the sidecar nothing proves the socket has no owner,
        // creating one would make a starting owner see a contended lock, and the
        // only way to learn more is the probe this path must never do. Owners
        // create the sidecar before the socket and only ever remove it while
        // holding the lock with the socket already gone, so a socket without
        // a sidecar is not something this code base produces.
        func lockOnlyReap(_ sockURL: URL) {
            let path = sockURL.path
            switch SocketLockFile.openLocked(path: path + ".lock", createIfMissing: false) {
            case .contended:
                summary.skippedHeld += 1
                logger.info("Reaper: lock held by live owner at \(path, privacy: .public); skipping")
            case .locked(let lockFd):
                defer { Darwin.close(lockFd) }
                var current = stat()
                if lstat(path, &current) == 0 {
                    guard current.st_mode & S_IFMT == S_IFSOCK, Darwin.unlink(path) == 0 else {
                        summary.skippedOther += 1
                        return
                    }
                    logger.info("Reaper: unlinked stale socket at \(path, privacy: .public)")
                    summary.socketsRemoved += 1
                }
                tally(reapOldLock(socketURL: sockURL, heldFD: lockFd))
            case .failed, .symlink, .raced:
                summary.skippedOther += 1
                logger.info("Reaper: no lockable sidecar for \(path, privacy: .public); skipping")
            }
        }

        func sweepEntry(_ sockURL: URL) {
            var socketStat = stat()
            if lstat(sockURL.path, &socketStat) != 0 {
                if errno == ENOENT { tally(reapOldLock(socketURL: sockURL)) }
                return
            }
            guard socketStat.st_mode & S_IFMT == S_IFSOCK else { return }
            if strategy == .lockOnly {
                afterInspect(sockURL)
                lockOnlyReap(sockURL)
                return
            }
            let path = sockURL.path
            let s = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            guard s >= 0 else { summary.skippedOther += 1; return }

            var addr = sockaddr_un()
            addr.sun_family = sa_family_t(AF_UNIX)
            guard path.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else {
                close(s); summary.skippedOther += 1; return
            }
            withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
                ptr.withMemoryRebound(to: CChar.self, capacity: path.utf8.count + 1) { cptr in
                    _ = strcpy(cptr, path)
                }
            }

            // Use a 100ms connect timeout via non-blocking connect + poll.
            var flags = fcntl(s, F_GETFL, 0)
            flags |= O_NONBLOCK
            _ = fcntl(s, F_SETFL, flags)

            let sunLen = socklen_t(MemoryLayout<sockaddr_un>.size)
            let result = withUnsafePointer(to: &addr) { ptr -> Int32 in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    Darwin.connect(s, saPtr, sunLen)
                }
            }

            let shouldUnlink: Bool
            var peerAlive = false
            if result == 0 {
                // Immediate connect — peer is alive. Leave it alone.
                close(s)
                peerAlive = true
                shouldUnlink = false
            } else {
                let e = errno
                if e == EINPROGRESS {
                    // Non-blocking connect in progress — poll 100ms.
                    var pfd = pollfd(fd: s, events: Int16(POLLOUT), revents: 0)
                    let pollResult = withUnsafeMutablePointer(to: &pfd) { ptr in
                        Darwin.poll(ptr, 1, 100) // 100ms
                    }
                    if pollResult > 0 {
                        // Connected (or got an error revent). Check SO_ERROR on `s`
                        // BEFORE closing it — SO_ERROR is a per-socket property and
                        // must be queried on the socket that attempted the connect.
                        var soError: Int32 = 0
                        var soErrorLen = socklen_t(MemoryLayout<Int32>.size)
                        getsockopt(s, SOL_SOCKET, SO_ERROR, &soError, &soErrorLen)
                        close(s)
                        peerAlive = soError == 0
                        shouldUnlink = soError == ECONNREFUSED
                    } else {
                        // Timeout or poll error — conservative: leave alone.
                        close(s)
                        shouldUnlink = false
                    }
                } else if e == ECONNREFUSED || e == ENOENT {
                    close(s)
                    shouldUnlink = true
                } else {
                    close(s)
                    logger.warning(
                        "Reaper: unexpected error \(e, privacy: .public) for \(path, privacy: .public); leaving alone"
                    )
                    shouldUnlink = false
                }
            }

            if shouldUnlink {
                // Before unlinking, take a non-blocking exclusive flock on
                // <path>.lock to guard against the race where a peer is
                // mid-bind. A peer that is alive (even in bind→listen window)
                // holds LOCK_EX on its own lock file.
                //
                // Strategy:
                //   flock returns 0  → we own the lock → peer is gone → unlink.
                //   errno == EWOULDBLOCK → peer is alive → skip.
                //   any other errno → unknown state → skip and log (do NOT unlink;
                //     deleting a live peer's socket would be worse than leaking
                //     a stale one).
                //
                // Swift's name lookup for `flock` resolves to the C struct type
                // (`struct flock` used by fcntl F_SETLK) rather than the BSD
                // `flock(2)` function. Disambiguate via dlsym, matching the
                // same pattern used in `mcpFlockSyscall` (MCPSocketChannel.swift).
                let lockPath = path + ".lock"

                // lstat type-guard: mirror the check in IPCMailbox.unlinkIfPlausibleStale.
                // A symlink at the lockfile path is an attack tell — a planted symlink
                // could redirect our flock to an arbitrary file. Skip rather than follow.
                var lockSt = stat()
                if lstat(lockPath, &lockSt) == 0 {
                    let lockMode = lockSt.st_mode & S_IFMT
                    if lockMode == S_IFLNK {
                        logger.warning(
                            "Reaper: symlink at lockfile path \(lockPath, privacy: .public); skipping (attack tell)"
                        )
                        summary.skippedOther += 1
                        return
                    }
                    // Any other existing type (regular file, socket oddity) is fine —
                    // the flock probe below will arbitrate ownership correctly.
                }

                // O_NOFOLLOW | O_CLOEXEC: mirror IPCMailbox's lockfile open hardening.
                // O_NOFOLLOW: refuse to follow a symlink (ELOOP on Darwin) — defense-
                //   in-depth even if the lstat check above raced with a symlink plant.
                // O_CLOEXEC: don't leak the fd into any child processes.
                let lockFd = Darwin.open(lockPath, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
                guard lockFd >= 0 else {
                    // open(2) failed — can't determine lock state; leave alone.
                    let e = errno
                    logger.warning(
                        "Reaper: open(.lock) errno=\(e, privacy: .public) for \(path, privacy: .public); skipping"
                    )
                    summary.skippedOther += 1
                    return
                }
                let flockResult = flockFn(lockFd, LOCK_EX | LOCK_NB)
                if flockResult == 0 {
                    // We acquired the lock — the previous owner is gone.
                    // Keep the lock held through socket removal and optional
                    // old-sidecar removal. Recent sidecars remain on disk to
                    // protect starters in the open→flock window.
                    // Closing the fd releases the lock atomically.
                    logger.info("Reaper: unlinking stale socket at \(path, privacy: .public)")
                    if (try? fm.removeItem(atPath: path)) != nil {
                        summary.socketsRemoved += 1
                    } else {
                        summary.skippedOther += 1
                    }
                    tally(reapOldLock(socketURL: sockURL, heldFD: lockFd))
                    Darwin.close(lockFd)
                } else if errno == EWOULDBLOCK {
                    // Peer is alive and holds the lock — leave it alone.
                    Darwin.close(lockFd)
                    summary.skippedHeld += 1
                    logger.info(
                        "Reaper: lock held by live peer at \(path, privacy: .public); skipping"
                    )
                } else {
                    // Unexpected flock error — unknown state; do NOT unlink.
                    let e = errno
                    Darwin.close(lockFd)
                    summary.skippedOther += 1
                    logger.warning(
                        "Reaper: flock errno=\(e, privacy: .public) for \(path, privacy: .public); skipping (unknown state)"
                    )
                }
            } else if peerAlive {
                summary.skippedHeld += 1
            } else {
                summary.skippedOther += 1
            }
        }

        for sockURL in sockFiles {
            let ran = runEntry {
                summary.scanned += 1
                sweepEntry(sockURL)
            }
            if !ran {
                summary.cancelled = true
                break
            }
        }
    }

    // MARK: - UI mode

    private static func runUIMode() {
        // Bring up a vanilla NSApplication hosting the SwiftUI ContentView.
        let app = NSApplication.shared
        let delegate = AppDelegate(isMCPMode: false)
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }
}

// MARK: - Lifecycle predicate helpers

/// Returns whether the process is permitted to terminate right now.
///
/// Used by two `NSApplicationDelegate` hooks that share identical logic:
/// - `applicationShouldTerminateAfterLastWindowClosed` — last window closed.
/// - `applicationShouldTerminate` — explicit quit (Cmd-Q, Dock menu, etc.).
///
/// - UI mode (`isMCPMode == false`): always returns `true` — the process may
///   terminate freely.
/// - MCP mode (`isMCPMode == true`): returns `true` only after the MCP
///   session has ended (`mcpSessionEnded == true`). While the session is live
///   the process must keep running headlessly to continue serving the
///   JSON-RPC stream; termination is suppressed until stdin EOF.
///
/// Pure function — no side effects — exposed at module level so
/// `@testable import` tests can exercise it without launching the app.
internal func mayTerminateProcess(
    isMCPMode: Bool,
    mcpSessionEnded: Bool
) -> Bool {
    !isMCPMode || mcpSessionEnded
}

/// Returns the `NSApplication.ActivationPolicy` appropriate for the current
/// process state.
///
/// - UI mode (`isMCPMode == false`): always `.regular` — the app appears in
///   the Dock and app switcher.
/// - MCP mode (`isMCPMode == true`): `.regular` when a window is visible
///   (so the user can interact with the window normally), `.accessory` when
///   no window is visible (headless servant process; no Dock icon needed).
///
/// Pure function — no side effects — exposed at module level so
/// `@testable import` tests can exercise it without launching the app.
internal func activationPolicy(
    forWindowVisible: Bool,
    isMCPMode: Bool
) -> NSApplication.ActivationPolicy {
    if !isMCPMode {
        return .regular
    }
    return forWindowVisible ? .regular : .accessory
}

// MARK: - Deep-link routing

/// Maps a `claude-safari-connector://` URL to a target `Tab`.
///
/// Pure function — no side effects — so it can be tested without
/// launching the app.
///
/// Recognised paths:
///   - `claude-safari-connector://settings` → `.settings`
///   - `claude-safari-connector://status`   → `.status`
///
/// Returns `nil` for unknown hosts/paths or malformed URLs.
internal func parseDeepLink(_ url: URL) -> Tab? {
    guard url.scheme?.lowercased() == "claude-safari-connector" else { return nil }
    // LaunchServices delivers custom-scheme URLs with the destination
    // encoded as the host component: `claude-safari-connector://settings`
    // → host = "settings", path = "".
    switch url.host?.lowercased() {
    case "settings": return .settings
    case "status":   return .status
    default: return nil
    }
}

/// Notification posted (on the main thread) when a deep-link URL is received.
/// The object is the `Tab` value to navigate to (boxed as an `AnyObject` via
/// `TabBox`).
///
/// `AppState` subscribes to this notification so the SwiftUI layer never needs
/// to know about the URL handler.
extension Notification.Name {
    static let deepLinkTabRequested = Notification.Name("com.rungie.claude-in-safari.deepLinkTabRequested")
}

/// Lightweight box so `Tab` (a non-class enum) can travel as `object:` in an
/// `NSNotification`.
final class TabBox {
    let tab: Tab
    init(_ tab: Tab) { self.tab = tab }
}

/// Mode-aware app delegate: handles deep-link URL routing, window lifecycle,
/// and activation-policy transitions.
///
/// In **UI mode** (`isMCPMode == false`) the window is built eagerly at
/// `applicationDidFinishLaunching` — identical to the previous single-mode
/// behaviour.
///
/// In **MCP mode** (`isMCPMode == true`) no window is created at launch. A
/// window is built lazily by `navigateTo(tab:)` when a `claude-safari-connector://`
/// deep-link arrives. When the last window closes the activation policy
/// reverts to `.accessory` (headless) and, once the MCP session has ended,
/// the process terminates.
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    // MARK: - Configuration

    /// Whether this process was started as an MCP stdio server.
    let isMCPMode: Bool

    // MARK: - State

    var window: NSWindow?

    /// Set to `true` on the main thread after `server.run()` returns (stdin
    /// EOF). Controls `shouldTerminateAfterLastWindowClosed` and the EOF
    /// teardown window-fate decision.
    var mcpSessionEnded: Bool = false

    /// Deep-link URL that arrived before `applicationDidFinishLaunching`.
    /// Applied once the window exists (cold-launch race).
    private var pendingTab: Tab?

    /// Whether `applicationDidFinishLaunching` has been called. Guards the
    /// `makeWindowIfNeeded` early-return in the UI-mode cold-launch race.
    private var didFinishLaunching: Bool = false

    /// Called on the main thread when the connector window becomes visible
    /// (first open or re-open). Wired by `runWorkerMode` to update the
    /// thread-safe window-open flag used by the idle-exit veto predicate.
    var onWindowOpened: (() -> Void)?

    /// Called on the main thread when the connector window closes.
    /// Wired by `runWorkerMode` to clear the window-open flag and trigger
    /// `WorkerSessionManager.rearmIdleExitIfNeeded()` so the worker can
    /// exit once sessions and window are both gone.
    var onWindowClosed: (() -> Void)?

    /// Shared advisory lock for MCP mode that ensures exactly one process
    /// shows a window in response to the show-UI Darwin notification.
    ///
    /// Nil in UI mode (no claim needed — UI mode starts with a window
    /// and never receives the notification broadcast).
    let windowClaim: UIWindowClaim?

    // MARK: - Init

    init(isMCPMode: Bool) {
        self.isMCPMode = isMCPMode
        self.windowClaim = isMCPMode
            ? UIWindowClaim.makeForAppGroup(appGroupId: AppConstants.appGroupId)
            : nil
        super.init()
    }

    // MARK: - NSApplicationDelegate

    func applicationDidFinishLaunching(_ notification: Notification) {
        didFinishLaunching = true

        // Install the standard macOS main menu so Cmd-Q, Cmd-H, Cmd-W,
        // Cmd-M, Cmd-C, Cmd-A, etc. all work. NSApplication doesn't
        // synthesize a default menu bar — without an `NSApp.mainMenu`
        // every standard keyboard shortcut is dead because shortcuts are
        // dispatched through menu items. We can't switch to SwiftUI's
        // `@main App` (which would auto-build a menu) because the
        // dual-mode entry needs our own `static func main()` that branches
        // on stdin (MCP-server vs. UI), so we build the menu by hand.
        installMainMenu()

        if !isMCPMode {
            // UI mode: build the window and bring it front, exactly as before.
            // `makeWindowIfNeeded` only constructs; raising must be explicit here
            // because `navigateTo` is not called on a plain cold launch.
            if let win = makeWindowIfNeeded() {
                win.makeKeyAndOrderFront(nil)
                NSApp.activate(ignoringOtherApps: true)
            }
        }
        // MCP mode: stay headless. A window will be created lazily when
        // the first deep-link URL arrives via navigateTo(tab:).

        // Apply any tab requested via a deep-link URL that arrived before
        // the window was ready (cold-launch race: `application(_:open:)`
        // can fire before `applicationDidFinishLaunching`).
        if let tab = pendingTab {
            pendingTab = nil
            navigateTo(tab: tab)
        }
    }

    // MARK: - Window construction

    /// Build the connector window if it doesn't already exist.
    ///
    /// - Returns: the existing window if already created, a newly-built
    ///   `NSWindow` if this is the first call, or `nil` only when called
    ///   in UI mode before `applicationDidFinishLaunching` (the cold-launch
    ///   race window — `navigateTo` buffers to `pendingTab` in that case).
    ///
    /// The guard `window == nil` makes this idempotent: a second deep-link
    /// with the window already open returns the existing window rather than
    /// creating a second one.
    @discardableResult
    func makeWindowIfNeeded() -> NSWindow? {
        if let existing = window {
            return existing
        }

        // In UI mode, if we're called before applicationDidFinishLaunching
        // (cold-launch race), we can't safely create the window yet — the
        // application hasn't finished setting up. Return nil so the caller
        // can buffer to pendingTab.
        if !isMCPMode && !didFinishLaunching {
            return nil
        }

        let contentView = ContentView()
        let host = NSHostingController(rootView: contentView)
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 700, height: 500),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.contentViewController = host
        win.title = "MCP Connector"
        // We don't persist any window state — the window is rebuilt from
        // scratch on each launch. Mark it non-restorable so macOS doesn't
        // try to invoke a (non-existent) NSWindowRestoration class on the
        // next launch and log "Unable to find className=(null)".
        win.isRestorable = false
        // We own the window's lifetime exclusively via the strong `self.window`
        // reference; nilling it in `windowWillClose` is the sole release.
        // If isReleasedWhenClosed (default: true) were left set, the window
        // would also release itself on close — a second release of the same
        // object — causing a use-after-free in AppKit's in-flight close
        // animation (`_NSWindowTransformAnimation`) → EXC_BAD_ACCESS/SIGSEGV.
        win.isReleasedWhenClosed = false
        win.setContentSize(NSSize(width: 700, height: 500))
        win.minSize = NSSize(width: 600, height: 400)
        win.center()
        // Delegate back to self so windowWillClose fires.
        win.delegate = self
        self.window = win
        // Notify the worker's idle-exit veto that a window is now open so
        // idle-exit is suppressed while the user can see it. Called here
        // (first window creation) only; the guard `window == nil` above
        // makes this idempotent — a second deep-link with the window already
        // open returns the existing window without calling this again.
        onWindowOpened?()
        return win
    }

    // MARK: - Show-UI arbitration (MCP mode)

    /// Handle a show-UI request (Darwin notification or deep-link URL), ensuring
    /// exactly one process surfaces the connector window.
    ///
    /// - Parameter tab: The tab to navigate to once the window is raised.
    ///   Defaults to `.status` for the Darwin-notification path (toolbar button).
    ///   The deep-link URL path passes `.settings` when the URL is
    ///   `claude-safari-connector://settings`.
    ///
    /// Three cases:
    /// 1. **This process already owns the window** (`window != nil`): just
    ///    raise it to the requested tab. The lock is already held from when we
    ///    first opened the window; no re-claim needed.
    /// 2. **Window claim acquired** (`windowClaim.tryAcquire() == true`):
    ///    this process won the race — build and raise the window and hold the
    ///    claim for its lifetime.
    /// 3. **Claim denied** (another process holds the lock): stand down
    ///    silently. The other process is already showing (or about to show) the
    ///    window.
    ///
    /// Must be called on the main thread (all AppKit access is main-thread-only).
    func handleShowUIRequest(tab: Tab = .status) {
        // Case 1: this instance already owns the visible window — just raise it.
        if window != nil {
            navigateTo(tab: tab)
            return
        }

        // Cases 2 & 3: race to claim the window right.
        let acquired = windowClaim?.tryAcquire() ?? true  // nil claim (fallback) → always proceed
        guard acquired else {
            // Another process holds the claim — it will handle the window.
            return
        }

        navigateTo(tab: tab)

        // Defensive: if navigateTo somehow didn't build a window (e.g. called
        // before applicationDidFinishLaunching), release the claim immediately
        // so the next click can re-try.
        if window == nil {
            windowClaim?.release()
        }
    }

    // MARK: - NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        // Release the advisory lock so the next toolbar click can be claimed
        // by any process (including this one if it's still running).
        windowClaim?.release()

        self.window = nil
        // Notify the worker's idle-exit machinery that the window is gone.
        // This clears the window-open flag and re-arms the idle-exit timer if
        // all sessions have already ended — the worker then exits promptly
        // rather than waiting for the next timer fire.
        onWindowClosed?()
        if isMCPMode && !mcpSessionEnded {
            // MCP session is still live — revert to headless accessory mode
            // so we don't linger in the Dock while serving the JSON-RPC stream.
            NSApp.setActivationPolicy(.accessory)
        }
        // If mcpSessionEnded is true, applicationShouldTerminateAfterLastWindowClosed
        // returned true, so NSApp will terminate normally after this.
    }

    // MARK: - URL-scheme handling

    /// Called by LaunchServices when a `claude-safari-connector://` URL is
    /// opened — both for cold launches and for already-running instances.
    ///
    /// Routes through `handleShowUIRequest(tab:)` rather than `navigateTo`
    /// directly so that MCP-mode processes participate in the flock-protected
    /// window-claim arbitration (UIWindowClaim). This ensures exactly one
    /// window surfaces even when the .appex fires both a Darwin notification
    /// (fast-path for alive processes) and an `NSWorkspace.open` URL (zero-
    /// instance launch path) simultaneously.
    ///
    /// In UI mode `windowClaim` is `nil`, so `handleShowUIRequest` falls
    /// through to `navigateTo` immediately — behaviour is unchanged.
    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            if let tab = parseDeepLink(url) {
                handleShowUIRequest(tab: tab)
                return
            }
        }
    }

    /// Navigate to `tab`, building the window lazily if needed and raising it.
    ///
    /// - In MCP mode, if no window exists yet, `makeWindowIfNeeded()` builds
    ///   one, promotes activation policy to `.regular`, posts the tab
    ///   notification, then makes the window key and activates the app.
    /// - Idempotency: if the window is already open, `makeWindowIfNeeded()`'s
    ///   `guard window == nil` ensures no second window is created — the
    ///   existing window is simply raised.
    /// - Cold-launch race (UI mode, pre-`applicationDidFinishLaunching`):
    ///   `makeWindowIfNeeded()` returns `nil`; the tab is buffered to
    ///   `pendingTab` and applied once the window is ready.
    func navigateTo(tab: Tab) {
        let win = makeWindowIfNeeded()
        guard let win else {
            // Window not ready yet (UI-mode cold-launch race) — buffer and
            // apply after applicationDidFinishLaunching.
            pendingTab = tab
            return
        }

        // In MCP mode, promote to .regular so the window appears in the
        // Dock and app-switcher (and so NSApp.activate works correctly).
        if isMCPMode && !mcpSessionEnded {
            NSApp.setActivationPolicy(.regular)
        }

        // Post to the SwiftUI layer (AppState observes this).
        NotificationCenter.default.post(
            name: .deepLinkTabRequested,
            object: TabBox(tab)
        )
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: - NSApplicationDelegate — termination policy

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        mayTerminateProcess(isMCPMode: isMCPMode, mcpSessionEnded: mcpSessionEnded)
    }

    /// Intercepts every quit path: Cmd-Q, the App-menu "Quit" item, and the
    /// Dock right-click "Quit". `applicationShouldTerminateAfterLastWindowClosed`
    /// only fires on window-close; it does NOT intercept an explicit terminate.
    ///
    /// In MCP mode with a live session, "Quit" is re-interpreted as
    /// "dismiss the UI and return to headless mode": we close the window
    /// (which triggers `windowWillClose` → nils `self.window` and reverts
    /// the activation policy to `.accessory`) and cancel the termination.
    /// The JSON-RPC loop on the background thread continues uninterrupted.
    ///
    /// In UI mode, or once the MCP session has ended, we allow the termination
    /// to proceed normally.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if mayTerminateProcess(isMCPMode: isMCPMode, mcpSessionEnded: mcpSessionEnded) {
            return .terminateNow
        }
        // MCP mode, live session — hide the UI rather than killing the server.
        // Defer the close to the next run-loop turn so it executes outside the
        // terminate state machine. Calling window.close() synchronously here
        // could re-enter AppKit's termination path before .terminateCancel
        // unwinds, producing unexpected delegate callbacks.
        DispatchQueue.main.async { [weak self] in
            self?.window?.close()
        }
        return .terminateCancel
    }

    /// Opt into secure coding for restorable state. Required on macOS 14+
    /// (otherwise NSApplication logs a runtime warning). We don't actually
    /// persist or restore window state — the placeholder window is rebuilt
    /// from scratch on each launch — so the only behaviour change is
    /// silencing the warning.
    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
        true
    }

    // MARK: - Main menu

    /// Resolves the user-facing app name from the bundle's Info.plist,
    /// preferring `CFBundleDisplayName` over `CFBundleName`. Falls back
    /// to a hard-coded literal for unbundled / test contexts.
    private func appDisplayName() -> String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
            ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String
            ?? "MCP Connector"
    }

    /// Build a standard macOS menu bar (App / Edit / Window) and wire it
    /// to `NSApp`. Window-list auto-population requires assigning the
    /// Window submenu to `NSApp.windowsMenu`.
    private func installMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        appMenuItem.submenu = buildAppMenu()
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        editMenuItem.submenu = buildEditMenu()
        mainMenu.addItem(editMenuItem)

        let windowMenu = buildWindowMenu()
        let windowMenuItem = NSMenuItem()
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
        // macOS auto-populates this submenu with the open-windows list.
        NSApp.windowsMenu = windowMenu
    }

    private func buildAppMenu() -> NSMenu {
        let name = appDisplayName()
        // The App menu's title is conventionally empty — macOS substitutes
        // the running app's name in bold automatically.
        let menu = NSMenu(title: "")

        menu.addItem(NSMenuItem(
            title: "About \(name)",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: ""
        ))
        menu.addItem(NSMenuItem.separator())

        menu.addItem(NSMenuItem(
            title: "Hide \(name)",
            action: #selector(NSApplication.hide(_:)),
            keyEquivalent: "h"
        ))

        let hideOthers = NSMenuItem(
            title: "Hide Others",
            action: #selector(NSApplication.hideOtherApplications(_:)),
            keyEquivalent: "h"
        )
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        menu.addItem(hideOthers)

        menu.addItem(NSMenuItem(
            title: "Show All",
            action: #selector(NSApplication.unhideAllApplications(_:)),
            keyEquivalent: ""
        ))
        menu.addItem(NSMenuItem.separator())

        menu.addItem(NSMenuItem(
            title: "Quit \(name)",
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        ))

        return menu
    }

    private func buildEditMenu() -> NSMenu {
        let menu = NSMenu(title: "Edit")

        menu.addItem(NSMenuItem(
            title: "Undo",
            action: Selector(("undo:")),
            keyEquivalent: "z"
        ))
        let redo = NSMenuItem(
            title: "Redo",
            action: Selector(("redo:")),
            keyEquivalent: "z"
        )
        redo.keyEquivalentModifierMask = [.command, .shift]
        menu.addItem(redo)
        menu.addItem(NSMenuItem.separator())

        menu.addItem(NSMenuItem(
            title: "Cut",
            action: #selector(NSText.cut(_:)),
            keyEquivalent: "x"
        ))
        menu.addItem(NSMenuItem(
            title: "Copy",
            action: #selector(NSText.copy(_:)),
            keyEquivalent: "c"
        ))
        menu.addItem(NSMenuItem(
            title: "Paste",
            action: #selector(NSText.paste(_:)),
            keyEquivalent: "v"
        ))

        let pasteMatch = NSMenuItem(
            title: "Paste and Match Style",
            action: #selector(NSTextView.pasteAsPlainText(_:)),
            keyEquivalent: "v"
        )
        pasteMatch.keyEquivalentModifierMask = [.command, .option, .shift]
        menu.addItem(pasteMatch)

        menu.addItem(NSMenuItem(
            title: "Delete",
            action: #selector(NSText.delete(_:)),
            keyEquivalent: ""
        ))
        menu.addItem(NSMenuItem(
            title: "Select All",
            action: #selector(NSText.selectAll(_:)),
            keyEquivalent: "a"
        ))
        menu.addItem(NSMenuItem.separator())

        // Find submenu — `performFindPanelAction:` with tag 1 is "Find…".
        // NSTextView responds to this by tag, so it works in any text view
        // (including the Logs tab) without us wiring custom handlers.
        let findItem = NSMenuItem(title: "Find", action: nil, keyEquivalent: "")
        let findMenu = NSMenu(title: "Find")
        let findEntry = NSMenuItem(
            title: "Find…",
            action: #selector(NSTextView.performFindPanelAction(_:)),
            keyEquivalent: "f"
        )
        findEntry.tag = 1
        findMenu.addItem(findEntry)
        findItem.submenu = findMenu
        menu.addItem(findItem)

        return menu
    }

    private func buildWindowMenu() -> NSMenu {
        let menu = NSMenu(title: "Window")

        menu.addItem(NSMenuItem(
            title: "Minimize",
            action: #selector(NSWindow.performMiniaturize(_:)),
            keyEquivalent: "m"
        ))
        menu.addItem(NSMenuItem(
            title: "Zoom",
            action: #selector(NSWindow.performZoom(_:)),
            keyEquivalent: ""
        ))
        menu.addItem(NSMenuItem.separator())

        menu.addItem(NSMenuItem(
            title: "Close",
            action: #selector(NSWindow.performClose(_:)),
            keyEquivalent: "w"
        ))
        menu.addItem(NSMenuItem.separator())

        menu.addItem(NSMenuItem(
            title: "Bring All to Front",
            action: #selector(NSApplication.arrangeInFront(_:)),
            keyEquivalent: ""
        ))

        return menu
    }
}
