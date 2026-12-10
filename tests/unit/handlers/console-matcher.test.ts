import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    jest
} from 'bun:test';
import { ownerChecked } from '../../helpers/owner-checked';
import { InvalidParamsError, NotSupportedError } from '@/errors';
import {
    type WorkerFactory,
    type WorkerLike,
    makeWorkerConsoleMatcher
} from '@/extension/drains';

/**
 * Controllable fake `regex-worker.js` Worker. Captures the (single) `message`
 * and `error` handlers the matcher attaches at construction, records every
 * `postMessage` payload (so a test can assert correlation ids), and exposes
 * `reply` / `replyError` / `fireError` to drive the worker's side
 * deterministically. `terminate()` is counted so tests can prove the
 * timeout/error paths kill the wedged instance.
 */
interface FakeWorker extends WorkerLike {
    /** Every payload the matcher posted, in order. */
    readonly posts:          { id: number, pattern: string, candidates: readonly string[] }[]
    /** How many `message` / `error` listeners are currently attached. */
    readonly listenerCounts: { message: number, error: number }
    /** How many times `terminate()` was called. */
    readonly terminateCount: number
    /** Deliver a successful reply for the given correlation id. */
    reply:                   (id: number, indices: number[]) => void
    /** Deliver an `ok:false` compile-error reply for the given id. */
    replyError:              (id: number, error: string) => void
    /** Fire the worker-level `error` event. */
    fireError:               () => void
}

function makeFakeWorker(): FakeWorker {
    const posts: { id: number, pattern: string, candidates: readonly string[] }[] = [];
    const messageHandlers: ((ev: { data?: unknown }) => void)[] = [];
    const errorHandlers: ((ev: { data?: unknown }) => void)[] = [];
    let terminateCount = 0;

    const worker: FakeWorker = {
        posts,
        get listenerCounts() {
            return { message: messageHandlers.length, error: errorHandlers.length };
        },
        get terminateCount() {
            return terminateCount;
        },
        postMessage(message) {
            posts.push(message);
        },
        terminate() {
            terminateCount += 1;
        },
        addEventListener(type, handler) {
            if(type === 'message') {
                messageHandlers.push(handler);
            } else {
                errorHandlers.push(handler);
            }
        },
        reply(id, indices) {
            for(const h of messageHandlers) {
                h({ data: { id, ok: true, indices } });
            }
        },
        replyError(id, error) {
            for(const h of messageHandlers) {
                h({ data: { id, ok: false, error } });
            }
        },
        fireError() {
            for(const h of errorHandlers) {
                h({ data: undefined });
            }
        },
    };
    return worker;
}

/**
 * A factory that hands out a fresh {@link FakeWorker} on each call and remembers
 * every instance it produced — so a test can prove the matcher recreated the
 * worker (a new instance) after a timeout / error, and assert against the live
 * one.
 */
function makeTrackingFactory(): { factory: WorkerFactory, instances: FakeWorker[] } {
    const instances: FakeWorker[] = [];
    const factory: WorkerFactory = () => {
        const w = makeFakeWorker();
        instances.push(w);
        return w;
    };
    return { factory, instances };
}

