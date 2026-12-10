/**
 * Let every queued microtask (and the ones they queue, up to a fixed depth)
 * run, without involving any timer. For tests that must observe that an async
 * handler is still pending at a point where it would already have settled
 * without the wait under test.
 */
export async function flushMicrotasks(): Promise<void> {
    for(let i = 0; i < 20; i++) {
        await Promise.resolve();
    }
}
