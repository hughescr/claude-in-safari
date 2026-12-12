import XCTest
@testable import ClaudeSafariConnector

/// `RunningApplicationProbe` reads the running-application list and confirms
/// an empty list against the instance it saw last, because the real list can
/// leave a running application out for a moment (a 25 s cold-launch wait for a
/// Safari that was running). Every test scripts the list; nothing waits.
final class RunningApplicationProbeTests: XCTestCase {

    private final class FakeApp: RunningApplicationInstance {
        var isTerminated = false
        let processIdentifier: pid_t
        init(pid: pid_t) { processIdentifier = pid }
    }

    /// A probe whose list returns `listed` as it stands at each read.
    private final class ScriptedList {
        var listed: [FakeApp] = []
    }

    private func makeProbe(_ script: ScriptedList) -> RunningApplicationProbe {
        RunningApplicationProbe(name: "Test") { script.listed }
    }

    func testListedApplicationIsRunning() {
        let script = ScriptedList()
        script.listed = [FakeApp(pid: 42)]
        XCTAssertEqual(makeProbe(script).read(), .listed(pid: 42))
    }

    /// The regression: the list leaves a running application out for one read.
    /// It still counts as running, with the pid seen last.
    func testMomentarilyUnlistedApplicationStillCountsAsRunning() {
        let script = ScriptedList()
        let app = FakeApp(pid: 42)
        let probe = makeProbe(script)
        script.listed = [app]
        XCTAssertEqual(probe.read(), .listed(pid: 42))

        script.listed = []
        XCTAssertEqual(probe.read(), .unlistedButAlive(pid: 42))
        XCTAssertEqual(probe.read().pid, 42)

        script.listed = [app]
        XCTAssertEqual(probe.read(), .listed(pid: 42))
    }

    /// An application that has exited is not running, and stays not running
    /// until the list has it again.
    func testExitedApplicationIsNotRunning() {
        let script = ScriptedList()
        let app = FakeApp(pid: 42)
        let probe = makeProbe(script)
        script.listed = [app]
        _ = probe.read()

        script.listed = []
        app.isTerminated = true
        XCTAssertEqual(probe.read(), .notRunning)
        XCTAssertNil(probe.read().pid)
    }

    func testNeverSeenAndUnlistedIsNotRunning() {
        XCTAssertEqual(makeProbe(ScriptedList()).read(), .notRunning)
    }

    /// A listed instance that has already exited (the list not yet updated) is
    /// not counted.
    func testListedButExitedInstanceIsNotRunning() {
        let script = ScriptedList()
        let app = FakeApp(pid: 42)
        app.isTerminated = true
        script.listed = [app]
        XCTAssertEqual(makeProbe(script).read(), .notRunning)
    }

    /// After a restart the new instance is the one kept: a later momentary
    /// miss reports the new pid, and the old instance's exit does not count.
    func testRestartedApplicationIsTrackedByItsNewInstance() {
        let script = ScriptedList()
        let old = FakeApp(pid: 42)
        let probe = makeProbe(script)
        script.listed = [old]
        _ = probe.read()

        old.isTerminated = true
        let new = FakeApp(pid: 43)
        script.listed = [old, new]
        XCTAssertEqual(probe.read(), .listed(pid: 43))

        script.listed = []
        XCTAssertEqual(probe.read(), .unlistedButAlive(pid: 43))
    }
}
