import Foundation
import Darwin
import os.log

// MARK: - MCPSocketChannel — raw length-prefixed byte channel (Swift↔Swift)
//
// This is the shim↔worker JSON-RPC transport for the SMAppService-worker /
// stdio-shim split (docs/TCC_RESPONSIBILITY.md §4, plan §7). It is a SECOND
// socket family, distinct from the appex `Envelope` channel that `IPCMailbox`
// / `MailboxClient` own:
//
//   - `<mcpUuid>.sock`      — appex traffic, `Envelope`-typed (IPCMailbox).
//   - `<mcpUuid>.mcp.sock`  — shim↔worker raw MCP JSON-RPC bytes (this file).
//   - `worker.accept.sock`  — worker accept-listener; control JSON `{mcpUuid}`
//                             / `{ready}` (this file).
//
// Wire format on BOTH the accept-listener and the per-session channel is the
// SAME fragment layer as the appex mailbox: each message (a JSON-RPC line, or
// a small control JSON object) is split into `Fragment`s (`Fragment.swift`),
// each written as one `[u32-BE length][fragment JSON]` frame, and reassembled
// by the reader. It is applied HERE, inside `send` / `receive`, so the shim
// handshake, wake, idle-exit and retry logic above sees whole messages
// exactly as before and no message size limit remains. The payload is RAW
// bytes rather than the TS `Envelope` union, so the Swift↔Swift concern never
// drags the `tests/contract/fixtures/` envelope corpus into scope (plan §7).
//
// ## Factoring note (flagged per plan §7)
//
// The plan preferred factoring the shared socket/bind/flock/listen/accept
// bring-up out of `IPCMailbox`. That was NOT done: `IPCMailbox`'s bring-up is
// interleaved with `Envelope`-decode, single-active-peer promotion, and the
// `pendingResponses`/startup-hello waiter machinery — extracting it cleanly
// would be a larger, riskier change than this part's "minimal + idiomatic"
// bar allows. This file therefore reimplements the SAME flock-guarded
// listener discipline (open `<path>.lock` O_NOFOLLOW|O_CLOEXEC, LOCK_EX|LOCK_NB,
// lstat type-guard + unlink stale, bind, chmod 0600, listen) standalone. If a
// future pass factors the bring-up, both sites should converge on it.

/// Errors surfaced by the raw socket channel. Distinct from
/// `MailboxClientError` / `MailboxFraming.FramingError` so callers see one
/// stable vocabulary for the shim↔worker channel.
public enum MCPSocketChannelError: Error, Equatable, Sendable {
    /// `bind`/`listen` failed, or the path could not be resolved.
    case bindFailed(errno: Int32)
    /// Another holder owns the path's flock (a live binder).
    case addressInUse
    /// An attack-tell was detected at the socket or lockfile path
    /// (symlink / directory). Refused.
    case unsafePath
    /// `connect(2)` failed with the carried `errno`.
    case connectFailed(errno: Int32)
    /// Raw POSIX I/O error during read/write.
    case io(errno: Int32)
    /// Operation attempted on a channel whose peer has gone (EOF / mid-write
    /// close). Mirrors `MailboxClientError.disconnected`.
    case closed
    /// A frame exceeded `MailboxFraming.maxFrameBytes`.
    case frameTooLarge
    /// `receive(timeout:)` waited the full timeout without a frame.
    case timeout
    /// The peer sent a fragment the reassembler refused (the carried raw
    /// value of `FragmentRejectReason`), or a message over the safety
    /// ceiling was offered to `send`. The stream can no longer be trusted.
    case badFragment(String)
    /// `send` was offered a message over the fragment layer's safety ceiling
    /// (`FragmentLimits.messageCeilingBytes`). Thrown before anything is
    /// written, so the stream is intact.
    case messageTooLarge(bytes: Int)
    /// The peer sent a frame that is not a fragment at all (the carried frame
    /// body): it speaks the pre-fragment hop-4 protocol, i.e. it is an older
    /// build of the app. Never logged with its content.
    case notFragment(Data)
}

// MARK: - flock(2) resolved via dlsym (same trick as IPCMailbox)

/// `flock(2)` resolved via dlsym so its name can't collide with the
/// `struct flock` C type. Resolved once at process load (`RTLD_DEFAULT == -2`).
private let mcpFlockSyscall: @convention(c) (Int32, Int32) -> Int32 = {
    let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!
    return unsafeBitCast(sym, to: (@convention(c) (Int32, Int32) -> Int32).self)
}()

// MARK: - Shared blocking frame I/O

