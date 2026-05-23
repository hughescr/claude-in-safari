import XCTest
import Darwin
import os.log
@testable import Extension
@testable import ClaudeSafariConnector

/// Tests for the undirected lifecycle envelope broadcast logic introduced
/// to fix cold-launch hangs (commit: fix(multi-mcp): broadcast undirected
/// lifecycle envelopes; restore waitForBgPageReady on cold launch).
///
/// Scenario: two MCP server instances each own an `IPCMailbox`. The bg page
/// emits a proactive startup hello (mcpUuid: nil). `SafariWebExtensionHandler`
/// receives it and calls `broadcastLifecycleEnvelope(envelope:mailboxesDir:logger:)`.
/// Both mailboxes must receive the hello and flip `isBgPageReady = true`.
///
/// These tests are in `ExtensionTests/` because they need `@testable import Extension`
/// to call `SafariWebExtensionHandler.broadcastLifecycleEnvelope`. Like the other
/// files in this directory, they are NOT wired into the `ConnectorTests` bundle
/// (see `project.yml`: `ExtensionTests/**` is excluded). See the top-of-file
/// comment in `SafariWebExtensionHandlerTests.swift` for the full rationale and
/// instructions for enabling these suites.
final class BroadcastLifecycleEnvelopeTests: XCTestCase {

    // MARK: - Helpers

    /// Minimal in-test Unix-socket peer. Identical to the one in
    /// `BgPageReadinessTests` — duplicated here to keep `ExtensionTests`
    /// self-contained (they compile into a separate-but-deferred bundle).
    final class FakeMailboxPeer {
        private(set) var fd: Int32 = -1

        init(socketURL: URL) throws {
            let s = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            guard s >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }

