import Foundation
import Darwin
import os.log

/// Server-side IPC mailbox.
///
/// Owns a Unix domain socket inside the App Group container. The .app
/// (this side) `bind`/`listen`s; the .appex's `MailboxClient` (P10) connects.
/// At most one client at a time per mailbox — which is the correct model:
/// the .appex opens one transient connection per FRAGMENT and writes one
/// frame on it. Multiple MCP server processes each own their own
/// `IPCMailbox` instance, bound at distinct per-UUID paths under
/// `<App Group>/mailboxes/`. The mailbox never writes to its peer.
///
/// Threading model:
///  - All socket I/O runs on a dedicated `DispatchQueue` (`ipcQueue`).
///  - Each frame is one fragment; the mailbox's `FragmentReassembler`
///    (which outlives the transient connections) rebuilds each envelope,
///    which is then routed to the dispatcher's `awaitResponse(id:)`, the
///    `onEnvelope` hook, or a `receiveAny()` waiter.
///  - Public surface is `actor`-free for now to keep callsite ergonomics
///    simple (Swift 5.9). Internal state mutation is serialized via the
///    `ipcQueue`.
final class IPCMailbox: @unchecked Sendable {

    // MARK: - Public callbacks

    /// Invoked on `ipcQueue` when a peer connects.
    var onConnect: (() -> Void)?
    /// Invoked on `ipcQueue` when the active peer disconnects.
    var onDisconnect: (() -> Void)?
    /// Invoked on `ipcQueue` for every successfully decoded inbound envelope.
    var onEnvelope: ((Envelope) -> Void)?

    // MARK: - Public state (read-only externally)

    /// True iff the mailbox is actively listening for incoming connections.
    /// False before `start()` is called and after `stop()`. Used by
    /// `ToolDispatcher` to skip the cold-launch pre-check when the mailbox
    /// was never started (e.g. in unit tests that only exercise the native
    /// dispatch fast-path).
    var isListening: Bool {
        ipcQueue.sync { listenFd >= 0 }
    }

    /// Test-only: snapshot of `pendingClientFds` count.  Accessed via
    /// `@testable import` in `IPCMailboxTests` to assert drain-on-stop
    /// semantics without exposing the mutable array itself.
    var pendingClientFds: [Int32] {
        ipcQueue.sync { _pendingClientFds }
    }

    /// True iff a peer is currently connected.
    private(set) var isConnected: Bool = false

    /// Number of startup hellos delivered so far: the background page's
    /// UNDIRECTED hello (`mcpUuid == nil`), which it sends each time it opens
    /// its `connectNative` port — on boot and on every port reconnect — and
    /// which the appex broadcasts to every socket in `<App Group>/mailboxes/`.
    /// Directed hellos (first contact with this server, sent only after the
    /// page received one of our requests) and heartbeats do not count.
    ///
    /// A startup hello means the page is now subscribed to `port.onMessage`,
    /// so a `dispatchMessage` sent before it may have been dropped. Callers
    /// read `startupHelloGeneration` before sending and then
    /// `waitForStartupHello(after:timeout:)` to learn about a hello that
    /// arrived since — whether it arrived before or after they started
    /// waiting, and whatever connections came and went in between. Only
    /// touched on `ipcQueue`.
    private var helloGeneration: UInt64 = 0

    /// Current startup-hello generation (see `helloGeneration`).
    var startupHelloGeneration: UInt64 {
        ipcQueue.sync { helloGeneration }
    }

    // MARK: - Private state

    /// Set to `true` the first time a client is accepted and never reset.
    /// Used exclusively by `waitForFirstConnection(timeout:)` to decide
    /// whether a caller should park or return immediately.
    ///
    /// Note: `awaitResponse` and `receiveAny` do NOT use this flag. The
    /// .appex connection is transient — `SafariWebExtensionHandler` creates
    /// a new `MailboxClient` per `beginRequest` call, so "was connected,
    /// is now disconnected" is NORMAL between tool invocations. Those
    /// methods always park and wait for a response or timeout.
    private var hasEverBeenConnected: Bool = false

    private let socketURL: URL

    /// The file-system path of the socket this mailbox owns.
    /// Exposed so `App.swift` can register the path with the atexit/signal
    /// cleanup handler after `start()` succeeds.
    var socketPath: String { socketURL.path }

