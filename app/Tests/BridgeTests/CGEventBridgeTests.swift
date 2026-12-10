import CoreGraphics
import XCTest
@testable import ClaudeSafariConnector

/// Sanity-checks the static keycode table and the permission-gate behaviour.
/// We can't post real events from xctest (the runner has no Accessibility
/// grant), but we can verify the bridge throws cleanly when not permitted
/// and that the keycode lookup table is correct against published kVK_*
/// values in `<HIToolbox/Events.h>`.
final class CGEventBridgeTests: XCTestCase {

    override func tearDown() {
        super.tearDown()
        PermissionsHelper.accessibilityOverride = nil
    }

    // MARK: - Keycode mapping

    func testCommonKeysHaveExpectedKeyCodes() {
        // Spot-check a handful of well-known kVK values.
        XCTAssertEqual(CGEventBridge.keyCodeMap["return"], 0x24)
        XCTAssertEqual(CGEventBridge.keyCodeMap["enter"], 0x24)
        XCTAssertEqual(CGEventBridge.keyCodeMap["tab"], 0x30)
        XCTAssertEqual(CGEventBridge.keyCodeMap["space"], 0x31)
        XCTAssertEqual(CGEventBridge.keyCodeMap["backspace"], 0x33)
        XCTAssertEqual(CGEventBridge.keyCodeMap["delete"], 0x33)
        XCTAssertEqual(CGEventBridge.keyCodeMap["escape"], 0x35)
        XCTAssertEqual(CGEventBridge.keyCodeMap["esc"], 0x35)
    }

    func testArrowKeyCodes() {
        XCTAssertEqual(CGEventBridge.keyCodeMap["left"], 0x7B)
        XCTAssertEqual(CGEventBridge.keyCodeMap["right"], 0x7C)
        XCTAssertEqual(CGEventBridge.keyCodeMap["down"], 0x7D)
        XCTAssertEqual(CGEventBridge.keyCodeMap["up"], 0x7E)
    }

    func testLetterKeyCodesForCommonShortcuts() {
        XCTAssertEqual(CGEventBridge.keyCodeMap["a"], 0x00)
        XCTAssertEqual(CGEventBridge.keyCodeMap["c"], 0x08)
        XCTAssertEqual(CGEventBridge.keyCodeMap["v"], 0x09)
    }

    func testKeyCodeForNameIsCaseInsensitive() throws {
        let bridge = CGEventBridge(sleeper: { _ in })
        XCTAssertEqual(try bridge.keyCode(forName: "Return"), 0x24)
        XCTAssertEqual(try bridge.keyCode(forName: "ESC"), 0x35)
    }

    func testKeyCodeForUnknownNameThrows() {
        let bridge = CGEventBridge(sleeper: { _ in })
        XCTAssertThrowsError(try bridge.keyCode(forName: "frobnitz")) { error in
            guard case .unsupportedKey(let name) = error as? BridgeError else {
                XCTFail("expected unsupportedKey, got \(error)")
                return
            }
            XCTAssertEqual(name, "frobnitz")
        }
    }

    // MARK: - M-01: shifted-punctuation decode
    //
    // Shifted punctuation like `?`, `:`, `/`, `|` was previously rejected
    // with `unsupportedKey`. The decode-only path now returns
    // `(baseKeyCode, .maskShift)` so the dispatcher can OR the implicit
    // flag into any user-specified modifiers and `cmd+?` cleanly resolves
    // to `cmd+shift+/`.

    /// Bare slash and other unshifted punctuation no longer throw —
    /// they decode to a base key with no implicit modifiers.
    func testDecodeKeyName_unshiftedPunctuation() throws {
        // No implicit shift required.
        let (slashKey, slashFlags) = try CGEventBridge.decodeKeyName("/")
        XCTAssertEqual(slashKey, 0x2C)
        XCTAssertEqual(slashFlags.rawValue, 0)

        let (semiKey, semiFlags) = try CGEventBridge.decodeKeyName(";")
        XCTAssertEqual(semiKey, 0x29)
        XCTAssertEqual(semiFlags.rawValue, 0)

        let (commaKey, commaFlags) = try CGEventBridge.decodeKeyName(",")
        XCTAssertEqual(commaKey, 0x2B)
        XCTAssertEqual(commaFlags.rawValue, 0)
    }

