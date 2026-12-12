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
/// with `_activity: true`, no walk). The extension builds each tab's report
/// (`src/extension/drains/activity.ts`); here it is only grouped by tab and
/// added to the result (`attachPageActivity`).
extension ToolDispatcher {

    /// The result fields an activity report can add.
    static let activityFieldNames = ["consoleMessages", "failedRequests"]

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
    /// `_activitySince` on the "after" hop), waiting at most
    /// `snapshotTimeout`. It reads only the extension's capture buffers, on
    /// a tab with or without a URL. A failure gives nothing; cancellation is
    /// thrown.
    func takeActivity(tabId: Int64, since: JSONValue?) async throws -> HopActivity {
        var hop: [String: JSONValue] = ["tabId": .int(tabId), "_activity": .bool(true)]
        if let since { hop["_activitySince"] = since }
        do {
            return HopActivity(try await dispatchViaSafari(name: "read_page", params: .object(hop), timeout: Self.snapshotTimeout))
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            activityLogger.info("activity hop of tab \(tabId) failed")
            return HopActivity()
        }
    }

    /// The activity of the tabs a call read before acting, in order.
    struct PageActivity: Equatable {
        struct Tab: Equatable {
            let tabId: Int64
            let fields: [String: JSONValue]
        }

        /// The tabs with something to report.
        let tabs: [Tab]
        /// More than one tab was read: each kind is listed per tab.
        let grouped: Bool

        /// The fields added to the result. One tab read: each kind's object
        /// as the extension sent it (`{entries, total?, note?}`). Several:
        /// each kind an array of those objects with `tabId`, one per tab that
        /// has that kind.
        var resultFields: [String: JSONValue] {
            var out: [String: JSONValue] = [:]
            for name in ToolDispatcher.activityFieldNames {
                let perTab: [JSONValue] = tabs.compactMap { tab in
                    guard case var .object(list)? = tab.fields[name] else { return nil }
                    if grouped { list["tabId"] = .int(tab.tabId) }
                    return .object(list)
                }
                if perTab.isEmpty { continue }
                out[name] = grouped ? .array(perTab) : perTab[0]
            }
            return out
        }
    }

    /// The activity of `tabs` (every tab read before the action, in order)
    /// from their "after" hops; nil when no tab has anything to report.
    static func pageActivity(tabs: [Int64], hops: [Int64: HopActivity]) -> PageActivity? {
        let reported = tabs.compactMap { tabId -> PageActivity.Tab? in
            guard let fields = hops[tabId]?.fields, !fields.isEmpty else { return nil }
            return PageActivity.Tab(tabId: tabId, fields: fields)
        }
        return reported.isEmpty ? nil : PageActivity(tabs: reported, grouped: tabs.count > 1)
    }

    /// Put the activity fields into the processed `result` (an object;
    /// anything else is returned unchanged). They are small by construction
    /// (at most ten entries of each kind per tab, each cut short in the
    /// extension), so they are always sent inline, never filed, and charged
    /// to `budget`.
    func attachPageActivity(_ activity: PageActivity?, to result: JSONValue, budget: inout InlineTextBudget) -> JSONValue {
        guard let activity, case var .object(fields) = result else { return result }
        let added = activity.resultFields
        budget.charge(Self.fieldBytes(added))
        fields.merge(added) { $1 }
        return .object(fields)
    }
}
