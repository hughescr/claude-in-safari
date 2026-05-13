import XCTest
@testable import ClaudeSafariConnector

/// Framing-layer tests for `MailboxProtocol.MailboxFraming`.
///
/// Coverage:
///   - Round-trip of a well-formed envelope.
///   - `peekLength` works on a Data slice whose backing storage is not
///     guaranteed 4-byte aligned (regression test for Bug 2: the old
///     `load(as:)` could trap on platforms that enforce alignment).
///   - `decodeWithFrame` preserves the bytesConsumed count so the caller
///     can advance past a bad frame and keep the connection alive
///     (Bug 3 recovery).
///   - `extractIdLoosely` finds the id even when the body fails to
///     decode as an `Envelope` (e.g. unknown `kind`).
///
/// Like the other test files, this is not yet wired into a build target.
final class MailboxFramingTests: XCTestCase {

    func testRoundTrip() throws {
        let env = Envelope.toolRequest(ToolRequest(
            id: "abc",
            mcpUuid: "A1B2C3D4E5F6",
            tool: "navigate",
            params: .object(["url": .string("https://example.com")])
        ))
        let frame = try MailboxFraming.encode(env)
        XCTAssertGreaterThanOrEqual(frame.count, 5)
        let decoded = try XCTUnwrap(try MailboxFraming.decodeOne(from: frame))
        XCTAssertEqual(decoded.1, frame.count)
        XCTAssertEqual(decoded.0, env)
    }

    /// The original `decodeOne` used `ptr.load(as: UInt32.self)` which
    /// requires natural alignment. `Data.prefix` doesn't guarantee that.
    /// `loadUnaligned` is required. Smoke this by feeding the framing
    /// helper a slice taken at an odd offset.
    func testPeekLengthOnUnalignedSlice() {
        // Build an arbitrary Data, then take a 4-byte slice starting at
        // an odd offset so the slice's storage is unaligned. (Whether
        // it actually traps depends on platform, but loadUnaligned is
        // safe regardless and the test exercises the code path.)
        let d = Data([0, 1, 2, 0, 0, 0, 7])  // padding, then 0x00 0x00 0x00 0x07
        let slice = d.subdata(in: 3 ..< 7)
        let peeked = MailboxFraming.peekLength(from: slice)
        XCTAssertEqual(peeked?.length, 7)
        XCTAssertEqual(peeked?.prefixSize, 4)
    }

