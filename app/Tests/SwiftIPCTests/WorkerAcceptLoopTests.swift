import XCTest
import Darwin
import os.log
@testable import ClaudeSafariConnector

final class WorkerAcceptLoopTests: XCTestCase {
    private func tempDirectory() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-accept-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// Thread-safe recorder for the injected backoff sleeper: the accept loop runs
    /// on its own thread, the test reads after an expectation has synchronised.
    private final class SleepRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var delays: [TimeInterval] = []
        func record(_ delay: TimeInterval) { lock.lock(); delays.append(delay); lock.unlock() }
        var recorded: [TimeInterval] { lock.lock(); defer { lock.unlock() }; return delays }
    }

    private func makeManager(
        directory: URL,
        accept: @escaping (MCPSocketListener) throws -> MCPSocketConnection,
        onFailure: @escaping () -> Void,
        retrySleep: @escaping (TimeInterval) -> Void = { _ in }
    ) throws -> WorkerSessionManager {
        WorkerSessionManager(
            registry: try ToolRegistry(),
            inputBridge: CGEventBridge(),
            windowBridge: AppleScriptBridge(),
            mailboxesDir: directory,
            logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "WorkerAcceptLoop"),
            onIdleExit: {},
            acceptConnection: accept,
            onAcceptFailure: onFailure,
            // Default: no real backoff wait. Tests that care record the delays.
            acceptRetrySleep: retrySleep
        )
    }

    func testTransientErrorsRetryThenAcceptRealConnection() throws {
        let directory = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let accepted = expectation(description: "real connection accepted after transient failures")
        // Accessed only by the single accept thread. No process-wide fd exhaustion.
        var errors: [Int32] = [EINTR, ECONNABORTED, EMFILE, ENFILE, ENOBUFS, ENOMEM, EAGAIN]
        let sleeps = SleepRecorder()
        let connected = DispatchSemaphore(value: 0)
        let releaseFinalAccept = DispatchSemaphore(value: 0)
        var didAccept = false
        let manager = try makeManager(directory: directory, accept: { listener in
            if !errors.isEmpty { throw MCPSocketChannelError.io(errno: errors.removeFirst()) }
            if didAccept {
                XCTAssertEqual(releaseFinalAccept.wait(timeout: .now() + 2), .success)
                throw MCPSocketChannelError.closed
            }
            XCTAssertEqual(connected.wait(timeout: .now() + 2), .success)
            // The kernel connection is already queued; no poll timeout elapses.
            let connection = try listener.accept()
            didAccept = true
            accepted.fulfill()
            return connection
        }, onFailure: { XCTFail("transient errors must not exit the worker") },
        retrySleep: { sleeps.record($0) })
        defer {
            manager.stopAcceptLoop()
            releaseFinalAccept.signal()
            manager.waitForTestAcceptLoopExit()
        }
        let url = directory.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        try manager.startAcceptLoop(acceptURL: url)
        let client = MCPSocketClient(socketURL: url)
        try client.connect()
        connected.signal()
        defer { client.disconnect() }
        // A malformed request is rejected by the real connection handler. Its
        // `malformed_request` refusal proves the loop not only accepted but
        // dispatched the later connection.
        try client.send(Data("invalid request".utf8))
        let rejected = expectation(description: "real handler rejects malformed request")
        DispatchQueue.global(qos: .userInteractive).async {
            do {
                let reply = try JSONDecoder().decode(WorkerSessionReply.self, from: client.receive())
                XCTAssertFalse(reply.ready)
                XCTAssertEqual(reply.reason, "malformed_request")
            } catch {
                XCTFail("malformed request must be refused in words, got \(error)")
            }
            rejected.fulfill()
        }
        wait(for: [accepted, rejected], timeout: 10)
        XCTAssertTrue(manager.isAcceptListenerBound)
        // Seven consecutive transient errors: doubling from 100 ms, capped at 1 s.
        XCTAssertEqual(sleeps.recorded, [0.1, 0.2, 0.4, 0.8, 1, 1, 1])
    }

    func testDeliberateStopEndsLoopAndClearsReadiness() throws {
        let directory = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let entered = expectation(description: "accept operation entered")
        let release = DispatchSemaphore(value: 0)
        let manager = try makeManager(directory: directory, accept: { _ in
            entered.fulfill()
            _ = release.wait(timeout: .now() + 2)
            // EBADF/EINVAL are normal only AFTER the explicit stop token.
            throw MCPSocketChannelError.io(errno: EINVAL)
        }, onFailure: { XCTFail("deliberate stop must not trigger process recovery") })
        let url = directory.appendingPathComponent(MailboxLocation.acceptSocketFileName)
        try manager.startAcceptLoop(acceptURL: url)
        wait(for: [entered], timeout: 2)
        manager.stopAcceptLoop()
        XCTAssertFalse(manager.isAcceptListenerBound)
        release.signal()
        manager.waitForTestAcceptLoopExit()
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func testStopDuringRealAcceptPollEndsLoop() throws {
        let directory = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let entered = expectation(description: "real accept poll entered")
        let releasePoll = DispatchSemaphore(value: 0)
        let manager = try makeManager(directory: directory, accept: { listener in
            try listener.accept(pollForReadability: { _, _, milliseconds in
                XCTAssertEqual(milliseconds, 1000)
                entered.fulfill()
                XCTAssertEqual(releasePoll.wait(timeout: .now() + 2), .success)
                return 0 // explicitly elapse one poll slice AFTER stop()
            })
        }, onFailure: { XCTFail("stop must not be fatal") })
        try manager.startAcceptLoop(acceptURL: directory.appendingPathComponent(MailboxLocation.acceptSocketFileName))
        wait(for: [entered], timeout: 2)
        manager.stopAcceptLoop()
        releasePoll.signal()
        manager.waitForTestAcceptLoopExit()
        XCTAssertFalse(manager.isAcceptListenerBound)
    }

    func testUnexpectedListenerFailureClearsReadinessAndRequestsRecovery() throws {
        let directory = try tempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let failures: [MCPSocketChannelError] = [.closed, .io(errno: EBADF), .io(errno: EINVAL), .io(errno: ENOTSOCK)]
        for failure in failures {
            let recovery = expectation(description: "fatal \(failure) requests process recovery")
            let manager = try makeManager(directory: directory, accept: { _ in
                throw failure
            }, onFailure: { recovery.fulfill() })
            let url = directory.appendingPathComponent(MailboxLocation.acceptSocketFileName)
            try manager.startAcceptLoop(acceptURL: url)
            wait(for: [recovery], timeout: 2)
            manager.waitForTestAcceptLoopExit()
            XCTAssertFalse(manager.isAcceptListenerBound)
            XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
            // The exact XPC wake contract must now report false, not a stale bind.
            let wake = WorkerXPCListener(
                machServiceName: "com.rungie.claude-in-safari.test.\(UUID().uuidString)",
                rendezvousIsBound: { manager.isAcceptListenerBound },
                logger: Logger(subsystem: "com.rungie.claude-in-safari.Tests", category: "WorkerAcceptLoop")
            )
            wake.wake { XCTAssertFalse($0) }
        }
    }
}

extension WorkerSessionManager {
    func waitForTestAcceptLoopExit(file: StaticString = #filePath, line: UInt = #line) {
        let exited = XCTestExpectation(description: "accept loop exited")
        testHookNotifyAcceptLoopExit { exited.fulfill() }
        // The group notification drives success; the timeout is a hang guard.
        XCTAssertEqual(XCTWaiter.wait(for: [exited], timeout: 2), .completed, file: file, line: line)
    }
}
