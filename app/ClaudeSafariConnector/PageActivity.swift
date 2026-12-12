import Foundation
import os.log

private let activityLogger = Logger(subsystem: "com.rungie.claude-in-safari", category: "PageActivity")

/// `consoleMessages` / `failedRequests`: beside `pageDiff`, an acting call
/// (and `navigate`) reports the console warnings and errors, and the failed
/// page requests, the extension recorded for the tab while it ran (see
/// `docs/PROTOCOL.md` "Result data: console and request activity").
///
/// It rides the page-diff hops (`runWithPageDiff`): every snapshot hop
/// returns the extension's `activityCursor` (also in the `data` of a hop that
/// failed, or was refused because the tab reports no URL), and the "after"
/// hop sends it back as `_activitySince` and returns the report. A tab with
/// no "after" snapshot hop (its "before" snapshot was not taken, or the call
/// is a `navigate`) gets a cursor-only hop instead (`takeActivity`: `read_page`
/// with `_activity: true`, no walk); so does every tab of a call whose action
/// failed, whose report then goes in the error's `data`
/// (`DispatchError.addingActivity`). The extension builds each tab's report
/// (`src/extension/drains/activity.ts`); here it is grouped by tab, bounded
/// (`PageActivity.fitted`) and added to the result (`attachPageActivity`).
extension ToolDispatcher {

    /// The result fields an activity report can add.
    static let activityFieldNames = ["consoleMessages", "failedRequests"]

    /// The tool that reads the rest of each kind of entry.
    private static let activityReadTools = [
        "consoleMessages": "read_console_messages",
        "failedRequests": "read_network_requests"
    ]

    /// The most bytes one entry of a report takes in the reply (its JSON as
    /// `MCPServer.jsonData` encodes it, escapes and non-ASCII included): its
    /// text, URL or error is cut on a character boundary, `…` marking a cut.
    /// The extension already cuts each at 300 characters; 600 bytes holds that
    /// for plain text and bounds the rest.
    static let maxActivityEntryBytes = 600

    /// The most bytes one reply's activity fields take, over every tab (the
    /// fields as `fieldBytes` counts them): when the entries do not fit, a
    /// kind of a tab shows fewer of them and says so with `total` and `note`.
    /// 8,000 is 16% of the inline text limit; the batch reply ceiling's margin
    /// is as large, and a batch saved whole keeps the fields in its stand-in.
    static let maxActivityBytes = 8_000

    /// What one hop said of a tab's activity: the cursor it returned and the
    /// report fields it carried (each an object, present only when it has
    /// entries).
    struct HopActivity: Equatable {
        var cursor: JSONValue?
        var fields: [String: JSONValue] = [:]

        init() {}

        /// From a hop's result, or its error's `data`.
        init(_ value: JSONValue?) {
            guard case let .object(obj)? = value else { return }
            if case .string? = obj["activityCursor"] { cursor = obj["activityCursor"] }
            for name in ToolDispatcher.activityFieldNames {
                if case .object? = obj[name] { fields[name] = obj[name] }
            }
        }

        /// From a failed hop: its error's `data`, except for a tab that is
        /// gone (nothing is reported for a closed tab).
        init(error: DispatchError) {
            self.init(error.code == .tabNotFound ? nil : error.data)
        }
    }

    /// The cursor-only hop: `read_page` with `_activity: true` (and
    /// `_activitySince` on the "after" hop), waiting at most `timeout`
    /// (`snapshotTimeout` by default). It reads only the extension's capture
    /// buffers, on a tab with or without a URL. `mayLaunch: false` sends it
    /// at most once and never launches Safari (`dispatchViaSafari`). A
    /// failure gives nothing; cancellation is thrown.
    func takeActivity(tabId: Int64, since: JSONValue?, timeout: TimeInterval = snapshotTimeout,
                      mayLaunch: Bool = true) async throws -> HopActivity {
        var hop: [String: JSONValue] = ["tabId": .int(tabId), "_activity": .bool(true)]
        if let since { hop["_activitySince"] = since }
        do {
            return HopActivity(try await dispatchViaSafari(name: "read_page", params: .object(hop), timeout: timeout,
                                                           mayLaunch: mayLaunch))
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            activityLogger.info("activity hop of tab \(tabId) failed")
            return HopActivity()
        }
    }

    /// One kind of entry of one tab: what the extension reported.
    private struct ActivityGroup {
        let field: String
        let tabId: Int64
        /// Every entry the extension sent, each within `maxActivityEntryBytes`.
        let entries: [JSONValue]
        /// How many it recorded (the extension's `total`, else `entries.count`).
        let total: Int64

