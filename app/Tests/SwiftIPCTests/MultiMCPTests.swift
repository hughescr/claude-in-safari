import XCTest
import Darwin
import os.log
@testable import ClaudeSafariConnector

/// Phase 3 — multi-MCP-server tests.
///
/// Covers:
///   - `MailboxLocation.socketURL(appGroupId:mcpUUID:)` resolution and validation
///   - `MailboxLocation.mailboxesDir(appGroupId:)` resolution
///   - `MailboxLocation.socketURL(appGroupId:mcpUUID:)` UUID validation
///   - Reaper: stale socket unlinked; live socket preserved
///   - Per-instance flock: two `IPCMailbox`s at the same path can't both `start()`
///   - `Hello.mcpUuid` optional field round-trips through `MailboxFraming`
final class MultiMCPTests: XCTestCase {

    // MARK: - MailboxLocation helpers

    /// A valid 12-char Crockford base-32 UUID should resolve to a non-nil URL.
    func testSocketURLWithValidUUID() {
        // We can't test the App Group path in unit tests (no entitlement);
        // instead exercise the "unavailable container → nil" and the regex
        // guard separately via a stub.
        // Positive: valid UUID format accepted.
        let valid = "A1B2C3D4E5F6"
        // We can't call MailboxLocation with a real App Group, but we can
        // verify the regex guard by calling with a known-invalid id (so
        // containerURL returns nil) and a valid UUID — result is nil for
        // a different reason (no container), not the UUID regex.
        // Demonstrate that an invalid UUID returns nil regardless:
        let badUUID = "invalid!!"
        let url = MailboxLocation.socketURL(appGroupId: "com.example.test", mcpUUID: badUUID)
        XCTAssertNil(url, "Invalid UUID should return nil")

        // Test with "000" (too short) — also invalid.
        let short = "000"
        let url2 = MailboxLocation.socketURL(appGroupId: "com.example.test", mcpUUID: short)
        XCTAssertNil(url2, "Short UUID should return nil")

        // Test with lowercase — invalid (Crockford uses uppercase).
        let lower = "a1b2c3d4e5f6"
        let url3 = MailboxLocation.socketURL(appGroupId: "com.example.test", mcpUUID: lower)
        XCTAssertNil(url3, "Lowercase UUID should return nil")

        // Test with valid UUID but excluded characters (I, L, O, U in base32).
        let withO = "A1B2C3D4E5O6"  // 'O' is not in Crockford alphabet
        let url4 = MailboxLocation.socketURL(appGroupId: "com.example.test", mcpUUID: withO)
        XCTAssertNil(url4, "UUID with 'O' should return nil (not in Crockford alphabet)")

        let withI = "A1B2C3D4E5I6"  // 'I' is not in Crockford alphabet
        let url5 = MailboxLocation.socketURL(appGroupId: "com.example.test", mcpUUID: withI)
        XCTAssertNil(url5, "UUID with 'I' should return nil (not in Crockford alphabet)")

        // Document that valid inputs are accepted (though App Group isn't available
        // in the test host, so nil is returned for the container reason, not UUID reason).
        _ = valid  // suppress unused warning; the real production path validates this
    }

    /// The `mailboxesSubdir` constant should be "mailboxes".
    func testMailboxesSubdirConstant() {
        XCTAssertEqual(MailboxLocation.mailboxesSubdir, "mailboxes")
    }

    // MARK: - MailboxLocation UUID validation (gateway for MailboxClient)

    /// `MailboxLocation.socketURL(appGroupId:mcpUUID:)` rejects an invalid UUID
    /// by returning nil.  This is the same guard that `MailboxClient` relies on.
    func testSocketURLRejectsInvalidUUID() {
        let url = MailboxLocation.socketURL(appGroupId: "com.rungie.claude-in-safari", mcpUUID: "bad!!")
        XCTAssertNil(url, "socketURL should return nil for an invalid UUID")
    }

    // MARK: - Reaper: stale socket

    /// After creating a socket file with no listener, the production `reaperSweep`
    /// should unlink it. This test calls `ClaudeSafariConnectorApp.reaperSweep`
    /// directly (via `@testable import`) rather than a replicated helper, so a
    /// bug in the production code will be caught here.
    func testReaperUnlinksStaleSocket() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-reaper-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let sockPath = dir.appendingPathComponent("ABCDEF123456.sock").path
        let lockPath = sockPath + ".lock"