describe('makeWorkerConsoleMatcher — correlation + listener lifecycle', () => {
    it('serializes two concurrent matches and resolves each with its OWN result set', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);

        // Two concurrent calls share the singleton worker, but the host
        // SERIALIZES them: only the head is posted until it settles.
        const p1 = matcher('alpha', ['a', 'b', 'c']);
        const p2 = matcher('beta', ['d', 'e']);

        // Exactly one worker was constructed, and ONLY the head has been posted —
        // the second request waits in the FIFO queue (its clock hasn't started).
        expect(instances).toHaveLength(1);
        const w = instances[0]!;
        expect(w.posts).toHaveLength(1);
        const post1 = w.posts[0]!;
        expect(post1.pattern).toBe('alpha');

        // Settle the head. That drains the next queued request onto the worker.
        w.reply(post1.id, [1, 2]);
        await expect(p1).resolves.toEqual([1, 2]);

        // The second request is now the in-flight head, posted with a DISTINCT id.
        expect(w.posts).toHaveLength(2);
        const post2 = w.posts[1]!;
        expect(post2.pattern).toBe('beta');
        expect(post2.id).not.toBe(post1.id);
        w.reply(post2.id, [0]);
        await expect(p2).resolves.toEqual([0]);
    });

    it('attaches exactly ONE message + ONE error listener regardless of request count', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);

        const promises = [
            matcher('p1', ['x']),
            matcher('p2', ['y']),
            matcher('p3', ['z']),
        ];
        const w = instances[0]!;
        // No per-request listener accumulation — handlers attach once at
        // worker-creation, not per match.
        expect(w.listenerCounts).toEqual({ message: 1, error: 1 });

        // Serialized: reply to the in-flight head, which posts the next queued
        // request; repeat until all three drain. (No dangling rejections.)
        for(let i = 0; i < 3; i++) {
            const post = w.posts[i]!;
            w.reply(post.id, []);
        }
        await Promise.all(promises);
        // Still exactly one of each after all replies settle.
        expect(w.listenerCounts).toEqual({ message: 1, error: 1 });
    });

    it('maps an ok:false reply to the "not a valid regex" InvalidParamsError', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);
        const p = matcher('[', ['x']);
        const w = instances[0]!;
        w.replyError(w.posts[0]!.id, 'Invalid regular expression');
        await expect(p).rejects.toBeInstanceOf(InvalidParamsError);
        await expect(p).rejects.toThrow(/not a valid regex/);
    });

    it('ignores an unroutable reply id (e.g. the -1 malformed sentinel)', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);
        const p = matcher('ok', ['x']);
        const w = instances[0]!;
        // A reply for an id we never issued must NOT settle our pending request.
        w.reply(-1, [0]);
        w.replyError(999, 'stray');
        // Race the pending match against a settled sentinel: if the stray replies
        // had (wrongly) settled `p`, the race could resolve to its value; the
        // sentinel guarantees the race resolves promptly either way so we can
        // assert `p` is still pending (race yields the sentinel marker).
        const sentinel = Symbol('pending');
        const raced = await Promise.race([p, Promise.resolve(sentinel)]);
        expect(raced).toBe(sentinel);
        // The real reply still routes correctly.
        w.reply(w.posts[0]!.id, [0]);
        await expect(p).resolves.toEqual([0]);
    });
});

describe('makeWorkerConsoleMatcher — timeout + recreate', () => {
    beforeAll(() => {
        jest.useFakeTimers();
    });
    beforeEach(() => {
        jest.clearAllMocks();
    });
    afterEach(() => {
        jest.clearAllTimers();
    });
    afterAll(() => {
        jest.useRealTimers();
    });

    it('rejects the pending request and terminates + recreates the worker on timeout', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);

        const p = matcher('(a+)+$', ['aaaaaaaaaa']);
        const w1 = instances[0]!;
        // Worker never replies → the 250ms watchdog fires.
        jest.advanceTimersByTime(250);
        await expect(p).rejects.toBeInstanceOf(InvalidParamsError);
        await expect(p).rejects.toThrow(/timed out/);
        // The wedged worker was forcibly terminated.
        expect(w1.terminateCount).toBe(1);

        // The NEXT request recreates the worker (a fresh instance), not the
        // terminated one.
        const p2 = matcher('ok', ['x']);
        expect(instances).toHaveLength(2);
        const w2 = instances[1]!;
        expect(w2).not.toBe(w1);
        w2.reply(w2.posts[0]!.id, [0]);
        await expect(p2).resolves.toEqual([0]);
    });

    it('times out the in-flight HEAD alone; the queued sibling resolves on the respawned worker', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);

        // Head is catastrophic; sibling is benign and queued behind it. Only the
        // head has been posted — the sibling's watchdog clock has NOT started.
        const pHead = matcher('(a+)+$', ['aaaa']);
        const pSibling = matcher('also-pending', ['x']);
        const w1 = instances[0]!;
        expect(w1.posts).toHaveLength(1);
        expect(w1.posts[0]!.pattern).toBe('(a+)+$');

        // The head's watchdog fires. ONLY the head is rejected — and its error
        // carries the HEAD's own pattern, never the sibling's.
        jest.advanceTimersByTime(250);
        await expect(pHead).rejects.toThrow(/timed out/);
        await expect(pHead).rejects.toBeInstanceOf(InvalidParamsError);
        try {
            await pHead;
        } catch (err) {
            expect((err as InvalidParamsError).data).toMatchObject({ pattern: '(a+)+$' });
        }
        // The wedged worker was terminated and a fresh one respawned for the
        // sibling, which now runs (its clock started only when it was posted).
        expect(w1.terminateCount).toBe(1);
        expect(instances).toHaveLength(2);
        const w2 = instances[1]!;
        expect(w2).not.toBe(w1);
        expect(w2.posts).toHaveLength(1);
        expect(w2.posts[0]!.pattern).toBe('also-pending');

        // The benign sibling resolves normally — it was NOT contaminated by the
        // catastrophic head's timeout.
        w2.reply(w2.posts[0]!.id, [0]);
        await expect(pSibling).resolves.toEqual([0]);
    });

    it('does not start a queued request\'s watchdog until it is POSTED (no false-timeout behind a slow head)', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);

        // Head will hang for the full window; sibling is benign and queued.
        const pHead = matcher('(a+)+$', ['aaaa']);
        const pSibling = matcher('benign', ['x']);
        const w1 = instances[0]!;
        // Only the head is in flight; the sibling's clock has NOT started.
        expect(w1.posts).toHaveLength(1);

        // Burn 240ms — under the head's 250ms deadline. If the sibling's clock had
        // (wrongly) started at enqueue time, it would already be 240ms in.
        jest.advanceTimersByTime(240);
        // Cross the head's deadline. The head times out and is rejected alone;
        // the sibling is posted to a fresh worker — its 250ms clock starts NOW.
        jest.advanceTimersByTime(20);
        await expect(pHead).rejects.toThrow(/timed out/);
        const w2 = instances[1]!;
        expect(w2.posts).toHaveLength(1);

        // Advance another 200ms — well past the 260ms total since the sibling was
        // ENQUEUED, but only 200ms since it was POSTED (< its own 250ms deadline).
        // The sibling must NOT have timed out: its clock started at POST, not at
        // enqueue.
        jest.advanceTimersByTime(200);
        expect(w2.terminateCount).toBe(0);
        w2.reply(w2.posts[0]!.id, [7]);
        await expect(pSibling).resolves.toEqual([7]);
    });

    it('does NOT fire the watchdog when a reply arrives in time', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);
        const p = matcher('ok', ['x']);
        const w = instances[0]!;
        // Reply before the timeout window elapses.
        jest.advanceTimersByTime(100);
        w.reply(w.posts[0]!.id, [0]);
        await expect(p).resolves.toEqual([0]);
        // Advancing past the original deadline must NOT terminate (timer cleared).
        jest.advanceTimersByTime(500);
        expect(w.terminateCount).toBe(0);
    });
});

