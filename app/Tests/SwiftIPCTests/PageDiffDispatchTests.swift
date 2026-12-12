import XCTest
import CoreGraphics
@testable import ClaudeSafariConnector

/// `pageDiff` orchestration in `ToolDispatcher` (`runWithPageDiff`,
/// `attachPageDiff`): which calls take snapshots, in what order, what
/// `pageDiff` says for every outcome, and how it is fitted into the reply.
///
/// A fake extension (`FakeExtension`) answers every `dispatchViaSafari` hop
/// through `dispatchViaSafariOverride`: the `read_page` `_snapshot` hops from
/// a script of page states per tab, every other request with a canned
/// result.
final class PageDiffDispatchTests: XCTestCase {

    override func setUp() {
        super.setUp()
        PermissionsHelper.accessibilityOverride = true
        SafariUIQueries.safariPidOverride = ToolDispatcherTests.stubSafariPid
        SafariUIQueries.safariFrontmostOverride = false
    }

    override func tearDown() {
        PermissionsHelper.accessibilityOverride = nil
        SafariUIQueries.safariPidOverride = nil
        SafariUIQueries.safariFrontmostOverride = nil
        super.tearDown()
    }

    // MARK: - Fake extension

    /// One page state a snapshot hop can report.
    struct Page {
        var lines: [String]
        var documentId: JSONValue = .double(1_700_000_000_000.5)
        var truncated = false
        var url = "https://page.test/"
        var title = "Page"
        var loading = false
        /// The tab's own URL; nil means "the document's URL".
        var tabUrl: String?

        /// The fake's hash: the text itself (the real one is SHA-256 in TS).
        var text: String { lines.joined(separator: "\n") }
    }

    /// A snapshot hop's scripted answer.
    enum Answer {
        case page(Page)
        case error(MailboxErrorCode)
        /// The extension's refusal of a tab that reports no URL:
        /// `invalid_state` with `data.reason` `no_page`.
        case noPage
    }

    /// Answers the dispatcher's hops and records them in order: `snapshot
    /// <tab>` / `snapshot <tab> since` for snapshot hops, `activity <tab>` /
    /// `activity <tab> since` for cursor-only hops (a hop sending
    /// `_activitySince` ends in ` activity` / is the `since` form), the tool
    /// name for everything else.
    final class FakeExtension: @unchecked Sendable {
        private let lock = NSLock()
        private var answers: [Int64: [Answer]]
        private var log: [String] = []
        private var hops = 0
        private var sentCursors: [JSONValue] = []
        /// What every non-snapshot request returns, by tool name.
        var results: [String: JSONValue] = [:]
        /// Tools whose request throws this error.
        var failures: [String: ToolDispatcher.DispatchError] = [:]
        /// When set, every snapshot and cursor-only hop returns an
        /// `activityCursor` (`cursor-<n>`, counting those hops), in its result
        /// or its error's `data`, as the extension does.
        var cursors = false
        /// What a hop with `_activitySince` reports for a tab (the
        /// extension's `consoleMessages` / `failedRequests` objects).
        var activity: [Int64: [String: JSONValue]] = [:]
        /// Tabs the cursor-only hop finds gone.
        var closedTabs: Set<Int64> = []

        init(_ answers: [Int64: [Answer]]) {
            self.answers = answers
        }

        var events: [String] { lock.withLock { log } }

        /// The `_activitySince` of every hop that sent one, in order.
        var activitySinceSent: [JSONValue] { lock.withLock { sentCursors } }

        func handle(_ name: String, _ params: JSONValue) throws -> JSONValue {
            guard case let .object(obj) = params else { return .object([:]) }
            if name == "read_page", obj["_snapshot"] == .bool(true) {
                return try snapshot(obj)
            }
            if name == "read_page", obj["_activity"] == .bool(true) {
                return try activityHop(obj)
            }
            lock.withLock { log.append(name) }
            if let error = failures[name] { throw error }
            return results[name] ?? .object(["ok": .bool(true)])
        }

        /// The activity fields of a hop on `tabId` (nothing unless `cursors`).
        private func activityFields(_ obj: [String: JSONValue], tabId: Int64) -> [String: JSONValue] {
            lock.withLock {
                guard cursors else { return [:] }
                hops += 1
                var out: [String: JSONValue] = ["activityCursor": .string("cursor-\(hops)")]
                if let since = obj["_activitySince"] {
                    sentCursors.append(since)
                    out.merge(activity[tabId] ?? [:]) { $1 }
                }
                return out
            }
        }

        private func activityHop(_ obj: [String: JSONValue]) throws -> JSONValue {
            guard case let .int(tabId)? = obj["tabId"] else { throw ToolDispatcher.DispatchError.internalError("no tabId") }
            lock.withLock { log.append(obj["_activitySince"] == nil ? "activity \(tabId)" : "activity \(tabId) since") }
            if closedTabs.contains(tabId) {
                throw ToolDispatcher.DispatchError.toolError(.tabNotFound, "no tab \(tabId)", nil, .object(["tabId": .int(tabId)]))
            }
            return .object(activityFields(obj, tabId: tabId))
        }

        private func snapshot(_ obj: [String: JSONValue]) throws -> JSONValue {
            guard case let .int(tabId)? = obj["tabId"] else { throw ToolDispatcher.DispatchError.internalError("no tabId") }
            var since: String?
            if case let .string(hash)? = obj["_since"] { since = hash }
            let answer: Answer? = lock.withLock {
                let label = since == nil ? "snapshot \(tabId)" : "snapshot \(tabId) since"
                log.append(obj["_activitySince"] == nil ? label : label + " activity")
                guard var queue = answers[tabId], !queue.isEmpty else { return nil }
                let next = queue.removeFirst()
                answers[tabId] = queue
                return next
            }
            switch answer {
            case nil:
                throw ToolDispatcher.DispatchError.toolError(.tabNotFound, "no tab \(tabId)", nil, nil)
            case .error(let code)?:
                if code == .mailboxTimeout { throw ToolDispatcher.DispatchError.mailboxTimeout("Tool read_page did not respond within 8s") }
                let data = activityFields(obj, tabId: tabId)
                throw ToolDispatcher.DispatchError.toolError(code, "failed", nil, data.isEmpty ? nil : .object(data))
            case .noPage?:
                var data: [String: JSONValue] = ["reason": .string("no_page"), "tabId": .int(tabId)]
                data.merge(activityFields(obj, tabId: tabId)) { $1 }
                throw ToolDispatcher.DispatchError.toolError(
                    .invalidState, "read_page: tab \(tabId) reports no URL, so its page is not read (a new tab, or a site the extension has no access to)", nil,
                    .object(data))
            case .page(let page)?:
                var result: [String: JSONValue] = [
                    "lineCount":  .int(Int64(page.lines.count)),
                    "truncated":  .bool(page.truncated),
                    "url":        .string(page.url),
                    "title":      .string(page.title),
                    "documentId": page.documentId,
                    "hash":       .string(page.text),
                    "loading":    .bool(page.loading),
                    "tabUrl":     .string(page.tabUrl ?? page.url)
                ]
                if since == page.text { result["unchanged"] = .bool(true) } else { result["lines"] = .string(page.text) }
                result.merge(activityFields(obj, tabId: tabId)) { $1 }
                return .object(result)
            }
        }
    }

    private var tmpDir: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("PageDiffTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tmpDir)
        try super.tearDownWithError()
    }

    private func makeDispatcher(_ fake: FakeExtension,
                                input: ToolDispatcherTests.FakeInputBridge? = nil,
                                window: ToolDispatcherTests.FakeWindowBridge? = nil,
                                mailbox: IPCMailbox? = nil) throws -> ToolDispatcher {
        let box = mailbox ?? IPCMailbox(socketURL: tmpDir.appendingPathComponent("t.sock"), timeoutScheduler: { _, _ in })
        let dispatcher = ToolDispatcher(mailbox: box, registry: try ToolRegistry(bundle: .main),
                                        inputBridge: input, windowBridge: window, mcpUuid: "MCPUUID00001")
        dispatcher.dispatchViaSafariOverride = { name, params in try fake.handle(name, params) }
        dispatcher.pageReadStore.directoryOverride = tmpDir.appendingPathComponent("page-reads")
        dispatcher.pageReadStore.nowOverride = Date(timeIntervalSince1970: 1_700_000_000)
        dispatcher.pageDiffStore.directoryOverride = tmpDir.appendingPathComponent("page-diffs")
        dispatcher.pageDiffStore.nowOverride = Date(timeIntervalSince1970: 1_700_000_000)
        dispatcher.failureActivitySleep = Self.untilCancelled
        return dispatcher
    }

    /// A sleep that returns only by throwing when its task is cancelled: the
    /// diagnostic-hop deadline never passes unless a test says so.
    static let untilCancelled: @Sendable (UInt64) async throws -> Void = { _ in
        let stream = AsyncStream<Never> { _ in }
        for await _ in stream {}
        throw CancellationError()
    }

    private let checkbox = [
        #"{"refId":"ref_1","tagName":"BODY","role":"body","name":"","attributes":{}}"#,
        #"  {"refId":"ref_2","tagName":"H1","role":"h1","name":"Form","attributes":{}}"#,
        #"  {"refId":"ref_3","tagName":"INPUT","role":"input","name":"Agree","value":"on","attributes":{"type":"checkbox"},"state":{"checked":false}}"#,
        #"  {"refId":"ref_4","tagName":"BUTTON","role":"button","name":"Submit","attributes":{}}"#
    ]

    private var checked: [String] {
        var lines = checkbox
        lines[2] = #"  {"refId":"ref_3","tagName":"INPUT","role":"input","name":"Agree","value":"on","attributes":{"type":"checkbox"},"state":{"checked":true}}"#
        return lines
    }

    /// The diff of `checkbox` → `checked`: one line replaced of four each.
    private var checkboxDiff: String {
        ["[diff — 25% changed]", "  " + checkbox[0], "  " + checkbox[1], "- " + checkbox[2], "+ " + checked[2],
         "  " + checkbox[3]].joined(separator: "\n")
    }

    private func field(_ result: JSONValue, _ key: String) -> JSONValue? {
        guard case let .object(obj) = result else { return nil }
        return obj[key]
    }

    private func pageDiff(_ result: JSONValue) -> String? {
        guard case let .string(text)? = field(result, "pageDiff") else { return nil }
        return text
    }

    private func formInput(tab: Int64 = 7) -> JSONValue {
        .object(["ref": .string("ref_3"), "value": .bool(true), "tabId": .int(tab)])
    }

    private func formInputStep(tab: Int64) -> JSONValue {
        .object(["name": .string("form_input"), "input": formInput(tab: tab)])
    }

    // MARK: - Order and round trips

