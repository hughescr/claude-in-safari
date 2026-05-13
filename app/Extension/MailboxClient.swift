import Foundation
import Darwin
import os.log

// MARK: - MailboxClient (P10)
//
// Extension-side counterpart to `IPCMailbox` (P9). Connects to the .app's
// Unix domain socket inside the App Group container and exchanges
// length-prefixed JSON envelopes using the framing defined in
// `MailboxProtocol.swift`.
//
// ## Why POSIX sockets (Darwin) instead of `Network.framework`?
//
// `Network.framework`'s `NWEndpoint.unix` was added in macOS 10.15 and is
// usable from a sandboxed app-extension *if* the path is reachable from
// the .appex sandbox (which the App Group container is). In testing this
// the same socket the .app's `IPCMailbox` exposes via raw POSIX is
// trivially mirrored with raw POSIX on this side; using the same socket
// API on both ends keeps the diagnostic surface tiny (one set of `errno`
// codes, no NWConnection state machine to interpret). The mailbox
// connection lives for the duration of a port handshake — measured in
// milliseconds-to-minutes, not "it must be a long-lived background
// channel" — so we don't need NWConnection's automatic reconnect or
// path-monitor bells. Mirroring the server's POSIX implementation is
// the lowest-surface choice.
//
// ## Threading
//
// All socket I/O is serialized on a dedicated `DispatchQueue`. Sends are
// synchronous from the caller's POV (we hop onto the queue, `write(2)`,
// and return). Receives accumulate into an inbound buffer that's drained
// into per-call continuations stored in a FIFO of waiters or in an
// id-keyed map for `await(id:)`.
//
// ## Lifecycle vs. the .appex
//
// macOS recreates `SafariWebExtensionHandler` per request for
// `sendNativeMessage` and *may* keep one alive for `connectNative`
// ports. We don't assume either. Each `SafariWebExtensionHandler`
// instance owns at most one `MailboxClient`; if the underlying socket
// drops we mark `isConnected = false` and surface
// `MailboxClientError.disconnected` from subsequent send/receive calls.
// The handler can rebuild a client cheaply on the next request.

/// Errors surfaced by `MailboxClient`. Distinct from
/// `MailboxFraming.FramingError` and `POSIXError` because callers want a
/// stable shape regardless of which layer threw.
public enum MailboxClientError: Error, Equatable, Sendable {
    /// `MailboxLocation.socketURL` returned `nil` — the App Group
    /// container is unreachable. Almost always an entitlement bug.
    case appGroupUnavailable
    /// `connect(2)` failed with the carried `errno`. The most common
    /// case is `ECONNREFUSED` (no server listening) or `ENOENT` (the
    /// socket file isn't there yet because the .app hasn't started).
    case connectFailed(errno: Int32)
    /// `send`/`receive` was called on a client that isn't connected, or
    /// a previously-connected client whose socket has dropped.
    case disconnected
    /// `receive(timeout:)` waited the full timeout without an envelope
    /// arriving.
    case timeout
    /// A frame failed to decode. The wrapped string is the underlying
    /// `MailboxFraming.FramingError` description.
    case framing(String)
    /// Raw POSIX I/O error during read/write.
    case io(errno: Int32)
}

/// Lightweight client for the IPC mailbox.
///
/// Typical use:
///
/// ```swift
/// let client = try MailboxClient(appGroupId: AppConstants.appGroupId)
/// try client.connect()
/// try client.send(envelope)
/// let resp = try await client.receive(timeout: 5)
/// client.disconnect()
/// ```
final class MailboxClient: @unchecked Sendable {

    // MARK: - Public state

    private(set) var isConnected: Bool = false

    // MARK: - Private state

    private let socketURL: URL
    private let queue = DispatchQueue(
        label: "com.rungie.claude-in-safari.Extension.mailboxClient"
    )
    private let logger = Logger(
        subsystem: "com.rungie.claude-in-safari.Extension",
        category: "MailboxClient"
    )

    private var fd: Int32 = -1
    private var readSource: DispatchSourceRead?

    /// Inbound byte buffer; we accumulate raw bytes here until a full
    /// frame is available, then parse and dispatch.
    private var inboundBuffer = Data()

