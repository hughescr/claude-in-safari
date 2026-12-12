import AppKit
import Foundation
import os.log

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
/// So an empty list is confirmed against the kernel, which has no such window,
/// and never against `NSRunningApplication.isTerminated`: that property
/// changes only while AppKit's event loop (`NSApplication.run()`) runs on the
/// main thread — under `dispatchMain()` or `RunLoop.main.run()` it never turns
/// true — which holds in the worker but is not something a probe should lean
/// on.
///
/// The rule, in order:
///  1. The list has the application: running; its pid is remembered.
///  2. The list is empty, and the remembered pid is a live process
///     (`kill(pid, 0)`: success or `EPERM`) that the kernel names like the
///     application: running. A pid the kernel has handed to another program
///     does not count, and neither does one the kernel has no entry for (the
///     process is gone).
///  3. Otherwise the kernel's process table of the user's processes is
///     searched for a process of that name: found means running (its pid is
///     remembered; the remembered pid wins when it is among them). This also
///     settles a remembered pid that is alive but whose one-pid name lookup
///     failed (a transient `EINTR`, say): the table names it, so a pid reused
///     by another program is not counted.
///  4. The table could not be read (the sandbox may deny it): a remembered
///     pid that is alive but whose name lookup also failed counts as running
///     by liveness alone, unverified (`unverifiedAlive`): its pid is not
///     given out (`pid` is nil), so native input never targets a process that
///     may not be the application. Otherwise not running: a denied table is
///     the state before this rule existed — a miss with nothing remembered
///     reads as not running.
///  5. Not found in a table that was read: not running.
///
/// The first answer from each source is logged once at `notice`.
final class RunningApplicationProbe: @unchecked Sendable {

    /// One reading.
    enum Reading: Equatable, Sendable {
        /// The list has the application.
        case listed(pid: pid_t)
        /// The list left it out, but the process remembered from an earlier
        /// reading is alive.
        case unlistedButAlive(pid: pid_t)
        /// The list left it out, and nothing was remembered or it was gone, but
        /// the kernel's process table has the application.
        case foundInKernelTable(pid: pid_t)
        /// The list left it out, the remembered process is alive, but neither
        /// its name lookup nor the process table could say what it is: counted
        /// as running, its pid unverified and not given out.
        case unverifiedAlive(pid: pid_t)
        /// None of the sources has it.
        case notRunning

        /// The running process's id, verified to be the application's; nil
        /// when not running, or when the process is unverified.
        var pid: pid_t? {
            switch self {
            case .listed(let pid), .unlistedButAlive(let pid), .foundInKernelTable(let pid): return pid
            case .unverifiedAlive, .notRunning: return nil
            }
        }

        /// Whether the application counts as running (verified or not).
        var isRunning: Bool { self != .notRunning }
    }

    /// One process in the kernel's table.
    struct KernelProcess: Equatable, Sendable {
        let pid: pid_t
        /// The kernel's name for it: the executable's name cut at 16 characters.
        let name: String
    }

    /// What reading the kernel's process table produced.
    enum KernelTable: Equatable, Sendable {
        case processes([KernelProcess])
        /// The read failed (the App Sandbox may refuse it); `errno` says why.
        case denied(errno: Int32)
    }

    /// What the kernel says of one pid.
    enum PidState: Equatable, Sendable {
        case gone
        /// The process exists, and the kernel names it.
        case alive(name: String)
        /// The process exists, but the kernel refused to name it (the lookup
        /// failed; `errno` says why): nothing is known of what it is.
        case aliveNameDenied(errno: Int32)
    }

    private let name: String
    private let executableName: String
    private let list: () -> [pid_t]
    private let pidState: (pid_t) -> PidState
    private let kernelTable: () -> KernelTable
    private let log: (String) -> Void
    private let lock = NSLock()
    private var remembered: pid_t?
    private var loggedSources = Set<String>()

