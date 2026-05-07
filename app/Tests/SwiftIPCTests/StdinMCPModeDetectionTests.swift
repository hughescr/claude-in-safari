import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// Tests for `stdinSuggestsMCPMode(fd:)`.
///
/// The function must activate MCP-server mode for both `S_IFIFO` (shell
/// pipes, smoke-test harness) and `S_IFSOCK` (libuv `socketpair` — the
/// path taken by Node.js / Claude Code when it spawns us with
/// `stdio: 'pipe'`). It must return false for character devices such as
/// `/dev/null` (Finder launch) and for TTYs (Terminal launch).
final class StdinMCPModeDetectionTests: XCTestCase {

    // MARK: - pipe (S_IFIFO)

    /// An anonymous pipe's read-end is a FIFO; the function must return true
    /// so that a shell-pipe invocation (and the smoke-mcp.sh integration
    /// harness) correctly enters MCP-server mode.
    func testPipeFdReturnsMCPMode() throws {
        var fds: [Int32] = [-1, -1]
        XCTAssertEqual(Darwin.pipe(&fds), 0, "pipe() failed: \(String(cString: strerror(errno)))")
        defer {
            Darwin.close(fds[0])
            Darwin.close(fds[1])
        }
        XCTAssertTrue(
            ClaudeSafariConnectorApp.stdinSuggestsMCPMode(fd: fds[0]),
            "pipe read-end (S_IFIFO) should trigger MCP mode"
        )
    }

    // MARK: - socketpair (S_IFSOCK)

    /// `socketpair(AF_UNIX, SOCK_STREAM)` is exactly what libuv uses when a
    /// Node.js process spawns a child with `stdio: 'pipe'`. Claude Code is
    /// a Node.js application and therefore delivers a Unix socket (not a
    /// FIFO) as the child's stdin fd. The function must return true.
    func testSocketpairFdReturnsMCPMode() throws {
        var fds: [Int32] = [-1, -1]
        XCTAssertEqual(
            Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &fds),
            0,
            "socketpair() failed: \(String(cString: strerror(errno)))"
        )
        defer {
            Darwin.close(fds[0])
            Darwin.close(fds[1])
        }
        XCTAssertTrue(
            ClaudeSafariConnectorApp.stdinSuggestsMCPMode(fd: fds[0]),
            "socketpair fd (S_IFSOCK) should trigger MCP mode — Node.js/libuv spawn path"
        )
    }

    // MARK: - /dev/null (S_IFCHR)

    /// Finder and launchd open /dev/null as stdin for app bundles. The
    /// function must return false so the process falls through to UI mode.
    func testDevNullDoesNotTriggerMCPMode() throws {
        let fd = Darwin.open("/dev/null", O_RDONLY)
        XCTAssertGreaterThanOrEqual(fd, 0, "open(/dev/null) failed: \(String(cString: strerror(errno)))")
        defer { Darwin.close(fd) }
        XCTAssertFalse(
            ClaudeSafariConnectorApp.stdinSuggestsMCPMode(fd: fd),
            "/dev/null (S_IFCHR) must not trigger MCP mode"
        )
    }

    // MARK: - invalid fd

    /// A closed or invalid fd should return false (fstat fails → guard fires
    /// → MCP mode is not activated).
    func testInvalidFdDoesNotTriggerMCPMode() {
        XCTAssertFalse(
            ClaudeSafariConnectorApp.stdinSuggestsMCPMode(fd: -1),
            "invalid fd must not trigger MCP mode"
        )
    }
}
