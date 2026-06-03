import Combine
import Foundation
import SwiftUI

// MARK: - Heartbeat data

/// Decoded content of `mcp-heartbeat.json` written by the MCP server process.
struct MCPHeartbeat: Decodable {
    let lastCallAt: Date
    let recentCallCount60s: Int
    let pid: Int
}

// MARK: - Display state

/// Human-readable MCP session state derived from the heartbeat file.
enum MCPSessionStatus: Equatable {
    /// File missing, unreadable, unparseable, or `lastCallAt` > 30 s old.
    case idle
    /// File is fresh; `recentCallCount60s` == 0.
    case activeIdle
    /// File is fresh; `recentCallCount60s` > 0.
    case activeCalls(Int)

    var displayText: String {
        switch self {
        case .idle:
            return "MCP Session: Idle"
        case .activeIdle:
            return "MCP Session: Active (idle)"
        case .activeCalls(let count):
            return "MCP Session: Active (\(count) call\(count == 1 ? "" : "s") in last minute)"
        }
    }
}

// MARK: - SwiftUI ViewModel

/// `ObservableObject` wrapper around `MCPHeartbeatReader` for use in SwiftUI
/// views. Manages the reader lifecycle and publishes `sessionStatus` for view
/// updates.
@MainActor
final class MCPHeartbeatReaderViewModel: ObservableObject {
    @Published private(set) var sessionStatus: MCPSessionStatus = .idle

    private let reader = MCPHeartbeatReader()
    private var cancellable: AnyCancellable?

    func start() {
        guard cancellable == nil else { return }
        cancellable = reader.statusPublisher
            .receive(on: RunLoop.main)
            .sink { [weak self] status in
                self?.sessionStatus = status
            }
        reader.start()
    }

    func stop() {
        reader.stop()
        cancellable?.cancel()
        cancellable = nil
    }
}

// MARK: - Reader

/// Reads and polls `mcp-heartbeat.json` from the App Group container.
///
/// Usage:
/// ```swift
/// let reader = MCPHeartbeatReader()
/// reader.statusPublisher
///     .receive(on: RunLoop.main)
///     .assign(to: &$mcpSessionStatus)
/// ```
///
/// Call `start()` to begin polling; call `stop()` (or let it deinit) to cancel.
final class MCPHeartbeatReader {

    // MARK: Public

    /// Publishes the current session status whenever it changes (or on every
    /// tick, so the 30-second staleness window is reflected promptly).
    let statusPublisher: AnyPublisher<MCPSessionStatus, Never>

    // MARK: Private

    private let subject = CurrentValueSubject<MCPSessionStatus, Never>(.idle)
    private var timerCancellable: AnyCancellable?
    private let heartbeatURL: URL?

    // MARK: Init

    init() {
        statusPublisher = subject.eraseToAnyPublisher()

        // Resolve the App Group container once at init time — the path is
        // stable for the lifetime of the process.
        heartbeatURL = FileManager.default
            .containerURL(forSecurityApplicationGroupIdentifier: AppConstants.appGroupId)?
            .appendingPathComponent("mcp-heartbeat.json")
    }

    deinit {
        stop()
    }

    // MARK: Lifecycle

    /// Begin polling every 2 seconds. Safe to call multiple times; subsequent
    /// calls are no-ops if already running.
    func start() {
        guard timerCancellable == nil else { return }

        // Skip polling under XCTest: the test host launches the unregistered,
        // ad-hoc-signed `${TMPDIR}` bundle through this same UI path, and
        // `read()`'s `Data(contentsOf:)` on the App-Group `mcp-heartbeat.json`
        // blocks on a container-daemon round-trip that never answers for that
        // bundle — wedging the XCTest host on the main thread before it can
        // connect (`hung before establishing connection`). The published
        // status stays `.idle`, which is correct for the test bundle. See
        // `AppConstants.isRunningUnderXCTest`.
        guard !AppConstants.isRunningUnderXCTest else { return }

        // #41 fix B: `read()` does `Data(contentsOf:)` on the App-Group
        // container — a container-daemon round-trip that, on the main thread at
        // launch, blocks the window's first draw (and can wedge Cmd-Q). Run BOTH
        // the initial read and every 2 s timer tick off-main on a utility queue,
        // then hop back to main to publish. The `.idle` subject default is
        // correct until the first real value lands a frame later.
        publishReadOffMain()
        timerCancellable = Timer.publish(every: 2, on: .main, in: .common)
            .autoconnect()
            .sink { [weak self] _ in
                self?.publishReadOffMain()
            }
    }

    /// Read the heartbeat off the main thread, then publish on main. Used for
    /// both the initial read and each timer tick so neither blocks the UI.
    private func publishReadOffMain() {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self else { return }
            let status = self.read()
            DispatchQueue.main.async { [weak self] in
                self?.subject.send(status)
            }
        }
    }

    /// Cancel polling. The last published status remains visible; it will
    /// become stale once the heartbeat ages past 30 s, but no further updates
    /// will arrive until `start()` is called again.
    func stop() {
        timerCancellable?.cancel()
        timerCancellable = nil
    }

    // MARK: Read

    /// Synchronously parse the heartbeat file and derive the display status.
    /// Designed to be cheap — a single file read of a tiny JSON blob.
    private func read() -> MCPSessionStatus {
        guard let url = heartbeatURL else {
            // App Group container unavailable — sandbox / entitlement edge case.
            return .idle
        }

        guard let data = try? Data(contentsOf: url) else {
            // File absent (MCP server never ran) or unreadable.
            return .idle
        }

        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        guard let heartbeat = try? decoder.decode(MCPHeartbeat.self, from: data) else {
            // Torn write or schema mismatch — treat as idle.
            return .idle
        }

        let age = Date().timeIntervalSince(heartbeat.lastCallAt)
        guard age <= 30 else {
            // Heartbeat is too old (server not active for > 30 s).
            return .idle
        }

        if heartbeat.recentCallCount60s > 0 {
            return .activeCalls(heartbeat.recentCallCount60s)
        } else {
            return .activeIdle
        }
    }
}
