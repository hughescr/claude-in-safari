import Foundation
import os.log

private let pageDiffLogger = Logger(subsystem: "com.rungie.claude-in-safari", category: "PageDiff")

/// `pageDiff`: after every tool call that acts on a page, the reply carries a
/// line diff of the page tree right before vs right after the call (see
/// `docs/PROTOCOL.md` "Result data: page diff").
///
/// `ToolDispatcher.call` runs the action through `runWithPageDiff`, around
/// `dispatchTool` (a single call) or `runBatch` (`browser_batch`), so native
/// CGEvent actions and extension actions are covered identically. Each
/// snapshot is one extension hop: `read_page` with the internal `_snapshot`
/// sentinel (and `_since: <hash>` on the "after" hop), which returns the whole
/// page one node per line. The "after" hop is sent as soon as the action
/// returns: there is no wait, and every call takes its own two snapshots
/// (nothing is carried over from an earlier call). The diff itself is
/// `PageDiff`; fitting it into the reply is `attachPageDiff`, called by
/// `postProcess` after the result itself is fitted.
///
/// The extra never turns a successful action into a failure: a snapshot that
/// fails is reported in `pageDiff` as a skipped diff. Only an action error or
/// cancellation fails the call, as it would without the diff.
///
/// The same hops carry the console and request activity of the tab
/// (`PageActivity.swift`).
extension ToolDispatcher {

    // MARK: - Which calls act on a page

    /// The `computer` actions that act on a page (no screenshot or zoom).
    static let pageDiffComputerActions: Set<String> = [
        "left_click", "right_click", "double_click", "triple_click", "left_click_drag",
        "hover", "scroll", "scroll_to", "type", "key", "wait"
    ]

    /// The other tools that act on a page.
    static let pageDiffTools: Set<String> = [
        "form_input", "javascript_tool", "resize_window"
    ]

