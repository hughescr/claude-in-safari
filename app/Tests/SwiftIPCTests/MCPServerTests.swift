import XCTest
@testable import ClaudeSafariConnector

/// Tests for `MCPServer` line-extraction helper. The full `run()` loop
/// is awkward to drive in a unit test (it reads stdin directly), but the
/// per-chunk line-extraction logic is split out as a static helper so
/// the framing edge-cases — CRLF tolerance, empty lines, partial-line
/// preservation — can be exercised cheaply.
final class MCPServerTests: XCTestCase {

    /// LF-terminated single line is extracted; the trailing newline is
    /// consumed and the buffer is empty after.
    func testExtractLines_singleLF() {
        var buffer = Data("hello\n".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 1)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "hello")
        XCTAssertEqual(buffer.count, 0)
    }

    /// CRLF-terminated single line: the trailing `\r` is trimmed off the
    /// extracted line so JSON parsing isn't tripped by stray bytes.
    func testExtractLines_CRLFIsTrimmed() {
        var buffer = Data("hello\r\n".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 1)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "hello")
        XCTAssertEqual(buffer.count, 0)
    }

    /// Mixed terminators across multiple back-to-back lines all parse
    /// cleanly with the CR trimmed where present.
    func testExtractLines_mixedTerminators() {
        var buffer = Data("alpha\nbeta\r\ngamma\n".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 3)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "alpha")
        XCTAssertEqual(String(data: lines[1], encoding: .utf8), "beta")
        XCTAssertEqual(String(data: lines[2], encoding: .utf8), "gamma")
        XCTAssertEqual(buffer.count, 0)
    }

    /// Empty lines are dropped. (Notifications/heartbeats sometimes get
    /// flushed as a bare `\n` by clients; we don't want to surface those
    /// to the JSON-RPC handler.)
    func testExtractLines_emptyLinesAreSkipped() {
        var buffer = Data("\n\nhello\n".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 1)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "hello")
    }

    /// A partial line (no terminator yet) stays in the buffer for the
    /// next read iteration to complete.
    func testExtractLines_partialLinePreserved() {
        var buffer = Data("hello\npartial".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 1)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "hello")
        XCTAssertEqual(String(data: buffer, encoding: .utf8), "partial")
    }

    /// `maxLineBytes` is set to 16 MiB to match `MailboxFraming.maxFrameBytes`
    /// so the two transports have symmetric defenses. Re-asserting the
    /// constant here is a regression guard — if someone tightens the
    /// cap accidentally the test breaks loudly.
    func testMaxLineBytesIs16MiB() {
        XCTAssertEqual(MCPServer.maxLineBytes, 16 * 1024 * 1024)
    }

    /// A buffer that has lots of bytes but no newline yields zero lines
    /// and leaves the buffer untouched (the run loop's cap then shuts
    /// down the connection if the buffer exceeds maxLineBytes).
    func testExtractLines_noNewlineYieldsNothing() {
        var buffer = Data(repeating: UInt8(ascii: "x"), count: 1024)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 0)
        XCTAssertEqual(buffer.count, 1024)
    }

    // MARK: - flushResidualBuffer (EOF handling)

    /// Review pass #10 — when stdin reaches EOF and the buffer holds a
    /// trailing partial line (bytes never followed by `\n`), the server
    /// must dispatch them as a final message rather than silently dropping.
    /// JSON-RPC stdio is conventionally newline-delimited, but a robust
    /// server flushes the residual instead of losing data.
    func testFlushResidualBuffer_dispatchesTrailingPartialLine() {
        var buffer = Data("partial".utf8)
        var dispatched: [Data] = []
        MCPServer.flushResidualBuffer(&buffer, handle: { dispatched.append($0) })
        XCTAssertEqual(dispatched.count, 1)
        XCTAssertEqual(String(data: dispatched[0], encoding: .utf8), "partial")
        XCTAssertEqual(buffer.count, 0, "buffer should be drained after flush")
    }

    /// Empty buffer at EOF is a no-op — we don't want to fabricate a
    /// `handleLine` call out of zero bytes (the JSON-RPC layer would emit
    /// a spurious `-32700 Parse error`).
    func testFlushResidualBuffer_emptyIsNoOp() {
        var buffer = Data()
        var dispatched: [Data] = []
        MCPServer.flushResidualBuffer(&buffer, handle: { dispatched.append($0) })
        XCTAssertTrue(dispatched.isEmpty)
        XCTAssertEqual(buffer.count, 0)
    }

    /// CRLF tolerance applies at EOF too: a trailing `\r` (no `\n` before
    /// EOF, the producer dropped its terminator) is trimmed before
    /// dispatch so the JSON parser doesn't trip on a stray byte.
    func testFlushResidualBuffer_trimsTrailingCR() {
        var buffer = Data("hello\r".utf8)
        var dispatched: [Data] = []
        MCPServer.flushResidualBuffer(&buffer, handle: { dispatched.append($0) })
        XCTAssertEqual(dispatched.count, 1)
        XCTAssertEqual(String(data: dispatched[0], encoding: .utf8), "hello")
        XCTAssertEqual(buffer.count, 0)
    }

    /// A bare `\r` (no preceding content) trims down to empty after the
    /// CR strip and must NOT be dispatched as a zero-byte line — that
    /// would cause `handleLine` to emit a parse-error response for the
    /// JSON-RPC layer to relay back.
    func testFlushResidualBuffer_bareCRIsNoOp() {
        var buffer = Data("\r".utf8)
        var dispatched: [Data] = []
        MCPServer.flushResidualBuffer(&buffer, handle: { dispatched.append($0) })
        XCTAssertTrue(dispatched.isEmpty)
        XCTAssertEqual(buffer.count, 0)
    }

    // MARK: - serverInfo.version (Fix-up #12)

    /// Fix-up #12: the MCP `initialize` response previously hardcoded
    /// `serverInfo.version = "0.1.0"`. Now it reads from the bundle's
    /// `CFBundleShortVersionString`, which the `Set-Bundle-Version.zsh`
    /// build phase derives from `git describe --tags --dirty` plus a
    /// configuration suffix. Examples:
    ///   - `1.0.0`                       (clean Release at exact tag)
    ///   - `1.0.0-Debug`                 (clean Debug at exact tag)
    ///   - `1.0.0-2-g3a4b5c6-Debug`      (Debug, 2 commits past tag)
    ///   - `1.0.0-2-g3a4b5c6-dirty-Debug` (above, with dirty tree)
    ///   - `0.0.0-unknown`               (no tags AND no git history)
    ///
    /// In the test bundle context `Bundle.main` resolves to the XCTest
    /// host (the .app bundle), so the version we read here matches what
    /// the build phase wrote. The test asserts the value is non-empty
    /// and starts with a dotted-numeric prefix — a regression guard
    /// against accidentally stripping the lookup back to a hardcoded
    /// string. The exact value isn't pinned because the version is
    /// intentionally dynamic now.
    func testServerInfoVersionFromBundle() {
        let v = MCPServer.serverInfoVersion
        XCTAssertFalse(v.isEmpty,
                       "serverInfo.version must not be empty — even the 0.0.0 fallback is non-empty")
        // Accept the git-describe shape the build script produces:
        //   <semver>(-<commits>-g<hash>)?(-dirty)?(-<config>|-unknown)?
        // The leading dotted-numeric component is mandatory; the rest
        // are optional suffixes contributed by `git describe --dirty`
        // and the build configuration.
        let pattern = #"^[0-9]+(\.[0-9]+)*(-[0-9]+-g[0-9a-f]+)?(-dirty)?(-[A-Za-z]+)?$"#
        let range = v.range(of: pattern, options: .regularExpression)
        XCTAssertNotNil(range, "expected git-describe-shaped version, got \(v)")
    }
}
