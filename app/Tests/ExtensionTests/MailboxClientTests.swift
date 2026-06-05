import XCTest
import Darwin
@testable import Extension
@testable import ClaudeSafariConnector

/// Round-trip tests for `MailboxClient`. Build a tiny in-test Unix
/// domain socket server, point a `MailboxClient` at it, and exercise
/// the framing and async receive paths.
///
/// These tests are deliberately self-contained: they neither read nor
/// write inside the App Group container, and they don't require an
/// Accessibility / Apple Events grant. They can run on any CI host
/// that has a writable temp directory.
///
/// Not wired into `ConnectorTests` — see the top-of-file comment in
/// `SafariWebExtensionHandlerTests.swift` for the full rationale and
/// instructions for enabling this suite.
final class MailboxClientTests: XCTestCase {

    // MARK: - Tiny in-test server

    /// A minimal Unix-socket server that accepts one client and echoes
    /// frames according to a caller-supplied policy. Lives only for the
    /// duration of a single test.
    final class FakeMailboxServer {
        let socketURL: URL
        private var listenFd: Int32 = -1
        private let queue = DispatchQueue(label: "FakeMailboxServer")
        private var clientFd: Int32 = -1
        private var listenSource: DispatchSourceRead?
        private var readSource: DispatchSourceRead?
        private var inbound = Data()
        var onEnvelope: ((Envelope) -> Void)?

        init() throws {
            // Use a short, unique path inside $TMPDIR.
            let tmp = FileManager.default.temporaryDirectory
            let name = "csc-mailbox-\(UUID().uuidString.prefix(8)).sock"
            self.socketURL = tmp.appendingPathComponent(String(name))
            try start()
        }

        deinit {
            stop()
        }

        private func start() throws {
            try? FileManager.default.removeItem(at: socketURL)
            let fd = socket(AF_UNIX, SOCK_STREAM, 0)
            guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }

            var flags = fcntl(fd, F_GETFL, 0)
            flags |= O_NONBLOCK
            _ = fcntl(fd, F_SETFL, flags)

            var addr = sockaddr_un()
            addr.sun_family = sa_family_t(AF_UNIX)
            let path = socketURL.path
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
                throw POSIXError(.init(rawValue: e) ?? .EIO)
            }
            guard listen(fd, 1) == 0 else {
                let e = errno
                close(fd)
                throw POSIXError(.init(rawValue: e) ?? .EIO)
            }
            self.listenFd = fd

