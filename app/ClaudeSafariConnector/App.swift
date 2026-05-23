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
    static func main() {
        if stdinSuggestsMCPMode() {
            runMCPServerMode()
        } else {
            runUIMode()
        }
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

    // MARK: - MCP-server mode

    private static func runMCPServerMode() {
        // Re-exec ourselves with the responsibility_spawnattrs_setdisclaim
        // spawn attribute so that TCC attributes Apple Event requests to our
        // bundle (com.rungie.claude-in-safari) rather than to the upstream
        // terminal that launched us (iTerm, Claude Code's Node host, etc.).
        // This must run BEFORE any IPC setup or TCC-relevant call.
        DisclaimRelaunch.disclaimAndRelaunchIfNeeded()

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
        //
        // This registration must happen AFTER DisclaimRelaunch so we are in
        // the disclaimed child process (the one TCC attributes to our bundle);
        // registering in the parent before re-exec would register on the wrong
        // PID and the notification would never arrive.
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

    // MARK: - Startup reaper

    /// Connect-probe reaper: scans `<mailboxesDir>/*.sock` and unlinks any
    /// socket whose peer is no longer accepting connections. This is the
    /// authoritative cleanup path for processes killed with SIGKILL.
    ///
    /// - ECONNREFUSED or ENOENT → peer gone; unlink `.sock` and `.sock.lock`.
    /// - Successful connect → peer alive; close immediately, leave alone.
    /// - Other errors → log and leave alone (conservative).
    /// Internal visibility so tests can call this directly via `@testable import`.
    static func reaperSweep(mailboxesDir: URL, logger: Logger) {
        let fm = FileManager.default
        guard let contents = try? fm.contentsOfDirectory(
            at: mailboxesDir,
            includingPropertiesForKeys: nil
        ) else { return }

        let sockFiles = contents.filter { $0.pathExtension == "sock" }
        for sockURL in sockFiles {
            let path = sockURL.path
            let s = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            guard s >= 0 else { continue }

            var addr = sockaddr_un()
            addr.sun_family = sa_family_t(AF_UNIX)
            guard path.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else {
                close(s); continue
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
            if result == 0 {
                // Immediate connect — peer is alive. Leave it alone.
                close(s)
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
                // same pattern used in IPCMailbox.flockSyscall.
                let flockFn: @convention(c) (Int32, Int32) -> Int32 = {
                    let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!
                    return unsafeBitCast(sym, to: (@convention(c) (Int32, Int32) -> Int32).self)
                }()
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
                        continue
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
                    continue
                }
                let flockResult = flockFn(lockFd, LOCK_EX | LOCK_NB)
                if flockResult == 0 {
                    // We acquired the lock — the previous owner is gone.
                    // Keep the lock held until AFTER both unlinks so a racing
                    // peer cannot bind between our unlock and our unlink.
                    // Closing the fd releases the lock atomically.
                    logger.info("Reaper: unlinking stale socket at \(path, privacy: .public)")
                    try? fm.removeItem(atPath: path)
                    try? fm.removeItem(atPath: lockPath)
                    Darwin.close(lockFd)
                } else if errno == EWOULDBLOCK {
                    // Peer is alive and holds the lock — leave it alone.
                    Darwin.close(lockFd)
                    logger.info(
                        "Reaper: lock held by live peer at \(path, privacy: .public); skipping"
                    )
                } else {
                    // Unexpected flock error — unknown state; do NOT unlink.
                    let e = errno
                    Darwin.close(lockFd)
                    logger.warning(
                        "Reaper: flock errno=\(e, privacy: .public) for \(path, privacy: .public); skipping (unknown state)"
                    )
                }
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
        win.title = "Claude Safari Connector"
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
            ?? "Claude Safari Connector"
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
