import Foundation

/// The line diff behind `pageDiff` (see `docs/PROTOCOL.md` "Result data:
/// page diff"): two page snapshots, one node per line (printed by the
/// extension, `src/extension/dom/tree-lines.ts`), compared line by line, and
/// the text every `pageDiff` value is built from. Pure and Foundation-only.
enum PageDiff {

    /// Unchanged lines shown before and after each change.
    static let contextLines = 2

    /// The most lines (both sides together, after the common prefix and
    /// suffix are trimmed) compared line by line. A larger middle is reported
    /// as all of its old lines removed and all of its new lines added, which
    /// bounds the cost of the comparison.
    static let fullComparisonLineLimit = 20_000

    /// Separates two hunks in a diff.
    static let hunkSeparator = "---"

    /// `pageDiff` when nothing changed.
    static let noChanges = "(no changes when the call returned)"

    /// The result of comparing two snapshots.
    struct Comparison: Equatable {
        /// The hunks: each line prefixed `- ` (removed), `+ ` (added) or two
        /// spaces (unchanged context), hunks separated by `---` lines. Empty
        /// when nothing changed.
        let hunks: String
        let removed: Int
        let added: Int
        /// Lines compared: before plus after.
        let lines: Int

        var changed: Int { removed + added }
    }

    /// One line of the edit script: kept (index in `before`), removed (index
    /// in `before`) or added (index in `after`).
    private enum Edit {
        case keep(Int)
        case remove(Int)
        case add(Int)

        var isChange: Bool {
            if case .keep = self { return false }
            return true
        }
    }

    /// Compare `before` with `after` line by line. Lines are interned to
    /// integers, the common prefix and suffix are trimmed, and the middle is
    /// compared with `difference(from:)` (all-removed then all-added when it
    /// is over `fullComparisonLineLimit` lines). Hunks carry `contextLines`
    /// unchanged lines on each side; hunks whose context overlaps or touches
    /// are merged.
    static func compare<Line: StringProtocol & Hashable>(before: [Line], after: [Line]) -> Comparison {
        var ids: [Line: Int] = [:]
        ids.reserveCapacity(before.count + after.count)
        func intern(_ line: Line) -> Int {
            if let id = ids[line] { return id }
            let id = ids.count
            ids[line] = id
            return id
        }
        let old = before.map(intern)
        let new = after.map(intern)
        let (removedOld, addedNew) = changedLines(old: old, new: new)
        let script = editScript(removedOld: removedOld, addedNew: addedNew)
        let hunks = render(script, before: before, after: after)
        return Comparison(
            hunks: hunks,
            removed: removedOld.lazy.filter { $0 }.count,
            added: addedNew.lazy.filter { $0 }.count,
            lines: before.count + after.count
        )
    }

    /// Which lines of `old` are removed and which of `new` are added.
    private static func changedLines(old: [Int], new: [Int]) -> (removed: [Bool], added: [Bool]) {
        var prefix = 0
        while prefix < old.count, prefix < new.count, old[prefix] == new[prefix] {
            prefix += 1
        }
        var suffix = 0
        while suffix < old.count - prefix, suffix < new.count - prefix,
              old[old.count - 1 - suffix] == new[new.count - 1 - suffix] {
            suffix += 1
        }
        let oldMiddle = prefix..<(old.count - suffix)
        let newMiddle = prefix..<(new.count - suffix)
        var removed = [Bool](repeating: false, count: old.count)
        var added = [Bool](repeating: false, count: new.count)
        if oldMiddle.count + newMiddle.count > fullComparisonLineLimit {
            for index in oldMiddle { removed[index] = true }
            for index in newMiddle { added[index] = true }
            return (removed, added)
        }
        for change in Array(new[newMiddle]).difference(from: Array(old[oldMiddle])) {
            switch change {
            case .remove(let offset, _, _): removed[prefix + offset] = true
            case .insert(let offset, _, _): added[prefix + offset] = true
            }
        }
        return (removed, added)
    }

