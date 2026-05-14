import Foundation
import Darwin
import os.log
import AppKit
import SwiftUI
import Carbon

/// Process entry point.
///
/// The same executable serves two roles:
///
/// 1. **MCP-server mode (stdio):** When Claude Code spawns us with
///    `claude mcp add ... ClaudeSafariConnector`, our stdin is wired to
///    the parent process. `stdinSuggestsMCPMode()` detects this. We then
///    run the JSON-RPC server on stdin/stdout and never bring up an
///    NSApplication.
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

        // Prime the Apple Events / Automation TCC entry so tccd can show the
        // consent prompt before the first real Apple Event fires.
        //
        // The MCP dispatch loop (MCPServer.run) blocks on raw stdin reads and
        // never calls NSApp.run(), so the AppKit run loop is not running in
        // MCP mode. tccd needs the process to be able to display UI (satisfied
        // by .accessory above) AND needs to execute this call with
        // askUserIfNeeded:true so it can post the system dialog.
        //
        // We run this on a background thread so the main thread stays free for
        // any AppKit machinery tccd may drive. The semaphore blocks here until
        // the permission check (and any user interaction) completes before we
        // start the IPC infrastructure.
        primeTCCAppleEvents(logger: logger)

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
        server.run()
        // run() returns on stdin EOF.
        mailbox.stop()
        // Best-effort own-socket cleanup (also handled by atexit).
        MCPServerCleanup.cleanupNow()
    }

    // MARK: - TCC prime

    /// Forces the Apple Events / Automation TCC consent prompt to appear
    /// (if not already determined) before the first real Apple Event fires.
    ///
    /// The MCP dispatch loop never calls `NSApp.run()`, so the AppKit event
    /// loop is not running. We must call `AEDeterminePermissionToAutomateTarget`
    /// with `askUserIfNeeded: true` explicitly at startup; otherwise tccd
    /// silently denies the first in-band AE request (error -600) because
    /// there is no pending prompt it could have shown.
    ///
    /// The call runs on a `DispatchQueue.global` thread so any AppKit machinery
    /// tccd uses to host the dialog can execute freely. A `DispatchSemaphore`
    /// blocks here until the result is known.
    private static func primeTCCAppleEvents(logger: Logger) {
        let safariBundleId = "com.apple.Safari"
        guard let idData = safariBundleId.data(using: .utf8) else { return }

        let sema = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInitiated).async {
            var targetDesc = AEAddressDesc()
            let createStatus: OSStatus = idData.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return OSStatus(errAEDescNotFound) }
                return OSStatus(
                    AECreateDesc(
                        DescType(typeApplicationBundleID),
                        base,
                        idData.count,
                        &targetDesc
                    )
                )
            }
            guard createStatus == noErr else {
                logger.warning("primeTCCAppleEvents: AECreateDesc failed (\(createStatus, privacy: .public)); skipping")
                sema.signal()
                return
            }
            defer { AEDisposeDesc(&targetDesc) }

            let status = AEDeterminePermissionToAutomateTarget(
                &targetDesc,
                DescType(typeWildCard),
                DescType(typeWildCard),
                true  // askUserIfNeeded — show the consent dialog if not yet determined
            )
            switch status {
            case noErr:
                logger.info("primeTCCAppleEvents: Apple Events permission granted for \(safariBundleId, privacy: .public)")
            case OSStatus(errAEEventNotPermitted):
                logger.warning("primeTCCAppleEvents: Apple Events denied for \(safariBundleId, privacy: .public)")
            case OSStatus(procNotFound):
                logger.info("primeTCCAppleEvents: Safari not running; permission will be determined on first use")
            default:
                logger.info("primeTCCAppleEvents: status=\(status, privacy: .public) for \(safariBundleId, privacy: .public)")
            }
            sema.signal()
        }
        sema.wait()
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
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }
}

/// Minimal app delegate: build a single window and host the placeholder
/// SwiftUI view.
private final class AppDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Install the standard macOS main menu so Cmd-Q, Cmd-H, Cmd-W,
        // Cmd-M, Cmd-C, Cmd-A, etc. all work. NSApplication doesn't
        // synthesize a default menu bar — without an `NSApp.mainMenu`
        // every standard keyboard shortcut is dead because shortcuts are
        // dispatched through menu items. We can't switch to SwiftUI's
        // `@main App` (which would auto-build a menu) because the
        // dual-mode entry needs our own `static func main()` that branches
        // on stdin (MCP-server vs. UI), so we build the menu by hand.
        installMainMenu()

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
        win.setContentSize(NSSize(width: 700, height: 500))
        win.minSize = NSSize(width: 600, height: 400)
        win.center()
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        self.window = win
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

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    /// Opt into secure coding for restorable state. Required on macOS 14+
    /// (otherwise NSApplication logs a runtime warning). We don't actually
    /// persist or restore window state — the placeholder window is rebuilt
    /// from scratch on each launch — so the only behaviour change is
    /// silencing the warning.
    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
        true
    }
}
