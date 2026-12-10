import Foundation

/// An async mutex: at most one holder at a time, held across the holder's
/// suspension points without blocking any thread. `CGEventBridge` runs every
/// public input action inside `run`, so two callers sharing a bridge (two MCP
/// sessions of one worker) can never interleave their events.
///
/// - Waiters SUSPEND (a checked continuation); nothing blocks a cooperative
///   thread. The internal `NSLock` only guards the fields below for a few
///   instructions in synchronous code and is never held across an `await`.
/// - Re-entrant per task: a task already inside `run` for this lock (tracked
///   in a task-local) runs `body` directly instead of deadlocking on itself.
/// - A waiter whose task is cancelled stops waiting (throws
///   `CancellationError`) and is removed from the queue, so it can never be
///   handed the lock; a task already cancelled when it asks never waits.
/// - The holder releases in a `defer`, on return and on throw alike, and
///   `release` hands the lock directly to the next waiter (FIFO, though no
///   caller relies on the order), or marks it free.
final class InputActionLock: @unchecked Sendable {
    @TaskLocal private static var heldLocks: Set<ObjectIdentifier> = []

    private struct Waiter {
        let id: UInt64
        let continuation: CheckedContinuation<Void, Error>
    }

    private let state = NSLock()
    private var isHeld = false
    private var waiters: [Waiter] = []
    private var nextWaiterID: UInt64 = 0

    /// Test seam: called (outside the internal lock) each time a caller is
    /// queued to wait, so tests can tell deterministically that a second
    /// action is blocked behind the first.
    var waiterQueuedObserverForTest: (() -> Void)?

    func run<T>(_ body: () async throws -> T) async throws -> T {
        let key = ObjectIdentifier(self)
        if Self.heldLocks.contains(key) {
            return try await body()
        }
        try await acquire()
        defer { release() }
        var held = Self.heldLocks
        held.insert(key)
        return try await Self.$heldLocks.withValue(held) {
            try await body()
        }
    }

    private func makeWaiterID() -> UInt64 {
        state.lock()
        defer { state.unlock() }
        nextWaiterID &+= 1
        return nextWaiterID
    }

    private func acquire() async throws {
        let id = makeWaiterID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                enqueueOrTake(Waiter(id: id, continuation: continuation))
            }
        } onCancel: {
            cancelWaiter(id: id)
        }
    }

    /// Takes the lock for `waiter` when it is free, else queues it. A task
    /// already cancelled is refused (its cancellation handler may have run
    /// before it was queued, and would not find it).
    private func enqueueOrTake(_ waiter: Waiter) {
        state.lock()
        if Task.isCancelled {
            state.unlock()
            waiter.continuation.resume(throwing: CancellationError())
            return
        }
        if !isHeld {
            isHeld = true
            state.unlock()
            waiter.continuation.resume()
            return
        }
        waiters.append(waiter)
        let observer = waiterQueuedObserverForTest
        state.unlock()
        observer?()
    }

    /// Removes a still-queued waiter and wakes it with `CancellationError`.
    /// A waiter already handed the lock is no longer queued: it keeps the
    /// lock and releases it as usual.
    private func cancelWaiter(id: UInt64) {
        state.lock()
        guard let index = waiters.firstIndex(where: { $0.id == id }) else {
            state.unlock()
            return
        }
        let waiter = waiters.remove(at: index)
        state.unlock()
        waiter.continuation.resume(throwing: CancellationError())
    }

    private func release() {
        state.lock()
        guard !waiters.isEmpty else {
            isHeld = false
            state.unlock()
            return
        }
        let next = waiters.removeFirst()
        state.unlock()
        // Ownership passes straight to `next`: `isHeld` stays true.
        next.continuation.resume()
    }
}
