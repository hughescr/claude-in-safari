import Foundation
import os.log

private let pageDiffLogger = Logger(subsystem: "com.rungie.claude-in-safari", category: "PageDiff")

/// `pageDiff`: after every tool call that acts on a page, the reply carries a
/// line diff of the page tree before vs after the action (see
/// `docs/PROTOCOL.md` "Result data: page diff").
///
/// `ToolDispatcher.call` runs the action through `runWithPageDiff`, around
/// `dispatchTool` (a single call) or `runBatch` (`browser_batch`), so native
/// CGEvent actions and extension actions are covered identically. Each
/// snapshot is one extension hop: `read_page` with the internal `_snapshot`
/// sentinel (and `_since: <hash>` on the "after" hop), which returns the whole
/// page one node per line. The diff itself is `PageDiff`; fitting it into the
/// reply is `attachPageDiff`, called by `postProcess` after the result itself
/// is fitted.
///
/// The extra never turns a successful action into a failure: a snapshot that
/// fails is reported in `pageDiff` as a skipped diff. Only an action error or
/// cancellation fails the call, as it would without the diff.
extension ToolDispatcher {

    // MARK: - Which calls act on a page

    /// The `computer` actions that act on a page (no screenshot or zoom).
    static let pageDiffComputerActions: Set<String> = [
        "left_click", "right_click", "double_click", "triple_click", "left_click_drag",
        "hover", "scroll", "scroll_to", "type", "key", "wait"
    ]

    /// The other tools that act on a page.
    static let pageDiffTools: Set<String> = [
        "form_input", "file_upload", "upload_image", "javascript_tool", "resize_window"
    ]

    /// The pause between the action (the last step of a batch) and the
    /// "after" snapshots, so the page's reaction is in them: 400 ms.
    static let settleNanoseconds: UInt64 = 400_000_000

    /// How long one snapshot hop waits for the extension: 8 s.
    static let snapshotTimeout: TimeInterval = 8

    /// The tab a call acts on, when `tool` with `params` acts on a page and
    /// names a tab (an integer `tabId`); otherwise nil.
    static func actingTabId(tool: String, params: JSONValue) -> Int64? {
        guard case let .object(obj) = params else { return nil }
        if tool == "computer" {
            guard case let .string(action)? = obj["action"], pageDiffComputerActions.contains(action) else {
                return nil
            }
        } else if !pageDiffTools.contains(tool) {
            return nil
        }
        switch obj["tabId"] {
        case .int(let tabId)?:
            return tabId
        case .double(let tabId)? where tabId.isFinite && tabId == tabId.rounded() && abs(tabId) < 9e15:
            return Int64(tabId)
        default:
            return nil
        }
    }

    /// The distinct tabs a batch's acting steps act on, in first-seen order.
    static func actingTabIds(in actions: [BatchAction]) -> [Int64] {
        var seen = Set<Int64>()
        return actions.compactMap { actingTabId(tool: $0.name, params: $0.input) }.filter { seen.insert($0).inserted }
    }

    // MARK: - Snapshots

    /// One snapshot hop's answer: the page one node per line (`lines` nil
    /// when the page is unchanged since the `_since` hash), or why there is
    /// none.
    struct PageSnapshot {
        let lines: [Substring]?
        let lineCount: Int
        let truncated: Bool
        let url: String
        let title: String
        let documentId: JSONValue?
        let hash: String

        /// Parse the extension's snapshot result; nil when malformed.
        init?(_ result: JSONValue) {
            guard case let .object(obj) = result,
                  case let .string(hash)? = obj["hash"],
                  case let .bool(truncated)? = obj["truncated"],
                  let lineCount = Self.count(obj["lineCount"]) else { return nil }
            if case let .string(text)? = obj["lines"] {
                lines = text.isEmpty ? [] : text.utf8.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false)
                    .map { Substring($0) }
            } else if obj["unchanged"] == .bool(true) {
                lines = nil
            } else {
                return nil
            }
            if case let .string(url)? = obj["url"] { self.url = url } else { self.url = "" }
            if case let .string(title)? = obj["title"] { self.title = title } else { self.title = "" }
            self.lineCount = lineCount
            self.truncated = truncated
            self.documentId = obj["documentId"]
            self.hash = hash
        }

