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
///    `claude mcp add ... ClaudeSafariConnector`, our stdin is a pipe
///    (FIFO). `stdinIsPipe()` detects this specifically. We then run the
///    JSON-RPC server on stdin/stdout and never bring up an
///    NSApplication.
///
/// 2. **UI mode:** When the user opens the .app from /Applications or via
///    the Finder, stdin is /dev/null (a character device), and from a
///    Terminal it's a TTY. In neither case is stdin a pipe, so we fall
///    through to NSApplication that hosts the SwiftUI scaffold.
///
/// We deliberately use the lower-level `@main` on a struct (rather than
/// SwiftUI's `App` protocol) because SwiftUI's main can't easily branch on
/// "are we a daemon?" semantics. UI mode hands off to `NSApplicationMain`
/// after the branch.
///
/// The earlier `isatty(0) == 0` heuristic misclassified Finder
/// double-clicks (stdin = /dev/null) as MCP mode, which silently
/// suppressed the UI. Detecting a pipe explicitly via `fstat` is the
/// correct discriminator: only Claude Code's spawn gives us a FIFO on
/// stdin.
@main
struct ClaudeSafariConnectorApp {
    static func main() {
        if stdinIsPipe() {
            runMCPServerMode()
        } else {
            runUIMode()
        }
    }

    /// Returns true iff stdin is a pipe (FIFO, named or anonymous).
    ///
    /// This is the signature of being launched as a child process whose
    /// stdio has been wired to a parent (e.g. Claude Code's MCP spawn).
    /// Finder launches give us /dev/null (a character device); Terminal
    /// launches give us a TTY. Neither is a FIFO, so both fall through
    /// to UI mode.
    private static func stdinIsPipe() -> Bool {
        var st = stat()
        guard fstat(STDIN_FILENO, &st) == 0 else { return false }
        // S_IFMT masks the file-type bits; S_IFIFO indicates a pipe.
        return (st.st_mode & S_IFMT) == S_IFIFO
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

        let launcher = BrowserLauncher(mailbox: mailbox)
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
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            launcher: launcher,
            inputBridge: inputBridge,
            windowBridge: windowBridge
        )

        let server = MCPServer(registry: registry, dispatcher: dispatcher, mailbox: mailbox)
        server.run()
        // run() returns on stdin EOF.
        mailbox.stop()
    }

    // MARK: - UI mode

    private static func runUIMode() {
        // Bring up a vanilla NSApplication hosting the SwiftUI ContentView.
        // P12 will swap in the real settings/permissions UI.
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }
}

/// Minimal app delegate: build a single window and host the placeholder
/// SwiftUI view. P12 replaces this with the real settings UI.
private final class AppDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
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
