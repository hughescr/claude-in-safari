import Foundation
import os.log

// MARK: - UIWindowClaim

/// A shared advisory lock that lets exactly one MCP-server process own the
/// right to show the connector window.
///
/// When the toolbar button is clicked the Darwin notification
/// `showUINotificationName` is broadcast to *every* live MCP-server process.
/// Without coordination each process would call `navigateTo(.status)` and
/// build its own window, resulting in N windows for N live processes.
///
/// `UIWindowClaim` serialises that race: the first process to call
/// `tryAcquire()` wins the `flock(LOCK_EX | LOCK_NB)` on a shared lock file
/// in the App Group container. Every other process gets `EWOULDBLOCK` and
/// stands down silently. The winner holds the lock for the window's lifetime;
/// when the window closes, `release()` unlocks so the next click can re-claim
/// (by this process or any other).
///
/// **Lock file path**: `<App Group container>/ui-window.lock`
///
/// **OS-level safety guarantee**: if the window-owner process crashes or is
/// killed with SIGKILL the kernel releases all open file descriptors, which
/// releases the `flock` automatically — no stale lock is possible.
///
/// **Fallback**: if the App Group container is unavailable (`containerURL`
/// returns `nil`), `tryAcquire()` always returns `true` — better to show a
/// window than nothing. The caller is responsible for any additional fallback
/// logging.
final class UIWindowClaim {

    // MARK: - Constants

    static let lockFileName = "ui-window.lock"

    // MARK: - State

    /// The file descriptor for the shared lock file. `-1` when the lock file
    /// could not be opened (App Group unavailable or `open(2)` failed).
    private let fd: Int32

    private let logger = Logger(
        subsystem: "com.rungie.claude-in-safari",
        category: "UIWindowClaim"
    )

    // MARK: - Init

    /// Open (or create) the lock file at `path`.
    ///
    /// - Parameter path: Absolute path to the lock file. Callers derive this
    ///   from the App Group container; pass `nil` to construct a claim that
    ///   always succeeds (fallback when the container is unavailable).
    init(lockFilePath path: String?) {
        guard let path else {
            // App Group unavailable — degrade gracefully by using fd == -1.
            // tryAcquire() will always return true in this case.
            fd = -1
            logger.warning(
                "UIWindowClaim: App Group container unavailable — falling back to unconditional acquire"
            )
            return
        }

        // O_CREAT | O_RDWR: create the file if absent, open for read/write.
        // O_CLOEXEC: don't leak the fd into child processes.
        // 0o600: owner read/write only.
        // We deliberately omit O_NOFOLLOW here: the lock file's containing
        // directory (the App Group container) is owned by the OS and cannot
        // be replaced with a symlink by an attacker, so the symlink-attack
        // surface is negligible for this advisory lock.
        let rawFd = Darwin.open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        if rawFd < 0 {
            let e = errno
            logger.error(
                "UIWindowClaim: open(\(path, privacy: .public)) failed errno=\(e, privacy: .public) — falling back to unconditional acquire"
            )
            fd = -1
        } else {
            fd = rawFd
            logger.debug("UIWindowClaim: opened lock fd=\(rawFd, privacy: .public) at \(path, privacy: .public)")
        }
    }

    deinit {
        if fd >= 0 {
            Darwin.close(fd)
        }
    }

    // MARK: - Acquire / release

    /// Attempt a non-blocking exclusive lock on the shared lock file.
    ///
    /// - Returns: `true` if this process now owns the window claim;
    ///   `false` if another process already owns it.
    ///
    /// When `fd == -1` (App Group unavailable), always returns `true`.
    func tryAcquire() -> Bool {
        guard fd >= 0 else {
            logger.warning("UIWindowClaim: fd unavailable — returning true (unconditional acquire)")
            return true
        }

        // Swift's name resolution prefers the C struct `struct flock` (used
        // by `fcntl F_SETLK`) over the BSD `flock(2)` syscall whenever both
        // share the name `flock`. Resolve via dlsym — the same pattern used
        // by `SocketLockFile` / `mcpFlockSyscall` and the reaper in `App.swift`.
        //
        // `RTLD_DEFAULT` is represented as bitPattern -2 on Darwin.
        // `force_unwrap` is safe: `flock` is a libSystem symbol present on
        // every macOS we support (13.0+).
        let flockFn: @convention(c) (Int32, Int32) -> Int32 = {
            let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!
            return unsafeBitCast(sym, to: (@convention(c) (Int32, Int32) -> Int32).self)
        }()

        let result = flockFn(fd, LOCK_EX | LOCK_NB)
        if result == 0 {
            logger.info("UIWindowClaim: acquired exclusive lock")
            return true
        }
        let e = errno
        if e == EWOULDBLOCK {
            logger.info("UIWindowClaim: lock held by another process — standing down")
            return false
        }
        // Unexpected error — degrade gracefully by claiming the window rather
        // than silently doing nothing (a visible window on an unexpected error
        // is better than no window at all).
        logger.warning(
            "UIWindowClaim: flock() returned unexpected errno=\(e, privacy: .public) — proceeding as acquired"
        )
        return true
    }

    /// Release the exclusive lock so another process (or this one, on the
    /// next click) can acquire the window claim.
    ///
    /// Call this in `windowWillClose` so the lock is released when the user
    /// closes the window. The OS also releases the lock automatically if the
    /// process exits or crashes.
    func release() {
        guard fd >= 0 else { return }

        let flockFn: @convention(c) (Int32, Int32) -> Int32 = {
            let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!
            return unsafeBitCast(sym, to: (@convention(c) (Int32, Int32) -> Int32).self)
        }()

        let result = flockFn(fd, LOCK_UN)
        if result == 0 {
            logger.info("UIWindowClaim: released lock")
        } else {
            let e = errno
            logger.warning("UIWindowClaim: flock(LOCK_UN) errno=\(e, privacy: .public)")
        }
    }

    // MARK: - Factory

    /// Build a claim whose lock file lives in the App Group container.
    ///
    /// Returns a claim that degrades gracefully (unconditional acquire) when
    /// the container is unavailable.
    static func makeForAppGroup(appGroupId: String) -> UIWindowClaim {
        let path: String?
        if let container = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: appGroupId
        ) {
            path = container.appendingPathComponent(lockFileName).path
        } else {
            path = nil
        }
        return UIWindowClaim(lockFilePath: path)
    }
}