/// Blocking length-prefixed frame read/write over a connected fd. Used by
/// both the connection (server-accepted) and the client. The fds here are
/// BLOCKING (unlike the appex `IPCMailbox`, which uses dispatch-source
/// non-blocking I/O): the shim/worker relay each run a dedicated reader
/// thread that may block on `read(2)`, mirroring `MCPServer.run()`'s
/// blocking-stdin model.
enum MCPSocketFrameIO {

    /// Write one `[u32-BE length][bytes]` frame, looping over partial writes
    /// and EINTR. Throws `.frameTooLarge` if `body` exceeds the cap, `.closed`
    /// on EPIPE / zero-byte write, `.io` on other errno.
    static func writeFrame(fd: Int32, body: Data) throws {
        guard body.count <= MailboxFraming.maxFrameBytes else {
            throw MCPSocketChannelError.frameTooLarge
        }
        var prefix = UInt32(body.count).bigEndian
        var frame = Data(capacity: 4 + body.count)
        withUnsafeBytes(of: &prefix) { frame.append(contentsOf: $0) }
        frame.append(body)

        var remaining = frame
        while !remaining.isEmpty {
            let n = remaining.withUnsafeBytes { (ptr: UnsafeRawBufferPointer) -> Int in
                guard let base = ptr.baseAddress else { return 0 }
                return Darwin.write(fd, base, remaining.count)
            }
            if n < 0 {
                let e = errno
                if e == EINTR { continue }
                if e == EPIPE { throw MCPSocketChannelError.closed }
                throw MCPSocketChannelError.io(errno: e)
            }
            if n == 0 {
                throw MCPSocketChannelError.closed
            }
            remaining = remaining.advanced(by: n)
        }
    }

    /// Read exactly `count` bytes (blocking), or throw `.closed` on EOF before
    /// `count` is satisfied. `.io` on a hard read error.
    ///
    /// With a non-nil `deadlineNanos` (monotonic `DispatchTime` uptime
    /// nanoseconds), `poll(2)`s for readability before every `read(2)` and
    /// throws `.timeout` once the deadline passes, so a peer that never writes
    /// (or stalls mid-frame) cannot block the caller forever.
    private static func readExactly(
        fd: Int32, count: Int, deadlineNanos: UInt64? = nil, clock: () -> UInt64 = monotonicNanos
    ) throws -> Data {
        guard count > 0 else { return Data() }
        var out = Data(capacity: count)
        var buf = [UInt8](repeating: 0, count: min(count, 65_536))
        while out.count < count {
            if let deadlineNanos { try waitReadable(fd: fd, deadlineNanos: deadlineNanos, clock: clock) }
            let want = min(buf.count, count - out.count)
            let n = buf.withUnsafeMutableBufferPointer { p -> Int in
                guard let base = p.baseAddress else { return 0 }
                return Darwin.read(fd, base, want)
            }
            if n > 0 {
                out.append(contentsOf: buf.prefix(n))
                continue
            }
            if n == 0 {
                throw MCPSocketChannelError.closed   // EOF
            }
            let e = errno
            if e == EINTR { continue }
            throw MCPSocketChannelError.io(errno: e)
        }
        return out
    }

    /// Read one full frame body (blocking). Returns the raw body bytes
    /// (the length prefix is consumed and discarded). Throws `.closed` on a
    /// clean EOF at a frame boundary, `.frameTooLarge` on an oversized prefix.
    static func readFrame(fd: Int32) throws -> Data {
        try readFrame(fd: fd, deadlineNanos: nil)
    }

    /// Like `readFrame(fd:)` but throws `.timeout` if the whole frame has not
    /// arrived within `timeoutSeconds` (monotonic clock; the budget covers the
    /// prefix AND the body, not each read).
    ///
    /// `clock` (monotonic nanoseconds) is injectable so tests can drive the
    /// whole-frame deadline arithmetic without any real waiting.
    static func readFrame(
        fd: Int32, timeoutSeconds: Double, clock: () -> UInt64 = monotonicNanos
    ) throws -> Data {
        let window = UInt64(max(timeoutSeconds, 0) * 1_000_000_000)
        let (deadline, overflow) = clock().addingReportingOverflow(window)
        return try readFrame(fd: fd, deadlineNanos: overflow ? UInt64.max : deadline, clock: clock)
    }

    /// Default monotonic clock: `DispatchTime` uptime nanoseconds.
    static func monotonicNanos() -> UInt64 { DispatchTime.now().uptimeNanoseconds }