    /// The whole edit script, in order: at each point, removed lines before
    /// added ones. The lines neither removed nor added are the same on both
    /// sides and in the same order, so they pair up one to one.
    private static func editScript(removedOld: [Bool], addedNew: [Bool]) -> [Edit] {
        var script: [Edit] = []
        script.reserveCapacity(removedOld.count + addedNew.count)
        var oldIndex = 0
        var newIndex = 0
        while oldIndex < removedOld.count || newIndex < addedNew.count {
            if oldIndex < removedOld.count, removedOld[oldIndex] {
                script.append(.remove(oldIndex))
                oldIndex += 1
            } else if newIndex < addedNew.count, addedNew[newIndex] {
                script.append(.add(newIndex))
                newIndex += 1
            } else {
                script.append(.keep(oldIndex))
                oldIndex += 1
                newIndex += 1
            }
        }
        return script
    }

    /// The hunks of `script`, or `""` when it has no change.
    private static func render<Line: StringProtocol>(_ script: [Edit], before: [Line], after: [Line]) -> String {
        var ranges: [ClosedRange<Int>] = []
        for (index, edit) in script.enumerated() where edit.isChange {
            let range = max(0, index - contextLines)...min(script.count - 1, index + contextLines)
            if let last = ranges.last, range.lowerBound <= last.upperBound + 1 {
                ranges[ranges.count - 1] = last.lowerBound...max(last.upperBound, range.upperBound)
            } else {
                ranges.append(range)
            }
        }
        return ranges.map { range in
            script[range].map { edit -> String in
                switch edit {
                case .keep(let index): return "  " + before[index]
                case .remove(let index): return "- " + before[index]
                case .add(let index): return "+ " + after[index]
                }
            }.joined(separator: "\n")
        }.joined(separator: "\n" + hunkSeparator + "\n")
    }

    // MARK: - pageDiff text

    /// `round(100 × changed / lines)`, halves away from zero; 0 for no lines.
    static func percent(changed: Int, lines: Int) -> Int {
        guard lines > 0 else { return 0 }
        return Int((100 * Double(changed) / Double(lines)).rounded())
    }

    /// The truncation note: neither snapshot is compared past line `line`.
    static func truncationNote(line: Int) -> String {
        "tree truncated — changes past line \(grouped(line)) not shown"
    }

    /// How much changed, as a header says it: `25%`, or `<1%` for a change
    /// that rounds to 0.
    static func percentText(changed: Int, lines: Int) -> String {
        let value = percent(changed: changed, lines: lines)
        return value == 0 && changed > 0 ? "<1%" : "\(value)%"
    }

    /// The first line of a diff: `[diff — 25% changed]`, with the truncation
    /// note when the snapshots were compared only up to `truncatedAt` lines.
    static func header(changed: Int, lines: Int, truncatedAt: Int?) -> String {
        let note = truncatedAt.map { "; " + truncationNote(line: $0) } ?? ""
        return "[diff — \(percentText(changed: changed, lines: lines)) changed\(note)]"
    }

    /// `pageDiff` for no change, with the truncation note when the snapshots
    /// were compared only up to `truncatedAt` lines.
    static func unchanged(truncatedAt: Int?) -> String {
        guard let line = truncatedAt else { return noChanges }
        return "(no changes when the call returned; \(truncationNote(line: line)))"
    }

    /// `pageDiff` when no diff is given: `[diff skipped: <reason>]`.
    static func skipped(_ reason: String) -> String {
        "[diff skipped: \(reason)]"
    }

    /// `pageDiff` of a diff saved to `pageDiffPath`: with how much changed
    /// when lines were compared and changed, else (only `(no changes)` and
    /// skip notes, from several tabs) without.
    static func savedSummary(changed: Int, lines: Int, bytes: Int) -> String {
        let saved = "\(grouped(bytes)) bytes; saved to pageDiffPath, a temporary file]"
        guard changed > 0 else { return "[diff — " + saved }
        return "[diff — \(percentText(changed: changed, lines: lines)) changed; " + saved
    }

    /// `n` with a comma between each group of three digits (`412,031`),
    /// whatever the locale.
    static func grouped(_ n: Int) -> String {
        let digits = String(n.magnitude)
        var out = ""
        for (index, digit) in digits.enumerated() {
            if index > 0, (digits.count - index) % 3 == 0 { out.append(",") }
            out.append(digit)
        }
        return n < 0 ? "-" + out : out
    }
}