    /// `name` labels the log lines. `executableName` is the kernel's name for
    /// the application's process (at most 16 characters). The three sources:
    /// `list` returns the pids the running-application list has, `pidState`
    /// asks the kernel about one pid, `kernelTable` reads the whole table.
    /// `log` receives each source's first answer.
    init(
        name: String,
        executableName: String,
        list: @escaping () -> [pid_t],
        pidState: @escaping (pid_t) -> PidState,
        kernelTable: @escaping () -> KernelTable,
        log: @escaping (String) -> Void
    ) {
        self.name = name
        self.executableName = executableName
        self.list = list
        self.pidState = pidState
        self.kernelTable = kernelTable
        self.log = log
    }

    private static let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                       category: "RunningApplicationProbe")

    /// Safari's probe, shared by the whole process: a pid seen by any
    /// session's call confirms Safari for every later one. Safari's process
    /// is named `Safari`; "Safari Technology Preview" is a different
    /// executable, and its name is cut to `Safari Technolog`, so it never
    /// matches.
    static let safari = RunningApplicationProbe(
        name: "Safari",
        executableName: "Safari",
        list: {
            NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Safari")
                .filter { !$0.isTerminated }
                .map(\.processIdentifier)
        },
        pidState: { KernelProcessTable.state(of: $0) },
        kernelTable: { KernelProcessTable.userProcesses() },
        log: { message in logger.notice("\(message, privacy: .public)") }
    )

    /// Read the sources now, in the order the type's documentation gives.
    func read() -> Reading {
        let listed = list()
        if let pid = listed.first {
            lock.withLock { remembered = pid }
            noteSource("list", "the running-application list has \(name) (pid \(pid))")
            return .listed(pid: pid)
        }
        let known = lock.withLock { remembered }
        // The remembered pid is alive, but its one-pid name lookup failed: the
        // table decides what it is.
        var unnamed: (pid: pid_t, errno: Int32)?
        if let known {
            switch pidState(known) {
            case .alive(let processName) where processName == executableName:
                noteSource(
                    "remembered-pid",
                    "\(name) is missing from the running-application list, but its process \(known) seen earlier is alive: counted as running"
                )
                return .unlistedButAlive(pid: known)
            case .aliveNameDenied(let code):
                unnamed = (known, code)
            case .alive, .gone:
                break
            }
            if unnamed == nil { forget(known) }
        }
        switch kernelTable() {
        case .processes(let processes):
            let matches = processes.filter { $0.name == executableName }
            if let match = matches.first(where: { $0.pid == known }) ?? matches.first {
                lock.withLock { remembered = match.pid }
                noteSource(
                    "kernel-table",
                    "\(name) is missing from the running-application list and no earlier process is confirmed, but the kernel's process table has it (pid \(match.pid)): counted as running"
                )
                return .foundInKernelTable(pid: match.pid)
            }
            if let known { forget(known) }
            return .notRunning
        case .denied(let code):
            if let unnamed {
                noteSource(
                    "remembered-pid-unverified-\(unnamed.errno)-\(code)",
                    "\(name) is missing from the running-application list; its process \(unnamed.pid) seen earlier is alive, but its name lookup failed (errno \(unnamed.errno)) and the kernel's process table cannot be read (errno \(code)): counted as running, its pid unverified"
                )
                return .unverifiedAlive(pid: unnamed.pid)
            }
            noteSource(
                "kernel-table-denied-\(code)",
                "\(name) is missing from the running-application list and the kernel's process table cannot be read (errno \(code)): counted as not running"
            )
            return .notRunning
        }
    }

    /// Forget `pid` unless another reading has remembered a different one.
    private func forget(_ pid: pid_t) {
        lock.withLock { if remembered == pid { remembered = nil } }
    }

    /// Log the first answer of a source.
    private func noteSource(_ source: String, _ message: String) {
        let first = lock.withLock { loggedSources.insert(source).inserted }
        if first { log(message) }
    }
}