    /// Block (via `poll(2)`) until `fd` is readable or `deadlineNanos` passes.
    /// POLLHUP/POLLERR/POLLNVAL fall through so the following `read(2)` reports
    /// the real EOF/errno rather than masquerading as a timeout.
    private static func waitReadable(fd: Int32, deadlineNanos: UInt64, clock: () -> UInt64) throws {
        while true {
            let now = clock()
            guard now < deadlineNanos else { throw MCPSocketChannelError.timeout }
            // Round the remaining time UP to whole ms so we never spin on a
            // sub-millisecond remainder; clamp to Int32.
            let remainingMs = min((deadlineNanos - now + 999_999) / 1_000_000, UInt64(Int32.max))
            var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let pr = poll(&pfd, 1, Int32(remainingMs))
            if pr > 0 { return }
            if pr == 0 { throw MCPSocketChannelError.timeout }
            let e = errno
            if e == EINTR { continue }
            throw MCPSocketChannelError.io(errno: e)
        }
    }

    /// Send one message as fragments, one frame each. Fragments on this
    /// hop carry `FragmentLimits.localChannelMcpUuid`: the socket is already
    /// per-session (or the accept rendezvous), so nothing routes on it, and
    /// the value is deliberately not a Crockford id, so a pre-fragment worker
    /// that reads the first fragment as its `{"mcpUuid": …}` session request
    /// refuses it instead of binding a session.
    static func writeMessage(fd: Int32, message: Data) throws {
        let fragments: [Fragment]
        do {
            fragments = try FragmentCodec.split(
                message, id: UUID().uuidString, mcpUuid: FragmentLimits.localChannelMcpUuid
            )
        } catch FragmentCodec.SizeError.overCeiling(let bytes, _) {
            throw MCPSocketChannelError.messageTooLarge(bytes: bytes)
        } catch {
            throw MCPSocketChannelError.badFragment("unsendable message: \(error)")
        }
        for fragment in fragments {
            let body: Data
            do {
                body = try FragmentCodec.encode(fragment)
            } catch {
                throw MCPSocketChannelError.badFragment("fragment encode failed: \(error)")
            }
            try writeFrame(fd: fd, body: body)
        }
    }

    /// Read frames until `reassembler` completes a message, and return its
    /// bytes. A frame that is not a fragment at all throws `.notFragment`
    /// (an older peer); a refused fragment throws `.badFragment`. With a
    /// deadline the budget covers every frame of the message, not each one.
    static func readMessage(
        fd: Int32,
        reassembler: FragmentReassembler,
        deadlineNanos: UInt64? = nil,
        clock: () -> UInt64 = monotonicNanos
    ) throws -> Data {
        while true {
            let body = try readFrame(fd: fd, deadlineNanos: deadlineNanos, clock: clock)
            guard let fragment = FragmentCodec.decode(body) else {
                throw MCPSocketChannelError.notFragment(body)
            }
            switch reassembler.accept(fragment) {
            case .complete(_, _, let message):
                return message
            case .pending, .duplicate:
                continue
            case .rejected(let reason, _, _):
                throw MCPSocketChannelError.badFragment(reason.rawValue)
            }
        }
    }

    /// `readMessage` with a whole-message timeout.
    static func readMessage(
        fd: Int32,
        reassembler: FragmentReassembler,
        timeoutSeconds: Double,
        clock: () -> UInt64 = monotonicNanos
    ) throws -> Data {
        let window = UInt64(max(timeoutSeconds, 0) * 1_000_000_000)
        let (deadline, overflow) = clock().addingReportingOverflow(window)
        return try readMessage(
            fd: fd, reassembler: reassembler, deadlineNanos: overflow ? UInt64.max : deadline, clock: clock
        )
    }

    private static func readFrame(
        fd: Int32, deadlineNanos: UInt64?, clock: () -> UInt64 = monotonicNanos
    ) throws -> Data {
        let prefixData = try readExactly(fd: fd, count: 4, deadlineNanos: deadlineNanos, clock: clock)
        let length = prefixData.withUnsafeBytes { ptr -> UInt32 in
            ptr.loadUnaligned(as: UInt32.self).bigEndian
        }
        let len = Int(length)
        guard len <= MailboxFraming.maxFrameBytes else {
            throw MCPSocketChannelError.frameTooLarge
        }
        return try readExactly(fd: fd, count: len, deadlineNanos: deadlineNanos, clock: clock)
    }
}

// MARK: - Identity-verified lockfile acquisition (reaper-race safe)

/// Open + `flock(LOCK_EX|LOCK_NB)` a socket sidecar `.lock`, then PROVE the held
/// inode is still the one at `path`.
///
/// Why: the startup reaper (`App.reaperSweep`) may unlink an aged orphan `.lock`
/// between a starter's `open` and its `flock`. The reaper only unlinks while
/// holding the lock on the inode it verified, but a starter that opened the same
/// inode just before the unlink can then win the flock on an UNLINKED inode while
/// a second starter creates a fresh file at the same path and also wins its lock
/// — two owners of one socket path. After the flock succeeds we therefore
/// `fstat(fd)` vs `lstat(path)` (dev+ino); on a mismatch, or if the path is gone,
/// the lock is meaningless: close and retry from `open` (bounded).
enum SocketLockFile {
    enum Outcome: Equatable {
        /// The flock is held on the inode currently at the path.
        case locked(fd: Int32)
        /// Another live holder owns the flock.
        case contended
        /// A symlink sits at the lock path (attack tell).
        case symlink
        /// `open` / `flock` failed with this errno.
        case failed(errno: Int32)
        /// The path kept changing identity under us for `maxAttempts` tries.
        case raced
    }

