import CoreGraphics
import Foundation
import os.log

/// Synthesizes mouse and keyboard events so the `computer` tool can drive
/// Safari without bringing it to the foreground. The Safari Web Extension
/// API surface is too narrow for this — it cannot synthesize OS-level
/// input — so we route through CoreGraphics' `CGEvent`.
///
/// ### Delivery split: mouse via HID tap, keyboard via postToPid
///
/// **Mouse events** (`click`, `move`, `drag`, `scroll`) use
/// `event.post(tap: .cghidEventTap)`, which injects into the HID event
/// stream and is delivered to whatever app currently owns the key window.
/// This is safe for mouse because the ToolDispatcher key-window gate
/// (`isSafariFrontmost()` + URL match) guarantees Safari is the
/// frontmost/key window before any mouse method is called. The gate
/// enforces the precondition; these methods must NOT be called outside it.
/// `postToPid` cannot deliver mouse clicks to WebKit reliably: even when
/// the coordinate is embedded in the event and the cursor is warped to
/// the target, WebKit does not hit-test `postToPid` mouse events at the
/// embedded coordinate — clicks land elsewhere. The HID tap route resolves
/// this because the OS delivers to the key window using the real cursor
/// position (which we warp to the target beforehand).
///
/// **Keyboard events** (`type`, `pressKey`) continue to use
/// `event.postToPid(safariPid)`, which addresses Safari's process directly
/// and delivers regardless of which app has foreground focus. This lets the
/// tool type into Safari while the user's terminal remains in the
/// foreground. Mouse events cannot use `postToPid` because WebKit's
/// hit-testing breaks; keyboard events cannot use the HID tap because the
/// tap delivers to whichever app is frontmost — not necessarily Safari.
///
/// ### Coordinate space
///
/// `point` values are global screen points (top-left origin), which is
/// what `CGEvent` consumes natively. Viewport→screen translation happens
/// in the JS `_resolveOnly` hop (which knows `window.screenX/Y` for the
/// target tab); the `ToolDispatcher` just forwards the JS-supplied screen
/// point to this bridge. A sandboxed macOS app can't use Accessibility
/// APIs to read another process's window geometry, so JS is the only
/// sandbox-compatible source of truth — see `docs/ENTITLEMENTS.md`. This
/// bridge knows nothing about Safari's window geometry; it just posts
/// events via the appropriate delivery channel.
///
/// ### Permission gating
///
/// Every public method first checks `PermissionsHelper.isAccessibilityGranted()`
/// and throws `BridgeError.accessibilityDenied` if not. Posting events
/// without Accessibility access silently no-ops on macOS, which would
/// translate into mysterious tool failures upstream.
public final class CGEventBridge: InputEventBridge {
    /// Optional event source. Pass nil for `CGEventSource(stateID: .hidSystemState)`,
    /// which is the right default for synthesizing user-like input.
    private let source: CGEventSource?
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                category: "CGEventBridge")

    /// Number of interpolated `mouseDragged` steps emitted BETWEEN the
    /// drag-start `mouseDown` and the drag-end `mouseUp` in `mouseDrag`. A
    /// real OS drag is a stream of move events, not a single jump; emitting
    /// several intermediate steps makes sites that gate drag-start on a
    /// minimum pointer-move distance (or track velocity) behave. Chosen small
    /// (well above 1, well below "spammy") so the event burst stays bounded.
    static let dragInterpolationSteps = 8

    /// How long the mouse button stays physically "held" after a `mouseDown`
    /// is posted before the matching `mouseUp` (and, for a drag, before the
    /// first and after the last `mouseDragged`). WebKit does not read
    /// `buttons` from the event it receives: when it HANDLES the event it asks
    /// the system which buttons are currently pressed
    /// (`+[NSEvent pressedMouseButtons]`). Posting the release immediately
    /// means that, by the time Safari processes the press, nothing is held and
    /// the page sees `buttons: 0` on mousedown. Holding for this long lets
    /// Safari process each event while the button is still down. EMPIRICAL
    /// value (page-side handling was measured at ~1-3 ms after the post;
    /// 30 ms leaves a wide margin for a loaded main thread) — not derived
    /// from any API contract. Also used as the pause between the clicks of a
    /// double/triple click (so each `mouseUp` is processed with nothing held)
    /// — two clicks cost ~90 ms, three ~150 ms, well inside the system
    /// double-click interval (default 0.5 s).
    static let buttonHoldInterval: TimeInterval = 0.030

    /// Pause between the intermediate `mouseDragged` events of `mouseDrag`, so
    /// each move is processed while the button is still down. With
    /// `dragInterpolationSteps` = 8 a drag costs 30 + 7 x 8 + 30 = 116 ms plus
    /// the 10 ms cursor settle. EMPIRICAL value.
    static let dragStepInterval: TimeInterval = 0.008

    /// Pause after the last event of an action, before the cursor is restored,
    /// so WebKit dequeues the final event at the warped position.
    static let cursorSettleInterval: TimeInterval = 0.010

    /// Test seam: when non-nil, every mouse event the bridge would post via
    /// `event.post(tap: .cghidEventTap)` (click family, move, drag, scroll)
    /// goes to this recorder instead (and is NOT posted), AND the real
    /// `CGWarpMouseCursorPosition` warp is suppressed, so unit tests can assert
    /// the exact event sequence without moving the developer's physical cursor
    /// or requiring an Accessibility grant on the test runner. Production
    /// callers leave it nil (events post and the cursor warps normally).
    /// Records `(type, location, flags, clickState)` per event so tests can
    /// assert that requested modifier masks and the double/triple-click
    /// state sequence are applied to the synthesized events.
    public var mouseEventRecorderForTest: ((CGEventType, CGPoint, CGEventFlags, Int64) -> Void)?

    /// Test seam: when non-nil, each cursor warp (including the final restore)
    /// is reported here with its target point. Warps are never performed while
    /// either recorder is installed.
    public var cursorWarpRecorderForTest: ((CGPoint) -> Void)?

    /// The ONE injected sleeper: every deliberate pause (button hold, drag
    /// pacing, post-action cursor settle) goes through it, so tests advance
    /// time explicitly instead of waiting on the wall clock.
    private let sleeper: (TimeInterval) -> Void

    public init(
        source: CGEventSource? = CGEventSource(stateID: .hidSystemState),
        sleeper: @escaping (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) }
    ) {
        self.source = source
        self.sleeper = sleeper
    }

    /// Post `event` of type `type` at `location` via the HID tap, OR hand it
    /// to the test recorder when one is installed (and skip the real post).
    private func postOrRecordMouseEvent(_ event: CGEvent, type: CGEventType, at location: CGPoint) {
        if let recorder = mouseEventRecorderForTest {
            recorder(type, location, event.flags, event.getIntegerValueField(.mouseEventClickState))
            return
        }
        event.post(tap: .cghidEventTap)
    }

    /// Warp the hardware cursor to `point`, OR skip the real warp when the
    /// test recorder is installed. Routing the warp through the same seam as
    /// `postOrRecordMouseEvent` keeps unit tests from jiggling the developer's
    /// physical cursor. Production callers (recorder nil) warp normally — the
    /// warp is still required for WebKit hit-testing (see `clickInternal`).
    private func warpOrSkipCursor(to point: CGPoint) {
        if let warpRecorder = cursorWarpRecorderForTest {
            warpRecorder(point)
            return
        }
        if mouseEventRecorderForTest != nil { return }
        CGWarpMouseCursorPosition(point)
    }

    // MARK: - Mouse methods (key-window fast-path)
    //
    // The following mouse methods are called on the trusted-CGEvent fast
    // path in `ToolDispatcher.dispatchMouseNatively` when the key-window
    // predicate is satisfied (Safari frontmost + front window URL matches
    // the target tab). Events are delivered via `event.post(tap: .cghidEventTap)`
    // to the HID stream, which routes to the frontmost/key window. The
    // ToolDispatcher gate enforces that Safari is that window before calling
    // any of these methods — do NOT call them outside that gate.
    //
    // The targetPid parameter is carried through the protocol signature for
    // source-compatibility with the keyboard path (which does use postToPid)
    // and for logging. Mouse delivery via cghidEventTap is not addressed by
    // PID; the OS routes to the key window automatically.
    //
    // They also serve as a test seam: when the predicate is false the
    // dispatcher returns nil (JS fallback) and the bridge is never called.

    public func leftClick(at point: CGPoint, modifiers: CGEventFlags = [], targetPid: pid_t) throws {
        try clickInternal(at: point, button: .left, clickCount: 1, modifiers: modifiers, targetPid: targetPid)
    }

    public func rightClick(at point: CGPoint, modifiers: CGEventFlags = [], targetPid: pid_t) throws {
        try clickInternal(at: point, button: .right, clickCount: 1, modifiers: modifiers, targetPid: targetPid)
    }

    public func doubleClick(at point: CGPoint, modifiers: CGEventFlags = [], targetPid: pid_t) throws {
        try clickInternal(at: point, button: .left, clickCount: 2, modifiers: modifiers, targetPid: targetPid)
    }

    public func tripleClick(at point: CGPoint, modifiers: CGEventFlags = [], targetPid: pid_t) throws {
        try clickInternal(at: point, button: .left, clickCount: 3, modifiers: modifiers, targetPid: targetPid)
    }

    public func mouseMove(to point: CGPoint, targetPid: pid_t) throws {
        try requirePermission()
        // targetPid is unused for mouse delivery (HID tap routes to key window).
        // Retained in the signature for protocol source-compatibility.
        _ = targetPid
        try performWithCursorRestore {
            self.mouseMoveCore(to: point)
        }
    }

    public func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags = [], targetPid: pid_t) throws {
        try requirePermission()
        // targetPid is unused for mouse delivery (HID tap routes to key window).
        // Retained in the signature for protocol source-compatibility.
        _ = targetPid
        logger.debug(
            "drag: from=(\(start.x, format: .fixed(precision: 1)), \(start.y, format: .fixed(precision: 1))) to=(\(end.x, format: .fixed(precision: 1)), \(end.y, format: .fixed(precision: 1)))"
        )
        try performWithCursorRestore {
            // Warp to the drag-start point so the mouseDown lands at the right
            // element; warp the cursor along each interpolated step and to the
            // end before the mouseUp. Events are delivered via the HID tap to
            // the key window (Safari, gated by ToolDispatcher). See
            // clickInternal for the full WebKit hit-test / warp rationale. The
            // warp routes through the test seam (warpOrSkipCursor) so recording
            // unit tests don't move the developer's physical cursor.
            warpOrSkipCursor(to: start)
            let mkEvent: (CGEventType, CGPoint) throws -> CGEvent = { [source] type, point in
                guard let event = CGEvent(
                    mouseEventSource: source,
                    mouseType: type,
                    mouseCursorPosition: point,
                    mouseButton: .left
                ) else {
                    throw BridgeError.invalidInput("Failed to construct mouse event \(type)")
                }
                if !modifiers.isEmpty {
                    event.flags = modifiers
                }
                return event
            }
            // A real OS drag is mouseDown → a stream of mouseDragged → mouseUp.
            // Emit `dragInterpolationSteps` evenly-spaced intermediate points
            // from start to end (linear interpolation) so velocity/distance
            // gates on the page see a genuine drag gesture, then a final
            // mouseDragged + mouseUp at the endpoint. The hardware cursor is
            // warped to each interpolated point before its event is posted.
            //
            // Every event is built BEFORE the first one is posted, so a
            // construction failure can never leave the button held down.
            //
            // The button is held between events (see `buttonHoldInterval`):
            // down, hold, moves paced by `dragStepInterval`, hold, up — so
            // Safari processes each event while the button is still pressed.
            let steps = max(1, Self.dragInterpolationSteps)
            let down = try mkEvent(.leftMouseDown, start)
            var moves: [(event: CGEvent, point: CGPoint)] = []
            for step in 1...steps {
                let t = Double(step) / Double(steps)
                let point = CGPoint(
                    x: start.x + (end.x - start.x) * t,
                    y: start.y + (end.y - start.y) * t
                )
                moves.append((try mkEvent(.leftMouseDragged, point), point))
            }
            let up = try mkEvent(.leftMouseUp, end)

            postOrRecordMouseEvent(down, type: .leftMouseDown, at: start)
            sleeper(Self.buttonHoldInterval)
            for (index, move) in moves.enumerated() {
                if index > 0 { sleeper(Self.dragStepInterval) }
                warpOrSkipCursor(to: move.point)
                postOrRecordMouseEvent(move.event, type: .leftMouseDragged, at: move.point)
            }
            sleeper(Self.buttonHoldInterval)
            postOrRecordMouseEvent(up, type: .leftMouseUp, at: end)
        }
    }

    public func scroll(at point: CGPoint, deltaX: Int = 0, deltaY: Int = 0, targetPid: pid_t) throws {
        try requirePermission()
        // targetPid is unused for mouse delivery (HID tap routes to key window).
        // Retained in the signature for protocol source-compatibility.
        _ = targetPid
        // Snapshot and restore the cursor once around the entire scroll action
        // (move-to-origin + wheel event). We call mouseMoveCore directly to
        // avoid a nested snapshot/restore inside mouseMove — the outer
        // performWithCursorRestore below owns the single save/settle/restore
        // for this user-visible action.
        try performWithCursorRestore {
            // Move the cursor to the scroll origin first so the scroll lands
            // over the right element (CGEvent scroll events don't carry a
            // location of their own). mouseMoveCore also warps the hardware
            // cursor to `point` and posts via the HID tap so the scroll event
            // hits the intended element.
            self.mouseMoveCore(to: point)
            // CGEvent scroll-wheel sign is INVERTED relative to DOM WheelEvent.deltaY
            // and Element.scrollBy convention. ToolDispatcher passes DOM-convention
            // deltas (down/right = positive, matching the JS fallback in
            // injected-scroll.ts). Negate both axes here so a trusted CGEvent
            // scroll moves the page in the SAME direction as the requested direction
            // and the JS fallback.
            // Verified by live smoke 2026-05-16: pre-fix, scroll_direction="down"
            // scrolled the page UP (deltaY=+300 → CGEvent wheel1=+300 → page scrolled
            // UP). Post-fix, negation makes wheel1=−300 → page scrolls DOWN as
            // requested. Manual smoke in docs/MANUAL_SMOKE.md §14 includes a
            // scroll-direction check.
            guard let event = CGEvent(
                scrollWheelEvent2Source: source,
                units: .pixel,
                wheelCount: 2,
                wheel1: Int32(-deltaY),
                wheel2: Int32(-deltaX),
                wheel3: 0
            ) else {
                throw BridgeError.invalidInput("Failed to construct scroll event")
            }
            // Scroll wheel events are delivered via the HID tap so they
            // reach the frontmost (gated) Safari window.
            postOrRecordMouseEvent(event, type: .scrollWheel, at: point)
        }
    }

    // MARK: - Keyboard

    /// Types `text` by synthesizing key-down/up pairs and stuffing the
    /// unicode code points into each event via
    /// `CGEventKeyboardSetUnicodeString`. We deliberately use a sentinel
    /// virtual keycode (0) — the OS reads the unicode payload, not the
    /// keycode, when synthesizing characters this way. This works for the
    /// vast majority of printable text (including emoji, CJK, accents)
    /// in Safari and most Cocoa/AppKit apps, but does *not* synthesize
    /// keyboard shortcuts (Cmd+A, Tab, Escape) — use `pressKey` for
    /// those.
    ///
    /// Keyboard events use `postToPid` (not the HID tap) so they reach
    /// Safari's process regardless of which app is frontmost. This lets
    /// the tool type into Safari while the user's terminal stays in focus.
    public func type(text: String, targetPid: pid_t) throws {
        try requirePermission()
        logger.debug("type: length=\(text.count) targetPid=\(targetPid)")
        guard !text.isEmpty else { return }

        // Iterate over Characters (extended grapheme clusters) so an emoji
        // composed of multiple scalars gets posted as one keystroke pair.
        for character in text {
            let utf16 = Array(character.utf16)
            try postUnicode(utf16: utf16, keyDown: true, targetPid: targetPid)
            try postUnicode(utf16: utf16, keyDown: false, targetPid: targetPid)
        }
    }

    /// Synthesizes the named key `times` times, optionally with modifiers.
    /// Use this for non-character keys (arrows, escape, return) or for
    /// keyboard shortcuts (Cmd+A).
    ///
    /// Keyboard events use `postToPid` (not the HID tap) so they reach
    /// Safari's process regardless of which app is frontmost.
    public func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags = [], times: Int = 1, targetPid: pid_t) throws {
        try requirePermission()
        logger.debug("pressKey: keyCode=\(keyCode) times=\(times) targetPid=\(targetPid)")
        guard times > 0 else {
            throw BridgeError.invalidInput("times must be > 0, got \(times)")
        }
        for _ in 0..<times {
            guard
                let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
                let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
            else {
                throw BridgeError.invalidInput("Failed to construct keyboard event for keyCode \(keyCode)")
            }
            if !modifiers.isEmpty {
                down.flags = modifiers
                up.flags = modifiers
            }
            down.postToPid(targetPid)
            up.postToPid(targetPid)
        }
    }

    /// Looks up a keycode by its symbolic name (case-insensitive). Throws
    /// `BridgeError.unsupportedKey` if not in `keyCodeMap`.
    ///
    /// Returns only the base keycode — does NOT decompose shifted punctuation
    /// like `?` into `shift+/`. Callers that need shift-aware decoding should
    /// use ``decodeKeyName(_:)`` instead.
    public func keyCode(forName name: String) throws -> CGKeyCode {
        if let value = Self.keyCodeMap[name.lowercased()] {
            return value
        }
        throw BridgeError.unsupportedKey(name)
    }

    /// Decode a symbolic key name to its (keycode, implicit-modifier) pair.
    ///
    /// Shifted punctuation like `?`, `:`, `/`, `|`, `"`, `{`, etc. decomposes
    /// into the unshifted base key + an implicit `.maskShift` flag. Callers
    /// (notably `ToolDispatcher.parseKeySpec`) OR the implicit flags into any
    /// user-specified modifiers so `Cmd+?` produces `Cmd+Shift+/` (the
    /// Mac-native composition).
    ///
    /// Letters and digits stay as base keys with no implicit modifier — `A`
    /// resolves to `(kVK_ANSI_A, [])` just like `a`. Case-insensitive lookup,
    /// matching ``keyCode(forName:)`` behavior.
    ///
    /// Throws `BridgeError.unsupportedKey` for names not in the table.
    public static func decodeKeyName(_ name: String) throws -> (CGKeyCode, CGEventFlags) {
        let lower = name.lowercased()
        if let entry = keyDecodeMap[lower] {
            return entry
        }
        if let keyCode = keyCodeMap[lower] {
            return (keyCode, [])
        }
        throw BridgeError.unsupportedKey(name)
    }

    /// Instance shim around ``decodeKeyName(_:)``. Exists so the bridge
    /// protocol surface (and test fakes) can override the decode without
    /// touching the static table directly.
    public func decodeKeyName(_ name: String) throws -> (CGKeyCode, CGEventFlags) {
        return try Self.decodeKeyName(name)
    }

    // MARK: - Internals

    private func requirePermission() throws {
        guard PermissionsHelper.isAccessibilityGranted() else {
            throw BridgeError.accessibilityDenied
        }
    }

    /// Snapshots the current hardware cursor position, runs `body`, then
    /// restores the cursor to the snapshot.
    ///
    /// On the **success path**: waits 10 ms after all events have been posted
    /// (the final mouseUp included — the button holds happen inside `body`)
    /// before restoring, so WebKit has time to dequeue and hit-test the click
    /// against the warped position before the cursor moves back. Without the
    /// settle the restore warp races the click delivery and the click may land
    /// at the restored position.
    ///
    /// On the **error path**: restores immediately (no settle) then rethrows.
    /// The events likely never landed, so there is no WebKit state to protect.
    ///
    /// Snapshot uses `CGEvent(source: nil)?.location` — global top-left-origin
    /// screen points, the same coordinate space as `CGWarpMouseCursorPosition`.
    /// Do NOT use `NSEvent.mouseLocation`, which is bottom-left-origin and
    /// requires a coordinate-system flip.
    ///
    /// If the snapshot returns nil (should not happen on normal hardware; could
    /// occur in headless CI), the restore is skipped and a debug log is emitted.
    /// The warp and event posts still proceed normally.
    ///
    /// IMPORTANT: callers must call `requirePermission()` BEFORE calling this
    /// helper so that permission-denied throws happen before the snapshot or
    /// any cursor movement.
    ///
    /// Note: deterministic unit testing of actual cursor movement is not
    /// practical in CI (it would move the real cursor on developer machines).
    /// Permission-gating tests pass because requirePermission() is called by
    /// all public methods before this helper is invoked.
    private func performWithCursorRestore(_ body: () throws -> Void) throws {
        let original = CGEvent(source: nil)?.location
        if original == nil {
            logger.debug("performWithCursorRestore: could not snapshot cursor position; restore skipped")
        }
        do {
            try body()
        } catch {
            // Error path: restore immediately (no settle), then rethrow. The
            // restore routes through the test seam so recording drag tests
            // don't move the developer's physical cursor.
            if let original {
                warpOrSkipCursor(to: original)
            }
            throw error
        }
        // Success path: settle 10 ms so WebKit dequeues the final event at the
        // warped target position before the cursor returns to its origin. The
        // body has already posted its last mouseUp (after the button hold), so
        // the restore never precedes any event of the action.
        sleeper(Self.cursorSettleInterval)
        if let original {
            warpOrSkipCursor(to: original)
        }
    }

    private func clickInternal(
        at point: CGPoint,
        button: CGMouseButton,
        clickCount: Int,
        modifiers: CGEventFlags,
        targetPid: pid_t
    ) throws {
        try requirePermission()
        // targetPid is unused for mouse delivery (HID tap routes to key window).
        // Retained in the signature for protocol source-compatibility and logging.
        logger.debug(
            "click: point=(\(point.x, format: .fixed(precision: 1)), \(point.y, format: .fixed(precision: 1))) button=\(button == .right ? "right" : "left", privacy: .public) clickCount=\(clickCount) targetPid=\(targetPid)"
        )
        try performWithCursorRestore {
            // Warp the hardware cursor to the target point.
            //
            // Why the warp is required:
            // Mouse events are delivered via the HID tap (`post(tap: .cghidEventTap)`),
            // which routes to the frontmost/key window. The OS uses the REAL cursor
            // position for hit-testing, not the coordinate embedded in the event.
            // CGWarpMouseCursorPosition moves the OS cursor atomically to the target
            // before the events are posted, so WebKit hit-tests at the right location.
            // It requires only Accessibility permission (already held) and no extra
            // entitlement.
            //
            // The cursor is inside performWithCursorRestore, which snapshots the
            // original position before this warp and restores it ~10 ms after all
            // events have been posted (so WebKit sees the warp position during
            // hit-testing before the cursor jumps back).
            warpOrSkipCursor(to: point)

            let downType: CGEventType = button == .right ? .rightMouseDown : .leftMouseDown
            let upType: CGEventType = button == .right ? .rightMouseUp : .leftMouseUp

            // Pre-post a mouseMoved event to the same point before the click.
            //
            // The warp above ensures the OS cursor position is already at
            // `point`. This preflight mouseMoved additionally primes WebKit's
            // hover state: a real OS click always has a preceding series of
            // mouseMoved events updating hover/focus state; without this,
            // elements relying on :hover CSS or mouseover listeners may not be
            // in the expected state when the mouseDown arrives.
            if let moveEvent = CGEvent(
                mouseEventSource: source,
                mouseType: .mouseMoved,
                mouseCursorPosition: point,
                mouseButton: button
            ) {
                postOrRecordMouseEvent(moveEvent, type: .mouseMoved, at: point)
            }

            // Build every click's events BEFORE posting any, so a construction
            // failure can never leave the button held down.
            var clicks: [(down: CGEvent, up: CGEvent)] = []
            for clickIndex in 1...clickCount {
                guard
                    let down = CGEvent(
                        mouseEventSource: source,
                        mouseType: downType,
                        mouseCursorPosition: point,
                        mouseButton: button
                    ),
                    let up = CGEvent(
                        mouseEventSource: source,
                        mouseType: upType,
                        mouseCursorPosition: point,
                        mouseButton: button
                    )
                else {
                    throw BridgeError.invalidInput("Failed to construct click events")
                }
                // The "click count" field is what makes the OS treat repeated
                // clicks as double-/triple-click rather than independent
                // single clicks. CoreGraphics exposes it via setIntegerValueField.
                down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIndex))
                up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIndex))
                if !modifiers.isEmpty {
                    down.flags = modifiers
                    up.flags = modifiers
                }
                clicks.append((down, up))
            }

            // down, hold, up — per click. WebKit asks the system which buttons
            // are pressed when it HANDLES an event (see `buttonHoldInterval`),
            // so the button must stay down until Safari has processed the
            // press. Between the clicks of a double/triple click the same pause
            // lets the previous mouseUp be processed with nothing held; the
            // click-state sequence (1, 2, 3) is unchanged.
            for (index, click) in clicks.enumerated() {
                if index > 0 { sleeper(Self.buttonHoldInterval) }
                postOrRecordMouseEvent(click.down, type: downType, at: point)
                sleeper(Self.buttonHoldInterval)
                postOrRecordMouseEvent(click.up, type: upType, at: point)
            }
        }
    }

    /// Core mouseMoved implementation: warps the hardware cursor and posts a
    /// `.mouseMoved` event via the HID tap. Does NOT snapshot or restore the cursor.
    ///
    /// Called by `mouseMove` (via `performWithCursorRestore`) and directly by
    /// `scroll` (which manages its own single save/settle/restore around the
    /// entire move+wheel action so the cursor is only snapshotted once).
    private func mouseMoveCore(to point: CGPoint) {
        warpOrSkipCursor(to: point)
        logger.debug(
            "mouseMove: point=(\(point.x, format: .fixed(precision: 1)), \(point.y, format: .fixed(precision: 1)))"
        )
        guard let event = CGEvent(
            mouseEventSource: source,
            mouseType: .mouseMoved,
            mouseCursorPosition: point,
            mouseButton: .left
        ) else {
            // Non-fatal: log and return. Event construction failures here are
            // extremely rare and the scroll/hover action can still proceed.
            logger.debug("mouseMove: failed to construct mouseMoved event; skipping post")
            return
        }
        postOrRecordMouseEvent(event, type: .mouseMoved, at: point)
    }

    private func postUnicode(utf16: [UInt16], keyDown: Bool, targetPid: pid_t) throws {
        // virtualKey 0 is a placeholder; the unicode string overrides it.
        // Keyboard events use postToPid so they reach Safari regardless of
        // which app is frontmost — see the class-level doc comment.
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: keyDown) else {
            throw BridgeError.invalidInput("Failed to construct unicode keyboard event")
        }
        utf16.withUnsafeBufferPointer { buffer in
            if let base = buffer.baseAddress {
                event.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: base)
            }
        }
        event.postToPid(targetPid)
    }

    // MARK: - Key code map

    /// Symbolic-name → virtual keycode. Names are lower-cased; aliases are
    /// included for ergonomics (e.g. `enter` ≡ `return`). The values come
    /// from `<HIToolbox/Events.h>` (`kVK_*`).
    public static let keyCodeMap: [String: CGKeyCode] = [
        // Whitespace / editing
        "return": 0x24,
        "enter": 0x24,
        "tab": 0x30,
        "space": 0x31,
        "backspace": 0x33,
        "delete": 0x33,            // mac "delete" key is backspace
        "forwarddelete": 0x75,
        "fwddelete": 0x75,
        "escape": 0x35,
        "esc": 0x35,
        // Arrows
        "left": 0x7B,
        "arrowleft": 0x7B,
        "right": 0x7C,
        "arrowright": 0x7C,
        "down": 0x7D,
        "arrowdown": 0x7D,
        "up": 0x7E,
        "arrowup": 0x7E,
        // Navigation
        "home": 0x73,
        "end": 0x77,
        "pageup": 0x74,
        "pagedown": 0x79,
        // Function row
        "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76,
        "f5": 0x60, "f6": 0x61, "f7": 0x62, "f8": 0x64,
        "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F,
        "f13": 0x69, "f14": 0x6B, "f15": 0x71,
        // Letters (handy for shortcut definitions like Cmd+A, Cmd+C, Cmd+V)
        "a": 0x00, "b": 0x0B, "c": 0x08, "d": 0x02,
        "e": 0x0E, "f": 0x03, "g": 0x05, "h": 0x04,
        "i": 0x22, "j": 0x26, "k": 0x28, "l": 0x25,
        "m": 0x2E, "n": 0x2D, "o": 0x1F, "p": 0x23,
        "q": 0x0C, "r": 0x0F, "s": 0x01, "t": 0x11,
        "u": 0x20, "v": 0x09, "w": 0x0D, "x": 0x07,
        "y": 0x10, "z": 0x06,
        // Digits
        "0": 0x1D, "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15,
        "5": 0x17, "6": 0x16, "7": 0x1A, "8": 0x1C, "9": 0x19,
        // Unshifted punctuation. The kVK_ANSI_* keycodes match the US ANSI
        // layout (the layout HID-emitting WebKit hit-tests against). Shifted
        // variants of these keys live in `keyDecodeMap` below and decompose
        // to (baseKey, .maskShift) so `cmd+?` resolves to `cmd+shift+/`.
        ",":  0x2B,  // comma
        ".":  0x2F,  // period
        "/":  0x2C,  // slash
        ";":  0x29,  // semicolon
        "'":  0x27,  // apostrophe
        "[":  0x21,  // left bracket
        "]":  0x1E,  // right bracket
        "\\": 0x2A,  // backslash
        "`":  0x32,  // grave / backtick
        "-":  0x1B,  // minus
        "=":  0x18,  // equals
    ]

    /// Symbolic-name → `(virtualKey, implicitFlags)` map. Used by
    /// ``decodeKeyName(_:)`` so callers can write `?` / `:` / `Cmd+/`
    /// instead of `shift+/`.
    ///
    /// Each entry pairs the printed character with the (unshifted base
    /// keycode, `.maskShift`) tuple. Mac-native composition: `?` is shift +
    /// the `/` key (`kVK_ANSI_Slash` = 0x2C), `:` is shift + `;`, etc. The
    /// dispatcher ORs the implicit flags into any user-specified modifiers
    /// in `ToolDispatcher.parseKeySpec`, so `Cmd+?` cleanly produces
    /// `Cmd+Shift+/`.
    ///
    /// Letters and digits are intentionally NOT in this map — `A` resolves
    /// via `keyCodeMap` (lower-cased) with no implicit shift, preserving the
    /// existing `Cmd+A` / `Cmd+a` semantics (callers compose case via
    /// explicit modifiers).
    public static let keyDecodeMap: [String: (CGKeyCode, CGEventFlags)] = [
        // Shifted top-row digits
        "!":  (0x12, .maskShift),  // shift+1
        "@":  (0x13, .maskShift),  // shift+2
        "#":  (0x14, .maskShift),  // shift+3
        "$":  (0x15, .maskShift),  // shift+4
        "%":  (0x17, .maskShift),  // shift+5
        "^":  (0x16, .maskShift),  // shift+6
        "&":  (0x1A, .maskShift),  // shift+7
        "*":  (0x1C, .maskShift),  // shift+8
        "(":  (0x19, .maskShift),  // shift+9
        ")":  (0x1D, .maskShift),  // shift+0
        // Shifted punctuation
        "_":  (0x1B, .maskShift),  // shift+- (minus → underscore)
        "+":  (0x18, .maskShift),  // shift+= (equals → plus)
        "{":  (0x21, .maskShift),  // shift+[ (left brace)
        "}":  (0x1E, .maskShift),  // shift+] (right brace)
        "|":  (0x2A, .maskShift),  // shift+\ (backslash → pipe)
        ":":  (0x29, .maskShift),  // shift+; (semicolon → colon)
        "\"": (0x27, .maskShift),  // shift+' (apostrophe → double-quote)
        "<":  (0x2B, .maskShift),  // shift+, (comma → less-than)
        ">":  (0x2F, .maskShift),  // shift+. (period → greater-than)
        "?":  (0x2C, .maskShift),  // shift+/ (slash → question-mark)
        "~":  (0x32, .maskShift),  // shift+` (grave → tilde)
    ]
}
