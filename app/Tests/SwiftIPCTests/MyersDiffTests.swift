import XCTest
@testable import ClaudeSafariConnector

/// `MyersDiff`: the shortest edit script of two integer arrays, with a cap on
/// the edit distance.
final class MyersDiffTests: XCTestCase {

    /// A fixed-seed generator: the same inputs on every run.
    private struct SeededGenerator {
        var state: UInt64
        mutating func next(below bound: Int) -> Int {
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return Int(state >> 33) % bound
        }
    }

    /// The elements `old` and `new` keep once `changes` is applied: they must
    /// be the same sequence on both sides, or the script is not an edit
    /// script.
    private func kept(
        _ old: [Int], _ new: [Int], _ changes: (removed: [Int], added: [Int])
    ) -> (old: [Int], new: [Int]) {
        let removed = Set(changes.removed)
        let added = Set(changes.added)
        return (
            old.indices.filter { !removed.contains($0) }.map { old[$0] },
            new.indices.filter { !added.contains($0) }.map { new[$0] }
        )
    }

    func testEmptyInputs() throws {
        let none = try XCTUnwrap(MyersDiff.changes(old: [], new: []))
        XCTAssertEqual(none.removed, [])
        XCTAssertEqual(none.added, [])
        let allAdded = try XCTUnwrap(MyersDiff.changes(old: [], new: [7, 8, 9]))
        XCTAssertEqual(allAdded.removed, [])
        XCTAssertEqual(allAdded.added.sorted(), [0, 1, 2])
        let allRemoved = try XCTUnwrap(MyersDiff.changes(old: [7, 8], new: []))
        XCTAssertEqual(allRemoved.removed.sorted(), [0, 1])
        XCTAssertEqual(allRemoved.added, [])
        // One-sided input is exact whatever the cap: nothing to search.
        let big = try XCTUnwrap(MyersDiff.changes(old: [], new: Array(0..<5_000), maxDistance: 1))
        XCTAssertEqual(big.added.count, 5_000)
    }

    func testIdenticalInputs_haveNoChanges() throws {
        let lines = Array(0..<1_000)
        let changes = try XCTUnwrap(MyersDiff.changes(old: lines, new: lines, maxDistance: 0))
        XCTAssertEqual(changes.removed, [])
        XCTAssertEqual(changes.added, [])
    }

    func testSingleEdits() throws {
        let replaced = try XCTUnwrap(MyersDiff.changes(old: [1, 2, 3], new: [1, 9, 3]))
        XCTAssertEqual(replaced.removed, [1])
        XCTAssertEqual(replaced.added, [1])
        let inserted = try XCTUnwrap(MyersDiff.changes(old: [1, 2, 3], new: [1, 2, 9, 3]))
        XCTAssertEqual(inserted.removed, [])
        XCTAssertEqual(inserted.added, [2])
        let deleted = try XCTUnwrap(MyersDiff.changes(old: [1, 2, 3], new: [2, 3]))
        XCTAssertEqual(deleted.removed, [0])
        XCTAssertEqual(deleted.added, [])
    }

    /// On random small inputs the edit count is the minimum (that of Swift's
    /// `difference(from:)`, itself a shortest script) and the script is valid.
    func testRandomSmallInputs_haveTheMinimalEditCount() throws {
        var random = SeededGenerator(state: 20_260_512)
        for _ in 0..<500 {
            let alphabet = 2 + random.next(below: 5)
            let old = (0..<random.next(below: 41)).map { _ in random.next(below: alphabet) }
            let new = (0..<random.next(below: 41)).map { _ in random.next(below: alphabet) }
            let changes = try XCTUnwrap(MyersDiff.changes(old: old, new: new), "old \(old), new \(new)")
            XCTAssertEqual(changes.removed.count + changes.added.count, new.difference(from: old).count,
                           "old \(old), new \(new)")
            let (keptOld, keptNew) = kept(old, new, changes)
            XCTAssertEqual(keptOld, keptNew, "old \(old), new \(new)")
            XCTAssertEqual(Set(changes.removed).count, changes.removed.count)
            XCTAssertEqual(Set(changes.added).count, changes.added.count)
        }
    }

    /// The same, through `PageDiff.compare` (interning, trimming, hunks).
    func testRandomSmallInputs_throughPageDiff_haveTheMinimalEditCount() {
        var random = SeededGenerator(state: 7)
        for _ in 0..<200 {
            let alphabet = 2 + random.next(below: 4)
            let old = (0..<random.next(below: 30)).map { _ in "l\(random.next(below: alphabet))" }
            let new = (0..<random.next(below: 30)).map { _ in "l\(random.next(below: alphabet))" }
            let compared = PageDiff.compare(before: old, after: new)
            XCTAssertEqual(compared.changed, new.difference(from: old).count, "old \(old), new \(new)")
        }
    }

    /// 100,000 lines with edits at the top, in the middle and at the bottom:
    /// found exactly, with the edit distance, not the size, as the cost.
    func testHundredThousandLines_withEditsAtTopMiddleAndBottom() throws {
        let old = Array(0..<100_000)
        var new = old
        new[0] = -1
        new.remove(at: 50_000)
        new[new.count - 1] = -2
        new.insert(-3, at: 75_000)
        let changes = try XCTUnwrap(MyersDiff.changes(old: old, new: new))
        XCTAssertEqual(changes.removed.count, 3)
        XCTAssertEqual(changes.added.count, 3)
        XCTAssertEqual(changes.removed.sorted(), [0, 50_000, 99_999])
        let (keptOld, keptNew) = kept(old, new, changes)
        XCTAssertEqual(keptOld, keptNew)
    }

    /// Ten scattered replacements of 100,000 lines.
    func testHundredThousandLines_withTenScatteredEdits() throws {
        let old = Array(0..<100_000)
        var new = old
        let positions = [10, 11_000, 25_000, 40_000, 50_000, 60_000, 75_000, 88_000, 95_000, 99_980]
        for position in positions { new[position] = -position }
        let changes = try XCTUnwrap(MyersDiff.changes(old: old, new: new))
        XCTAssertEqual(changes.removed.sorted(), positions)
        XCTAssertEqual(changes.added.sorted(), positions)
    }

    /// Over the cap there is no script; at the cap there is.
    func testTheEditDistanceCap() throws {
        let old = [1, 2, 3, 4, 5, 6]
        let new = [1, 9, 3, 8, 5, 7]   // three replacements: distance 6
        XCTAssertNil(MyersDiff.changes(old: old, new: new, maxDistance: 5))
        let atCap = try XCTUnwrap(MyersDiff.changes(old: old, new: new, maxDistance: 6))
        XCTAssertEqual(atCap.removed.count + atCap.added.count, 6)
        XCTAssertNil(MyersDiff.changes(old: [1], new: [2], maxDistance: 1))
        XCTAssertNotNil(MyersDiff.changes(old: [1], new: [2], maxDistance: 2))
        // The default cap, on inputs with nothing in common.
        XCTAssertNil(MyersDiff.changes(old: Array(0..<3_000), new: Array(10_000..<13_000)))
    }
}
