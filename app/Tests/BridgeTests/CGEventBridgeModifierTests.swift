import CoreGraphics
import XCTest
@testable import ClaudeSafariConnector

/// Modifier flags: explicit on every event, nothing left held.
///
/// On device, a native click with `modifiers: "shift+alt+cmd"` left those
/// modifiers held in the HID system state table, and every later `type` /
/// plain `key` event (built from a `.hidSystemState` source with no flags set)
/// arrived as a shift+alt+cmd chord. A real source cannot be put in that state
/// here without posting real events, so `ModifierTable` models it: HID-tap
/// posts set the table to the posted event's flags (last one wins: on device
/// the ctrl of an earlier ctrl+shift click did not survive a later
/// shift+alt+cmd one), `postToPid` posts leave it alone (on device a `cmd+a`
/// did not change it), and every event the bridge builds starts with the
/// table's flags (`simulatedSourceFlagsForTest`). Nothing is posted for real
/// and no test waits: the sleeper and both recorders are injected.
final class CGEventBridgeModifierTests: XCTestCase {

    private let placeholderPid: pid_t = 99999
    private static let shiftAltCmd: CGEventFlags = [.maskShift, .maskAlternate, .maskCommand]

    override func tearDown() {
        super.tearDown()
        PermissionsHelper.accessibilityOverride = nil
    }

    private final class ModifierTable {
        var flags: CGEventFlags
        /// One ordered log of everything the bridge posted.
        var posted: [Posted] = []
        init(_ flags: CGEventFlags = []) { self.flags = flags }
    }

    private enum Posted: Equatable {
        case mouse(CGEventType, CGEventFlags)
        case key(CGEventBridge.RecordedKeyEvent)
    }

    /// The modifier bits of `flags` (the bits the bridge sets explicitly;
    /// the other bits CoreGraphics gives an event are kept and not asserted).
    private static func modifiers(_ flags: CGEventFlags) -> CGEventFlags {
        flags.intersection(CGEventBridge.inheritableModifierMask)
    }

    /// A bridge wired to `table`: both recorders log into it (modifier bits
    /// only) and model the table, events start with its flags added, and the
    /// bridge reads the held modifiers as `userHeld` (the user's real keys)
    /// plus the table. `failOn` makes the post of that mouse event type throw.
    private func modelledBridge(
        _ table: ModifierTable,
        userHeld: CGEventFlags = [],
        failOn failingType: CGEventType? = nil
    ) -> CGEventBridge {
        PermissionsHelper.accessibilityOverride = true
        let bridge = CGEventBridge(sleeper: { _ in }, modifierState: { userHeld.union(table.flags) })
        bridge.simulatedSourceFlagsForTest = { table.flags }
        bridge.cursorWarpRecorderForTest = { _ in }
        bridge.mouseEventRecorderForTest = { type, _, flags, _ in
            if type == failingType { throw BridgeError.invalidInput("simulated post failure") }
            table.posted.append(.mouse(type, Self.modifiers(flags)))
            table.flags = Self.modifiers(flags)
        }
        bridge.keyEventRecorderForTest = { event in
            let recorded = CGEventBridge.RecordedKeyEvent(
                type: event.type,
                keyCode: event.keyCode,
                flags: Self.modifiers(event.flags),
                text: event.text,
                delivery: event.delivery
            )
            table.posted.append(.key(recorded))
            if event.delivery == .hidTap { table.flags = recorded.flags }
        }
        return bridge
    }

    private func mouseFlags(_ posted: [Posted]) -> [CGEventFlags] {
        posted.compactMap { (step: Posted) -> CGEventFlags? in
            if case let .mouse(_, flags) = step { return flags }
            return nil
        }
    }

    private func keyEvents(_ posted: [Posted]) -> [CGEventBridge.RecordedKeyEvent] {
        posted.compactMap { (step: Posted) -> CGEventBridge.RecordedKeyEvent? in
            if case let .key(event) = step { return event }
            return nil
        }
    }