        init?(field: String, tab: PageActivity.Tab) {
            guard case let .object(obj)? = tab.fields[field], case let .array(list)? = obj["entries"] else { return nil }
            self.field = field
            tabId = tab.tabId
            entries = list.map { ToolDispatcher.boundedActivityEntry($0) }
            var recorded = Int64(list.count)
            if case let .int(count)? = obj["total"], count > recorded { recorded = count }
            total = recorded
        }

        /// The group showing its first `shown` entries: `total` and `note` say
        /// how many there are when that is not all of them.
        func rendered(shown: Int, grouped: Bool) -> JSONValue {
            var obj: [String: JSONValue] = ["entries": .array(Array(entries.prefix(shown)))]
            if total > Int64(shown) {
                obj["total"] = .int(total)
                let tool = ToolDispatcher.activityReadTools[field] ?? "the read tool"
                obj["note"] = .string(shown == 0 ? "none shown; use \(tool)" : "first \(shown) shown; use \(tool) for the rest")
            }
            if grouped { obj["tabId"] = .int(tabId) }
            return .object(obj)
        }

        /// How many entries the group's cheapest form shows: the fewest whose
        /// rendering costs least (0 unless showing some, which drops the
        /// `total` / `note` pair once all are shown, costs less). `tabId`
        /// costs the same in every form, so it is left out of the comparison.
        var cheapestShown: Int {
            let costs = (0...entries.count).map { MCPServer.jsonData(rendered(shown: $0, grouped: false)).count }
            let least = costs.min() ?? 0
            return costs.firstIndex(of: least) ?? 0
        }
    }

    /// `groups` of one field (every tab in a row) as one summary: no entries,
    /// the tab id of the first, and how many there are over all of them.
    private static func omittedSummary(_ groups: [ActivityGroup], grouped: Bool) -> JSONValue {
        let tool = activityReadTools[groups[0].field] ?? "the read tool"
        let more = groups.count - 1
        var obj: [String: JSONValue] = [
            "entries": .array([]),
            "total": .int(groups.reduce(0) { $0 + $1.total }),
            "note": .string(more == 0 ? "none shown; use \(tool)" : "none shown for this tab and \(more) more; use \(tool) for each")
        ]
        if grouped { obj["tabId"] = .int(groups[0].tabId) }
        return .object(obj)
    }

    /// `entry` (a console or request entry) with its longest strings cut, on
    /// a character boundary and ending in `…`, until its JSON is at most
    /// `maxBytes`; unchanged when it already is.
    static func boundedActivityEntry(_ entry: JSONValue, maxBytes: Int = maxActivityEntryBytes) -> JSONValue {
        guard case var .object(fields) = entry, MCPServer.jsonData(entry).count > maxBytes else { return entry }
        let longestFirst = fields.compactMap { key, value -> (key: String, bytes: Int)? in
            guard case let .string(text) = value else { return nil }
            return (key, text.utf8.count)
        }.sorted { $0.bytes != $1.bytes ? $0.bytes > $1.bytes : $0.key < $1.key }
        for (key, _) in longestFirst {
            guard case let .string(text)? = fields[key] else { continue }
            fields[key] = .string(longestFit(text) { candidate in
                var probe = fields
                probe[key] = .string(candidate)
                return MCPServer.jsonData(.object(probe)).count <= maxBytes
            })
            if MCPServer.jsonData(.object(fields)).count <= maxBytes { break }
        }
        return .object(fields)
    }

    /// The longest leading part of `text`, by characters, that with `…` after
    /// it satisfies `fits` (`…` alone when none does); `text` itself when it
    /// does. `fits` must hold for every shorter cut of one it holds for.
    private static func longestFit(_ text: String, fits: (String) -> Bool) -> String {
        if fits(text) { return text }
        var low = 0, high = text.count
        while low < high {
            let middle = (low + high + 1) / 2
            if fits(String(text.prefix(middle)) + "…") { low = middle } else { high = middle - 1 }
        }
        return String(text.prefix(low)) + "…"
    }

    /// The activity of the tabs a call read before acting, in order.
    struct PageActivity: Equatable {
        struct Tab: Equatable {
            let tabId: Int64
            let fields: [String: JSONValue]
        }

        /// The tabs with something to report.
        let tabs: [Tab]
        /// Each kind is listed per tab (a `browser_batch`); else the one tab's
        /// value is the field.
        let grouped: Bool