            let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
            src.setEventHandler { [weak self] in
                self?.handleAccept()
            }
            self.listenSource = src
            src.resume()
        }

        func stop() {
            queue.sync {
                self.readSource?.cancel()
                self.readSource = nil
                if self.clientFd >= 0 {
                    close(self.clientFd)
                    self.clientFd = -1
                }
                self.listenSource?.cancel()
                self.listenSource = nil
                if self.listenFd >= 0 {
                    close(self.listenFd)
                    self.listenFd = -1
                }
                try? FileManager.default.removeItem(at: self.socketURL)
            }
        }

        private func handleAccept() {
            var addr = sockaddr_un()
            var len = socklen_t(MemoryLayout<sockaddr_un>.size)
            let cfd = withUnsafeMutablePointer(to: &addr) { ptr -> Int32 in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    Darwin.accept(self.listenFd, saPtr, &len)
                }
            }
            if cfd < 0 { return }
            self.clientFd = cfd

            var flags = fcntl(cfd, F_GETFL, 0)
            flags |= O_NONBLOCK
            _ = fcntl(cfd, F_SETFL, flags)

            let rsrc = DispatchSource.makeReadSource(fileDescriptor: cfd, queue: queue)
            rsrc.setEventHandler { [weak self] in
                self?.handleReadable()
            }
            self.readSource = rsrc
            rsrc.resume()
        }

        private func handleReadable() {
            var chunk = [UInt8](repeating: 0, count: 4096)
            while true {
                let n = chunk.withUnsafeMutableBufferPointer { buf -> Int in
                    guard let base = buf.baseAddress else { return 0 }
                    return Darwin.read(self.clientFd, base, buf.count)
                }
                if n > 0 {
                    inbound.append(contentsOf: chunk.prefix(n))
                    continue
                }
                if n == 0 { return }
                if errno == EAGAIN || errno == EWOULDBLOCK { break }
                if errno == EINTR { continue }
                return
            }
            while true {
                do {
                    guard let (env, consumed) = try MailboxFraming.decodeOne(from: inbound) else { break }
                    inbound.removeFirst(consumed)
                    onEnvelope?(env)
                } catch {
                    return
                }
            }
        }

        /// Push an envelope to the connected client.
        func send(_ env: Envelope) throws {
            try queue.sync {
                guard self.clientFd >= 0 else { throw POSIXError(.ENOTCONN) }
                let frame = try MailboxFraming.encode(env)
                var remaining = frame
                while !remaining.isEmpty {
                    let n = remaining.withUnsafeBytes { (ptr: UnsafeRawBufferPointer) -> Int in
                        guard let base = ptr.baseAddress else { return 0 }
                        return Darwin.write(self.clientFd, base, remaining.count)
                    }
                    if n <= 0 { throw POSIXError(.EIO) }
                    remaining = remaining.advanced(by: n)
                }
            }
        }
    }

    // MARK: - Helpers

    private func makeRequest(id: String = UUID().uuidString) -> Envelope {
        .toolRequest(ToolRequest(id: id, mcpUuid: "A1B2C3D4E5F6", tool: "tabs_context", params: .object([:])))
    }

    private func makeOkResponse(id: String) -> Envelope {
        .toolResponse(.okResponse(id: id, mcpUuid: "A1B2C3D4E5F6", result: .object(["tabs": .array([])])))
    }

    // MARK: - Tests

    func testConnectFailsWhenNoServer() {
        // Nonexistent socket path → connect should throw connectFailed.
        let fakeURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-no-server-\(UUID().uuidString).sock")
        let client = MailboxClient(socketURL: fakeURL)
        XCTAssertThrowsError(try client.connect()) { err in
            guard case MailboxClientError.connectFailed = err else {
                XCTFail("expected connectFailed, got \(err)")
                return
            }
        }
        XCTAssertFalse(client.isConnected)
    }

    func testRoundTripRequestResponse() async throws {
        let server = try FakeMailboxServer()
        defer { server.stop() }

        let client = MailboxClient(socketURL: server.socketURL)
        try client.connect()
        XCTAssertTrue(client.isConnected)

        // When the server sees a tool_request, echo a matching response.
        server.onEnvelope = { env in
            guard case .toolRequest(let req) = env else { return }
            try? server.send(.toolResponse(.okResponse(id: req.id, mcpUuid: req.mcpUuid, result: .string("pong"))))
        }

        let req = ToolRequest(id: UUID().uuidString, mcpUuid: "A1B2C3D4E5F6", tool: "tabs_context", params: .object([:]))
        try client.send(.toolRequest(req))

        let resp = try await client.awaitResponse(id: req.id, timeout: 2.0)
        XCTAssertTrue(resp.ok)
        XCTAssertEqual(resp.id, req.id)
        XCTAssertEqual(resp.result, .string("pong"))

        client.disconnect()
        XCTAssertFalse(client.isConnected)
    }

    func testReceiveTimesOut() async throws {
        let server = try FakeMailboxServer()
        defer { server.stop() }

        let client = MailboxClient(socketURL: server.socketURL)
        try client.connect()

        do {
            _ = try await client.receive(timeout: 0.2)
            XCTFail("expected timeout")
        } catch MailboxClientError.timeout {
            // ok
        } catch {
            XCTFail("expected MailboxClientError.timeout, got \(error)")
        }
    }

    /// Review pass #8 (Codex): with concurrent generic `receive()` calls,
    /// each call's timeout must resume ITS OWN continuation — not whichever
    /// continuation happens to be at the FIFO head when the timeout fires.
    /// The previous implementation popped `nextEnvelopeWaiters.first` on
    /// every timeout, meaning Call A's timeout could wake Call B's waiter,
    /// corrupting both callers' results.
    ///
    /// This test fires two concurrent `receive(timeout:)` calls with no
    /// envelopes in flight; both must time out independently with their
    /// OWN MailboxClientError.timeout. Without the fix, one of them would
    /// block past its deadline (the other call's timeout closure would
    /// have plucked it out of the FIFO at the wrong moment) and the test
    /// would deadlock until the trailing receive's own timeout finally
    /// fired against the now-empty FIFO.
    ///
    /// NB: this test bundle is currently NOT wired into the XCTest target
    /// (`project.yml` excludes `ExtensionTests/**`). The test is written
    /// against the live API and will run as soon as P13 wires the target.
    /// Document-only for now.
    func testConcurrentReceivesTimeoutIndependently() async throws {
        let server = try FakeMailboxServer()
        defer { server.stop() }

        let client = MailboxClient(socketURL: server.socketURL)
        try client.connect()

        // Two concurrent receives, neither will get an envelope before the
        // timeout. With the FIFO-corruption bug, one would either deadlock
        // (waiting for the OTHER's timeout to plug the gap) or resume with
        // the wrong continuation. With the fix, both resume cleanly with
        // MailboxClientError.timeout.
        async let r1: Envelope = client.receive(timeout: 0.5)
        async let r2: Envelope = client.receive(timeout: 0.5)

        do {
            _ = try await r1
            XCTFail("expected r1 timeout")
        } catch MailboxClientError.timeout {
            // ok
        } catch {
            XCTFail("expected r1 MailboxClientError.timeout, got \(error)")
        }
        do {
            _ = try await r2
            XCTFail("expected r2 timeout")
        } catch MailboxClientError.timeout {
            // ok
        } catch {
            XCTFail("expected r2 MailboxClientError.timeout, got \(error)")
        }
    }

    /// Companion to the timeout-independence test: two concurrent receives
    /// where one envelope arrives must wake exactly the head waiter (FIFO
    /// order) and leave the other waiter's timeout to fire normally for the
    /// peer. This guards against a regression where the timeout closure
    /// removes a waiter at the wrong index relative to deliver().
    func testConcurrentReceivesOneEnvelopeOneTimeout() async throws {
        let server = try FakeMailboxServer()
        defer { server.stop() }

        let client = MailboxClient(socketURL: server.socketURL)
        try client.connect()

        async let r1: Envelope = client.receive(timeout: 2.0)
        async let r2: Envelope = client.receive(timeout: 0.4)

        // Brief pause to ensure both receives are registered before we
        // push the envelope. (DispatchQueue.async is FIFO; the `client.queue`
        // dispatch in receive() runs before `server.send`'s queue hop.)
        try await Task.sleep(nanoseconds: 100_000_000) // 100ms

        // Use a tool_request envelope: it lacks a pendingResponses key,
        // so it will route through the FIFO of generic receive() waiters
        // (deliver() only id-routes tool_responses).
        try server.send(.toolRequest(ToolRequest(id: UUID().uuidString, mcpUuid: "A1B2C3D4E5F6", tool: "x", params: .null)))

        // r1 (first to register) should receive the envelope.
        let env1 = try await r1
        switch env1 {
            case .toolRequest:
                break
            default:
                XCTFail("expected toolRequest, got \(env1)")
        }
        // r2 should time out independently.
        do {
            _ = try await r2
            XCTFail("expected r2 timeout")
        } catch MailboxClientError.timeout {
            // ok
        } catch {
            XCTFail("expected r2 MailboxClientError.timeout, got \(error)")
        }
    }

    /// Fix-up #17 (defense-in-depth symmetry with IPCMailbox.swift):
    /// `connect()` must refuse to engage with a non-socket file at the
    /// socket path. A same-team-signed local app could plant a regular
    /// file at the App Group socket path; without this guard, raw
    /// `connect(2)` returns ENOTSOCK (benign DoS), but the asymmetry
    /// with the server-side lstat guard in
    /// `IPCMailbox.unlinkIfPlausibleStale` is worth closing.
    ///
    /// Error vocabulary: `connectFailed(EACCES)` matches the
    /// "policy refusal" surface IPCMailbox.swift uses for the same
    /// family of attack tells (Fix-up #16 standardized on EACCES).
    ///
    /// Sub-assertion: the planted regular file must NOT be modified by
    /// the failed connect — we lstat then refuse, no write or unlink.
    ///
    /// NB: this test bundle is currently NOT wired into the XCTest
    /// target (`project.yml` excludes `ExtensionTests/**`). The test is
    /// written against the live API and will run as soon as the
    /// .appex test-host plumbing lands. See the top-of-file comment in
    /// `SafariWebExtensionHandlerTests.swift` for the wiring rationale.
    func testConnectRefusesNonSocketFileAtPath() throws {
        // Plant a regular file at the path the client would connect to.
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-planted-\(UUID().uuidString.prefix(8)).sock")
        let originalContents = "do-not-touch-\(UUID().uuidString)"
        try originalContents.write(to: url, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: url) }

        let client = MailboxClient(socketURL: url)
        XCTAssertThrowsError(try client.connect()) { err in
            guard case MailboxClientError.connectFailed(let errno) = err else {
                XCTFail("expected connectFailed, got \(err)")
                return
            }
            XCTAssertEqual(errno, EACCES,
                           "expected EACCES (policy refusal), got errno \(errno)")
        }
        XCTAssertFalse(client.isConnected)

        // The planted regular file must NOT have been modified by the
        // failed connect — the guard lstats then throws; no write,
        // unlink, or replace.
        let afterContents = try String(contentsOf: url, encoding: .utf8)
        XCTAssertEqual(afterContents, originalContents,
                       "planted file must not be modified by refused connect()")
        var st = stat()
        XCTAssertEqual(lstat(url.path, &st), 0,
                       "planted file should still exist after refused connect()")
        XCTAssertEqual(st.st_mode & S_IFMT, S_IFREG,
                       "path should still be a regular file (not unlinked, not replaced)")
    }

    /// Fix-up #17 companion: `connect()` against a missing path surfaces
    /// `connectFailed(ENOENT)` regardless of whether `lstat` or
    /// `connect(2)` is the syscall that catches it. This pins the error
    /// vocabulary so callers see one stable shape for "mailbox not
    /// running" — the most common transient state at extension launch.
    func testConnectFailsWithENOENTWhenSocketMissing() {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-missing-\(UUID().uuidString).sock")
        let client = MailboxClient(socketURL: url)
        XCTAssertThrowsError(try client.connect()) { err in
            guard case MailboxClientError.connectFailed(let errno) = err else {
                XCTFail("expected connectFailed, got \(err)")
                return
            }
            XCTAssertEqual(errno, ENOENT,
                           "expected ENOENT, got errno \(errno)")
        }
    }

    func testSendThrowsWhenDisconnected() {
        let fakeURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-noop-\(UUID().uuidString).sock")
        let client = MailboxClient(socketURL: fakeURL)
        XCTAssertThrowsError(try client.send(makeRequest())) { err in
            guard case MailboxClientError.disconnected = err else {
                XCTFail("expected disconnected, got \(err)")
                return
            }
        }
    }

    /// Defense-in-depth (review pass #9): a duplicate registration on the
    /// same id should not silently leak the original continuation. The
    /// original waiter is resumed with an error before being replaced.
    func testAwaitResponseDuplicateIdResumesPrevious() async throws {
        let server = try FakeMailboxServer()
        defer { server.stop() }

        let client = MailboxClient(socketURL: server.socketURL)
        try client.connect()

        let id = "dup-id"
        // Don't echo any response; we just want to register two awaiters
        // for the same id and verify the first one resumes with an error.
        async let first: ToolResponse = client.awaitResponse(id: id, timeout: 5.0)
        // Brief pause so the first registration is in place before the
        // second one runs.
        try await Task.sleep(nanoseconds: 50_000_000)
        async let second: ToolResponse = client.awaitResponse(id: id, timeout: 0.5)

        // The first awaiter should be resumed with an io error (EALREADY)
        // when the second registration takes its slot. Without the
        // defensive overwrite check, this would deadlock until the
        // server timeout (or never resolve at all).
        do {
            _ = try await first
            XCTFail("expected first awaiter to be resumed with an error")
        } catch MailboxClientError.io {
            // ok
        } catch {
            XCTFail("expected MailboxClientError.io, got \(error)")
        }
        // The second awaiter should time out normally since no response
        // ever arrives.
        do {
            _ = try await second
            XCTFail("expected second awaiter to time out")
        } catch MailboxClientError.timeout {
            // ok
        } catch {
            XCTFail("expected MailboxClientError.timeout, got \(error)")
        }
    }

    // MARK: - Large-frame round-trip (EAGAIN / chunked-write regression guard)

    /// A 500 KiB envelope sent by `MailboxClient` must round-trip without
    /// disconnection. Pre-fix, `MailboxClient.writeAll` bailed immediately
    /// on EAGAIN when the kernel's ~8 KiB default AF_UNIX send buffer was
    /// exceeded; `send()` caught the throw, called `_disconnectLocked`, and
    /// the response was silently lost. The fix is the EAGAIN→poll(POLLOUT)
    /// chunked-write loop — AF_UNIX does not honor SO_SNDBUF (macOS rejects
    /// it with EINVAL), so the poll path is the sole mechanism that makes
    /// large frames work. This test proves that path is sufficient.
    ///
    /// NOTE: this test bundle is not yet wired into the XCTest target
    /// (`project.yml` excludes `ExtensionTests/**`). It will run as soon
    /// as the .appex test-host plumbing lands.
    func testClientSendsLargeFrame500KiB() async throws {
        let server = try FakeMailboxServer()
        defer { server.stop() }

        let client = MailboxClient(socketURL: server.socketURL)
        try client.connect()
        XCTAssertTrue(client.isConnected)

        // Build a 500 KiB payload: repeated base64 alphabet (ASCII, valid
        // JSON string content, no control characters requiring escaping).
        let targetPayloadBytes = 500 * 1024
        let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        var payload = ""
        payload.reserveCapacity(targetPayloadBytes)
        while payload.utf8.count < targetPayloadBytes {
            payload += alphabet
        }
        let excess = payload.utf8.count - targetPayloadBytes
        if excess > 0 { payload = String(payload.dropLast(excess)) }

        let requestId = "large-client-\(UUID().uuidString)"

        // When the server receives the large frame it echoes a small
        // tool_response so the client can confirm delivery.
        let expectation = XCTestExpectation(description: "server received 500 KiB frame")
        expectation.expectedFulfillmentCount = 1
        server.onEnvelope = { env in
            guard case .toolRequest(let req) = env else { return }
            XCTAssertEqual(req.id, requestId)
            // Echo back a matching response.
            try? server.send(.toolResponse(.okResponse(id: req.id, mcpUuid: req.mcpUuid, result: .string("ack"))))
            expectation.fulfill()
        }

        // Send the large tool_request. Pre-fix, this would throw and
        // disconnect; post-fix it must complete silently.
        let largeRequest = ToolRequest(
            id: requestId,
            mcpUuid: "A1B2C3D4E5F6",
            tool: "computer",
            params: .object(["dataUrl": .string(payload)])
        )
        XCTAssertNoThrow(
            try client.send(.toolRequest(largeRequest)),
            "500 KiB frame must write without error"
        )

        // Server must receive the frame.
        await fulfillment(of: [expectation], timeout: 10.0)

        // Client must also receive the echo response.
        let resp = try await client.awaitResponse(id: requestId, timeout: 5.0)
        XCTAssertEqual(resp.id, requestId)
        XCTAssertTrue(resp.ok)

        // Connection must still be live.
        XCTAssertTrue(client.isConnected,
                      "client must remain connected after 500 KiB send")
        client.disconnect()
    }

    func testMultipleSequentialRoundTrips() async throws {
        // Verify the framing layer handles back-to-back envelopes
        // without splicing them together or losing data.
        let server = try FakeMailboxServer()
        defer { server.stop() }

        let client = MailboxClient(socketURL: server.socketURL)
        try client.connect()

        server.onEnvelope = { env in
            if case .toolRequest(let req) = env {
                try? server.send(
                    .toolResponse(.okResponse(id: req.id, mcpUuid: req.mcpUuid, result: .int(Int64(req.id.count))))
                )
            }
        }

        for i in 0 ..< 8 {
            let id = "req-\(i)"
            try client.send(.toolRequest(ToolRequest(id: id, mcpUuid: "A1B2C3D4E5F6", tool: "x", params: .null)))
            let resp = try await client.awaitResponse(id: id, timeout: 2.0)
            XCTAssertTrue(resp.ok)
            XCTAssertEqual(resp.id, id)
            XCTAssertEqual(resp.result, .int(Int64(id.count)))
        }
    }
}