            var addr = sockaddr_un()
            addr.sun_family = sa_family_t(AF_UNIX)
            let path = socketURL.path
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
                Darwin.close(s)
                throw POSIXError(.init(rawValue: e) ?? .EIO)
            }
            self.fd = s
        }

        deinit {
            if fd >= 0 { Darwin.close(fd); fd = -1 }
        }

        func send(_ env: Envelope) throws {
            let frame = try MailboxFraming.encode(env)
            var remaining = frame
            while !remaining.isEmpty {
                let n = remaining.withUnsafeBytes { (ptr: UnsafeRawBufferPointer) -> Int in
                    guard let base = ptr.baseAddress else { return 0 }
                    return Darwin.write(self.fd, base, remaining.count)
                }
                if n <= 0 { throw POSIXError(.EIO) }
                remaining = remaining.advanced(by: n)
            }
        }

        func close() {
            if fd >= 0 { Darwin.close(fd); fd = -1 }
        }
    }

    private func makeSocketURL(prefix: String = "csc-bcast") -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString.prefix(8)).sock")
    }

    private func makeUndirectedHello() -> Envelope {
        .hello(Hello(
            v: mailboxProtocolVersion,
            id: UUID().uuidString,
            kind: "hello",
            extensionVersion: "1.0.0-test",
            userAgent: "TestAgent/1.0",
            mcpUuid: nil  // undirected — the proactive startup hello shape
        ))
    }

    /// Spin up an `IPCMailbox` bound at a temp URL inside a custom directory.
    /// The socket filename is set to a valid Crockford base-32 UUID so
    /// `broadcastLifecycleEnvelope` can identify it when listing `.sock` files.
    private func makeMailbox(
        in dir: URL,
        mcpUUID: String
    ) throws -> (IPCMailbox, URL) {
        let sockURL = dir.appendingPathComponent("\(mcpUUID).sock")
        let mailbox = IPCMailbox(socketURL: sockURL)
        try mailbox.start()
        return (mailbox, sockURL)
    }

    // MARK: - Tests

    /// Broadcast an undirected hello to a directory containing two `.sock`
    /// files. Both corresponding `IPCMailbox` instances must flip
    /// `isBgPageReady = true` after the broadcast.
    func testBroadcastFlipsBothMailboxesReady() async throws {
        // Create a temp directory to act as the mailboxes/ dir.
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-bcast-test-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        // Two mailboxes at distinct Crockford base-32 UUIDs.
        let (mailbox1, sockURL1) = try makeMailbox(in: dir, mcpUUID: "AAAA11111111")
        let (mailbox2, sockURL2) = try makeMailbox(in: dir, mcpUUID: "BBBB22222222")
        defer { mailbox1.stop(); mailbox2.stop() }

        // Connect a fake peer to each mailbox so the broadcast can send.
        let peer1 = try FakeMailboxPeer(socketURL: sockURL1)
        let peer2 = try FakeMailboxPeer(socketURL: sockURL2)
        defer { peer1.close(); peer2.close() }

        // Wait for both mailboxes to accept the connections.
        for _ in 0 ..< 100 {
            if mailbox1.isConnected && mailbox2.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)  // 20ms
        }
        XCTAssertTrue(mailbox1.isConnected, "mailbox1 must accept its peer")
        XCTAssertTrue(mailbox2.isConnected, "mailbox2 must accept its peer")

        // Pre-condition: neither mailbox is ready yet.
        XCTAssertFalse(mailbox1.isBgPageReady, "mailbox1 must start not-ready")
        XCTAssertFalse(mailbox2.isBgPageReady, "mailbox2 must start not-ready")

        // Call the broadcast helper directly with our temp dir. This simulates
        // what SafariWebExtensionHandler.broadcastUndirectedLifecycleEnvelope
        // does in production when an undirected hello arrives from the bg page.
        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests",
                            category: "BroadcastTest")
        SafariWebExtensionHandler.broadcastLifecycleEnvelope(
            envelope: makeUndirectedHello(),
            mailboxesDir: dir,
            logger: logger
        )

        // Give both mailboxes time to process the delivered hello.
        for _ in 0 ..< 100 {
            if mailbox1.isBgPageReady && mailbox2.isBgPageReady { break }
            try await Task.sleep(nanoseconds: 20_000_000)  // 20ms
        }

        XCTAssertTrue(mailbox1.isBgPageReady,
                      "mailbox1 isBgPageReady must be true after broadcast hello")
        XCTAssertTrue(mailbox2.isBgPageReady,
                      "mailbox2 isBgPageReady must be true after broadcast hello")
    }

    /// When the mailboxes directory is empty (no `.sock` files),
    /// `broadcastLifecycleEnvelope` must complete without error.
    func testBroadcastEmptyDirectoryIsNoOp() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-bcast-empty-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests",
                            category: "BroadcastTest")
        // Must not throw or crash.
        SafariWebExtensionHandler.broadcastLifecycleEnvelope(
            envelope: makeUndirectedHello(),
            mailboxesDir: dir,
            logger: logger
        )
    }

    /// When a socket file exists but no one is listening (ECONNREFUSED),
    /// `broadcastLifecycleEnvelope` must skip it silently and continue.
    func testBroadcastSkipsStaleSocket() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-bcast-stale-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        // Create a socket file with no listener (bind without listen → ECONNREFUSED).
        let stalePath = dir.appendingPathComponent("CCCC33333333.sock").path
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: stalePath.utf8.count + 1) { cptr in
                _ = strcpy(cptr, stalePath)
            }
        }
        let sunLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bindResult = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.bind(fd, saPtr, sunLen)
            }
        }
        XCTAssertEqual(bindResult, 0, "bind should succeed for stale socket setup")
        Darwin.close(fd)  // no listen() — connect() returns ECONNREFUSED

        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests",
                            category: "BroadcastTest")
        // Must not throw; stale socket must be skipped.
        SafariWebExtensionHandler.broadcastLifecycleEnvelope(
            envelope: makeUndirectedHello(),
            mailboxesDir: dir,
            logger: logger
        )
    }

    /// `waitForBgPageReady` unblocks on both mailboxes when broadcast hello
    /// is sent via the static helper. Exercises the full readiness-wait
    /// path that `ToolDispatcher` uses on cold launch.
    func testWaitForBgPageReadyUnblocksOnBroadcast() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-bcast-wait-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let (mailbox1, sockURL1) = try makeMailbox(in: dir, mcpUUID: "DDDD44444444")
        let (mailbox2, sockURL2) = try makeMailbox(in: dir, mcpUUID: "EEEE55555555")
        defer { mailbox1.stop(); mailbox2.stop() }

        // Connect fake peers so the broadcast can write to each socket.
        let peer1 = try FakeMailboxPeer(socketURL: sockURL1)
        let peer2 = try FakeMailboxPeer(socketURL: sockURL2)
        defer { peer1.close(); peer2.close() }

        for _ in 0 ..< 100 {
            if mailbox1.isConnected && mailbox2.isConnected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        // Start two waiters — one per mailbox.
        async let wait1: Void = mailbox1.waitForBgPageReady(timeout: 5.0)
        async let wait2: Void = mailbox2.waitForBgPageReady(timeout: 5.0)

        // Let the waiters register.
        try await Task.sleep(nanoseconds: 50_000_000)  // 50ms

        // Broadcast the undirected hello.
        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests",
                            category: "BroadcastTest")
        SafariWebExtensionHandler.broadcastLifecycleEnvelope(
            envelope: makeUndirectedHello(),
            mailboxesDir: dir,
            logger: logger
        )

        // Both waiters must resolve promptly.
        let start = Date()
        _ = try await (wait1, wait2)
        XCTAssertLessThan(
            Date().timeIntervalSince(start), 2.0,
            "both waitForBgPageReady calls should resolve promptly after broadcast hello"
        )
    }
}
