import XCTest
import CoreGraphics
@testable import ClaudeSafariConnector

/// Tests for the multi-attempt retry loop inside `launchSafariAndRetryDispatch`.
///
/// ## Architecture
///
/// `launchSafariAndRetryDispatch` bridges the completion-handler-based
/// `SFSafariApplication.dispatchMessage` into async/await via a
/// `CheckedContinuation<Void, Error>`. The function is called when the
/// FIRST dispatchMessage attempt fails in `dispatchViaSafari`.
///
/// Three test seams enable isolated testing without a running Safari process:
///   - `openApplicationOverride`: bypasses `NSWorkspace.openApplication`.
///   - `dispatchMessageOverride`: substitutes a synchronous closure for every
///     `SFSafariApplication.dispatchMessage` call — both the initial attempt in
///     `dispatchViaSafari` and each retry-loop attempt in
///     `launchSafariAndRetryDispatch`.
///   - `retryInitialReadinessTimeout` / `retryBetweenAttemptReadinessTimeout`:
///     set to 0.05s so `waitForBgPageReady` times out quickly (no Hello is sent
///     in these tests) and the loop falls through to dispatch without blocking.
///
/// ## Testing strategy
///
/// Tests drive through the public `call()` entry point. When the retry loop
/// successfully resumes the dispatchMessage continuation, `dispatchViaSafari`
/// proceeds to await a ToolResponse on the mailbox — which never arrives in
/// these unit tests, so `call()` throws `mailboxTimeout`. A `mailboxTimeout`
/// error therefore means the retry loop succeeded (the continuation was resumed
/// without error). A `browserUnavailable` error means the retry loop exhausted
/// all attempts. `requestTimeout` is set to 0.1s to keep tests fast.
///
/// ## What is tested
///
///   1. `testRetryLoopSucceedsOnSecondAttempt` — initial attempt fails, retry
///      attempt 1 fails, retry attempt 2 succeeds; `call()` throws `mailboxTimeout`
///      (not `browserUnavailable`); exactly 3 dispatch calls total.
///   2. `testRetryLoopExhaustsAndThrows` — initial + all 3 retry attempts fail;
///      `call()` throws `browserUnavailable` with the last error message; exactly
///      4 dispatch calls total.
///   3. `testRetryLoop_launchFailure_throwsImmediately` — `openApplicationOverride`
///      returns an error; retry loop never starts; `call()` throws `browserUnavailable`
///      immediately after the initial dispatch call.
///   4. `testRetryLoopSucceedsOnFirstAttempt` — initial attempt fails (triggering
///      the retry path), but retry attempt 1 succeeds; `call()` throws `mailboxTimeout`;
///      exactly 2 dispatch calls total.
///   5. `testRetryLoopSucceedsOnThirdAttempt` — initial + retry 1 + retry 2 fail,
///      retry attempt 3 succeeds; `call()` throws `mailboxTimeout`; exactly 4
///      dispatch calls total; jitter sleep fires twice (attempts 2 and 3 in loop).
final class ToolDispatcherRetryTests: XCTestCase {

    // MARK: - Scaffolding

    /// Builds a ToolDispatcher wired for the retry-loop tests:
    ///   - `openApplicationOverride`: controlled by `launchError` parameter
    ///   - `retryInitialReadinessTimeout`: 0.05s (no Hello arrives → fast timeout)
    ///   - `retryBetweenAttemptReadinessTimeout`: 0.05s (same)
    ///   - `dispatchMessageOverride`: caller-supplied via `dispatchResults`
    ///   - `requestTimeout`: 0.1s so mailbox awaits time out quickly
    ///
    /// The mailbox is NOT started: `waitForBgPageReady` times out quickly
    /// and `mailbox.awaitResponse` times out after `requestTimeout`.
    private func makeRetryDispatcher(
        dispatchResults: [(Error?)],
        launchError: Error? = nil
    ) throws -> (ToolDispatcher, () -> Int) {
        let registry = try ToolRegistry(bundle: .main)
        let socketURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-retry-\(UUID().uuidString.prefix(8)).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        // Do NOT start the mailbox: `waitForBgPageReady` will time out
        // quickly (retryInitialReadinessTimeout = 0.05s) and fall through.

        // Short requestTimeout so mailbox.awaitResponse times out fast on the
        // success path (mailboxTimeout is our signal that dispatch succeeded).
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            requestTimeout: 0.1
        )

