import Foundation
import Darwin
import os.log

// MARK: - MailboxClient
//
// The appex's sending end of the `<mcpUuid>.sock` mailbox (`IPCMailbox` is
// the app's receiving end). One transient connection per fragment: the appex
// connects, writes ONE fragment frame, and disconnects. It never reads — the
// mailbox does not reply — so there is no read path here.
//
// Lives in `Shared` (compiled into both the appex and the app) so the
// fragment forwarding the appex does (`AppexForwarder`) is unit-tested
// against a real `IPCMailbox` in the wired test suite.
//
// ## Why POSIX sockets (Darwin) instead of `Network.framework`?
//
// The same socket the .app's `IPCMailbox` exposes via raw POSIX is mirrored
// with raw POSIX here; one set of `errno` codes, no NWConnection state
// machine, and no need for its reconnect or path-monitor machinery for a
// connection that lives for one write.

/// Errors surfaced by `MailboxClient`.
public enum MailboxClientError: Error, Equatable, Sendable {
    /// `MailboxLocation.socketURL` returned `nil` — the App Group
    /// container is unreachable (or the mcpUuid is malformed).
    case appGroupUnavailable
    /// `connect(2)` failed with the carried `errno`. The most common
    /// case is `ECONNREFUSED` (no server listening) or `ENOENT` (the
    /// socket file isn't there because that MCP session has ended).
    case connectFailed(errno: Int32)
    /// `send` was called on a client that isn't connected, or the write
    /// failed because the peer went away.
    case disconnected
    /// The fragment could not be encoded into one frame.
    case framing(String)
    /// Raw POSIX I/O error.
    case io(errno: Int32)
}

/// Send-only client for one `<mcpUuid>.sock` mailbox.
public final class MailboxClient: @unchecked Sendable {

    public private(set) var isConnected: Bool = false

    /// Longest a single frame write may block (`SO_SNDTIMEO`).
    static let sendTimeoutSeconds = 5

    private let socketURL: URL
    private let lock = NSLock()
    private let logger = Logger(
        subsystem: "com.rungie.claude-in-safari.Extension",
        category: "MailboxClient"
    )
    private var fd: Int32 = -1

    /// Target `<App Group>/mailboxes/<mcpUUID>.sock`.
    ///
    /// Throws `MailboxClientError.appGroupUnavailable` if the App Group
    /// container is unreachable or `mcpUUID` isn't Crockford base-32.
    public init(appGroupId: String, mcpUUID: String) throws {
        guard let url = MailboxLocation.socketURL(appGroupId: appGroupId, mcpUUID: mcpUUID) else {
            throw MailboxClientError.appGroupUnavailable
        }
        self.socketURL = url
    }

    /// Target a specific socket URL (broadcast fan-out, tests).
    public init(socketURL: URL) {
        self.socketURL = socketURL
    }

    deinit {
        if fd >= 0 { close(fd) }
    }

    /// Open a connection. Throws `connectFailed` if the socket file is
    /// missing, is not a socket, or no one is listening. Idempotent.
    public func connect() throws {
        lock.lock()
        defer { lock.unlock() }
        if isConnected { return }
        let path = socketURL.path

        // lstat type-guard (defense-in-depth symmetry with IPCMailbox's
        // `unlinkIfPlausibleStale`): refuse planted regular files, FIFOs,
        // symlinks or directories at the socket path. ENOENT keeps the same
        // vocabulary `connect(2)` would use.
        var st = stat()
        if lstat(path, &st) == 0 {
            let mode = st.st_mode & S_IFMT
            if mode != S_IFSOCK {
                logger.error(
                    "Refusing to connect: non-socket file at \(path, privacy: .public) (mode \(String(format: "0o%o", mode), privacy: .public))"
                )
                throw MailboxClientError.connectFailed(errno: EACCES)
            }
        } else if errno == ENOENT {
            throw MailboxClientError.connectFailed(errno: ENOENT)
        }

        let s = socket(AF_UNIX, SOCK_STREAM, 0)
        guard s >= 0 else { throw MailboxClientError.io(errno: errno) }
        var nosig: Int32 = 1
        setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))
        // Bound a blocked write (mailbox busy with another peer, or wedged):
        // after this long `write(2)` fails with EAGAIN and the fragment is
        // reported as undeliverable instead of hanging the appex.
        var sendTimeout = timeval(tv_sec: Self.sendTimeoutSeconds, tv_usec: 0)
        setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &sendTimeout, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        guard path.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else {
            close(s)
            throw MailboxClientError.connectFailed(errno: ENAMETOOLONG)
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
            logger.error("connect() failed for \(path, privacy: .public): \(e, privacy: .public)")
            throw MailboxClientError.connectFailed(errno: e)
        }
        fd = s
        isConnected = true
    }

    /// Write one fragment as one frame. The fd is blocking, so a frame
    /// larger than the AF_UNIX send buffer blocks until the mailbox (which
    /// drains on its own queue) reads it, for at most `sendTimeoutSeconds`.
    public func send(_ fragment: Fragment) throws {
        let frame: Data
        do {
            frame = try MailboxFraming.frame(FragmentCodec.encode(fragment))
        } catch {
            throw MailboxClientError.framing(String(describing: error))
        }
        lock.lock()
        defer { lock.unlock() }
        guard isConnected, fd >= 0 else { throw MailboxClientError.disconnected }
        var remaining = frame[...]
        while !remaining.isEmpty {
            let n = remaining.withUnsafeBytes { ptr -> Int in
                guard let base = ptr.baseAddress else { return 0 }
                return Darwin.write(fd, base, ptr.count)
            }
            if n < 0 {
                if errno == EINTR { continue }
                disconnectLocked()
                throw MailboxClientError.disconnected
            }
            if n == 0 {
                disconnectLocked()
                throw MailboxClientError.disconnected
            }
            remaining = remaining.dropFirst(n)
        }
    }

    /// Close the socket. Idempotent.
    public func disconnect() {
        lock.lock()
        defer { lock.unlock() }
        disconnectLocked()
    }

    private func disconnectLocked() {
        guard isConnected else { return }
        isConnected = false
        if fd >= 0 {
            close(fd)
            fd = -1
        }
    }
}