    /// - Parameters:
    ///   - createIfMissing: owners create the sidecar (`true`, the default). A
    ///     reaper must NOT: creating it would make a starting owner see a
    ///     contended lock, and a socket with no sidecar has no owner we can
    ///     prove dead. With `false`, a missing sidecar is `.failed(errno: ENOENT)`.
    ///   - afterFlock: test seam, called with the 0-based attempt number
    ///     right after a successful flock and before the identity check, to
    ///     simulate a reaper unlink/recreate landing in that window.
    static func openLocked(
        path: String,
        createIfMissing: Bool = true,
        maxAttempts: Int = 5,
        afterFlock: (Int) -> Void = { _ in }
    ) -> Outcome {
        let openFlags = O_RDWR | O_CLOEXEC | O_NOFOLLOW | (createIfMissing ? O_CREAT : 0)
        for attempt in 0..<maxAttempts {
            let fd = Darwin.open(path, openFlags, 0o600)
            guard fd >= 0 else {
                let e = errno
                return e == ELOOP ? .symlink : .failed(errno: e)
            }
            if mcpFlockSyscall(fd, LOCK_EX | LOCK_NB) != 0 {
                let e = errno
                Darwin.close(fd)
                return e == EWOULDBLOCK ? .contended : .failed(errno: e)
            }
            afterFlock(attempt)
            var held = stat()
            var onDisk = stat()
            if fstat(fd, &held) == 0, lstat(path, &onDisk) == 0,
               held.st_dev == onDisk.st_dev, held.st_ino == onDisk.st_ino {
                return .locked(fd: fd)
            }
            // Unlinked or replaced since we opened it: this lock guards nothing.
            Darwin.close(fd)
        }
        return .raced
    }
}

// MARK: - Listener bring-up (shared by accept.sock + <uuid>.mcp.sock)

/// Flock-guarded AF_UNIX listener bring-up, factored so both the
/// accept-listener and the per-session `.mcp.sock` listener share identical
/// path-safety discipline. Returns `(listenFd, lockFd)` on success; the caller
/// owns both fds for the listener's lifetime and closes them on teardown
/// (closing `lockFd` releases the flock).
enum MCPSocketListenerBringup {

    static func bind(
        socketURL: URL,
        backlog: Int32,
        logger: Logger,
        afterLockForTesting: (Int) -> Void = { _ in }
    ) throws -> (listenFd: Int32, lockFd: Int32) {
        let lockPath = socketURL.path + ".lock"
        // Identity-verified acquisition: the reaper may unlink an aged orphan
        // lock between our open and flock (see `SocketLockFile`).
        let lFd: Int32
        switch SocketLockFile.openLocked(path: lockPath, afterFlock: afterLockForTesting) {
        case .locked(let fd):
            lFd = fd
        case .contended:
            throw MCPSocketChannelError.addressInUse
        case .symlink:
            logger.error("MCPSocket: symlink at lockfile \(lockPath, privacy: .public) (refusing)")
            throw MCPSocketChannelError.unsafePath
        case .failed(let e):
            throw MCPSocketChannelError.bindFailed(errno: e)
        case .raced:
            logger.error("MCPSocket: lockfile \(lockPath, privacy: .public) kept changing identity during acquisition")
            throw MCPSocketChannelError.bindFailed(errno: EAGAIN)
        }
        // From here, we hold the lock; any throw must close lFd to release it.
        var committed = false
        defer { if !committed { close(lFd) } }

        // lstat type-guard: refuse symlink / directory at the socket path.
        var st = stat()
        if lstat(socketURL.path, &st) == 0 {
            let mode = st.st_mode & S_IFMT
            switch mode {
            case S_IFSOCK, S_IFREG, S_IFIFO:
                try? FileManager.default.removeItem(at: socketURL)
            case S_IFLNK, S_IFDIR:
                logger.error("MCPSocket: attack-tell at socket path \(socketURL.path, privacy: .public)")
                throw MCPSocketChannelError.unsafePath
            default:
                logger.error("MCPSocket: unexpected type at \(socketURL.path, privacy: .public)")
                throw MCPSocketChannelError.unsafePath
            }
        }

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw MCPSocketChannelError.bindFailed(errno: errno) }
        // Belt-and-braces: suppress SIGPIPE per socket so a write to a dead
        // peer converts the signal into EPIPE errno instead of terminating the
        // process. The process-global signal(SIGPIPE, SIG_IGN) in App.swift
        // main() is the primary guard; SO_NOSIGPIPE covers this fd in isolation.
        var nosig: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))
        // Non-blocking listen fd: `MCPSocketListener.accept` polls first, then
        // accept(2)s; a peer that vanishes in between yields EAGAIN (re-poll)
        // instead of parking the thread in a blocking accept forever.
        let listenFlags = fcntl(fd, F_GETFL, 0)
        guard listenFlags >= 0, fcntl(fd, F_SETFL, listenFlags | O_NONBLOCK) == 0 else {
            let e = errno
            close(fd)
            throw MCPSocketChannelError.bindFailed(errno: e)
        }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let path = socketURL.path
        guard path.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else {
            close(fd)
            throw MCPSocketChannelError.bindFailed(errno: ENAMETOOLONG)
        }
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
            let e = errno
            close(fd)
            try? FileManager.default.removeItem(at: socketURL)
            logger.error("MCPSocket: bind failed \(e, privacy: .public) at \(path, privacy: .public)")
            throw MCPSocketChannelError.bindFailed(errno: e)
        }
        if Darwin.chmod(path, 0o600) != 0 {
            logger.error("MCPSocket: chmod(0o600) failed \(errno, privacy: .public) at \(path, privacy: .public)")
        }
        guard listen(fd, backlog) == 0 else {
            let e = errno
            close(fd)
            try? FileManager.default.removeItem(at: socketURL)
            throw MCPSocketChannelError.bindFailed(errno: e)
        }

        committed = true
        return (listenFd: fd, lockFd: lFd)
    }
}

