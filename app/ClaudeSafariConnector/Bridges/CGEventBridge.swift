import CoreGraphics
import Foundation

/// Synthesizes mouse and keyboard events at the HID-event-tap layer so the
/// `computer` tool can drive Safari (or any focused application) the way a
/// human would. The Safari Web Extension API surface is too narrow for
/// this — it cannot synthesize OS-level input — so we route through
/// CoreGraphics' `CGEvent`.
///
/// Every public method first checks `PermissionsHelper.isAccessibilityGranted()`
/// and throws `BridgeError.accessibilityDenied` if not. Posting events
/// without Accessibility access silently no-ops on macOS, which would
/// translate into mysterious tool failures upstream.
///
/// Coordinates are global flipped (origin top-left, y down), which is
/// what `CGEvent` expects. Callers translating from a Safari/window
/// coordinate space must do the conversion before calling.
public final class CGEventBridge: InputEventBridge {
    /// Optional event source. Pass nil for `CGEventSource(stateID: .hidSystemState)`,
    /// which is the right default for synthesizing user-like input.
    private let source: CGEventSource?

    public init(source: CGEventSource? = CGEventSource(stateID: .hidSystemState)) {
        self.source = source
    }

    // MARK: - Mouse

    public func leftClick(at point: CGPoint, modifiers: CGEventFlags = []) throws {
        try clickInternal(at: point, button: .left, clickCount: 1, modifiers: modifiers)
    }

    public func rightClick(at point: CGPoint, modifiers: CGEventFlags = []) throws {
        try clickInternal(at: point, button: .right, clickCount: 1, modifiers: modifiers)
    }

    public func doubleClick(at point: CGPoint, modifiers: CGEventFlags = []) throws {
        try clickInternal(at: point, button: .left, clickCount: 2, modifiers: modifiers)
    }

    public func tripleClick(at point: CGPoint, modifiers: CGEventFlags = []) throws {
        try clickInternal(at: point, button: .left, clickCount: 3, modifiers: modifiers)
    }

    public func mouseMove(to point: CGPoint) throws {
        try requirePermission()
        guard let event = CGEvent(
            mouseEventSource: source,
            mouseType: .mouseMoved,
            mouseCursorPosition: point,
            mouseButton: .left
        ) else {
            throw BridgeError.invalidInput("Failed to construct mouseMoved event")
        }
        event.post(tap: .cghidEventTap)
    }

    public func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags = []) throws {
        try requirePermission()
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
        try mkEvent(.leftMouseDown, start).post(tap: .cghidEventTap)
        try mkEvent(.leftMouseDragged, end).post(tap: .cghidEventTap)
        try mkEvent(.leftMouseUp, end).post(tap: .cghidEventTap)
    }

    public func scroll(at point: CGPoint, deltaX: Int = 0, deltaY: Int = 0) throws {
        try requirePermission()
        // Move the cursor to the scroll origin first so the scroll lands
        // over the right element (CGEvent scroll events don't carry a
        // location of their own).
        try mouseMove(to: point)
        guard let event = CGEvent(
            scrollWheelEvent2Source: source,
            units: .pixel,
            wheelCount: 2,
            wheel1: Int32(deltaY),
            wheel2: Int32(deltaX),
            wheel3: 0
        ) else {
            throw BridgeError.invalidInput("Failed to construct scroll event")
        }
        event.post(tap: .cghidEventTap)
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
    public func type(text: String) throws {
        try requirePermission()
        guard !text.isEmpty else { return }

        // Iterate over Characters (extended grapheme clusters) so an emoji
        // composed of multiple scalars gets posted as one keystroke pair.
        for character in text {
            let utf16 = Array(character.utf16)
            try postUnicode(utf16: utf16, keyDown: true)
            try postUnicode(utf16: utf16, keyDown: false)
        }
    }

    /// Synthesizes the named key `times` times, optionally with modifiers.
    /// Use this for non-character keys (arrows, escape, return) or for
    /// keyboard shortcuts (Cmd+A).
    public func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags = [], times: Int = 1) throws {
        try requirePermission()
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
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
    }

    /// Looks up a keycode by its symbolic name (case-insensitive). Throws
    /// `BridgeError.unsupportedKey` if not in `keyCodeMap`.
    public func keyCode(forName name: String) throws -> CGKeyCode {
        if let value = Self.keyCodeMap[name.lowercased()] {
            return value
        }
        throw BridgeError.unsupportedKey(name)
    }

    // MARK: - Internals

    private func requirePermission() throws {
        guard PermissionsHelper.isAccessibilityGranted() else {
            throw BridgeError.accessibilityDenied
        }
    }

    private func clickInternal(
        at point: CGPoint,
        button: CGMouseButton,
        clickCount: Int,
        modifiers: CGEventFlags
    ) throws {
        try requirePermission()
        let downType: CGEventType = button == .right ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = button == .right ? .rightMouseUp : .leftMouseUp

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
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
    }

    private func postUnicode(utf16: [UInt16], keyDown: Bool) throws {
        // virtualKey 0 is a placeholder; the unicode string overrides it.
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: keyDown) else {
            throw BridgeError.invalidInput("Failed to construct unicode keyboard event")
        }
        utf16.withUnsafeBufferPointer { buffer in
            if let base = buffer.baseAddress {
                event.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: base)
            }
        }
        event.post(tap: .cghidEventTap)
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
    ]
}
