import AppKit
import Foundation
import os.log

/// What `RunningApplicationProbe` needs of a running application.
/// `NSRunningApplication` conforms; tests use a fake.
protocol RunningApplicationInstance: AnyObject {
    var isTerminated: Bool { get }
    var processIdentifier: pid_t { get }
}

extension NSRunningApplication: RunningApplicationInstance {}

/// Whether an application is running, and its process id: the ONE reader of
/// that for Safari (`RunningApplicationProbe.safari`), used by the dispatcher's
/// cold-launch decision (`ToolDispatcher.isSafariRunning`) and by
/// `SafariUIQueries.safariPid()` (the native input paths).
///
/// The running-application list (`NSRunningApplication.runningApplications(
/// withBundleIdentifier:)`, the same list as `NSWorkspace.runningApplications`)
/// is not enough on its own: read off the main thread, it can omit an
/// application that is running for a moment while another process checks out
/// of Launch Services, such as an `osascript` that sent an Apple Event, as it
/// exits. Polled every 1–2 ms from an `.accessory` app, it left Safari out
/// about once per such exit. A dispatcher that read that as "Safari is not
/// running" launched Safari and waited 25 s for a startup hello that a page
/// already running never sends.
///
/// The instance the list returned last does not flicker: its `isTerminated`
/// turns true only when that process has exited (updated on the main run loop,
/// which every mode that dispatches runs). So the probe keeps it, and an
/// empty list reads as "not running" only when no instance was seen yet or
/// the one seen last has exited.
final class RunningApplicationProbe: @unchecked Sendable {

    /// One reading.
    enum Reading: Equatable, Sendable {
        /// The list has the application.
        case listed(pid: pid_t)
        /// The list left it out, but the instance seen last has not exited.
        case unlistedButAlive(pid: pid_t)
        /// The list left it out, and no instance was seen or the one seen last
        /// has exited.
        case notRunning

        /// The running process's id; nil when not running.
        var pid: pid_t? {
            switch self {
            case .listed(let pid), .unlistedButAlive(let pid): return pid
            case .notRunning: return nil
            }
        }
    }

    private let name: String
    private let list: () -> [any RunningApplicationInstance]
    private let lock = NSLock()
    private var lastSeen: (any RunningApplicationInstance)?
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                category: "RunningApplicationProbe")

    /// `name` labels the log lines; `list` returns the running instances of
    /// the application.
    init(name: String, list: @escaping () -> [any RunningApplicationInstance]) {
        self.name = name
        self.list = list
    }

    /// Safari's probe, shared by the whole process: an instance seen by any
    /// session's call confirms Safari for every later one.
    static let safari = RunningApplicationProbe(name: "Safari") {
        NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Safari")
    }

    /// Read the list now; fall back to the instance seen last when it is empty.
    func read() -> Reading {
        let listed = list()
        let reading: Reading = lock.withLock {
            if let instance = listed.first(where: { !$0.isTerminated }) {
                lastSeen = instance
                return .listed(pid: instance.processIdentifier)
            }
            if let last = lastSeen, !last.isTerminated {
                return .unlistedButAlive(pid: last.processIdentifier)
            }
            lastSeen = nil
            return .notRunning
        }
        if case .unlistedButAlive(let pid) = reading {
            logger.notice(
                "\(self.name, privacy: .public) is missing from the running-application list, but its process \(pid, privacy: .public) seen last has not exited: counted as running"
            )
        }
        return reading
    }
}