// MARK: - MCPSocketConnection (one accepted peer)

/// A single accepted (or client-side connected) peer. Blocking frame I/O.
/// Thread-safe for one reader + one writer (the relay model: a dedicated
/// reader thread plus the caller's writes). `close()` is idempotent.
///
/// ## fd-recycle safety
///
/// `close()` calls `shutdown(SHUT_RDWR)` first to unblock any concurrent
/// blocking I/O and make future I/O return EPIPE/EOF without releasing the
/// fd number yet. The actual `Darwin.close(fd)` (which frees the number and
/// allows recycle) is deferred to `deinit`, so the number cannot be reused
/// by a new socket while any live `MCPSocketConnection` reference holds it.
/// `send()` and `receive()` check `closed` under the lock before attempting
/// I/O and throw `.closed` immediately rather than racing on a recycled fd.
public final class MCPSocketConnection: @unchecked Sendable {
    private let fd: Int32
    private let lock = NSLock()
    /// Keeps one message's fragments contiguous when writers race.
    private let sendLock = NSLock()
    /// Used only by the (single) reader.
    private let reassembler = FragmentReassembler(channel: .local)
    private var closed = false

    init(fd: Int32) {
        self.fd = fd
    }

    #if DEBUG
    /// Test hook: the raw fd, to assert file-status flags.
    var testHookFd: Int32 { fd }
    #endif

    /// Send one message (as fragments). Throws `.closed` if the peer has
    /// gone or `close()` has already been called.
    public func send(_ message: Data) throws {
        lock.lock()
        let isClosed = closed
        lock.unlock()
        guard !isClosed else { throw MCPSocketChannelError.closed }
        sendLock.lock()
        defer { sendLock.unlock() }
        try MCPSocketFrameIO.writeMessage(fd: fd, message: message)
    }

    /// Blocking-read the next whole message. Throws `.closed` at EOF or if
    /// `close()` has already been called, `.badFragment` on a refused
    /// fragment, `.notFragment` when the peer is an older (pre-fragment)
    /// build.
    public func receive() throws -> Data {
        lock.lock()
        let isClosed = closed
        lock.unlock()
        guard !isClosed else { throw MCPSocketChannelError.closed }
        return try MCPSocketFrameIO.readMessage(fd: fd, reassembler: reassembler)
    }

    /// Bounded `receive()`: throws `.timeout` once `deadlineNanos` (on
    /// `clock`, monotonic nanoseconds) passes. The deadline is absolute, so
    /// one budget can span several reads (the worker's legacy notice skips
    /// notifications under one deadline). A timeout leaves the stream
    /// mid-frame-undefined; the caller must `close()` afterwards.
    func receive(deadlineNanos: UInt64, clock: () -> UInt64 = MCPSocketFrameIO.monotonicNanos) throws -> Data {
        lock.lock()
        let isClosed = closed
        lock.unlock()
        guard !isClosed else { throw MCPSocketChannelError.closed }
        return try MCPSocketFrameIO.readMessage(fd: fd, reassembler: reassembler, deadlineNanos: deadlineNanos, clock: clock)
    }

