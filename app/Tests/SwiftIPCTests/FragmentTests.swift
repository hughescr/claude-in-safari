import XCTest
@testable import ClaudeSafariConnector

/// Unit tests for the Swift fragment splitter and reassembler
/// (`app/Shared/Fragment.swift`). The cross-language golden fixtures are
/// checked separately by `bun run validate:swift-fixtures`; these cover the
/// clock- and state-dependent behaviour the fixtures cannot.
final class FragmentTests: XCTestCase {

    private let uuid = "A1B2C3D4E5F6"
    private let other = "B1B2C3D4E5F6"

    private func bytes(_ count: Int, seed: UInt8 = 7) -> Data {
        Data((0..<count).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ Int(seed)) })
    }

    private func feed(_ reassembler: FragmentReassembler, _ fragments: [Fragment]) -> Data? {
        var result: Data?
        for fragment in fragments {
            if case .complete(_, _, let message) = reassembler.accept(fragment) { result = message }
        }
        return result
    }

    func testSmallMessageIsOneFragment() throws {
        let fragments = try FragmentCodec.split(bytes(10), id: "m", mcpUuid: uuid)
        XCTAssertEqual(fragments.count, 1)
        XCTAssertEqual(fragments[0].total, 1)
        XCTAssertEqual(fragments[0].bytes, 10)
        XCTAssertEqual(feed(FragmentReassembler(), fragments), bytes(10))
    }

    func testManyFragmentsOutOfOrderReassembleByteExactly() throws {
        let message = bytes(FragmentLimits.sliceBytes * 4 + 123)
        let fragments = try FragmentCodec.split(message, id: "m", mcpUuid: uuid)
        XCTAssertEqual(fragments.count, 5)
        XCTAssertTrue(fragments.dropLast().allSatisfy { Data(base64Encoded: $0.data)?.count == FragmentLimits.sliceBytes })
        let shuffled = [fragments[3], fragments[0], fragments[4], fragments[2], fragments[1]]
        XCTAssertEqual(feed(FragmentReassembler(), shuffled), message)
    }

    func testMultiByteCharacterAcrossBoundaryReassembles() throws {
        let text = "€€€ 🎉 ü — ✓"
        let fragments = try FragmentCodec.split(Data(text.utf8), id: "m", mcpUuid: uuid, sliceBytes: 2)
        let message = try XCTUnwrap(feed(FragmentReassembler(), fragments.reversed()))
        XCTAssertEqual(String(data: message, encoding: .utf8), text)
    }

    func testDuplicateIgnoredConflictRejected() throws {
        let fragments = try FragmentCodec.split(bytes(6), id: "m", mcpUuid: uuid, sliceBytes: 3)
        let r = FragmentReassembler()
        XCTAssertEqual(r.accept(fragments[0]), .pending(id: "m", mcpUuid: uuid))
        XCTAssertEqual(r.accept(fragments[0]), .duplicate(id: "m", mcpUuid: uuid))
        let conflicting = Fragment(id: "m", mcpUuid: uuid, seq: 0, total: 2, bytes: 6, data: Data("xyz".utf8).base64EncodedString())
        XCTAssertEqual(r.accept(conflicting), .rejected(.conflictingDuplicate, id: "m", mcpUuid: uuid))
        XCTAssertEqual(r.pendingCount, 0)
    }

    func testInconsistentTotalOrBytesDiscardsSet() throws {
        let r = FragmentReassembler()
        let a = Fragment(id: "m", mcpUuid: uuid, seq: 0, total: 2, bytes: 4, data: Data("ab".utf8).base64EncodedString())
        XCTAssertEqual(r.accept(a), .pending(id: "m", mcpUuid: uuid))
        let b = Fragment(id: "m", mcpUuid: uuid, seq: 1, total: 2, bytes: 5, data: Data("cde".utf8).base64EncodedString())
        XCTAssertEqual(r.accept(b), .rejected(.inconsistentSet, id: "m", mcpUuid: uuid))
        XCTAssertEqual(r.pendingCount, 0)
    }

    func testMissingFragmentDiscardedAfterTimeout() throws {
        var now: TimeInterval = 100
        let r = FragmentReassembler(now: { now })
        let fragments = try FragmentCodec.split(bytes(4), id: "m", mcpUuid: uuid, sliceBytes: 2)
        _ = r.accept(fragments[0])
        now += FragmentLimits.reassemblyTimeout - 0.001
        XCTAssertEqual(r.expire(), 0)
        now += 0.001
        XCTAssertEqual(r.expire(), 1)
        XCTAssertEqual(r.pendingCount, 0)
        XCTAssertEqual(r.accept(fragments[1]), .pending(id: "m", mcpUuid: uuid))
    }

    func testNewFragmentResetsTimeout() throws {
        var now: TimeInterval = 0
        let r = FragmentReassembler(now: { now })
        let fragments = try FragmentCodec.split(bytes(6), id: "m", mcpUuid: uuid, sliceBytes: 2)
        _ = r.accept(fragments[0])
        now = FragmentLimits.reassemblyTimeout - 1
        _ = r.accept(fragments[1])
        now = FragmentLimits.reassemblyTimeout + 10
        XCTAssertEqual(r.expire(), 0)
        if case .complete = r.accept(fragments[2]) {} else { XCTFail("expected complete") }
    }

    func testOversizeFragmentAndCeiling() throws {
        let r = FragmentReassembler()
        let big = Fragment(
            id: "m", mcpUuid: uuid, seq: 0, total: 2, bytes: FragmentLimits.maxDataBytes + 1,
            data: Data(count: FragmentLimits.maxDataBytes + 1).base64EncodedString()
        )
        XCTAssertEqual(r.accept(big), .rejected(.oversizeData, id: "m", mcpUuid: uuid))
        let overCeiling = Fragment(
            id: "c", mcpUuid: uuid, seq: 0, total: 300, bytes: FragmentLimits.messageCeilingBytes + 1, data: "YQ=="
        )
        XCTAssertEqual(r.accept(overCeiling), .rejected(.overCeiling, id: "c", mcpUuid: uuid))
        XCTAssertThrowsError(try FragmentCodec.split(bytes(11), id: "x", mcpUuid: uuid, ceiling: 10))
        XCTAssertThrowsError(try FragmentCodec.split(Data(), id: "x", mcpUuid: uuid))
    }

    func testTooManyIncompleteSetsButSingleFragmentStillCompletes() throws {
        let r = FragmentReassembler(maxIncompleteSets: 2)
        for id in ["a", "b"] {
            let first = try FragmentCodec.split(bytes(4), id: id, mcpUuid: uuid, sliceBytes: 2)[0]
            XCTAssertEqual(r.accept(first), .pending(id: id, mcpUuid: uuid))
        }
        let third = try FragmentCodec.split(bytes(4), id: "c", mcpUuid: uuid, sliceBytes: 2)[0]
        XCTAssertEqual(r.accept(third), .rejected(.tooManyIncomplete, id: "c", mcpUuid: uuid))
        let single = try FragmentCodec.split(bytes(4), id: "d", mcpUuid: uuid)[0]
        XCTAssertEqual(r.accept(single), .complete(id: "d", mcpUuid: uuid, message: bytes(4)))
    }

    func testDiscardSessionAndClear() throws {
        let r = FragmentReassembler()
        _ = r.accept(try FragmentCodec.split(bytes(4), id: "a", mcpUuid: uuid, sliceBytes: 2)[0])
        _ = r.accept(try FragmentCodec.split(bytes(4), id: "b", mcpUuid: other, sliceBytes: 2)[0])
        XCTAssertEqual(r.discardSession(uuid), 1)
        XCTAssertEqual(r.pendingCount, 1)
        r.clear()
        XCTAssertEqual(r.pendingCount, 0)
    }

    func testSameIdDifferentSessionsAreSeparateSets() throws {
        let a = try FragmentCodec.split(bytes(4, seed: 1), id: "same", mcpUuid: uuid, sliceBytes: 2)
        let b = try FragmentCodec.split(bytes(4, seed: 2), id: "same", mcpUuid: other, sliceBytes: 2)
        let r = FragmentReassembler()
        _ = r.accept(a[0])
        _ = r.accept(b[1])
        XCTAssertEqual(r.accept(a[1]), .complete(id: "same", mcpUuid: uuid, message: bytes(4, seed: 1)))
        XCTAssertEqual(r.accept(b[0]), .complete(id: "same", mcpUuid: other, message: bytes(4, seed: 2)))
    }

    func testFoundationObjectRoundTrip() throws {
        let fragment = try FragmentCodec.split(bytes(20), id: "m", mcpUuid: uuid)[0]
        XCTAssertEqual(FragmentCodec.decode(foundationObject: FragmentCodec.foundationObject(fragment)), fragment)
        XCTAssertNil(FragmentCodec.decode(foundationObject: ["kind": "tool_response", "id": "x"]))
        XCTAssertNil(FragmentCodec.decode(foundationObject: 42))
    }

    // MARK: - F3: full-string ids, strict base64

    func testCrockfordIdIsAFullStringCheck() {
        XCTAssertTrue(CrockfordId.isValid("A1B2C3D4E5F6"))
        XCTAssertFalse(CrockfordId.isValid("A1B2C3D4E5F6\n"), "a regex `$` would accept this")
        XCTAssertFalse(CrockfordId.isValid("A1B2C3D4E5F"))
        XCTAssertFalse(CrockfordId.isValid("a1b2c3d4e5f6"))
        XCTAssertFalse(CrockfordId.isValid("A1B2C3D4E5FO"), "O is not Crockford")
        XCTAssertFalse(CrockfordId.isValid(FragmentLimits.localChannelMcpUuid))
        XCTAssertNil(MailboxLocation.socketURL(appGroupId: "group.invalid", mcpUUID: "A1B2C3D4E5F6\n"))
        XCTAssertNil(MailboxLocation.mcpSocketURL(appGroupId: "group.invalid", mcpUUID: "A1B2C3D4E5F6\n"))
    }

    func testStrictBase64RefusesWhatFoundationAccepts() {
        for lenient in ["QUJD====", "AB=C", "QR==", "QUJ=", "QUJD\n", " QUJD", "QQ"] {
            XCTAssertNil(StrictBase64.decode(lenient), lenient.debugDescription)
        }
        XCTAssertEqual(StrictBase64.decode("QUI="), Data("AB".utf8))
        XCTAssertEqual(StrictBase64.decode("QQ=="), Data("A".utf8))
        XCTAssertEqual(StrictBase64.decode(""), Data())
    }

    // MARK: - F4 / F7(b): completed memory and the byte budget

    func testReSentSequenceIsNotDeliveredTwice() throws {
        var clock: TimeInterval = 0
        let r = FragmentReassembler(now: { clock })
        let fragments = try FragmentCodec.split(bytes(4), id: "req", mcpUuid: uuid, sliceBytes: 2)
        XCTAssertEqual(r.accept(fragments[0]), .pending(id: "req", mcpUuid: uuid))
        XCTAssertEqual(r.accept(fragments[1]), .complete(id: "req", mcpUuid: uuid, message: bytes(4)))
        clock = 59
        for fragment in fragments {
            XCTAssertEqual(r.accept(fragment), .duplicate(id: "req", mcpUuid: uuid))
        }
        XCTAssertEqual(r.pendingCount, 0, "a re-sent fragment must not start a new set")
        clock = 61
        XCTAssertEqual(r.accept(fragments[0]), .pending(id: "req", mcpUuid: uuid))
    }

    func testByteBudgetRefusesANewSetAndFreesOnCompletion() throws {
        let r = FragmentReassembler(maxPendingBytes: 6)
        let a = try FragmentCodec.split(bytes(4, seed: 1), id: "a", mcpUuid: uuid, sliceBytes: 2)
        let b = try FragmentCodec.split(bytes(4, seed: 2), id: "b", mcpUuid: uuid, sliceBytes: 2)
        XCTAssertEqual(r.accept(a[0]), .pending(id: "a", mcpUuid: uuid))
        XCTAssertEqual(r.accept(b[0]), .rejected(.overBudget, id: "b", mcpUuid: uuid))
        XCTAssertEqual(r.accept(a[1]), .complete(id: "a", mcpUuid: uuid, message: bytes(4, seed: 1)))
        XCTAssertEqual(r.accept(b[0]), .pending(id: "b", mcpUuid: uuid))
        r.clear()
        XCTAssertEqual(r.accept(a[0]), .pending(id: "a", mcpUuid: uuid), "clear() frees the budget and forgets completions")
    }

    /// The appex's error ack for a payload that is not a valid fragment
    /// echoes its integer `seq`, so the extension's send fails at once
    /// instead of waiting out the ack timeout.
    func testLooseSeqIsEchoedFromAnInvalidFragmentPayload() throws {
        // A fragment missing `data` (so not decodable) still yields its seq.
        let invalid: [String: Any] = ["kind": "fragment", "id": "x", "mcpUuid": uuid, "seq": 3, "total": 4]
        XCTAssertNil(FragmentCodec.decode(foundationObject: invalid))
        XCTAssertEqual(FragmentCodec.looseSeq(foundationObject: invalid), 3)
        XCTAssertEqual(FragmentCodec.looseSeq(foundationObject: ["seq": 0]), 0)
        XCTAssertEqual(FragmentCodec.looseSeq(foundationObject: ["seq": NSNumber(value: 2.0)]), 2)

        // Nothing usable: the extension then sees a seq-less ack.
        XCTAssertNil(FragmentCodec.looseSeq(foundationObject: ["id": "x"]))
        XCTAssertNil(FragmentCodec.looseSeq(foundationObject: ["seq": "3"]))
        XCTAssertNil(FragmentCodec.looseSeq(foundationObject: ["seq": true]))
        XCTAssertNil(FragmentCodec.looseSeq(foundationObject: ["seq": 1.5]))
        XCTAssertNil(FragmentCodec.looseSeq(foundationObject: ["seq": -1]))
        XCTAssertNil(FragmentCodec.looseSeq(foundationObject: ["seq": 9_007_199_254_740_992]))
        XCTAssertNil(FragmentCodec.looseSeq(foundationObject: "not an object"))
    }
}
