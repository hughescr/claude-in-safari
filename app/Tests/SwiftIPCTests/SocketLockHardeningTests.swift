import XCTest
import Darwin
import os.log
@testable import ClaudeSafariConnector

/// Starter-side lockfile identity check (reaper/two-owner race) and the worker
/// descriptor-limit target computation. All deterministic: no sleeps or timeouts.
final class SocketLockHardeningTests: XCTestCase {

    /// `RLIM_INFINITY` (a C macro Swift does not import): 0x7fffffffffffffff.
    private static let infinity = rlim_t(Int64.max)

    private func tempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-lockid-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func inode(of fd: Int32) -> ino_t {
        var st = stat()
        XCTAssertEqual(fstat(fd, &st), 0)
        return st.st_ino
    }

    private func inode(atPath path: String) -> ino_t {
        var st = stat()
        XCTAssertEqual(lstat(path, &st), 0, "path should exist: \(path)")
        return st.st_ino
    }

    // MARK: - SocketLockFile.openLocked

    func testOpenLockedReturnsLockOnTheInodeAtThePath() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("a.sock.lock").path
        guard case .locked(let fd) = SocketLockFile.openLocked(path: path) else {
            return XCTFail("expected locked")
        }
        defer { Darwin.close(fd) }
        XCTAssertEqual(inode(of: fd), inode(atPath: path))
        // A second starter contends.
        XCTAssertEqual(SocketLockFile.openLocked(path: path), .contended)
    }

    /// A reaper acquires with `createIfMissing: false`: a missing sidecar is
    /// reported, never created (creating it would make a starting owner see a
    /// contended lock).
    func testOpenLockedWithoutCreateNeverCreatesTheSidecar() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("a.sock.lock").path
        XCTAssertEqual(SocketLockFile.openLocked(path: path, createIfMissing: false), .failed(errno: ENOENT))
        XCTAssertFalse(FileManager.default.fileExists(atPath: path))

        FileManager.default.createFile(atPath: path, contents: nil)
        guard case .locked(let fd) = SocketLockFile.openLocked(path: path, createIfMissing: false) else {
            return XCTFail("an existing sidecar is locked as usual")
        }
        defer { Darwin.close(fd) }
        XCTAssertEqual(SocketLockFile.openLocked(path: path, createIfMissing: false), .contended)
    }

    func testOpenLockedRefusesSymlink() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let target = dir.appendingPathComponent("target")
        FileManager.default.createFile(atPath: target.path, contents: nil)
        let link = dir.appendingPathComponent("evil.sock.lock")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: target)
        XCTAssertEqual(SocketLockFile.openLocked(path: link.path), .symlink)
    }

    /// The reaper unlinks the orphan `.lock` after the starter flocked it but
    /// before the starter verified identity; the path is then recreated. The
    /// starter must NOT keep the unlinked inode: it retries and ends up holding
    /// the lock on the inode that is actually at the path.
    func testOpenLockedRetriesWhenLockfileReplacedAfterFlock() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("b.sock.lock").path
        var hookCalls = 0
        let outcome = SocketLockFile.openLocked(path: path, afterFlock: { attempt in
            hookCalls += 1
            if attempt == 0 { XCTAssertEqual(Darwin.unlink(path), 0) }   // the reaper's unlink
        })
        guard case .locked(let fd) = outcome else { return XCTFail("expected locked, got \(outcome)") }
        defer { Darwin.close(fd) }
        XCTAssertEqual(hookCalls, 2, "first attempt discarded (unlinked inode), second verified")
        XCTAssertEqual(inode(of: fd), inode(atPath: path), "held lock is on the inode at the path")
    }

    /// The full two-owner scenario: after starter A flocks the inode the reaper
    /// then unlinks, starter B creates a fresh file at the path and locks it.
    /// A must not also believe it owns the path.
    func testOpenLockedDoesNotLeaveTwoOwnersAfterReaperUnlink() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("c.sock.lock").path
        var starterB: SocketLockFile.Outcome?
        let starterA = SocketLockFile.openLocked(path: path, afterFlock: { attempt in
            guard attempt == 0 else { return }
            XCTAssertEqual(Darwin.unlink(path), 0)                 // reaper
            starterB = SocketLockFile.openLocked(path: path)       // concurrent starter wins the fresh inode
        })
        guard case .locked(let bFd)? = starterB else { return XCTFail("starter B should own the fresh lock") }
        defer { Darwin.close(bFd) }
        XCTAssertEqual(starterA, .contended,
                       "A re-opened the path, found B's live lock, and must report contention (single owner)")
    }

    func testOpenLockedGivesUpAfterBoundedRetries() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("d.sock.lock").path
        var attempts = 0
        let outcome = SocketLockFile.openLocked(path: path, maxAttempts: 3, afterFlock: { _ in
            attempts += 1
            _ = Darwin.unlink(path)   // path keeps changing identity under us
        })
        XCTAssertEqual(outcome, .raced)
        XCTAssertEqual(attempts, 3)
    }

    /// The listener bring-up (accept.sock / <uuid>.mcp.sock) uses the same
    /// verified acquisition: a replaced lockfile yields a lock on the live inode.
    func testListenerBindHoldsLockOnLiveInodeAfterReaperUnlink() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let socketURL = dir.appendingPathComponent("e.mcp.sock")
        let lockPath = socketURL.path + ".lock"
        let (listenFd, lockFd) = try MCPSocketListenerBringup.bind(
            socketURL: socketURL, backlog: 1,
            logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "SocketLock"),
            afterLockForTesting: { attempt in if attempt == 0 { _ = Darwin.unlink(lockPath) } }
        )
        defer { Darwin.close(listenFd); Darwin.close(lockFd) }
        XCTAssertEqual(inode(of: lockFd), inode(atPath: lockPath))
    }

    // MARK: - Worker descriptor limit target (pure)

    func testWorkerFileLimitTargetRaisesToCeiling() {
        let ceiling = ClaudeSafariConnectorApp.workerFileLimitCeiling
        XCTAssertEqual(ceiling, 4096)
        XCTAssertEqual(
            ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 256, hard: ceiling * 4, kernelMaxFilesPerProc: 10_240),
            ceiling)
    }

    func testWorkerFileLimitTargetHandlesInfiniteHardLimit() {
        XCTAssertEqual(
            ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 256, hard: Self.infinity, kernelMaxFilesPerProc: 10_240),
            ClaudeSafariConnectorApp.workerFileLimitCeiling,
            "RLIM_INFINITY hard limit must be bounded by the ceiling, not passed to setrlimit")
        XCTAssertEqual(
            ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 256, hard: Self.infinity, kernelMaxFilesPerProc: nil),
            ClaudeSafariConnectorApp.workerFileLimitCeiling)
    }

    func testWorkerFileLimitTargetClampsToHardAndKernelLimits() {
        XCTAssertEqual(
            ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 256, hard: 2048, kernelMaxFilesPerProc: 10_240), 2048)
        XCTAssertEqual(
            ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 256, hard: Self.infinity, kernelMaxFilesPerProc: 1024), 1024)
        // Unusable kernel values are ignored.
        XCTAssertEqual(
            ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 256, hard: Self.infinity, kernelMaxFilesPerProc: 0),
            ClaudeSafariConnectorApp.workerFileLimitCeiling)
        XCTAssertEqual(
            ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 256, hard: Self.infinity, kernelMaxFilesPerProc: -1),
            ClaudeSafariConnectorApp.workerFileLimitCeiling)
    }

    func testWorkerFileLimitTargetNeverLowersAnExistingLimit() {
        XCTAssertNil(ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 8192, hard: Self.infinity, kernelMaxFilesPerProc: 10_240))
        XCTAssertNil(ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 4096, hard: Self.infinity, kernelMaxFilesPerProc: 10_240),
                     "already at the target: nothing to do")
        XCTAssertNil(ClaudeSafariConnectorApp.workerFileLimitTarget(soft: 1024, hard: 1024, kernelMaxFilesPerProc: 10_240),
                     "hard limit equals soft: cannot raise")
    }
}