    /// Shifted punctuation decomposes into base key + implicit shift.
    func testDecodeKeyName_shiftedPunctuation() throws {
        let (qmKey, qmFlags) = try CGEventBridge.decodeKeyName("?")
        XCTAssertEqual(qmKey, 0x2C, "question-mark base key = kVK_ANSI_Slash")
        XCTAssertEqual(qmFlags, .maskShift)

        let (colonKey, colonFlags) = try CGEventBridge.decodeKeyName(":")
        XCTAssertEqual(colonKey, 0x29, "colon base key = kVK_ANSI_Semicolon")
        XCTAssertEqual(colonFlags, .maskShift)

        let (pipeKey, pipeFlags) = try CGEventBridge.decodeKeyName("|")
        XCTAssertEqual(pipeKey, 0x2A, "pipe base key = kVK_ANSI_Backslash")
        XCTAssertEqual(pipeFlags, .maskShift)

        let (tildeKey, tildeFlags) = try CGEventBridge.decodeKeyName("~")
        XCTAssertEqual(tildeKey, 0x32, "tilde base key = kVK_ANSI_Grave")
        XCTAssertEqual(tildeFlags, .maskShift)
    }

    /// Shifted top-row digits — `!`, `@`, `#`, `$`, `%`, `^`, `&`, `*`,
    /// `(`, `)` — all map to digit base keys + shift.
    func testDecodeKeyName_shiftedTopRow() throws {
        let cases: [(String, CGKeyCode)] = [
            ("!", 0x12), ("@", 0x13), ("#", 0x14), ("$", 0x15),
            ("%", 0x17), ("^", 0x16), ("&", 0x1A), ("*", 0x1C),
            ("(", 0x19), (")", 0x1D)
        ]
        for (name, expectedKey) in cases {
            let (key, flags) = try CGEventBridge.decodeKeyName(name)
            XCTAssertEqual(key, expectedKey, "\(name) base key")
            XCTAssertEqual(flags, .maskShift, "\(name) implicit shift")
        }
    }

    /// `_`, `+`, `{`, `}`, `"`, `<`, `>` complete the shifted-punctuation
    /// coverage.
    func testDecodeKeyName_shiftedExtended() throws {
        let cases: [(String, CGKeyCode)] = [
            ("_",  0x1B),
            ("+",  0x18),
            ("{",  0x21),
            ("}",  0x1E),
            ("\"", 0x27),
            ("<",  0x2B),
            (">",  0x2F)
        ]
        for (name, expectedKey) in cases {
            let (key, flags) = try CGEventBridge.decodeKeyName(name)
            XCTAssertEqual(key, expectedKey, "\(name) base key")
            XCTAssertEqual(flags, .maskShift, "\(name) implicit shift")
        }
    }

    /// Letters and digits decode with no implicit modifier — `A` stays
    /// equivalent to `a` (case is composed via explicit `shift+` modifier).
    func testDecodeKeyName_lettersStayUnshifted() throws {
        let (lower, lowerFlags) = try CGEventBridge.decodeKeyName("a")
        XCTAssertEqual(lower, 0x00)
        XCTAssertEqual(lowerFlags.rawValue, 0)
        let (upper, upperFlags) = try CGEventBridge.decodeKeyName("A")
        XCTAssertEqual(upper, 0x00)
        XCTAssertEqual(upperFlags.rawValue, 0)
    }

