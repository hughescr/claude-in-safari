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

    /// Up to 20,000 middle lines (both sides) are compared line by line;
    /// above that, the middle is all removed then all added.
    func testOverTheLineLimit_theMiddleIsAllRemovedThenAllAdded() {
        let shared = (0..<9_998).map { "same \($0)" }
        let before = ["A"] + shared + ["B"]
        let atLimit = PageDiff.compare(before: before, after: ["C"] + shared + ["D"])
        XCTAssertEqual(PageDiff.fullComparisonLineLimit, 20_000)
        XCTAssertEqual(atLimit.removed, 2, "10,000 + 10,000 middle lines are compared line by line")
        XCTAssertEqual(atLimit.added, 2)

        let overLimit = PageDiff.compare(before: before, after: ["C"] + shared + ["D", "E"])
        XCTAssertEqual(overLimit.removed, 10_000, "10,000 + 10,001 middle lines: all removed")
        XCTAssertEqual(overLimit.added, 10_001, "then all added")
        let lines = overLimit.hunks.split(separator: "\n")
        XCTAssertEqual(lines.first, "- A")
        XCTAssertEqual(lines[10_000], "+ C")
        XCTAssertEqual(lines.last, "+ E")
        XCTAssertFalse(lines.contains("  same 0"), "the fallback keeps no line in the middle")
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