    /// Write `body` as ONE raw, unfragmented frame — the pre-fragment hop-4
    /// wire format. Used only to tell an older shim, in words it can read,
    /// that it must be restarted (`WorkerSessionManager`'s legacy notice);
    /// everything else goes through `send`.
    public func sendUnfragmentedToOlderPeer(_ body: Data) throws {
        lock.lock()
        let isClosed = closed
        lock.unlock()
        guard !isClosed else { throw MCPSocketChannelError.closed }
        sendLock.lock()
        defer { sendLock.unlock() }
        try MCPSocketFrameIO.writeFrame(fd: fd, body: body)
    }

    /// Idempotent close. Calls `shutdown(SHUT_RDWR)` to unblock concurrent
    /// blocking I/O and signal EOF/EPIPE to in-progress reads/writes, then
    /// marks the connection closed. The underlying fd number is released only
    /// in `deinit` to prevent it from being reused by a new socket while any
    /// reference to this object is still alive (fd-recycle safety).
    public func close() {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return }
        closed = true
        // shutdown makes concurrent send/receive fail immediately without
        // freeing the fd number. Darwin.close is deferred to deinit.
        Darwin.shutdown(fd, SHUT_RDWR)
    }

    deinit {
        // Release the fd number here, not in close(), so that the number
        // cannot be recycled while any live reference to this object exists.
        Darwin.close(fd)
    }
}

// MARK: - MCPSocketListener (worker binds; accepts N peers)

/// AF_UNIX listener. Used by the worker for BOTH:
///   - `worker.accept.sock` — many shim connections over the worker lifetime.
///   - `<mcpUuid>.mcp.sock`  — exactly one shim per session (still modelled as
///                             an accept-once listener for symmetry).
///
/// `accept()` blocks until a peer connects and returns an `MCPSocketConnection`.
/// The caller runs the accept loop on a dedicated thread.
public final class MCPSocketListener: @unchecked Sendable {
    private let socketURL: URL
    private let logger: Logger
    private var listenFd: Int32 = -1
    private var lockFd: Int32 = -1
    private let lock = NSLock()
    private var started = false
    /// Longest single `poll(2)` wait inside `accept`, so a `stop()` (which does
    /// not wake a poller on a closed fd) is noticed promptly. Injectable so tests
    /// can use a tiny value instead of waiting out a real second.
    private let pollSliceMilliseconds: Int32