    /// Multi-character key names that aren't in the table still throw
    /// `unsupportedKey` — the fall-through only applies to single-char
    /// piece + no modifiers in `parseKeySequence` (dispatcher level).
    func testDecodeKeyName_unknownStillThrows() {
        XCTAssertThrowsError(try CGEventBridge.decodeKeyName("nonsense")) { error in
            guard case .unsupportedKey = error as? BridgeError else {
                XCTFail("expected unsupportedKey, got \(error)")
                return
            }
        }
    }

    /// `keyCode(forName:)` still throws for shifted-punctuation names
    /// because the historical API doesn't return implicit modifiers.
    /// Callers needing shift-aware decoding must use `decodeKeyName`.
    func testKeyCodeForName_shiftedPunctuationStillThrows() {
        let bridge = CGEventBridge(sleeper: { _ in })
        XCTAssertThrowsError(try bridge.keyCode(forName: "?")) { error in
            guard case .unsupportedKey = error as? BridgeError else {
                XCTFail("expected unsupportedKey from keyCode(forName: \"?\"), got \(error)")
                return
            }
        }
    }

    /// `keyCode(forName:)` DOES resolve the unshifted base punctuation
    /// (added in the same pass that introduced `keyDecodeMap`) — `/` and
    /// `;` are valid base-key names now.
    func testKeyCodeForName_unshiftedPunctuationResolves() throws {
        let bridge = CGEventBridge(sleeper: { _ in })
        XCTAssertEqual(try bridge.keyCode(forName: "/"), 0x2C)
        XCTAssertEqual(try bridge.keyCode(forName: ";"), 0x29)
        XCTAssertEqual(try bridge.keyCode(forName: ","), 0x2B)
        XCTAssertEqual(try bridge.keyCode(forName: "."), 0x2F)
    }

    // MARK: - Permission gating
    //
    // The bridge requires a target PID in every method signature (for
    // keyboard routing via `postToPid` and for logging). Mouse actions
    // deliver via the HID event tap, not postToPid, but the permission
    // check runs BEFORE any post, so these tests pass an arbitrary
    // placeholder PID — the bridge always throws before reaching the
    // post call when permission is denied.
    private let placeholderPid: pid_t = 99999

    /// The error `body` throws, or nil when it returns.
    private func thrownError(_ body: () async throws -> Void) async -> Error? {
        do {
            try await body()
            return nil
        } catch {
            return error
        }
    }

    /// A bridge for the permission tests: every recorder is installed, so even
    /// a regression that skipped the permission check could post nothing real.
    private func recordingBridge() -> CGEventBridge {
        let bridge = CGEventBridge(sleeper: { _ in })
        bridge.mouseEventRecorderForTest = { _, _, _, _ in }
        bridge.keyEventRecorderForTest = { _ in }
        bridge.cursorWarpRecorderForTest = { _ in }
        return bridge
    }

    func testEveryInputActionThrowsWhenAccessibilityDenied() async {
        PermissionsHelper.accessibilityOverride = false
        let bridge = recordingBridge()
        let pid = placeholderPid
        let actions: [(String, () async throws -> Void)] = [
            ("leftClick", { try await bridge.leftClick(at: .zero, targetPid: pid) }),
            ("rightClick", { try await bridge.rightClick(at: .zero, targetPid: pid) }),
            ("doubleClick", { try await bridge.doubleClick(at: .zero, targetPid: pid) }),
            ("tripleClick", { try await bridge.tripleClick(at: .zero, targetPid: pid) }),
            ("mouseMove", { try await bridge.mouseMove(to: .zero, targetPid: pid) }),
            ("scroll", { try await bridge.scroll(at: .zero, deltaY: 1, targetPid: pid) }),
            ("mouseDrag", { try await bridge.mouseDrag(from: .zero, to: .zero, targetPid: pid) }),
            ("type", { try await bridge.type(text: "hello", targetPid: pid) }),
            ("pressKey", { try await bridge.pressKey(0x24, targetPid: pid) })
        ]
        for (name, action) in actions {
            let error = await thrownError(action)
            XCTAssertEqual(error as? BridgeError, .accessibilityDenied, name)
        }
    }