    /// How long one snapshot hop waits for the extension's response: 8 s.
    /// Mirrored by `SNAPSHOT_TURN_BUDGET_MS` in `src/extension/dom/handlers.ts`.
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
        return integerTabId(obj)
    }

    /// The params' `tabId` when it is an integer; otherwise nil.
    private static func integerTabId(_ obj: [String: JSONValue]) -> Int64? {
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

    /// The tab a `navigate` call loads (an integer `tabId`); otherwise nil.
    /// It gets the activity report (`PageActivity.swift`) but no diff.
    static func navigateTabId(tool: String, params: JSONValue) -> Int64? {
        guard tool == "navigate", case let .object(obj) = params else { return nil }
        return integerTabId(obj)
    }

    /// The distinct tabs a batch's `navigate` steps load, in first-seen
    /// order, leaving out `acting` (those already get a diff hop).
    static func navigateTabIds(in actions: [BatchAction], excluding acting: [Int64]) -> [Int64] {
        var seen = Set(acting)
        return actions.compactMap { navigateTabId(tool: $0.name, params: $0.input) }.filter { seen.insert($0).inserted }
    }

    // MARK: - Snapshots

    /// One snapshot hop's answer: the page one node per line (`lines` nil
    /// when the page is unchanged since the `_since` hash), or why there is
    /// none.
    struct PageSnapshot {
        let lines: [Substring]?
        let lineCount: Int
        let truncated: Bool
        /// The walked document's URL and title.
        let url: String
        let title: String
        let documentId: JSONValue?
        let hash: String
        /// The tab was loading when it was read, right after the walk (its `status`).
        let loading: Bool
        /// The tab's own URL (`tabs.get`, read right after the walk); `""`
        /// when the tab reports none at that moment (Safari omits `tab.url`
        /// for a new tab, and for a site the extension has no access to).
        let tabUrl: String

        /// The tab reports a URL, and it is not the walked document's.
        var tabUrlDiffers: Bool { !tabUrl.isEmpty && tabUrl != url }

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
            url = Self.string(obj["url"])
            title = Self.string(obj["title"])
            tabUrl = Self.string(obj["tabUrl"])
            loading = obj["loading"] == .bool(true)
            self.lineCount = lineCount
            self.truncated = truncated
            self.documentId = obj["documentId"]
            self.hash = hash
        }

        private static func string(_ value: JSONValue?) -> String {
            if case let .string(text)? = value { return text }
            return ""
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
        /// The tab reports no URL (a new tab, a start page, or a real page of
        /// a site the extension has no access to: Safari omits `tab.url`
        /// without website access), so the extension refused the hop before
        /// injecting anything (`invalid_state`, `data.reason` `noPageReason`).
        case noPage
        /// The hop failed; the error code (`tab_not_found`, `mailbox_timeout`, …).
        case failed(String)
    }

    /// `data.reason` of the extension's refusal of a snapshot hop on a tab
    /// with no page. Mirrored by `NO_PAGE_REASON` in `src/extension/dom/handlers.ts`.
    static let noPageReason = "no_page"

    /// Whether `error` is the extension's no-page refusal of a snapshot hop,
    /// decided on its code and `data.reason`, never on its message.
    static func isNoPageRefusal(_ error: DispatchError) -> Bool {
        guard error.code == .invalidState, case let .object(data)? = error.data else { return false }
        return data["reason"] == .string(noPageReason)
    }

    /// One snapshot hop: `read_page` with `_snapshot: true` (and `_since`,
    /// and `_activitySince` when the "before" hop returned a cursor), waiting
    /// at most `snapshotTimeout` for the response. Every failure is an
    /// outcome, never an error, except cancellation. The hop's activity
    /// (`HopActivity`) comes from its result, or from its error's `data`.
    func takeSnapshot(tabId: Int64, since: String?,
                      activitySince: JSONValue? = nil) async throws -> (SnapshotOutcome, HopActivity) {
        var hop: [String: JSONValue] = ["tabId": .int(tabId), "_snapshot": .bool(true)]
        if let since { hop["_since"] = .string(since) }
        if let activitySince { hop["_activitySince"] = activitySince }
        do {
            let result = try await dispatchViaSafari(name: "read_page", params: .object(hop), timeout: Self.snapshotTimeout)
            guard let snapshot = PageSnapshot(result) else {
                pageDiffLogger.warning("snapshot of tab \(tabId): malformed result")
                return (.failed(MailboxErrorCode.internalError.rawValue), HopActivity(result))
            }
            return (.taken(snapshot), HopActivity(result))
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as DispatchError {
            if Self.isNoPageRefusal(error) {
                pageDiffLogger.info("snapshot of tab \(tabId): the tab reports no URL")
                return (.noPage, HopActivity(error: error))
            }
            pageDiffLogger.info("snapshot of tab \(tabId) failed: \(error.code.rawValue, privacy: .public)")
            return (.failed(error.code.rawValue), HopActivity(error: error))
        } catch {
            return (.failed(MailboxErrorCode.internalError.rawValue), HopActivity())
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
    }

    /// `pageDiff` when Safari is not running: taking the "before" snapshot
    /// would have to launch it first.
    static let safariNotRunningNote = PageDiff.skipped("Safari was not running, so the page was not read")

    /// Run `action` between snapshots of `tabs` and return its result with
    /// the page diff (nil when no diff applies: diffs are off, or `tabs` is
    /// empty) and the activity report (`PageActivity.swift`; nil when there
    /// is nothing to report). Per tab: a "before" hop right before the
    /// action, then right after it returns an "after" hop with `_since` set
    /// to the "before" hash and `_activitySince` to its cursor; no "after"
    /// snapshot hop for a tab whose "before" failed. `activityTabs` (tabs a
    /// `navigate` loads, not in `tabs`) get a cursor-only hop before and
    /// after instead, and so does a tab of `tabs` whose "before" snapshot
    /// failed but returned a cursor. When a request would first have to
    /// launch Safari (`wouldColdLaunchSafari`), no hop is sent and `pageDiff`
    /// says so. An action error is thrown with no "after" snapshot and no
    /// diff, but with the activity report of the tabs that have a cursor in
    /// its `data` (`errorWithActivity`); cancellation is thrown wherever it
    /// lands.
    ///
    /// `isBatch`: a tab whose "before" hop found no such tab (one created
    /// inside the batch) is left out of the diff instead of reported, and the
    /// activity report is grouped by tab however many tabs it has.
    func runWithPageDiff(tool: String, tabs: [Int64], activityTabs: [Int64] = [], isBatch: Bool,
                         action: () async throws -> JSONValue) async throws -> (JSONValue, PageDiffReport?, PageActivity?) {
        guard pageDiffEnabled, !(tabs.isEmpty && activityTabs.isEmpty) else { return (try await action(), nil, nil) }
        guard !wouldColdLaunchSafari else {
            let note = tabs.isEmpty ? nil : PageDiffReport(text: Self.safariNotRunningNote, changed: 0, lines: 0)
            return (try await action(), note, nil)
        }
        var clock = PhaseClock()
        var before: [(tabId: Int64, outcome: SnapshotOutcome)] = []
        var cursors: [(tabId: Int64, cursor: JSONValue)] = []
        for tabId in tabs {
            let (outcome, activity) = try await takeSnapshot(tabId: tabId, since: nil)
            before.append((tabId, outcome))
            if let cursor = activity.cursor { cursors.append((tabId, cursor)) }
        }
        for tabId in activityTabs {
            if let cursor = try await takeActivity(tabId: tabId, since: nil).cursor { cursors.append((tabId, cursor)) }
        }
        let beforeMs = clock.lap()
        let result: JSONValue
        do {
            result = try await action()
        } catch let error as DispatchError {
            throw try await errorWithActivity(error, cursors: cursors, isBatch: isBatch)
        }
        let actionMs = clock.lap()
        let (after, hops) = try await takeAfterHops(before: before, cursors: cursors)
        let afterMs = clock.lap()
        let report = Self.pageDiffReport(before: before, after: after, isBatch: isBatch)
        let activity = Self.pageActivity(tabs: cursors.map(\.tabId), hops: hops, grouped: isBatch)
        let diffMs = clock.lap()
        pageDiffLogger.info("""
            \(tool, privacy: .public) tabs=\(tabs.count)+\(activityTabs.count) before=\(beforeMs, format: .fixed(precision: 1))ms \
            action=\(actionMs, format: .fixed(precision: 1))ms after=\(afterMs, format: .fixed(precision: 1))ms \
            diff=\(diffMs, format: .fixed(precision: 1))ms changed=\(report?.changed ?? 0) lines=\(report?.lines ?? 0) \
            activityTabs=\(activity?.tabs.count ?? 0)
            """)
        return (result, report, activity)
    }

    /// How long, in all, the diagnostic hops after a failed action may take:
    /// 3 s, over every tab. They are sent with `mayLaunch: false` (once,
    /// never launching Safari, no retry), each waits at most this long for
    /// its response, and whatever is still running when it has passed is
    /// abandoned (no report).
    static let failureActivityDeadline: TimeInterval = 3

    /// Whether the action's `error` says Safari or the channel to it is gone
    /// or stuck (`browser_unavailable`, `mailbox_timeout`): then no
    /// diagnostic hop is sent, since it could only wait for the same failure.
    static func isTransportFailure(_ error: DispatchError) -> Bool {
        error.code == .browserUnavailable || error.code == .mailboxTimeout
    }

    /// `error` (the action's) with the activity report of the tabs that have
    /// a cursor in its `data`, under the same field names a result uses: a
    /// cursor-only hop per tab (`takeActivity`, no tree walk; `mayLaunch:
    /// false`), all of them within `failureActivityDeadline`, reported for
    /// the interval up to now. No hop is sent after a transport failure
    /// (`isTransportFailure`). The report is fitted to what is left of
    /// `maxErrorTextBytes` after the error's own data, the size
    /// `boundedErrorData` allows, so the bound never turns it into text. A
    /// hop that fails or runs out of time gives no report; the original
    /// error, with its code, message and `requires`, is always the one
    /// thrown, whatever happens here, except for cancellation, which
    /// propagates.
    private func errorWithActivity(_ error: DispatchError, cursors: [(tabId: Int64, cursor: JSONValue)],
                                   isBatch: Bool) async throws -> DispatchError {
        guard !cursors.isEmpty, !Self.isTransportFailure(error),
              let hops = try await failureActivityHops(cursors) else { return error }
        guard let activity = Self.pageActivity(tabs: cursors.map(\.tabId), hops: hops, grouped: isBatch) else { return error }
        let ownBytes = error.data.map { MCPServer.jsonData($0).count } ?? "{}".utf8.count
        let room = min(activityByteLimit, Self.maxErrorTextBytes - ownBytes)
        return error.addingActivity(activity.fitted(limit: room))
    }

    /// The cursor-only hops of `errorWithActivity`, raced against
    /// `failureActivityDeadline` on `failureActivitySleep`: their answers,
    /// or nil when the deadline came first (the hops are then cancelled).
    /// Cancellation of the call propagates.
    private func failureActivityHops(_ cursors: [(tabId: Int64, cursor: JSONValue)]) async throws -> [Int64: HopActivity]? {
        let deadline = Self.failureActivityDeadline
        let sleep = failureActivitySleep
        return try await withThrowingTaskGroup(of: [Int64: HopActivity]?.self) { group in
            group.addTask {
                var hops: [Int64: HopActivity] = [:]
                for (tabId, cursor) in cursors {
                    hops[tabId] = try await self.takeActivity(tabId: tabId, since: cursor, timeout: deadline, mayLaunch: false)
                }
                return hops
            }
            group.addTask {
                try await sleep(UInt64(deadline * 1_000_000_000))
                try Task.checkCancellation()
                return nil
            }
            defer { group.cancelAll() }
            guard let first = try await group.next() else { return nil }
            if first == nil { pageDiffLogger.info("activity hops after a failed action ran out of time") }
            return first
        }
    }

    /// The "after" hops: a snapshot hop (carrying `_activitySince`) for each
    /// tab whose "before" snapshot was taken, then a cursor-only hop for each
    /// other tab that has a cursor.
    private func takeAfterHops(before: [(tabId: Int64, outcome: SnapshotOutcome)],
                               cursors: [(tabId: Int64, cursor: JSONValue)])
        async throws -> ([Int64: SnapshotOutcome], [Int64: HopActivity]) {
        let cursorOf = Dictionary(cursors, uniquingKeysWith: { first, _ in first })
        var after: [Int64: SnapshotOutcome] = [:]
        var hops: [Int64: HopActivity] = [:]
        for entry in before {
            if case let .taken(snapshot) = entry.outcome {
                let (outcome, activity) = try await takeSnapshot(
                    tabId: entry.tabId, since: snapshot.hash, activitySince: cursorOf[entry.tabId])
                after[entry.tabId] = outcome
                hops[entry.tabId] = activity
            }
        }
        for (tabId, cursor) in cursors where hops[tabId] == nil {
            hops[tabId] = try await takeActivity(tabId: tabId, since: cursor)
        }
        return (after, hops)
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
    }

    /// The diff of every tab: one section, or one `tab <id>:` section per
    /// tab when there are several. Nil when no tab is reported.
    static func pageDiffReport(before: [(tabId: Int64, outcome: SnapshotOutcome)], after: [Int64: SnapshotOutcome],
                               isBatch: Bool) -> PageDiffReport? {
        let sections: [TabSection] = before.compactMap { tabId, outcome in
            switch outcome {
            case .failed(let code) where isBatch && code == MailboxErrorCode.tabNotFound.rawValue:
                return nil
            case .noPage:
                return TabSection(tabId: tabId, text: PageDiff.skipped("the tab reports no URL (a new tab, or a site the extension has no access to)"))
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
                              lines: sections.reduce(0) { $0 + $1.lines })
    }

    /// The skip note when the two snapshots are not of one page, or nil:
    /// the document was replaced (its id changed), or a navigation is under
    /// way: the tab started loading during the action, or the tab's URL
    /// stopped matching the URL of the document read (it differs "after"
    /// but did not "before"; a page whose tab URL and document URL already
    /// differed before the action, e.g. because Safari writes the two
    /// differently, is diffed as usual).
    private static func pageChangeNote(before: PageSnapshot, after: PageSnapshot) -> String? {
        guard after.documentId == before.documentId else {
            return PageDiff.skipped(
                "the action loaded a new page: \(boundedNoteText(after.url)) — \(boundedNoteText(after.title))")
        }
        let startedLoading = after.loading && !before.loading
        let headingElsewhere = after.tabUrlDiffers && !before.tabUrlDiffers
        guard startedLoading || headingElsewhere else { return nil }
        let target = after.tabUrl.isEmpty ? after.url : after.tabUrl
        return PageDiff.skipped("the action started loading a new page: \(boundedNoteText(target))")
    }

    /// One tab's section from its two snapshots. When a snapshot was cut,
    /// both are compared only up to the shorter cut (the truncation note
    /// says where).
    private static func section(tabId: Int64, before: PageSnapshot, after outcome: SnapshotOutcome) -> TabSection {
        let after: PageSnapshot
        switch outcome {
        case .failed(let code) where code == MailboxErrorCode.tabNotFound.rawValue:
            return TabSection(tabId: tabId, text: PageDiff.skipped("the tab was closed"))
        case .noPage:
            return TabSection(tabId: tabId, text: PageDiff.skipped("the tab reports no URL after the action (a new tab, or a site the extension has no access to)"))
        case .failed(let code):
            return TabSection(tabId: tabId, text: PageDiff.skipped("could not read the page after the action (\(code))"))
        case .taken(let snapshot):
            after = snapshot
        }
        if let note = pageChangeNote(before: before, after: after) {
            return TabSection(tabId: tabId, text: note)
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
        let header = PageDiff.header(changed: compared.changed, lines: compared.lines, truncatedAt: truncatedAt)
        return TabSection(tabId: tabId, text: header + "\n" + compared.hunks, changed: compared.changed,
                          lines: compared.lines)
    }

    /// A page's URL or title in a skip note: at most
    /// `retainedStringMaxBytes` bytes, `…` marking a cut.
    private static func boundedNoteText(_ text: String) -> String {
        let (kept, cut) = prefix(text, maxUnits: retainedStringMaxBytes, utf16: false)
        return cut ? kept + "…" : kept
    }

    // MARK: - Fitting the diff into the reply

    /// The bytes `key` adds to a result's JSON as one more field (`,"key":`).
    private static func fieldKeyBytes(_ key: String) -> Int {
        ",\"\(key)\":".utf8.count
    }

    /// The text bytes `fields` add to a result.
    static func fieldBytes(_ fields: [String: JSONValue]) -> Int {
        fields.reduce(0) { $0 + fieldKeyBytes($1.key) + MCPServer.jsonData($1.value).count }
    }

    /// The fields a saved diff of `report` (`bytes` UTF-8 bytes) puts in the
    /// result: the one-line summary, `pageDiffPath` and `pageDiffBytes`.
    private static func savedDiffFields(_ report: PageDiffReport, path: String, bytes: Int) -> [String: JSONValue] {
        [
            "pageDiff": .string(PageDiff.savedSummary(changed: report.changed, lines: report.lines, bytes: bytes)),
            "pageDiffPath": .string(path),
            "pageDiffBytes": .int(Int64(bytes))
        ]
    }

    /// What `report` costs in the reply's text in its two forms: inline
    /// (`pageDiff` as is) and saved (the fields a saved copy adds, with a
    /// worst-case path).
    private func pageDiffCosts(_ report: PageDiffReport) -> (inline: Int, standIn: Int) {
        let inline = Self.fieldBytes(["pageDiff": .string(report.text)])
        let standIn = Self.fieldBytes(Self.savedDiffFields(
            report, path: worstCaseSavePath(label: "pageDiff", store: pageDiffStore), bytes: report.text.utf8.count))
        return (inline, standIn)
    }

    /// The text bytes to reserve for `report` before the result is fitted:
    /// the cheaper of its two forms (`pageDiffCosts`), so that once the
    /// reservation is given back `attachPageDiff` always has room for one of
    /// them. 0 with no report.
    func pageDiffReserve(_ report: PageDiffReport?) -> Int {
        guard let report else { return 0 }
        let costs = pageDiffCosts(report)
        return min(costs.inline, costs.standIn)
    }

    /// Put the diff into the processed `result` (an object; anything else is
    /// returned unchanged), after the result itself was fitted and the diff's
    /// reservation (`pageDiffReserve`) given back to `budget`. Every form
    /// (hunks, `(no changes)`, a skip note, several tabs' sections) is treated
    /// alike: sent as `pageDiff` when it fits what is left of the reply's text
    /// `budget` (and, for a batch, keeps the reply within `batchReplyCeiling`),
    /// or when it is no larger than a saved copy's fields (saving it would
    /// save nothing; the reservation was then this form, so it fits the
    /// budget, and a batch over the ceiling is saved whole anyway); else
    /// saved as `.txt` through `pageDiffStore` in this call's scope, and
    /// `pageDiff` is its one-line summary with `pageDiffPath` and
    /// `pageDiffBytes`, which fit what is left because the reservation was
    /// their worst case. A diff that cannot be saved becomes a skip note
    /// naming why, its reason cut to what is left (dropped when even the note
    /// alone does not fit). Whatever is sent is charged to `budget`.
    func attachPageDiff(_ report: PageDiffReport?, to result: JSONValue, toolName: String,
                        scope: SavedOutputStore.CallScope, budget: inout InlineTextBudget) -> JSONValue {
        guard let report, case var .object(fields) = result else { return result }
        let costs = pageDiffCosts(report)
        var candidate = fields
        candidate["pageDiff"] = .string(report.text)
        let fitsBudget = costs.inline <= budget.room
        let fitsReply = toolName != Self.batchToolName
            || MCPServer.replyTextBytes(toolName: toolName, result: .object(candidate)) <= batchReplyCeiling
        if (fitsBudget && fitsReply) || costs.inline <= costs.standIn {
            budget.charge(costs.inline)
            return .object(candidate)
        }
        let bytes = report.text.utf8.count
        let added: [String: JSONValue]
        do {
            let url = try pageDiffStore.save(Data(report.text.utf8), stem: "pageDiff-\(pageDiffStore.nowMilliseconds)",
                                             ext: "txt", session: mcpUuid, scope: scope)
            added = Self.savedDiffFields(report, path: url.path, bytes: bytes)
        } catch {
            let reason = (error as? SavedOutputStore.SaveError)?.message ?? String(describing: error)
            pageDiffLogger.error("page diff not saved: \(reason, privacy: .public)")
            added = ["pageDiff": .string(Self.unsavedDiffNote(bytes: bytes, reason: reason, room: budget.room))]
        }
        budget.charge(Self.fieldBytes(added))
        fields.merge(added) { $1 }
        return .object(fields)
    }

    /// The skip note of a diff of `bytes` bytes that could not be saved, its
    /// `reason` cut on a character boundary (`…` marking a cut) so that the
    /// `pageDiff` field costs at most `room`; without the reason when even
    /// the note alone does not fit.
    private static func unsavedDiffNote(bytes: Int, reason: String, room: Int) -> String {
        func note(_ why: String) -> String {
            PageDiff.skipped("the diff (\(PageDiff.grouped(bytes)) bytes) is over the reply-text limit and could not be saved"
                + (why.isEmpty ? "" : ": \(why)"))
        }
        func cost(_ text: String) -> Int { fieldBytes(["pageDiff": .string(text)]) }
        if cost(note(reason)) <= room { return note(reason) }
        var low = 0, high = reason.count
        while low < high {
            let middle = (low + high + 1) / 2
            if cost(note(String(reason.prefix(middle)) + "…")) <= room { low = middle } else { high = middle - 1 }
        }
        return low == 0 ? note("") : note(String(reason.prefix(low)) + "…")
    }
}
