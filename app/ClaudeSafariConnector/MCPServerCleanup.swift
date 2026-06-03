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
/// - Signal handlers MUST use only async-signal-safe functions per POSIX.
///   The `socketCStr` and `lockCStr` globals are plain UnsafeMutablePointer<CChar>
///   values allocated once and never freed (process-lifetime). The signal
///   handler reads them with raw pointer arithmetic and calls only
///   `unlink(2)` + `_exit(3)` — both async-signal-safe per POSIX.
///   No Swift runtime calls, no ARC operations, no closures with captures.
enum MCPServerCleanup {

    // MARK: - Internal state

    // Raw C-string pointers allocated once at `register(...)` time.
    // These outlive the process. The signal handler reads them without
    // going through the Swift runtime (no array bridging, no ARC).
    // `nonisolated(unsafe)` suppresses the Swift 6 concurrency warning
    // for mutable global state that is intentionally written once
    // before signal handlers are installed.
    nonisolated(unsafe) private static var socketCStr: UnsafeMutablePointer<CChar>? = nil
    nonisolated(unsafe) private static var lockCStr:   UnsafeMutablePointer<CChar>? = nil

    // MARK: - Public API

    /// Register the paths and install cleanup hooks. Call once from
    /// `runDirectStdioMCP()` after the mailbox's socket file is created.
    ///
    /// - Parameters:
    ///   - socketPath: Absolute path to `<uuid>.sock`.
    ///   - lockPath:   Absolute path to `<uuid>.sock.lock`.
    static func register(socketPath: String, lockPath: String) {
        // Allocate C strings in heap memory that outlives this call frame.
        // strdup(3) is async-signal-safe only in that the returned pointer
        // can be passed to unlink(2); we call strdup here, in normal context,
        // not in the signal handler.
        socketCStr = Darwin.strdup(socketPath)
        lockCStr   = Darwin.strdup(lockPath)

        // atexit handler — called on normal process exit (return from main,
        // exit(3), or C++ exception unwind). Not called for SIGKILL.
        // atexit runs in normal (non-signal) context so Swift calls are safe here.
        Darwin.atexit {
            MCPServerCleanup.unlinkBothRaw()
        }

        // SIGTERM — sent by launchd and most graceful-kill facilities.
        // Use sigaction(2) with a plain C function pointer so the handler is
        // async-signal-safe: only unlink(2) and _exit(3) are called.
        // The closure captures nothing (no ARC, no Swift runtime state).
        //
        // NOTE: Swift names the sigaction(2) syscall and the sigaction struct
        // identically in the Darwin module. Writing `Darwin.sigaction(sig, &sa, nil)`
        // when `sa` is a `sigaction` struct causes the compiler to resolve the call
        // as the struct's memberwise initializer. Work around the ambiguity by
        // passing the address via `withUnsafePointer(to:)`.
        //
        // sa_mask: mask SIGINT while the SIGTERM handler is running (and vice versa)
        // so that a signal arriving mid-handler does not re-enter unlink(2) on the
        // same C strings. unlink(2) is async-signal-safe and idempotent, so nested
        // delivery is benign in practice, but belt-and-braces is the App Store bar.
        var termMask = sigset_t()
        sigemptyset(&termMask)
        sigaddset(&termMask, SIGINT)
        var termAction = sigaction(
            __sigaction_u: unsafeBitCast(
                { (_: Int32) in
                    // async-signal-safe: only raw pointer reads + unlink(2) + _exit(3).
                    if let s = MCPServerCleanup.socketCStr { Darwin.unlink(s) }
                    if let l = MCPServerCleanup.lockCStr   { Darwin.unlink(l) }
                    Darwin._exit(128 + SIGTERM)
                } as @convention(c) (Int32) -> Void,
                to: __sigaction_u.self
            ),
            sa_mask: termMask,
            sa_flags: 0
        )
        _ = withUnsafePointer(to: &termAction) { sigaction(SIGTERM, $0, nil) }

        // SIGINT — Ctrl-C in a terminal.
        // Mask SIGTERM while the SIGINT handler runs (symmetric with the above).
        var intMask = sigset_t()
        sigemptyset(&intMask)
        sigaddset(&intMask, SIGTERM)
        var intAction = sigaction(
            __sigaction_u: unsafeBitCast(
                { (_: Int32) in
                    if let s = MCPServerCleanup.socketCStr { Darwin.unlink(s) }
                    if let l = MCPServerCleanup.lockCStr   { Darwin.unlink(l) }
                    Darwin._exit(128 + SIGINT)
                } as @convention(c) (Int32) -> Void,
                to: __sigaction_u.self
            ),
            sa_mask: intMask,
            sa_flags: 0
        )
        _ = withUnsafePointer(to: &intAction) { sigaction(SIGINT, $0, nil) }
    }

    /// Imperatively run the cleanup now (called at the end of `runDirectStdioMCP`
    /// after `mailbox.stop()` so the paths are gone before the process exits).
    /// Idempotent — `unlink` on an already-gone path returns `ENOENT`, which
    /// we ignore.
    ///
    /// ## Lockfile cleanup policy
    ///
    /// `IPCMailbox.stop()` deliberately leaves the lockfile PATH on disk so
    /// that a concurrent peer racing through `open(lockfile) → flock()` sees
    /// the same inode and contends correctly (see `stop()` for the full
    /// rationale). This call runs AFTER `stop()` has already closed the lock
    /// fd — releasing the flock — and after the socket file itself is removed.
    /// At that point no new process can race on this UUID's lockfile (the UUID
    /// is a 60-bit random value, collision-free in practice), so it is safe to
    /// unlink both paths here as part of the graceful-exit sweep.
    static func cleanupNow() {
        unlinkBothRaw()
    }

    // MARK: - Internal

    /// Unlink both files using the raw C-string pointers. Uses only
    /// async-signal-safe POSIX calls so it is safe to call from a signal handler.
    private static func unlinkBothRaw() {
        if let s = socketCStr { _ = Darwin.unlink(s) }
        if let l = lockCStr   { _ = Darwin.unlink(l) }
    }
}
