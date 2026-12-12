import XCTest
@testable import ClaudeSafariConnector

/// `RunningApplicationProbe` reads the running-application list and confirms
/// an empty list against the kernel (a remembered pid, then the process
/// table), because the real list can leave a running application out for a
/// moment (a 25 s cold-launch wait for a Safari that was running). Every
/// probe test scripts the three sources; nothing waits.
final class RunningApplicationProbeTests: XCTestCase {

    private typealias Probe = RunningApplicationProbe

    /// The three sources, as they stand at each read, and a record of what the
    /// probe asked of them.
    private final class Script: @unchecked Sendable {
        var listed: [pid_t] = []
        var pidStates: [pid_t: Probe.PidState] = [:]
        var table: Probe.KernelTable = .processes([])
        private(set) var pidStateAsks: [pid_t] = []
        private(set) var tableReads = 0
        private(set) var logs: [String] = []

        func makeProbe() -> Probe {
            Probe(
                name: "Test",
                executableName: "Safari",
                list: { self.listed },
                pidState: { pid in
                    self.pidStateAsks.append(pid)
                    return self.pidStates[pid] ?? .gone
                },
                kernelTable: {
                    self.tableReads += 1
                    return self.table
                },
                log: { self.logs.append($0) }
            )
        }
    }

    private func safari(_ pid: pid_t) -> Probe.KernelProcess { .init(pid: pid, name: "Safari") }

    // MARK: - The list answers

    func testListedApplicationIsRunningWithoutAskingTheKernel() {
        let script = Script()
        script.listed = [42]
        XCTAssertEqual(script.makeProbe().read(), .listed(pid: 42))
        XCTAssertTrue(script.pidStateAsks.isEmpty)
        XCTAssertEqual(script.tableReads, 0)
    }

    /// After a restart the new pid is the one remembered.
    func testRestartedApplicationIsTrackedByItsNewPid() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()
        script.listed = [43]
        XCTAssertEqual(probe.read(), .listed(pid: 43))

