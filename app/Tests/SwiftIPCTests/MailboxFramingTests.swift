import XCTest
@testable import ClaudeSafariConnector

/// Framing-layer tests for `MailboxProtocol.MailboxFraming`.
///
/// Coverage:
///   - An envelope round-trips through fragments → frames → bodies →
///     reassembly → envelope.
///   - `peekLength` works on a Data slice whose backing storage is not
///     guaranteed 4-byte aligned (regression test for Bug 2: the old
///     `load(as:)` could trap on platforms that enforce alignment).
///   - `nextBody` is startIndex-relative (no trap after `removeFirst`).
///   - Oversized frames are refused on both sides.
///   - `extractIdLoosely` finds the id even when the body fails to
///     decode as an `Envelope` (e.g. unknown `kind`).
///   - The `Envelope` decoder rejects an unsupported `v`.
final class MailboxFramingTests: XCTestCase {

    private func reassemble(_ frames: [Data]) throws -> Envelope {
        let reassembler = FragmentReassembler(now: { 0 })
        var buffer = Data(frames.joined())
        while let (body, consumed) = try MailboxFraming.nextBody(from: buffer) {
            buffer.removeFirst(consumed)
            if case .complete(_, _, let message) = reassembler.accept(frameBody: body) {
                return try MailboxFraming.decodeEnvelope(message)
            }
        }
        throw POSIXError(.ENODATA)
    }

    func testRoundTripThroughFragments() throws {
        let env = Envelope.toolRequest(ToolRequest(
            id: "abc",
            mcpUuid: "A1B2C3D4E5F6",
            tool: "navigate",
            params: .object(["url": .string("https://example.com/ünïcødé")])
        ))
        let frames = try MailboxFraming.fragmentFrames(for: env, sliceBytes: 16)
        XCTAssertGreaterThan(frames.count, 3)
        XCTAssertEqual(try reassemble(frames.reversed()), env)
    }

    func testFragmentsAreRoutedBySession() throws {
        let directed = Envelope.toolResponse(.okResponse(id: "r", mcpUuid: "A1B2C3D4E5F6", result: .null))
        let heartbeat = Envelope.heartbeat(Heartbeat(v: 2, id: "h", kind: "heartbeat", uptimeMs: 1))
        let undirectedHello = Envelope.hello(Hello(v: 2, id: "g", kind: "hello", extensionVersion: "1", userAgent: "u"))
        XCTAssertEqual(try MailboxFraming.fragments(for: directed).first?.mcpUuid, "A1B2C3D4E5F6")
        XCTAssertEqual(try MailboxFraming.fragments(for: heartbeat).first?.mcpUuid, FragmentLimits.undirectedMcpUuid)
        XCTAssertEqual(try MailboxFraming.fragments(for: undirectedHello).first?.mcpUuid, FragmentLimits.undirectedMcpUuid)
    }

    /// `Data.prefix` doesn't guarantee alignment; `loadUnaligned` is required.
    func testPeekLengthOnUnalignedSlice() {
        let d = Data([0, 1, 2, 0, 0, 0, 7])  // padding, then 0x00 0x00 0x00 0x07
        let slice = d.subdata(in: 3 ..< 7)
        let peeked = MailboxFraming.peekLength(from: slice)
        XCTAssertEqual(peeked?.length, 7)
        XCTAssertEqual(peeked?.prefixSize, 4)
    }

    func testFrameRefusesOversizedBody() {
        XCTAssertThrowsError(try MailboxFraming.frame(Data(count: MailboxFraming.maxFrameBytes + 1)))
    }

    func testNextBodyRefusesOversizedPrefix() {
        var prefix = UInt32(MailboxFraming.maxFrameBytes + 1).bigEndian
        var frame = Data()
        withUnsafeBytes(of: &prefix) { frame.append(contentsOf: $0) }
        XCTAssertThrowsError(try MailboxFraming.nextBody(from: frame))
    }

    /// A sender's slice (512 KiB) and a receiver's largest fragment (1 MiB
    /// of data) both fit in one frame once base64-encoded in fragment JSON.
    func testLargestAcceptedFragmentFitsOneFrame() throws {
        let fragment = Fragment(
            id: UUID().uuidString, mcpUuid: "A1B2C3D4E5F6", seq: 0, total: 1,
            bytes: FragmentLimits.maxDataBytes,
            data: Data(count: FragmentLimits.maxDataBytes).base64EncodedString()
        )
        XCTAssertNoThrow(try MailboxFraming.frame(FragmentCodec.encode(fragment)))
    }

    func testExtractIdLoosely() {
        XCTAssertEqual(MailboxFraming.extractIdLoosely(fromBody: Data(#"{"id":"r1","kind":"banana"}"#.utf8)), "r1")
        XCTAssertNil(MailboxFraming.extractIdLoosely(fromBody: Data("not json".utf8)))
        XCTAssertNil(MailboxFraming.extractIdLoosely(fromBody: Data("[1,2,3]".utf8)))
    }

    /// Review pass #10 — the Swift `Envelope` decoder must reject any
    /// envelope whose `v` field doesn't match `mailboxProtocolVersion` (2).
    func testRejectsUnsupportedProtocolVersion() {
        let body = Data(#"{"v":3,"id":"r1","kind":"tool_request","mcpUuid":"A1B2C3D4E5F6","tool":"navigate","params":{}}"#.utf8)
        XCTAssertThrowsError(try MailboxFraming.decodeEnvelope(body)) { error in
            XCTAssertTrue(
                String(describing: error).contains("Unsupported envelope version"),
                "expected version-mismatch error, got: \(error)"
            )
        }
    }

    /// Negative control: v: 2 is accepted.
    func testAcceptsV2Envelope() throws {
        let body = Data(#"{"v":2,"id":"r1","kind":"tool_request","mcpUuid":"A1B2C3D4E5F6","tool":"navigate","params":{}}"#.utf8)
        guard case .toolRequest(let req) = try MailboxFraming.decodeEnvelope(body) else {
            return XCTFail("expected toolRequest")
        }
        XCTAssertEqual(req.v, 2)
        XCTAssertEqual(req.id, "r1")
    }

    /// Regression test for the startIndex-relative index bug: after
    /// `removeFirst` the buffer's `startIndex > 0`, and a literal-4 body
    /// bound would trap. Two frames in one buffer exercise that path.
    func testNextBodyAfterRemoveFirstDoesNotTrap() throws {
        var buffer = Data()
        buffer.append(try MailboxFraming.frame(Data("first".utf8)))
        buffer.append(try MailboxFraming.frame(Data("second".utf8)))
        let (body1, consumed1) = try XCTUnwrap(try MailboxFraming.nextBody(from: buffer))
        XCTAssertEqual(body1, Data("first".utf8))
        buffer.removeFirst(consumed1)
        let (body2, consumed2) = try XCTUnwrap(try MailboxFraming.nextBody(from: buffer))
        XCTAssertEqual(body2, Data("second".utf8))
        XCTAssertEqual(consumed2, 4 + 6)
    }
}