        /// The fields added to the result, at most `limit` bytes (`fieldBytes`).
        /// Not grouped (a single call): each kind's object as the extension
        /// sent it (`{entries, total?, note?}`). Grouped (a batch, whatever
        /// the number of tabs): each kind an array of those objects with
        /// `tabId`, one per tab that has that kind. Each entry is cut to
        /// `maxActivityEntryBytes`. The complete report is sent when it fits
        /// `limit`. Otherwise each kind of a tab starts from its cheapest form
        /// (no entries with `total` and `note`, or, when that costs more,
        /// the fewest entries that cost no more, such as a single short entry
        /// that needs neither); then every kind of a tab gets the one entry
        /// of a round it still has, in order, until the next does not fit (so
        /// no tab starves another); a kind that shows fewer than it recorded
        /// says so with `total` and `note`. When even the cheapest forms do
        /// not fit, the last tabs' kinds are replaced by one summary element
        /// per kind (no entries, the first of those tabs' `tabId`, the sum of
        /// their totals). Nothing fits a `limit` too small for that: no
        /// fields.
        func fitted(limit: Int) -> [String: JSONValue] {
            let groups = tabs.flatMap { tab in
                ToolDispatcher.activityFieldNames.compactMap { ActivityGroup(field: $0, tab: tab) }
            }
            func render(_ shown: [Int], kept: Int) -> [String: JSONValue] {
                var out: [String: JSONValue] = [:]
                for name in ToolDispatcher.activityFieldNames {
                    let indices = groups.indices.filter { groups[$0].field == name }
                    var list = indices.filter { $0 < kept }.map { groups[$0].rendered(shown: shown[$0], grouped: grouped) }
                    let omitted = indices.filter { $0 >= kept }.map { groups[$0] }
                    if !omitted.isEmpty { list.append(ToolDispatcher.omittedSummary(omitted, grouped: grouped)) }
                    if !list.isEmpty { out[name] = grouped ? .array(list) : list[0] }
                }
                return out
            }
            let complete = render(groups.map(\.entries.count), kept: groups.count)
            if ToolDispatcher.fieldBytes(complete) <= limit { return complete }
            var shown = groups.map(\.cheapestShown)
            var kept = groups.count
            while kept >= 0, ToolDispatcher.fieldBytes(render(shown, kept: kept)) > limit { kept -= 1 }
            guard kept >= 0 else { return [:] }
            var open = Array(0..<kept)
            while !open.isEmpty {
                open = open.filter { index in
                    guard shown[index] < groups[index].entries.count else { return false }
                    shown[index] += 1
                    guard ToolDispatcher.fieldBytes(render(shown, kept: kept)) <= limit else {
                        shown[index] -= 1
                        return false
                    }
                    return true
                }
            }
            return render(shown, kept: kept)
        }
    }

    /// The activity of `tabs` (every tab read before the action, in order)
    /// from their hops; nil when no tab has anything to report. `grouped`:
    /// the call is a `browser_batch`.
    static func pageActivity(tabs: [Int64], hops: [Int64: HopActivity], grouped: Bool) -> PageActivity? {
        let reported = tabs.compactMap { tabId -> PageActivity.Tab? in
            guard let fields = hops[tabId]?.fields, !fields.isEmpty else { return nil }
            return PageActivity.Tab(tabId: tabId, fields: fields)
        }
        return reported.isEmpty ? nil : PageActivity(tabs: reported, grouped: grouped)
    }

    /// The activity fields of a reply (`PageActivity.fitted` to
    /// `activityByteLimit`), empty when there is no report. The caller
    /// reserves their bytes in the text budget before it fits the result, and
    /// adds them with `attachPageActivity`.
    func activityFields(_ activity: PageActivity?) -> [String: JSONValue] {
        activity?.fitted(limit: activityByteLimit) ?? [:]
    }

    /// Put the activity `fields` (`activityFields`, already charged to the
    /// text budget) into the processed `result` (an object; anything else is
    /// returned unchanged). They are never filed, so a result that was filed
    /// keeps them.
    func attachPageActivity(_ fields: [String: JSONValue], to result: JSONValue) -> JSONValue {
        guard !fields.isEmpty, case var .object(object) = result else { return result }
        object.merge(fields) { $1 }
        return .object(object)
    }
}

extension ToolDispatcher.DispatchError {

    /// This error with the activity `fields` added to its `data`, which must
    /// be an object or absent (any other data is left alone: the error is
    /// returned unchanged); a field the data already has is kept. An error
    /// without a data slot becomes a `toolError` of the same code and
    /// message.
    func addingActivity(_ fields: [String: JSONValue]) -> ToolDispatcher.DispatchError {
        guard !fields.isEmpty else { return self }
        var object: [String: JSONValue] = [:]
        switch data {
        case nil: break
        case .object(let existing)?: object = existing
        default: return self
        }
        object.merge(fields) { existing, _ in existing }
        return .toolError(code, message, requires, .object(object))
    }
}
