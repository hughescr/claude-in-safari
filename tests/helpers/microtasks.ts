/**
 * Let every queued microtask (and the ones they queue, up to `depth` levels)
 * run, without involving any timer. For tests that must observe that an async
 * handler is still pending at a point where it would already have settled
 * without the wait under test.
 */
export async function flushMicrotasks(depth = 20): Promise<void> {
    for(let i = 0; i < depth; i++) {
        await Promise.resolve();
    }
}