        script.listed = []
        script.pidStates = [42: .gone, 43: .alive(name: "Safari")]
        XCTAssertEqual(probe.read(), .unlistedButAlive(pid: 43))
        XCTAssertEqual(script.pidStateAsks, [43])
    }

    // MARK: - The remembered pid answers

    /// The regression: the list leaves a running application out for one
    /// read. It still counts as running, with the pid seen last, and the
    /// process table is not read.
    func testMomentarilyUnlistedApplicationStillCountsAsRunning() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        XCTAssertEqual(probe.read(), .listed(pid: 42))

        script.listed = []
        script.pidStates = [42: .alive(name: "Safari")]
        XCTAssertEqual(probe.read(), .unlistedButAlive(pid: 42))
        XCTAssertEqual(probe.read().pid, 42)
        XCTAssertEqual(script.tableReads, 0)

        script.listed = [42]
        XCTAssertEqual(probe.read(), .listed(pid: 42))
    }

    /// The one-pid name lookup of a live remembered pid fails (here a
    /// transient `EINTR`) after the pid was reused by another program: the
    /// table names it, so it is not counted, and it is forgotten.
    func testRememberedPidWhoseNameLookupFailsIsSettledByTheTable() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()
        script.listed = []
        script.pidStates = [42: .aliveNameDenied(errno: EINTR)]
        script.table = .processes([.init(pid: 42, name: "zsh")])
        XCTAssertEqual(probe.read(), .notRunning)
        XCTAssertFalse(probe.read().isRunning)
        XCTAssertEqual(script.pidStateAsks, [42], "the reused pid is forgotten")
        XCTAssertEqual(script.tableReads, 2)
    }

    /// The name lookup fails but the table has the remembered pid as the
    /// application: running, with that pid (verified by the table).
    func testRememberedPidWhoseNameLookupFailsIsConfirmedByTheTable() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()
        script.listed = []
        script.pidStates = [42: .aliveNameDenied(errno: EINTR)]
        script.table = .processes([safari(7), safari(42)])
        XCTAssertEqual(probe.read(), .foundInKernelTable(pid: 42))
        XCTAssertEqual(probe.read().pid, 42)
    }

    /// The name lookup fails and the table cannot be read either: the live
    /// pid counts as running by liveness alone, but its pid is not given out
    /// (input must not target a pid that may be another program's). Logged
    /// once.
    func testRememberedPidUnnamedWithADeniedTableIsRunningButGivesNoPid() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()
        script.listed = []
        script.pidStates = [42: .aliveNameDenied(errno: EINTR)]
        script.table = .denied(errno: EPERM)
        XCTAssertEqual(probe.read(), .unverifiedAlive(pid: 42))
        let reading = probe.read()
        XCTAssertTrue(reading.isRunning)
        XCTAssertNil(reading.pid)
        XCTAssertEqual(script.logs.filter { $0.contains("its pid unverified") }.count, 1)
        XCTAssertThrowsError(try SafariUIQueries.inputPid(from: reading)) { error in
            XCTAssertEqual(error as? BridgeError, .safariProcessUnverified)
        }
    }

    /// Native input takes only a verified pid; not running is its own error.
    func testInputPidTakesOnlyAVerifiedPid() throws {
        XCTAssertEqual(try SafariUIQueries.inputPid(from: .listed(pid: 5)), 5)
        XCTAssertEqual(try SafariUIQueries.inputPid(from: .unlistedButAlive(pid: 6)), 6)
        XCTAssertEqual(try SafariUIQueries.inputPid(from: .foundInKernelTable(pid: 7)), 7)
        XCTAssertThrowsError(try SafariUIQueries.inputPid(from: .notRunning)) { error in
            XCTAssertEqual(error as? BridgeError, .safariNotRunning)
        }
    }

    /// The kernel names processes (it names others) but gives no name for the
    /// remembered pid: that process is gone, so the table is searched, and the
    /// pid is forgotten.
    func testRememberedPidWithNoNameFromAKernelThatNamesProcessesFallsThroughToTheTable() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()
        script.listed = []
        script.pidStates = [42: .gone]
        script.table = .processes([safari(77)])
        XCTAssertEqual(probe.read(), .foundInKernelTable(pid: 77))
        XCTAssertEqual(script.tableReads, 1)
        XCTAssertEqual(script.pidStateAsks, [42])
    }

    /// Safari quit for real: its pid is gone and the table has no Safari. Not
    /// running, and the dead pid is forgotten (not asked about again).
    func testQuitApplicationIsNotRunningAndItsPidIsForgotten() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()

        script.listed = []
        script.pidStates = [42: .gone]
        script.table = .processes([.init(pid: 1, name: "launchd")])
        XCTAssertEqual(probe.read(), .notRunning)
        XCTAssertNil(probe.read().pid)
        XCTAssertEqual(script.pidStateAsks, [42], "the second read did not ask about the forgotten pid")
        XCTAssertEqual(script.tableReads, 2)
    }

    /// The kernel handed the dead Safari's pid to another program: that is not
    /// Safari. With no Safari in the table, not running.
    func testReusedPidIsNotTheApplication() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()

        script.listed = []
        script.pidStates = [42: .alive(name: "zsh")]
        script.table = .processes([.init(pid: 42, name: "zsh")])
        XCTAssertEqual(probe.read(), .notRunning)
    }

    /// A reused pid, while Safari has restarted under another pid: the table
    /// finds the new one.
    func testReusedPidWithRestartedApplicationFindsTheNewPid() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()

        script.listed = []
        script.pidStates = [42: .alive(name: "zsh")]
        script.table = .processes([.init(pid: 42, name: "zsh"), safari(77)])
        XCTAssertEqual(probe.read(), .foundInKernelTable(pid: 77))
    }

    // MARK: - The kernel table answers

    /// A new probe's first read lands in a miss window: nothing remembered, the
    /// table has Safari. Running, remembered from then on.
    func testFirstReadMissWithNothingRememberedFindsTheApplicationInTheTable() {
        let script = Script()
        let probe = script.makeProbe()
        script.table = .processes([.init(pid: 1, name: "launchd"), safari(55)])
        XCTAssertEqual(probe.read(), .foundInKernelTable(pid: 55))
        XCTAssertTrue(script.pidStateAsks.isEmpty, "nothing was remembered to ask about")

        script.pidStates = [55: .alive(name: "Safari")]
        XCTAssertEqual(probe.read(), .unlistedButAlive(pid: 55))
        XCTAssertEqual(script.tableReads, 1, "the remembered pid answered the second read")
    }

    /// True cold launch: the list is empty and so is the table's Safari.
    /// Safari Technology Preview's name (cut to 16 characters) and Safari's
    /// helper agents are not Safari.
    func testApplicationAbsentEverywhereIsNotRunning() {
        let script = Script()
        script.table = .processes([
            .init(pid: 1, name: "launchd"),
            .init(pid: 2, name: "Safari Technolog"),
            .init(pid: 3, name: "SafariLaunchAgen"),
            .init(pid: 4, name: "safari"),
        ])
        XCTAssertEqual(script.makeProbe().read(), .notRunning)
        XCTAssertEqual(script.tableReads, 1)
    }

    /// Several processes share the name: the remembered pid wins if the
    /// kernel still lists it.
    func testTablePrefersTheRememberedPid() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [5]
        _ = probe.read()

        script.listed = []
        script.pidStates = [5: .gone]
        script.table = .processes([safari(9), safari(5)])
        XCTAssertEqual(probe.read(), .foundInKernelTable(pid: 5))
    }

    func testTableWithSeveralMatchesAndNothingRememberedTakesTheFirst() {
        let script = Script()
        script.table = .processes([safari(9), safari(5)])
        XCTAssertEqual(script.makeProbe().read(), .foundInKernelTable(pid: 9))
    }

    // MARK: - The sandbox denies the table

    /// A denied table degrades to the list alone: with nothing remembered, a
    /// miss reads as not running (the behaviour before the table existed).
    func testDeniedTableWithNothingRememberedIsNotRunning() {
        let script = Script()
        script.table = .denied(errno: EPERM)
        XCTAssertEqual(script.makeProbe().read(), .notRunning)
    }

    /// With the table denied, a remembered pid the kernel names still answers
    /// verified; one it cannot name counts only unverified; a gone one is not
    /// running.
    func testDeniedTableStillConfirmsARememberedPid() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()

        script.listed = []
        script.table = .denied(errno: EPERM)
        script.pidStates = [42: .alive(name: "Safari")]
        XCTAssertEqual(probe.read(), .unlistedButAlive(pid: 42))

        script.pidStates = [42: .aliveNameDenied(errno: EPERM)]
        XCTAssertEqual(probe.read(), .unverifiedAlive(pid: 42))

        script.pidStates = [42: .gone]
        XCTAssertEqual(probe.read(), .notRunning)
    }

    // MARK: - Logging

    /// Each source's first answer is logged, once.
    func testEachSourceIsLoggedOnce() {
        let script = Script()
        let probe = script.makeProbe()
        script.listed = [42]
        _ = probe.read()
        _ = probe.read()
        XCTAssertEqual(script.logs.count, 1)
        XCTAssertTrue(script.logs[0].contains("running-application list has Test (pid 42)"))

        script.listed = []
        script.pidStates = [42: .alive(name: "Safari")]
        _ = probe.read()
        _ = probe.read()
        XCTAssertEqual(script.logs.count, 2)
        XCTAssertTrue(script.logs[1].contains("process 42"))

        script.pidStates = [42: .gone]
        script.table = .processes([safari(8)])
        _ = probe.read()
        XCTAssertEqual(script.logs.count, 3)
        XCTAssertTrue(script.logs[2].contains("kernel's process table has it (pid 8)"))

        script.pidStates = [8: .gone]
        script.table = .denied(errno: EPERM)
        _ = probe.read()
        _ = probe.read()
        XCTAssertEqual(script.logs.count, 4)
        XCTAssertTrue(script.logs[3].contains("errno \(EPERM)"))

        script.table = .denied(errno: EINVAL)
        _ = probe.read()
        XCTAssertEqual(script.logs.count, 5, "a different errno is a different answer")
        XCTAssertTrue(script.logs[4].contains("errno \(EINVAL)"))
    }

    /// A true "not running" is the expected cold-launch answer, not a source
    /// to report.
    func testNotRunningIsNotLogged() {
        let script = Script()
        _ = script.makeProbe().read()
        XCTAssertTrue(script.logs.isEmpty)
    }

    // MARK: - The real kernel readers

    /// Run `executable` as a child and return it, running.
    private func launchChild(_ executable: String, _ arguments: [String]) throws -> Process {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: executable)
        child.arguments = arguments
        try child.run()
        return child
    }

    func testStateOfThisProcessIsAliveWithItsName() {
        let state = KernelProcessTable.state(of: getpid())
        guard case .alive(let name) = state else { return XCTFail("\(state)") }
        XCTAssertFalse(name.isEmpty)
    }

    /// What the kernel's entry for a live pid says: its name; a failed lookup
    /// is a live process that is not named (errno kept); no entry, or a
    /// zombie, is gone.
    func testStateOfALivePidFollowsTheKernelEntry() {
        var named = kinfo_proc()
        named.kp_proc.p_stat = Int8(SRUN)
        withUnsafeMutablePointer(to: &named.kp_proc.p_comm) {
            $0.withMemoryRebound(to: CChar.self, capacity: 17) { _ = strlcpy($0, "Safari", 17) }
        }
        var zombie = named
        zombie.kp_proc.p_stat = Int8(SZOMB)
        let me = getpid()
        XCTAssertEqual(KernelProcessTable.state(of: me) { _ in .success(named) }, .alive(name: "Safari"))
        XCTAssertEqual(KernelProcessTable.state(of: me) { _ in .failure(.init(code: EPERM)) }, .aliveNameDenied(errno: EPERM))
        XCTAssertEqual(KernelProcessTable.state(of: me) { _ in .success(nil) }, .gone)
        XCTAssertEqual(KernelProcessTable.state(of: me) { _ in .success(zombie) }, .gone)
        XCTAssertEqual(KernelProcessTable.state(of: Int32.max) { _ in .success(named) }, .gone, "kill says no such process")
    }

    /// `kill(pid, 0)` answers `EPERM` for a process of another owner, which
    /// still exists.
    func testStateOfAnotherOwnersProcessIsAlive() throws {
        try XCTSkipIf(getuid() == 0, "root may signal launchd, so the EPERM path is not exercised")
        XCTAssertEqual(KernelProcessTable.state(of: 1), .alive(name: "launchd"))
    }

    func testStateOfAChildIsAliveWhileRunningAndGoneAfterItIsReaped() throws {
        let child = try launchChild("/bin/sleep", ["600"])
        defer { if child.isRunning { child.terminate(); child.waitUntilExit() } }
        XCTAssertEqual(KernelProcessTable.state(of: child.processIdentifier), .alive(name: "sleep"))

        child.terminate()
        child.waitUntilExit()
        XCTAssertEqual(KernelProcessTable.state(of: child.processIdentifier), .gone)
    }

    func testStateOfNoPidIsGone() {
        XCTAssertEqual(KernelProcessTable.state(of: 0), .gone)
        XCTAssertEqual(KernelProcessTable.state(of: -1), .gone)
    }

    /// The table lists this user's processes with the kernel's names.
    func testUserProcessesListsARunningChildByName() throws {
        let child = try launchChild("/bin/sleep", ["600"])
        defer { child.terminate(); child.waitUntilExit() }
        guard case .processes(let processes) = KernelProcessTable.userProcesses() else {
            return XCTFail("the table could not be read")
        }
        XCTAssertTrue(processes.contains(.init(pid: child.processIdentifier, name: "sleep")))
        XCTAssertTrue(processes.contains { $0.pid == getpid() })
    }

    /// The probe built on the real readers finds a process by name.
    func testProbeOnTheRealKernelFindsAChildAndLosesItWhenItExits() throws {
        let child = try launchChild("/bin/sleep", ["600"])
        defer { if child.isRunning { child.terminate(); child.waitUntilExit() } }
        let probe = Probe(
            name: "sleep",
            executableName: "sleep",
            list: { [] },
            pidState: { KernelProcessTable.state(of: $0) },
            kernelTable: { KernelProcessTable.userProcesses() },
            log: { _ in }
        )
        XCTAssertEqual(probe.read(), .foundInKernelTable(pid: child.processIdentifier))
        XCTAssertEqual(probe.read(), .unlistedButAlive(pid: child.processIdentifier))

        child.terminate()
        child.waitUntilExit()
        let other = probe.read()
        if case .foundInKernelTable(let pid) = other {
            XCTAssertNotEqual(pid, child.processIdentifier, "another sleep may be running, never the reaped child")
        } else {
            XCTAssertEqual(other, .notRunning)
        }
    }
}
