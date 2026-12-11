import XCTest
@testable import ClaudeSafariConnector

/// `PageDiff`: the pure line diff behind `pageDiff`, and the text of every
/// `pageDiff` value.
final class PageDiffTests: XCTestCase {

    private let tenLines = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]

    func testNoChange_hasNoHunksAndZeroChanged() {
        let compared = PageDiff.compare(before: tenLines, after: tenLines)
        XCTAssertEqual(compared, PageDiff.Comparison(hunks: "", removed: 0, added: 0, lines: 20))
        XCTAssertEqual(PageDiff.compare(before: [String](), after: [String]()).changed, 0)
    }

    func testAddedLine_isPlusWithTwoLinesOfContextEachSide() {
        var after = tenLines
        after.insert("X", at: 5)
        let compared = PageDiff.compare(before: tenLines, after: after)
        XCTAssertEqual(compared.hunks, ["  d", "  e", "+ X", "  f", "  g"].joined(separator: "\n"))
        XCTAssertEqual(compared.removed, 0)
        XCTAssertEqual(compared.added, 1)
        XCTAssertEqual(compared.lines, 21)
    }

    func testRemovedLine_isMinus() {
        var after = tenLines
        after.remove(at: 0)
        let compared = PageDiff.compare(before: tenLines, after: after)
        XCTAssertEqual(compared.hunks, ["- a", "  b", "  c"].joined(separator: "\n"))
        XCTAssertEqual(compared.removed, 1)
        XCTAssertEqual(compared.added, 0)
    }

    func testReplacedLine_isMinusThenPlus() {
        var after = tenLines
        after[9] = "J"
        let compared = PageDiff.compare(before: tenLines, after: after)
        XCTAssertEqual(compared.hunks, ["  h", "  i", "- j", "+ J"].joined(separator: "\n"))
        XCTAssertEqual(compared.changed, 2)
    }

    /// Hunks whose context overlaps or touches merge; others are separated
    /// by `---`.
    func testHunks_mergeWhenTheirContextMeets_otherwiseAreSeparated() {
        // X after c and Y after f: three unchanged lines apart, so the
        // context ranges overlap.
        var close = tenLines
        close.insert("X", at: 3)
        close.insert("Y", at: 7)
        XCTAssertEqual(PageDiff.compare(before: tenLines, after: close).hunks,
                       ["  b", "  c", "+ X", "  d", "  e", "  f", "+ Y", "  g", "  h"].joined(separator: "\n"))
        // Four unchanged lines apart: the ranges touch (2 + 2 context lines).
        var touching = tenLines
        touching.insert("X", at: 2)
        touching.insert("Y", at: 7)
        XCTAssertEqual(PageDiff.compare(before: tenLines, after: touching).hunks,
                       ["  a", "  b", "+ X", "  c", "  d", "  e", "  f", "+ Y", "  g", "  h"].joined(separator: "\n"))
        // Six unchanged lines apart: two hunks.
        var far = tenLines
        far.insert("X", at: 2)
        far.insert("Y", at: 9)
        XCTAssertEqual(PageDiff.compare(before: tenLines, after: far).hunks,
                       ["  a", "  b", "+ X", "  c", "  d", "---", "  g", "  h", "+ Y", "  i", "  j"].joined(separator: "\n"))
    }

    /// The common prefix and suffix are trimmed before the comparison, and
    /// still give the context lines.
    func testCommonPrefixAndSuffix_areTrimmedAndGiveContext() {
        let head = (0..<1_000).map { "head \($0)" }
        let tail = (0..<1_000).map { "tail \($0)" }
        let compared = PageDiff.compare(before: head + ["old"] + tail, after: head + ["new"] + tail)
        XCTAssertEqual(compared.hunks, ["  head 998", "  head 999", "- old", "+ new", "  tail 0", "  tail 1"]
            .joined(separator: "\n"))
        XCTAssertEqual(compared.changed, 2)
        XCTAssertEqual(compared.lines, 4_002)
    }

    /// The cost is bounded by how much differs, not by how big the page is:
    /// a few scattered changes on a page of more than 20,000 lines (the size
    /// that used to turn them into "everything changed") are an exact diff.
    func testScatteredEditsOnALargePage_areAnExactSmallDiff() {
        let shared = (0..<10_698).map { "same \($0)" }
        let compared = PageDiff.compare(before: ["A"] + shared + ["B"], after: ["C"] + shared + ["D", "E"])
        XCTAssertEqual(compared.removed, 2)
        XCTAssertEqual(compared.added, 3)
        XCTAssertEqual(compared.lines, 10_700 + 10_701)
        XCTAssertEqual(compared.hunks, [
            "- A", "+ C", "  same 0", "  same 1",
            "---",
            "  same 10696", "  same 10697", "- B", "+ D", "+ E",
        ].joined(separator: "\n"))
    }

    /// Edits at the top, in the middle and at the bottom of a 100,000-line
    /// page: nothing to trim, so the whole page is searched, and three
    /// replacements are three removed and three added lines.
    func testEditsAtTopMiddleAndBottomOfA100kLinePage() {
        let before = (0..<100_000).map { "line \($0)" }
        var after = before
        after[0] = "top"
        after[50_000] = "middle"
        after[99_999] = "bottom"
        let compared = PageDiff.compare(before: before, after: after)
        XCTAssertEqual(compared.removed, 3)
        XCTAssertEqual(compared.added, 3)
        XCTAssertEqual(compared.lines, 200_000)
        XCTAssertEqual(compared.hunks, [
            "- line 0", "+ top", "  line 1", "  line 2",
            "---",
            "  line 49998", "  line 49999", "- line 50000", "+ middle", "  line 50001", "  line 50002",
            "---",
            "  line 99997", "  line 99998", "- line 99999", "+ bottom",
        ].joined(separator: "\n"))
    }

    /// Past `MyersDiff.maxEditDistance` changed lines in the middle, the
    /// middle is all removed then all added; at the cap it is still exact.
    func testOverTheEditDistanceCap_theMiddleIsAllRemovedThenAllAdded() {
        let before = (0..<20_000).map { "line \($0)" }
        func replacing(every10th count: Int) -> [String] {
            var after = before
            for index in 1...count { after[index * 10] = "changed \(index)" }
            return after
        }
        let cap = MyersDiff.maxEditDistance
        XCTAssertEqual(cap, 2_000)
        // Each replaced line is one removed and one added: distance 2 × count.
        let atCap = PageDiff.compare(before: before, after: replacing(every10th: cap / 2))
        XCTAssertEqual(atCap.removed, cap / 2)
        XCTAssertEqual(atCap.added, cap / 2)

        let overCap = PageDiff.compare(before: before, after: replacing(every10th: cap / 2 + 1))
        // Lines 0...9 are the common prefix and everything after the last
        // replaced line (index 10,010) the common suffix: the middle is
        // lines 10...10,010 on each side.
        let middle = (cap / 2 + 1) * 10 - 10 + 1
        XCTAssertEqual(overCap.removed, middle)
        XCTAssertEqual(overCap.added, middle)
        let lines = overCap.hunks.split(separator: "\n")
        XCTAssertEqual(lines.prefix(3).map(String.init), ["  line 8", "  line 9", "- line 10"])
        XCTAssertFalse(lines.contains("  line 11"), "the fallback keeps no line in the middle")
    }

    /// Lines are compared whole: indentation is part of the line.
    func testIndentationIsPartOfTheLine() {
        let compared = PageDiff.compare(before: ["{\"refId\":\"ref_1\"}", "  {\"refId\":\"ref_2\"}"],
                                        after: ["{\"refId\":\"ref_1\"}", "    {\"refId\":\"ref_2\"}"])
        XCTAssertEqual(compared.hunks, ["  {\"refId\":\"ref_1\"}", "-   {\"refId\":\"ref_2\"}", "+     {\"refId\":\"ref_2\"}"]
            .joined(separator: "\n"))
    }

    func testPercent_roundsHalvesUp() {
        XCTAssertEqual(PageDiff.percent(changed: 1, lines: 8), 13)    // 12.5
        XCTAssertEqual(PageDiff.percent(changed: 1, lines: 200), 1)   // 0.5
        XCTAssertEqual(PageDiff.percent(changed: 1, lines: 201), 0)   // 0.497…
        XCTAssertEqual(PageDiff.percent(changed: 1, lines: 3), 33)
        XCTAssertEqual(PageDiff.percent(changed: 2, lines: 3), 67)
        XCTAssertEqual(PageDiff.percent(changed: 20, lines: 20), 100)
        XCTAssertEqual(PageDiff.percent(changed: 0, lines: 0), 0)
    }

    func testTexts() {
        XCTAssertEqual(PageDiff.header(changed: 2, lines: 8, truncatedAt: nil), "[diff — 25% changed]")
        XCTAssertEqual(PageDiff.header(changed: 3, lines: 100, truncatedAt: 41_234),
                       "[diff — 3% changed; tree truncated — changes past line 41,234 not shown]")
        // A real change that rounds to 0% reads `<1%`.
        XCTAssertEqual(PageDiff.header(changed: 1, lines: 201, truncatedAt: nil), "[diff — <1% changed]")
        XCTAssertEqual(PageDiff.percentText(changed: 0, lines: 201), "0%")
        XCTAssertEqual(PageDiff.unchanged(truncatedAt: nil), "(no changes when the call returned)")
        XCTAssertEqual(PageDiff.unchanged(truncatedAt: 7),
                       "(no changes when the call returned; tree truncated — changes past line 7 not shown)")
        XCTAssertEqual(PageDiff.skipped("the tab was closed"), "[diff skipped: the tab was closed]")
        XCTAssertEqual(PageDiff.savedSummary(changed: 87, lines: 100, bytes: 412_031),
                       "[diff — 87% changed; 412,031 bytes; saved to pageDiffPath, a temporary file]")
        XCTAssertEqual(PageDiff.savedSummary(changed: 1, lines: 1_000, bytes: 1_200),
                       "[diff — <1% changed; 1,200 bytes; saved to pageDiffPath, a temporary file]")
        XCTAssertEqual(PageDiff.savedSummary(changed: 0, lines: 0, bytes: 1_200),
                       "[diff — 1,200 bytes; saved to pageDiffPath, a temporary file]")
        XCTAssertEqual(PageDiff.grouped(0), "0")
        XCTAssertEqual(PageDiff.grouped(999), "999")
        XCTAssertEqual(PageDiff.grouped(1_000), "1,000")
        XCTAssertEqual(PageDiff.grouped(1_234_567), "1,234,567")
    }
}