        private static func count(_ value: JSONValue?) -> Int? {
            switch value {
            case .int(let n)? where n >= 0: return Int(n)
            case .double(let n)? where n >= 0 && n == n.rounded() && n < 9e15: return Int(n)
            default: return nil
            }
        }
    }

    /// What one snapshot hop gave.
    enum SnapshotOutcome {
        case taken(PageSnapshot)
        /// The hop failed; the error code (`tab_not_found`, `mailbox_timeout`, …).
        case failed(String)
    }

    /// One snapshot hop: `read_page` with `_snapshot: true` (and `_since`),
    /// waiting at most `snapshotTimeout`. Every failure is an outcome, never
    /// an error, except cancellation.
    func takeSnapshot(tabId: Int64, since: String?) async throws -> SnapshotOutcome {
        var hop: [String: JSONValue] = ["tabId": .int(tabId), "_snapshot": .bool(true)]
        if let since { hop["_since"] = .string(since) }
        do {
            let result = try await dispatchViaSafari(name: "read_page", params: .object(hop), timeout: Self.snapshotTimeout)
            guard let snapshot = PageSnapshot(result) else {
                pageDiffLogger.warning("snapshot of tab \(tabId): malformed result")
                return .failed(MailboxErrorCode.internalError.rawValue)
            }
            return .taken(snapshot)
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as DispatchError {
            pageDiffLogger.info("snapshot of tab \(tabId) failed: \(error.code.rawValue, privacy: .public)")
            return .failed(error.code.rawValue)
        } catch {
            return .failed(MailboxErrorCode.internalError.rawValue)
        }
    }

    // MARK: - Orchestration

    /// What `pageDiff` says, before it is fitted into the reply
    /// (`attachPageDiff`).
    struct PageDiffReport: Equatable {
        let text: String
        /// Lines removed plus lines added, over every tab.
        let changed: Int
        /// Lines compared (before plus after), over every tab.
        let lines: Int
        /// True when the text holds hunks (so it may be too big to send);
        /// false for `(no changes)` and skip notes, which are short.
        let hasDiff: Bool
    }

    /// Run `action` between snapshots of `tabs` and return its result with
    /// the page diff (nil when no diff applies: diffs are off, or `tabs` is
    /// empty). Per tab: a "before" hop, then (after the action, and once
    /// for all tabs) the 400 ms settle (`settleSleep`), then an "after" hop
    /// with `_since` set to the "before" hash; no "after" hop for a tab whose
    /// "before" failed. An action error is thrown unchanged, with no "after"
    /// hop; cancellation is thrown wherever it lands.
    ///
    /// `isBatch`: a tab whose "before" hop found no such tab (one created
    /// inside the batch) is left out of the diff instead of reported.
    func runWithPageDiff(tool: String, tabs: [Int64], isBatch: Bool,
                         action: () async throws -> JSONValue) async throws -> (JSONValue, PageDiffReport?) {
        guard pageDiffEnabled, !tabs.isEmpty else { return (try await action(), nil) }
        var clock = PhaseClock()
        var before: [(tabId: Int64, outcome: SnapshotOutcome)] = []
        for tabId in tabs {
            before.append((tabId, try await takeSnapshot(tabId: tabId, since: nil)))
        }
        let beforeMs = clock.lap()
        let result = try await action()
        let actionMs = clock.lap()
        var after: [Int64: SnapshotOutcome] = [:]
        var settleMs = 0.0
        let taken = before.compactMap { entry -> (Int64, PageSnapshot)? in
            if case let .taken(snapshot) = entry.outcome { return (entry.tabId, snapshot) }
            return nil
        }
        if !taken.isEmpty {
            try await settleSleep(Self.settleNanoseconds)
            settleMs = clock.lap()
            for (tabId, snapshot) in taken {
                after[tabId] = try await takeSnapshot(tabId: tabId, since: snapshot.hash)
            }
        }
        let afterMs = clock.lap()
        let report = Self.pageDiffReport(before: before, after: after, isBatch: isBatch)
        let diffMs = clock.lap()
        pageDiffLogger.info("""
            \(tool, privacy: .public) tabs=\(tabs.count) before=\(beforeMs, format: .fixed(precision: 1))ms \
            action=\(actionMs, format: .fixed(precision: 1))ms settle=\(settleMs, format: .fixed(precision: 1))ms \
            after=\(afterMs, format: .fixed(precision: 1))ms diff=\(diffMs, format: .fixed(precision: 1))ms \
            changed=\(report?.changed ?? 0) lines=\(report?.lines ?? 0)
            """)
        return (result, report)
    }

    /// Elapsed time between phases, from the monotonic clock.
    private struct PhaseClock {
        private var last = DispatchTime.now().uptimeNanoseconds

        /// Milliseconds since the previous lap (or the start).
        mutating func lap() -> Double {
            let now = DispatchTime.now().uptimeNanoseconds
            defer { last = now }
            return Double(now - last) / 1_000_000
        }
    }

    /// One tab's part of the diff.
    private struct TabSection {
        let tabId: Int64
        let text: String
        var changed = 0
        var lines = 0
        var hasDiff = false
    }

    /// The diff of every tab: one section, or one `tab <id>:` section per
    /// tab when there are several. Nil when no tab is reported.
    static func pageDiffReport(before: [(tabId: Int64, outcome: SnapshotOutcome)], after: [Int64: SnapshotOutcome],
                               isBatch: Bool) -> PageDiffReport? {
        let sections: [TabSection] = before.compactMap { tabId, outcome in
            switch outcome {
            case .failed(let code) where isBatch && code == MailboxErrorCode.tabNotFound.rawValue:
                return nil
            case .failed(let code):
                return TabSection(tabId: tabId, text: PageDiff.skipped("could not read the page before the action (\(code))"))
            case .taken(let snapshot):
                guard let outcome = after[tabId] else { return nil }
                return section(tabId: tabId, before: snapshot, after: outcome)
            }
        }
        guard !sections.isEmpty else { return nil }
        let text = sections.count == 1 ? sections[0].text
            : sections.map { "tab \($0.tabId):\n\($0.text)" }.joined(separator: "\n")
        return PageDiffReport(text: text, changed: sections.reduce(0) { $0 + $1.changed },
                              lines: sections.reduce(0) { $0 + $1.lines }, hasDiff: sections.contains { $0.hasDiff })
    }

    /// One tab's section from its two snapshots. When a snapshot was cut,
    /// both are compared only up to the shorter cut (the truncation note
    /// says where).
    private static func section(tabId: Int64, before: PageSnapshot, after outcome: SnapshotOutcome) -> TabSection {
        let after: PageSnapshot
        switch outcome {
        case .failed(let code) where code == MailboxErrorCode.tabNotFound.rawValue:
            return TabSection(tabId: tabId, text: PageDiff.skipped("the tab was closed"))
        case .failed(let code):
            return TabSection(tabId: tabId, text: PageDiff.skipped("could not read the page after the action (\(code))"))
        case .taken(let snapshot):
            after = snapshot
        }
        guard after.documentId == before.documentId else {
            return TabSection(tabId: tabId, text: PageDiff.skipped(
                "the action loaded a new page: \(boundedNoteText(after.url)) — \(boundedNoteText(after.title))"))
        }
        let truncatedAt = [before, after].filter(\.truncated).map(\.lineCount).min()
        guard let beforeLines = before.lines, let afterLines = after.lines else {
            return TabSection(tabId: tabId, text: PageDiff.unchanged(truncatedAt: truncatedAt))
        }
        let compared = PageDiff.compare(before: Array(beforeLines.prefix(truncatedAt ?? .max)),
                                        after: Array(afterLines.prefix(truncatedAt ?? .max)))
        guard compared.changed > 0 else {
            return TabSection(tabId: tabId, text: PageDiff.unchanged(truncatedAt: truncatedAt))
        }
        let header = PageDiff.header(percent: PageDiff.percent(changed: compared.changed, lines: compared.lines),
                                     truncatedAt: truncatedAt)
        return TabSection(tabId: tabId, text: header + "\n" + compared.hunks, changed: compared.changed,
                          lines: compared.lines, hasDiff: true)
    }

    /// A page's URL or title in a skip note: at most
    /// `retainedStringMaxBytes` bytes, `…` marking a cut.
    private static func boundedNoteText(_ text: String) -> String {
        let (kept, cut) = prefix(text, maxUnits: retainedStringMaxBytes, utf16: false)
        return cut ? kept + "…" : kept
    }

    // MARK: - Fitting the diff into the reply

    /// The bytes the `pageDiff` key adds to a result's JSON (`,"pageDiff":`).
    static let pageDiffKeyBytes = ",\"pageDiff\":".utf8.count

    /// Put the diff into the processed `result` (an object; anything else is
    /// returned unchanged), after the result itself was fitted: as
    /// `pageDiff` when it fits what is left of the reply's text `budget` (and,
    /// for a batch, keeps the reply under `batchReplyCeiling`). A diff that
    /// does not fit is saved as `.txt` through `pageReadStore` in this call's
    /// scope; `pageDiff` is then its one-line summary, with `pageDiffPath` and
    /// `pageDiffBytes`. Skip notes and `(no changes)` are short and always
    /// sent. A diff that cannot be saved becomes a skip note naming why.
    func attachPageDiff(_ report: PageDiffReport?, to result: JSONValue, toolName: String,
                        scope: SavedOutputStore.CallScope, budget: inout InlineTextBudget) -> JSONValue {
        guard let report, case var .object(fields) = result else { return result }
        fields["pageDiff"] = .string(report.text)
        let cost = MCPServer.jsonData(.string(report.text)).count + Self.pageDiffKeyBytes
        guard report.hasDiff else {
            budget.charge(cost)
            return .object(fields)
        }
        if budget.admit(cost), toolName != Self.batchToolName
            || MCPServer.replyTextBytes(toolName: toolName, result: .object(fields)) <= batchReplyCeiling {
            return .object(fields)
        }
        let data = Data(report.text.utf8)
        do {
            let url = try pageReadStore.save(data, stem: "pageDiff-\(pageReadStore.nowMilliseconds)", ext: "txt",
                                             session: mcpUuid, scope: scope)
            fields["pageDiff"] = .string(PageDiff.savedSummary(
                percent: PageDiff.percent(changed: report.changed, lines: report.lines), bytes: data.count))
            fields["pageDiffPath"] = .string(url.path)
            fields["pageDiffBytes"] = .int(Int64(data.count))
        } catch {
            let reason = (error as? SavedOutputStore.SaveError)?.message ?? String(describing: error)
            pageDiffLogger.error("page diff not saved: \(reason, privacy: .public)")
            fields["pageDiff"] = .string(PageDiff.skipped(
                "the diff (\(PageDiff.grouped(data.count)) bytes) is over the reply-text limit and could not be saved: \(reason)"))
        }
        budget.charge(MCPServer.jsonData(fields["pageDiff"] ?? .null).count + Self.pageDiffKeyBytes)
        return .object(fields)
    }
}
