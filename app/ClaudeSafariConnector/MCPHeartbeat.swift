import Foundation
import os.log

// Writer side of the MCP heartbeat file. The reader lives in the SwiftUI
// status view at `app/ClaudeSafariConnector/UI/MCPHeartbeatReader.swift`
// (statusview-ux owner) and decodes the JSON we emit here via
// `JSONDecoder.DateDecodingStrategy.iso8601` — keep the on-disk format
// compatible with that strategy (no fractional seconds; basic
// `YYYY-MM-DDTHH:MM:SSZ` form).

/// Best-effort liveness heartbeat for the SwiftUI status view (Task #6).
///
/// Every successful `tools/call` invocation calls `recordCall()` which
/// updates a small JSON file inside the App Group container:
///
/// ```json
/// {
///   "lastCallAt": "2026-05-22T14:33:18Z",
///   "recentCallCount60s": 7,
///   "pid": 12345
/// }
/// ```
///
/// `recentCallCount60s` is computed from an internal rolling window of
/// per-call timestamps; entries older than 60 seconds are pruned on each
/// update. The window is held in memory (not persisted to disk) — across
/// restarts the count resets to 1, which is the right thing semantically
/// (a fresh process has no prior in-flight history).
///
/// ## Contract — do not change without coordinating with StatusView
///
/// - Path: `<App Group container>/mcp-heartbeat.json`
/// - File MUST be written atomically (`Data.write(to:options:.atomic)`)
///   so the reader can never observe a torn / partial JSON document.
/// - `lastCallAt` is ISO 8601 in the basic Internet date-time form
///   without fractional seconds (e.g. `2026-05-22T14:33:18Z`). This is
///   the format produced by `ISO8601DateFormatter`'s default options and
///   the format accepted by `JSONDecoder.DateDecodingStrategy.iso8601`.
///   The reader in `UI/MCPHeartbeatReader.swift` depends on this — do
///   NOT switch to `.withFractionalSeconds` without updating the reader
///   in lockstep.
/// - Errors are silently swallowed: missing App Group container, write
///   failures, JSON encode failures — all treated as best-effort. The UI
///   falls back to "idle" when the file is missing or stale.
///
/// ## Thread safety
///
/// Internal state mutation (the rolling timestamp window) is serialized
/// behind a dedicated dispatch queue so multiple `tools/call` handlers
/// firing concurrently can't corrupt the in-memory window.
///
/// ## Naming
///
/// This namespace is named `MCPHeartbeatWriter` (not `MCPHeartbeat`) to
/// avoid a collision with the `struct MCPHeartbeat: Decodable` data
/// model declared in `UI/MCPHeartbeatReader.swift`.
enum MCPHeartbeatWriter {

    // MARK: - Tunables

    /// Width of the rolling window used to compute `recentCallCount60s`.
    /// 60 seconds matches the field name; bumping one without the other
    /// will silently break the UI's semantic.
    static let windowSeconds: TimeInterval = 60.0

    /// Filename relative to the App Group container. Public so the
    /// reader (StatusView) can resolve the same path.
    static let filename = "mcp-heartbeat.json"

    // MARK: - Internal state

    /// Rolling window of call timestamps (seconds since reference date).
    /// All mutation goes through `queue` so concurrent writers can't tear
    /// the array. Kept as Double instead of Date so the prune loop avoids
    /// repeated Date arithmetic on the hot path.
    nonisolated(unsafe) private static var recentCalls: [TimeInterval] = []

    private static let queue = DispatchQueue(
        label: "com.rungie.claude-in-safari.mcp.heartbeat",
        qos: .utility
    )

    private static let logger = Logger(
        subsystem: "com.rungie.claude-in-safari",
        category: "MCPHeartbeat"
    )

    // Single shared formatter — Foundation's ISO 8601 formatter is
    // thread-safe for read but we still keep it stateless to avoid any
    // future reconfiguration races.
    //
    // Default options (`.withInternetDateTime`) emit
    // `YYYY-MM-DDTHH:MM:SSZ` — basic Internet date-time form, no
    // fractional seconds. This matches what
    // `JSONDecoder.DateDecodingStrategy.iso8601` accepts (see the
    // reader in `UI/MCPHeartbeatReader.swift`). Adding
    // `.withFractionalSeconds` would silently break the reader.
    private static let iso8601Formatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    // MARK: - Public API

    /// Record a `tools/call` invocation. Updates the in-memory rolling
    /// window and writes a fresh heartbeat file atomically. All errors
    /// are swallowed — the UI just shows "idle" if anything goes wrong.
    static func recordCall(
        appGroupId: String = AppConstants.appGroupId,
        now: Date = Date(),
        pid: Int32 = getpid()
    ) {
        queue.async {
            let nowTs = now.timeIntervalSinceReferenceDate
            let cutoff = nowTs - windowSeconds

            // Drop expired entries (operate on the prefix because the
            // array is append-only and therefore sorted ascending).
            if let firstFresh = recentCalls.firstIndex(where: { $0 >= cutoff }) {
                if firstFresh > 0 {
                    recentCalls.removeFirst(firstFresh)
                }
            } else if !recentCalls.isEmpty {
                // Every entry is expired.
                recentCalls.removeAll(keepingCapacity: true)
            }
            recentCalls.append(nowTs)

            guard let url = heartbeatURL(appGroupId: appGroupId) else {
                // App Group container unavailable — silently give up.
                // The UI treats a missing file as "idle".
                return
            }

            let payload: [String: Any] = [
                "lastCallAt": iso8601Formatter.string(from: now),
                "recentCallCount60s": recentCalls.count,
                "pid": Int(pid)
            ]

            do {
                let data = try JSONSerialization.data(
                    withJSONObject: payload,
                    options: [.sortedKeys]
                )
                try data.write(to: url, options: .atomic)
            } catch {
                // Swallow: best-effort. Log at debug only so a wedged
                // App Group doesn't spam the unified log.
                logger.debug(
                    "heartbeat write failed: \(String(describing: error), privacy: .public)"
                )
            }
        }
    }

    /// Resolve the on-disk path inside the App Group container.
    /// Returns nil if the container is unavailable (sandbox not yet
    /// initialized, missing entitlement, etc.) — callers must treat
    /// nil as a benign skip.
    static func heartbeatURL(appGroupId: String = AppConstants.appGroupId) -> URL? {
        guard let container = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: appGroupId
        ) else {
            return nil
        }
        return container.appendingPathComponent(filename)
    }

    // MARK: - Test seam

    /// Reset the in-memory rolling window. For unit tests only — calling
    /// this on a live MCP server would skew the counter.
    static func _resetForTesting() {
        queue.sync { recentCalls.removeAll(keepingCapacity: false) }
    }
}
