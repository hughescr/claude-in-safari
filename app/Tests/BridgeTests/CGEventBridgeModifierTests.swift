import CoreGraphics
import XCTest
@testable import ClaudeSafariConnector

/// Modifier flags: explicit on every event; after a modified mouse action,
/// clear exactly what the action added and the state still holds; one input
/// action at a time per bridge.
///
/// `SystemModel` models the system modifier state as measured on device:
/// - an event posted at the HID tap OVERWRITES the state with the event's
///   modifier flags (a cmd-click while the user held right Shift left cmd
///   only: the user's Shift was dropped);
/// - a `postToPid` post leaves it alone;
/// - there is no separate "physically held" record the bridge could read
///   (`keyState` is overwritten too), so the bridge reads only `state`;
/// - a real hardware event (mouse move, key press) puts back what the user
///   really holds (`truth`): `hardwareEvent()` / `userSets(_:)`;
/// - every event the bridge builds starts with the state's flags
///   (`simulatedSourceFlagsForTest`).
/// Nothing is posted for real (every recorder is installed) and no test
/// waits on the wall clock: the sleeper only records, or suspends on a
/// `Park` the test opens. Expectation timeouts are hang guards only.
final class CGEventBridgeModifierTests: XCTestCase {

    private let pid: pid_t = 99999
    private static let shiftAltCmd: CGEventFlags = [.maskShift, .maskAlternate, .maskCommand]
    private static let hold = CGEventBridge.buttonHoldInterval
    private static let settle = CGEventBridge.cursorSettleInterval
    private static let hangGuard: TimeInterval = 10
    /// `NX_DEVICERSHIFTKEYMASK` / `NX_DEVICELCMDKEYMASK`.
    private static let rightShiftBit = CGEventFlags(rawValue: 0x04)
    private static let leftCmdBit = CGEventFlags(rawValue: 0x08)

    override func tearDown() {
        super.tearDown()
        PermissionsHelper.accessibilityOverride = nil
    }

    // MARK: - Model

    private enum Entry: Equatable {
        case mouse(CGEventType, CGPoint, CGEventFlags)
        case key(CGEventBridge.RecordedKeyEvent)
        case sleep(TimeInterval)
        case warp(CGPoint)
    }

    /// The modifier bits of `flags` (the bits the bridge sets explicitly;
    /// the other bits CoreGraphics gives an event are kept and not asserted).
    private static func modifiers(_ flags: CGEventFlags) -> CGEventFlags {
        flags.intersection(CGEventBridge.inheritableModifierMask)
    }

    private final class SystemModel: @unchecked Sendable {
        private let lock = NSLock()
        private var truthStorage: CGEventFlags
        private var stateStorage: CGEventFlags
        private var entriesStorage: [Entry] = []
        private var sleepCount = 0
        /// Runs at every pause the bridge takes (after it is logged), with the
        /// pause's index in the whole run and its length.
        var sleepHook: ((Int, TimeInterval) async -> Void)?
        /// Called with the point of every mouse event posted.
        var mousePostObserver: ((CGPoint) -> Void)?

        init(holding flags: CGEventFlags = []) {
            truthStorage = flags
            stateStorage = flags
        }

        private func locked<T>(_ body: () -> T) -> T {
            lock.lock()
            defer { lock.unlock() }
            return body()
        }

        var state: CGEventFlags { locked { stateStorage } }
        var truth: CGEventFlags { locked { truthStorage } }
        var entries: [Entry] { locked { entriesStorage } }

        func clearEntries() { locked { entriesStorage = [] } }
        func append(_ entry: Entry) { locked { entriesStorage.append(entry) } }

        /// A post at the HID tap: logged, and the state becomes its flags.
        func hidPost(_ entry: Entry, flags: CGEventFlags) {
            locked {
                entriesStorage.append(entry)
                stateStorage = flags
            }
        }

        /// A real hardware event: the state goes back to what the user holds.
        func hardwareEvent() { locked { stateStorage = truthStorage } }

        /// The user presses or releases real keys (a hardware event).
        func userSets(_ flags: CGEventFlags) {
            locked {
                truthStorage = flags
                stateStorage = flags
            }
        }