    public init(socketURL: URL,
                logger: Logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                        category: "MCPSocketListener"),
                pollSliceMilliseconds: Int32 = 1000) {
        self.socketURL = socketURL
        self.logger = logger
        self.pollSliceMilliseconds = max(1, pollSliceMilliseconds)
    }

    #if DEBUG
    /// Test hook: the live listen fd (-1 when stopped), so tests can assert it is
    /// non-blocking and drive `accept(2)` on an empty queue directly.
    var testHookListenFd: Int32 { lock.withLock { listenFd } }
    #endif

    /// The path this listener owns. Exposed for cleanup wiring.
    public var path: String { socketURL.path }

    /// Bind + listen. Backlog default 8 (matches `IPCMailbox`). Throws
    /// `.addressInUse` if a live binder already owns the path.
    public func start(backlog: Int32 = 8) throws {
        lock.lock()
        defer { lock.unlock() }
        guard !started else { return }
        let (lfd, lkfd) = try MCPSocketListenerBringup.bind(
            socketURL: socketURL, backlog: backlog, logger: logger
        )
        listenFd = lfd
        lockFd = lkfd
        started = true
        logger.info("MCPSocketListener listening at \(self.socketURL.path, privacy: .public)")
    }

    /// Block (up to `timeoutSeconds`, if given) until a peer connects; return
    /// the accepted connection. With `timeoutSeconds == nil` this waits
    /// indefinitely (the `worker.accept.sock` model: wait for the next shim across
    /// the worker lifetime). With a finite timeout it throws `.timeout` if no
    /// peer arrives in the window — used by
    /// the per-session `.mcp.sock` relay accept, which must NOT leak its thread
    /// + bound socket + flock if the shim dies or gives up after binding.
    /// Throws `.closed` if the listener was stopped, `.io` on a fatal accept
    /// error.
    ///
    /// The listen fd is `O_NONBLOCK`: we `poll(2)` for readability (in slices of
    /// at most `pollSliceMilliseconds`, so `stop()` is noticed even for an
    /// unbounded wait) and then `accept(2)`. If the peer vanished between
    /// poll-readable and accept, `accept(2)` returns EAGAIN/EWOULDBLOCK instead
    /// of parking the thread forever; that is "no connection yet — re-poll", and
    /// the next `poll` blocks, so it cannot hot-spin.
    ///
    /// `pollForReadability` defaults to the real syscall. Tests can explicitly
    /// elapse a slice after a coordinated stop without waiting for real time.
    public func accept(
        timeoutSeconds: Double? = nil,
        pollForReadability: (inout pollfd, nfds_t, Int32) -> Int32 = { Darwin.poll(&$0, $1, $2) }
    ) throws -> MCPSocketConnection {
        let deadlineNanos: UInt64? = timeoutSeconds.map {
            let (sum, overflow) = DispatchTime.now().uptimeNanoseconds
                .addingReportingOverflow(UInt64(max($0, 0) * 1_000_000_000))
            return overflow ? UInt64.max : sum
        }
        while true {
            let lfd = lock.withLock { listenFd }
            guard lfd >= 0 else { throw MCPSocketChannelError.closed }

            var waitMs = pollSliceMilliseconds
            if let deadlineNanos {
                // Elapsed window → `.timeout` so the caller can tear the
                // half-built session down rather than block forever. Round the
                // remainder UP to whole ms so we never spin on a sub-ms tail.
                let now = DispatchTime.now().uptimeNanoseconds
                guard now < deadlineNanos else { throw MCPSocketChannelError.timeout }
                waitMs = min(waitMs, Int32(min((deadlineNanos - now + 999_999) / 1_000_000, UInt64(Int32.max))))
            }
            var pfd = pollfd(fd: lfd, events: Int16(POLLIN), revents: 0)
            let pr = pollForReadability(&pfd, 1, waitMs)
            if pr == 0 { continue }   // slice elapsed; loop top re-checks deadline / stop
            if pr < 0 {
                let e = errno
                if e == EINTR { continue }
                throw MCPSocketChannelError.io(errno: e)
            }
            if (pfd.revents & Int16(POLLNVAL)) != 0 {
                // Do not disguise an unexpectedly invalid fd as a stop.
                if lock.withLock({ !started }) { throw MCPSocketChannelError.closed }
                throw MCPSocketChannelError.io(errno: EBADF)
            }

            var addr = sockaddr_un()
            var len = socklen_t(MemoryLayout<sockaddr_un>.size)
            let cfd = withUnsafeMutablePointer(to: &addr) { ptr -> Int32 in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    Darwin.accept(lfd, saPtr, &len)
                }
            }
            if cfd >= 0 {
                // BSD accepted sockets INHERIT O_NONBLOCK from the (non-blocking)
                // listen fd; the connection's frame I/O is blocking by design.
                let flags = fcntl(cfd, F_GETFL, 0)
                if flags >= 0 { _ = fcntl(cfd, F_SETFL, flags & ~O_NONBLOCK) }
                // Belt-and-braces SO_NOSIGPIPE on accepted fd.
                var nosig: Int32 = 1
                setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &nosig,
                           socklen_t(MemoryLayout<Int32>.size))
                return MCPSocketConnection(fd: cfd)
            }
            let e = errno
            switch e {
            case EINTR, ECONNABORTED, EAGAIN, EWOULDBLOCK:
                continue
            default:
                // Preserve errno unless stop() actually closed the listener.
                // The long-lived worker loop owns retry/backoff/rate-limited
                // logging; per-session callers already log their failures.
                if lock.withLock({ !started }) { throw MCPSocketChannelError.closed }
                throw MCPSocketChannelError.io(errno: e)
            }
        }
    }

    /// Stop listening, unlink the socket file, and release the flock.
    /// Idempotent. Leaves the `.lock` PATH on disk (same policy as
    /// `IPCMailbox.stop()` — a racing peer must contend on the same inode).
    public func stop() {
        lock.lock()
        defer { lock.unlock() }
        guard started else { return }
        started = false
        if listenFd >= 0 {
            Darwin.close(listenFd)
            listenFd = -1
        }
        try? FileManager.default.removeItem(at: socketURL)
        if lockFd >= 0 {
            Darwin.close(lockFd)   // releases the flock
            lockFd = -1
        }
    }

    deinit { stop() }
}

// MARK: - MCPSocketClient (shim connects)

/// Client side: connects to a worker-owned AF_UNIX socket (the accept
/// listener or a per-session `.mcp.sock`) and exchanges raw length-prefixed
/// frames. Blocking I/O, mirroring `MCPSocketConnection`.
///
/// ## fd-recycle safety
///
/// Same as `MCPSocketConnection`: `disconnect()` calls `shutdown(SHUT_RDWR)`
/// and marks `disconnected = true`, deferring the actual `Darwin.close` to
/// `deinit`. `send()` and `receive()` check the flag under the lock before
/// touching the fd.
public final class MCPSocketClient: @unchecked Sendable {
    private let socketURL: URL
    private let logger: Logger
    private var fd: Int32 = -1
    private var disconnected = false
    private let lock = NSLock()
    /// Keeps one message's fragments contiguous when writers race.
    private let sendLock = NSLock()
    /// Used only by the (single) reader.
    private let reassembler = FragmentReassembler(channel: .local)

