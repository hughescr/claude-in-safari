import Foundation

// MARK: - Startup sweep (worker)
//
// The worker's socket/lock reaper (`ClaudeSafariConnectorApp.reaperSweep`) is
// O(directory size): one connect-probe, flock and unlink per stale entry. With
// tens of thousands of orphans it took ~21 s, and because it used to run
// BEFORE the accept listener and XPC listener came up, the first demand-launch
// wakeup timed out. The sweep is bulk housekeeping, not a precondition for
// serving, so it now runs on a utility-QoS queue AFTER both listeners are
// serving (`WorkerStartup.serveThenSweep`).
//
// What must NOT be deferred: nothing in the sweep. The only thing that has to
// be clean before binding is a stale `worker.accept.sock`, and
// `MCPSocketListenerBringup.bind` already does that itself: under the
// identity-verified flock on `worker.accept.sock.lock` it removes whatever
// socket file is left behind, and a LIVE prior worker (flock contended) makes
// the bind fail with `addressInUse` instead. The sweep therefore never touches
// the accept socket in worker mode (`workerStartupSweepFilter`).

/// How a reaper sweep decides that a socket has no live owner.
enum ReaperStrategy: Equatable {
    /// Connect-probe the socket, and only when the probe says the peer is gone
    /// take the sidecar flock and unlink. For callers that sweep synchronously,
    /// before they create sockets of their own (the MCP-server startup reaper).
    /// A probe can be accepted by a live listener as a client connection, so this
    /// is NOT safe beside owners that are starting up.
    case probeThenLock
    /// Never probe. Take the sidecar flock (identity-verified, never created)
    /// and unlink under it; a contended lock means a live owner, so skip. A
    /// socket with no sidecar is skipped. Safe to run concurrently with live
    /// session owners: it is the worker's startup sweep.
    case lockOnly
}

/// What a reaper sweep did. `skipped*` count files, not candidates: a removed
/// socket whose sidecar was too recent counts once in `socketsRemoved` and once
/// in `skippedRecent`.
struct ReaperSummary: Equatable {
    /// Directory entries listed before filtering.
    var listed = 0
    /// Socket/sidecar candidates (after the owner filter, normalized to the
    /// socket path and de-duplicated) that the sweep started examining.
    var scanned = 0
    var socketsRemoved = 0
    var locksRemoved = 0
    /// A live peer: the connect-probe succeeded or it holds the sidecar flock.
    var skippedHeld = 0
    /// A sidecar younger than `reaperLockMinimumAge`.
    var skippedRecent = 0
    /// Stable rendezvous names that are never unlinked (`worker.accept.sock`).
    var skippedReserved = 0
    /// Unknown state (probe timeout, unexpected errno, symlink, identity
    /// mismatch, or, in `.lockOnly`, a socket with no lockable sidecar): left alone.
    var skippedOther = 0
    /// The sweep stopped early (idle-exit); the next launch continues.
    var cancelled = false
    var duration: TimeInterval = 0

    var skipped: Int { skippedHeld + skippedRecent + skippedReserved + skippedOther }

    var logLine: String {
        "Reaper summary: listed=\(listed) scanned=\(scanned) sockets-removed=\(socketsRemoved) "
            + "locks-removed=\(locksRemoved) skipped=\(skipped) "
            + "(held=\(skippedHeld) recent=\(skippedRecent) reserved=\(skippedReserved) other=\(skippedOther)) "
            + "cancelled=\(cancelled) duration=\(String(format: "%.3f", duration))s"
    }
}

/// Lets the idle-exit path stop a running sweep safely. The sweep runs each
/// entry through `runEntry`, which holds the lock for that entry; `cancel()`
/// takes the same lock, so it returns only once the in-flight entry has
/// finished (a few syscalls, with no probe) and no further entry will start.
/// `exit(0)` after `cancel()` therefore never lands mid-unlink. Whatever the
/// sweep did not reach stays on disk for the next launch.
final class SweepControl: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false

    /// Runs `body` unless cancelled. Returns false (without running it) once
    /// `cancel()` has been called.
    func runEntry(_ body: () -> Void) -> Bool {
        lock.withLock {
            guard !cancelled else { return false }
            body()
            return true
        }
    }

    func cancel() {
        lock.withLock { cancelled = true }
    }
}

enum WorkerStartup {
    /// Runs the startup sweep somewhere off the caller's thread. Injectable so
    /// tests choose when (and whether) the sweep runs, with no timing.
    typealias SweepScheduler = (@escaping () -> Void) -> Void

    /// Production scheduler: a utility-QoS serial queue, so the sweep never
    /// competes with the accept/session threads or the main run loop.
    static func utilitySweepScheduler() -> SweepScheduler {
        let queue = DispatchQueue(label: "com.rungie.claude-in-safari.worker.reaper", qos: .utility)
        return { work in queue.async(execute: work) }
    }

    /// The worker's idle-exit action: stop the sweep first (returns once its
    /// in-flight entry finished, so the exit never lands mid-unlink), then
    /// terminate. Whatever the sweep did not reach is left for the next launch.
    /// `WorkerSessionManager` has already latched `shuttingDown` under its
    /// session lock before calling this, so it refuses new sessions for the
    /// whole time `cancel()` may block: nothing can be admitted into a process
    /// that is about to exit.
    static func idleExit(cancelling control: SweepControl, then terminate: @escaping () -> Void = { exit(0) }) -> () -> Void {
        {
            control.cancel()
            terminate()
        }
    }

    /// Bring the worker up in the only order that keeps a cold launch
    /// responsive: bind the accept listener (throws on failure so the caller
    /// can exit), THEN resume the wakeup listener (its ack promises the
    /// rendezvous is bound), THEN hand the bulk sweep to `scheduleSweep`.
    static func serveThenSweep(
        manager: WorkerSessionManager,
        acceptURL: URL,
        resumeWakeupListener: () -> Void,
        scheduleSweep: SweepScheduler,
        sweep: @escaping () -> Void
    ) throws {
        try manager.startAcceptLoop(acceptURL: acceptURL)
        resumeWakeupListener()
        scheduleSweep(sweep)
    }
}