    /// One generic-receive waiter. Identified by a UUID so each
    /// `receive(timeout:)` call's timeout closure resumes ITS continuation
    /// — not whatever continuation happens to be at the FIFO head when the
    /// timeout fires. Without this id the previous implementation could
    /// have Call A's timeout wake up Call B's continuation, corrupting both
    /// callers' results (this is the FIFO-corruption bug Codex caught on
    /// the 8th review pass).
    private struct EnvelopeWaiter {
        let id: UUID
        let continuation: CheckedContinuation<Envelope, Error>
    }
    /// FIFO of continuations waiting for the next envelope of any kind.
    /// Each call to `receive(timeout:)` enqueues one. Order matters for
    /// envelope delivery (oldest waiter wins via `nextEnvelopeWaiters.first`),
    /// but timeouts are id-keyed and pluck themselves out without disturbing
    /// peers' order.
    private var nextEnvelopeWaiters: [EnvelopeWaiter] = []

    /// Map from request id → continuation awaiting a matching tool_response.
    /// Used by `awaitResponse(id:timeout:)`.
    private var pendingResponses: [String: CheckedContinuation<ToolResponse, Error>] = [:]

    // MARK: - Init

    /// Initialize a client targeting the legacy single-client
    /// `<App Group>/mailbox.sock`. Retained for backward compatibility.
    /// Throws `MailboxClientError.appGroupUnavailable` if the container
    /// can't be resolved (missing entitlement or unprovisioned group).
    init(appGroupId: String) throws {
        guard let url = MailboxLocation.socketURL(appGroupId: appGroupId) else {
            throw MailboxClientError.appGroupUnavailable
        }
        self.socketURL = url
    }

    /// Initialize a client targeting a per-MCP-server socket at
    /// `<App Group>/mailboxes/<mcpUUID>.sock`.
    ///
    /// Throws `MailboxClientError.appGroupUnavailable` if:
    ///   - the App Group container is unreachable, or
    ///   - `mcpUUID` doesn't match the Crockford base-32 pattern.
    init(appGroupId: String, mcpUUID: String) throws {
        guard let url = MailboxLocation.socketURL(appGroupId: appGroupId, mcpUUID: mcpUUID) else {
            throw MailboxClientError.appGroupUnavailable
        }
        self.socketURL = url
    }

    /// Test seam: build a client targeting a specific socket URL,
    /// bypassing the App-Group lookup.
    init(socketURL: URL) {
        self.socketURL = socketURL
    }

    deinit {
        // Best-effort tear-down.
        if fd >= 0 {
            close(fd)
            fd = -1
        }
    }

    // MARK: - Connect / disconnect

    /// Open a connection to the .app's mailbox socket. Throws
    /// `MailboxClientError.connectFailed` if the socket file is missing
    /// or no one is listening (most likely the .app isn't running yet).
    /// Idempotent: re-calling on a connected client is a no-op.
    func connect() throws {
        try queue.sync {
            try _connectLocked()
        }
    }

    private func _connectLocked() throws {
        if isConnected { return }

        let path = socketURL.path

        // Fix-up #17 (defense-in-depth symmetry with IPCMailbox.swift):
        // lstat the socket path before connect(2) to refuse non-socket
        // files. The server side (`unlinkIfPlausibleStale` in
        // `IPCMailbox.swift`) already lstat-checks the path before
        // unlink; mirror that policy here so the extension-side connect
        // path also refuses to engage with planted regular files,
        // FIFOs, symlinks, or directories. A same-team-signed local app
        // could plant a regular file at the App Group socket path —
        // raw `connect()` would fail with `ENOTSOCK` (benign DoS, no
        // data is sent before connect), but we close the asymmetry
        // and emit a clearer diagnostic.
        //
        // Error vocabulary:
        //   - lstat ENOENT → connectFailed(ENOENT) (matches the existing
        //     "no socket yet" path; the .app hasn't started).
        //   - non-S_IFSOCK present → connectFailed(EACCES). EACCES is
        //     the "policy refusal" surface used by the server-side
        //     `unlinkIfPlausibleStale` for the same family of attack
        //     tells (Fix-up #16 standardized on EACCES over EPERM).
        //   - lstat success on S_IFSOCK → proceed.
        //   - lstat fails with anything other than ENOENT → let the
        //     subsequent `connect(2)` surface the underlying error;
        //     the lstat is best-effort defense-in-depth.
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
            // Socket file isn't there yet — the .app hasn't started or
            // the listener is between bind cycles. Surface as the same
            // ENOENT error connect(2) would have produced, so callers
            // and tests see one error vocabulary regardless of which
            // syscall caught it.
            throw MailboxClientError.connectFailed(errno: ENOENT)
        }
        // Other lstat errnos (e.g. EACCES on a parent dir) fall through
        // to connect(2), which will surface the underlying problem.