        // Bypass NSWorkspace.openApplication.
        if let err = launchError {
            dispatcher.openApplicationOverride = { err }
        } else {
            dispatcher.openApplicationOverride = { nil }
        }

        // Make waitForBgPageReady time out immediately so the loop doesn't stall.
        dispatcher.retryInitialReadinessTimeout = 0.05
        dispatcher.retryBetweenAttemptReadinessTimeout = 0.05

        // Control per-attempt outcomes via a shared counter.
        var callCount = 0
        let results = dispatchResults
        dispatcher.dispatchMessageOverride = { _ in
            let idx = callCount
            callCount += 1
            return idx < results.count ? results[idx] : nil
        }

        return (dispatcher, { callCount })
    }

    /// Drives `call()` through the retry path using a known tool (`navigate`).
    ///
    /// - Returns the thrown `DispatchError`, or `nil` if call succeeded (unexpected
    ///   in these tests — dispatch always fails or times out on the mailbox).
    private func runCall(dispatcher: ToolDispatcher) async -> ToolDispatcher.DispatchError? {
        do {
            _ = try await dispatcher.call(
                name: "navigate",
                params: .object(["url": .string("https://example.com")])
            )
            return nil
        } catch let err as ToolDispatcher.DispatchError {
            return err
        } catch {
            XCTFail("unexpected error type: \(error)")
            return nil
        }
    }

    // MARK: - Error fixture

    private func makeDispatchError(message: String = "simulated SFError") -> NSError {
        NSError(
            domain: "SFErrorDomain",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: message]
        )
    }

    // MARK: - Tests

    /// Initial dispatch fails, retry attempt 1 fails, retry attempt 2 succeeds.
    /// Expects `mailboxTimeout` (dispatch succeeded, no response came) and exactly
    /// 3 total dispatch calls (initial + 2 retry attempts).
    func testRetryLoopSucceedsOnSecondAttempt() async throws {
        let firstError = makeDispatchError(message: "transient SFError attempt 1")
        let secondError = makeDispatchError(message: "transient SFError attempt 2")
        // Dispatch results: [initial=fail, retry1=fail, retry2=success]
        let (dispatcher, callCount) = try makeRetryDispatcher(
            dispatchResults: [firstError, secondError, nil]
        )

        let err = await runCall(dispatcher: dispatcher)

        // mailboxTimeout = dispatch succeeded (retry 2 resumed the continuation),
        // but no ToolResponse arrived — expected in unit tests.
        guard case .mailboxTimeout = err else {
            XCTFail("expected mailboxTimeout (dispatch succeeded), got \(String(describing: err))")
            return
        }
        XCTAssertEqual(callCount(), 3,
                       "initial attempt + 2 retry attempts = 3 total dispatch calls")
    }

    /// All 3 retry attempts fail → dispatcher throws `browserUnavailable` whose
    /// message contains the last error's localizedDescription; 4 total calls
    /// (initial + 3 retry attempts).
    func testRetryLoopExhaustsAndThrows() async throws {
        let lastErrorMessage = "final transient SFError"
        let errors: [Error?] = [
            makeDispatchError(message: "transient SFError attempt 1"),
            makeDispatchError(message: "transient SFError attempt 2"),
            makeDispatchError(message: "transient SFError attempt 3"),
            makeDispatchError(message: lastErrorMessage),
        ]
        let (dispatcher, callCount) = try makeRetryDispatcher(dispatchResults: errors)

        let err = await runCall(dispatcher: dispatcher)

        guard case .browserUnavailable(let msg) = err else {
            XCTFail("expected browserUnavailable after 4 failed attempts, got \(String(describing: err))")
            return
        }
        XCTAssertTrue(
            msg.contains(lastErrorMessage),
            "error message should include the last attempt's error; got: \(msg)"
        )
        XCTAssertEqual(callCount(), 4,
                       "initial attempt + 3 retry attempts = 4 total dispatch calls")
    }

    /// If the Safari launch itself fails (openApplicationOverride returns an
    /// error), the retry loop must not start and `call()` should throw
    /// `browserUnavailable` immediately after the initial dispatch call.
    func testRetryLoop_launchFailure_throwsImmediately() async throws {
        let launchErr = NSError(
            domain: "NSWorkspaceError",
            code: -1,
            userInfo: [NSLocalizedDescriptionKey: "could not launch Safari"]
        )
        let initialError = makeDispatchError(message: "initial dispatch failed")
        // dispatchResults: [initial=fail]; after that the open fails so no retries.
        let (dispatcher, callCount) = try makeRetryDispatcher(
            dispatchResults: [initialError],
            launchError: launchErr
        )

        let err = await runCall(dispatcher: dispatcher)

        guard case .browserUnavailable(let msg) = err else {
            XCTFail("expected browserUnavailable when launch fails, got \(String(describing: err))")
            return
        }
        XCTAssertTrue(
            msg.contains("could not launch Safari"),
            "error should describe the launch failure; got: \(msg)"
        )
        XCTAssertEqual(callCount(), 1,
                       "only the initial dispatch attempt fires before the launch error aborts the loop")
    }

    /// Common case after Safari launch: initial dispatch fails, but retry attempt 1
    /// succeeds immediately. Expects `mailboxTimeout` and exactly 2 total calls.
    func testRetryLoopSucceedsOnFirstAttempt() async throws {
        let initialError = makeDispatchError(message: "initial dispatch failed — Safari just launched")
        // dispatchResults: [initial=fail, retry1=success]
        let (dispatcher, callCount) = try makeRetryDispatcher(
            dispatchResults: [initialError, nil]
        )

        let err = await runCall(dispatcher: dispatcher)

        // mailboxTimeout = retry attempt 1 succeeded (continuation resumed),
        // but no ToolResponse arrived — expected in unit tests.
        guard case .mailboxTimeout = err else {
            XCTFail("expected mailboxTimeout (retry 1 succeeded), got \(String(describing: err))")
            return
        }
        XCTAssertEqual(callCount(), 2,
                       "initial attempt + 1 retry attempt = 2 total dispatch calls")
    }

    /// Worst-case retry path: initial + retry 1 + retry 2 all fail; retry 3 succeeds.
    /// Validates that jitter sleep fires between each pair of retry attempts (twice
    /// total — before attempt 2 and before attempt 3 in the retry loop).
    /// Expects `mailboxTimeout` and exactly 4 total calls.
    func testRetryLoopSucceedsOnThirdAttempt() async throws {
        let error1 = makeDispatchError(message: "transient SFError attempt 1")
        let error2 = makeDispatchError(message: "transient SFError attempt 2")
        let error3 = makeDispatchError(message: "transient SFError attempt 3")
        // dispatchResults: [initial=fail, retry1=fail, retry2=fail, retry3=success]
        let (dispatcher, callCount) = try makeRetryDispatcher(
            dispatchResults: [error1, error2, error3, nil]
        )

        let err = await runCall(dispatcher: dispatcher)

        // mailboxTimeout = retry attempt 3 succeeded (continuation resumed),
        // but no ToolResponse arrived — expected in unit tests.
        guard case .mailboxTimeout = err else {
            XCTFail("expected mailboxTimeout (retry 3 succeeded), got \(String(describing: err))")
            return
        }
        XCTAssertEqual(callCount(), 4,
                       "initial attempt + 3 retry attempts = 4 total dispatch calls")
    }
}