    /// The on-device failure: a shift+alt+cmd click, then `type "hello"` and
    /// plain `Tab` / `Backspace` presses. Every key event must carry no
    /// modifiers, and the modelled table must be empty again after the click.
    func testKeyEventsAfterModifiedClick_carryNoModifiers() throws {
        let table = ModifierTable()
        let bridge = modelledBridge(table)
        try bridge.leftClick(at: CGPoint(x: 10, y: 10), modifiers: Self.shiftAltCmd, targetPid: placeholderPid)
        XCTAssertEqual(mouseFlags(table.posted), [Self.shiftAltCmd, Self.shiftAltCmd, Self.shiftAltCmd],
                       "the click's move, down and up carry exactly the requested modifiers")
        XCTAssertEqual(table.flags, [], "the click must leave no modifier held")

        table.posted = []
        try bridge.type(text: "hello", targetPid: placeholderPid)
        try bridge.pressKey(0x30, modifiers: [], times: 1, targetPid: placeholderPid)
        try bridge.pressKey(0x33, modifiers: [], times: 2, targetPid: placeholderPid)
        let keys = keyEvents(table.posted)
        XCTAssertEqual(keys.count, 10 + 2 + 4)
        XCTAssertEqual(keys.compactMap { $0.text }, ["h", "h", "e", "e", "l", "l", "l", "l", "o", "o"])
        XCTAssertTrue(keys.allSatisfy { $0.flags == [] }, "key events must carry no modifiers: \(keys)")
        XCTAssertTrue(keys.allSatisfy { $0.delivery == .pid(placeholderPid) })
    }

    /// Even when the table still holds modifiers (e.g. left by an older build,
    /// or by a real key the user holds), plain typing carries none of them.
    func testTypeAndPlainKey_neverInheritSourceModifiers() throws {
        let table = ModifierTable(Self.shiftAltCmd)
        let bridge = modelledBridge(table)
        try bridge.type(text: "ab", targetPid: placeholderPid)
        try bridge.pressKey(0x24, modifiers: [], times: 1, targetPid: placeholderPid)
        let keys = keyEvents(table.posted)
        XCTAssertEqual(keys.count, 6)
        XCTAssertTrue(keys.allSatisfy { $0.flags == [] }, "\(keys)")
    }

    /// A chord carries exactly its modifiers on the key-down AND the key-up
    /// (not the table's), and leaves nothing behind for the next event.
    func testChord_carriesExactlyItsModifiers_andNothingRemains() throws {
        let table = ModifierTable([.maskControl])
        let bridge = modelledBridge(table)
        try bridge.pressKey(0x00, modifiers: [.maskCommand], times: 1, targetPid: placeholderPid)
        try bridge.type(text: "Z", targetPid: placeholderPid)
        XCTAssertEqual(keyEvents(table.posted), [
            .init(type: .keyDown, keyCode: 0x00, flags: [.maskCommand], text: nil, delivery: .pid(placeholderPid)),
            .init(type: .keyUp, keyCode: 0x00, flags: [.maskCommand], text: nil, delivery: .pid(placeholderPid)),
            .init(type: .keyDown, keyCode: 0, flags: [], text: "Z", delivery: .pid(placeholderPid)),
            .init(type: .keyUp, keyCode: 0, flags: [], text: "Z", delivery: .pid(placeholderPid))
        ])
        XCTAssertEqual(table.flags, [.maskControl], "a chord posts nothing at the HID tap")
    }

    /// A modified click ends by releasing each modifier it added, last of all
    /// (after the final mouseUp), with `flagsChanged` key-ups posted at the
    /// HID tap; the last release carries what the user held before (nothing).
    func testModifiedClick_releasesEachModifierAfterTheFinalMouseUp() throws {
        let table = ModifierTable()
        let bridge = modelledBridge(table)
        try bridge.doubleClick(at: CGPoint(x: 3, y: 4), modifiers: Self.shiftAltCmd, targetPid: placeholderPid)
        XCTAssertEqual(keyEvents(table.posted), [
            .init(type: .flagsChanged, keyCode: 0x37, flags: [.maskShift, .maskAlternate], text: nil, delivery: .hidTap),
            .init(type: .flagsChanged, keyCode: 0x3A, flags: [.maskShift], text: nil, delivery: .hidTap),
            .init(type: .flagsChanged, keyCode: 0x38, flags: [], text: nil, delivery: .hidTap)
        ])
        let isMouse: (Posted) -> Bool = { if case .mouse = $0 { return true }; return false }
        guard let lastMouse = table.posted.lastIndex(where: isMouse),
              let firstKey = table.posted.firstIndex(where: { !isMouse($0) })
        else {
            XCTFail("expected mouse events and releases")
            return
        }
        XCTAssertLessThan(lastMouse, firstKey, "releases come after the final mouseUp")
        XCTAssertEqual(table.flags, [])
    }

    /// A modified click releases everything it pressed even when a post fails
    /// part-way (here the mouseUp), and the error still reaches the caller.
    func testModifiedClick_releasesEvenWhenALaterPostFails() {
        let table = ModifierTable()
        let bridge = modelledBridge(table, failOn: .leftMouseUp)
        XCTAssertThrowsError(try bridge.leftClick(
            at: CGPoint(x: 1, y: 1), modifiers: [.maskControl, .maskShift], targetPid: placeholderPid
        ))
        XCTAssertEqual(mouseFlags(table.posted), [[.maskControl, .maskShift], [.maskControl, .maskShift]],
                       "the move and the down were posted before the failure")
        XCTAssertEqual(keyEvents(table.posted).map { $0.keyCode }, [0x3B, 0x38])
        XCTAssertEqual(keyEvents(table.posted).last?.flags, [])
        XCTAssertEqual(table.flags, [], "nothing may stay held after the failed click")
    }