    public init(socketURL: URL,
                logger: Logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                        category: "MCPSocketClient")) {
        self.socketURL = socketURL
        self.logger = logger
    }

    #if DEBUG
    /// Test hook: the raw fd (-1 until connected), to speak the pre-fragment
    /// wire format as an older peer would.
    var testHookFd: Int32 { lock.withLock { fd } }
    #endif

    /// Connect to the socket. Throws `.connectFailed(ENOENT)` when the
    /// socket file isn't there yet (worker not up), so callers can back off
    /// and retry during cold launch. Idempotent.
    public func connect() throws {
        lock.lock()
        defer { lock.unlock() }
        if fd >= 0 { return }

        let path = socketURL.path

        // lstat type-guard mirroring MailboxClient: refuse non-socket files.
        var st = stat()
        if lstat(path, &st) == 0 {
            if (st.st_mode & S_IFMT) != S_IFSOCK {
                logger.error("MCPSocketClient: non-socket at \(path, privacy: .public)")
                throw MCPSocketChannelError.connectFailed(errno: EACCES)
            }
        } else if errno == ENOENT {
            throw MCPSocketChannelError.connectFailed(errno: ENOENT)
        }

        let s = socket(AF_UNIX, SOCK_STREAM, 0)
        guard s >= 0 else { throw MCPSocketChannelError.io(errno: errno) }
        // Belt-and-braces SO_NOSIGPIPE (primary guard is signal(SIG_IGN) in main).
        var nosig: Int32 = 1
        setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        guard path.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else {
            close(s)
            throw MCPSocketChannelError.connectFailed(errno: ENAMETOOLONG)
        }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: path.utf8.count + 1) { cptr in
                _ = strcpy(cptr, path)
            }
        }
        let sunLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let result = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.connect(s, saPtr, sunLen)
            }
        }
        guard result == 0 else {
            let e = errno
            close(s)
            throw MCPSocketChannelError.connectFailed(errno: e)
        }
        fd = s
        logger.info("MCPSocketClient connected to \(path, privacy: .public)")
    }

    /// Send one message (as fragments). Throws `.closed` if `disconnect()`
    /// was called.
    public func send(_ message: Data) throws {
        lock.lock()
        let isDisconnected = disconnected
        let f = fd
        lock.unlock()
        guard !isDisconnected, f >= 0 else { throw MCPSocketChannelError.closed }
        sendLock.lock()
        defer { sendLock.unlock() }
        try MCPSocketFrameIO.writeMessage(fd: f, message: message)
    }

    /// Blocking-read the next whole message. Throws `.closed` at EOF or if
    /// `disconnect()` was called, `.badFragment` on a refused fragment.
    public func receive() throws -> Data {
        lock.lock()
        let isDisconnected = disconnected
        let f = fd
        lock.unlock()
        guard !isDisconnected, f >= 0 else { throw MCPSocketChannelError.closed }
        return try MCPSocketFrameIO.readMessage(fd: f, reassembler: reassembler)
    }

    /// Bounded read of the next whole message: throws `.timeout` if all of
    /// its fragments have not arrived within `timeoutSeconds`. Used by the
    /// shim's accept handshake, where a connect() that lands in the backlog
    /// of a listener whose accept loop is not servicing it would otherwise
    /// block `receive()` forever. A timeout leaves the stream mid-frame-
    /// undefined, so the caller must `disconnect()` the client afterwards.
    /// The no-argument `receive()` (long-lived relay reader) still blocks.
    public func receive(timeoutSeconds: Double) throws -> Data {
        lock.lock()
        let isDisconnected = disconnected
        let f = fd
        lock.unlock()
        guard !isDisconnected, f >= 0 else { throw MCPSocketChannelError.closed }
        return try MCPSocketFrameIO.readMessage(fd: f, reassembler: reassembler, timeoutSeconds: timeoutSeconds)
    }

    /// Idempotent close. Calls `shutdown(SHUT_RDWR)` to unblock concurrent
    /// blocking I/O without freeing the fd number. The actual `Darwin.close`
    /// is deferred to `deinit` for fd-recycle safety.
    public func disconnect() {
        lock.lock()
        defer { lock.unlock() }
        guard !disconnected else { return }
        disconnected = true
        if fd >= 0 {
            Darwin.shutdown(fd, SHUT_RDWR)
        }
    }

    deinit {
        if fd >= 0 { Darwin.close(fd) }
    }
}

// MARK: - NSLock convenience

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
