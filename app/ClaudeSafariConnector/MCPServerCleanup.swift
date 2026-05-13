import Darwin
import Foundation

/// Best-effort socket cleanup on graceful process exit.
///
/// Registers an `atexit` handler and POSIX signal handlers for SIGTERM / SIGINT
/// that unlink the per-MCP-server socket and its sidecar lock file.
///
/// ## Limitations
///
/// - SIGKILL bypasses all handlers. The startup reaper in `App.swift`
///   (`reaperSweep`) is the authoritative cleanup path for forcibly-killed
///   processes.
/// - `atexit` handlers are *not* re-entrant with each other; the handler
///   itself is idempotent (double-unlink is benign).
/// - Signal handlers must use only async-signal-safe functions. We call
///   `unlink(2)` (signal-safe per POSIX) and avoid Foundation / Swift
///   runtime calls.
enum MCPServerCleanup {

    // MARK: - Internal state

    // C strings stored as static storage that outlive the process lifetime.
    // Signal handlers are not allowed to call malloc or use Swift classes,
    // so we store the paths in fixed-size C-string buffers.
    //
    // Max Unix socket path length on macOS is 104 bytes (sun_path field of
    // sockaddr_un). We use 256 bytes to give room for the lock suffix.
    private static var socketPathBuf: [CChar] = .init(repeating: 0, count: 256)
    private static var lockPathBuf:   [CChar] = .init(repeating: 0, count: 256)

    // MARK: - Public API

    /// Register the paths and install cleanup hooks. Call once from
    /// `runMCPServerMode()` after the mailbox's socket file is created.
    ///
    /// - Parameters:
    ///   - socketPath: Absolute path to `<uuid>.sock`.
    ///   - lockPath:   Absolute path to `<uuid>.sock.lock`.
    static func register(socketPath: String, lockPath: String) {
        // Copy paths into the static C-string buffers. Truncate silently if
        // longer than the buffer (the macOS 104-byte limit makes this
        // practically unreachable for App Group paths).
        _ = socketPath.withCString { src -> size_t in strlcpy(&socketPathBuf, src, socketPathBuf.count) }
        _ = lockPath.withCString   { src -> size_t in strlcpy(&lockPathBuf,   src, lockPathBuf.count)   }

        // atexit handler — called on normal process exit (return from main,
        // exit(3), or C++ exception unwind). Not called for SIGKILL.
        Darwin.atexit {
            MCPServerCleanup.unlinkBoth()
        }

        // SIGTERM — sent by launchd and most graceful-kill facilities.
        Darwin.signal(SIGTERM, SIG_IGN) // First suppress default action.
        Darwin.signal(SIGTERM) { _ in
            MCPServerCleanup.unlinkBoth()
            // Re-raise so the process still exits with the right status
            // (callers that `wait4`-based on signal exit code need this).
            Darwin.signal(SIGTERM, SIG_DFL)
            Darwin.raise(SIGTERM)
        }

        // SIGINT — Ctrl-C in a terminal.
        Darwin.signal(SIGINT) { _ in
            MCPServerCleanup.unlinkBoth()
            Darwin.signal(SIGINT, SIG_DFL)
            Darwin.raise(SIGINT)
        }
    }

    /// Imperatively run the cleanup now (called at the end of `runMCPServerMode`
    /// after `mailbox.stop()` so the paths are gone before the process exits).
    /// Idempotent — `unlink` on an already-gone path returns `ENOENT`, which
    /// we ignore.
    static func cleanupNow() {
        unlinkBoth()
    }

    // MARK: - Internal

    /// Unlink both the socket and the lock files. Uses only async-signal-safe
    /// POSIX calls so it is safe to call from a signal handler.
    private static func unlinkBoth() {
        _ = Darwin.unlink(socketPathBuf)
        _ = Darwin.unlink(lockPathBuf)
    }
}