        let s = socket(AF_UNIX, SOCK_STREAM, 0)
        guard s >= 0 else {
            throw MailboxClientError.io(errno: errno)
        }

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
            logger.error(
                "connect() failed for \(path, privacy: .public): \(e, privacy: .public)"
            )
            throw MailboxClientError.connectFailed(errno: e)
        }

        // Bump the socket send and receive buffers to 1 MiB so that
        // large frames (e.g. computer.screenshot's 200–500 KiB base64
        // PNG dataUrl) fit in a single write without hitting EAGAIN.
        // Non-fatal: writeAll handles EAGAIN via poll(POLLOUT), so
        // correctness is preserved even if the setsockopt fails or is
        // capped by macOS.
        var sndBuf: Int32 = 1 * 1024 * 1024
        if setsockopt(s, SOL_SOCKET, SO_SNDBUF, &sndBuf, socklen_t(MemoryLayout<Int32>.size)) != 0 {
            logger.warning("setsockopt(SO_SNDBUF) failed: \(errno, privacy: .public)")
        }
        var rcvBuf: Int32 = 1 * 1024 * 1024
        if setsockopt(s, SOL_SOCKET, SO_RCVBUF, &rcvBuf, socklen_t(MemoryLayout<Int32>.size)) != 0 {
            logger.warning("setsockopt(SO_RCVBUF) failed: \(errno, privacy: .public)")
        }

        // Switch to non-blocking so the read source can drain reliably.
        // writeAll handles EAGAIN via poll(POLLOUT) rather than bailing,
        // so non-blocking mode is safe for arbitrarily-large frames.
        var flags = fcntl(s, F_GETFL, 0)
        flags |= O_NONBLOCK
        _ = fcntl(s, F_SETFL, flags)

        fd = s
        isConnected = true
        inboundBuffer.removeAll(keepingCapacity: true)

        let rsrc = DispatchSource.makeReadSource(fileDescriptor: s, queue: queue)
        rsrc.setEventHandler { [weak self] in
            self?.handleReadable()
        }
        rsrc.setCancelHandler { [weak self] in
            guard let self else { return }
            if self.fd >= 0 {
                close(self.fd)
                self.fd = -1
            }
        }
        readSource = rsrc
        rsrc.resume()

        logger.info("Mailbox client connected to \(path, privacy: .public)")
    }

    /// Close the socket. Idempotent.
    func disconnect() {
        queue.sync {
            self._disconnectLocked()
        }
    }

    private func _disconnectLocked() {
        guard isConnected else { return }
        isConnected = false
        readSource?.cancel()
        readSource = nil
        // The cancel handler closes the fd. Defensively clear waiters.
        let pending = pendingResponses
        pendingResponses.removeAll()
        for (_, cont) in pending {
            cont.resume(throwing: MailboxClientError.disconnected)
        }
        let waiters = nextEnvelopeWaiters
        nextEnvelopeWaiters.removeAll()
        for w in waiters {
            w.continuation.resume(throwing: MailboxClientError.disconnected)
        }
    }

    // MARK: - Send

    /// Encode and write one envelope as a single 4-byte BE length-
    /// prefixed JSON frame. Throws if not connected or if the write
    /// fails.
    func send(_ envelope: Envelope) throws {
        let frame: Data
        do {
            frame = try MailboxFraming.encode(envelope)
        } catch let err as MailboxFraming.FramingError {
            throw MailboxClientError.framing(String(describing: err))
        }
        try queue.sync {
            guard self.isConnected, self.fd >= 0 else {
                throw MailboxClientError.disconnected
            }
            do {
                try Self.writeAll(fd: self.fd, data: frame)
            } catch {
                // A failed write means the peer is gone; surface it as
                // disconnected so callers can decide whether to retry.
                self._disconnectLocked()
                throw MailboxClientError.disconnected
            }
        }
    }

    // Handle EAGAIN by waiting for write readiness; large frames
    // (e.g. computer.screenshot's ~200 KiB dataUrl) routinely exceed
    // the kernel send buffer even after setsockopt(SO_SNDBUF). The
    // poll(POLLOUT) loop makes writeAll correct for any frame size up
    // to maxFrameBytes (16 MiB).
    private static func writeAll(fd: Int32, data: Data) throws {
        var remaining = data
        while !remaining.isEmpty {
            let n = remaining.withUnsafeBytes { (ptr: UnsafeRawBufferPointer) -> Int in
                guard let base = ptr.baseAddress else { return 0 }
                return Darwin.write(fd, base, remaining.count)
            }
            if n < 0 {
                if errno == EINTR { continue }
                if errno == EAGAIN || errno == EWOULDBLOCK {
                    // Kernel send buffer full — wait for write readiness
                    // with a 5s timeout, then retry. This handles frames
                    // that exceed the SO_SNDBUF limit (e.g. the 200–500 KiB
                    // base64 PNG from computer.screenshot) without bailing.
                    var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                    let pollResult = withUnsafeMutablePointer(to: &pfd) { ptr in
                        Darwin.poll(ptr, 1, 5_000) // 5s timeout in ms
                    }
                    if pollResult < 0 {
                        if errno == EINTR { continue }
                        throw POSIXError(.init(rawValue: errno) ?? .EIO)
                    }
                    if pollResult == 0 {
                        throw POSIXError(.ETIMEDOUT)
                    }
                    // Either POLLOUT or an error revent — retry the write;
                    // the loop will catch a hard error on the next iteration
                    // if the socket is genuinely broken.
                    continue
                }
                throw POSIXError(.init(rawValue: errno) ?? .EIO)
            }
            if n == 0 {
                throw POSIXError(.EPIPE)
            }
            remaining = remaining.advanced(by: n)
        }
    }

    // MARK: - Receive

    /// Pull the next envelope off the wire. Times out after `timeout`
    /// seconds with `MailboxClientError.timeout`.
    ///
    /// Each call generates a unique `waiterId` so its timeout fires
    /// against its own continuation. With concurrent generic `receive()`
    /// calls outstanding, Call A's timeout MUST NOT wake up Call B's
    /// waiter — that's the FIFO-corruption bug fix from review pass #8.
    func receive(timeout: TimeInterval = 5.0) async throws -> Envelope {
        let waiterId = UUID()
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Envelope, Error>) in
            queue.async {
                guard self.isConnected else {
                    cont.resume(throwing: MailboxClientError.disconnected)
                    return
                }
                self.nextEnvelopeWaiters.append(EnvelopeWaiter(id: waiterId, continuation: cont))
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in
                guard let self else { return }
                self.queue.async {
                    // Resume our own waiter, NOT the FIFO head. If an
                    // envelope already arrived and consumed our entry,
                    // `firstIndex(where:)` returns nil and this is a no-op.
                    guard let idx = self.nextEnvelopeWaiters.firstIndex(where: { $0.id == waiterId }) else { return }
                    let waiter = self.nextEnvelopeWaiters.remove(at: idx)
                    waiter.continuation.resume(throwing: MailboxClientError.timeout)
                }
            }
        }
    }

    /// Await a tool_response envelope with the given id. Other envelope
    /// kinds (`hello`, `heartbeat`) that arrive while waiting are
    /// dispatched to the generic FIFO and ignored by this awaiter.
    func awaitResponse(id: String, timeout: TimeInterval = 30.0) async throws -> ToolResponse {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<ToolResponse, Error>) in
            queue.async {
                guard self.isConnected else {
                    cont.resume(throwing: MailboxClientError.disconnected)
                    return
                }
                // Defense-in-depth: detect a duplicate registration on the
                // same id before we overwrite it. This shouldn't happen in
                // practice (request ids are UUIDs), but if it ever does, the
                // overwritten continuation would leak forever.
                if let existing = self.pendingResponses.removeValue(forKey: id) {
                    self.logger.warning(
                        "awaitResponse: pendingResponses already had entry for id \(id, privacy: .public); resuming previous waiter with error"
                    )
                    existing.resume(throwing: MailboxClientError.io(errno: EALREADY))
                }
                self.pendingResponses[id] = cont
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in
                guard let self else { return }
                self.queue.async {
                    if let pending = self.pendingResponses.removeValue(forKey: id) {
                        pending.resume(throwing: MailboxClientError.timeout)
                    }
                }
            }
        }
    }

    // MARK: - Read loop (runs on `queue`)

    private func handleReadable() {
        var chunk = [UInt8](repeating: 0, count: 4096)
        readLoop: while true {
            let n = chunk.withUnsafeMutableBufferPointer { buf -> Int in
                guard let base = buf.baseAddress else { return 0 }
                return Darwin.read(self.fd, base, buf.count)
            }
            if n > 0 {
                inboundBuffer.append(contentsOf: chunk.prefix(n))
                // Drain any complete frames immediately so the buffer
                // doesn't accumulate multiple frames at once.
                if !drainFrames() { return }
                if !inboundBufferWithinBounds() {
                    logger.error(
                        "Inbound buffer exceeded bounds (\(self.inboundBuffer.count, privacy: .public) bytes); disconnecting"
                    )
                    _disconnectLocked()
                    return
                }
                continue
            }
            if n == 0 {
                // EOF — server closed.
                logger.info("Mailbox client read EOF; disconnecting")
                _disconnectLocked()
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
            _disconnectLocked()
            return
        }
    }

    /// Sanity check that `inboundBuffer` hasn't grown beyond what the
    /// framing protocol could plausibly need (see IPCMailbox for the
    /// full rationale; this mirrors that policy on the client side).
    private func inboundBufferWithinBounds() -> Bool {
        guard let (length, prefixSize) = MailboxFraming.peekLength(from: inboundBuffer) else {
            return inboundBuffer.count <= 4
        }
        if length > MailboxFraming.maxFrameBytes { return false }
        return inboundBuffer.count <= prefixSize + length
    }

    /// Drain as many complete frames as possible. Returns `false` if a
    /// catastrophic framing fault forced a disconnect; `true` otherwise.
    @discardableResult
    private func drainFrames() -> Bool {
        while true {
            do {
                guard let (env, consumed) = try MailboxFraming.decodeOne(from: inboundBuffer) else {
                    return true
                }
                inboundBuffer.removeFirst(consumed)
                deliver(env)
            } catch let MailboxFraming.FramingError.decodeWithFrame(desc, body, consumed) {
                logger.error(
                    "Frame body decode error (recovering): \(desc, privacy: .public)"
                )
                inboundBuffer.removeFirst(consumed)
                if let id = MailboxFraming.extractIdLoosely(fromBody: body) {
                    let resp = ToolResponse.errResponse(
                        id: id,
                        mcpUuid: "000000000000",
                        error: ToolResponseError(
                            code: .envelopeParseError,
                            message: "Failed to decode envelope: \(desc)"
                        )
                    )
                    if let frame = try? MailboxFraming.encode(.toolResponse(resp)),
                       self.fd >= 0 {
                        do {
                            try Self.writeAll(fd: self.fd, data: frame)
                        } catch {
                            logger.error(
                                "Failed to send envelope_parse_error reply: \(String(describing: error), privacy: .public)"
                            )
                        }
                    }
                } else {
                    FileHandle.standardError.write(
                        Data("MailboxClient: dropped malformed envelope (no recoverable id)\n".utf8)
                    )
                }
                continue
            } catch {
                logger.error("Frame decode error: \(String(describing: error), privacy: .public)")
                _disconnectLocked()
                return false
            }
        }
    }

    private func deliver(_ env: Envelope) {
        // 1) Tool responses route to id-keyed waiters first.
        if case .toolResponse(let resp) = env {
            if let cont = pendingResponses.removeValue(forKey: resp.id) {
                cont.resume(returning: resp)
                return
            }
        }
        // 2) Fall through to FIFO of generic receive() waiters.
        if let first = nextEnvelopeWaiters.first {
            nextEnvelopeWaiters.removeFirst()
            first.continuation.resume(returning: env)
            return
        }
        // 3) No waiter — drop the envelope. The .appex side has no
        //    reason to receive unsolicited messages; this is a
        //    defensive fallback for `hello`/`heartbeat` sent the
        //    "wrong way" by a misconfigured server.
        logger.debug("Dropped unsolicited envelope of kind \(String(describing: env), privacy: .public)")
    }
}
