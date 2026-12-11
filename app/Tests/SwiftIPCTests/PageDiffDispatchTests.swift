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
/// result. The settle wait goes through `settleSleep`, which records the
/// duration and returns at once.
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

        /// The fake's hash: the text itself (the real one is SHA-256 in TS).
        var text: String { lines.joined(separator: "\n") }
    }

    /// A snapshot hop's scripted answer.
    enum Answer {
        case page(Page)
        case error(MailboxErrorCode)
    }

    /// Answers the dispatcher's hops and records them in order: `snapshot
    /// <tab>` / `snapshot <tab> since` for snapshot hops, the tool name for
    /// everything else, and `settle <ns>` for the settle wait.
    final class FakeExtension: @unchecked Sendable {
        private let lock = NSLock()
        private var answers: [Int64: [Answer]]
        private var log: [String] = []
        /// What every non-snapshot request returns, by tool name.
        var results: [String: JSONValue] = [:]
        /// Tools whose request throws this error.
        var failures: [String: ToolDispatcher.DispatchError] = [:]

        init(_ answers: [Int64: [Answer]]) {
            self.answers = answers
        }

        var events: [String] { lock.withLock { log } }

        func record(_ event: String) {
            lock.withLock { log.append(event) }
        }

        func handle(_ name: String, _ params: JSONValue) throws -> JSONValue {
            guard case let .object(obj) = params else { return .object([:]) }
            if name == "read_page", obj["_snapshot"] == .bool(true) {
                return try snapshot(obj)
            }
            record(name)
            if let error = failures[name] { throw error }
            return results[name] ?? .object(["ok": .bool(true)])
        }

        private func snapshot(_ obj: [String: JSONValue]) throws -> JSONValue {
            guard case let .int(tabId)? = obj["tabId"] else { throw ToolDispatcher.DispatchError.internalError("no tabId") }
            var since: String?
            if case let .string(hash)? = obj["_since"] { since = hash }
            let answer: Answer? = lock.withLock {
                log.append(since == nil ? "snapshot \(tabId)" : "snapshot \(tabId) since")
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
                throw ToolDispatcher.DispatchError.toolError(code, "failed", nil, nil)
            case .page(let page)?:
                var result: [String: JSONValue] = [
                    "lineCount":  .int(Int64(page.lines.count)),
                    "truncated":  .bool(page.truncated),
                    "url":        .string(page.url),
                    "title":      .string(page.title),
                    "documentId": page.documentId,
                    "hash":       .string(page.text)
                ]
                if since == page.text { result["unchanged"] = .bool(true) } else { result["lines"] = .string(page.text) }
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
                                window: ToolDispatcherTests.FakeWindowBridge? = nil) throws -> ToolDispatcher {
        let mailbox = IPCMailbox(socketURL: tmpDir.appendingPathComponent("t.sock"), timeoutScheduler: { _, _ in })
        let dispatcher = ToolDispatcher(mailbox: mailbox, registry: try ToolRegistry(bundle: .main),
                                        inputBridge: input, windowBridge: window, mcpUuid: "MCPUUID00001")
        dispatcher.dispatchViaSafariOverride = { name, params in try fake.handle(name, params) }
        dispatcher.settleSleep = { fake.record("settle \($0)") }
        dispatcher.pageReadStore.directoryOverride = tmpDir.appendingPathComponent("page-reads")
        dispatcher.pageReadStore.nowOverride = Date(timeIntervalSince1970: 1_700_000_000)
        return dispatcher
    }

    private let checkbox = [
        #"{"refId":"ref_1","tagName":"BODY","role":"body","name":"","attributes":{}}"#,
        #"  {"refId":"ref_2","tagName":"H1","role":"h1","name":"Form","attributes":{}}"#,
        #"  {"refId":"ref_3","tagName":"INPUT","role":"input","name":"Agree","value":"on","attributes":{"type":"checkbox"}}"#,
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

    // MARK: - Order and round trips

    /// before → action → settle (400 ms) → after (with `_since`), one hop each.
    func testCallOrder_beforeActionSettleAfter() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.results["form_input"] = .object(["applied": .bool(true)])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input", "settle 400000000", "snapshot 7 since"])
        XCTAssertEqual(ToolDispatcher.settleNanoseconds, 400_000_000)
        XCTAssertEqual(field(result, "applied"), .bool(true))
        XCTAssertEqual(pageDiff(result), """
            [diff — 25% changed]
              {"refId":"ref_1","tagName":"BODY","role":"body","name":"","attributes":{}}
                {"refId":"ref_2","tagName":"H1","role":"h1","name":"Form","attributes":{}}
            -   {"refId":"ref_3","tagName":"INPUT","role":"input","name":"Agree","value":"on","attributes":{"type":"checkbox"}}
            +   {"refId":"ref_3","tagName":"INPUT","role":"input","name":"Agree","value":"on","attributes":{"type":"checkbox"},"state":{"checked":true}}
                {"refId":"ref_4","tagName":"BUTTON","role":"button","name":"Submit","attributes":{}}
            """)
        XCTAssertEqual(pageDiff(result), checkboxDiff)
        XCTAssertNil(field(result, "pageDiffPath"))
    }

    /// Every acting tool and `computer` action makes exactly two snapshot hops.
    func testEveryActingCall_makesTwoSnapshotHops() async throws {
        var calls: [(String, [String: JSONValue])] = ToolDispatcher.pageDiffComputerActions.sorted().map {
            ("computer", ["action": .string($0), "tabId": .int(3)])
        }
        calls += [
            ("form_input", ["ref": .string("ref_1"), "value": .string("x"), "tabId": .int(3)]),
            ("file_upload", ["paths": .array([.string("/x")]), "ref": .string("ref_1"), "tabId": .int(3)]),
            ("upload_image", ["imageId": .string("img"), "ref": .string("ref_1"), "tabId": .int(3)]),
            ("javascript_tool", ["action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(3)])
        ]
        for (tool, params) in calls {
            let fake = FakeExtension([3: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
            let result = try await makeDispatcher(fake).call(name: tool, params: .object(params))
            let label = "\(tool) \(params["action"].map { "\($0)" } ?? "")"
            XCTAssertEqual(fake.events.filter { $0.hasPrefix("snapshot") }, ["snapshot 3", "snapshot 3 since"], label)
            XCTAssertEqual(pageDiff(result), "(no changes)", label)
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
        XCTAssertEqual(fake.events, ["snapshot 3", "computer", "settle 400000000", "snapshot 3 since"])
        XCTAssertEqual(window.resizeCalls.count, 1)
        XCTAssertTrue(pageDiff(result)?.hasPrefix("[diff — 25% changed]\n") == true)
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
            ("navigate", ["url": .string("https://x.test/"), "tabId": .int(3)]),
            ("gif_creator", ["action": .string("start_recording"), "tabId": .int(3)]),
            ("shortcuts_list", ["tabId": .int(3)]),
            ("shortcuts_execute", ["tabId": .int(3)]),
            ("switch_browser", [:])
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
            .object(["name": .string("form_input"), "input": formInput(tab: 2)]),
            .object(["name": .string("computer"), "input": .object(["action": .string("key"), "text": .string("a"), "tabId": .int(1)])])
        ])]))
        XCTAssertEqual(fake.events, [
            "snapshot 1", "snapshot 9", "snapshot 2",
            "computer", "tabs_create", "javascript_tool", "form_input", "computer",
            "settle 400000000", "snapshot 1 since", "snapshot 2 since"
        ])
        XCTAssertEqual(pageDiff(result), "tab 1:\n" + checkboxDiff + "\ntab 2:\n(no changes)")
        guard case let .array(results)? = field(result, "results") else { return XCTFail("no results") }
        XCTAssertEqual(results.count, 5)
    }

    /// A batch whose acting steps name one tab has no section label, and a
    /// batch that stops at a failing step still gets the diff of what ran.
    func testBatch_stoppedAtAStep_stillGetsTheDiff() async throws {
        let fake = FakeExtension([4: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        fake.failures["javascript_tool"] = .toolError(.invalidParams, "bad", nil, nil)
        let result = try await makeDispatcher(fake).call(name: "browser_batch", params: .object(["actions": .array([
            .object(["name": .string("form_input"), "input": formInput(tab: 4)]),
            .object(["name": .string("javascript_tool"), "input": .object([
                "action": .string("javascript_exec"), "text": .string("1"), "tabId": .int(4)])]),
            .object(["name": .string("form_input"), "input": formInput(tab: 4)])
        ])]))
        XCTAssertEqual(field(result, "stoppedAt"), .int(1))
        XCTAssertEqual(fake.events, ["snapshot 4", "form_input", "javascript_tool", "settle 400000000", "snapshot 4 since"])
        XCTAssertTrue(pageDiff(result)?.hasPrefix("[diff — 25% changed]\n") == true, pageDiff(result) ?? "nil")
    }

    // MARK: - Failures and skips

    /// The action's error is returned unchanged; no settle, no "after" hop.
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

    /// "before" fails: the action still runs, no settle and no "after" hop.
    func testBeforeFails_skipNoteWithItsCode_noAfterHop() async throws {
        for (code, expected) in [(MailboxErrorCode.mailboxTimeout, "mailbox_timeout"), (.tabNotFound, "tab_not_found"),
                                 (.permissionDenied, "permission_denied")] {
            let fake = FakeExtension([7: [.error(code)]])
            let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
            XCTAssertEqual(fake.events, ["snapshot 7", "form_input"], expected)
            XCTAssertEqual(pageDiff(result), "[diff skipped: could not read the page before the action (\(expected))]")
        }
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

    /// `_since` matched: the extension sends no lines, and the page is unchanged.
    func testUnchanged_isNoChanges() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checkbox))]])
        let result = try await makeDispatcher(fake).call(name: "computer", params: .object([
            "action": .string("wait"), "duration": .int(1), "tabId": .int(7)]))
        XCTAssertEqual(pageDiff(result), "(no changes)")
    }

    /// A cut snapshot: both are compared up to the cut, and the header says so.
    func testTruncatedSnapshot_comparesUpToTheCut_andSaysSo() async throws {
        var before = Page(lines: checkbox)
        before.truncated = true
        var after = Page(lines: checked + ["  {\"refId\":\"ref_5\"}"])
        after.truncated = true
        after.lines = Array(after.lines.prefix(4))
        before.lines = Array(before.lines.prefix(3))
        let fake = FakeExtension([7: [.page(before), .page(after)]])
        let result = try await makeDispatcher(fake).call(name: "form_input", params: formInput())
        XCTAssertEqual(pageDiff(result), [
            "[diff — 33% changed; tree truncated — changes past line 3 not shown]",
            "  " + checkbox[0], "  " + checkbox[1], "- " + checkbox[2], "+ " + checked[2]
        ].joined(separator: "\n"))
    }

    /// Cancellation during the settle wait propagates; no "after" hop.
    func testCancellationDuringSettle_propagates() async throws {
        let fake = FakeExtension([7: [.page(Page(lines: checkbox)), .page(Page(lines: checked))]])
        let dispatcher = try makeDispatcher(fake)
        dispatcher.settleSleep = { _ in throw CancellationError() }
        do {
            _ = try await dispatcher.call(name: "form_input", params: formInput())
            XCTFail("expected cancellation")
        } catch is CancellationError {}
        XCTAssertEqual(fake.events, ["snapshot 7", "form_input"])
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
        XCTAssertTrue(saved.hasPrefix("[diff — 25% changed]\n  {\"refId\":\"ref_1\""))
        XCTAssertEqual(Int(bytes), saved.utf8.count)
        XCTAssertTrue(path.hasSuffix(".txt"))
        XCTAssertTrue(path.hasPrefix(tmpDir.appendingPathComponent("page-reads").path))
        XCTAssertEqual(pageDiff(result), "[diff — 25% changed; \(PageDiff.grouped(Int(bytes))) bytes; saved to pageDiffPath]")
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
        XCTAssertTrue(pageDiff(small)?.hasPrefix("[diff — 25% changed]\n") == true)
        let large = try await run(resultBytes: 1_000)
        XCTAssertNotNil(field(large, "pageDiffPath"))
        XCTAssertNotNil(field(large, "note"), "the result itself still fits and is sent")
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
        XCTAssertTrue(pageDiff(result)?.hasPrefix("[diff — 25% changed") == true, pageDiff(result) ?? "nil")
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
        XCTAssertTrue(pageDiff(result)?.hasSuffix("saved to pageDiffPath]") == true, pageDiff(result) ?? "nil")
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
        XCTAssertEqual(fake.events, ["snapshot 7", "computer", "settle 400000000", "snapshot 7 since"])
        XCTAssertTrue(pageDiff(result)?.hasPrefix("[diff — 25% changed]") == true)
    }

    /// A snapshot hop waits at most 8 s, not the 30 s request timeout: the
    /// real mailbox path with an injected timeout scheduler.
    func testSnapshotHop_usesTheEightSecondTimeout() async throws {
        let delays = LockedBox<[TimeInterval]>([])
        let mailbox = IPCMailbox(socketURL: tmpDir.appendingPathComponent("m.sock"), timeoutScheduler: { delay, work in
            delays.mutate { $0.append(delay) }
            work.perform()
        })
        let dispatcher = ToolDispatcher(mailbox: mailbox, registry: try ToolRegistry(bundle: .main), mcpUuid: "MCPUUID00002")
        dispatcher.isSafariRunning = { true }
        dispatcher.dispatchMessageOverride = { _, completion in completion(nil) }
        dispatcher.settleSleep = { _ in XCTFail("no settle when the before hop failed") }
        do {
            _ = try await dispatcher.call(name: "form_input", params: formInput())
            XCTFail("the action times out too")
        } catch let error as ToolDispatcher.DispatchError {
            XCTAssertEqual(error.code, .mailboxTimeout)
            XCTAssertEqual(error.message, "Tool form_input did not respond within 30s")
        }
        XCTAssertEqual(delays.value, [8, 30])
    }
}