    func testPressKeyRejectsZeroTimes() async {
        PermissionsHelper.accessibilityOverride = true
        let bridge = recordingBridge()
        let error = await thrownError { try await bridge.pressKey(0x24, times: 0, targetPid: placeholderPid) }
        guard case .invalidInput? = error as? BridgeError else {
            XCTFail("expected invalidInput, got \(String(describing: error))")
            return
        }
    }

    // MARK: - Multi-event mouseDrag (real OS drag sequence)
    //
    // The drag must emit a genuine OS drag — mouseDown at start, a stream of
    // interpolated mouseDragged steps from start→end, then mouseUp at end —
    // not a single mouseDragged jump. The `mouseEventRecorderForTest` seam
    // captures the exact `(type, location)` sequence without posting real
    // CGEvents (the test runner has no Accessibility grant and we must not
    // move the developer's cursor).

    /// The drag emits mouseDown → N×mouseDragged → mouseUp, with the down at
    /// the start point, the up at the end point, and the dragged events
    /// strictly increasing from start toward end (the last landing on end).
    func testMouseDrag_emitsDownDraggedUpSequence() async throws {
        PermissionsHelper.accessibilityOverride = true
        let bridge = CGEventBridge(sleeper: { _ in })
        var recorded: [(type: CGEventType, point: CGPoint, flags: CGEventFlags)] = []
        bridge.mouseEventRecorderForTest = { type, point, flags, _ in
            recorded.append((type, point, flags))
        }
        let start = CGPoint(x: 100, y: 100)
        let end = CGPoint(x: 300, y: 200)
        try await bridge.mouseDrag(from: start, to: end, modifiers: [], targetPid: placeholderPid)

        let steps = CGEventBridge.dragInterpolationSteps
        // 1 down + N dragged + 1 up.
        XCTAssertEqual(recorded.count, steps + 2,
                       "drag must emit 1 mouseDown + \(steps) mouseDragged + 1 mouseUp")
        XCTAssertEqual(recorded.first?.type, .leftMouseDown, "first event must be mouseDown")
        XCTAssertEqual(recorded.first?.point, start, "mouseDown must be at the start point")
        XCTAssertEqual(recorded.last?.type, .leftMouseUp, "last event must be mouseUp")
        XCTAssertEqual(recorded.last?.point, end, "mouseUp must be at the end point")

        // The middle events must all be mouseDragged.
        let middle = recorded.dropFirst().dropLast()
        XCTAssertEqual(middle.count, steps, "there must be exactly \(steps) mouseDragged events")
        XCTAssertTrue(middle.allSatisfy { $0.type == .leftMouseDragged },
                      "all intermediate events must be mouseDragged")

        // The dragged points must progress monotonically from start to end,
        // with the final dragged event landing exactly on the endpoint.
        let draggedPoints = middle.map { $0.point }
        for (i, p) in draggedPoints.enumerated() where i > 0 {
            let prev = draggedPoints[i - 1]
            XCTAssertGreaterThan(p.x, prev.x, "drag x must increase toward end")
            XCTAssertGreaterThan(p.y, prev.y, "drag y must increase toward end")
        }
        XCTAssertEqual(draggedPoints.last, end,
                       "the final mouseDragged must land on the end point")
    }

