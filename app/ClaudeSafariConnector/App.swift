import Foundation
import Darwin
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
        let logger = Logger(subsystem: "com.rungie.claude-in-safari", category: "Main")
        logger.info("Starting in MCP-server mode")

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

        // Resolve the App-Group socket path. If unavailable we still start
        // the MCP server (so `tools/list` works) but every `tools/call`
        // will fail with `browser_unavailable` — which is the right
        // behavior for a misconfigured group (e.g. a dev build without
        // proper signing). Fall back to a TMPDIR socket path that nothing
        // else will connect to; the existing `mailbox.start()` failure
        // path is already non-fatal.
        let socketURL: URL
        if let resolved = MailboxLocation.socketURL(appGroupId: AppConstants.appGroupId) {
            socketURL = resolved
        } else {
            FileHandle.standardError.write(
                Data("Warning: App Group container unavailable; mailbox will be inert (tools/call will return browser_unavailable)\n".utf8)
            )
            socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("claude-safari-connector-\(UUID().uuidString).sock")
        }
        let mailbox = IPCMailbox(socketURL: socketURL)
        do {
            try mailbox.start()
        } catch {
            logger.error("Mailbox failed to start: \(String(describing: error), privacy: .public)")
            // Non-fatal: tools/list can still work.
        }

        // Wire the native bridges. CGEventBridge synthesizes mouse/keyboard
        // events for the `computer` tool's click / drag / type / key
        // actions; AppleScriptBridge resizes the front Safari window for
        // `resize_window` (Safari's WebExtension `windows.update` doesn't
        // honor size changes from a Web Extension context, so we drive
        // the window from the host app via Apple Events).
        // LiveSafariPageBridge captures the active Safari page screenshot
        // for `computer { action: "screenshot" }` via the native
        // SFSafariPage API, bypassing the JS captureVisibleTab path that
        // was timing out at 30 s on Safari 26.
        //
        // All bridges check their respective TCC permissions per call and
        // throw a `BridgeError` when not granted or when the target is
        // unavailable; the dispatcher converts those to the appropriate
        // MCP response codes (`permission_denied`, `browser_unavailable`,
        // etc.) carrying a hint pointing the user at the remediation.
        let inputBridge: InputEventBridge = CGEventBridge()
        let windowBridge: WindowControlBridge = AppleScriptBridge()
        let safariBridge: SafariPageBridge = LiveSafariPageBridge()
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: inputBridge,
            windowBridge: windowBridge,
            safariBridge: safariBridge
        )

        let server = MCPServer(registry: registry, dispatcher: dispatcher)
        server.run()
        // run() returns on stdin EOF.
        mailbox.stop()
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