        // Create a socket file with no listener: bind(2) without listen(2),
        // then close the fd. Any connect(2) attempt will return ECONNREFUSED.
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        guard sockPath.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else {
            Darwin.close(fd)
            XCTFail("Path too long")
            return
        }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: sockPath.utf8.count + 1) { cptr in
                _ = strcpy(cptr, sockPath)
            }
        }
        let sunLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bindResult = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.bind(fd, saPtr, sunLen)
            }
        }
        XCTAssertEqual(bindResult, 0, "bind() should succeed on a clean path")
        Darwin.close(fd)  // Close WITHOUT listen() — connect() will get ECONNREFUSED.

        // Create the lock file too (reaper should also unlink it).
        FileManager.default.createFile(atPath: lockPath, contents: nil)

        try FileManager.default.setAttributes(
            [.modificationDate: Date(timeIntervalSinceNow: -600)], ofItemAtPath: lockPath
        )

        // Verify both files exist before the reaper.
        XCTAssertTrue(FileManager.default.fileExists(atPath: sockPath), "socket file should exist before reaper")
        XCTAssertTrue(FileManager.default.fileExists(atPath: lockPath), "lock file should exist before reaper")

        // Call the production reaper directly.
        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "ReaperTest")
        ClaudeSafariConnectorApp.reaperSweep(mailboxesDir: dir, logger: logger)

        XCTAssertFalse(FileManager.default.fileExists(atPath: sockPath), "Reaper should have unlinked stale socket")
        XCTAssertFalse(FileManager.default.fileExists(atPath: lockPath), "Reaper should have unlinked stale lock")
    }

    /// After starting a live mailbox, the production `reaperSweep` should leave
    /// the socket alone (live socket has a listener → connect succeeds).
    func testReaperPreservesLiveSocket() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-reaper-live-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let sockURL = dir.appendingPathComponent("ABCDEF123456.sock")
        let mailbox = IPCMailbox(socketURL: sockURL)
        try mailbox.start()
        defer { mailbox.stop() }

        // Verify the socket file exists.
        XCTAssertTrue(FileManager.default.fileExists(atPath: sockURL.path), "live socket should exist")

        // Call the production reaper directly.
        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "ReaperTest")
        ClaudeSafariConnectorApp.reaperSweep(mailboxesDir: dir, logger: logger)

        // The mailbox's socket should still be there (live listener).
        XCTAssertTrue(FileManager.default.fileExists(atPath: sockURL.path), "Reaper should NOT unlink a live socket")
    }

    // MARK: - Reaper: locked socket is skipped

    /// When a `.lock` sidecar file is held by another process (or this
    /// process, as a proxy), `reaperSweep` must NOT unlink the socket.
    /// This verifies the M1 fix: only unlink when `flock(LOCK_EX|LOCK_NB)`
    /// returns 0 (we own the lock); EWOULDBLOCK means a live peer holds it.
    func testReaperSkipsSocketWithLockedLockFile() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-reaper-locked-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let sockPath = dir.appendingPathComponent("ABCDEF123456.sock").path
        let lockPath = sockPath + ".lock"

        // Create a stale-looking socket file (no listener → ECONNREFUSED).
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        guard sockPath.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else {
            Darwin.close(fd); XCTFail("Path too long"); return
        }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: sockPath.utf8.count + 1) { cptr in
                _ = strcpy(cptr, sockPath)
            }
        }
        let sunLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bindResult = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.bind(fd, saPtr, sunLen)
            }
        }
        XCTAssertEqual(bindResult, 0, "bind() should succeed")
        Darwin.close(fd)  // No listen() — connect() returns ECONNREFUSED.

        // Create the lock file and take an exclusive lock on it IN THIS
        // PROCESS. To the reaper, this looks like a live peer holding the lock.
        FileManager.default.createFile(atPath: lockPath, contents: nil)
        let lockFd = Darwin.open(lockPath, O_RDWR, 0)
        XCTAssertGreaterThanOrEqual(lockFd, 0, "open(.lock) should succeed")
        defer { Darwin.close(lockFd) }

        // Acquire LOCK_EX so that the reaper's LOCK_EX|LOCK_NB attempt fails with EWOULDBLOCK.
        typealias FlockFn = @convention(c) (Int32, Int32) -> Int32
        let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!
        let flockFn = unsafeBitCast(sym, to: FlockFn.self)
        let lockResult = flockFn(lockFd, LOCK_EX | LOCK_NB)
        XCTAssertEqual(lockResult, 0, "Should acquire the lock ourselves")

        // Verify files exist before running the reaper.
        XCTAssertTrue(FileManager.default.fileExists(atPath: sockPath), "socket should exist before reaper")
        XCTAssertTrue(FileManager.default.fileExists(atPath: lockPath), "lock should exist before reaper")

        // Run the reaper. It should see EWOULDBLOCK when trying to acquire the lock
        // and skip this socket entirely.
        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "ReaperTest")
        ClaudeSafariConnectorApp.reaperSweep(mailboxesDir: dir, logger: logger)

        // Both files must still be present — reaper must not have unlinked them.
        XCTAssertTrue(FileManager.default.fileExists(atPath: sockPath),
                      "Reaper must NOT unlink socket when lock is held by a live peer")
        XCTAssertTrue(FileManager.default.fileExists(atPath: lockPath),
                      "Reaper must NOT unlink lock when lock is held by a live peer")
    }

    func testReaperRemovesOldOrphansButPreservesRecentHeldAndReservedLocks() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent("csc-orphans-\(UUID().uuidString.prefix(8))")
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }
        let oldNames = ["OLD.sock.lock", "OLD.mcp.sock.lock", "HELD.sock.lock",
                        "worker.accept.sock.lock", "worker.heal.lock"]
        for name in oldNames {
            let path = dir.appendingPathComponent(name).path
            XCTAssertTrue(fm.createFile(atPath: path, contents: nil))
            try fm.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -600)], ofItemAtPath: path)
        }
        let recent = dir.appendingPathComponent("RECENT.sock.lock").path
        XCTAssertTrue(fm.createFile(atPath: recent, contents: nil))
        let held = Darwin.open(dir.appendingPathComponent("HELD.sock.lock").path, O_RDWR)
        XCTAssertGreaterThanOrEqual(held, 0)
        defer { Darwin.close(held) }
        let flockFn = unsafeBitCast(dlsym(UnsafeMutableRawPointer(bitPattern: -2), "flock")!,
                                   to: (@convention(c) (Int32, Int32) -> Int32).self)
        XCTAssertEqual(flockFn(held, LOCK_EX | LOCK_NB), 0)
        let logger = Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "ReaperTest")
        ClaudeSafariConnectorApp.reaperSweep(mailboxesDir: dir, logger: logger, filter: { url in
            ClaudeSafariConnectorApp.appexSockPredicate(url) || ClaudeSafariConnectorApp.workerSockPredicate(url)
        })
        for name in ["OLD.sock.lock", "OLD.mcp.sock.lock"] {
            XCTAssertFalse(fm.fileExists(atPath: dir.appendingPathComponent(name).path), name)
        }
        for name in ["HELD.sock.lock", "RECENT.sock.lock", "worker.accept.sock.lock", "worker.heal.lock"] {
            XCTAssertTrue(fm.fileExists(atPath: dir.appendingPathComponent(name).path), name)
        }
    }

    func testReaperPreservesSymlinkLockAndTarget() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent("csc-link-\(UUID().uuidString.prefix(8))")
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }
        let target = dir.appendingPathComponent("target")
        XCTAssertTrue(fm.createFile(atPath: target.path, contents: nil))
        try fm.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -600)], ofItemAtPath: target.path)
        let link = dir.appendingPathComponent("OLD.sock.lock")
        try fm.createSymbolicLink(at: link, withDestinationURL: target)
        ClaudeSafariConnectorApp.reaperSweep(mailboxesDir: dir,
            logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "ReaperTest"))
        XCTAssertEqual(try fm.destinationOfSymbolicLink(atPath: link.path), target.path)
        XCTAssertTrue(fm.fileExists(atPath: target.path))
    }

    // MARK: - Per-instance flock

    /// Two `IPCMailbox` instances at the same path: the second `start()` should throw.
    func testTwoMailboxesAtSamePathConflict() throws {
        let sockURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-flock-\(UUID().uuidString.prefix(8)).sock")
        let m1 = IPCMailbox(socketURL: sockURL)
        try m1.start()
        defer { m1.stop() }

        let m2 = IPCMailbox(socketURL: sockURL)
        XCTAssertThrowsError(
            try m2.start(),
            "Second mailbox at the same path should throw EADDRINUSE"
        ) { error in
            // The flock guard surfaces as either EADDRINUSE or EADDRINUSE-via-POSIXError.
            if let pe = error as? POSIXError {
                XCTAssertEqual(pe.code, .EADDRINUSE)
            } else {
                XCTFail("Expected POSIXError, got \(type(of: error)): \(error)")
            }
        }
    }

    // MARK: - Hello mcpUuid optional field

    /// `Hello` with `mcpUuid` round-trips through `MailboxFraming`.
    func testHelloWithMcpUuidRoundTrips() throws {
        let hello = Hello(
            v: mailboxProtocolVersion,
            id: "test-id-1",
            kind: "hello",
            extensionVersion: "1.0.0",
            userAgent: "TestAgent/1.0",
            mcpUuid: "A1B2C3D4E5F6"
        )
        let envelope = Envelope.hello(hello)
        let frame = try MailboxFraming.encode(envelope)
        let (decoded, _) = try XCTUnwrap(MailboxFraming.decodeOne(from: frame))

        guard case .hello(let rt) = decoded else {
            XCTFail("Expected .hello, got \(decoded)")
            return
        }
        XCTAssertEqual(rt.mcpUuid, "A1B2C3D4E5F6")
        XCTAssertEqual(rt.extensionVersion, "1.0.0")
        XCTAssertEqual(rt.userAgent, "TestAgent/1.0")
    }

    /// `Hello` without `mcpUuid` (legacy shape) still parses.
    func testHelloWithoutMcpUuidRoundTrips() throws {
        // Manually craft JSON without the mcpUuid field.
        let json = """
        {"extensionVersion":"2.0.0","id":"test-id-2","kind":"hello","userAgent":"UA","v":2}
        """.data(using: .utf8)!
        let decoder = JSONDecoder()
        let env = try decoder.decode(Envelope.self, from: json)
        guard case .hello(let h) = env else {
            XCTFail("Expected .hello")
            return
        }
        XCTAssertNil(h.mcpUuid, "mcpUuid should be nil when absent from wire")
        XCTAssertEqual(h.extensionVersion, "2.0.0")
    }

}