    /// Modifiers supplied to the drag are applied to the synthesized events.
    /// The recorder now captures each event's `CGEventFlags`, so we assert BOTH
    /// that the drag still produces the full sequence (a modifier-induced
    /// event-construction regression would change the count) AND that the
    /// requested modifier mask is actually written onto the events (by
    /// `makeMouseEvent`, which `mouseDrag`'s `mkEvent` calls): without it the
    /// recorded flags would not contain the requested mask and this test would
    /// fail.
    func testMouseDrag_withModifiers_stillEmitsFullSequence() async throws {
        PermissionsHelper.accessibilityOverride = true
        let bridge = CGEventBridge(sleeper: { _ in }, modifierState: { [] })
        let modifiers: CGEventFlags = [.maskShift, .maskCommand]
        var recorded: [(type: CGEventType, point: CGPoint, flags: CGEventFlags)] = []
        bridge.mouseEventRecorderForTest = { type, point, flags, _ in
            recorded.append((type, point, flags))
        }
        try await bridge.mouseDrag(
            from: CGPoint(x: 10, y: 10),
            to: CGPoint(x: 20, y: 20),
            modifiers: modifiers,
            targetPid: placeholderPid
        )
        XCTAssertEqual(recorded.count, CGEventBridge.dragInterpolationSteps + 2,
                       "modifier-bearing drag must still emit the full down/dragged/up sequence")

        // The requested modifier mask must be applied to the synthesized
        // events. Assert on (at least) the mouseDown — the event that opens the
        // drag gesture — and confirm every recorded event carries the mask.
        guard let down = recorded.first else {
            XCTFail("expected at least one recorded event")
            return
        }
        XCTAssertEqual(down.type, .leftMouseDown, "first recorded event must be the mouseDown")
        let modifierBits = { (flags: CGEventFlags) in flags.intersection(CGEventBridge.inheritableModifierMask) }
        XCTAssertEqual(modifierBits(down.flags), modifiers,
                       "the mouseDown's modifier flags must equal the requested modifier mask")
        XCTAssertTrue(recorded.allSatisfy { modifierBits($0.flags) == modifiers },
                      "every drag event must carry the requested modifier mask")
    }

    /// Degenerate drag (start == end): still emits a well-formed sequence so
    /// click-like degenerate drags don't crash or no-op the down/up.
    func testMouseDrag_zeroLengthDrag_stillEmitsDownAndUp() async throws {
        PermissionsHelper.accessibilityOverride = true
        let bridge = CGEventBridge(sleeper: { _ in })
        var recorded: [(type: CGEventType, point: CGPoint, flags: CGEventFlags)] = []
        bridge.mouseEventRecorderForTest = { type, point, flags, _ in
            recorded.append((type, point, flags))
        }
        let p = CGPoint(x: 50, y: 50)
        try await bridge.mouseDrag(from: p, to: p, modifiers: [], targetPid: placeholderPid)
        XCTAssertEqual(recorded.first?.type, .leftMouseDown)
        XCTAssertEqual(recorded.last?.type, .leftMouseUp)
        XCTAssertEqual(recorded.count, CGEventBridge.dragInterpolationSteps + 2)
        XCTAssertTrue(recorded.allSatisfy { $0.point == p },
                      "zero-length drag keeps every event at the same point")
    }

    // MARK: - Button hold (down → hold → up) ordering
    //
    // WebKit asks the system which buttons are pressed when it HANDLES an
    // event, so the bridge keeps the button down between the press and the
    // release. These tests record events, sleeps and cursor warps into ONE
    // ordered timeline; the injected sleeper only records (nothing waits).

    private enum Step: Equatable {
        case event(CGEventType, CGPoint, Int64)
        case sleep(TimeInterval)
        case warp(CGPoint)
    }

    private static let hold = CGEventBridge.buttonHoldInterval
    private static let settle = CGEventBridge.cursorSettleInterval