    /// before → action → after (with `_since`), one hop each, and no wait.
    func testCallOrder_beforeActionAfter() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.results["form_input"] = .object(["applied": .bool(true)])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input", "snapshot 7 since"])
        XCTAssertEqual(field(result, "applied"), .bool(true))
        XCTAssertEqual(pageDiff(result), """
            [diff — 25% changed]
              {"refId":"ref_1","tagName":"BODY","role":"body","name":"","attributes":{}}
                {"refId":"ref_2","tagName":"H1","role":"h1","name":"Form","attributes":{}}
            -   {"refId":"ref_3","tagName":"INPUT","role":"input","name":"Agree","value":"on","attributes":{"type":"checkbox"},"state":{"checked":false}}
            +   {"refId":"ref_3","tagName":"INPUT","role":"input","name":"Agree","value":"on","attributes":{"type":"checkbox"},"state":{"checked":true}}
                {"refId":"ref_4","tagName":"BUTTON","role":"button","name":"Submit","attributes":{}}
            """)
        XCTAssertEqual(pageDiff(result), checkboxDiff)
        XCTAssertNil(field(result, "pageDiffPath"))
    }

    /// Two calls in a row take four snapshots: nothing is carried over.
    func testEveryCallTakesItsOwnTwoSnapshots() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked)),
                                      .page(Page(lines: checked)), .page(Page(lines: checked))]])
        let dispatcher = try makeDispatcher(fake)
        _ = try await dispatcher.call(name: "form_input", params: formInput())
        let second = try await dispatcher.call(name: "form_input", params: formInput())
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input", "snapshot 7 since",
                                     "snapshot 7", "form_input", "snapshot 7 since"])
        XCTAssertEqual(pageDiff(second), "(no changes when the call returned)")
    }

    /// Every acting tool and `computer` action makes exactly two snapshot hops.
    func testEveryActingCall_makesTwoSnapshotHops() async throws {
        var calls: [(String, [String: JSONValue])] = ToolDispatcher.pageDiffComputerActions.sorted().map {
            ("computer", ["action": .string($0), "tabId": .int(3)])
        }
        calls += [
            ("form_input", ["ref": .string("ref_1"), "value": .string("x"), "tabId": .int(3)]),
            ("javascript_tool", ["action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(3)])
        ]
        for (tool, params) in calls {
            let fake = FakeExtension([3: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
            let result = try await makeDispatcher(fake).call(name: tool, params: .object(params))
            let label = "\(tool) \(params["action"].map { "\($0)" } ?? "")"
            XCTAssertEqual(fake.events.filter { $0.hasPrefix("snapshot") }, ["snapshot 3", "snapshot 3 since"], label)
            XCTAssertEqual(pageDiff(result), "(no changes when the call returned)", label)
        }
    }

    /// `resize_window` (native only) is covered the same way.
    func testResizeWindow_getsADiff() async throws {
        let fake = FakeExtension([3: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.results["computer"] = .object(["windowMatchURL": .string("https://page.test/"), "windowId": .int(1),
                                            "activeTabIdInWindow": .int(3)])
        let window = ToolDispatcherTests.FakeWindowBridge()
        let result = try await makeDispatcher(fake, window: window).call(
            name: "resize_window", params: .object(["width": .int(800), "height": .int(600), "tabId": .int(3)]))
        XCTAssertEqual(fake.events, ["snapshot 3", "computer", "snapshot 3 since"])
        XCTAssertEqual(window.resizeCalls.count, 1)
        XCTAssertEqual(pageDiff(result), checkboxDiff)
    }

    /// Calls that do not act on a page make no snapshot hop and carry no
    /// `pageDiff`.
    func testNonActingCalls_makeNoSnapshotHops() async throws {
        let calls: [(String, [String: JSONValue])] = [
            ("computer", ["action": .string("screenshot"), "tabId": .int(3)]),
            ("computer", ["action": .string("zoom"), "region": .array([.int(0), .int(0), .int(9), .int(9)]), "tabId": .int(3)]),
            ("find", ["query": .string("x"), "tabId": .int(3)]),
            ("read_page", ["tabId": .int(3)]),
            ("get_page_text", ["tabId": .int(3)]),
            ("tabs_context", [:]),
            ("tabs_create", [:]),
            ("tabs_close", ["tabId": .int(3)]),
            ("read_console_messages", ["tabId": .int(3)]),
            ("read_network_requests", ["tabId": .int(3)]),
            ("gif_creator", ["action": .string("start_recording"), "tabId": .int(3)])
        ]
        for (tool, params) in calls {
            let fake = FakeExtension([3: [.page(Page(lines: checkbox))]])
            let result = try await makeDispatcher(fake).call(name: tool, params: .object(params))
            XCTAssertEqual(fake.events, [tool], tool)
            XCTAssertNil(field(result, "pageDiff"), tool)
        }
    }

    /// A batch with no acting step takes no snapshot.
    func testBatchWithoutActingSteps_makesNoSnapshotHops() async throws {
        let fake = FakeExtension([3: [.page(Page(lines: checkbox))]])
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            .object(["name": .string("find"), "input": .object(["query": .string("x"), "tabId": .int(3)])]),
            .object(["name": .string("computer"), "input": .object(["action": .string("screenshot"), "tabId": .int(3)])])
        ])]))
        XCTAssertEqual(fake.events, ["find", "computer"])
        XCTAssertNil(field(result, "pageDiff"))
    }

    /// A batch whose acting steps all come at or after a step that fails its
    /// argument check never acts (it stops there), so it takes no snapshot.
    func testBatchStoppingAtAnArgumentCheckBeforeAnyActingStep_makesNoSnapshotHops() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox))]])
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            .object(["name": .string("form_input"), "input": .object(["value": .bool(true), "tabId": .int(7)])]),
            formInputStep(tab: 7)
        ])]))
        XCTAssertEqual(field(result, "stoppedAt"), .int(0))
        XCTAssertEqual(fake.events, [], "the bad step is refused before it reaches the extension")
        XCTAssertNil(field(result, "pageDiff"))
    }

    /// Only the acting steps before the first step that fails its argument
    /// check count.
    func testBatch_tabsAfterTheFirstBadStepAreNotRead() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            formInputStep(tab: 7),
            .object(["name": .string("form_input"), "input": .object(["value": .bool(true), "tabId": .int(8)])]),
            formInputStep(tab: 9)
        ])]))
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input", "snapshot 7 since"])
        XCTAssertEqual(field(result, "stoppedAt"), .int(1))
        XCTAssertEqual(pageDiff(result), checkboxDiff)
    }

    /// One diff for the whole batch: every tab its acting steps name is read
    /// before the first step and after the last, with one `tab <id>:` section
    /// per tab. A tab with no "before" (created inside the batch) is left out.
    func testBatch_oneDiffWithASectionPerTab_andATabCreatedInsideTheBatchIsLeftOut() async throws {
        let fake = FakeExtension([
            1: [.page(Page(lines: checkbox)), .page(Page(lines: checked))],
            2: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]
            // Tab 9 does not exist until the batch's `tabs_create` step.
        ])
        fake.results["tabs_create"] = .object(["tabId": .int(9)])
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            .object(["name": .string("computer"), "input": .object([
                "action": .string("left_click"), "coordinate": .array([.int(5), .int(5)]), "tabId": .int(1)])]),
            .object(["name": .string("tabs_create")]),
            .object(["name": .string("javascript_tool"), "input": .object([
                "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(9)])]),
            formInputStep(tab: 2),
            .object(["name": .string("computer"), "input": .object(["action": .string("key"), "text": .string("a"), "tabId": .int(1)])])
        ])]))
        XCTAssertEqual(fake.events, [
            "snapshot 1", "snapshot 9", "snapshot 2",
            "computer", "tabs_create", "javascript_tool", "form_input", "computer",
            "snapshot 1 since", "snapshot 2 since"
        ])
        XCTAssertEqual(pageDiff(result), "tab 1:\n" + checkboxDiff + "\ntab 2:\n(no changes when the call returned)")
        guard case let .array(results)? = field(result, "results") else { return XCTFail("no results") }
        XCTAssertEqual(results.count, 5)
    }

    /// A batch whose acting steps name one tab has no section label, and a
    /// batch that stops at a failing step still gets the diff of what ran.
    func testBatch_stoppedAtAStep_stillGetsTheDiff() async throws {
        let fake = FakeExtension([4: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.failures["javascript_tool"] = .toolError(.invalidParams, "bad", nil, nil)
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            formInputStep(tab: 4),
            .object(["name": .string("javascript_tool"), "input": .object([
                "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(4)])]),
            formInputStep(tab: 4)
        ])]))
        XCTAssertEqual(field(result, "stoppedAt"), .int(1))
        XCTAssertEqual(fake.events, ["snapshot 4", "form_input", "javascript_tool", "snapshot 4 since"])
        XCTAssertEqual(pageDiff(result), checkboxDiff)
    }

    // MARK: - Failures and skips

    /// The action's error is returned unchanged; no "after" hop.
    func testActionThrows_errorUnchanged_noAfterHop() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.failures["form_input"] = .toolError(.refStale, "stale ref", nil, .object(["ref": .string("ref_3")]))
        do {
            _ = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
            XCTFail("expected the action's error")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.code, .refStale)
            XCTAssertEqual(error.message, "stale ref")
            XCTAssertEqual(error.data, .object(["ref": .string("ref_3")]))
        }
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input"])
    }

    /// "before" fails: the action still runs, with no "after" hop.
    func testBeforeFails_skipNoteWithItsCode_noAfterHop() async throws {
        for (code, expected) in [(MailboxErrorCode.mailboxTimeout, "mailbox_timeout"), (.tabNotFound, "tab_not_found"),
                                 (.permissionDenied, "permission_denied")] {
            let fake = FakeExtension([7: [.error(code)]])
            let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
            XCTAssertEqual(fake.events, ["snapshot 7", "form_input"], expected)
            XCTAssertEqual(pageDiff(result), "[diff skipped: could not read the page before the action (\(expected))]")
        }
    }

    /// A tab that reports no URL (a new tab, or a real page of a site the
    /// extension has no access to): the action still runs, the note says so
    /// without claiming there is no page, and there is no "after" hop.
    func testBeforeFindsNoPage_skipNoteSaysSo_noAfterHop() async throws {
        let fake = FakeExtension([7: [.noPage]])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input"])
        XCTAssertEqual(pageDiff(result), "[diff skipped: the tab reports no URL (a new tab, or a site the extension has no access to)]")
    }

    /// A batch that starts on a new tab: its one diff is the same note.
    func testBatchOnATabWithNoPage_skipNote() async throws {
        let fake = FakeExtension([7: [.noPage]])
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            .object(["name": .string("navigate"), "input": .object(["url": .string("https://page.test/"), "tabId": .int(7)])]),
            formInputStep(tab: 7)
        ])]))
        XCTAssertEqual(fake.events, ["snapshot 7", "navigate", "form_input"])
        XCTAssertEqual(pageDiff(result), "[diff skipped: the tab reports no URL (a new tab, or a site the extension has no access to)]")
    }

    /// Only `invalid_state` carrying `data.reason` `no_page` is the no-page
    /// refusal; any other `invalid_state` is an ordinary failed hop.
    func testOtherInvalidState_isAnOrdinaryFailedHop() async throws {
        let fake = FakeExtension([7: [.error(.invalidState)]])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(result), "[diff skipped: could not read the page before the action (invalid_state)]")
    }

    func testIsNoPageRefusal_decidesOnCodeAndReasonNeverOnTheMessage() {
        let data = JSONValue.object(["reason": .string("no_page")])
        XCTAssertTrue(ToolDispatcher.isNoPageRefusal(.toolError(.invalidState, "m", nil, data)))
        XCTAssertFalse(ToolDispatcher.isNoPageRefusal(.toolError(.internalError, "m", nil, data)))
        XCTAssertFalse(ToolDispatcher.isNoPageRefusal(.toolError(.invalidState, "no_page", nil, nil)))
        XCTAssertFalse(ToolDispatcher.isNoPageRefusal(.toolError(.invalidState, "m", nil, .object(["reason": .string("other")]))))
    }

    /// The tab reports no URL after the action (it went to a start page, or
    /// to a site the extension has no access to): the note says so.
    func testAfterFindsNoPage_skipNoteSaysSo() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .noPage]])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(result), "[diff skipped: the tab reports no URL after the action (a new tab, or a site the extension has no access to)]")
    }

    func testAfterFails_skipNoteWithItsCode() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .error(.internalError)]])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(result), "[diff skipped: could not read the page after the action (internal_error)]")
    }

    func testAfterMalformed_isInternalError() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox))]])
        let dispatcher = try makeDispatcher(fake)
        let answer = fake.handle
        dispatcher.dispatchViaSafariOverride = { name, params in
            if case let .object(obj) = params, obj["_since"] != nil { return .object(["lines": .int(3)]) }
            return try answer(name, params)
        }
        let result = try await dispatcher.call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(result), "[diff skipped: could not read the page after the action (internal_error)]")
    }

    func testTabClosedByTheAction() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox))]])  // the "after" hop finds no tab
        let result = try await makeDispatcher(fake).call(name: "computer", params: .object([
            "action": .string("key"), "text": .string("cmd+w"), "tabId": .int(7)]))
        XCTAssertEqual(pageDiff(result), "[diff skipped: the tab was closed]")
    }

    func testNewDocument_skipNoteNamesThePage() async throws {
        var next = Page(lines: ["{\"refId\":\"ref_9\"}"])
        next.documentId = .double(1_700_000_009_999.25)
        next.url = "https://page.test/next"
        next.title = "Next page"
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(next)]])
        let result = try await makeDispatcher(fake).call(name: "computer", params: .object([
            "action": .string("left_click"), "coordinate": .array([.int(1), .int(1)]), "tabId": .int(7)]))
        XCTAssertEqual(pageDiff(result), "[diff skipped: the action loaded a new page: https://page.test/next — Next page]")
    }

    func testNewDocument_longUrlAndTitleAreCut() async throws {
        var next = Page(lines: [])
        next.documentId = .double(2)
        next.url = "https://page.test/" + String(repeating: "u", count: 400)
        next.title = String(repeating: "t", count: 400)
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(next)]])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        let expectedURL = String(next.url.prefix(ToolDispatcher.retainedStringMaxBytes)) + "…"
        let expectedTitle = String(next.title.prefix(ToolDispatcher.retainedStringMaxBytes)) + "…"
        XCTAssertEqual(pageDiff(result), "[diff skipped: the action loaded a new page: \(expectedURL) — \(expectedTitle)]")
    }

    /// The tab started loading during the action: the old document is still
    /// there, so no diff.
    func testTabStartedLoading_skipNoteNamesWhereItIsGoing() async throws {
        var loading = Page(lines: checked)
        loading.loading = true
        loading.tabUrl = "https://page.test/next"
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(loading)]])
        let result = try await makeDispatcher(fake).call(name: "computer", params: .object([
            "action": .string("left_click"), "coordinate": .array([.int(1), .int(1)]), "tabId": .int(7)]))
        XCTAssertEqual(pageDiff(result), "[diff skipped: the action started loading a new page: https://page.test/next]")
    }

    /// The tab's URL matched the document's before the action and does not
    /// after it: a navigation is under way even though the tab does not
    /// report loading.
    func testTabHeadingElsewhere_skipNote() async throws {
        var heading = Page(lines: checkbox)
        heading.tabUrl = "https://page.test/next"
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(heading)]])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(result), "[diff skipped: the action started loading a new page: https://page.test/next]")
    }

    /// The tab's URL and the document's already differed before the action
    /// (Safari writes the two differently, say): the same kind of mismatch
    /// after it is not a navigation, and the page is diffed, also when a
    /// same-document route change moved both URLs.
    func testTabUrlAlreadyDifferingBeforeTheAction_isDiffed() async throws {
        var before = Page(lines: checkbox)
        before.url = "https://page.test/a%20b"
        before.tabUrl = "https://page.test/a b"
        var after = Page(lines: checked)
        after.url = before.url
        after.tabUrl = before.tabUrl
        let same = FakeExtension([7: [.page(before), .page(after)]])
        let first = try await makeDispatcher(same).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(first), checkboxDiff)

        var routed = after
        routed.url = "https://page.test/c%20d"
        routed.tabUrl = "https://page.test/c d"
        let route = FakeExtension([7: [.page(before), .page(routed)]])
        let second = try await makeDispatcher(route).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(second), checkboxDiff)
    }

    /// A tab that was already loading before the action, and still is, with
    /// the same document and URL, is diffed; so is a same-document URL change
    /// (`history.pushState`: the tab and the document agree on the new URL).
    func testStillLoadingOrSameDocumentRoute_isDiffed() async throws {
        var before = Page(lines: checkbox)
        before.loading = true
        var after = Page(lines: checked)
        after.loading = true
        let stillLoading = FakeExtension([7: [.page(before), .page(after)]])
        let first = try await makeDispatcher(stillLoading).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(first), checkboxDiff)

        var routed = Page(lines: checked)
        routed.url = "https://page.test/#/next"
        let route = FakeExtension([7: [.page(Page(lines: checkbox)), .page(routed)]])
        let second = try await makeDispatcher(route).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(second), checkboxDiff)
    }

    /// `_since` matched: the extension sends no lines, and the page is unchanged.
    func testUnchanged_isNoChanges() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        let result = try await makeDispatcher(fake).call(name: "computer", params: .object([
            "action": .string("wait"), "duration": .int(1), "tabId": .int(7)]))
        XCTAssertEqual(pageDiff(result), "(no changes when the call returned)")
    }

    /// A cut snapshot: both are compared up to the cut, and the header says so.
    func testTruncatedSnapshot_comparesUpToTheCut_andSaysSo() async throws {
        var before = Page(lines: Array(checkbox.prefix(3)))
        before.truncated = true
        var after = Page(lines: checked)
        after.truncated = true
        let fake = FakeExtension([7: [.page(before), .page(after)]])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(result), [
            "[diff — 33% changed; tree truncated — changes past line 3 not shown]",
            "  " + checkbox[0], "  " + checkbox[1], "- " + checkbox[2], "+ " + checked[2]
        ].joined(separator: "\n"))
    }

    /// Cancellation during the "after" hop propagates; no diff.
    func testCancellationDuringTheAfterHop_propagates() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        let dispatcher = try makeDispatcher(fake)
        let answer = fake.handle
        dispatcher.dispatchViaSafariOverride = { name, params in
            if case let .object(obj) = params, obj["_since"] != nil { throw CancellationError() }
            return try answer(name, params)
        }
        do {
            _ = try await dispatcher.call(name: "form_input", params: formInput())
            XCTFail("expected cancellation")
        } catch is CancellationError {}
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input"])
    }

    /// Safari not running: the hop would have to launch it, so no snapshot is
    /// taken; the action runs and `pageDiff` says why there is no diff.
    func testSafariNotRunning_takesNoSnapshot() async throws {
        // A short path: a Unix socket path is limited to 104 bytes.
        let socket = FileManager.default.temporaryDirectory.appendingPathComponent("csc-pd-\(UUID().uuidString.prefix(8)).sock")
        let mailbox = IPCMailbox(socketURL: socket, timeoutScheduler: { _, _ in })
        try mailbox.start()
        defer {
            mailbox.stop()
            try? FileManager.default.removeItem(at: socket)
        }
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        let dispatcher = try makeDispatcher(fake, mailbox: mailbox)
        dispatcher.isSafariRunning = { false }
        XCTAssertTrue(dispatcher.wouldColdLaunchSafari)
        let result = try await dispatcher.call(name: "form_input", params: formInput())
        XCTAssertEqual(fake.events, ["form_input"])
        XCTAssertEqual(pageDiff(result), "[diff skipped: Safari was not running, so the page was not read]")
        dispatcher.isSafariRunning = { true }
        XCTAssertFalse(dispatcher.wouldColdLaunchSafari)
    }

    /// Off: no hop, no field (the seam other tests use).
    func testDisabled_noSnapshotHops() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox))]])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.pageDiffEnabled = false
        let result = try await dispatcher.call(name: "form_input", params: formInput())
        XCTAssertEqual(fake.events, ["form_input"])
        XCTAssertNil(field(result, "pageDiff"))
    }

    // MARK: - Size

    /// A diff over what is left of the reply's text budget is saved as .txt;
    /// `pageDiff` is the summary, with `pageDiffPath` and `pageDiffBytes`.
    func testOverBudgetDiff_isSavedAsText_withSummaryAndPath() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.results["form_input"] = .object(["applied": .bool(true)])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.inlineTextLimit = 200
        let result = try await dispatcher.call(name: "form_input", params: formInput())
        guard case let .string(path)? = field(result, "pageDiffPath"),
              case let .int(bytes)? = field(result, "pageDiffBytes") else { return XCTFail("no file fields: \(result)") }
        let saved = try String(contentsOfFile: path, encoding: .utf8)
        XCTAssertEqual(saved, checkboxDiff)
        XCTAssertEqual(Int(bytes), saved.utf8.count)
        XCTAssertTrue(path.hasSuffix(".txt"))
        XCTAssertTrue(path.hasPrefix(tmpDir.appendingPathComponent("page-diffs").path))
        XCTAssertTrue(URL(fileURLWithPath: path).lastPathComponent.hasPrefix("MCPUUID00001-pageDiff-"))
        XCTAssertEqual(pageDiff(result), "[diff — 25% changed; \(PageDiff.grouped(Int(bytes))) bytes; saved to pageDiffPath, a temporary file]")
        XCTAssertEqual(field(result, "applied"), .bool(true))
    }

    /// A diff that fits what is left after the result goes inline; the same
    /// diff after a result that used up the budget is saved.
    func testDiff_usesWhatIsLeftAfterTheResult() async throws {
        func run(resultBytes: Int) async throws -> JSONValue {
            let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
            fake.results["form_input"] = .object(["note": .string(String(repeating: "n", count: resultBytes))])
            let dispatcher = try makeDispatcher(fake)
            dispatcher.inlineTextLimit = 1_500
            return try await dispatcher.call(name: "form_input", params: formInput())
        }
        let small = try await run(resultBytes: 10)
        XCTAssertNil(field(small, "pageDiffPath"))
        XCTAssertEqual(pageDiff(small), checkboxDiff)
        let large = try await run(resultBytes: 1_000)
        XCTAssertNotNil(field(large, "pageDiffPath"))
        XCTAssertNotNil(field(large, "note"), "the result itself still fits and is sent")
    }

    /// A short skip note is sent even when nothing is left of the budget:
    /// saving it would add more than it is.
    func testShortNote_isSentEvenOverTheBudget() async throws {
        let fake = FakeExtension([7: [.error(.mailboxTimeout)]])
        fake.results["form_input"] = .object(["note": .string(String(repeating: "n", count: 400))])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.inlineTextLimit = 100
        let result = try await dispatcher.call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(result), "[diff skipped: could not read the page before the action (mailbox_timeout)]")
        XCTAssertNil(field(result, "pageDiffPath"))
    }

    /// Several tabs' sections with no changed line are fitted like any diff:
    /// over what is left they are saved, and the summary has no percentage.
    func testManyTabsOfNotes_overTheBudget_areSaved() async throws {
        var answers: [Int64: [Answer]] = [:]
        var steps: [JSONValue] = []
        for tab in Int64(1)...12 {
            answers[tab] = [.error(.permissionDenied)]
            steps.append(formInputStep(tab: tab))
        }
        let fake = FakeExtension(answers)
        let dispatcher = try makeDispatcher(fake)
        dispatcher.inlineTextLimit = 1_000
        let result = try await dispatcher.call(name: "browser_batch", params: .object(["actions": .array(steps)]))
        guard case let .string(path)? = field(result, "pageDiffPath"),
              case let .int(bytes)? = field(result, "pageDiffBytes") else { return XCTFail("not saved: \(result)") }
        let saved = try String(contentsOfFile: path, encoding: .utf8)
        XCTAssertTrue(saved.hasPrefix("tab 1:\n[diff skipped: could not read the page before the action (permission_denied)]\ntab 2:"))
        XCTAssertEqual(pageDiff(result), "[diff — \(PageDiff.grouped(Int(bytes))) bytes; saved to pageDiffPath, a temporary file]")
    }

    /// The batch reply ceiling is checked with the `pageDiff` fields in the
    /// reply: when they push it over, the whole batch is saved and its
    /// stand-in keeps them.
    func testBatchCeiling_countsTheDiffFields() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.results["form_input"] = .object(["applied": .bool(true)])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.inlineTextLimit = 250
        dispatcher.batchCeilingMargin = 0
        let result = try await dispatcher.call(name: "browser_batch", params: .object(["actions": .array([
            formInputStep(tab: 7)
        ])]))
        XCTAssertEqual(field(result, "steps"), .int(1), "the reply with the diff's file fields is over 250 bytes: \(result)")
        XCTAssertNotNil(field(result, "fullOutputPath"))
        XCTAssertNotNil(field(result, "pageDiffPath"))
        XCTAssertEqual(pageDiff(result).map { $0.hasSuffix("saved to pageDiffPath, a temporary file]") }, true)
    }

    /// The reviewer's case: a `javascript_tool` result that exactly fills
    /// what one console warning leaves of 50,000 bytes, on a page the call
    /// did not change. The diff's `(no changes …)` is reserved before the
    /// result is fitted, so the result is filed and the final reply text,
    /// diff included, stays within the limit.
    func testDiffReservedBeforeTheResult_replyHoldsTheLimit() async throws {
        let warning: JSONValue = .object(["entries": .array([.object(["level": .string("warn"), "text": .string("w")])])])
        let activityCost = ToolDispatcher.fieldBytes(["consoleMessages": warning])
        let empty = MCPServer.jsonData(.object(["result": .string(""), "method": .string("eval")])).count
        let pad = ToolDispatcher.maxInlineTextBytes - activityCost - empty
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": warning]
        fake.results["javascript_tool"] = .object(["result": .string(String(repeating: "x", count: pad)), "method": .string("eval")])
        let result = try await makeDispatcher(fake).call(name: "javascript_tool", params: .object([
            "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(7)]))
        XCTAssertEqual(pageDiff(result), "(no changes when the call returned)")
        XCTAssertEqual(field(result, "consoleMessages"), warning)
        XCTAssertNotNil(field(result, "fullOutputPath"), "the result no longer fits beside the reserved diff")
        XCTAssertLessThanOrEqual(ToolDispatcher.replyTextBytes(of: result), ToolDispatcher.maxInlineTextBytes)
    }

    /// A large diff after a result that fills the budget: its saved form's
    /// fields were reserved, so the reply with `pageDiffPath` stays within
    /// the limit; a result one reservation smaller is sent whole.
    func testSavedDiffFieldsAreReserved_replyHoldsTheLimit() async throws {
        let big = (0..<400).map { "  {\"refId\":\"ref_\($0)\",\"name\":\"line \($0) \(String(repeating: "w", count: 100))\"}" }
        var changed = big
        for index in stride(from: 0, to: 400, by: 2) { changed[index] += " " }
        func run(pad: Int) async throws -> JSONValue {
            let fake = FakeExtension([7: [.page(Page(lines: big)), .page(Page(lines: changed))]])
            fake.results["javascript_tool"] = .object(["result": .string(String(repeating: "x", count: pad)), "method": .string("eval")])
            return try await makeDispatcher(fake).call(name: "javascript_tool", params: .object([
                "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(7)]))
        }
        let empty = MCPServer.jsonData(.object(["result": .string(""), "method": .string("eval")])).count
        for (pad, filed) in [(ToolDispatcher.maxInlineTextBytes - empty, true), (ToolDispatcher.maxInlineTextBytes - empty - 400, false)] {
            let result = try await run(pad: pad)
            XCTAssertNotNil(field(result, "pageDiffPath"), "pad \(pad)")
            XCTAssertEqual(field(result, "fullOutputPath") != nil, filed, "pad \(pad)")
            XCTAssertLessThanOrEqual(ToolDispatcher.replyTextBytes(of: result), ToolDispatcher.maxInlineTextBytes, "pad \(pad)")
        }
    }

    /// A diff that cannot be saved is a skip note whose reason is cut to what
    /// is left, so the reply still holds the limit.
    func testUnsavedDiffNote_isCutToWhatIsLeft() async throws {
        let big = (0..<400).map { "  {\"refId\":\"ref_\($0)\",\"name\":\"line \($0) \(String(repeating: "w", count: 100))\"}" }
        let fake = FakeExtension([7: [.page(Page(lines: big)), .page(Page(lines: big.map { $0 + " " }))]])
        let empty = MCPServer.jsonData(.object(["result": .string(""), "method": .string("eval")])).count
        fake.results["javascript_tool"] = .object(["result": .string(String(repeating: "x", count: 1_000 - empty - 150)),
                                                    "method": .string("eval")])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.inlineTextLimit = 1_000
        dispatcher.pageDiffStore.simulatedWriteErrnoForTest = ENOSPC
        let result = try await dispatcher.call(name: "javascript_tool", params: .object([
            "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(7)]))
        let note = try XCTUnwrap(pageDiff(result))
        XCTAssertTrue(note.hasPrefix("[diff skipped: the diff ("), note)
        XCTAssertNil(field(result, "pageDiffPath"))
        XCTAssertLessThanOrEqual(ToolDispatcher.replyTextBytes(of: result), 1_000)
    }

    /// The batch ceiling holds the same way: a batch whose one step fills
    /// the budget, with a diff and a report, is within 58,000 bytes.
    func testBatch_diffAndActivityReserved_replyHoldsTheCeiling() async throws {
        let warning: JSONValue = .object(["entries": .array([.object(["level": .string("warn"), "text": .string("w")])])])
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": warning]
        fake.results["javascript_tool"] = .object(["result": .string(String(repeating: "x", count: 49_800)), "method": .string("eval")])
        let step: JSONValue = .object(["name": .string("javascript_tool"), "input": .object([
            "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(7)])])
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([step])]))
        XCTAssertNotNil(field(result, "pageDiff"))
        XCTAssertNotNil(field(result, "consoleMessages"))
        XCTAssertLessThanOrEqual(MCPServer.replyTextBytes(toolName: "browser_batch", result: result),
                                 ToolDispatcher.maxBatchReplyTextBytes)
        XCTAssertLessThanOrEqual(MCPServer.replyTextBytes(toolName: "browser_batch", result: result),
                                 ToolDispatcher.maxInlineTextBytes, "the step was fitted into what the diff and report left")
    }

    /// The result itself is filed, and its diff fields stay in the reply.
    func testFiledResult_keepsTheDiffFields() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.results["form_input"] = .object(["applied": .bool(true), "big": .string(String(repeating: "x", count: 5_000))])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.inlineTextLimit = 1_000
        let result = try await dispatcher.call(name: "form_input", params: formInput())
        XCTAssertNotNil(field(result, "fullOutputPath"), "the result is filed")
        XCTAssertNil(field(result, "big"))
        XCTAssertEqual(field(result, "applied"), .bool(true))
        XCTAssertNotNil(field(result, "pageDiff"))
        XCTAssertTrue(ToolDispatcher.dispatcherFields.isSuperset(of: ["pageDiff", "pageDiffPath", "pageDiffBytes"]))
    }

    /// A batch saved whole still carries its diff.
    func testBatchSavedWhole_keepsTheDiff() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.results["javascript_tool"] = .object(["result": .string(String(repeating: "r", count: 900)), "method": .string("eval")])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.inlineTextLimit = 1_000
        dispatcher.batchCeilingMargin = 0
        let step: JSONValue = .object(["name": .string("javascript_tool"), "input": .object([
            "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(7)])])
        let result = try await dispatcher.call(name: "browser_batch", params: .object(["actions": .array([step, step, step])]))
        XCTAssertEqual(field(result, "steps"), .int(3), "the batch is saved whole: \(result)")
        XCTAssertNotNil(field(result, "fullOutputPath"))
        XCTAssertNotNil(field(result, "pageDiffPath"), "nothing is left of the budget, so the diff is saved too")
        XCTAssertTrue(pageDiff(result)?.hasSuffix("saved to pageDiffPath, a temporary file]") == true, pageDiff(result) ?? "nil")
    }

    // MARK: - Sanitizing and the mouse path

    /// A client cannot send the snapshot sentinels: `_`-prefixed arguments
    /// are stripped from a call and from every batch step.
    func testClientSnapshotSentinelsAreStripped() throws {
        let sanitized = MCPServer.sanitizeMCPArguments(.object([
            "tabId": .int(1), "_snapshot": .bool(true), "_since": .string("h")
        ]))
        XCTAssertEqual(sanitized, .object(["tabId": .int(1)]))
        let actions = try ToolDispatcher.parseBatchActions(.object(["actions": .array([
            .object(["name": .string("read_page"), "input": .object(["tabId": .int(1), "_snapshot": .bool(true)])])
        ])]))
        XCTAssertEqual(actions.first?.input, .object(["tabId": .int(1)]))
    }

    /// The trusted mouse path stays passive with diffs on: the snapshot hops
    /// are plain extension requests, never a window raise.
    func testNativeMousePath_withDiffs_makesNoActivationCall() async throws {
        SafariUIQueries.safariFrontmostOverride = true
        let input = ToolDispatcherTests.FakeInputBridge()
        let window = ToolDispatcherTests.FakeWindowBridge()
        window.frontTabURL = "https://page.test/"
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.results["computer"] = .object(["windowMatchURL": .string("https://page.test/"),
                                            "screenCoordinate": .array([.double(10), .double(20)])])
        let result = try await makeDispatcher(fake, input: input, window: window).call(name: "computer", params: .object([
            "action": .string("left_click"), "coordinate": .array([.int(10), .int(20)]), "tabId": .int(7)]))
        XCTAssertEqual(input.clicks.count, 1)
        XCTAssertEqual(field(result, "method"), .string("native"))
        XCTAssertTrue(window.setFrontCalls.isEmpty, "the mouse path never raises a window")
        XCTAssertEqual(fake.events, ["snapshot 7", "computer", "snapshot 7 since"])
        XCTAssertEqual(pageDiff(result), checkboxDiff)
    }

    /// A snapshot hop waits at most 8 s for its response, not the 30 s
    /// request timeout: the real mailbox path with an injected timeout
    /// scheduler.
    func testSnapshotHop_usesTheEightSecondTimeout() async throws {
        let delays = LockedBox<[TimeInterval]>([])
        let mailbox = IPCMailbox(socketURL: tmpDir.appendingPathComponent("m.sock"), timeoutScheduler: { delay, work in
            delays.mutate { $0.append(delay) }
            work.perform()
        })
        let dispatcher = ToolDispatcher(mailbox: mailbox, registry: try ToolRegistry(bundle: .main), mcpUuid: "MCPUUID00002")
        dispatcher.isSafariRunning = { true }
        dispatcher.dispatchMessageOverride = { _, completion in completion(nil) }
        do {
            _ = try await dispatcher.call(name: "form_input", params: formInput())
            XCTFail("the action times out too")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.code, .mailboxTimeout)
            XCTAssertEqual(error.message, "Tool form_input did not respond within 30s")
        }
        XCTAssertEqual(delays.value, [8, 30])
    }

    // MARK: - Console and request activity

    private let twoErrors: JSONValue = .object(["entries": .array([
        .object(["level": .string("error"), "text": .string("Uncaught TypeError: cart.total is not a function")]),
        .object(["level": .string("warn"), "text": .string("deprecated API")])
    ])])

    private let oneFailure: JSONValue = .object(["entries": .array([
        .object(["method": .string("GET"), "url": .string("https://page.test/api/cart"), "status": .int(404)])
    ])])

    private func navigate(tab: Int64) -> JSONValue {
        .object(["url": .string("https://page.test/"), "tabId": .int(tab)])
    }

    /// What a `browser_batch` reports for one kind of one tab: the list of
    /// that tab's object, with its `tabId`.
    private func batchValue(_ value: JSONValue, tab: Int64) -> JSONValue {
        guard case var .object(obj) = value else { return value }
        obj["tabId"] = .int(tab)
        return .array([.object(obj)])
    }

    /// `count` console entries of `size` bytes of text each.
    private func consoleEntries(_ count: Int, size: Int = 20, label: String = "e") -> [JSONValue] {
        (0..<count).map { index in
            .object(["level": .string("error"), "text": .string("\(label)\(index):" + String(repeating: "x", count: size))])
        }
    }

    /// The text bytes the activity fields of `result` add to a reply.
    private func activityBytes(_ result: JSONValue) -> Int {
        guard case let .object(obj) = result else { return 0 }
        return ToolDispatcher.fieldBytes(obj.filter { ToolDispatcher.activityFieldNames.contains($0.key) })
    }

    /// One acting call: the "after" snapshot hop sends the "before" hop's
    /// cursor and its report goes in the result beside `pageDiff`, as the
    /// extension sent it; no extra hop.
    func testActivity_singleCall_besideThePageDiff_noExtraHop() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": twoErrors, "failedRequests": oneFailure]
        fake.results["form_input"] = .object(["applied": .bool(true)])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input", "snapshot 7 since activity"])
        XCTAssertEqual(fake.activitySinceSent, [.string("cursor-1")])
        XCTAssertEqual(field(result, "consoleMessages"), twoErrors)
        XCTAssertEqual(field(result, "failedRequests"), oneFailure)
        XCTAssertEqual(pageDiff(result), checkboxDiff)
        XCTAssertEqual(field(result, "applied"), .bool(true))
        XCTAssertNil(field(result, "activityCursor"), "the cursor is internal")
    }

    /// Nothing recorded: no field at all.
    func testActivity_nothingToReport_noFields() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        fake.cursors = true
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertNil(field(result, "consoleMessages"))
        XCTAssertNil(field(result, "failedRequests"))
        XCTAssertEqual(pageDiff(result), "(no changes when the call returned)")
    }

    /// Overflow: the extension's `total` and `note` pass through unchanged.
    func testActivity_overflowFieldsPassThrough() async throws {
        let overflow: JSONValue = .object([
            "entries": .array(Array(repeating: .object(["level": .string("error"), "text": .string("e")]), count: 10)),
            "total": .int(14),
            "note": .string("first 10 shown; use read_console_messages for the rest")
        ])
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": overflow]
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(field(result, "consoleMessages"), overflow)
    }

    /// A batch over several tabs: one report for the whole batch, each kind
    /// listed per tab with `tabId`, only for the tabs that have that kind.
    func testActivity_batchOverSeveralTabs_groupedByTab() async throws {
        let fake = FakeExtension([
            1: [.page(Page(lines: checkbox)), .page(Page(lines: checked))],
            2: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]
        ])
        fake.cursors = true
        fake.activity[1] = ["consoleMessages": twoErrors]
        fake.activity[2] = ["failedRequests": oneFailure]
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            formInputStep(tab: 1), formInputStep(tab: 2), formInputStep(tab: 1)
        ])]))
        XCTAssertEqual(fake.events, ["snapshot 1", "snapshot 2", "form_input", "form_input", "form_input",
                                     "snapshot 1 since activity", "snapshot 2 since activity"])
        XCTAssertEqual(fake.activitySinceSent, [.string("cursor-1"), .string("cursor-2")])
        guard case let .object(errors) = twoErrors, case let .object(failures) = oneFailure else { return XCTFail("fixtures") }
        XCTAssertEqual(field(result, "consoleMessages"), .array([.object(errors.merging(["tabId": .int(1)]) { $1 })]))
        XCTAssertEqual(field(result, "failedRequests"), .array([.object(failures.merging(["tabId": .int(2)]) { $1 })]))
        XCTAssertEqual(pageDiff(result), "tab 1:\n" + checkboxDiff + "\ntab 2:\n(no changes when the call returned)")
    }

    /// The fields: one tab read, each kind's object as sent; several, an
    /// array of those objects with `tabId`, for the tabs that have the kind.
    func testActivity_fittedFields() {
        let boom: [String: JSONValue] = ["entries": .array([.object(["level": .string("error"), "text": .string("boom")])])]
        let tabs: [ToolDispatcher.PageActivity.Tab] = [.init(tabId: 12, fields: ["consoleMessages": .object(boom)])]
        let limit = ToolDispatcher.maxActivityBytes
        XCTAssertEqual(ToolDispatcher.PageActivity(tabs: tabs, grouped: false).fitted(limit: limit),
                       ["consoleMessages": .object(boom)])
        var tagged = boom
        tagged["tabId"] = .int(12)
        XCTAssertEqual(ToolDispatcher.PageActivity(tabs: tabs, grouped: true).fitted(limit: limit),
                       ["consoleMessages": .array([.object(tagged)])])
        XCTAssertNil(ToolDispatcher.pageActivity(tabs: [12, 15], hops: [12: .init(), 15: .init()], grouped: true))
        XCTAssertEqual(ToolDispatcher.pageActivity(tabs: [12, 15], hops: [15: .init(.object(["consoleMessages": .object(boom)]))],
                                                   grouped: false),
                       ToolDispatcher.PageActivity(tabs: [.init(tabId: 15, fields: ["consoleMessages": .object(boom)])], grouped: false))
    }

    /// The reviewer's case: 100 tabs, each with one short warning, fit the
    /// bound in full (about 5,300 bytes), so they are sent in full rather
    /// than summarised; when they do not fit, each tab's kind starts from its
    /// cheapest form (here the one short entry, cheaper than `total` and
    /// `note`), so more tabs are listed than with the empty form.
    func testActivity_manyTabs_completeReportFirst_thenCheapestForms() {
        let warn: JSONValue = .object(["entries": .array([.object(["level": .string("warn"), "text": .string("w")])])])
        let activity = ToolDispatcher.PageActivity(
            tabs: (1...100).map { .init(tabId: Int64($0), fields: ["consoleMessages": warn]) }, grouped: true)
        let complete: [String: JSONValue] = ["consoleMessages": .array((1...100).map { tab in
            guard case var .object(obj) = warn else { return warn }
            obj["tabId"] = .int(Int64(tab))
            return .object(obj)
        })]
        XCTAssertLessThan(ToolDispatcher.fieldBytes(complete), ToolDispatcher.maxActivityBytes)
        XCTAssertEqual(activity.fitted(limit: ToolDispatcher.maxActivityBytes), complete)

        let tight = activity.fitted(limit: 3_000)
        XCTAssertLessThanOrEqual(ToolDispatcher.fieldBytes(tight), 3_000)
        guard case let .array(list)? = tight["consoleMessages"] else { return XCTFail("shape: \(tight)") }
        let listed = list.filter { if case let .object(o) = $0 { return o["note"] == nil } else { return false } }
        XCTAssertGreaterThan(listed.count, 40, "tabs shown in their cheapest form: one entry, no note")
        guard case let .object(summary)? = list.last else { return XCTFail("no summary") }
        XCTAssertEqual(summary["entries"], .array([]))
        XCTAssertEqual(summary["total"], .int(Int64(100 - listed.count)))
    }

    /// An error with room for no entry still reports the kind with `entries:
    /// []`, `total` and `note` when that fits; with no room even for that,
    /// nothing.
    func testActivity_noEntryFits_kindStaysWithTotalAndNote() {
        let bulky = ToolDispatcher.boundedActivityEntry(.object(["level": .string("warn"),
                                                                  "text": .string(String(repeating: "\u{1}🍎\"\\", count: 60))]))
        XCTAssertLessThanOrEqual(MCPServer.jsonData(bulky).count, ToolDispatcher.maxActivityEntryBytes)
        let activity = ToolDispatcher.PageActivity(
            tabs: [.init(tabId: 1, fields: ["consoleMessages": .object(["entries": .array([bulky])])])], grouped: false)
        XCTAssertEqual(activity.fitted(limit: 100), ["consoleMessages": .object([
            "entries": .array([]), "total": .int(1), "note": .string("none shown; use read_console_messages")
        ])])
        XCTAssertEqual(activity.fitted(limit: 20), [:])
    }

    // MARK: - Activity report size

    /// One entry is cut, on a character boundary, until its encoded JSON is
    /// within the bound: escapes and non-ASCII count as the bytes they
    /// encode to, and a cut is marked with `…`.
    func testActivity_entryIsBoundedAsEncodedBytes() {
        func bound(_ text: String, max: Int = 120) -> JSONValue {
            ToolDispatcher.boundedActivityEntry(.object(["level": .string("error"), "text": .string(text)]), maxBytes: max)
        }
        func size(_ value: JSONValue) -> Int { MCPServer.jsonData(value).count }
        let small: JSONValue = .object(["level": .string("error"), "text": .string("short")])
        XCTAssertEqual(bound("short"), small)
        for text in [String(repeating: "x", count: 500),
                     String(repeating: "\n", count: 500),            // each escapes to 2 bytes
                     String(repeating: "\u{1}", count: 500),         // each escapes to 6 bytes
                     String(repeating: "é", count: 500),             // 2 bytes
                     String(repeating: "👍🏽", count: 200),            // a character of 8 bytes
                     String(repeating: "a\u{301}", count: 300)] {    // combining marks stay with their base
            let cut = bound(text)
            XCTAssertLessThanOrEqual(size(cut), 120, text.prefix(4).debugDescription)
            guard case let .object(obj) = cut, case let .string(kept)? = obj["text"] else { return XCTFail("shape") }
            XCTAssertTrue(kept.hasSuffix("…"))
            XCTAssertTrue(text.hasPrefix(String(kept.dropLast())), "a prefix of the text, on a character boundary")
            // The longest that fits: one more character would not.
            let longer = String(text.prefix(kept.count)) + "…"
            XCTAssertGreaterThan(size(.object(["level": .string("error"), "text": .string(longer)])), 120)
        }
    }

    /// A request entry: the longest of its strings is cut first; the status stays.
    func testActivity_requestEntryCutsTheLongestString() {
        let entry: JSONValue = .object(["method": .string("GET"), "url": .string("https://page.test/" + String(repeating: "p", count: 900)),
                                        "error": .string("TypeError: Load failed")])
        guard case let .object(cut) = ToolDispatcher.boundedActivityEntry(entry), case let .string(url)? = cut["url"] else {
            return XCTFail("shape")
        }
        XCTAssertLessThanOrEqual(MCPServer.jsonData(.object(cut)).count, ToolDispatcher.maxActivityEntryBytes)
        XCTAssertTrue(url.hasPrefix("https://page.test/ppp") && url.hasSuffix("…"))
        XCTAssertEqual(cut["method"], .string("GET"))
        XCTAssertEqual(cut["error"], .string("TypeError: Load failed"))
    }

    /// The reviewer's case: a 49,000-byte result with 10 errors and 10 failed
    /// requests of long text. The activity is reserved first, the result is
    /// fitted into what is left, and the reply stays within 50,000 bytes.
    func testActivity_overTheInlineLimit_resultIsFiledAndTheReplyHoldsTheLimit() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        fake.cursors = true
        let requests: [JSONValue] = (0..<10).map { index in
            .object(["method": .string("GET"), "url": .string("https://page.test/\(index)/" + String(repeating: "u", count: 290)),
                     "error": .string(String(repeating: "\n", count: 290))])
        }
        fake.activity[7] = [
            "consoleMessages": .object(["entries": .array(consoleEntries(10, size: 290)), "total": .int(10)]),
            "failedRequests": .object(["entries": .array(requests)])
        ]
        fake.results["javascript_tool"] = .object(["result": .string(String(repeating: "r", count: 49_000)), "method": .string("eval")])
        let result = try await makeDispatcher(fake).call(name: "javascript_tool", params: .object([
            "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(7)]))
        XCTAssertLessThanOrEqual(activityBytes(result), ToolDispatcher.maxActivityBytes)
        XCTAssertGreaterThan(activityBytes(result), 0)
        XCTAssertLessThanOrEqual(ToolDispatcher.replyTextBytes(of: result), ToolDispatcher.maxInlineTextBytes)
        XCTAssertNotNil(field(result, "fullOutputPath"), "the result did not fit what the activity left, so it is filed")
        XCTAssertNil(field(result, "result"))
        XCTAssertNotNil(field(result, "consoleMessages"), "and the report stays inline")
    }

    /// Entries that do not all fit the reply's activity bound: each kind
    /// shows fewer, in rounds, and says so with `total` and `note`; the
    /// bound counts the encoded bytes of the fields.
    func testActivity_entriesOverTheBound_showFewerWithTotalAndNote() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        fake.cursors = true
        let requests: [JSONValue] = (0..<10).map { index in
            .object(["method": .string("GET"), "url": .string("https://page.test/\(index)/" + String(repeating: "u", count: 280)),
                     "status": .int(500)])
        }
        fake.activity[7] = [
            "consoleMessages": .object(["entries": .array(consoleEntries(10, size: 280)), "total": .int(25),
                                        "note": .string("first 10 shown; use read_console_messages for the rest")]),
            "failedRequests": .object(["entries": .array(requests)])
        ]
        let dispatcher = try makeDispatcher(fake)
        dispatcher.activityByteLimit = 2_000
        let result = try await dispatcher.call(name: "form_input", params: formInput())
        XCTAssertLessThanOrEqual(activityBytes(result), 2_000)
        guard case let .object(console)? = field(result, "consoleMessages"), case let .array(shownConsole)? = console["entries"],
              case let .object(failed)? = field(result, "failedRequests"), case let .array(shownFailed)? = failed["entries"] else {
            return XCTFail("shape: \(result)")
        }
        XCTAssertEqual(console["total"], .int(25), "the extension's total is kept")
        XCTAssertEqual(console["note"], .string("first \(shownConsole.count) shown; use read_console_messages for the rest"))
        XCTAssertEqual(failed["total"], .int(10))
        XCTAssertEqual(failed["note"], .string("first \(shownFailed.count) shown; use read_network_requests for the rest"))
        XCTAssertLessThan(shownConsole.count, 10)
        XCTAssertLessThan(shownFailed.count, 10)
        XCTAssertGreaterThan(shownConsole.count, 0)
        XCTAssertLessThanOrEqual(abs(shownConsole.count - shownFailed.count), 1, "the kinds are filled in rounds")
    }

    /// The default bound is 8,000 bytes; a report of 20 maximal entries is
    /// held to it.
    func testActivity_defaultBound_isEightThousandBytes() async throws {
        XCTAssertEqual(ToolDispatcher.maxActivityBytes, 8_000)
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        fake.cursors = true
        fake.activity[7] = [
            "consoleMessages": .object(["entries": .array(consoleEntries(10, size: 590)), "total": .int(10)]),
            "failedRequests": .object(["entries": .array(consoleEntries(10, size: 590))])
        ]
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertLessThanOrEqual(activityBytes(result), 8_000)
        XCTAssertGreaterThan(activityBytes(result), 7_000, "the bound is used, not undershot")
    }

    /// A batch over many tabs: the report holds the bound, every tab that fits
    /// is listed, and the tabs that do not are summarised in one element per
    /// kind (no entries, the first such tab's id, the sum of their totals).
    func testActivity_manyTabsInABatch_areBoundedAndSummarised() async throws {
        var answers: [Int64: [Answer]] = [:]
        var activity: [Int64: [String: JSONValue]] = [:]
        var steps: [JSONValue] = []
        let tabCount = 200
        for tab in Int64(1)...Int64(tabCount) {
            answers[tab] = [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]
            activity[tab] = ["consoleMessages": .object(["entries": .array(consoleEntries(3, size: 100)), "total": .int(3)])]
            steps.append(formInputStep(tab: tab))
        }
        let fake = FakeExtension(answers)
        fake.cursors = true
        fake.activity = activity
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array(steps)]))
        XCTAssertLessThanOrEqual(activityBytes(result), ToolDispatcher.maxActivityBytes)
        guard case let .array(list)? = field(result, "consoleMessages"), case let .object(last)? = list.last else {
            return XCTFail("shape: \(result)")
        }
        XCTAssertTrue(list.allSatisfy { if case let .object(o) = $0 { return o["tabId"] != nil } else { return false } })
        XCTAssertEqual(last["entries"], .array([]))
        guard case let .string(note)? = last["note"], case let .int(total)? = last["total"], case let .int(firstOmitted)? = last["tabId"] else {
            return XCTFail("summary shape: \(last)")
        }
        XCTAssertTrue(note.contains("none shown for this tab and "), note)
        XCTAssertTrue(note.hasSuffix("use read_console_messages for each"), note)
        let omitted = tabCount - Int(firstOmitted) + 1
        XCTAssertGreaterThan(omitted, 1)
        XCTAssertEqual(Int(total), omitted * 3, "the summary's total is the sum over the tabs it stands for")
        XCTAssertEqual(list.count, Int(firstOmitted), "the tabs before it are listed one each, in order")
    }

    /// The batch reply ceiling holds with activity for many tabs, both when
    /// the batch is sent and when it is saved whole (its stand-in keeps the
    /// bounded report).
    func testActivity_manyTabsInABatch_replyStaysWithinTheCeiling() async throws {
        for bulky in [false, true] {
            var answers: [Int64: [Answer]] = [:]
            var activity: [Int64: [String: JSONValue]] = [:]
            var steps: [JSONValue] = []
            for tab in Int64(1)...60 {
                answers[tab] = [.page(Page(lines: checkbox)), .page(Page(lines: checked))]
                activity[tab] = [
                    "consoleMessages": .object(["entries": .array(consoleEntries(10, size: 280, label: "t\(tab)-")), "total": .int(10)]),
                    "failedRequests": .object(["entries": .array(consoleEntries(10, size: 280))])
                ]
                steps.append(formInputStep(tab: tab))
            }
            let fake = FakeExtension(answers)
            fake.cursors = true
            fake.activity = activity
            fake.results["form_input"] = .object(["value": .string(String(repeating: "v", count: bulky ? 3_000 : 10))])
            let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array(steps)]))
            XCTAssertEqual(field(result, "fullOutputPath") != nil, bulky, "bulky=\(bulky)")
            XCTAssertLessThanOrEqual(activityBytes(result), ToolDispatcher.maxActivityBytes, "bulky=\(bulky)")
            XCTAssertLessThanOrEqual(MCPServer.replyTextBytes(toolName: "browser_batch", result: result),
                                     ToolDispatcher.maxBatchReplyTextBytes, "bulky=\(bulky)")
        }
    }

    /// Activity's reserved bytes shrink what the result may use: the same
    /// result is sent whole with no report and filed with one.
    func testActivity_reservedBeforeTheResultIsFitted() async throws {
        func run(report: Bool) async throws -> JSONValue {
            let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
            fake.cursors = true
            if report { fake.activity[7] = ["consoleMessages": .object(["entries": .array(consoleEntries(4, size: 100))])] }
            fake.results["javascript_tool"] = .object(["result": .string(String(repeating: "r", count: 800))])
            let dispatcher = try makeDispatcher(fake)
            dispatcher.inlineTextLimit = 1_000
            return try await dispatcher.call(name: "javascript_tool", params: .object([
                "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(7)]))
        }
        let without = try await run(report: false)
        XCTAssertNotNil(field(without, "result"))
        XCTAssertNil(field(without, "fullOutputPath"))
        let with = try await run(report: true)
        XCTAssertNil(field(with, "result"), "the report took the room the result needed")
        XCTAssertNotNil(field(with, "fullOutputPath"))
        XCTAssertNotNil(field(with, "consoleMessages"))
    }

    // MARK: - Shape by call kind

    /// A single acting call or `navigate` gets the one tab's object; a batch
    /// always gets the list with `tabId` on every item, whatever the number
    /// of tabs.
    func testActivity_shapeFollowsTheKindOfCallNotTheTabCount() async throws {
        let single = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        single.cursors = true
        single.activity[7] = ["consoleMessages": twoErrors]
        let one = try await makeDispatcher(single).call(name: "form_input", params: formInput())
        XCTAssertEqual(field(one, "consoleMessages"), twoErrors)

        let batch = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        batch.cursors = true
        batch.activity[7] = ["consoleMessages": twoErrors]
        let oneTabBatch = try await makeDispatcher(batch).call(name: "browser_batch", params: .object([
            "actions": .array([formInputStep(tab: 7)])]))
        XCTAssertEqual(field(oneTabBatch, "consoleMessages"), batchValue(twoErrors, tab: 7))
    }

    // MARK: - A failed action

    /// A failing single call carries the report, under the same field names,
    /// in its error's `data`, beside the data it had; the hops are
    /// cursor-only, and there is no "after" snapshot.
    func testActivity_failedCall_errorDataCarriesTheReport() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": twoErrors, "failedRequests": oneFailure]
        fake.failures["form_input"] = .toolError(.refStale, "stale ref", nil, .object(["ref": .string("ref_3")]))
        do {
            _ = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
            XCTFail("expected the action's error")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.code, .refStale)
            XCTAssertEqual(error.message, "stale ref")
            XCTAssertEqual(error.data, .object(["ref": .string("ref_3"), "consoleMessages": twoErrors, "failedRequests": oneFailure]))
        }
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input", "activity 7 since"])
        XCTAssertEqual(fake.activitySinceSent, [.string("cursor-1")])
    }

    /// An error with no data gets an object of the report, keeping its code,
    /// message and `requires`.
    func testActivity_failedCall_errorWithoutData_andOtherErrorKinds() async throws {
        let fake = FakeExtension([:])
        fake.cursors = true
        fake.activity[3] = ["consoleMessages": twoErrors]
        fake.failures["navigate"] = .toolError(.invalidParams, "bad url", "native_bridge", nil)
        do {
            _ = try await makeDispatcher(fake).call(name: "navigate", params: navigate(tab: 3))
            XCTFail("expected the action's error")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.data, .object(["consoleMessages": twoErrors]))
            XCTAssertEqual(error.requires, "native_bridge")
        }
    }

    /// After a transport failure (`mailbox_timeout`, `browser_unavailable`)
    /// no diagnostic hop is sent: it could only wait for the same failure.
    /// The error is thrown exactly as it was.
    func testActivity_failedCall_transportFailure_sendsNoHop() async throws {
        let failures: [ToolDispatcher.DispatchError] = [
            .mailboxTimeout("Tool navigate did not respond within 30s"),
            .browserUnavailable("Mailbox receive failed: gone"),
            .toolError(.browserUnavailable, "Safari is not running. Launch Safari and try again.", "native_bridge", nil)
        ]
        for failure in failures {
            let fake = FakeExtension([:])
            fake.cursors = true
            fake.activity[3] = ["consoleMessages": twoErrors]
            fake.failures["navigate"] = failure
            do {
                _ = try await makeDispatcher(fake).call(name: "navigate", params: navigate(tab: 3))
                XCTFail("expected the action's error")
            } catch let error as ToolDispatcher.DispatchError {
                XCTAssertEqual(error.code, failure.code)
                XCTAssertEqual(error.message, failure.message)
                XCTAssertEqual(error.requires, failure.requires)
                XCTAssertNil(error.data)
            }
            XCTAssertEqual(fake.events, ["activity 3", "navigate"], "no hop after the failure (\(failure.code))")
        }
    }

    /// The diagnostic hops after a failed action share one deadline: a hop
    /// that does not answer in time is abandoned (cancelled), and the error is
    /// thrown as it was, with no report.
    func testActivity_failedCall_hopPastTheDeadlineIsAbandoned() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": twoErrors]
        fake.failures["form_input"] = .toolError(.refStale, "stale ref", nil, .object(["ref": .string("ref_3")]))
        let dispatcher = try makeDispatcher(fake)
        let answer = fake.handle
        let abandoned = expectation(description: "the stuck hop is cancelled")
        dispatcher.dispatchViaSafariOverride = { name, params in
            if case let .object(obj) = params, obj["_activitySince"] != nil {
                do { try await Self.untilCancelled(0) } catch { abandoned.fulfill(); throw error }
            }
            return try answer(name, params)
        }
        let deadlines = LockedBox<[UInt64]>([])
        dispatcher.failureActivitySleep = { nanoseconds in deadlines.mutate { $0.append(nanoseconds) } }
        do {
            _ = try await dispatcher.call(name: "form_input", params: formInput())
            XCTFail("expected the action's error")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.code, .refStale)
            XCTAssertEqual(error.message, "stale ref")
            XCTAssertEqual(error.data, .object(["ref": .string("ref_3")]), "no report")
        }
        await fulfillment(of: [abandoned], timeout: 5)
        XCTAssertEqual(deadlines.value, [UInt64(ToolDispatcher.failureActivityDeadline * 1_000_000_000)])
        XCTAssertEqual(ToolDispatcher.failureActivityDeadline, 3)
    }

    /// An error whose data is not an object, or whose hops report nothing, is
    /// thrown as it is.
    func testActivity_failedCall_nothingToAddLeavesTheErrorAlone() async throws {
        let quiet = FakeExtension([7: [.page(Page(lines: checkbox))]])
        quiet.cursors = true
        quiet.failures["form_input"] = .toolError(.refStale, "stale ref", nil, .string("text data"))
        quiet.activity[7] = ["consoleMessages": twoErrors]
        do {
            _ = try await makeDispatcher(quiet).call(name: "form_input", params: formInput())
            XCTFail("expected the action's error")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.data, .string("text data"))
        }
        let silent = FakeExtension([7: [.page(Page(lines: checkbox))]])
        silent.cursors = true
        silent.failures["form_input"] = .toolError(.refStale, "stale ref", nil, nil)
        do {
            _ = try await makeDispatcher(silent).call(name: "form_input", params: formInput())
            XCTFail("expected the action's error")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertNil(error.data)
        }
    }

    /// The report fits what `boundedErrorData` leaves after the error's own
    /// data, so the bound never turns the data into text; with no room there
    /// is no report.
    func testActivity_failedCall_reportFitsTheErrorDataBound() async throws {
        func run(ownBytes: Int) async throws -> ToolDispatcher.DispatchError {
            let fake = FakeExtension([7: [.page(Page(lines: checkbox))]])
            fake.cursors = true
            fake.activity[7] = [
                "consoleMessages": .object(["entries": .array(consoleEntries(10, size: 290)), "total": .int(10)]),
                "failedRequests": .object(["entries": .array(consoleEntries(10, size: 290))])
            ]
            fake.failures["form_input"] = .toolError(.refStale, "stale", nil, .object(["pad": .string(String(repeating: "p", count: ownBytes))]))
            do {
                _ = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
            } catch let error as ToolDispatcher.DispatchError {
                return error
            }
            throw XCTSkip("no error")
        }
        let roomy = try await run(ownBytes: 100)
        let data = try XCTUnwrap(roomy.data)
        XCTAssertLessThanOrEqual(MCPServer.jsonData(data).count, ToolDispatcher.maxErrorTextBytes)
        XCTAssertEqual(ToolDispatcher.boundedErrorData(data), data, "kept as an object")
        guard case let .object(obj) = data else { return XCTFail("shape") }
        XCTAssertNotNil(obj["consoleMessages"])
        let full = try await run(ownBytes: 3_950)
        XCTAssertEqual(full.data.map { MCPServer.jsonData($0).count <= ToolDispatcher.maxErrorTextBytes }, true)
        guard case let .object(fullObj)? = full.data else { return XCTFail("shape") }
        XCTAssertNil(fullObj["consoleMessages"], "no room left for a report")
    }

    /// A failing hop never masks the action's error; cancellation during it
    /// propagates.
    func testActivity_failedCall_aFailingHopNeverMasksTheError_cancellationPropagates() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": twoErrors]
        fake.failures["form_input"] = .toolError(.refStale, "stale ref", nil, nil)
        let dispatcher = try makeDispatcher(fake)
        let answer = fake.handle
        dispatcher.dispatchViaSafariOverride = { name, params in
            if case let .object(obj) = params, obj["_activitySince"] != nil {
                throw ToolDispatcher.DispatchError.mailboxTimeout("Tool read_page did not respond within 8s")
            }
            return try answer(name, params)
        }
        do {
            _ = try await dispatcher.call(name: "form_input", params: formInput())
            XCTFail("expected the action's error")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.code, .refStale, "the hop's timeout did not replace the action's error")
            XCTAssertNil(error.data)
        }
        dispatcher.dispatchViaSafariOverride = { name, params in
            if case let .object(obj) = params, obj["_activitySince"] != nil { throw CancellationError() }
            return try answer(name, params)
        }
        do {
            _ = try await dispatcher.call(name: "form_input", params: formInput())
            XCTFail("expected cancellation")
        } catch is CancellationError {}
    }

    /// A failed `browser_batch` step is not a failed call: the batch returns
    /// its stop entry, and its one report covers the batch up to the failure.
    func testActivity_batchStoppedAtAStep_reportCoversTheBatchUpToTheFailure() async throws {
        let fake = FakeExtension([4: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.cursors = true
        fake.activity[4] = ["failedRequests": oneFailure]
        fake.failures["javascript_tool"] = .toolError(.invalidParams, "bad", nil, nil)
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            formInputStep(tab: 4),
            .object(["name": .string("javascript_tool"), "input": .object([
                "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(4)])]),
            formInputStep(tab: 4)
        ])]))
        XCTAssertEqual(field(result, "stoppedAt"), .int(1))
        XCTAssertEqual(field(result, "failedRequests"), batchValue(oneFailure, tab: 4))
        XCTAssertEqual(pageDiff(result), checkboxDiff)
    }

    /// `navigate` has no diff and keeps none, but reports activity: a
    /// cursor-only hop before and after it, no tree walk.
    func testActivity_navigate_cursorOnlyHops_noDiff() async throws {
        let fake = FakeExtension([:])
        fake.cursors = true
        fake.activity[3] = ["consoleMessages": twoErrors]
        let result = try await makeDispatcher(fake).call(name: "navigate", params: navigate(tab: 3))
        XCTAssertEqual(fake.events, ["activity 3", "navigate", "activity 3 since"])
        XCTAssertEqual(fake.activitySinceSent, [.string("cursor-1")])
        XCTAssertEqual(field(result, "consoleMessages"), twoErrors)
        XCTAssertNil(field(result, "pageDiff"))
    }

    /// `navigate` with nothing to report, or without a cursor (an extension
    /// that sends none): no field, and no "after" hop without a cursor.
    func testActivity_navigate_nothingToReport() async throws {
        let quiet = FakeExtension([:])
        quiet.cursors = true
        let first = try await makeDispatcher(quiet).call(name: "navigate", params: navigate(tab: 3))
        XCTAssertEqual(quiet.events, ["activity 3", "navigate", "activity 3 since"])
        XCTAssertNil(field(first, "consoleMessages"))
        let noCursor = FakeExtension([:])
        _ = try await makeDispatcher(noCursor).call(name: "navigate", params: navigate(tab: 3))
        XCTAssertEqual(noCursor.events, ["activity 3", "navigate"])
    }

    /// A batch with `navigate` but no acting step reports too, once for the
    /// batch.
    func testActivity_batchWithNavigateButNoActingStep() async throws {
        let fake = FakeExtension([:])
        fake.cursors = true
        fake.activity[3] = ["failedRequests": oneFailure]
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            .object(["name": .string("navigate"), "input": navigate(tab: 3)]),
            .object(["name": .string("find"), "input": .object(["query": .string("x"), "tabId": .int(3)])])
        ])]))
        XCTAssertEqual(fake.events, ["activity 3", "navigate", "find", "activity 3 since"])
        XCTAssertEqual(field(result, "failedRequests"), batchValue(oneFailure, tab: 3))
        XCTAssertNil(field(result, "pageDiff"))
    }

    /// A batch that navigates a new tab (no URL yet) and then acts on it: the
    /// "before" snapshot is refused (no page) but its error carries the
    /// cursor, so the batch gets a cursor-only "after" hop and reports what
    /// the loaded page logged; the diff says it was skipped, as before.
    func testActivity_newTabNavigatedThenActedOn_reportsTheLoadedPage() async throws {
        let fake = FakeExtension([7: [.noPage]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": twoErrors]
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            .object(["name": .string("navigate"), "input": navigate(tab: 7)]),
            formInputStep(tab: 7)
        ])]))
        XCTAssertEqual(fake.events, ["snapshot 7", "navigate", "form_input", "activity 7 since"])
        XCTAssertEqual(fake.activitySinceSent, [.string("cursor-1")])
        XCTAssertEqual(field(result, "consoleMessages"), batchValue(twoErrors, tab: 7))
        XCTAssertEqual(pageDiff(result), "[diff skipped: the tab reports no URL (a new tab, or a site the extension has no access to)]")
    }

    /// The "after" snapshot fails but its error carries the report: it is
    /// used, with no extra hop.
    func testActivity_afterSnapshotFails_reportFromItsErrorData() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .error(.internalError)]])
        fake.cursors = true
        fake.activity[7] = ["failedRequests": oneFailure]
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input", "snapshot 7 since activity"])
        XCTAssertEqual(field(result, "failedRequests"), oneFailure)
        XCTAssertEqual(pageDiff(result), "[diff skipped: could not read the page after the action (internal_error)]")
    }

    /// A tab closed by the action reports nothing, and gets no extra hop.
    func testActivity_tabClosedByTheAction_reportsNothing() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": twoErrors]
        let result = try await makeDispatcher(fake).call(name: "computer", params: .object([
            "action": .string("key"), "text": .string("cmd+w"), "tabId": .int(7)]))
        XCTAssertEqual(fake.events, ["snapshot 7", "computer", "snapshot 7 since activity"])
        XCTAssertNil(field(result, "consoleMessages"))
        XCTAssertEqual(pageDiff(result), "[diff skipped: the tab was closed]")
        // A navigate whose tab closes before the "after" hop.
        let navigated = FakeExtension([:])
        navigated.cursors = true
        navigated.activity[3] = ["consoleMessages": twoErrors]
        let dispatcher = try makeDispatcher(navigated)
        let answer = navigated.handle
        dispatcher.dispatchViaSafariOverride = { name, params in
            if name == "navigate" { navigated.closedTabs = [3] }
            return try answer(name, params)
        }
        let closed = try await dispatcher.call(name: "navigate", params: navigate(tab: 3))
        XCTAssertEqual(navigated.events, ["activity 3", "navigate", "activity 3 since"])
        XCTAssertNil(field(closed, "consoleMessages"))
    }

    /// Safari not running: no hop at all, so no activity, for an acting call
    /// and for `navigate`.
    func testActivity_safariNotRunning_noHops() async throws {
        let socket = FileManager.default.temporaryDirectory.appendingPathComponent("csc-pa-\(UUID().uuidString.prefix(8)).sock")
        let mailbox = IPCMailbox(socketURL: socket, timeoutScheduler: { _, _ in })
        try mailbox.start()
        defer {
            mailbox.stop()
            try? FileManager.default.removeItem(at: socket)
        }
        let fake = FakeExtension([:])
        fake.cursors = true
        fake.activity[3] = ["consoleMessages": twoErrors]
        let dispatcher = try makeDispatcher(fake, mailbox: mailbox)
        dispatcher.isSafariRunning = { false }
        let result = try await dispatcher.call(name: "navigate", params: navigate(tab: 3))
        XCTAssertEqual(fake.events, ["navigate"])
        XCTAssertNil(field(result, "consoleMessages"))
        XCTAssertNil(field(result, "pageDiff"))
    }

    /// Off (the seam other tests use): `navigate` makes no extra hop either.
    func testActivity_disabled_navigateMakesNoHop() async throws {
        let fake = FakeExtension([:])
        fake.cursors = true
        let dispatcher = try makeDispatcher(fake)
        dispatcher.pageDiffEnabled = false
        _ = try await dispatcher.call(name: "navigate", params: navigate(tab: 3))
        XCTAssertEqual(fake.events, ["navigate"])
    }

    /// A result filed for being over the inline budget keeps the activity
    /// fields inline: they are added after the result is fitted, never filed.
    func testActivity_filedResult_keepsTheFieldsInline() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": twoErrors]
        fake.results["form_input"] = .object(["applied": .bool(true), "big": .string(String(repeating: "x", count: 5_000))])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.inlineTextLimit = 1_000
        let result = try await dispatcher.call(name: "form_input", params: formInput())
        XCTAssertNotNil(field(result, "fullOutputPath"), "the result is filed")
        XCTAssertNil(field(result, "big"))
        XCTAssertEqual(field(result, "consoleMessages"), twoErrors)
        XCTAssertTrue(ToolDispatcher.dispatcherFields.isSuperset(of: ["consoleMessages", "failedRequests"]))
    }

    /// The activity fields count against the text budget: with them, a diff
    /// that would otherwise fit is saved.
    func testActivity_chargedToTheBudgetBeforeTheDiff() async throws {
        func run(report: Bool) async throws -> JSONValue {
            let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
            fake.cursors = true
            if report { fake.activity[7] = ["consoleMessages": twoErrors, "failedRequests": oneFailure] }
            let dispatcher = try makeDispatcher(fake)
            dispatcher.inlineTextLimit = 700
            return try await dispatcher.call(name: "form_input", params: formInput())
        }
        let without = try await run(report: false)
        XCTAssertNil(field(without, "pageDiffPath"))
        let with = try await run(report: true)
        XCTAssertNotNil(field(with, "consoleMessages"))
        XCTAssertNotNil(field(with, "pageDiffPath"), "the activity left too little for the diff: \(with)")
    }

    /// A batch saved whole keeps the activity fields in its stand-in.
    func testActivity_batchSavedWhole_keepsTheFields() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.cursors = true
        fake.activity[7] = ["consoleMessages": twoErrors]
        fake.results["javascript_tool"] = .object(["result": .string(String(repeating: "r", count: 900)), "method": .string("eval")])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.inlineTextLimit = 1_000
        dispatcher.batchCeilingMargin = 0
        let step: JSONValue = .object(["name": .string("javascript_tool"), "input": .object([
            "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(7)])])
        let result = try await dispatcher.call(name: "browser_batch", params: .object(["actions": .array([step, step, step])]))
        XCTAssertEqual(field(result, "steps"), .int(3), "the batch is saved whole: \(result)")
        XCTAssertEqual(field(result, "consoleMessages"), batchValue(twoErrors, tab: 7))
    }

    /// A client cannot send the activity sentinels either.
    func testClientActivitySentinelsAreStripped() {
        XCTAssertEqual(MCPServer.sanitizeMCPArguments(.object([
            "tabId": .int(1), "_activity": .bool(true), "_activitySince": .string("e:1")
        ])), .object(["tabId": .int(1)]))
    }
}