        /// Puts the state in a given shape (for rules that cannot be reached
        /// by the measured transitions alone).
        func forceState(_ flags: CGEventFlags) { locked { stateStorage = flags } }

        func sleep(_ interval: TimeInterval) async {
            let index: Int = locked {
                entriesStorage.append(.sleep(interval))
                sleepCount += 1
                return sleepCount - 1
            }
            await sleepHook?(index, interval)
        }
    }

    /// A pause a test can hold an action in: `wait()` suspends the action (and
    /// fulfils `reached`), `open()` lets it go on.
    private final class Park: @unchecked Sendable {
        private let lock = NSLock()
        private var continuation: CheckedContinuation<Void, Never>?
        private var isOpen = false
        let reached: XCTestExpectation

        init(_ reached: XCTestExpectation) { self.reached = reached }

        func wait() async {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                lock.lock()
                if isOpen {
                    lock.unlock()
                    continuation.resume()
                    return
                }
                self.continuation = continuation
                lock.unlock()
                reached.fulfill()
            }
        }

        func open() {
            lock.lock()
            isOpen = true
            let waiting = continuation
            continuation = nil
            lock.unlock()
            waiting?.resume()
        }
    }

    /// A bridge wired to `model`: every recorder logs into it and applies the
    /// measured rules, the sleeper logs (and runs the model's hook), and the
    /// bridge reads the model's state. `failOn` makes the post of that mouse
    /// event type throw.
    private func modelledBridge(_ model: SystemModel, failOn failingType: CGEventType? = nil) -> CGEventBridge {
        PermissionsHelper.accessibilityOverride = true
        let bridge = CGEventBridge(sleeper: { await model.sleep($0) }, modifierState: { model.state })
        bridge.simulatedSourceFlagsForTest = { model.state }
        bridge.cursorWarpRecorderForTest = { model.append(.warp($0)) }
        bridge.mouseEventRecorderForTest = { type, point, flags, _ in
            if type == failingType { throw BridgeError.invalidInput("simulated post failure") }
            let bits = Self.modifiers(flags)
            model.hidPost(.mouse(type, point, bits), flags: bits)
            model.mousePostObserver?(point)
        }
        bridge.keyEventRecorderForTest = { event in
            let recorded = CGEventBridge.RecordedKeyEvent(
                type: event.type,
                keyCode: event.keyCode,
                flags: Self.modifiers(event.flags),
                text: event.text,
                delivery: event.delivery
            )
            if event.delivery == .hidTap {
                model.hidPost(.key(recorded), flags: recorded.flags)
            } else {
                model.append(.key(recorded))
            }
        }
        return bridge
    }

    private func mouseFlags(_ entries: [Entry]) -> [CGEventFlags] {
        entries.compactMap { (entry: Entry) -> CGEventFlags? in
            if case let .mouse(_, _, flags) = entry { return flags }
            return nil
        }
    }

    private func keyEvents(_ entries: [Entry]) -> [CGEventBridge.RecordedKeyEvent] {
        entries.compactMap { (entry: Entry) -> CGEventBridge.RecordedKeyEvent? in
            if case let .key(event) = entry { return event }
            return nil
        }
    }

    /// The posted events only (no pauses, no warps).
    private func posts(_ entries: [Entry]) -> [Entry] {
        entries.filter { entry in
            switch entry {
            case .mouse, .key: return true
            case .sleep, .warp: return false
            }
        }
    }

    private func release(_ keyCode: CGKeyCode, _ flags: CGEventFlags) -> CGEventBridge.RecordedKeyEvent {
        .init(type: .flagsChanged, keyCode: keyCode, flags: flags, text: nil, delivery: .hidTap)
    }

    private func isWarp(_ entry: Entry?) -> Bool {
        if case .warp? = entry { return true }
        return false
    }

    /// `entries` after the last mouseUp of any button, with the cursor-restore
    /// warp (present only when the host could snapshot a cursor position)
    /// removed when it is at `restoreIndex` of that tail.
    private func tailAfterLastMouseUp(_ entries: [Entry], restoreAt restoreIndex: Int) -> [Entry]? {
        guard let upIndex = entries.lastIndex(where: { entry in
            if case let .mouse(type, _, _) = entry { return type == .leftMouseUp || type == .rightMouseUp }
            return false
        }) else { return nil }
        var tail = Array(entries.suffix(from: upIndex + 1))
        if tail.indices.contains(restoreIndex), isWarp(tail[restoreIndex]) {
            tail.remove(at: restoreIndex)
        }
        return tail
    }

    /// Waits (hang guard only) for `task` to finish and returns its result.
    private func finished(_ task: Task<Void, Error>, _ what: String) async -> Result<Void, Error>? {
        let done = expectation(description: what)
        let box = ResultBox()
        Task {
            box.set(await task.result)
            done.fulfill()
        }
        await fulfillment(of: [done], timeout: Self.hangGuard)
        return box.value
    }

    private final class ResultBox: @unchecked Sendable {
        private let lock = NSLock()
        private var stored: Result<Void, Error>?
        func set(_ result: Result<Void, Error>) {
            lock.lock()
            stored = result
            lock.unlock()
        }
        var value: Result<Void, Error>? {
            lock.lock()
            defer { lock.unlock() }
            return stored
        }
    }

    // MARK: - Explicit flags on every event

    /// The on-device failure: a shift+alt+cmd click, then `type "hello"` and
    /// plain `Tab` / `Backspace` presses. Every key event carries no
    /// modifiers, and nothing is left set after the click or at the end.
    func testOnDeviceSequence_modifiedClickThenTyping_carriesNoModifiersAndLeavesNothingSet() async throws {
        let model = SystemModel()
        let bridge = modelledBridge(model)
        try await bridge.leftClick(at: CGPoint(x: 10, y: 10), modifiers: Self.shiftAltCmd, targetPid: pid)
        XCTAssertEqual(mouseFlags(model.entries), [Self.shiftAltCmd, Self.shiftAltCmd, Self.shiftAltCmd],
                       "the click's move, down and up carry exactly the requested modifiers")
        XCTAssertEqual(model.state, [], "the click must leave no modifier set")

        model.clearEntries()
        try await bridge.type(text: "hello", targetPid: pid)
        try await bridge.pressKey(0x30, modifiers: [], times: 1, targetPid: pid)
        try await bridge.pressKey(0x33, modifiers: [], times: 2, targetPid: pid)
        let keys = keyEvents(model.entries)
        XCTAssertEqual(keys.count, 10 + 2 + 4)
        XCTAssertEqual(keys.compactMap { $0.text }, ["h", "h", "e", "e", "l", "l", "l", "l", "o", "o"])
        XCTAssertTrue(keys.allSatisfy { $0.flags == [] }, "key events must carry no modifiers: \(keys)")
        XCTAssertTrue(keys.allSatisfy { $0.delivery == .pid(pid) })
        XCTAssertEqual(model.state, [], "nothing may be left set")
    }

    /// Even when the state holds modifiers, plain typing carries none of them.
    func testTypeAndPlainKey_neverInheritStateModifiers() async throws {
        let model = SystemModel()
        model.forceState(Self.shiftAltCmd)
        let bridge = modelledBridge(model)
        try await bridge.type(text: "ab", targetPid: pid)
        try await bridge.pressKey(0x24, modifiers: [], times: 1, targetPid: pid)
        let keys = keyEvents(model.entries)
        XCTAssertEqual(keys.count, 6)
        XCTAssertTrue(keys.allSatisfy { $0.flags == [] }, "\(keys)")
    }

    /// A chord carries exactly its modifiers on the key-down AND the key-up
    /// (not the state's), posts nothing at the HID tap (so no release), and
    /// leaves the state as it was.
    func testChord_carriesExactlyItsModifiers_andPostsNoRelease() async throws {
        let model = SystemModel(holding: [.maskControl])
        let bridge = modelledBridge(model)
        try await bridge.pressKey(0x00, modifiers: [.maskCommand], times: 1, targetPid: pid)
        try await bridge.type(text: "Z", targetPid: pid)
        XCTAssertEqual(keyEvents(model.entries), [
            .init(type: .keyDown, keyCode: 0x00, flags: [.maskCommand], text: nil, delivery: .pid(pid)),
            .init(type: .keyUp, keyCode: 0x00, flags: [.maskCommand], text: nil, delivery: .pid(pid)),
            .init(type: .keyDown, keyCode: 0, flags: [], text: "Z", delivery: .pid(pid)),
            .init(type: .keyUp, keyCode: 0, flags: [], text: "Z", delivery: .pid(pid))
        ])
        XCTAssertEqual(model.state, [.maskControl], "a chord posts nothing at the HID tap")
    }

    /// Every mouse event of a call without modifiers carries none, even when
    /// the state holds some, and no release is posted. As measured, the
    /// empty flags drop a modifier the user holds from the state until their
    /// next hardware event, which restores it; the bridge never tries to.
    func testUnmodifiedMouseEvents_carryEmptyFlags_andNeverRestoreUserKeys() async throws {
        let model = SystemModel(holding: [.maskShift])
        let bridge = modelledBridge(model)
        let point = CGPoint(x: 20, y: 20)
        try await bridge.leftClick(at: point, targetPid: pid)
        try await bridge.rightClick(at: point, targetPid: pid)
        try await bridge.doubleClick(at: point, targetPid: pid)
        try await bridge.tripleClick(at: point, targetPid: pid)
        try await bridge.mouseMove(to: point, targetPid: pid)
        try await bridge.scroll(at: point, deltaX: 0, deltaY: 10, targetPid: pid)
        try await bridge.mouseDrag(from: point, to: CGPoint(x: 40, y: 40), targetPid: pid)
        let flags = mouseFlags(model.entries)
        XCTAssertEqual(flags.count, 3 + 3 + 5 + 7 + 1 + 2 + (CGEventBridge.dragInterpolationSteps + 2))
        XCTAssertTrue(flags.allSatisfy { $0 == [] }, "unmodified mouse events must carry no flags: \(flags)")
        XCTAssertTrue(keyEvents(model.entries).isEmpty, "an unmodified action posts no key event")
        XCTAssertEqual(model.state, [])
        model.hardwareEvent()
        XCTAssertEqual(model.state, [.maskShift], "the user's next hardware event restores their key")
    }

    /// Only the modifier bits are replaced: inherited left/right device bits
    /// go too, while the bits CoreGraphics gives an arrow key (numeric pad,
    /// fn) stay.
    func testStamp_replacesModifierBitsOnly() async throws {
        PermissionsHelper.accessibilityOverride = true
        let bridge = CGEventBridge(sleeper: { _ in }, modifierState: { [] })
        bridge.simulatedSourceFlagsForTest = { [.maskCommand, .maskShift, CGEventFlags(rawValue: 0x0A)] }
        var recorded: [CGEventFlags] = []
        bridge.keyEventRecorderForTest = { recorded.append($0.flags) }
        try await bridge.pressKey(0x7B, modifiers: [.maskAlternate], times: 1, targetPid: pid)
        XCTAssertEqual(recorded.count, 2)
        for flags in recorded {
            XCTAssertEqual(flags.intersection(CGEventBridge.inheritableModifierMask), [.maskAlternate])
            XCTAssertTrue(flags.contains(.maskSecondaryFn), "arrow keys keep the fn bit CoreGraphics sets")
            XCTAssertTrue(flags.contains(.maskNumericPad), "arrow keys keep the numeric-pad bit CoreGraphics sets")
        }
    }

    /// A modified click's events carry exactly the requested modifiers, not
    /// the requested ones merged with whatever the state held.
    func testModifiedClick_carriesExactlyRequestedModifiers() async throws {
        let model = SystemModel(holding: [.maskControl])
        let bridge = modelledBridge(model)
        try await bridge.rightClick(at: .zero, modifiers: [.maskShift], targetPid: pid)
        XCTAssertEqual(mouseFlags(model.entries), [[.maskShift], [.maskShift], [.maskShift]])
    }

    // MARK: - Release: clear what the action added, and only that

    /// The release comes last: after the final mouseUp, the settle and the
    /// cursor restore, one `flagsChanged` key-up at the HID tap per added
    /// modifier, each carrying the current flags minus what is released so far.
    func testRelease_comesAfterMouseUpSettleAndRestore() async throws {
        let model = SystemModel()
        let bridge = modelledBridge(model)
        try await bridge.doubleClick(at: CGPoint(x: 3, y: 4), modifiers: Self.shiftAltCmd, targetPid: pid)
        XCTAssertEqual(tailAfterLastMouseUp(model.entries, restoreAt: 1), [
            .sleep(Self.settle),
            .key(release(0x37, [.maskShift, .maskAlternate])),
            .key(release(0x3A, [.maskShift])),
            .key(release(0x38, []))
        ])
        XCTAssertEqual(model.state, [])
    }

    /// A modifier the user held before the action is not one the action
    /// added: it is never released, and the release carries it as it is.
    func testRelease_clearsOnlyModifiersTheActionAdded() async throws {
        let model = SystemModel(holding: [.maskControl])
        let bridge = modelledBridge(model)
        try await bridge.leftClick(at: .zero, modifiers: [.maskControl, .maskCommand, .maskShift], targetPid: pid)
        XCTAssertEqual(keyEvents(model.entries), [
            release(0x37, [.maskControl, .maskShift]),
            release(0x38, [.maskControl])
        ])
        XCTAssertEqual(model.state, [.maskControl])
    }

    /// An added modifier the state no longer holds at release time is not
    /// released (no flag that is not currently set is ever posted).
    func testRelease_clearsOnlyAddedModifiersStillSet() async throws {
        let model = SystemModel()
        model.sleepHook = { _, interval in
            if interval == Self.settle { model.forceState([.maskCommand]) }
        }
        let bridge = modelledBridge(model)
        try await bridge.leftClick(at: .zero, modifiers: [.maskCommand, .maskShift], targetPid: pid)
        XCTAssertEqual(keyEvents(model.entries), [release(0x37, [])])
        XCTAssertEqual(model.state, [])
    }

    /// The release keeps every bit it does not clear (the user's keys and
    /// their left/right device bits, Caps Lock) and clears the device bits of
    /// what it clears.
    func testRelease_keepsOtherBits_clearsTheReleasedKeysDeviceBits() async throws {
        let model = SystemModel()
        let current: CGEventFlags = [.maskCommand, Self.leftCmdBit, .maskShift, Self.rightShiftBit, .maskAlphaShift]
        model.sleepHook = { _, interval in
            if interval == Self.settle { model.forceState(current) }
        }
        let bridge = modelledBridge(model)
        try await bridge.leftClick(at: .zero, modifiers: [.maskCommand], targetPid: pid)
        XCTAssertEqual(keyEvents(model.entries), [release(0x37, [.maskShift, Self.rightShiftBit, .maskAlphaShift])])
    }

    /// The measured case: the user holds right Shift and the action is a
    /// cmd-click. The click's events overwrite the state with cmd only; the
    /// release clears cmd and never posts Shift. The user's next hardware
    /// event gives their Shift back.
    func testUserHoldingShift_cmdClick_releasesCmdOnly_neverPostsShift() async throws {
        let model = SystemModel(holding: [.maskShift, Self.rightShiftBit])
        let bridge = modelledBridge(model)
        try await bridge.leftClick(at: .zero, modifiers: [.maskCommand], targetPid: pid)
        XCTAssertEqual(keyEvents(model.entries), [release(0x37, [])])
        XCTAssertFalse(posts(model.entries).contains { entry in
            switch entry {
            case let .mouse(_, _, flags): return flags.contains(.maskShift)
            case let .key(event): return event.flags.contains(.maskShift)
            case .sleep, .warp: return false
            }
        }, "the bridge must never post the user's Shift")
        XCTAssertEqual(model.state, [])
        model.hardwareEvent()
        XCTAssertEqual(model.state, [.maskShift, Self.rightShiftBit])
    }

    /// The user lets go of a key they held while the action runs: the
    /// release must not put it back (the pre-action state is never a target).
    func testUserReleasesHeldModifierMidAction_isNotReasserted() async throws {
        let model = SystemModel(holding: [.maskShift])
        model.sleepHook = { _, interval in
            if interval == Self.hold { model.userSets([]) }
        }
        let bridge = modelledBridge(model)
        try await bridge.leftClick(at: .zero, modifiers: [.maskCommand], targetPid: pid)
        XCTAssertEqual(keyEvents(model.entries), [release(0x37, [])])
        XCTAssertEqual(model.state, [])
        XCTAssertEqual(model.state, model.truth)
    }

    /// A hardware event after the final post already put the state right:
    /// nothing is posted.
    func testStateAlreadyCleanAtRelease_postsNothing() async throws {
        let model = SystemModel()
        model.sleepHook = { _, interval in
            if interval == Self.settle { model.hardwareEvent() }
        }
        let bridge = modelledBridge(model)
        try await bridge.leftClick(at: .zero, modifiers: Self.shiftAltCmd, targetPid: pid)
        XCTAssertTrue(keyEvents(model.entries).isEmpty, "\(model.entries)")
        XCTAssertEqual(model.state, [])
    }

    /// A modified click still releases when a post fails part-way (here the
    /// mouseUp): the cursor is restored at once (no settle), then the
    /// release, and the error still reaches the caller. The lock is free
    /// afterwards.
    func testRelease_stillHappensWhenALaterPostThrows() async throws {
        let model = SystemModel()
        let bridge = modelledBridge(model, failOn: .leftMouseUp)
        let point = CGPoint(x: 1, y: 1)
        do {
            try await bridge.leftClick(at: point, modifiers: [.maskControl, .maskShift], targetPid: pid)
            XCTFail("the failed post must reach the caller")
        } catch {
            XCTAssertEqual(error as? BridgeError, .invalidInput("simulated post failure"))
        }
        // The restore warp (present only when the host could snapshot a
        // cursor position) comes right after the hold, before the release.
        var entries = model.entries
        if entries.indices.contains(4), isWarp(entries[4]) { entries.remove(at: 4) }
        XCTAssertEqual(entries, [
            .warp(point),
            .mouse(.mouseMoved, point, [.maskControl, .maskShift]),
            .mouse(.leftMouseDown, point, [.maskControl, .maskShift]),
            .sleep(Self.hold),
            .key(release(0x3B, [.maskShift])),
            .key(release(0x38, []))
        ])
        XCTAssertEqual(model.state, [], "nothing may stay set after the failed click")

        let next = Task { try await bridge.mouseMove(to: .zero, targetPid: pid) }
        let result = await finished(next, "the next action runs: the lock was released")
        XCTAssertNotNil(try? result?.get())
    }

    /// Same for a drag whose mouseDragged post fails.
    func testModifiedDrag_releasesEvenWhenALaterPostFails() async {
        let model = SystemModel()
        let bridge = modelledBridge(model, failOn: .leftMouseDragged)
        do {
            try await bridge.mouseDrag(from: .zero, to: CGPoint(x: 9, y: 9), modifiers: [.maskCommand], targetPid: pid)
            XCTFail("the failed post must reach the caller")
        } catch {}
        XCTAssertEqual(keyEvents(model.entries), [release(0x37, [])])
        XCTAssertEqual(model.state, [])
    }

    // MARK: - One input action at a time

    /// Two modified clicks on one bridge, the second started while the first
    /// is held mid-click (in its button hold): the second waits for the
    /// first to finish completely (release included), the two event
    /// sequences never interleave, and nothing is left set.
    func testConcurrentModifiedActions_neverInterleave_andLeaveNothingSet() async throws {
        let model = SystemModel()
        let park = Park(expectation(description: "A is held in its button hold"))
        model.sleepHook = { index, _ in
            if index == 0 { await park.wait() }
        }
        let bridge = modelledBridge(model)
        let pointA = CGPoint(x: 100, y: 100)
        let pointB = CGPoint(x: 200, y: 200)
        let pid = self.pid
        let blockedOrRan = expectation(description: "B is queued behind A (or, unserialized, posted)")
        blockedOrRan.assertForOverFulfill = false
        bridge.inputLock.waiterQueuedObserverForTest = { blockedOrRan.fulfill() }
        model.mousePostObserver = { point in
            if point == pointB { blockedOrRan.fulfill() }
        }

        let taskA = Task { try await bridge.leftClick(at: pointA, modifiers: Self.shiftAltCmd, targetPid: pid) }
        await fulfillment(of: [park.reached], timeout: Self.hangGuard)
        let taskB = Task { try await bridge.leftClick(at: pointB, modifiers: [.maskControl], targetPid: pid) }
        await fulfillment(of: [blockedOrRan], timeout: Self.hangGuard)
        XCTAssertFalse(model.entries.contains { $0 == .mouse(.mouseMoved, pointB, [.maskControl]) },
                       "B posted while A was mid-click")

        park.open()
        let resultA = await finished(taskA, "A finishes")
        let resultB = await finished(taskB, "B finishes")
        XCTAssertNotNil(try? resultA?.get())
        XCTAssertNotNil(try? resultB?.get())
        XCTAssertEqual(posts(model.entries), [
            .mouse(.mouseMoved, pointA, Self.shiftAltCmd),
            .mouse(.leftMouseDown, pointA, Self.shiftAltCmd),
            .mouse(.leftMouseUp, pointA, Self.shiftAltCmd),
            .key(release(0x37, [.maskShift, .maskAlternate])),
            .key(release(0x3A, [.maskShift])),
            .key(release(0x38, [])),
            .mouse(.mouseMoved, pointB, [.maskControl]),
            .mouse(.leftMouseDown, pointB, [.maskControl]),
            .mouse(.leftMouseUp, pointB, [.maskControl]),
            .key(release(0x3B, []))
        ])
        XCTAssertEqual(model.state, [])
    }

    /// An action waiting for the lock whose task is cancelled stops waiting
    /// at once (CancellationError), posts nothing, and does not block the
    /// next action.
    func testCancelledWaiter_postsNothing_andDoesNotBlockTheNextAction() async throws {
        let model = SystemModel()
        let park = Park(expectation(description: "A is held in its button hold"))
        model.sleepHook = { index, _ in
            if index == 0 { await park.wait() }
        }
        let bridge = modelledBridge(model)
        let pointA = CGPoint(x: 1, y: 1)
        let pointB = CGPoint(x: 2, y: 2)
        let pointC = CGPoint(x: 3, y: 3)
        let pid = self.pid
        let queued = expectation(description: "B is queued behind A")
        bridge.inputLock.waiterQueuedObserverForTest = { queued.fulfill() }

        let taskA = Task { try await bridge.leftClick(at: pointA, targetPid: pid) }
        await fulfillment(of: [park.reached], timeout: Self.hangGuard)
        let taskB = Task { try await bridge.leftClick(at: pointB, targetPid: pid) }
        await fulfillment(of: [queued], timeout: Self.hangGuard)
        bridge.inputLock.waiterQueuedObserverForTest = nil
        taskB.cancel()
        let resultB = await finished(taskB, "B stops waiting while A still holds the lock")
        guard case .failure(let error)? = resultB else {
            XCTFail("B must fail, got \(String(describing: resultB))")
            return
        }
        XCTAssertTrue(error is CancellationError, "\(error)")

        park.open()
        let resultA = await finished(taskA, "A finishes")
        XCTAssertNotNil(try? resultA?.get())
        let taskC = Task { try await bridge.leftClick(at: pointC, targetPid: pid) }
        let resultC = await finished(taskC, "C runs after the cancelled waiter")
        XCTAssertNotNil(try? resultC?.get())

        let points = posts(model.entries).compactMap { (entry: Entry) -> CGPoint? in
            if case let .mouse(_, point, _) = entry { return point }
            return nil
        }
        XCTAssertEqual(points, [pointA, pointA, pointA, pointC, pointC, pointC], "B must post nothing")
    }

    /// An action started from inside the lock by the task that holds it runs
    /// directly instead of deadlocking on itself.
    func testActionInsideTheLockBySameTask_doesNotDeadlock() async throws {
        let model = SystemModel()
        let bridge = modelledBridge(model)
        let pid = self.pid
        let task = Task {
            try await bridge.inputLock.run {
                try await bridge.leftClick(at: .zero, targetPid: pid)
            }
        }
        let result = await finished(task, "the nested action finishes")
        XCTAssertNotNil(try? result?.get())
        XCTAssertEqual(mouseFlags(model.entries).count, 3)
    }
}