    /// Same for a drag whose mouseDragged post fails.
    func testModifiedDrag_releasesEvenWhenALaterPostFails() {
        let table = ModifierTable()
        let bridge = modelledBridge(table, failOn: .leftMouseDragged)
        XCTAssertThrowsError(try bridge.mouseDrag(
            from: .zero, to: CGPoint(x: 9, y: 9), modifiers: [.maskCommand], targetPid: placeholderPid
        ))
        XCTAssertEqual(keyEvents(table.posted).map { $0.keyCode }, [0x37])
        XCTAssertEqual(table.flags, [])
    }

    /// Modifiers the user physically held before the click are theirs: the
    /// click does not release them, and the state ends where it started.
    func testModifiedClick_keepsModifiersTheUserHeld() throws {
        let table = ModifierTable([.maskShift])
        let bridge = modelledBridge(table, userHeld: [.maskShift])
        try bridge.leftClick(at: .zero, modifiers: [.maskShift, .maskCommand], targetPid: placeholderPid)
        XCTAssertEqual(keyEvents(table.posted), [
            .init(type: .flagsChanged, keyCode: 0x37, flags: [.maskShift], text: nil, delivery: .hidTap)
        ])
        XCTAssertEqual(table.flags, [.maskShift])
    }

    /// Every mouse event of a call without modifiers carries none, even when
    /// the source's state holds some, and no release is posted.
    func testUnmodifiedMouseEvents_carryEmptyFlags() throws {
        let table = ModifierTable(Self.shiftAltCmd)
        let bridge = modelledBridge(table)
        let point = CGPoint(x: 20, y: 20)
        try bridge.leftClick(at: point, targetPid: placeholderPid)
        try bridge.rightClick(at: point, targetPid: placeholderPid)
        try bridge.doubleClick(at: point, targetPid: placeholderPid)
        try bridge.tripleClick(at: point, targetPid: placeholderPid)
        try bridge.mouseMove(to: point, targetPid: placeholderPid)
        try bridge.scroll(at: point, deltaX: 0, deltaY: 10, targetPid: placeholderPid)
        try bridge.mouseDrag(from: point, to: CGPoint(x: 40, y: 40), targetPid: placeholderPid)
        let flags = mouseFlags(table.posted)
        XCTAssertEqual(flags.count, 3 + 3 + 5 + 7 + 1 + 2 + (CGEventBridge.dragInterpolationSteps + 2))
        XCTAssertTrue(flags.allSatisfy { $0 == [] }, "unmodified mouse events must carry no flags: \(flags)")
        XCTAssertTrue(keyEvents(table.posted).isEmpty, "an unmodified action posts no release")
        XCTAssertEqual(table.flags, [])
    }

    /// Only the modifier bits are replaced: inherited left/right device bits
    /// go too, while the bits CoreGraphics gives an arrow key (numeric pad,
    /// fn) stay, as they did before.
    func testStamp_replacesModifierBitsOnly() throws {
        PermissionsHelper.accessibilityOverride = true
        let bridge = CGEventBridge(sleeper: { _ in }, modifierState: { [] })
        bridge.simulatedSourceFlagsForTest = { [.maskCommand, .maskShift, CGEventFlags(rawValue: 0x0A)] }
        var recorded: [CGEventFlags] = []
        bridge.keyEventRecorderForTest = { recorded.append($0.flags) }
        try bridge.pressKey(0x7B, modifiers: [.maskAlternate], times: 1, targetPid: placeholderPid)
        XCTAssertEqual(recorded.count, 2)
        for flags in recorded {
            XCTAssertEqual(flags.intersection(CGEventBridge.inheritableModifierMask), [.maskAlternate])
            XCTAssertTrue(flags.contains(.maskSecondaryFn), "arrow keys keep the fn bit CoreGraphics sets")
            XCTAssertTrue(flags.contains(.maskNumericPad), "arrow keys keep the numeric-pad bit CoreGraphics sets")
        }
    }

    /// A modified click's events carry exactly the requested modifiers, not
    /// the requested ones merged with whatever the source's state held.
    func testModifiedClick_carriesExactlyRequestedModifiers() throws {
        let table = ModifierTable([.maskControl])
        let bridge = modelledBridge(table)
        try bridge.rightClick(at: .zero, modifiers: [.maskShift], targetPid: placeholderPid)
        XCTAssertEqual(mouseFlags(table.posted), [[.maskShift], [.maskShift], [.maskShift]])
    }
}