describe('makeWorkerConsoleMatcher — worker error event', () => {
    it('rejects ONLY the in-flight head on a worker-level error; the sibling runs next', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);

        const pHead = matcher('p1', ['x']);
        const pSibling = matcher('p2', ['y']);
        const w1 = instances[0]!;
        // Only the head is posted; the sibling waits in the queue.
        expect(w1.posts).toHaveLength(1);

        // The worker dies mid-match. ONLY the head is rejected — with its own
        // pattern — and the worker is terminated + respawned for the sibling.
        // A constructed-but-errored worker is the documented `regex_worker`
        // DEGRADATION (the pattern was valid; the off-thread match could not
        // run), so it surfaces as NotSupportedError — NOT invalid_params.
        w1.fireError();
        await expect(pHead).rejects.toBeInstanceOf(NotSupportedError);
        try {
            await pHead;
        } catch (err) {
            expect(err).toBeInstanceOf(NotSupportedError);
            const wire = (err as NotSupportedError).toJSON();
            expect(wire.code).toBe('not_supported');
            expect(wire.requires).toBe('regex_worker');
            expect((err as NotSupportedError).data).toMatchObject({ pattern: 'p1' });
        }
        expect(w1.terminateCount).toBe(1);

        // The sibling is now the in-flight head on a fresh worker and resolves.
        expect(instances).toHaveLength(2);
        const w2 = instances[1]!;
        expect(w2).not.toBe(w1);
        expect(w2.posts).toHaveLength(1);
        expect(w2.posts[0]!.pattern).toBe('p2');
        w2.reply(w2.posts[0]!.id, [0]);
        await expect(pSibling).resolves.toEqual([0]);
    });

    it('ignores a LATE error from an already-terminated worker — it must NOT reject the fresh worker\'s head', async () => {
        const { factory, instances } = makeTrackingFactory();
        const matcher = makeWorkerConsoleMatcher(factory);

        // Submit a head → w1 is created and posted, then dies. Its head rejects
        // (with the `regex_worker` degradation — NotSupported, not invalid_params)
        // and w1 is terminated; the registry drops it and will respawn for the
        // next request.
        const pHead = matcher('p1', ['x']);
        const w1 = instances[0]!;
        w1.fireError();
        await expect(pHead).rejects.toBeInstanceOf(NotSupportedError);
        expect(w1.terminateCount).toBe(1);

        // Submit a NEW request → w2 is created and posted; its head is pending.
        const pFresh = matcher('p2', ['y']);
        expect(instances).toHaveLength(2);
        const w2 = instances[1]!;
        expect(w2).not.toBe(w1);
        expect(w2.posts).toHaveLength(1);

        // The STALE, already-terminated w1 fires its `error` again (its handler
        // closure still references the mutable registry state). The guard must
        // ignore it so w2's in-flight head is NOT wrongly rejected.
        w1.fireError();

        // Prove pFresh is still pending using the Symbol-sentinel race technique
        // (same as the "ignores an unroutable reply id" test).
        const sentinel = Symbol('pending');
        const raced = await Promise.race([pFresh, Promise.resolve(sentinel)]);
        expect(raced).toBe(sentinel);

        // The stale error must not have touched w2: it was never terminated and
        // its head resolves normally.
        expect(w2.terminateCount).toBe(0);
        w2.reply(w2.posts[0]!.id, [3]);
        await expect(pFresh).resolves.toEqual([3]);
    });
});

