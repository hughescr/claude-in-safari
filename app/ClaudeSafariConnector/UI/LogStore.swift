import Combine
import Foundation
import os.log

/// Lightweight in-memory ring buffer of log entries displayed in the Logs tab.
///
/// We deliberately don't try to plumb this into Apple's `os.log` system in v1:
/// `OSLogStore` requires entitlement that the sandbox blocks for non-host
/// processes, and shelling out to `log show` would exceed the sandbox profile.
/// Instead, callers (MCPServer, ToolDispatcher, the SwiftUI views themselves)
/// can `LogStore.shared.append(...)` to surface user-visible activity, while
/// `os.Logger` keeps writing to the unified system log for engineers.
///
/// The store is bounded — `capacity` entries — so a long-running connector
/// can't drift into unbounded memory. New entries push out the oldest.
///
/// Thread-safe: all writes funnel through `serialQueue` and we publish on
/// the main thread so SwiftUI views can observe `@Published` directly.
final class LogStore: ObservableObject {
    /// Singleton accessor. We make it a `let` so callers can capture without
    /// worrying about lifetime.
    static let shared = LogStore()

    /// One log entry. Plain struct — no Codable needs in v1.
    struct Entry: Identifiable, Equatable {
        let id: UUID
        let timestamp: Date
        let level: Level
        let category: String
        let message: String

        init(level: Level, category: String, message: String) {
            self.id = UUID()
            self.timestamp = Date()
            self.level = level
            self.category = category
            self.message = message
        }
    }

    enum Level: String, CaseIterable, Equatable {
        case debug
        case info
        case warning
        case error

        var symbol: String {
            switch self {
            case .debug:   return "DBG"
            case .info:    return "INF"
            case .warning: return "WRN"
            case .error:   return "ERR"
            }
        }
    }

    /// Maximum number of entries retained in the buffer. The view tails the
    /// last N; older entries are dropped silently.
    let capacity: Int

    /// Backing store. `@Published` so the LogsView re-renders.
    @Published private(set) var entries: [Entry] = []

    private let serialQueue = DispatchQueue(
        label: "com.hughescr.ClaudeSafariConnector.LogStore"
    )

    private init(capacity: Int = 200) {
        self.capacity = capacity
    }

    /// Append a new entry. Safe to call from any thread.
    func append(level: Level, category: String, message: String) {
        let entry = Entry(level: level, category: category, message: message)
        serialQueue.async { [weak self] in
            guard let self else { return }
            DispatchQueue.main.async {
                self.entries.append(entry)
                if self.entries.count > self.capacity {
                    self.entries.removeFirst(self.entries.count - self.capacity)
                }
            }
        }
    }

    /// Convenience for one-shot calls in views.
    func info(_ message: String, category: String = "UI") {
        append(level: .info, category: category, message: message)
    }

    func warn(_ message: String, category: String = "UI") {
        append(level: .warning, category: category, message: message)
    }

    func error(_ message: String, category: String = "UI") {
        append(level: .error, category: category, message: message)
    }

    /// Wipe the buffer. Used by SettingsView's reset button.
    func clear() {
        DispatchQueue.main.async {
            self.entries.removeAll(keepingCapacity: true)
        }
    }

    /// Render the buffer as a single newline-joined string. Suitable for the
    /// LogsView TextEditor and the (future) "Copy logs" button.
    func formattedText() -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return entries.map { e in
            "\(formatter.string(from: e.timestamp)) [\(e.level.symbol)] \(e.category): \(e.message)"
        }.joined(separator: "\n")
    }
}