    /// Runs `action` against a bridge whose events, sleeps and warps all land
    /// in one ordered log. The trailing cursor-restore warp (present only when
    /// the host could snapshot a cursor position) is split off and returned
    /// separately so tests can assert it comes last.
    ///
    /// `trackClickState: false` records every click state as 0 (the drag and
    /// move events do not set one explicitly, so their default is not asserted).
    private func runTimeline(
        trackClickState: Bool = true,
        _ action: (CGEventBridge) async throws -> Void
    ) async rethrows -> (steps: [Step], restoredCursorLast: Bool) {
        PermissionsHelper.accessibilityOverride = true
        var log: [Step] = []
        let bridge = CGEventBridge(sleeper: { log.append(.sleep($0)) })
        let tracked: Set<CGEventType> = [.leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp]
        bridge.mouseEventRecorderForTest = { type, point, _, clickState in
            let state = (trackClickState && tracked.contains(type)) ? clickState : 0
            log.append(.event(type, point, state))
        }
        bridge.cursorWarpRecorderForTest = { log.append(.warp($0)) }
        try await action(bridge)
        // The cursor restore is the last thing performWithCursorRestore does:
        // `sleep(settle)` then (if a position was snapshotted) one warp.
        var restored = false
        if isWarp(log.last), log.count >= 2, log[log.count - 2] == .sleep(Self.settle) {
            log.removeLast()
            restored = true
        }
        return (log, restored)
    }

    /// The settle sleep is always the very last step once the restore warp is
    /// split off, i.e. restore never precedes the final mouseUp.
    private func assertEndsWithSettle(_ steps: [Step], file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(steps.last, .sleep(Self.settle), "cursor settle must follow the final event",
                       file: file, line: line)
    }

    /// The pause lengths are the measured ones: 30 ms button hold, 8 ms
    /// between drag moves, 10 ms cursor settle.
    func testPauseLengthsAreUnchanged() {
        XCTAssertEqual(CGEventBridge.buttonHoldInterval, 0.030)
        XCTAssertEqual(CGEventBridge.dragStepInterval, 0.008)
        XCTAssertEqual(CGEventBridge.cursorSettleInterval, 0.010)
        XCTAssertEqual(CGEventBridge.dragInterpolationSteps, 8)
    }

    func testLeftClick_holdsButtonBetweenDownAndUp_thenSettlesBeforeRestore() async throws {
        let p = CGPoint(x: 40, y: 60)
        let result = try await runTimeline { try await $0.leftClick(at: p, targetPid: placeholderPid) }
        XCTAssertEqual(result.steps, [
            .warp(p),
            .event(.mouseMoved, p, 0),
            .event(.leftMouseDown, p, 1),
            .sleep(Self.hold),
            .event(.leftMouseUp, p, 1),
            .sleep(Self.settle)
        ])
    }

    func testRightClick_holdsButtonBetweenDownAndUp() async throws {
        let p = CGPoint(x: 5, y: 6)
        let result = try await runTimeline { try await $0.rightClick(at: p, targetPid: placeholderPid) }
        XCTAssertEqual(result.steps, [
            .warp(p),
            .event(.mouseMoved, p, 0),
            .event(.rightMouseDown, p, 1),
            .sleep(Self.hold),
            .event(.rightMouseUp, p, 1),
            .sleep(Self.settle)
        ])
    }

    func testDoubleClick_holdsEachClick_keepsClickStateSequence() async throws {
        let p = CGPoint(x: 7, y: 8)
        let result = try await runTimeline { try await $0.doubleClick(at: p, targetPid: placeholderPid) }
        XCTAssertEqual(result.steps, [
            .warp(p),
            .event(.mouseMoved, p, 0),
            .event(.leftMouseDown, p, 1),
            .sleep(Self.hold),
            .event(.leftMouseUp, p, 1),
            .sleep(Self.hold),
            .event(.leftMouseDown, p, 2),
            .sleep(Self.hold),
            .event(.leftMouseUp, p, 2),
            .sleep(Self.settle)
        ])
        XCTAssertLessThan(totalSleep(result.steps), 0.5, "must stay inside the default double-click interval")
    }