describe('makeWorkerConsoleMatcher — worker unavailable (production hardening)', () => {
    it('rejects with NotSupportedError when no Worker can be constructed (no unbounded match)', async () => {
        // Factory returns undefined → the production matcher must surface a typed
        // error rather than silently running an unbounded same-thread regex.
        const matcher = makeWorkerConsoleMatcher(() => undefined);
        const p = matcher('(a+)+$', ['aaaaaaaaaaaaaaaaaaaa']);
        await expect(p).rejects.toBeInstanceOf(NotSupportedError);
    });

    it('the NotSupportedError advertises the missing capability via `requires`', async () => {
        const matcher = makeWorkerConsoleMatcher(() => undefined);
        try {
            await matcher('x', ['y']);
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(NotSupportedError);
            const wire = (err as NotSupportedError).toJSON();
            expect(wire.code).toBe('not_supported');
            expect(wire.requires).toBe('regex_worker');
        }
    });
});

describe('makeWorkerConsoleMatcher — default factory (real spawn path)', () => {
    type Slot = 'Worker' | 'chrome' | 'browser';
    const slots: Slot[] = ['Worker', 'chrome', 'browser'];
    const root = globalThis as unknown as Record<Slot, unknown>;
    const saved = new Map<Slot, unknown>();
    const constructedUrls: string[] = [];

    /** Stand-in for the `Worker` constructor: records its URL, replies "match all". */
    class FakeWorkerCtor implements WorkerLike {
        private readonly handlers: ((ev: { data?: unknown }) => void)[] = [];

        public constructor(url: string) {
            constructedUrls.push(url);
        }

        public postMessage(message: { id: number }): void {
            for(const h of this.handlers) {
                h({ data: { id: message.id, ok: true, indices: [0] } });
            }
        }

        public terminate(): void { /* nothing to kill */ }

        public addEventListener(type: 'message' | 'error', handler: (ev: { data?: unknown }) => void): void {
            if(type === 'message') {
                this.handlers.push(handler);
            }
        }
    }

    beforeEach(() => {
        for(const slot of slots) {
            saved.set(slot, root[slot]);
            delete root[slot];
        }
        constructedUrls.length = 0;
        root.Worker = FakeWorkerCtor;
    });

    afterEach(() => {
        for(const slot of slots) {
            const original = saved.get(slot);
            if(original === undefined) {
                delete root[slot];
            } else {
                root[slot] = original;
            }
        }
    });

    // Safari's API methods lose `this` when detached: a detached `getURL` gives a
    // wrong URL (the worker loads a 404). `ownerChecked` makes the detached call throw.
    for(const host of ['chrome', 'browser'] as const) {
        it(`builds the Worker from ${host}.runtime.getURL called on runtime`, async () => {
            root[host] = { runtime: ownerChecked({}, { getURL: (path: string) => `safari-web-extension://x/${path}` }) };

            await expect(makeWorkerConsoleMatcher()('a', ['a'])).resolves.toEqual([0]);

            expect(constructedUrls).toEqual(['safari-web-extension://x/regex-worker.js']);
        });
    }

    it('rejects with NotSupportedError when no extension runtime is present', async () => {
        await expect(makeWorkerConsoleMatcher()('a', ['a'])).rejects.toBeInstanceOf(NotSupportedError);
        expect(constructedUrls).toEqual([]);
    });
});
