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
    /// envelope whose `v` field doesn't match `mailboxProtocolVersion` (1).
    /// `docs/PROTOCOL.md` mandates `v: 1` and the TS schema enforces this
    /// with `z.literal(PROTOCOL_VERSION)`; without the matching Swift
    /// guard a drifted peer sending `v: 2` would be silently accepted.
    /// The error must surface through the `decodeWithFrame` recovery path
    /// so a single malformed envelope doesn't sever the connection.
    func testRejectsUnsupportedProtocolVersion() throws {
        // Hand-build a tool_request body with v: 2 instead of v: 1.
        let body = Data(#"{"v":2,"id":"r1","kind":"tool_request","tool":"navigate","params":{}}"#.utf8)
        var frame = Data()
        var len = UInt32(body.count).bigEndian
        withUnsafeBytes(of: &len) { frame.append(contentsOf: $0) }
        frame.append(body)

        do {
            _ = try MailboxFraming.decodeOne(from: frame)
            XCTFail("expected throw for v=2")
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

    /// Negative control: v: 1 is accepted (defends against a future change
    /// that accidentally tightens the guard to reject the canonical version).
    func testAcceptsV1Envelope() throws {
        let body = Data(#"{"v":1,"id":"r1","kind":"tool_request","tool":"navigate","params":{}}"#.utf8)
        var frame = Data()
        var len = UInt32(body.count).bigEndian
        withUnsafeBytes(of: &len) { frame.append(contentsOf: $0) }
        frame.append(body)

        let decoded = try XCTUnwrap(try MailboxFraming.decodeOne(from: frame))
        guard case .toolRequest(let req) = decoded.0 else {
            XCTFail("expected toolRequest, got \(decoded.0)")
            return
        }
        XCTAssertEqual(req.v, 1)
        XCTAssertEqual(req.id, "r1")
    }
}