/// The kernel's view of processes, by public API only: `kill(pid, 0)` and
/// `sysctl` (`KERN_PROC`). Both work inside the App Sandbox: `sysctl` returns
/// the whole table, and `kill(pid, 0)` answers `EPERM` for a process that
/// exists (still "exists") and `ESRCH` for one that does not.
enum KernelProcessTable {

    /// Whether `pid` is a live process and its name. `kill(pid, 0)` decides
    /// existence: success or `EPERM` is alive, anything else gone. Then the
    /// kernel's entry for it (`process`) says more: a zombie (exited, not yet
    /// reaped) or no entry at all is gone, an entry gives the name, and a
    /// failed lookup (`errno` recorded) is a live process the kernel will not
    /// name.
    static func state(of pid: pid_t,
                      process: (pid_t) -> Result<kinfo_proc?, ReadError> = { singleProcess($0) }) -> RunningApplicationProbe.PidState {
        guard pid > 0 else { return .gone }
        errno = 0
        if kill(pid, 0) != 0, errno != EPERM { return .gone }
        switch process(pid) {
        case .failure(let error): return .aliveNameDenied(errno: error.code)
        case .success(let info?) where !isZombie(info): return .alive(name: processName(info))
        case .success: return .gone
        }
    }

    /// The current user's processes (every process Safari could be).
    static func userProcesses() -> RunningApplicationProbe.KernelTable {
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_UID, Int32(bitPattern: getuid())]
        switch read(&mib) {
        case .failure(let error): return .denied(errno: error.code)
        case .success(let table):
            return .processes(
                table.filter { !isZombie($0) }
                    .map { .init(pid: $0.kp_proc.p_pid, name: processName($0)) }
            )
        }
    }

    private static func isZombie(_ info: kinfo_proc) -> Bool {
        Int32(info.kp_proc.p_stat) == SZOMB
    }

    struct ReadError: Error, Equatable { let code: Int32 }

    /// `sysctl` of a `KERN_PROC` list. The table can grow between the size
    /// query and the read (`ENOMEM`), so the size gets headroom and the read is
    /// retried.
    private static func read(_ mib: inout [Int32]) -> Result<[kinfo_proc], ReadError> {
        let stride = MemoryLayout<kinfo_proc>.stride
        var lastCode = ENOMEM
        for _ in 0..<4 {
            var size = 0
            if sysctl(&mib, UInt32(mib.count), nil, &size, nil, 0) != 0 { return .failure(ReadError(code: errno)) }
            size += size / 4 + 16 * stride
            var buffer = [UInt8](repeating: 0, count: size)
            if sysctl(&mib, UInt32(mib.count), &buffer, &size, nil, 0) != 0 {
                lastCode = errno
                if lastCode == ENOMEM { continue }
                return .failure(ReadError(code: lastCode))
            }
            let count = size / stride
            let table = buffer.withUnsafeBytes { raw in
                (0..<count).map { raw.loadUnaligned(fromByteOffset: $0 * stride, as: kinfo_proc.self) }
            }
            return .success(table)
        }
        return .failure(ReadError(code: lastCode))
    }

    /// One process's entry: nil when the kernel has none, a failure when the
    /// read failed.
    static func singleProcess(_ pid: pid_t) -> Result<kinfo_proc?, ReadError> {
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        return read(&mib).map { table in table.first { $0.kp_proc.p_pid == pid } }
    }

    /// The kernel's name for a process: its executable's name, cut at 16
    /// characters.
    static func processName(_ info: kinfo_proc) -> String {
        var comm = info.kp_proc.p_comm
        let capacity = MemoryLayout.size(ofValue: comm)
        return withUnsafePointer(to: &comm) {
            $0.withMemoryRebound(to: CChar.self, capacity: capacity) { String(cString: $0) }
        }
    }
}