    func testTripleClick_holdsEachClick_keepsClickStateSequence() async throws {
        let p = CGPoint(x: 9, y: 10)
        let result = try await runTimeline { try await $0.tripleClick(at: p, targetPid: placeholderPid) }
        let clickEvents = result.steps.compactMap { step -> (CGEventType, Int64)? in
            if case let .event(type, _, state) = step, type != .mouseMoved { return (type, state) }
            return nil
        }
        XCTAssertEqual(clickEvents.map { $0.0 },
                       [.leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp])
        XCTAssertEqual(clickEvents.map { $0.1 }, [1, 1, 2, 2, 3, 3])
        // Every mouseDown is followed immediately by a hold, then its mouseUp.
        for (index, step) in result.steps.enumerated() {
            guard case let .event(type, _, _) = step, type == .leftMouseDown else { continue }
            XCTAssertEqual(result.steps.dropFirst(index + 1).first, .sleep(Self.hold),
                           "a hold must directly follow every mouseDown")
            if case .event(.leftMouseUp, _, _)? = result.steps.dropFirst(index + 2).first {} else {
                XCTFail("the matching mouseUp must directly follow the hold")
            }
        }
        XCTAssertLessThan(totalSleep(result.steps), 0.5, "must stay inside the default double-click interval")
        assertEndsWithSettle(result.steps)
    }

    func testDrag_holdsAfterDown_pacesMoves_holdsBeforeUp() async throws {
        let start = CGPoint(x: 0, y: 0)
        let end = CGPoint(x: 80, y: 80)
        let result = try await runTimeline(trackClickState: false) {
            try await $0.mouseDrag(from: start, to: end, targetPid: placeholderPid)
        }
        let steps = CGEventBridge.dragInterpolationSteps
        var expected: [Step] = [.warp(start), .event(.leftMouseDown, start, 0), .sleep(Self.hold)]
        for index in 1...steps {
            let t = Double(index) / Double(steps)
            let point = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
            if index > 1 { expected.append(.sleep(CGEventBridge.dragStepInterval)) }
            expected.append(.warp(point))
            expected.append(.event(.leftMouseDragged, point, 0))
        }
        expected.append(.sleep(Self.hold))
        expected.append(.event(.leftMouseUp, end, 0))
        expected.append(.sleep(Self.settle))
        XCTAssertEqual(result.steps, expected)
        XCTAssertLessThan(totalSleep(result.steps), 0.25, "a default drag must add well under 250 ms")
    }

    func testCursorRestoreComesAfterFinalMouseUp() async throws {
        let p = CGPoint(x: 1, y: 2)
        PermissionsHelper.accessibilityOverride = true
        var log: [Step] = []
        let bridge = CGEventBridge(sleeper: { log.append(.sleep($0)) })
        bridge.mouseEventRecorderForTest = { type, point, _, state in log.append(.event(type, point, state)) }
        bridge.cursorWarpRecorderForTest = { log.append(.warp($0)) }
        try await bridge.leftClick(at: p, targetPid: placeholderPid)
        guard let upIndex = log.lastIndex(of: .event(.leftMouseUp, p, 1)) else {
            XCTFail("no mouseUp recorded")
            return
        }
        let tail = Array(log.suffix(from: upIndex + 1))
        // Nothing but the settle sleep and (when a cursor position could be
        // snapshotted) the restore warp may follow the final mouseUp, in that order.
        XCTAssertTrue(tail == [.sleep(Self.settle)]
                      || (tail.count == 2 && tail.first == .sleep(Self.settle) && isWarp(tail.last)),
                      "unexpected tail after final mouseUp: \(tail)")
        // And no warp other than the initial one precedes the up.
        XCTAssertEqual(log.prefix(upIndex).filter { self.isWarp($0) }.count, 1)
    }

    private func isWarp(_ step: Step?) -> Bool {
        if case .warp? = step { return true }
        return false
    }

    private func totalSleep(_ steps: [Step]) -> TimeInterval {
        steps.reduce(0) { acc, step in
            if case let .sleep(duration) = step { return acc + duration }
            return acc
        }
    }
}