    func testDecodeWithFramePreservesBytesConsumed() throws {
        // Build a frame whose body is JSON but not a valid Envelope.
        let body = Data(#"{"id":"r1","kind":"banana"}"#.utf8)
        var frame = Data()
        var len = UInt32(body.count).bigEndian
        withUnsafeBytes(of: &len) { frame.append(contentsOf: $0) }
        frame.append(body)

        do {
            _ = try MailboxFraming.decodeOne(from: frame)
            XCTFail("expected throw")
        } catch let MailboxFraming.FramingError.decodeWithFrame(_, capturedBody, consumed) {
            XCTAssertEqual(consumed, frame.count)
            XCTAssertEqual(capturedBody, body)
            XCTAssertEqual(MailboxFraming.extractIdLoosely(fromBody: capturedBody), "r1")
        } catch {
            XCTFail("expected decodeWithFrame, got \(error)")
        }
    }

    func testExtractIdLooselyReturnsNilOnGarbage() {
        XCTAssertNil(MailboxFraming.extractIdLoosely(fromBody: Data("not json".utf8)))
        XCTAssertNil(MailboxFraming.extractIdLoosely(fromBody: Data("[1,2,3]".utf8)))
    }

    /// Review pass #10 — the Swift `Envelope` decoder must reject any
    /// envelope whose `v` field doesn't match `mailboxProtocolVersion` (2).
    /// `docs/PROTOCOL.md` mandates `v: 2` and the TS schema enforces this
    /// with `z.literal(PROTOCOL_VERSION)`; without the matching Swift
    /// guard a drifted peer sending `v: 3` would be silently accepted.
    /// The error must surface through the `decodeWithFrame` recovery path
    /// so a single malformed envelope doesn't sever the connection.
    func testRejectsUnsupportedProtocolVersion() throws {
        // Hand-build a tool_request body with v: 3 instead of v: 2.
        let body = Data(#"{"v":3,"id":"r1","kind":"tool_request","mcpUuid":"A1B2C3D4E5F6","tool":"navigate","params":{}}"#.utf8)
        var frame = Data()
        var len = UInt32(body.count).bigEndian
        withUnsafeBytes(of: &len) { frame.append(contentsOf: $0) }
        frame.append(body)

        do {
            _ = try MailboxFraming.decodeOne(from: frame)
            XCTFail("expected throw for v=3")
        } catch let MailboxFraming.FramingError.decodeWithFrame(description, capturedBody, consumed) {
            XCTAssertEqual(consumed, frame.count, "the bad frame still has a defined size")
            XCTAssertEqual(capturedBody, body)
            // Sanity-check that the underlying error is the version guard,
            // not (e.g.) an unrelated decoding failure that happened to
            // surface alongside it.
            XCTAssertTrue(
                description.contains("Unsupported envelope version"),
                "expected version-mismatch description, got: \(description)"
            )
        } catch {
            XCTFail("expected decodeWithFrame, got \(error)")
        }
    }

    /// Negative control: v: 2 is accepted (defends against a future change
    /// that accidentally tightens the guard to reject the canonical version).
    func testAcceptsV2Envelope() throws {
        let body = Data(#"{"v":2,"id":"r1","kind":"tool_request","mcpUuid":"A1B2C3D4E5F6","tool":"navigate","params":{}}"#.utf8)
        var frame = Data()
        var len = UInt32(body.count).bigEndian
        withUnsafeBytes(of: &len) { frame.append(contentsOf: $0) }
        frame.append(body)

        let decoded = try XCTUnwrap(try MailboxFraming.decodeOne(from: frame))
        guard case .toolRequest(let req) = decoded.0 else {
            XCTFail("expected toolRequest, got \(decoded.0)")
            return
        }
        XCTAssertEqual(req.v, 2)
        XCTAssertEqual(req.id, "r1")
        XCTAssertEqual(req.mcpUuid, "A1B2C3D4E5F6")
    }

    /// Regression test for the startIndex-relative index bug:
    ///
    /// `Data.removeFirst(_:)` advances `startIndex` without compacting backing
    /// storage. The original `decodeOne` used the literal index `prefixSize`
    /// (== 4) as the low bound for `subdata(in:)`, which is valid only when
    /// `startIndex == 0`. After the first frame is consumed via `removeFirst`,
    /// `startIndex > 0` and the literal-4 index falls outside the slice's valid
    /// range, causing an `EXC_BREAKPOINT (SIGTRAP)` in Foundation's bounds
    /// check (`Data._Representation.subscript.getter`).
    ///
    /// This test builds a single `Data` containing two concatenated valid
    /// frames — WITHOUT resetting `startIndex` between them — to ensure the
    /// pre-fix code path is exercised.
    func testDecodeAfterRemoveFirstDoesNotTrap() throws {
        // Frame 1: hello envelope.
        let body1 = Data(#"{"v":2,"id":"h1","kind":"hello","extensionVersion":"1.0.0","userAgent":"Safari/26.0"}"#.utf8)
        var frame1 = Data()
        var len1 = UInt32(body1.count).bigEndian
        withUnsafeBytes(of: &len1) { frame1.append(contentsOf: $0) }
        frame1.append(body1)

        // Frame 2: tool_request envelope.
        let body2 = Data(#"{"v":2,"id":"r2","kind":"tool_request","mcpUuid":"A1B2C3D4E5F6","tool":"navigate","params":{"url":"https://example.com"}}"#.utf8)
        var frame2 = Data()
        var len2 = UInt32(body2.count).bigEndian
        withUnsafeBytes(of: &len2) { frame2.append(contentsOf: $0) }
        frame2.append(body2)

        // Build a single buffer with both frames appended — do NOT reconstruct
        // via Data(buf) between appends, as that would reset startIndex and
        // mask the bug.
        var buffer = Data()
        buffer.append(frame1)
        buffer.append(frame2)

        // Decode frame 1.
        let (env1, consumed1) = try XCTUnwrap(try MailboxFraming.decodeOne(from: buffer))
        guard case .hello(let hello) = env1 else {
            XCTFail("expected hello, got \(env1)")
            return
        }
        XCTAssertEqual(hello.id, "h1")

        // Advance startIndex exactly as IPCMailbox.drainFrames / MailboxClient.drainFrames do.
        // After this call, buffer.startIndex > 0 — the pre-fix code would trap here.
        buffer.removeFirst(consumed1)

        // Decode frame 2 — must not trap.
        let (env2, consumed2) = try XCTUnwrap(try MailboxFraming.decodeOne(from: buffer))
        guard case .toolRequest(let req) = env2 else {
            XCTFail("expected toolRequest, got \(env2)")
            return
        }
        XCTAssertEqual(req.id, "r2")
        XCTAssertEqual(consumed2, frame2.count)
    }
}