    private let ipcQueue = DispatchQueue(label: "com.rungie.claude-in-safari.ipc")
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                category: "IPCMailbox")

    private var listenFd: Int32 = -1
    private var clientFd: Int32 = -1

    /// Accepted client fds waiting to be promoted to `clientFd` once the
    /// current peer disconnects. Under Phase 3 parallel tool calls the .appex
    /// JS fires multiple `beginRequest` invocations concurrently; each creates
    /// a fresh `MailboxClient` that connects to this socket to post its
    /// response. All of them complete the TCP handshake (kernel backlog holds
    /// them), but the host can only serve one active connection at a time.
    /// Rather than closing (rejecting) the second-arriving fd we queue it here
    /// and promote it in `_closeClientLocked` when the first peer disconnects.
    ///
    /// FIFO order is preserved: connections are queued and drained in arrival
    /// order so no sender is indefinitely starved.
    ///
    /// Capped at `maxPendingClientFds` (16) so a burst cannot exhaust fds.
    /// When it is full the mailbox stops ACCEPTING (the listen source is
    /// suspended; see `acceptPaused`) instead of accepting and closing: a
    /// sender whose small frame fit in the socket buffer would otherwise see
    /// a successful write while its fragment was dropped unread. Further
    /// connections wait in the kernel listen queue (`listenBacklog`); when
    /// that is full too, `connect(2)` fails with `ECONNREFUSED`, which the
    /// appex retries briefly and then reports as undeliverable.
    private var _pendingClientFds: [Int32] = []
    /// Maximum number of accepted-but-not-yet-promoted client fds we hold.
    /// See `_pendingClientFds`.
    private static let maxPendingClientFds = 16
    /// True while the listen source is suspended because
    /// `_pendingClientFds` is full. Only touched on `ipcQueue`.
    private var acceptPaused = false
    /// Kernel listen queue length (`SOMAXCONN`). Every fragment the appex
    /// forwards is its own connection, so a burst of concurrent messages can
    /// queue many connections at once; the old value of 8 refused them.
    static let listenBacklog: Int32 = SOMAXCONN

    private var listenSource: DispatchSourceRead?
    private var readSource: DispatchSourceRead?

    /// Advisory exclusive lock fd (Fix-up #15). Held for the lifetime of
    /// the mailbox to mediate the bind→listen race window across multiple
    /// .app instances. Whoever holds the flock on `<socketURL>.lock` is
    /// the canonical owner of the listener path; unlink + bind happen
    /// strictly under the lock, so two processes cannot both think they
    /// own the path. The OS releases the flock when this fd is closed
    /// (or when the process exits abnormally), so a crashed instance
    /// cleans up automatically without operator intervention.
    private var lockFd: Int32 = -1

    /// Inbound byte buffer; we accumulate here until a full frame is available.
    private var inboundBuffer = Data()

    /// One generic-receive waiter. Identified by a UUID so each
    /// `receiveAny(timeout:)` call's timeout closure resumes ITS continuation
    /// — not whatever continuation happens to be at the FIFO head when the
    /// timeout fires. Without this id, Call A's timeout could wake up Call B's
    /// waiter, corrupting both callers' results. This mirrors the fix
    /// already applied to `MailboxClient.swift` in review pass #8.
    private struct EnvelopeWaiter {
        let id: UUID
        let continuation: CheckedContinuation<Envelope, Error>
    }
    /// FIFO of continuations awaiting the next inbound envelope. Used by
    /// `receiveAny()` for tests / fallbacks; the dispatcher uses the
    /// id-keyed `pendingResponses` map instead. Order matters for envelope
    /// delivery (oldest waiter wins via `nextEnvelopeWaiters.first`), but
    /// timeouts are id-keyed and pluck themselves out without disturbing
    /// peers' order.
    private var nextEnvelopeWaiters: [EnvelopeWaiter] = []

    /// Map from request id → continuation awaiting a matching tool_response.
    private var pendingResponses: [String: CheckedContinuation<ToolResponse, Error>] = [:]

    /// Waiters registered by `waitForFirstConnection(timeout:)`. Resolved
    /// the first time a client connects (when `hasEverBeenConnected` flips
    /// to `true`). All waiting continuations are resumed at once; after
    /// that the array is always empty because new callers return immediately.
    private struct FirstConnectionWaiter {
        let id: UUID
        let continuation: CheckedContinuation<Void, Error>
    }
    private var firstConnectionWaiters: [FirstConnectionWaiter] = []

    /// Waiters registered by `waitForStartupHello(after:timeout:)`, each
    /// parked while `helloGeneration <= after`. The next startup hello
    /// resumes all of them with the new generation.
    private struct StartupHelloWaiter {
        let id: UUID
        let continuation: CheckedContinuation<UInt64, Error>
    }
    private var startupHelloWaiters: [StartupHelloWaiter] = []

    // MARK: - Init / start

    /// Same one-shot work-item seam as WorkerSessionManager.IdleScheduler.
    /// Production schedules on a global queue; tests explicitly fire the item.
    typealias TimeoutScheduler = (_ delay: TimeInterval, _ work: DispatchWorkItem) -> Void
    private let timeoutScheduler: TimeoutScheduler

    /// Puts the appex's fragments back into envelopes. Fragments of one
    /// message arrive on separate transient connections, possibly out of
    /// order, so this outlives every connection; it is cleared on `stop()`.
    /// Only touched on `ipcQueue`.
    private let reassembler: FragmentReassembler

    /// True while a reassembly-expiry sweep is scheduled.
    private var reassemblyExpiryArmed = false

    /// Initialize a mailbox targeting a specific socket URL.
    /// The lock file will be at `<socketURL.path>.lock`.
    /// Production uses `init(appGroupId:mcpUUID:)` with real timeout scheduling.
    /// `clock` drives fragment-reassembly expiry (tests inject a fake one).
    init(
        socketURL: URL,
        timeoutScheduler: @escaping TimeoutScheduler = { delay, work in
            DispatchQueue.global().asyncAfter(deadline: .now() + delay, execute: work)
        },
        clock: @escaping () -> TimeInterval = FragmentReassembler.monotonicSeconds
    ) {
        self.socketURL = socketURL
        self.timeoutScheduler = timeoutScheduler
        self.reassembler = FragmentReassembler(now: clock)
    }

    private func scheduleTimeout(_ delay: TimeInterval, action: @escaping () -> Void) {
        timeoutScheduler(delay, DispatchWorkItem(block: action))
    }

    deinit {
        // Safety net for a mailbox released without `stop()` (or while a
        // client is still attached): nothing else can reference us now, so
        // cancel the dispatch sources (their by-value cancel handlers close
        // the listen/client fds) and close the plain fds directly.
        // A suspended dispatch source must be resumed before it is released.
        if acceptPaused { listenSource?.resume() }
        listenSource?.cancel()
        readSource?.cancel()
        for fd in _pendingClientFds { close(fd) }
        if lockFd >= 0 { close(lockFd) }
    }

    #if DEBUG
    /// Test hook: the serial I/O queue the dispatch sources (and therefore their
    /// cancel handlers) run on. Lets fd-leak tests drain pending cancel handlers
    /// deterministically (`queue.sync {}`) instead of polling a wall-clock window.
    var testHookIPCQueue: DispatchQueue { ipcQueue }

    /// Test hook: awaited at the start of every `awaitResponse`, before the
    /// waiter registers, so a test can hold registration back. Set before use.
    var testHookBeforeResponseRegistration: (() async -> Void)?

    struct TestState {
        let connected: Bool
        /// `helloGeneration`: startup hellos delivered so far.
        let startupHellos: UInt64
        let pendingClients: Int
        let receiveWaiters: Int
        let responseWaiters: Int
        let connectionWaiters: Int
        let startupHelloWaiters: Int
        let deliveries: Int
        let connections: Int
        /// Incomplete fragment sets held by the reassembler.
        let pendingFragmentSets: Int
        /// Fragments seen so far (any outcome).
        let fragments: Int
        /// Accept is paused because the pending-connection queue is full.
        let acceptPaused: Bool
    }
    private var testFragments = 0
    private var testDeliveries = 0
    private var testConnections = 0
    private var testObservers: [(predicate: (TestState) -> Bool, done: () -> Void)] = []

    /// Observe on the I/O queue, including the current state. Unlike a queue
    /// drain, this also waits for child Tasks that have not submitted work yet.
    func testHookObserveState(_ predicate: @escaping (TestState) -> Bool, done: @escaping () -> Void) {
        ipcQueue.async {
            self.testObservers.append((predicate, done))
            self.testHookStateChanged()
        }
    }

    private func testHookStateChanged() {
        let state = TestState(
            connected: isConnected, startupHellos: helloGeneration, pendingClients: _pendingClientFds.count,
            receiveWaiters: nextEnvelopeWaiters.count, responseWaiters: pendingResponses.count,
            connectionWaiters: firstConnectionWaiters.count, startupHelloWaiters: startupHelloWaiters.count,
            deliveries: testDeliveries, connections: testConnections,
            pendingFragmentSets: reassembler.pendingCount, fragments: testFragments,
            acceptPaused: acceptPaused
        )
        let completed = testObservers.filter { $0.predicate(state) }
        testObservers.removeAll { $0.predicate(state) }
        for observer in completed { observer.done() }
    }
    #endif

    /// Initialize a mailbox for a specific MCP server instance.
    ///
    /// Resolves the socket path via `MailboxLocation.socketURL(appGroupId:mcpUUID:)`.
    /// Throws `POSIXError(.EINVAL)` if `mcpUUID` doesn't match the expected
    /// Crockford base-32 format, or `POSIXError(.ENOENT)` if the App Group
    /// container is unavailable.
    convenience init(appGroupId: String, mcpUUID: String) throws {
        guard let url = MailboxLocation.socketURL(appGroupId: appGroupId, mcpUUID: mcpUUID) else {
            // Could be a bad UUID or an unavailable App Group container.
            if MailboxLocation.mailboxesDir(appGroupId: appGroupId) == nil {
                throw POSIXError(.ENOENT)
            }
            throw POSIXError(.EINVAL)
        }
        self.init(socketURL: url)
    }

    /// Start listening. Idempotent: a second call after `stop()` re-binds.
    func start() throws {
        try ipcQueue.sync {
            try _start()
        }
    }

    private func _start() throws {
        // Fix-up #15: race-free listener startup via advisory file lock.
        //
        // The pre-#15 implementation used a connect-probe → conditional
        // unlink → bind → chmod → listen sequence. That sequence had a
        // residual race in the bind→listen window:
        //
        //   t0 P1 bind() succeeds (path now bound to inode I1, no
        //         accept queue yet because listen() hasn't run).
        //   t1 P2 starts. connect-probe → ECONNREFUSED (no listener).
        //   t2 P2 treats path as stale. unlink(path). The directory
        //         entry for I1 is gone; P1's fd still owns I1 but new
        //         clients can no longer find P1.
        //   t3 P2 bind() succeeds on a fresh inode I2. listen(). Done.
        //   t4 P1 listen(). Now an orphan: clients connect to P2.
        //
        // No probe-then-unlink ordering eliminates this — the moment we
        // unlink under a connect-failure assumption, we may strand a peer
        // who's mid-init. The robust fix is to mediate the path with an
        // advisory lock on a sidecar lockfile and do *all* path mutation
        // (unlink + bind) under that lock. flock(2) on a separate lockfile
        // is the canonical pattern for AF_UNIX listener safety:
        //
        //   1. open(`<path>.lock`, O_CREAT|O_RDWR, 0o600) — never fails
        //      under normal sandbox conditions; lockfile lives in the
        //      same App-Group container as the socket.
        //   2. flock(LOCK_EX|LOCK_NB) — non-blocking exclusive lock.
        //      Whoever holds it is the canonical mailbox owner. Another
        //      instance's flock returns EWOULDBLOCK → we throw EADDRINUSE
        //      without touching the path. Any holder that crashes
        //      releases the lock automatically (kernel close-on-exit), so
        //      stale locks self-heal — no orphan-cleanup ritual required.
        //   3. Under the lock: lstat to defend against attack-tells
        //      (symlinks/dirs at the socket path), unlink any stale
        //      entry, then bind on a clean path.
        //   4. chmod to 0600 (defense-in-depth; App-Group is the primary
        //      access control).
        //   5. listen.
        //
        // Why a sidecar lockfile and not flock on the listener fd? flock
        // on an AF_UNIX socket fd is unspecified across BSDs and Linux,
        // and we want consistent semantics. A regular lockfile is well-
        // defined on Darwin and gives us a fixed per-path token that
        // multiple .app instances can race for atomically.
        //
        // Sandbox / App-Group note: flock is permitted on regular files
        // inside an App-Group container (it's a vnop, not a socket op),
        // so this works under the macOS sandbox the same way bind does.
        // The lockfile sits next to the socket file in the same
        // container; both are owned by the calling app's sandbox.
        let lockPath = socketURL.path + ".lock"
        // Fix-up #16: O_NOFOLLOW closes a symlink-redirect attack on the
        // lockfile, mirroring the lstat-type-guard already in place for the
        // socket path (`unlinkIfPlausibleStale`). Without it, a same-team-
        // signed local app with App-Group write access could plant
        // `<socket>.lock` as a symlink to a sensitive target file; our open
        // would follow the symlink, and `flock(LOCK_EX|LOCK_NB)` would
        // acquire a kernel-level advisory lock on that target — potentially
        // affecting unrelated processes.
        //
        // Darwin semantics (per `man 2 open`):
        //   - path is NOT a symlink (regular file or absent + O_CREAT) →
        //     opens normally.
        //   - path IS a symlink → fails with ELOOP. We surface that as a
        //     descriptive error rather than the generic "open failed" so
        //     operators can distinguish a tampering attempt from a truly
        //     unwritable directory.
        //
        // `SocketLockFile.openLocked` does the open + flock(LOCK_EX|LOCK_NB)
        // (LOCK_NB: "don't block if another holder has it") and then verifies
        // by fstat/lstat dev+inode that the inode we locked is still the one at
        // `lockPath` — the startup reaper may unlink an aged orphan `.lock`
        // between our open and flock, which would otherwise leave two starters
        // each "owning" the path (one on an unlinked inode). Contention is
        // surfaced as EADDRINUSE so callers see a canonical "already-listening"
        // signal regardless of whether the contention was with the lock or bind.
        let lFd: Int32
        switch SocketLockFile.openLocked(path: lockPath) {
        case .locked(let fd):
            lFd = fd
        case .contended:
            logger.error("Another mailbox holds the lock at \(lockPath, privacy: .public); refusing to bind")
            throw POSIXError(.EADDRINUSE)
        case .symlink:
            logger.error("Refusing to open lockfile: symlink at \(lockPath, privacy: .public) (security)")
            throw POSIXError(.ELOOP)
        case .failed(let e):
            logger.error("open/flock(lockfile) failed: \(e, privacy: .public) at \(lockPath, privacy: .public)")
            throw POSIXError(.init(rawValue: e) ?? .EIO)
        case .raced:
            logger.error("lockfile \(lockPath, privacy: .public) kept changing identity during acquisition; refusing to bind")
            throw POSIXError(.EAGAIN)
        }
        // From here on: we hold the lock. Any throw must close lFd to
        // release it before propagating. Successful return assigns lFd
        // to `lockFd` so it lives with the mailbox; `stop()` closes it.
        //
        // Fix-up #16 simplification: the previous expression also tested
        // `lockFd != lFd` as a belt-and-braces check. That clause was
        // redundant — `lockReleased` is set to true ONLY after `lockFd`
        // has been committed to `lFd` (see end of `_start`), so a false
        // value of `lockReleased` here implies `lockFd` has not yet been
        // assigned to `lFd`. Dropping the redundant check both reads
        // cleaner and avoids a fragile dependency on assignment order if
        // the success path is ever reorganized.
        var lockReleased = false
        defer {
            if !lockReleased {
                // Unwind: we never got far enough to commit lFd into
                // `lockFd`, but we still hold the flock. Releasing here
                // unblocks the next instance.
                close(lFd)
            }
        }

        // Defense-in-depth (Fix-up #15 / Security Minor 1): before we
        // unlink a path that may exist, lstat it and refuse to remove
        // anything that isn't a plausible mailbox artifact. The App
        // Group sandbox already restricts which apps can write here,
        // but a same-team-signed local app could still plant a file.
        //   - socket / regular file / FIFO: safe to unlink (a stale
        //     mailbox file from a previous instance, or a corrupt
        //     placeholder from a crash).
        //   - symlink: refuse. lstat doesn't follow it; a symlink at
        //     the socket path is an attack tell (someone is trying to
        //     make us bind elsewhere) or a configuration accident we
        //     shouldn't paper over.
        //   - directory: refuse. removeItem(_:) on a directory would
        //     recursively delete it; that's never the right move here
        //     and almost certainly indicates path misconfiguration.
        try Self.unlinkIfPlausibleStale(at: socketURL.path, logger: logger)

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw POSIXError(.init(rawValue: errno) ?? .EIO)
        }
        // Non-blocking accept loop.
        var flags = fcntl(fd, F_GETFL, 0)
        flags |= O_NONBLOCK
        _ = fcntl(fd, F_SETFL, flags)

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let path = socketURL.path
        guard path.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else {
            close(fd)
            throw POSIXError(.ENAMETOOLONG)
        }
        // Copy path into sun_path. sun_path is a tuple; bind via withUnsafe…
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: path.utf8.count + 1) { cptr in
                _ = strcpy(cptr, path)
            }
        }
        let sunLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bindResult = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.bind(fd, saPtr, sunLen)
            }
        }
        guard bindResult == 0 else {
            // CRITICAL: capture errno IMMEDIATELY after the failed bind(),
            // before any other libc/Foundation call (close, logger, etc.)
            // can clobber it. We pass the captured `e` to all downstream
            // decisions; reading `errno` again would be racy.
            let e = errno
            close(fd)
            // Post-#15: we hold the flock on `<path>.lock`, which means
            // no concurrent .app instance can be mid-bind on this path.
            // Therefore EADDRINUSE here is anomalous (some non-mailbox
            // binder predates us, or the kernel has a stale binding from
            // a previous instance whose lockfile was removed externally),
            // not a "live mailbox" condition. We surface the errno as-is
            // and unlink in either case so the next start() starts clean.
            // The lock itself is released on the way out via the defer
            // earlier in `_start()`.
            try? FileManager.default.removeItem(at: socketURL)
            logger.error("bind() failed: \(e, privacy: .public) at path \(path, privacy: .public)")
            throw POSIXError(.init(rawValue: e) ?? .EIO)
        }
        // Defense-in-depth (Fix-up #12): tighten the socket file's mode to
        // 0600 immediately after bind. The App Group container is already
        // sandbox-restricted to apps signed by the same team — so this is
        // belt-and-suspenders rather than a primary control — but the cost
        // is one syscall and a non-fatal log on failure. Without this the
        // socket inherits the process umask (typically 0o022 → mode 0o755);
        // anything that ends up with read/connect access to the App Group
        // path could otherwise reach the listener.
        //
        // TOCTOU note (Fix-up #13): there is a microsecond-scale window
        // between `bind(2)` (which creates the socket file with the
        // umask-derived mode) and this `chmod()` during which a peer with
        // App-Group access could `connect(2)` against the as-yet-loose
        // mode. We considered tightening this with `fchmod(fd, 0o600)`
        // before bind (the bind would inherit the mode), but Darwin's
        // `fchmod(2)` returns `EINVAL` when the fd refers to a socket
        // (see `man 2 fchmod`: "fildes refers to a socket, not to a file")
        // — `fchmod` is unavailable for AF_UNIX sockets on this platform.
        // `fchmodat(AT_FDCWD, path, ...)` is also path-based and inherits
        // the same race. The robust alternatives — pre-bind `umask(0o077)`
        // with save/restore, or bind-in-tempdir / rename — each have their
        // own correctness pitfalls in a multi-threaded host. We accept the
        // window: the App Group container path is the primary access
        // control (sandbox-restricted to apps signed by the same team
        // identifier), this `chmod` is defense-in-depth only, and the
        // window is bounded by the next instruction.
        if Darwin.chmod(path, 0o600) != 0 {
            // Non-fatal: the bind already succeeded and the App Group path
            // remains the primary control. Log so the failure is observable
            // in the unified log without aborting startup.
            logger.error("chmod(0o600) on socket failed: \(errno, privacy: .public) at path \(path, privacy: .public)")
        }
        // Backlog `listenBacklog` (SOMAXCONN): the kernel queues that many
        // pending connections before `connect(2)` fails with ECONNREFUSED.
        // Every fragment the appex forwards is its own transient connection,
        // so concurrent messages (parallel tool calls, a broadcast heartbeat)
        // can queue several at once while the mailbox reads the active one.
        guard listen(fd, Self.listenBacklog) == 0 else {
            let e = errno
            close(fd)
            // We hold the lock and own the bind on `socketURL`; nothing
            // else is racing this path. Remove the half-built socket
            // file so the next start() starts clean. Best-effort because
            // the file may already be gone (e.g. unmounted volume).
            // The lock fd will be released by the defer above on the
            // way out of `_start()`.
            try? FileManager.default.removeItem(at: socketURL)
            throw POSIXError(.init(rawValue: e) ?? .EIO)
        }

        listenFd = fd
        // Commit the lock fd into the mailbox's lifetime. The defer
        // above checks `lockReleased` to decide whether to release on
        // unwind; assigning here means a successful start() retains
        // the lock until `stop()` (which closes lockFd, releasing it)
        // or until process exit (kernel cleanup).
        lockFd = lFd
        lockReleased = true
        let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: ipcQueue)
        src.setEventHandler { [weak self] in
            self?.handleAccept()
        }
        // IMPORTANT: capture `fd` by value and do NOT touch `self`. The cancel
        // handler runs asynchronously on ipcQueue, typically AFTER the
        // mailbox has been deallocated (the worker drops its last reference
        // right after `stop()`), so a `[weak self]` capture is nil by then
        // and the fd would leak — one per finished MCP session. The cancel
        // handler is the SOLE closer of the listen fd: `stop()`/`deinit`
        // only cancel the source (and reset `listenFd` to -1 so a stale
        // number is never used for accept()).
        src.setCancelHandler {
            close(fd)
        }
        listenSource = src
        src.resume()

        logger.info("Mailbox listening at \(path, privacy: .public)")
    }

    /// Best-effort: lstat the path and unlink only if we recognize it as
    /// a stale mailbox artifact. Throws on attack-tells (symlink/dir at
    /// the socket path).
    ///
    /// Why a static helper: keeps `_start()` readable, and the function
    /// has no instance state — just the path, the logger for diagnostic
    /// reporting, and POSIX calls. Error semantics match the rest of
    /// `_start()` (POSIXError with the relevant code).
    private static func unlinkIfPlausibleStale(at path: String, logger: Logger) throws {
        var st = stat()
        if lstat(path, &st) != 0 {
            // ENOENT is the common case (clean start); other errors are
            // rare (EACCES on a parent dir, ENOTDIR on a malformed path).
            // Either way, there's nothing here we'd unlink — let bind()
            // surface any underlying problem.
            return
        }
        let mode = st.st_mode & S_IFMT
        switch mode {
        case S_IFSOCK, S_IFREG, S_IFIFO:
            // Plausible stale artifact: a socket file from a previous
            // instance, a regular-file leftover (e.g. a crash mid-bind),
            // or a FIFO oddity. Safe to unlink.
            //
            // Fix-up #16: log unlink failures explicitly. Pre-fix this
            // used `try?` and silently swallowed the error; if cleanup
            // failed (e.g. a permission/ownership issue), `_start()` would
            // proceed to bind and surface a SECONDARY error (EADDRINUSE
            // from bind on the leftover entry) — a diagnostic blind spot.
            // We log with the path and underlying error, then continue:
            // the subsequent bind will fail with whatever errno reflects
            // the still-occupied path, and the operator now has the
            // upstream cleanup fault correlated in the unified log.
            do {
                try FileManager.default.removeItem(atPath: path)
            } catch {
                logger.error(
                    "Failed to unlink stale artifact at \(path, privacy: .public) (mode \(String(format: "0o%o", mode), privacy: .public)): \(String(describing: error), privacy: .public)"
                )
            }
        case S_IFLNK:
            // Attack tell: a symlink at the listener path could redirect
            // our bind to anywhere the symlink points. Refuse.
            //
            // Fix-up #16: surface as EACCES rather than EPERM. POSIX
            // convention treats EPERM as "kernel does not permit" (e.g.
            // unlinking under a sticky-bit owned by another user) and
            // EACCES as "policy refusal" (e.g. our own access checks
            // blocking the operation). This is a *policy* decision —
            // we have the permission to unlink, we are choosing not to
            // because the path looks like an attack — so EACCES is the
            // semantically correct surface.
            logger.error("Refusing to unlink: symlink at socket path \(path, privacy: .public)")
            throw POSIXError(.EACCES)
        case S_IFDIR:
            // Attack tell or misconfiguration: a directory at the socket
            // path. removeItem on a directory recurses, which is never
            // the right move during listener startup.
            logger.error("Refusing to unlink: directory at socket path \(path, privacy: .public)")
            throw POSIXError(.EISDIR)
        default:
            // Block / character device, or something exotic. Refuse to
            // unlink — this isn't a path mailbox would have created.
            // Fix-up #16: EACCES (policy refusal) over EPERM, see
            // S_IFLNK case above for the rationale.
            logger.error("Refusing to unlink: unexpected file type \(String(format: "0o%o", mode), privacy: .public) at path \(path, privacy: .public)")
            throw POSIXError(.EACCES)
        }
    }

    /// Stop accepting new connections, close the active client (if any), and
    /// remove the socket file. Safe to call multiple times.
    func stop() {
        ipcQueue.sync {
            // Drain any pending (not-yet-promoted) client fds BEFORE calling
            // _closeClientLocked. Order matters: _closeClientLocked promotes
            // the first entry from _pendingClientFds to the active slot when it
            // finds the queue non-empty. If we called _closeClientLocked first,
            // the promoted peer's fd and read source would leak — they survive
            // as the new active client but no subsequent stop() code closes
            // them. By draining _pendingClientFds first, _closeClientLocked sees
            // an empty queue and only tears down the current active client.
            for fd in self._pendingClientFds { close(fd) }
            self._pendingClientFds.removeAll()
            self._closeClientLocked()
            // Incomplete messages die with the mailbox.
            self.reassembler.clear()
            // A suspended source never runs its cancel handler (which
            // closes the listen fd), and must be resumed before release.
            self.resumeAcceptingIfPaused()
            self.listenSource?.cancel()
            self.listenSource = nil
            // The cancel handler closes the fd (captured by value). Reset the
            // field now so handleAccept() can't accept() on a number that is
            // about to be closed (and possibly recycled), and so a later
            // start() on this instance isn't confused by a stale value.
            self.listenFd = -1
            try? FileManager.default.removeItem(at: self.socketURL)
            // Fix-up #15: release the advisory lock LAST. Order matters:
            // any peer waiting for ownership of this path (blocked on
            // flock) will succeed once we close lockFd, and we want the
            // socket file itself already removed before that happens so
            // the new owner doesn't see a stale artifact. Closing the
            // lockfile fd triggers the kernel-side flock release.
            //
            // We intentionally leave the lockfile PATH on disk here. A
            // concurrent peer might be in the window between open()ing
            // the lockfile and calling flock(); if we unlinked the path
            // now, that peer would flock an unlinked inode (invisible to
            // any future starter) and successfully bind on a path it
            // believes it owns — silent footgun. Leaving the lockfile
            // means the next starter opens the same inode, contends on
            // the flock correctly, and wins only after we release it.
            //
            // Callers that need to clean up the lockfile path on graceful
            // exit (when no concurrent peer can race) should call
            // `MCPServerCleanup.cleanupNow()` AFTER `stop()`. That helper
            // runs after the lock is already released and uses per-process
            // UUIDs (60-bit random) so there is no collision risk in
            // practice. The two-step policy (stop leaves lockfile, cleanup
            // removes it) is intentional and documented here.
            if self.lockFd >= 0 {
                close(self.lockFd)
                self.lockFd = -1
            }
        }
    }

    // MARK: - Receive surfaces

    /// Pull the next envelope off the wire, regardless of kind. Used by tests.
    /// Times out with `POSIXError.ETIMEDOUT` after `timeout` seconds.
    ///
    /// Each call generates a unique `waiterId` so its timeout fires
    /// against its own continuation. With concurrent `receiveAny()` calls
    /// outstanding, Call A's timeout MUST NOT wake up Call B's waiter —
    /// that's the FIFO-corruption bug fix mirrored from `MailboxClient`.
    ///
    /// When `isConnected == false` the continuation is always parked. The
    /// .appex connection is transient — `SafariWebExtensionHandler` creates
    /// a new `MailboxClient` per `beginRequest` call, so a "was connected,
    /// is now disconnected" state is NORMAL and does NOT mean no further
    /// response can arrive. Only the timeout (already implemented below)
    /// or a mid-receive disconnect surfaced via `_closeClientLocked` should
    /// resolve the continuation as an error.
    func receiveAny(timeout: TimeInterval) async throws -> Envelope {
        let waiterId = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Envelope, Error>) in
                ipcQueue.async {
                    self.nextEnvelopeWaiters.append(EnvelopeWaiter(id: waiterId, continuation: cont))
                    #if DEBUG
                    self.testHookStateChanged()
                    #endif
                }
                // Schedule the timeout on a separate queue so it can race the
                // delivery without holding the IPC queue.
                scheduleTimeout(timeout) { [weak self] in
                    guard let self else { return }
                    self.ipcQueue.async {
                        // Resume our own waiter, NOT the FIFO head. If an
                        // envelope already arrived and consumed our entry,
                        // `firstIndex(where:)` returns nil and this is a no-op.
                        guard let idx = self.nextEnvelopeWaiters.firstIndex(where: { $0.id == waiterId }) else { return }
                        let waiter = self.nextEnvelopeWaiters.remove(at: idx)
                        waiter.continuation.resume(throwing: POSIXError(.ETIMEDOUT))
                    }
                }
            }
        } onCancel: { [weak self] in
            guard let self else { return }
            self.ipcQueue.async {
                guard let idx = self.nextEnvelopeWaiters.firstIndex(where: { $0.id == waiterId }) else { return }
                let waiter = self.nextEnvelopeWaiters.remove(at: idx)
                waiter.continuation.resume(throwing: CancellationError())
            }
        }
    }

    /// Await a tool-response envelope by id. The mailbox keeps a map of
    /// pending continuations and resolves the matching one when a
    /// `tool_response` with the same id arrives.
    ///
    /// When `isConnected == false` the continuation is always parked. The
    /// .appex connection is transient — `SafariWebExtensionHandler` creates
    /// a new `MailboxClient` per `beginRequest` call, so a "was connected,
    /// is now disconnected" state is NORMAL between tool invocations and
    /// does NOT mean no further response can arrive. Only the timeout
    /// (already implemented below) or a mid-receive disconnect surfaced via
    /// `_closeClientLocked` should resolve the continuation as an error.
    ///
    /// `onRegistered` is called once, on the I/O queue, right after the
    /// waiter is in place (so `isAwaitingResponse(id:)` is true from then
    /// until the waiter settles) — or at once if the task was cancelled
    /// before it could register, in which case it never does.
    func awaitResponse(
        id: String, timeout: TimeInterval, onRegistered: (@Sendable () -> Void)? = nil
    ) async throws -> ToolResponse {
        #if DEBUG
        if let hook = testHookBeforeResponseRegistration { await hook() }
        #endif
        // withTaskCancellationHandler makes the waiter cancellation-aware:
        // when the enclosing async-let is cancelled (e.g. because the
        // surrounding scope threw before it could await), the cancellation
        // handler removes the pending entry and resumes the continuation
        // with CancellationError immediately — rather than holding the slot
        // for the full 30 s timeout (and the toolsCallLimiter slot with it).
        // `CancellationGate` orders that removal after the registration, and
        // keeps a waiter whose task was cancelled first from registering.
        let gate = CancellationGate()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<ToolResponse, Error>) in
                let started = gate.start {
                    ipcQueue.async {
                        // Defense-in-depth: detect a duplicate registration on the
                        // same id before we overwrite it. This shouldn't happen in
                        // practice (request ids are UUIDs), but if it ever does, the
                        // overwritten continuation would leak forever.
                        if let existing = self.pendingResponses.removeValue(forKey: id) {
                            self.logger.warning(
                                "awaitResponse: pendingResponses already had entry for id \(id, privacy: .public); resuming previous waiter with error"
                            )
                            existing.resume(throwing: POSIXError(.EALREADY))
                        }
                        self.pendingResponses[id] = cont
                        #if DEBUG
                        self.testHookStateChanged()
                        #endif
                        onRegistered?()
                    }
                }
                guard started else {
                    onRegistered?()
                    return cont.resume(throwing: CancellationError())
                }
                scheduleTimeout(timeout) { [weak self] in
                    self?.resumeResponseWaiter(id, throwing: POSIXError(.ETIMEDOUT))
                }
            }
        } onCancel: { [weak self] in
            gate.cancel { self?.resumeResponseWaiter(id, throwing: CancellationError()) }
        }
    }

    /// Remove the response waiter for `id` (if still parked) and fail it.
    private func resumeResponseWaiter(_ id: String, throwing error: Error) {
        ipcQueue.async {
            guard let pending = self.pendingResponses.removeValue(forKey: id) else { return }
            #if DEBUG
            self.testHookStateChanged()
            #endif
            pending.resume(throwing: error)
        }
    }

    /// Count of currently-registered response waiters. Used by tests
    /// to assert that a failed dispatch path doesn't leak continuations
    /// into `pendingResponses` for the full request timeout.
    var pendingResponsesCount: Int {
        ipcQueue.sync { pendingResponses.count }
    }

    /// Whether an `awaitResponse(id:)` waiter for `id` is parked: registered,
    /// and its response not yet delivered (nor timed out, nor cancelled).
    /// False before registration too; a caller that must tell the two apart
    /// waits for `awaitResponse`'s `onRegistered` first.
    func isAwaitingResponse(id: String) -> Bool {
        ipcQueue.sync { pendingResponses[id] != nil }
    }

    /// Park until the .appex has connected at least once, or the timeout fires.
    ///
    /// Called by `ToolDispatcher.launchSafariAndRetryDispatch` after opening
    /// Safari via NSWorkspace: we know Safari is launching but the extension
    /// background script hasn't connected to the mailbox yet. Waiting here
    /// before calling `dispatchMessage` ensures the background is live and
    /// ready to receive the message.
    ///
    /// Returns normally when `hasEverBeenConnected` becomes true. Throws
    /// `POSIXError(.ETIMEDOUT)` if no connection arrives within `timeout`.
    ///
    /// If the mailbox is already connected (first connection happened before
    /// this call) it returns immediately.
    func waitForFirstConnection(timeout: TimeInterval) async throws {
        let waiterId = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                ipcQueue.async {
                    // Already connected (or was connected) — return immediately.
                    if self.hasEverBeenConnected {
                        cont.resume()
                        return
                    }
                    // Park until onConnect fires.
                    self.firstConnectionWaiters.append(FirstConnectionWaiter(id: waiterId, continuation: cont))
                    #if DEBUG
                    self.testHookStateChanged()
                    #endif
                }
                scheduleTimeout(timeout) { [weak self] in
                    guard let self else { return }
                    self.ipcQueue.async {
                        guard let idx = self.firstConnectionWaiters.firstIndex(where: { $0.id == waiterId }) else { return }
                        let waiter = self.firstConnectionWaiters.remove(at: idx)
                        waiter.continuation.resume(throwing: POSIXError(.ETIMEDOUT))
                    }
                }
            }
        } onCancel: { [weak self] in
            guard let self else { return }
            self.ipcQueue.async {
                guard let idx = self.firstConnectionWaiters.firstIndex(where: { $0.id == waiterId }) else { return }
                let waiter = self.firstConnectionWaiters.remove(at: idx)
                waiter.continuation.resume(throwing: CancellationError())
            }
        }
    }

    /// Park until a startup hello newer than `generation` has been delivered
    /// (see `helloGeneration`), then return the generation reached. Returns
    /// at once when one already has — a hello that landed between reading
    /// `startupHelloGeneration` and calling this is never missed.
    ///
    /// The background page sends a startup hello when it opens its
    /// `connectNative` port; the appex (`AppexForwarder.broadcast`) fans it
    /// out to every mailbox. `ToolDispatcher` uses it to (a) wait for the
    /// page after launching Safari and (b) re-send an in-flight request the
    /// page may have missed while it was loading.
    ///
    /// Throws `POSIXError(.ETIMEDOUT)` after `timeout` seconds; with
    /// `timeout == nil` only cancellation (`CancellationError`) ends the wait,
    /// so registration is ordered against cancellation (`CancellationGate`):
    /// a waiter whose task is cancelled before it registers never parks.
    func waitForStartupHello(after generation: UInt64, timeout: TimeInterval?) async throws -> UInt64 {
        let waiterId = UUID()
        let gate = CancellationGate()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<UInt64, Error>) in
                let started = gate.start {
                    ipcQueue.async {
                        if self.helloGeneration > generation {
                            cont.resume(returning: self.helloGeneration)
                            return
                        }
                        self.startupHelloWaiters.append(StartupHelloWaiter(id: waiterId, continuation: cont))
                        #if DEBUG
                        self.testHookStateChanged()
                        #endif
                    }
                }
                guard started else { return cont.resume(throwing: CancellationError()) }
                guard let timeout else { return }
                scheduleTimeout(timeout) { [weak self] in
                    self?.resumeStartupHelloWaiter(waiterId, throwing: POSIXError(.ETIMEDOUT))
                }
            }
        } onCancel: { [weak self] in
            gate.cancel { self?.resumeStartupHelloWaiter(waiterId, throwing: CancellationError()) }
        }
    }

    /// Remove one startup-hello waiter (if still parked) and fail it.
    private func resumeStartupHelloWaiter(_ waiterId: UUID, throwing error: Error) {
        ipcQueue.async {
            guard let idx = self.startupHelloWaiters.firstIndex(where: { $0.id == waiterId }) else { return }
            let waiter = self.startupHelloWaiters.remove(at: idx)
            #if DEBUG
            self.testHookStateChanged()
            #endif
            waiter.continuation.resume(throwing: error)
        }
    }

    // MARK: - Accept / read loop (runs on ipcQueue)

    /// Apply per-client socket configuration to a freshly accepted or promoted fd.
    ///
    /// Called from both `handleAccept` and `_promoteClient` so that every active
    /// client — whether it was the first accepted connection or a promoted queued
    /// connection — gets identical socket settings. SO_SNDBUF/SO_RCVBUF are NOT
    /// set here: macOS rejects those setsockopt calls on AF_UNIX sockets with
    /// EINVAL, so they were always no-ops; the read loop drains frames of any
    /// size up to `maxFrameBytes` regardless of kernel buffer size.
    private func configureClientFd(_ cfd: Int32) {
        // SO_NOSIGPIPE: suppress SIGPIPE on this accepted fd (belt-and-braces
        // alongside the process-global signal(SIGPIPE, SIG_IGN) in App.swift
        // main()); the mailbox never writes, but a stray write must not kill
        // the process.
        var nosig: Int32 = 1
        setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &nosig,
                   socklen_t(MemoryLayout<Int32>.size))

        var flags = fcntl(cfd, F_GETFL, 0)
        flags |= O_NONBLOCK
        _ = fcntl(cfd, F_SETFL, flags)
    }

    private func handleAccept() {
        #if DEBUG
        defer { testHookStateChanged() }
        #endif
        // We only support one client at a time, but the listen backlog
        // can hold multiple queued connections under a single dispatch
        // readiness edge. Drain in a loop: accept until EAGAIN /
        // EWOULDBLOCK (no more pending) or a fatal error (EBADF /
        // EINVAL). On a transient error (EINTR / ECONNABORTED) we
        // `continue` and retry — this is standard Unix accept-loop
        // hygiene; bailing on these errors loses a connection
        // opportunity until the next readiness edge fires.
        acceptLoop: while true {
            // Pending queue full: stop accepting until a slot frees (see
            // `_pendingClientFds`). Never accept-and-close.
            if isConnected && _pendingClientFds.count >= Self.maxPendingClientFds {
                pauseAccepting()
                return
            }
            var addr = sockaddr_un()
            var len = socklen_t(MemoryLayout<sockaddr_un>.size)
            let cfd = withUnsafeMutablePointer(to: &addr) { ptr -> Int32 in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    Darwin.accept(self.listenFd, saPtr, &len)
                }
            }
            if cfd < 0 {
                let e = errno
                switch e {
                case EAGAIN, EWOULDBLOCK:
                    // Backlog drained; wait for the next readiness edge.
                    return
                case EINTR, ECONNABORTED:
                    // Transient: retry without surfacing an error. The
                    // signal / aborted half-open didn't cost us anything;
                    // the next accept call will pick up the next pending
                    // connection if there is one.
                    logger.debug("accept() transient error \(e, privacy: .public); retrying")
                    continue acceptLoop
                default:
                    // Fatal: log and bail. Common cases are EBADF (the
                    // listen fd was closed under us by stop()) or EINVAL
                    // (the listen fd was never set up). Either way the
                    // dispatch source is about to be cancelled.
                    logger.error("accept() fatal error: \(e, privacy: .public)")
                    return
                }
            }
            if isConnected {
                // Already have an active peer. Queue the new fd; it will be
                // promoted to the active slot by `_closeClientLocked` once
                // the current peer disconnects. This preserves "one active
                // connection at a time" while not dropping concurrent senders
                // — critical for Phase 3 where multiple in-flight tool calls
                // post responses via separate transient connections.
                //
                // The cap (maxPendingClientFds) is enforced at the top of
                // the loop by pausing accept, so this append never overflows.
                _pendingClientFds.append(cfd)
                continue acceptLoop
            }
            clientFd = cfd
            isConnected = true
            let firstConnect = !hasEverBeenConnected
            hasEverBeenConnected = true
            inboundBuffer.removeAll(keepingCapacity: true)

            // Resolve any `waitForFirstConnection` waiters on the very first
            // accept. All continuations are resumed simultaneously; the array
            // is cleared so subsequent connections (reconnects) don't
            // spuriously trigger timeouts on long-gone waiters.
            if firstConnect && !firstConnectionWaiters.isEmpty {
                let waiters = firstConnectionWaiters
                firstConnectionWaiters.removeAll()
                for w in waiters { w.continuation.resume() }
            }

            configureClientFd(cfd)

            let rsrc = DispatchSource.makeReadSource(fileDescriptor: cfd, queue: ipcQueue)
            rsrc.setEventHandler { [weak self] in
                self?.handleClientReadable()
            }
            // IMPORTANT: capture `cfd` by value, NOT `self.clientFd`. The
            // cancel handler runs asynchronously; by the time it fires,
            // `_promoteClient` may have already reassigned `self.clientFd`
            // to a NEW peer's fd. Reading `self.clientFd` here would close
            // the wrong fd and leave the promoted peer's fd open/leaked.
            rsrc.setCancelHandler {
                close(cfd)
            }
            readSource = rsrc
            rsrc.resume()

            logger.info("Mailbox client connected")
            #if DEBUG
            testConnections += 1
            #endif
            onConnect?()
            // Continue draining the accept backlog. Any additional pending
            // connections will be queued in `pendingClientFds` by the
            // `isConnected` branch above and promoted when this peer
            // disconnects.
        }
    }

    private func handleClientReadable() {
        var chunk = [UInt8](repeating: 0, count: 4096)
        readLoop: while true {
            let n = chunk.withUnsafeMutableBufferPointer { buf -> Int in
                guard let base = buf.baseAddress else { return 0 }
                return Darwin.read(self.clientFd, base, buf.count)
            }
            if n > 0 {
                inboundBuffer.append(contentsOf: chunk.prefix(n))
                // Drain any complete frames immediately so the buffer
                // doesn't accumulate multiple frames at once. This keeps
                // the inboundBufferWithinBounds() check below precise
                // (post-drain the buffer holds at most one in-flight
                // partial frame).
                if !drainFrames() { return }
                if !inboundBufferWithinBounds() {
                    logger.error(
                        "Inbound buffer exceeded bounds (\(self.inboundBuffer.count, privacy: .public) bytes); closing connection"
                    )
                    _closeClientLocked()
                    return
                }
                continue
            }
            if n == 0 {
                // EOF
                _closeClientLocked()
                return
            }
            // n < 0
            if errno == EAGAIN || errno == EWOULDBLOCK {
                break readLoop
            }
            if errno == EINTR {
                continue
            }
            logger.error("read() error: \(errno, privacy: .public)")
            _closeClientLocked()
            return
        }
    }

    /// Drain as many complete frames as possible from `inboundBuffer`; each
    /// frame body is one fragment. Returns `false` if the connection had to
    /// be closed (oversized length prefix); `true` otherwise. A bad fragment
    /// or an undecodable reassembled message is logged and dropped — the
    /// connection survives.
    @discardableResult
    private func drainFrames() -> Bool {
        while true {
            let next: (body: Data, consumed: Int)?
            do {
                next = try MailboxFraming.nextBody(from: inboundBuffer)
            } catch {
                logger.error("Frame decode error: \(String(describing: error), privacy: .public)")
                // Catastrophic framing fault (length prefix unreadable
                // or oversized). Reset the connection.
                _closeClientLocked()
                return false
            }
            guard let next else { return true }
            inboundBuffer.removeFirst(next.consumed)
            acceptFragment(next.body)
        }
    }

    /// Feed one fragment frame body to the reassembler; deliver the envelope
    /// when its message completes. Logs ids and reasons only, never content.
    private func acceptFragment(_ body: Data) {
        #if DEBUG
        testFragments += 1
        defer { testHookStateChanged() }
        #endif
        switch reassembler.accept(frameBody: body) {
        case .pending:
            armReassemblyExpiry()
        case .duplicate:
            break
        case .rejected(let reason, let id, let mcpUuid):
            logger.error(
                "Fragment rejected (\(reason.rawValue, privacy: .public)) id=\(id ?? "?", privacy: .public) mcpUuid=\(mcpUuid ?? "?", privacy: .public)"
            )
        case .complete(let fragmentId, _, let message):
            do {
                deliver(try MailboxFraming.decodeEnvelope(message))
            } catch {
                let id = MailboxFraming.extractIdLoosely(fromBody: message) ?? "?"
                logger.error(
                    "Reassembled message is not a valid envelope (fragment id=\(fragmentId, privacy: .public), envelope id=\(id, privacy: .public)): \(String(describing: error), privacy: .public)"
                )
            }
        }
    }

    /// Schedule one expiry sweep (if none is pending) that drops incomplete
    /// messages idle for `FragmentLimits.reassemblyTimeout`; it re-arms
    /// while anything is still incomplete.
    private func armReassemblyExpiry() {
        guard !reassemblyExpiryArmed else { return }
        reassemblyExpiryArmed = true
        scheduleTimeout(FragmentLimits.reassemblyTimeout) { [weak self] in
            guard let self else { return }
            self.ipcQueue.async {
                self.reassemblyExpiryArmed = false
                let dropped = self.reassembler.expire()
                if dropped > 0 {
                    self.logger.error("Dropped \(dropped, privacy: .public) incomplete message(s) after the reassembly timeout")
                }
                if self.reassembler.pendingCount > 0 { self.armReassemblyExpiry() }
                #if DEBUG
                self.testHookStateChanged()
                #endif
            }
        }
    }

    private func deliver(_ env: Envelope) {
        logger.debug("Received \(env.kindName, privacy: .public) id=\(env.envelopeId, privacy: .public)")
        // A tool_request here is an extension-side bug: requests travel app →
        // extension via dispatchMessage, never back through the appex. (The
        // appex no longer sees envelope kinds, so this check lives here.)
        if case .toolRequest(let req) = env {
            logger.warning(
                "Unexpected tool_request arrived from the extension; tool_requests travel via dispatchMessage. id=\(req.id, privacy: .public)"
            )
        }
        #if DEBUG
        testDeliveries += 1
        defer { testHookStateChanged() }
        #endif
        // 0) A startup hello (undirected: no mcpUuid) means the background
        //    page just opened its port. Advance the generation and wake every
        //    `waitForStartupHello` waiter before the generic routing below,
        //    whatever other hook or waiter is registered. Directed hellos
        //    answer one of our requests, so they say nothing new about the
        //    page's readiness.
        if case .hello(let hello) = env, hello.mcpUuid == nil {
            helloGeneration += 1
            logger.info("Startup hello received (generation \(self.helloGeneration, privacy: .public))")
            let waiters = startupHelloWaiters
            startupHelloWaiters.removeAll()
            for waiter in waiters { waiter.continuation.resume(returning: helloGeneration) }
        }

        // 1) Tool responses route to the dispatcher's id-keyed waiters first.
        if case .toolResponse(let resp) = env {
            if let cont = pendingResponses.removeValue(forKey: resp.id) {
                cont.resume(returning: resp)
                return
            }
        }
        // 2) Symmetric with `MailboxClient.deliver` (Fix-up #12): if a
        //    generic-envelope hook is wired, deliver to IT and stop —
        //    don't ALSO wake a FIFO waiter against the same envelope.
        //    Pre-fix, the server side did dual delivery (onEnvelope AND
        //    the FIFO head), which would have surfaced the same envelope
        //    twice if anyone ever wired both — a latent footgun. The
        //    client side has always been single-delivery; aligning the
        //    server keeps the two implementations symmetric.
        if let onEnvelope {
            onEnvelope(env)
            return
        }
        // 3) Otherwise wake the oldest `receiveAny` waiter (FIFO).
        if let first = nextEnvelopeWaiters.first {
            nextEnvelopeWaiters.removeFirst()
            first.continuation.resume(returning: env)
            return
        }
        // 4) Fall-through: no id-keyed waiter, no generic hook, no FIFO
        //    waiter. The envelope is dropped on the floor. This is a
        //    real condition under normal operation (e.g. a late
        //    tool_response arriving after the request timed out), but
        //    when it happens unexpectedly the silence makes the bug
        //    very hard to diagnose. Surface a debug-level breadcrumb.
        logger.debug(
            "Silently dropping unsolicited envelope kind=\(env.kindName, privacy: .public) id=\(env.envelopeId, privacy: .public)"
        )
    }

    /// Sanity check that `inboundBuffer` hasn't grown beyond what the
    /// framing protocol could plausibly need.
    /// - Pre-frame (no readable length prefix): the buffer can hold at
    ///   most 4 bytes (the prefix itself). A peer that streams junk
    ///   without ever framing the prefix is malicious.
    /// - Post-prefix: the buffer can hold at most `prefix + length`
    ///   bytes for the in-flight frame. The drain loop consumes
    ///   completed frames immediately after each read iteration, so
    ///   queued frames don't pile up here.
    private func inboundBufferWithinBounds() -> Bool {
        guard let (length, prefixSize) = MailboxFraming.peekLength(from: inboundBuffer) else {
            // No prefix yet: cap pre-frame bytes at the prefix size (4).
            return inboundBuffer.count <= 4
        }
        if length > MailboxFraming.maxFrameBytes { return false }
        return inboundBuffer.count <= prefixSize + length
    }

    /// Tear down the current client connection.
    ///
    /// The .appex's mailbox connection is TRANSIENT by design:
    /// `SafariWebExtensionHandler` creates a new `MailboxClient` per
    /// `beginRequest` call, sends the response frame, then lets the handler
    /// deallocate — which disconnects the socket. A disconnect here is normal
    /// per-request lifecycle, NOT a sign that no further response can arrive.
    ///
    /// For that reason we do NOT fail `pendingResponses` or
    /// `nextEnvelopeWaiters` with ENOTCONN on client disconnect. Waiters
    /// survive across reconnects and are cleaned up only when their own 30s
    /// timeout fires (via `awaitResponse` / `receiveAny` timeout handlers) or
    /// when a matching response actually arrives.
    private func _closeClientLocked() {
        #if DEBUG
        defer { testHookStateChanged() }
        #endif
        guard isConnected else { return }
        isConnected = false
        // Reset clientFd NOW, before cancelling the read source. The cancel
        // handler used to reset clientFd=-1 but was changed to close-by-
        // captured-value so it doesn't race with _promoteClient. We reset
        // the field here instead to keep the invariant "clientFd == -1 when
        // isConnected == false" visible to callers on ipcQueue.
        clientFd = -1
        readSource?.cancel()
        readSource = nil
        // (cancel handler will close the fd)
        // NOTE: pendingResponses and nextEnvelopeWaiters are intentionally
        // left intact. The .appex reconnects per-request; a disconnect does
        // not mean the response is lost. Timeout handlers clean up orphaned
        // entries after 30s.
        // NOTE: startupHelloWaiters are also left intact (every hello
        // arrives on its own transient connection) and the hello generation
        // is not reset: a disconnect says nothing about the page.
        logger.info("Mailbox client disconnected")
        onDisconnect?()

        // Promote the next queued connection (if any) to the active slot.
        // Under Phase 3 parallel tool calls, multiple `beginRequest`
        // invocations may each have accepted their kernel-queued connection
        // while the previous peer was still being read. We held them in
        // `_pendingClientFds`; now that the slot is free we promote the
        // oldest one so it can deliver its response without waiting for a
        // new kernel-readiness edge on the listen socket.
        guard !_pendingClientFds.isEmpty else { return }
        let nextFd = _pendingClientFds.removeFirst()
        _promoteClient(nextFd)
        // A pending slot just freed: accept again if a full queue paused it.
        resumeAcceptingIfPaused()
    }

    /// Suspend the listen source while `_pendingClientFds` is full, leaving
    /// further connections in the kernel listen queue. Idempotent.
    private func pauseAccepting() {
        guard !acceptPaused, let listenSource else { return }
        acceptPaused = true
        listenSource.suspend()
        logger.warning("Mailbox pending-connection queue full (\(Self.maxPendingClientFds, privacy: .public)); pausing accept")
    }

    private func resumeAcceptingIfPaused() {
        guard acceptPaused else { return }
        acceptPaused = false
        listenSource?.resume()
    }

    /// Promote an already-accepted fd to the active client slot.
    /// Mirrors the setup block in `handleAccept` but skips `accept(2)` and
    /// the first-connection handling. Socket configuration (O_NONBLOCK) is
    /// re-applied via `configureClientFd` so that promoted peers get the
    /// same settings as freshly accepted ones.
    private func _promoteClient(_ cfd: Int32) {
        clientFd = cfd
        isConnected = true
        inboundBuffer.removeAll(keepingCapacity: true)

        configureClientFd(cfd)

        let rsrc = DispatchSource.makeReadSource(fileDescriptor: cfd, queue: ipcQueue)
        rsrc.setEventHandler { [weak self] in
            self?.handleClientReadable()
        }
        // Capture `cfd` by value for the same reason as in `handleAccept`:
        // self.clientFd may be updated by a subsequent promotion before this
        // cancel handler fires.
        rsrc.setCancelHandler {
            close(cfd)
        }
        readSource = rsrc
        rsrc.resume()

        logger.info("Mailbox promoted queued client")
        #if DEBUG
        testConnections += 1
        #endif
        onConnect?()
    }
}

/// Orders one waiter's registration against its task's cancellation.
/// `withTaskCancellationHandler` runs the cancel handler BEFORE the operation
/// when the task is already cancelled, or concurrently with it; a removal
/// enqueued on `ipcQueue` ahead of the registration would find nothing and
/// leave the waiter parked. Both sides enqueue under this lock, so a removal
/// is always queued after its registration, and a waiter cancelled first is
/// never registered (`start` returns false).
private final class CancellationGate: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    private var started = false

    func start(_ register: () -> Void) -> Bool {
        lock.withLock {
            guard !cancelled else { return false }
            started = true
            register()
            return true
        }
    }

    func cancel(_ remove: () -> Void) {
        lock.withLock {
            cancelled = true
            if started { remove() }
        }
    }
}
