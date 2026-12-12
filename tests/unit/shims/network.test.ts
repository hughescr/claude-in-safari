import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { type PageEnv, setupPageEnv } from '../../helpers/page-env';
import {
    type CapturedNetworkRequest,
    type CapturedPayload,
    CAPTURE_TIMEOUT_MS,
    FETCH_REWRAP_POLL_MS,
    installNetworkShim,
    MAX_BODY_BYTES,
    redactFormEncodedBody,
    redactHeaders,
    redactUrl,
    REDACTED_PLACEHOLDER
} from '@/extension/shims';
import { isPageAbortError } from '@/shared';
// `findCleanCutPoint` (the network shim's and `get_page_text`'s UTF-8 cut)
// lives in `src/utils`; tested directly here for the capture-path cases.
import { findCleanCutPoint } from '@/utils';

interface ReceivedNet {
    entry: CapturedNetworkRequest
}

/**
 * The runtime's real `fetch`, captured before any test overwrites it. Tests
 * here replace `globalThis.fetch` with fakes; they must put the real one back
 * (not delete it) so other test files in the same process still have `fetch`.
 */
const REAL_GLOBAL_FETCH = globalThis.fetch;

function restoreGlobalFetch(): void {
    (globalThis as { fetch?: unknown }).fetch = REAL_GLOBAL_FETCH;
}

// ─── Response factory helpers (module-level to satisfy sonarjs/no-nested-functions) ─
//
// The shim observes only native Responses (through natives captured at
// install), so every helper returns a real `Response`; streaming behaviour is
// controlled through the underlying `ReadableStream` source. A Response body
// read by capture is a tee branch of that source: the source's `cancel` runs
// only once BOTH branches (capture's and the page's) are cancelled.

/** A promise that never settles: a `pull` returning it stalls the stream forever. */
const neverSettles = new Promise<void>(() => { /* intentionally pending */ });

/** A real Response whose body source never produces a chunk (simulates a silent server-push stream). */
function makeNeverResolvingResponse(onCancel: () => void): Response {
    return new Response(new ReadableStream<Uint8Array>({
        pull:   () => neverSettles,
        cancel: () => {
            onCancel();
        },
    }));
}

/** One-byte chunks the open-ended source emits before it stalls. */
const OPEN_ENDED_CHUNKS = 3;

/**
 * A real Response whose body source emits a few one-byte chunks and then
 * stalls without ever closing (never `done: true`). It stays far below the
 * byte cap, so only CAPTURE_TIMEOUT_MS can end the capture read.
 */
function makeInfiniteChunkResponse(onRead: () => void, onCancel: () => void): Response {
    let readCount = 0;
    return new Response(new ReadableStream<Uint8Array>({
        pull: (controller) => {
            onRead();
            if(readCount >= OPEN_ENDED_CHUNKS) {
                return neverSettles;
            }
            readCount += 1;
            controller.enqueue(new Uint8Array([0x61 + (readCount % 26)]));
            return undefined;
        },
        cancel: () => {
            onCancel();
        },
    }));
}

/** A real Response whose body source enqueues `chunks()` results in order, then closes. */
function makeChunkedResponse(nextChunk: () => Uint8Array | undefined, onCancel: () => void = noopCancel, headers?: Record<string, string>): Response {
    return new Response(new ReadableStream<Uint8Array>({
        pull: (controller) => {
            const chunk = nextChunk();
            if(chunk === undefined) {
                controller.close();
            } else {
                controller.enqueue(chunk);
            }
        },
        cancel: () => {
            onCancel();
        },
    }), { headers });
}

function noopCancel(): void {
    // Nothing to record.
}

function readPosted(env: PageEnv): ReceivedNet[] {
    const out: ReceivedNet[] = [];
    for(const post of env.window._posted) {
        const data = post.data as { payload?: unknown };
        const payload = data.payload;
        if(typeof payload !== 'object' || payload === null) {
            continue;
        }
        const p = payload as CapturedPayload;
        if(p.channel === 'network') {
            out.push({ entry: p.entry as CapturedNetworkRequest });
        }
    }
    return out;
}

/**
 * Drain microtasks until at least `count` network entries have been posted,
 * bounded at `maxTurns` turns (the capture pipeline settles via microtasks
 * only once its timers have fired; no wall-clock wait is involved).
 */
async function flushUntilPosted(env: PageEnv, count: number, maxTurns = 200): Promise<void> {
    for(let i = 0; i < maxTurns && readPosted(env).length < count; i++) {
        await Promise.resolve();
    }
}

/** A fresh real Response (the shim captures only native Responses). */
function makeResponse(opts: { status?: number, body?: string, headers?: Record<string, string> } = {}): Response {
    return new Response(opts.body ?? '', { status: opts.status ?? 200, headers: opts.headers ?? {} });
}

describe('installNetworkShim — fetch', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;
    let calls: { input: unknown, init: unknown }[];

    beforeEach(() => {
        env = setupPageEnv();
        calls = [];
        const target = globalThis as unknown as { fetch?: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = (input: unknown, init?: unknown) => {
            calls.push({ input, init });
            return Promise.resolve(makeResponse({ status: 200, body: '{"ok":true}', headers: { 'content-type': 'application/json' } }));
        };
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        restoreGlobalFetch();
        env.restore();
        jest.restoreAllMocks();
    });

    it('passes through to the original fetch and returns the same response', async () => {
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        const res = await fetchFn('https://api.example.com/x');
        expect(calls).toHaveLength(1);
        expect((res as { status: number }).status).toBe(200);
    });

    it('captures status, headers, and body', async () => {
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/y', { method: 'POST', body: 'hello' });
        // Wait one microtask for the .then(captureFn).
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        expect(captured.length).toBeGreaterThan(0);
        const last = captured[captured.length - 1];
        expect(last?.entry.method).toBe('POST');
        expect(last?.entry.url).toBe('https://api.example.com/y');
        expect(last?.entry.status).toBe(200);
        expect(last?.entry.responseBody).toBe('{"ok":true}');
        expect(last?.entry.responseHeaders?.['content-type']).toBe('application/json');
        expect(last?.entry.requestBody).toBe('hello');
    });

    it('marks responseTruncated when the body exceeds MAX_BODY_BYTES', async () => {
        const huge = 'x'.repeat(MAX_BODY_BYTES + 100);
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ body: huge }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/big');
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.responseTruncated).toBe(true);
        // ASCII: byte length and char length coincide.
        expect(last?.entry.responseBody?.length).toBe(MAX_BODY_BYTES);
    });

    it('caps the response body in BYTES, not UTF-16 code units (multi-byte chars)', async () => {
        // Each emoji "🚀" is 4 UTF-8 bytes (and 2 UTF-16 code units in JS).
        // If the cap were char-counted, `.length` would equal MAX_BODY_BYTES
        // but the byte cost would be ~2× higher, defeating the data-leak
        // budget. The console shim correctly byte-counts; the network shim
        // missed it before review pass #11.
        // Repeat enough rockets to exceed MAX_BODY_BYTES on the byte axis.
        const rocketsNeeded = Math.ceil(MAX_BODY_BYTES / 4) + 100;
        const huge = '🚀'.repeat(rocketsNeeded);
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ body: huge }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/emoji');
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.responseTruncated).toBe(true);
        // Convert the captured string back to UTF-8 bytes — this is the
        // axis the cap measures. Must be `<= MAX_BODY_BYTES`.
        const responseBody = last?.entry.responseBody ?? '';
        const captureBytes = new TextEncoder().encode(responseBody).length;
        expect(captureBytes).toBeLessThanOrEqual(MAX_BODY_BYTES);
        // Sanity: the truncated string shouldn't contain a half-rocket.
        // Because rockets are 2 UTF-16 code units each, the string length
        // in code units must be even.
        expect(responseBody.length % 2).toBe(0);
        // And the last character should round-trip cleanly (no U+FFFD).
        expect(responseBody.includes('�')).toBe(false);
    });

    it('caps response body with mixed CJK + ASCII on a character boundary', async () => {
        // CJK chars encode to 3 bytes each in UTF-8. Build a string that
        // exceeds MAX_BODY_BYTES on the byte axis and confirm we still
        // truncate cleanly (no replacement chars, no half-character).
        const cjkChunk = '中文测试'.repeat(20_000); // 4 chars × 3 bytes × 20k = 240KB
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ body: cjkChunk }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/cjk');
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.responseTruncated).toBe(true);
        const responseBody = last?.entry.responseBody ?? '';
        const captureBytes = new TextEncoder().encode(responseBody).length;
        expect(captureBytes).toBeLessThanOrEqual(MAX_BODY_BYTES);
        expect(responseBody.includes('�')).toBe(false);
    });

    it('captures errors when fetch rejects', async () => {
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.reject(new TypeError('Failed'));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/bad').catch(() => {
            // expected
        });
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.error).toContain('Failed');
    });

    // ─── streaming bound (review pass #12 fix #1) ──────────────────────
    //
    // Before this fix, `cloneAndCapture` did `await cloned.text()`,
    // which materialized the FULL response in memory before truncation.
    // A page that did `fetch('/some-1GB-file')` would force the SW to
    // allocate 1 GB even though MAX_BODY_BYTES is 64 KB. The fix uses
    // `Response.body.getReader()` and stops as soon as MAX_BODY_BYTES
    // bytes have been buffered, cancelling the stream so the network
    // layer can stop pulling.

    it('stream-reads response body, stops at MAX_BODY_BYTES, cancels (no full-body materialization)', async () => {
        // Track how many chunks the reader was asked for and whether it
        // was cancelled. If our shim materializes the whole body, it will
        // continue reading every chunk; if it bails at the cap, it will
        // stop after roughly ceil(MAX_BODY_BYTES / chunkSize) reads and
        // call cancel().
        const chunkSize = 16 * 1024;
        const totalChunks = 1024; // 1024 × 16 KB = 16 MB simulated body
        let readCalls = 0;
        let cancelCalls = 0;
        const fillByte = 'x'.codePointAt(0)!;
        let chunkIdx = 0;
        const nextChunk = (): Uint8Array | undefined => {
            readCalls += 1;
            if(chunkIdx >= totalChunks) {
                return undefined;
            }
            chunkIdx += 1;
            return new Uint8Array(chunkSize).fill(fillByte);
        };
        const markCancel = (): void => {
            cancelCalls += 1;
        };

        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeChunkedResponse(nextChunk, markCancel, { 'content-type': 'application/octet-stream' }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        const res = await fetchFn('https://api.example.com/huge') as Response;
        // Capture is fire-and-forget (decoupled from the caller's promise):
        // drain microtasks until its entry is posted.
        await flushUntilPosted(env, 1);

        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.responseTruncated).toBe(true);
        const captureBytes = new TextEncoder().encode(last?.entry.responseBody ?? '').length;
        expect(captureBytes).toBeLessThanOrEqual(MAX_BODY_BYTES);
        // Critical: we must NOT have read all chunks. Anything close to
        // ceil(MAX_BODY_BYTES / chunkSize) reads = 4-5 means we bailed at
        // the cap. If the bug regresses, readCalls would equal 1024+1.
        expect(readCalls).toBeLessThan(20);
        // And our branch must have been cancelled so the network layer can
        // stop pulling bytes: the source is cancelled once the page cancels
        // its own branch too (a tee cancels its source only when both are).
        expect(cancelCalls).toBe(0);
        await res.body?.cancel();
        expect(cancelCalls).toBe(1);
    });

    it('streams multi-byte UTF-8 cleanly across chunk boundaries (no U+FFFD)', async () => {
        // Build a body that splits a 4-byte rocket emoji across chunks.
        const rocket = new TextEncoder().encode('🚀'); // 4 bytes
        // Per-chunk size that intentionally cuts a rocket in half, repeated.
        // 3 bytes per chunk means each rocket spans 2 chunks. Build enough
        // rockets to definitely exceed MAX_BODY_BYTES.
        const totalBytes = MAX_BODY_BYTES + 4096;
        const rocketsNeeded = Math.ceil(totalBytes / rocket.length);
        const all = new Uint8Array(rocketsNeeded * rocket.length);
        for(let i = 0; i < rocketsNeeded; i++) {
            all.set(rocket, i * rocket.length);
        }
        // An odd chunk size that is not a multiple of 4: nearly every chunk
        // boundary splits a rocket between two chunks.
        const chunkSize = 1021;
        const chunkCount = Math.ceil(all.length / chunkSize);
        let i = 0;
        const nextChunk = (): Uint8Array | undefined => {
            if(i >= chunkCount) {
                return undefined;
            }
            const start = i * chunkSize;
            i += 1;
            return all.slice(start, Math.min(start + chunkSize, all.length));
        };

        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeChunkedResponse(nextChunk));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/stream-emoji');
        await flushUntilPosted(env, 1, 2000);

        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last).toBeDefined();
        expect(last?.entry.responseTruncated).toBe(true);
        const body = last?.entry.responseBody ?? '';
        const captureBytes = new TextEncoder().encode(body).length;
        expect(captureBytes).toBeLessThanOrEqual(MAX_BODY_BYTES);
        // No replacement char from a half-decoded codepoint.
        expect(body.includes('\u{FFFD}')).toBe(false);
    });

    // The capture-timeout tests use fake timers; wrap in a nested describe so
    // beforeEach/afterEach hooks satisfy the require-fake-timers-cleanup rule.
    describe('with fake timers (capture timeout)', () => {
        beforeEach(() => {
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        // ─── async capture decoupling (open-ended streams) ──────────────
        //
        // The wrapped `fetch` must not gate the caller's promise on capture,
        // which can block indefinitely on streamed responses: the caller's
        // `.then((res) => ...)` receives the Response a fixed number of
        // microtasks after the original `fetch` resolved, regardless of
        // capture progress. The capture read is then bounded by
        // CAPTURE_TIMEOUT_MS, so no reader or timer is left alive.

        it('wrapped fetch resolves on the same microtask as the original, regardless of capture progress; the stalled reader is cancelled at the timeout', async () => {
            // A response whose body reader never resolves: `read()` returns a
            // promise that stays pending forever.
            let cancelCalls = 0;

            const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
            const markCancel = (): void => {
                cancelCalls += 1;
            };
            target.fetch = () => Promise.resolve(makeNeverResolvingResponse(markCancel));
            teardown = installNetworkShim(globalThis as never);
            const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
            // Timers alive before the request (the re-wrap poll interval).
            const timersBefore = jest.getTimerCount();

            let resolved = false;
            const fetchPromise = fetchFn('https://api.example.com/never').then((res) => {
                resolved = true;
                return res;
            });

            // The wrapped fetch's .then() resolves without waiting for the
            // capture pipeline.
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(resolved).toBe(true);
            const res = await fetchPromise;
            expect((res as { status: number }).status).toBe(200);
            expect(cancelCalls).toBe(0); // the capture timeout has not fired yet
            expect(readPosted(env)).toHaveLength(0);
            expect(jest.getTimerCount()).toBe(timersBefore + 1); // the capture deadline

            // Fire the capture timeout: the stalled reader is cancelled once
            // and the entry is dispatched, flagged truncated and timed out.
            jest.advanceTimersByTime(CAPTURE_TIMEOUT_MS);
            await flushUntilPosted(env, 1);
            const entry = readPosted(env)[0]?.entry;
            expect(entry?.status).toBe(200);
            expect(entry?.responseTruncated).toBe(true);
            expect(entry?.captureError).toBe('response-body: timed out');
            // The capture deadline timer is gone: only the timers that existed
            // before the request remain.
            expect(jest.getTimerCount()).toBe(timersBefore);
            // Our branch was cancelled: the source's cancel runs once the page
            // cancels its own branch too (a tee cancels its source only when
            // both branches are).
            expect(cancelCalls).toBe(0);
            await (res as Response).body?.cancel();
            expect(cancelCalls).toBe(1);
        });

        it('open-ended response body (never returns done: true) does not hang the caller, and is cancelled after the capture timeout', async () => {
            // Build a response whose reader streams small chunks forever, never
            // signalling `done: true`. After CAPTURE_TIMEOUT_MS, the capture
            // pipeline must cancel the reader and dispatch the accumulated bytes
            // as a truncated entry. The caller's fetch promise must resolve
            // immediately (tested separately above; here we focus on the cancel).
            let cancelCalled = false;
            let readCount = 0;

            const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
            target.fetch = () => Promise.resolve(makeInfiniteChunkResponse(
                () => { readCount += 1; },
                () => { cancelCalled = true; }
            ));

            teardown = installNetworkShim(globalThis as never);
            const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;

            // Caller's fetch resolves immediately (fire-and-forget capture).
            const res = await fetchFn('https://api.example.com/infinite');
            expect((res as { status: number }).status).toBe(200);

            // Capture is running in background: let it read what the source
            // has, then advance time past the timeout.
            await flushUntilPosted(env, 1, 50);
            expect(readPosted(env)).toHaveLength(0);
            jest.advanceTimersByTime(CAPTURE_TIMEOUT_MS + 100);

            // Allow microtasks to drain so the timeout promise settles, the
            // cancel path executes and the entry is dispatched.
            await flushUntilPosted(env, 1);

            // readCount > 0 confirms the reader was actually being pumped before timeout.
            expect(readCount).toBeGreaterThan(0);

            // The captured entry must be marked as truncated (body was cut
            // by the timeout, not by reaching MAX_BODY_BYTES).
            const captured = readPosted(env);
            const last = captured[captured.length - 1];
            expect(last?.entry.responseTruncated).toBe(true);
            expect(last?.entry.responseBody).toBe('bcd');
            expect(last?.entry.captureError).toBe('response-body: timed out');

            // Our reader was cancelled after the timeout: the source's cancel
            // runs once the page cancels its own tee branch too.
            expect(cancelCalled).toBe(false);
            await (res as Response).body?.cancel();
            expect(cancelCalled).toBe(true);
        });
    });

    it('backpressured cloned reader does not stall the page\'s branch', async () => {
        // This test documents the tee-backpressure behaviour when using
        // Response.clone() in a real browser. The two branches of a tee'd
        // ReadableStream share a single underlying source; if the capture
        // branch doesn't read, the page branch CAN be blocked by backpressure
        // depending on the browser's internal HWM for the tee. However, our
        // capture path uses Response.clone() (not a manual tee), and in our
        // test harness the "response" returned to the caller is the ORIGINAL
        // Response object (not the clone) — we only call clone() for the
        // capture branch. So the caller's branch is never affected by the
        // capture branch's read rate in our architecture.
        //
        // In a real browser with ReadableStream.tee() semantics, backpressure
        // CAN propagate if the tee's internal buffer fills. Response.clone()
        // is specified to tee the body internally. Testing true backpressure
        // across two Response branches would require a real browser with a
        // large streaming response — it's not reliably simulatable in this
        // harness (Bun's ReadableStream tee does not enforce HWM backpressure
        // the same way browsers do). We therefore document and skip the
        // cross-branch backpressure case here; the other two tests cover the
        // non-blocking guarantee from the fire-and-forget wrapper change.
        //
        // What we CAN assert: the caller receives the original Response (not
        // the clone), so whatever the capture branch does cannot directly
        // block .json()/.text() on the caller's side.

        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ body: 'page-branch-data' }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;

        // The caller's fetch resolves immediately; calling .text() on the
        // original response must not be blocked by the capture clone.
        const res = await fetchFn('https://api.example.com/backpressure');
        const text = await (res as { text: () => Promise<string> }).text();
        expect(text).toBe('page-branch-data');
    });
});

interface FakeXhr {
    method:                 string
    url:                    string
    sentBody:               unknown
    sentHeaders:            Record<string, string>
    status:                 number
    responseText:           string
    responseType:           string
    loadendHandlers:        (() => void)[]
    /** `abort` / `timeout`: fired (with `{ type }`) by `send` before `loadend`. */
    endEvent:               string | undefined
    endHandlers:            Map<string, ((event?: unknown) => void)[]>
    rawResponseHeaders:     string
    open:                   (method: string, url: string) => void
    send:                   (body?: unknown) => void
    setRequestHeader:       (name: string, value: string) => void
    addEventListener:       (type: string, handler: (event?: unknown) => void) => void
    removeEventListener:    (type: string, handler: (event?: unknown) => void) => void
    getAllResponseHeaders?: () => string
}

/**
 * Hoisted to module scope so the redaction-end-to-end suite can reuse it
 * without duplicating the class body (the sonarjs/no-identical-functions
 * rule fires otherwise).
 *
 * `defaultRawHeaders` configures what `getAllResponseHeaders()` returns;
 * tests override per-instance via `xhr.rawResponseHeaders = …` if they
 * need a different fixture.
 */
function makeFakeXhrCtor(
    defaultRawHeaders = 'Content-Type: text/plain\r\nX-Test: yes'
): { ctor: new() => FakeXhr, lastInstance: () => FakeXhr | undefined } {
    const created: FakeXhr[] = [];
    // Use a class so the patched prototype methods (open/send/etc.) live
    // on `prototype`, where installXhrShim looks for them. The
    // unicorn/no-this-assignment workaround uses a closure-bound counter
    // rather than `last = this` inside the constructor.
    class FakeXhrImpl implements FakeXhr {
        public method = 'GET';

        public url = '';

        public sentBody: unknown = undefined;

        public sentHeaders: Record<string, string> = {};

        public status = 200;

        public responseText = '';

        public responseType = '';

        public loadendHandlers: (() => void)[] = [];

        public endEvent: string | undefined = undefined;

        public endHandlers = new Map<string, ((event?: unknown) => void)[]>();

        public rawResponseHeaders = defaultRawHeaders;

        public open(method: string, url: string): void {
            this.method = method;
            this.url = url;
        }

        public send(body?: unknown): void {
            this.sentBody = body;
            const type = this.endEvent;
            if(type !== undefined) {
                for(const h of this.endHandlers.get(type) ?? []) {
                    h({ type });
                }
            }
            for(const h of this.loadendHandlers) {
                h();
            }
        }

        public setRequestHeader(name: string, value: string): void {
            this.sentHeaders[name.toLowerCase()] = value;
        }

        public addEventListener(type: string, handler: (event?: unknown) => void): void {
            if(type === 'loadend') {
                this.loadendHandlers.push(handler);
                return;
            }
            this.endHandlers.set(type, [...this.endHandlers.get(type) ?? [], handler]);
        }

        public removeEventListener(type: string, handler: (event?: unknown) => void): void {
            const list = type === 'loadend' ? this.loadendHandlers : this.endHandlers.get(type) ?? [];
            const idx = list.indexOf(handler);
            if(idx !== -1) {
                list.splice(idx, 1);
            }
        }

        public getAllResponseHeaders(): string {
            return this.rawResponseHeaders;
        }

        public constructor() {
            // Push as the first action; `created` is the closed-over
            // registry so we don't need an alias of `this`.
            created.push(this);
        }
    }
    return {
        ctor:         FakeXhrImpl,
        lastInstance: () => created[created.length - 1],
    };
}

describe('installNetworkShim — XMLHttpRequest', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;

    beforeEach(() => {
        env = setupPageEnv();
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
        env.restore();
        jest.restoreAllMocks();
    });

    it('captures method, url, headers, body, and status on completion', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.responseText = 'hi';
        xhr.open('POST', 'https://api.example.com/z');
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send('{"k":1}');
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.type).toBe('xhr');
        expect(last?.entry.method).toBe('POST');
        expect(last?.entry.url).toBe('https://api.example.com/z');
        expect(last?.entry.requestHeaders?.['content-type']).toBe('application/json');
        expect(last?.entry.requestBody).toBe('{"k":1}');
        expect(last?.entry.status).toBe(200);
        expect(last?.entry.responseHeaders?.['content-type']).toBe('text/plain');
        expect(last?.entry.responseBody).toBe('hi');
    });

    it('truncates large XHR response bodies', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.responseText = 'y'.repeat(MAX_BODY_BYTES + 50);
        xhr.open('GET', 'https://api.example.com/big');
        xhr.send();
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.responseTruncated).toBe(true);
        // ASCII: byte length and char length coincide.
        expect(last?.entry.responseBody?.length).toBe(MAX_BODY_BYTES);
    });

    it('caps XHR response body in BYTES (not UTF-16 code units) for multi-byte content', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        // Each "🎉" = 4 UTF-8 bytes; build a body that exceeds MAX_BODY_BYTES.
        xhr.responseText = '🎉'.repeat(Math.ceil(MAX_BODY_BYTES / 4) + 50);
        xhr.open('GET', 'https://api.example.com/celebrate');
        xhr.send();
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.responseTruncated).toBe(true);
        const responseBody = last?.entry.responseBody ?? '';
        const captureBytes = new TextEncoder().encode(responseBody).length;
        expect(captureBytes).toBeLessThanOrEqual(MAX_BODY_BYTES);
        expect(responseBody.includes('�')).toBe(false);
    });

    it.each([
        ['abort', 'AbortError: the request was aborted'],
        ['timeout', 'TimeoutError: the request timed out'],
        [undefined, 'network error'],
    ] as const)('status 0 ended by %p is recorded with error %p', (endEvent, error) => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.status = 0;
        xhr.endEvent = endEvent;
        xhr.open('GET', 'https://api.example.com/end');
        xhr.send();
        const captured = readPosted(env);
        expect(captured.map(c => c.entry.error)).toEqual([error]);
    });

    it('a later open() removes the listeners an earlier send() attached, so they cannot mark the new request', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.open('GET', 'https://api.example.com/first');
        xhr.send();
        expect(xhr.endHandlers.get('abort')).toHaveLength(1);
        expect(xhr.endHandlers.get('timeout')).toHaveLength(1);
        xhr.open('GET', 'https://api.example.com/second');
        expect(xhr.endHandlers.get('abort')).toHaveLength(0);
        expect(xhr.endHandlers.get('timeout')).toHaveLength(0);
        expect(xhr.loadendHandlers).toHaveLength(0);
    });

    it('idempotent install: only one wrapper layer is added', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        const first = installNetworkShim(globalThis as never);
        const second = installNetworkShim(globalThis as never);
        teardown = () => {
            first();
            second();
        };
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.responseText = 'ok';
        xhr.open('GET', 'https://api.example.com/i');
        xhr.send();
        const captured = readPosted(env);
        // If the wrapper were doubled, we'd see two captures per call.
        expect(captured).toHaveLength(1);
    });
});

// ───────────────────────── redaction unit tests ─────────────────────────

describe('redactUrl', () => {
    it('redacts known sensitive query parameters', () => {
        const out = redactUrl('https://example.com/x?token=abc&keep=me');
        expect(out).toContain(`token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(out).toContain('keep=me');
    });

    it('redacts case-insensitively', () => {
        const out = redactUrl('https://example.com/x?Token=abc&PASSWORD=hunter2');
        expect(out).toContain(`Token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(out).toContain(`PASSWORD=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
    });

    it('redacts every sensitive param synonym', () => {
        const url = 'https://example.com/?token=1&password=2&pwd=3&secret=4&api_key=5&apikey=6&access_token=7&auth=8';
        const out = redactUrl(url);
        for(const name of ['token', 'password', 'pwd', 'secret', 'api_key', 'apikey', 'access_token', 'auth']) {
            expect(out).toContain(`${name}=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        }
    });

    it('redacts each newly-added sensitive query parameter', () => {
        // Each name redacted in isolation so a regression in any single
        // name shows up as a focused failure.
        const names = [
            'auth_token',
            'id_token',
            'refresh_token',
            'client_secret',
            'code',
            'nonce',
            'assertion',
            'session',
            'sid',
            'jsessionid',
        ];
        for(const name of names) {
            const url = `https://example.com/?${name}=v&keep=me`;
            const out = redactUrl(url);
            expect(out).toContain(`${name}=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
            expect(out).toContain('keep=me');
        }
    });

    it('does NOT redact OAuth `state` (CSRF nonce, often public)', () => {
        const url = 'https://example.com/cb?state=abc&code=secret';
        const out = redactUrl(url);
        // state passes through verbatim
        expect(out).toContain('state=abc');
        // but the credential `code` is redacted
        expect(out).toContain(`code=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
    });

    it('redacts basic-auth credentials embedded in the URL', () => {
        const out = redactUrl('https://alice:hunter2@example.com/path');
        // userinfo is replaced with the placeholder for both user and
        // pass. WHATWG URL percent-encodes the angle brackets when
        // serializing userinfo, so check for the encoded form.
        expect(out).not.toContain('alice');
        expect(out).not.toContain('hunter2');
        const encoded = encodeURIComponent(REDACTED_PLACEHOLDER);
        expect(out).toContain(`${encoded}:${encoded}@example.com`);
        // host/path preserved
        expect(out).toContain('example.com/path');
    });

    it('redacts basic-auth even when only username is present', () => {
        const out = redactUrl('https://aliceonly@example.com/path');
        expect(out).not.toContain('aliceonly');
        const encoded = encodeURIComponent(REDACTED_PLACEHOLDER);
        expect(out).toContain(`${encoded}@example.com`);
        expect(out).toContain('example.com/path');
    });

    it('leaves urls without sensitive params unchanged', () => {
        const url = 'https://example.com/x?keep=me&also=fine';
        expect(redactUrl(url)).toBe(url);
    });

    it('returns the input untouched when it does not parse', () => {
        // The two-arg URL ctor accepts most strings, but a clearly
        // malformed value with an unbalanced bracket still throws. We
        // intentionally don't use a literal URL prefix here so the
        // no-clear-text-protocols lint stays quiet.
        // eslint-disable-next-line sonarjs/no-clear-text-protocols -- not a real URL; intentionally malformed test fixture
        const garbage = 'http://[::malformed';
        expect(redactUrl(garbage)).toBe(garbage);
    });

    it('handles relative URLs by preserving the path-and-query shape', () => {
        const out = redactUrl('/api/x?token=abc');
        expect(out.startsWith('/api/x')).toBe(true);
        expect(out).toContain(`token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
    });

    it('returns empty string unchanged', () => {
        expect(redactUrl('')).toBe('');
    });

    // ─── URL-fragment redaction (OAuth implicit/hybrid flow) ─────────────
    //
    // OAuth implicit and hybrid grants return tokens in the URL fragment
    // rather than the query string. Without redaction, a captured URL
    // like `https://app/cb#access_token=AAA&id_token=BBB` flows through
    // `read_network_requests` verbatim.
    //
    // The model has full DOM access (this is a connector for the model,
    // not a sandbox against it), so a determined model can read
    // window.location directly anyway — the fragment redaction is about
    // hygiene in the captured network log, where tokens shouldn't be
    // unnecessarily echoed back when paginating results.

    it('redacts a single key in a URL fragment (#access_token=...)', () => {
        const out = redactUrl('https://app.example.com/cb#access_token=secret123');
        expect(out).not.toContain('secret123');
        expect(out).toContain(`access_token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
    });

    it('redacts multiple keys in a URL fragment', () => {
        const out = redactUrl('https://app.example.com/cb#access_token=a&id_token=b&token_type=bearer');
        expect(out).not.toContain('access_token=a');
        expect(out).not.toContain('id_token=b');
        expect(out).toContain(`access_token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(out).toContain(`id_token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        // Non-sensitive keys pass through unchanged.
        expect(out).toContain('token_type=bearer');
    });

    it('redacts the same sensitive-param set in fragment as in query string', () => {
        const names = [
            'token',
            'access_token',
            'refresh_token',
            'id_token',
            'code',
            'auth',
            'auth_token',
            'client_secret',
            'session',
        ];
        for(const name of names) {
            const out = redactUrl(`https://app.example.com/cb#${name}=v&keep=me`);
            expect(out).toContain(`${name}=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
            expect(out).toContain('keep=me');
        }
    });

    it('leaves plain (non-query-string-shaped) fragments unchanged', () => {
        // No `=` in the fragment → treated as a plain anchor.
        const url = 'https://example.com/page#section-name';
        expect(redactUrl(url)).toBe(url);
    });

    it('leaves fragments with no sensitive keys unchanged', () => {
        const url = 'https://example.com/page#harmless=value&another=thing';
        expect(redactUrl(url)).toBe(url);
    });

    it('redacts both query string AND fragment when both contain sensitive keys', () => {
        const out = redactUrl('https://example.com/cb?code=q-secret#access_token=f-secret');
        const enc = encodeURIComponent(REDACTED_PLACEHOLDER);
        expect(out).toContain(`code=${enc}`);
        expect(out).toContain(`access_token=${enc}`);
        expect(out).not.toContain('q-secret');
        expect(out).not.toContain('f-secret');
    });

    it('handles empty fragment (just `#`)', () => {
        // `#` with no body — leave alone (no sensitive content possible).
        const url = 'https://example.com/page#';
        // The WHATWG URL constructor strips the trailing `#` when the
        // fragment is empty, so `parsed.hash` is `''`. Either we return
        // the input verbatim, or `parsed.toString()` returns the input
        // minus the trailing `#`. Both shapes are acceptable: assert the
        // sensitive-key budget by structure rather than equality.
        const out = redactUrl(url);
        // Any output must NOT introduce a `<redacted>` placeholder when
        // the input had nothing to redact.
        expect(out).not.toContain('redacted');
        // Basic shape preservation — host/path are intact.
        expect(out).toContain('example.com/page');
    });

    it('leaves fragment-only key without value unchanged (e.g. `#flag`)', () => {
        // `#flag` parses to a key with empty value via URLSearchParams,
        // but our short-circuit (no `=`) bails before re-emission.
        const url = 'https://example.com/x#flag';
        expect(redactUrl(url)).toBe(url);
    });
});

describe('redactHeaders', () => {
    it('replaces all sensitive header values', () => {
        const headers: Record<string, string> = {
            authorization:         'Bearer secret',
            cookie:                'sid=abc',
            'set-cookie':          'sid=abc; HttpOnly',
            'proxy-authorization': 'Basic xyz',
            'x-api-key':           'abc',
            'x-auth-token':        'def',
            'authentication-info': 'nextnonce=zzz',
            'content-type':        'application/json',
        };
        const out = redactHeaders(headers);
        expect(out.authorization).toBe(REDACTED_PLACEHOLDER);
        expect(out.cookie).toBe(REDACTED_PLACEHOLDER);
        expect(out['set-cookie']).toBe(REDACTED_PLACEHOLDER);
        expect(out['proxy-authorization']).toBe(REDACTED_PLACEHOLDER);
        expect(out['x-api-key']).toBe(REDACTED_PLACEHOLDER);
        expect(out['x-auth-token']).toBe(REDACTED_PLACEHOLDER);
        expect(out['authentication-info']).toBe(REDACTED_PLACEHOLDER);
        expect(out['content-type']).toBe('application/json');
    });

    it('returns the same reference (mutates in place)', () => {
        const headers = { authorization: 'Bearer x' };
        const out = redactHeaders(headers);
        expect(out).toBe(headers);
    });

    it('redacts each newly-added credential header', () => {
        // Each header redacted in isolation so any regression is focused.
        const names = [
            'authentication',
            'bearer',
            'x-csrf-token',
            'x-xsrf-token',
            'x-amz-security-token',
            'x-goog-api-key',
            'anthropic-api-key',
            'x-anthropic-api-key',
            'openai-api-key',
            'x-session-token',
            'x-access-token',
            'x-refresh-token',
        ];
        for(const name of names) {
            const headers: Record<string, string> = { [name]: 'super-secret' };
            const out = redactHeaders(headers);
            expect(out[name]).toBe(REDACTED_PLACEHOLDER);
        }
    });

    it('redacts PII headers (x-forwarded-for, x-real-ip)', () => {
        const headers: Record<string, string> = {
            'x-forwarded-for': '203.0.113.1',
            'x-real-ip':       '203.0.113.1',
            'content-type':    'application/json',
        };
        const out = redactHeaders(headers);
        expect(out['x-forwarded-for']).toBe(REDACTED_PLACEHOLDER);
        expect(out['x-real-ip']).toBe(REDACTED_PLACEHOLDER);
        expect(out['content-type']).toBe('application/json');
    });

    it('header redaction is case-insensitive for new headers', () => {
        const headers: Record<string, string> = {
            'X-CSRF-Token':    'abc',
            'OpenAI-API-Key':  'sk-xxx',
            'X-Forwarded-For': '203.0.113.1',
        };
        const out = redactHeaders(headers);
        expect(out['X-CSRF-Token']).toBe(REDACTED_PLACEHOLDER);
        expect(out['OpenAI-API-Key']).toBe(REDACTED_PLACEHOLDER);
        expect(out['X-Forwarded-For']).toBe(REDACTED_PLACEHOLDER);
    });
});

describe('redactFormEncodedBody', () => {
    it('redacts known sensitive keys', () => {
        const out = redactFormEncodedBody('username=alice&password=hunter2&keep=me');
        expect(out).toContain(`password=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(out).toContain('username=alice');
        expect(out).toContain('keep=me');
    });

    it('redacts OAuth credential params (code, client_secret, refresh_token)', () => {
        const out = redactFormEncodedBody('code=auth-code-123&client_secret=cs&refresh_token=rt&grant_type=authorization_code');
        for(const name of ['code', 'client_secret', 'refresh_token']) {
            expect(out).toContain(`${name}=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        }
        expect(out).toContain('grant_type=authorization_code');
    });

    it('does NOT redact `state` in form bodies (matches URL behavior)', () => {
        const out = redactFormEncodedBody('state=abc&code=secret');
        expect(out).toContain('state=abc');
        expect(out).toContain(`code=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
    });

    it('returns the input untouched when no sensitive keys are present', () => {
        const body = 'a=1&b=2&c=3';
        expect(redactFormEncodedBody(body)).toBe(body);
    });

    it('returns empty string unchanged', () => {
        expect(redactFormEncodedBody('')).toBe('');
    });

    it('matches keys case-insensitively', () => {
        const out = redactFormEncodedBody('PASSWORD=hunter2&Token=abc');
        expect(out).toContain(`PASSWORD=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(out).toContain(`Token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
    });
});

describe('installNetworkShim — redaction end-to-end', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;

    beforeEach(() => {
        env = setupPageEnv();
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        restoreGlobalFetch();
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
        env.restore();
        jest.restoreAllMocks();
    });

    it('redacts fetch request headers, response headers, and url query params', async () => {
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({
            status:  200,
            body:    'ok',
            headers: {
                'content-type': 'text/plain',
                'set-cookie':   'sid=secret; HttpOnly',
            },
        }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/y?token=abc&keep=me', {
            method:  'POST',
            headers: { Authorization: 'Bearer top-secret', 'X-Trace': 'ok' },
            body:    'hi',
        });
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.url).toContain(`token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(last?.entry.url).toContain('keep=me');
        expect(last?.entry.requestHeaders?.authorization).toBe(REDACTED_PLACEHOLDER);
        expect(last?.entry.requestHeaders?.['x-trace']).toBe('ok');
        expect(last?.entry.responseHeaders?.['set-cookie']).toBe(REDACTED_PLACEHOLDER);
        expect(last?.entry.responseHeaders?.['content-type']).toBe('text/plain');
    });

    it('redacts xhr request headers, response headers, and url query params', () => {
        const fake = makeFakeXhrCtor('Content-Type: text/plain\r\nSet-Cookie: sid=secret');
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.responseText = 'ok';
        xhr.open('POST', 'https://api.example.com/z?password=hunter2&keep=me');
        xhr.setRequestHeader('Cookie', 'sid=secret');
        xhr.setRequestHeader('X-Trace', 'ok');
        xhr.send('{"k":1}');
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.url).toContain(`password=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(last?.entry.url).toContain('keep=me');
        expect(last?.entry.requestHeaders?.cookie).toBe(REDACTED_PLACEHOLDER);
        expect(last?.entry.requestHeaders?.['x-trace']).toBe('ok');
        expect(last?.entry.responseHeaders?.['set-cookie']).toBe(REDACTED_PLACEHOLDER);
        expect(last?.entry.responseHeaders?.['content-type']).toBe('text/plain');
    });

    it('redacts basic-auth credentials in fetch URLs end-to-end', async () => {
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://alice:hunter2@api.example.com/path');
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.url).not.toContain('alice');
        expect(last?.entry.url).not.toContain('hunter2');
        expect(last?.entry.url).toContain('api.example.com/path');
    });

    it('redacts form-encoded request body in fetch (Content-Type: application/x-www-form-urlencoded)', async () => {
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/oauth/token', {
            method:  'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body:    'grant_type=password&username=alice&password=hunter2&client_secret=cs',
        });
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        const body = last?.entry.requestBody;
        expect(typeof body).toBe('string');
        expect(body).toContain('grant_type=password');
        expect(body).toContain('username=alice');
        expect(body).toContain(`password=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(body).toContain(`client_secret=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(body).not.toContain('hunter2');
        expect(body).not.toContain('cs&');
    });

    it('does NOT redact form-keyed values when the body is JSON (Content-Type: application/json)', async () => {
        // Documents the intentional limitation: JSON body redaction is out
        // of scope. A `password` field passes through verbatim.
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        const json = '{"username":"alice","password":"hunter2"}';
        await fetchFn('https://api.example.com/login', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    json,
        });
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        // Verbatim — no redaction applied to JSON bodies.
        expect(last?.entry.requestBody).toBe(json);
    });

    it('redacts form-encoded XHR request body', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.responseText = 'ok';
        xhr.open('POST', 'https://api.example.com/login');
        xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
        xhr.send('user=alice&password=hunter2&token=abc');
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        const body = last?.entry.requestBody;
        expect(body).toContain('user=alice');
        expect(body).toContain(`password=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(body).toContain(`token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(body).not.toContain('hunter2');
    });

    it('redacts form-encoded XHR response body', () => {
        const fake = makeFakeXhrCtor('Content-Type: application/x-www-form-urlencoded');
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        // Some legacy OAuth endpoints respond with form-encoded.
        xhr.responseText = 'access_token=very-secret&token_type=bearer&refresh_token=rt';
        xhr.open('POST', 'https://api.example.com/oauth/token');
        xhr.send();
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        const body = last?.entry.responseBody;
        expect(body).toContain('token_type=bearer');
        expect(body).toContain(`access_token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(body).toContain(`refresh_token=${encodeURIComponent(REDACTED_PLACEHOLDER)}`);
        expect(body).not.toContain('very-secret');
    });
});

// ─────────────── findCleanCutPoint (review pass #13 fix #1) ───────────────
//
// The previous post-merge trim walked back across continuation bytes and
// then unconditionally dropped the preceding lead byte. That's correct when
// the cut lands MID-character (the lead byte is half of an incomplete
// sequence) but WRONG when the cut lands EXACTLY on a codepoint boundary
// after a complete multi-byte character — the lead byte then belongs to a
// fully-decoded char and dropping it loses one full character. The
// findCleanCutPoint helper checks the lead byte's expected continuation
// count against the count of continuations actually present and only drops
// the lead when the sequence is incomplete.

describe('findCleanCutPoint', () => {
    it('keeps a complete trailing 2-byte char when cut lands on a codepoint boundary', () => {
        // `é` = 0xC3 0xA9 in UTF-8 (2 bytes).
        const buf = new TextEncoder().encode('hé'); // [0x68, 0xC3, 0xA9]
        // Cut at exactly `buf.length` — past the end of the multi-byte char.
        const cut = findCleanCutPoint(buf, buf.length);
        expect(cut).toBe(buf.length); // keep all bytes — `é` is intact
        const decoded = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, cut));
        expect(decoded).toBe('hé');
    });

    it('drops a partial 2-byte char when cut lands mid-codepoint', () => {
        // `é` = 0xC3 0xA9. Cut after just the lead byte — must drop it.
        const buf = new TextEncoder().encode('hé'); // [0x68, 0xC3, 0xA9]
        const cut = findCleanCutPoint(buf, 2); // includes lead but not continuation
        expect(cut).toBe(1); // dropped the lead byte
        const decoded = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, cut));
        expect(decoded).toBe('h');
    });

    it('returns input length unchanged for pure ASCII', () => {
        const buf = new TextEncoder().encode('hello');
        const cut = findCleanCutPoint(buf, buf.length);
        expect(cut).toBe(buf.length);
    });

    it('handles cut at end of pure-ASCII string mid-buffer', () => {
        const buf = new TextEncoder().encode('hello world');
        const cut = findCleanCutPoint(buf, 5);
        expect(cut).toBe(5);
        expect(new TextDecoder().decode(buf.subarray(0, cut))).toBe('hello');
    });

    it('keeps a complete 4-byte emoji when cut lands on its boundary', () => {
        // `🎉` = 0xF0 0x9F 0x8E 0x89 (4 bytes).
        const buf = new TextEncoder().encode('a🎉');
        const cut = findCleanCutPoint(buf, buf.length);
        expect(cut).toBe(buf.length);
        expect(new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, cut))).toBe('a🎉');
    });

    it('drops a partial 4-byte emoji when only 1 of 4 bytes is present', () => {
        // Cut after 1 byte of the emoji — must drop the lead.
        const buf = new TextEncoder().encode('a🎉'); // [0x61, 0xF0, 0x9F, 0x8E, 0x89]
        const cut = findCleanCutPoint(buf, 2);
        expect(cut).toBe(1); // only 'a' survives
        expect(new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, cut))).toBe('a');
    });

    it('drops a partial 4-byte emoji when 2 of 4 bytes are present', () => {
        const buf = new TextEncoder().encode('a🎉');
        const cut = findCleanCutPoint(buf, 3);
        expect(cut).toBe(1);
    });

    it('drops a partial 4-byte emoji when 3 of 4 bytes are present', () => {
        const buf = new TextEncoder().encode('a🎉');
        const cut = findCleanCutPoint(buf, 4);
        expect(cut).toBe(1);
    });

    it('keeps a complete 3-byte CJK char when cut lands on its boundary', () => {
        // `中` = 0xE4 0xB8 0xAD (3 bytes).
        const buf = new TextEncoder().encode('a中');
        const cut = findCleanCutPoint(buf, buf.length);
        expect(cut).toBe(buf.length);
        expect(new TextDecoder().decode(buf.subarray(0, cut))).toBe('a中');
    });

    it('drops a partial 3-byte CJK char when 1 of 3 bytes is present', () => {
        const buf = new TextEncoder().encode('a中'); // [0x61, 0xE4, 0xB8, 0xAD]
        const cut = findCleanCutPoint(buf, 2);
        expect(cut).toBe(1);
    });

    it('drops a partial 3-byte CJK char when 2 of 3 bytes are present', () => {
        const buf = new TextEncoder().encode('a中');
        const cut = findCleanCutPoint(buf, 3);
        expect(cut).toBe(1);
    });

    it('returns 0 when cut <= 0', () => {
        const buf = new TextEncoder().encode('abc');
        expect(findCleanCutPoint(buf, 0)).toBe(0);
        expect(findCleanCutPoint(buf, -5)).toBe(0);
    });

    it('clamps cut to buf.length', () => {
        const buf = new TextEncoder().encode('abc');
        const cut = findCleanCutPoint(buf, 1000);
        expect(cut).toBe(3);
    });

    it('handles a cut of 1 on a single-byte buffer', () => {
        const buf = new Uint8Array([0x61]); // 'a'
        expect(findCleanCutPoint(buf, 1)).toBe(1);
    });

    it('drops an invalid 5-byte UTF-8 lead byte', () => {
        // 0xF8 (`11111xxx`) is not a valid UTF-8 lead byte.
        const buf = new Uint8Array([0x61, 0xF8, 0x80]);
        const cut = findCleanCutPoint(buf, buf.length);
        // The 0xF8 has no expected continuation count — fall through to
        // "invalid lead, drop it".
        expect(cut).toBe(1);
    });

    it('preserves complete trailing emoji when cut at exact MAX', () => {
        // Build a buffer of all-emoji whose total length is exactly some
        // multiple of 4 — every cut lands on an emoji boundary.
        const buf = new TextEncoder().encode('🎉🎉🎉'); // 12 bytes
        // Cut at 8 — exactly 2 emoji.
        const cut = findCleanCutPoint(buf, 8);
        expect(cut).toBe(8);
        expect(new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, cut))).toBe('🎉🎉');
    });

    it('preserves complete trailing emoji when used as the truncation primitive (regression)', () => {
        // The bug: post-merge trim used to walk continuations and then
        // unconditionally drop the lead byte, losing a complete emoji when
        // the cut landed right at the end. Verify by direct call —
        // findCleanCutPoint is the primitive both `streamCapBody` and
        // `truncateToBytes` delegate to.
        const rockets = new TextEncoder().encode('🎉🎉🎉🎉🎉');
        // Cut at exactly the boundary after the 4th rocket (16 bytes).
        const cut = findCleanCutPoint(rockets, 16);
        expect(cut).toBe(16);
        const decoded = new TextDecoder('utf-8', { fatal: false }).decode(rockets.subarray(0, cut));
        expect(decoded).toBe('🎉🎉🎉🎉');
        expect(decoded.includes('\u{FFFD}')).toBe(false);
    });
});

// ─────────────── requestTruncated (review pass #13 fix #3) ───────────────
//
// `requestTruncated` mirrors `responseTruncated` so callers can distinguish
// a request body that legitimately ends at the cap from one that overflowed.
// Cut path is the same `truncateToBytes` shared by the response path.

describe('requestTruncated symmetry parity', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;

    beforeEach(() => {
        env = setupPageEnv();
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        restoreGlobalFetch();
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
        env.restore();
        jest.restoreAllMocks();
    });

    it('marks fetch requestTruncated when body overflows MAX_BODY_BYTES', async () => {
        const huge = 'x'.repeat(MAX_BODY_BYTES + 100);
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/big-req', { method: 'POST', body: huge });
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.requestTruncated).toBe(true);
        // The captured body never exceeds MAX_BODY_BYTES (UTF-8 axis).
        const reqBody = last?.entry.requestBody ?? '';
        const captureBytes = new TextEncoder().encode(reqBody).length;
        expect(captureBytes).toBeLessThanOrEqual(MAX_BODY_BYTES);
    });

    it('does NOT set fetch requestTruncated when body fits within cap', async () => {
        const fits = 'x'.repeat(MAX_BODY_BYTES - 10);
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/fits', { method: 'POST', body: fits });
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.requestTruncated).toBeUndefined();
    });

    it('marks XHR requestTruncated when body overflows MAX_BODY_BYTES', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.responseText = 'ok';
        xhr.open('POST', 'https://api.example.com/big-req');
        const huge = 'q'.repeat(MAX_BODY_BYTES + 50);
        xhr.send(huge);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.requestTruncated).toBe(true);
        const reqBody = last?.entry.requestBody ?? '';
        const captureBytes = new TextEncoder().encode(reqBody).length;
        expect(captureBytes).toBeLessThanOrEqual(MAX_BODY_BYTES);
    });

    it('does NOT set XHR requestTruncated when body fits', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const xhr = new (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.responseText = 'ok';
        xhr.open('POST', 'https://api.example.com/fits');
        xhr.send('small body');
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.requestTruncated).toBeUndefined();
    });

    it('does NOT set requestTruncated when body is an [unread body: …] sentinel', async () => {
        // FormData / Blob bodies emit a sentinel; they never overflow our cap
        // because the sentinel is short, so requestTruncated must stay unset.
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        // FormData isn't readable as a string; we'd hit the sentinel branch.
        type FormDataCtor = new() => unknown;
        const formDataCtor = (globalThis as { FormData?: FormDataCtor }).FormData;
        const fd = formDataCtor === undefined
            ? { constructor: { name: 'FormData' } }
            : new formDataCtor();
        await fetchFn('https://api.example.com/fd', { method: 'POST', body: fd });
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.requestTruncated).toBeUndefined();
        expect(last?.entry.requestBody?.startsWith('[unread body:')).toBe(true);
    });

    it('preserves requestTruncated through a fetch error path', async () => {
        const huge = 'x'.repeat(MAX_BODY_BYTES + 100);
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.reject(new TypeError('Network error'));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/err', { method: 'POST', body: huge }).catch(() => {
            // expected
        });
        const captured = readPosted(env);
        const last = captured.at(-1)!; // captured is non-empty (request was posted)
        // Even on error, the request body was captured and truncated.
        expect(last.entry.requestTruncated).toBe(true);
        expect(last.entry.error).toContain('Network error');
    });

    it('truncates request bodies on a UTF-8 character boundary (no partial codepoint)', async () => {
        // 4-byte emoji that exceeds MAX_BODY_BYTES — request body cap must
        // never end on a partial codepoint.
        const target = globalThis as unknown as { fetch: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = () => Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        const big = '🎉'.repeat(Math.ceil(MAX_BODY_BYTES / 4) + 100);
        await fetchFn('https://api.example.com/emoji-req', { method: 'POST', body: big });
        await flushUntilPosted(env, 1);
        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        expect(last?.entry.requestTruncated).toBe(true);
        const body = last?.entry.requestBody ?? '';
        expect(body.includes('\u{FFFD}')).toBe(false);
    });
});

// ─────────────── H2: fingerprint-resistance (bot-detector invisibility) ──────
//
// Bot-detectors (DataDome, PerimeterX, Cloudflare) probe:
//   - `fetch.toString().includes('[native code]')`
//   - `fetch.name === 'fetch'`
//   - `Object.getOwnPropertyDescriptor(window, 'fetch')` being the native
//     plain data property (native `window.fetch` has no accessor)
//   - Same checks for XMLHttpRequest prototype methods
//
// These tests assert that the shim wrapper is invisible to those probes.

describe('H2 — fetch/XHR wrapper fingerprint resistance', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;

    beforeEach(() => {
        env = setupPageEnv();
        const target = globalThis as unknown as { fetch?: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = (_input: unknown, _init?: unknown) =>
            Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        restoreGlobalFetch();
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
        env.restore();
        jest.restoreAllMocks();
    });

    it('fetch.toString() includes [native code]', () => {
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: unknown }).fetch as { toString: () => string };
        expect(fetchFn.toString()).toContain('[native code]');
    });

    it('fetch.name === "fetch"', () => {
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: unknown }).fetch as { name: string };
        expect(fetchFn.name).toBe('fetch');
    });

    it('Object.getOwnPropertyDescriptor(target, "fetch") is the native data shape: no accessor, writable/enumerable/configurable', () => {
        teardown = installNetworkShim(globalThis as never);
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
        expect(typeof descriptor?.value).toBe('function');
        expect(descriptor?.get).toBeUndefined();
        expect(descriptor?.set).toBeUndefined();
        expect(descriptor?.writable).toBe(true);
        expect(descriptor?.enumerable).toBe(true);
        expect(descriptor?.configurable).toBe(true);
    });

    it('XMLHttpRequest.prototype.open.toString() includes [native code]', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const XhrCtor = (globalThis as { XMLHttpRequest: { prototype: { open: { toString: () => string } } } }).XMLHttpRequest;
        expect(XhrCtor.prototype.open.toString()).toContain('[native code]');
    });

    it('XMLHttpRequest.prototype.open.name === "open"', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const XhrCtor = (globalThis as { XMLHttpRequest: { prototype: { open: { name: string } } } }).XMLHttpRequest;
        expect(XhrCtor.prototype.open.name).toBe('open');
    });

    it('XMLHttpRequest.prototype.send.toString() includes [native code]', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const XhrCtor = (globalThis as { XMLHttpRequest: { prototype: { send: { toString: () => string } } } }).XMLHttpRequest;
        expect(XhrCtor.prototype.send.toString()).toContain('[native code]');
    });

    it('XMLHttpRequest.prototype.send.name === "send"', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const XhrCtor = (globalThis as { XMLHttpRequest: { prototype: { send: { name: string } } } }).XMLHttpRequest;
        expect(XhrCtor.prototype.send.name).toBe('send');
    });

    it('XMLHttpRequest.prototype.setRequestHeader.toString() includes [native code]', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const XhrCtor = (globalThis as { XMLHttpRequest: { prototype: { setRequestHeader: { toString: () => string } } } }).XMLHttpRequest;
        expect(XhrCtor.prototype.setRequestHeader.toString()).toContain('[native code]');
    });

    it('XMLHttpRequest.prototype.setRequestHeader.name === "setRequestHeader"', () => {
        const fake = makeFakeXhrCtor();
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(globalThis as never);
        const XhrCtor = (globalThis as { XMLHttpRequest: { prototype: { setRequestHeader: { name: string } } } }).XMLHttpRequest;
        expect(XhrCtor.prototype.setRequestHeader.name).toBe('setRequestHeader');
    });
});

// ─────────────── H2b: window.fetch reassignment (Next.js / strict-mode pages) ──
//
// `window.fetch` is installed as a plain writable data property, exactly like
// native, so strict-mode page code that layers its own fetch wrapper
// (`window.fetch = wrapper`; e.g. Civitai / Next.js) never throws. The page's
// wrapper then sits above ours until the H-05 poll re-wraps it (covered below
// and in network-fetch-transparency.test.ts).

describe('H2b — window.fetch reassignment succeeds (strict-mode / Next.js regression)', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;

    beforeEach(() => {
        env = setupPageEnv();
        const target = globalThis as unknown as { fetch?: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = (_input: unknown, _init?: unknown) =>
            Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        restoreGlobalFetch();
        env.restore();
        jest.restoreAllMocks();
    });

    it('reassignment succeeds (no TypeError in strict mode)', () => {
        // TypeScript ES modules are always in strict mode, so this test
        // exercises the strict-mode path directly — no "use strict" pragma needed.
        teardown = installNetworkShim(globalThis as never);

        const newFn = function testWrapper(_input: unknown, _init?: unknown): Promise<unknown> {
            return Promise.resolve(makeResponse({ status: 418, body: 'wrapper' }));
        };

        // In strict mode, this assignment would throw `TypeError: Attempted to
        // assign to readonly property` if the descriptor had no setter.
        // The test passes only when the setter is present.
        expect(() => {
            (globalThis as unknown as { fetch: unknown }).fetch = newFn;
        }).not.toThrow();

        // After reassignment, reading the property returns the page's wrapper.
        const current = (globalThis as unknown as { fetch: unknown }).fetch;
        expect(current).toBe(newFn);
    });

    it('fingerprint properties are preserved after shim install (data descriptor, toString, name)', () => {
        teardown = installNetworkShim(globalThis as never);

        // Native `window.fetch` is a data property; so is ours.
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
        expect(typeof descriptor?.value).toBe('function');
        expect(descriptor?.get).toBeUndefined();

        const fetchFn = (globalThis as { fetch: unknown }).fetch as { toString: () => string, name: string };
        // `toString()` must include [native code].
        expect(fetchFn.toString()).toContain('[native code]');
        // `.name` must equal "fetch".
        expect(fetchFn.name).toBe('fetch');
    });

    it('capture works before any reassignment', async () => {
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;

        await fetchFn('https://api.example.com/before-reassign');
        await flushUntilPosted(env, 1);

        const captured = readPosted(env);
        expect(captured.length).toBeGreaterThan(0);
        expect(captured[captured.length - 1]?.entry.url).toContain('before-reassign');
    });

    it('after page reassigns, the page wrapper is invoked and our capture is briefly detached (pre-poll-tick window)', async () => {
        teardown = installNetworkShim(globalThis as never);

        // Page installs its own wrapper on top of ours.
        let pageWrapperCalled = false;
        const pageWrapper = (_input: unknown, _init?: unknown): Promise<unknown> => {
            pageWrapperCalled = true;
            return Promise.resolve(makeResponse({ status: 200, body: 'page-wrapper' }));
        };
        (globalThis as unknown as { fetch: unknown }).fetch = pageWrapper;

        // Call fetch — the page's wrapper should be invoked, not our shim.
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchFn('https://api.example.com/after-reassign');
        await Promise.resolve();
        await Promise.resolve();

        expect(pageWrapperCalled).toBe(true);

        // H-05 caveat: capture is briefly detached after the page reassigns,
        // but the re-wrap polling loop re-attaches it within FETCH_REWRAP_POLL_MS.
        // This test runs entirely on real timers in a few microseconds, so the
        // poll has not yet fired and the page wrapper is unwrapped. The H-05
        // tests below cover the post-tick re-attachment with fake timers.
        const captured = readPosted(env);
        const afterEntries = captured.filter(c => c.entry.url.includes('after-reassign'));
        expect(afterEntries).toHaveLength(0);
    });
});

// ─────────────── H-05: fetch re-wrap detection (Next.js / GitHub / MDN) ──────
//
// Background: pages on GitHub/MDN/Bluesky replace `window.fetch` during
// bootstrap, which would detach capture (`read_network_requests` returning
// zero entries).
//
// H-05 (this section) reattaches capture by polling the own property of
// `target.fetch` every FETCH_REWRAP_POLL_MS. When it is still a writable data
// property holding a function that is not the wrapper we last installed, we
// wrap the page's new fetch and write the wrapper back with a plain
// assignment. Accessor / non-writable properties are left alone; the rules
// for those and for writes that do not stick are covered in
// network-fetch-transparency.test.ts.

describe('H-05 — fetch re-wrap detection (poll restores capture after page reassignment)', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;
    let nativeFetchCalls: number;

    beforeEach(() => {
        jest.useFakeTimers();
        env = setupPageEnv();
        nativeFetchCalls = 0;
        const target = globalThis as unknown as { fetch?: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = (_input: unknown, _init?: unknown) => {
            nativeFetchCalls += 1;
            return Promise.resolve(makeResponse({ status: 200, body: 'native-ok' }));
        };
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        restoreGlobalFetch();
        env.restore();
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    it('re-wraps the page wrapper after one poll tick — capture survives reassignment', async () => {
        teardown = installNetworkShim(globalThis as never);

        // Page installs its own wrapper on top of ours (Next.js / React strict-mode pattern).
        let pageWrapperCalls = 0;
        // The page's wrapper typically still calls through to the original fetch
        // it captured at install time. In this test, simulate that by routing
        // through a synthesized response directly so we can count invocations
        // without touching the real network or the captured fetch.
        const pageWrapper = (_input: unknown, _init?: unknown): Promise<unknown> => {
            pageWrapperCalls += 1;
            return Promise.resolve(makeResponse({ status: 200, body: 'page-wrapper' }));
        };
        (globalThis as unknown as { fetch: unknown }).fetch = pageWrapper;

        // Advance time past one poll tick so the re-wrap detector runs.
        jest.advanceTimersByTime(FETCH_REWRAP_POLL_MS + 50);
        // Drain microtasks so the re-wrap closure is fully installed.
        for(let i = 0; i < 5; i++) {
            await Promise.resolve();
        }

        // Call fetch after the poll has re-wrapped. The page wrapper is still
        // called (capture sits ABOVE it now, not below).
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        const res = await fetchFn('https://api.example.com/after-rewrap');
        expect((res as { status: number }).status).toBe(200);
        expect(pageWrapperCalls).toBe(1);

        // Drain microtasks so the capture dispatch settles.
        await flushUntilPosted(env, 1);

        // Capture restored: there must be an entry for the after-rewrap fetch.
        const captured = readPosted(env);
        const afterEntries = captured.filter(c => c.entry.url.includes('after-rewrap'));
        expect(afterEntries.length).toBeGreaterThan(0);
    });

    it('leaves a page-defined accessor alone (never invokes its setter or getter)', async () => {
        teardown = installNetworkShim(globalThis as never);

        // The page replaces the property with its own accessor pair whose
        // setter throws on any write and whose getter is counted. The poll
        // must neither write to it nor read through it.
        let setterCalls = 0;
        let getterCalls = 0;
        const pageWrapper = (_input: unknown, _init?: unknown): Promise<unknown> =>
            Promise.resolve(makeResponse({ status: 200, body: 'accessor-wrapper' }));
        Object.defineProperty(globalThis, 'fetch', {
            get: () => {
                getterCalls += 1;
                return pageWrapper;
            },
            set: (_value: unknown) => {
                setterCalls += 1;
                throw new TypeError('Attempted to assign to readonly property');
            },
            configurable: true,
            enumerable:   true,
        });

        jest.advanceTimersByTime(FETCH_REWRAP_POLL_MS * 5);
        for(let i = 0; i < 5; i++) {
            await Promise.resolve();
        }

        expect(setterCalls).toBe(0);
        expect(getterCalls).toBe(0);
        expect(Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.get).toBeDefined();
    });

    it('survives multiple page reassignments — each reassignment gets re-wrapped on the next poll', async () => {
        teardown = installNetworkShim(globalThis as never);

        // First reassignment.
        const pageWrapperA = (_input: unknown, _init?: unknown): Promise<unknown> =>
            Promise.resolve(makeResponse({ status: 200, body: 'wrapper-a' }));
        (globalThis as unknown as { fetch: unknown }).fetch = pageWrapperA;
        jest.advanceTimersByTime(FETCH_REWRAP_POLL_MS + 50);
        for(let i = 0; i < 5; i++) {
            await Promise.resolve();
        }

        const fetchA = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchA('https://api.example.com/after-a');
        await flushUntilPosted(env, 1);

        // Second reassignment (e.g. lazy-loaded analytics layer that wraps
        // again on top of whatever fetch the first bootstrap installed).
        const pageWrapperB = (_input: unknown, _init?: unknown): Promise<unknown> =>
            Promise.resolve(makeResponse({ status: 200, body: 'wrapper-b' }));
        (globalThis as unknown as { fetch: unknown }).fetch = pageWrapperB;
        jest.advanceTimersByTime(FETCH_REWRAP_POLL_MS + 50);
        for(let i = 0; i < 5; i++) {
            await Promise.resolve();
        }

        const fetchB = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;
        await fetchB('https://api.example.com/after-b');
        await flushUntilPosted(env, 2);

        const captured = readPosted(env);
        const aEntries = captured.filter(c => c.entry.url.includes('after-a'));
        const bEntries = captured.filter(c => c.entry.url.includes('after-b'));
        expect(aEntries.length).toBeGreaterThan(0);
        expect(bEntries.length).toBeGreaterThan(0);
        // Sanity: native fetch (the one we set in beforeEach) was never called
        // by these tests because both wrappers short-circuit with a synthetic
        // response. The presence of the captures means the shim re-attached.
        expect(nativeFetchCalls).toBe(0);
    });

    it('poll is torn down on teardown (no leaking interval)', () => {
        // The fetch installed by beforeEach: what teardown must restore.
        const original = (globalThis as { fetch: unknown }).fetch;
        // Spy (call-through) BEFORE install: the poll reads the timer pair
        // off the host at install, so it picks up these spies.
        const setIntervalSpy = jest.spyOn(globalThis, 'setInterval');
        const clearIntervalSpy = jest.spyOn(globalThis, 'clearInterval');
        teardown = installNetworkShim(globalThis as never);
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        const pollHandle: unknown = setIntervalSpy.mock.results[0]?.value;
        expect(pollHandle).toBeDefined();
        const intervalsAlive = jest.getTimerCount();

        // Reassign so a subsequent tick would re-wrap.
        const pageWrapper = (_input: unknown, _init?: unknown): Promise<unknown> =>
            Promise.resolve(makeResponse({ status: 200, body: 'pre-teardown' }));
        (globalThis as unknown as { fetch: unknown }).fetch = pageWrapper;

        // Tear down BEFORE the poll fires.
        teardown();
        teardown = undefined;

        // Teardown cleared exactly the handle that install created.
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
        expect(clearIntervalSpy).toHaveBeenCalledWith(pollHandle);
        expect(jest.getTimerCount()).toBe(intervalsAlive - 1);

        // Advance time across multiple poll cadences. With the interval
        // cleared, no tick runs, so nothing re-wraps the restored fetch.
        jest.advanceTimersByTime(FETCH_REWRAP_POLL_MS * 3);
        expect((globalThis as { fetch: unknown }).fetch).toBe(original);
        expect(Object.getOwnPropertyDescriptor(globalThis, 'fetch')).toMatchObject({ writable: true, configurable: true });
    });
});

// ─────────────── H3: hostile Headers proxy — never propagates to caller ──────
//
// Apollo HttpLink, GraphQL clients with tracing, and other libraries use
// `Proxy`-wrapped Headers objects. A hostile proxy whose `ownKeys` trap
// throws must NOT cause the wrapped `fetch` to throw — capture is
// best-effort and the native fetch call must always reach the wire.

describe('H3 — hostile Headers proxy does not propagate to caller', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;

    beforeEach(() => {
        env = setupPageEnv();
        const target = globalThis as unknown as { fetch?: (input: unknown, init?: unknown) => Promise<unknown> };
        target.fetch = (_input: unknown, _init?: unknown) =>
            Promise.resolve(makeResponse({ status: 200, body: 'ok' }));
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        restoreGlobalFetch();
        env.restore();
        jest.restoreAllMocks();
    });

    it('wrapped fetch resolves normally when init.headers is a throwing Proxy', async () => {
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;

        // A Proxy that throws on `ownKeys` — this triggers the Object.entries
        // fallthrough path in mergeHeaders. Apollo HttpLink uses similar patterns
        // for request-tracing header injection.
        const hostileHeaders = new Proxy<Record<string, string>>({}, {
            ownKeys(): never {
                throw new Error('ownKeys trap: boom');
            },
            // Also make 'entries' property absent so the Headers.entries() path
            // doesn't apply — forces the Object.entries fallthrough.
            has(_t: Record<string, string>, key: string): boolean {
                if(key === 'entries') {
                    return false;
                }
                return key in _t;
            },
            get(_t: Record<string, string>, key: string): unknown {
                if(key === 'entries') {
                    return undefined;
                }
                return _t[key];
            },
        });

        // Must NOT throw — the native fetch must still resolve.
        const res = await fetchFn('https://api.example.com/hostile', {
            method:  'GET',
            headers: hostileHeaders,
        });
        expect((res as { status: number }).status).toBe(200);
    });

    it('captured entry has safe-default headers when extraction fails', async () => {
        teardown = installNetworkShim(globalThis as never);
        const fetchFn = (globalThis as { fetch: (input: unknown, init?: unknown) => Promise<unknown> }).fetch;

        const hostileHeaders = new Proxy<Record<string, string>>({}, {
            ownKeys(): never { throw new Error('boom'); },
            get(_t: Record<string, string>, key: string): unknown {
                if(key === 'entries') {
                    return undefined;
                }
                return _t[key];
            },
        });

        await fetchFn('https://api.example.com/hostile', {
            method:  'POST',
            headers: hostileHeaders,
        });
        await flushUntilPosted(env, 1);

        const captured = readPosted(env);
        const last = captured[captured.length - 1];
        // Capture must have produced an entry (even with partial/missing headers).
        expect(last).toBeDefined();
        // URL was safe to extract (string input, not affected by headers failure).
        expect(last?.entry.url).toContain('api.example.com/hostile');
        // No throw propagated — entry has a status from the response.
        expect(last?.entry.status).toBe(200);
    });
});

// ─────────────── H5: XHR retry — no stale listener double-dispatch ────────
//
// When a caller retries an XHR via .open() + .send() after a prior .send()
// left a stale loadend listener (because originalSend threw before loadend
// could fire), exactly one dispatch must fire for the second request cycle.

describe('H5 — XHR retry does not double-dispatch via stale loadend listener', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;

    beforeEach(() => {
        env = setupPageEnv();
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
        env.restore();
        jest.restoreAllMocks();
    });

    it('exactly one dispatch fires after a successful second send following a first send that threw', () => {
        // Build a fake XHR whose first send() throws synchronously (simulating
        // SecurityError on TRACE or InvalidStateError on mis-use), while the
        // second send() succeeds normally.
        let sendCallCount = 0;
        const loadendHandlers: (() => void)[] = [];
        const removedHandlers: (() => void)[] = [];

        // Use a plain function constructor so the prototype is writable,
        // matching how installXhrShim patches proto.open / proto.send / etc.
        function ThrowingXhrCtor(this: Record<string, unknown>): void {
            this.method = 'GET';
            this.url = '';
            this.status = 200;
            this.responseText = 'ok';
            this.responseType = '';
            this.rawResponseHeaders = 'Content-Type: text/plain';
        }
        ThrowingXhrCtor.prototype.open = function(method: string, url: string): void {
            (this as Record<string, unknown>).method = method;
            (this as Record<string, unknown>).url = url;
        };
        ThrowingXhrCtor.prototype.send = function(_body?: unknown): void {
            sendCallCount += 1;
            if(sendCallCount === 1) {
                throw new Error('SecurityError: TRACE method not allowed');
            }
            // Second send: fire loadend synchronously for all registered handlers.
            // Snapshot the list before iterating so removals during iteration
            // (e.g. the patchedOpen cleanup) don't cause handlers to be skipped.
            const snapshot = [...loadendHandlers];
            for(const h of snapshot) {
                h();
            }
        };
        ThrowingXhrCtor.prototype.setRequestHeader = function(_name: string, _value: string): void { /* no-op */ };
        ThrowingXhrCtor.prototype.addEventListener = function(type: string, handler: () => void): void {
            if(type === 'loadend') {
                loadendHandlers.push(handler);
            }
        };
        ThrowingXhrCtor.prototype.removeEventListener = function(type: string, handler: () => void): void {
            if(type === 'loadend') {
                const idx = loadendHandlers.indexOf(handler);
                if(idx !== -1) {
                    loadendHandlers.splice(idx, 1);
                    removedHandlers.push(handler);
                }
            }
        };
        ThrowingXhrCtor.prototype.getAllResponseHeaders = function(): string {
            const state = this as Record<string, unknown>;
            return typeof state.rawResponseHeaders === 'string' ? state.rawResponseHeaders : '';
        };

        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = ThrowingXhrCtor;
        teardown = installNetworkShim(globalThis as never);

        const XhrCtor = (globalThis as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest;
        const xhr = new XhrCtor();

        // First cycle: open + send (throws).
        xhr.open('GET', 'https://api.example.com/retry-test');
        let firstSendThrew = false;
        try {
            xhr.send();
        } catch{
            firstSendThrew = true;
        }
        expect(firstSendThrew).toBe(true);

        // Second cycle: re-open + re-send (succeeds). patchedOpen must have
        // removed the stale listener from the first cycle.
        xhr.open('GET', 'https://api.example.com/retry-test');
        xhr.send();

        const captured = readPosted(env);
        // Exactly one dispatch — not two (which would indicate a stale listener fired).
        expect(captured).toHaveLength(1);
        // The dispatched entry must reflect the second (successful) request.
        expect(captured[0]?.entry.url).toContain('retry-test');
        // The stale listener from the first cycle must have been removed.
        expect(removedHandlers).toHaveLength(1);
    });
});

// ─── a request that ends while the page is unloading ─────────────────────────
//
// The shim watches `pagehide` / `pageshow` on the window it is installed on.
// A real, browser-dispatched event cannot be built in a test, so these tests
// install over a fake window that carries its own `Event` class, the way the
// shim reads every other native: from the target realm. The fake class has an
// own `isTrusted` and a prototype `target` getter that rejects anything that
// is not one of its instances, as the real ones do.

const WINDOW_REALM_NATIVES = [
    'Request', 'Response', 'Headers', 'URL', 'Promise', 'ReadableStream', 'ReadableStreamDefaultReader',
    'URLSearchParams', 'Blob', 'ArrayBuffer', 'FormData', 'DOMException',
] as const;

type Listener = (event: unknown) => void;

interface FakeWindow {
    target:        Record<string, unknown>
    /** Deliver a `type` event to the window's capture listeners, as the browser (`trusted`) or a page script (not) would. */
    fire:          (type: string, options?: { trusted?: boolean, at?: unknown }) => void
    /** Number of listeners currently registered. */
    listenerCount: () => number
}

/** What each fake event's `target` getter returns; a key is what makes an object a genuine fake `Event`. */
const fakeEventTargets = new WeakMap<object, unknown>();

class FakeEvent {
    public readonly isTrusted: boolean;

    public constructor(trusted: boolean, at: unknown) {
        this.isTrusted = trusted;
        fakeEventTargets.set(this, at);
    }

    public get target(): unknown {
        if(!fakeEventTargets.has(this)) {
            throw new TypeError('Illegal invocation');
        }
        return fakeEventTargets.get(this);
    }
}

function makeFakeWindow(options: { throwOnAdd?: string } = {}): FakeWindow {
    const listeners = new Map<string, Listener[]>();
    const target: Record<string, unknown> = {};
    for(const name of WINDOW_REALM_NATIVES) {
        target[name] = (globalThis as Record<string, unknown>)[name];
    }
    target.Event = FakeEvent;
    target.addEventListener = (type: string, listener: Listener): void => {
        if(type === options.throwOnAdd) {
            throw new Error('page wrapper refuses');
        }
        listeners.set(type, [...listeners.get(type) ?? [], listener]);
    };
    target.removeEventListener = (type: string, listener: Listener): void => {
        listeners.set(type, (listeners.get(type) ?? []).filter(l => l !== listener));
    };
    return {
        target,
        fire: (type, { trusted = true, at = target } = {}) => {
            const event = new FakeEvent(trusted, at);
            for(const listener of listeners.get(type) ?? []) {
                listener(event);
            }
        },
        listenerCount: () => [...listeners.values()].reduce((sum, list) => sum + list.length, 0),
    };
}

describe('installNetworkShim — a request that ends while the page is unloading', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;
    let win: FakeWindow;

    beforeEach(() => {
        env = setupPageEnv();
        win = makeFakeWindow();
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        env.restore();
    });

    interface FetchSlot {
        fetch: (input: unknown, init?: unknown) => Promise<unknown>
    }

    /** Install over `win` with a `fetch` that does `inner`, run `events`, call it, and return the recorded `error`. */
    async function fetchError(
        inner: () => Promise<unknown>,
        events: readonly (() => void)[]
    ): Promise<string | undefined> {
        win.target.fetch = inner;
        teardown = installNetworkShim(win.target);
        for(const event of events) {
            event();
        }
        const slot = win.target as unknown as FetchSlot;
        try {
            await slot.fetch('https://api.example.com/pending');
        } catch{
            // expected: the page sees the rejection or synchronous throw unchanged
        }
        await flushUntilPosted(env, 1);
        return readPosted(env).at(-1)?.entry.error;
    }

    const rejectWith = (reason: Error) => () => Promise.reject(reason);
    const hide = (): void => {
        win.fire('pagehide');
    };

    /** Install over `win` with a fake XHR that ends with status 0 by `endEvent`, run `events`, send, and return the recorded `error`. */
    function xhrError(endEvent: string | undefined, events: readonly (() => void)[]): string | undefined {
        const fake = makeFakeXhrCtor();
        win.target.XMLHttpRequest = fake.ctor;
        teardown = installNetworkShim(win.target);
        for(const event of events) {
            event();
        }
        const xhr = new (win.target as unknown as { XMLHttpRequest: new() => FakeXhr }).XMLHttpRequest();
        xhr.status = 0;
        xhr.endEvent = endEvent;
        xhr.open('GET', 'https://api.example.com/end');
        xhr.send();
        return readPosted(env).at(-1)?.entry.error;
    }

    it('is recorded as an abort that says why, keeping the original error', async () => {
        const error = await fetchError(rejectWith(new TypeError('Load failed')), [hide]);
        expect(error).toBe('AbortError: the page was unloading: TypeError: Load failed');
        expect(isPageAbortError(error ?? '')).toBe(true);
    });

    it('keeps its own error when the page had not been hidden', async () => {
        expect(await fetchError(rejectWith(new TypeError('Load failed')), [])).toBe('TypeError: Load failed');
    });

    it('keeps its own error once the page is shown again (restored from the back/forward cache)', async () => {
        const show = (): void => {
            win.fire('pageshow');
        };
        expect(await fetchError(rejectWith(new TypeError('Load failed')), [hide, show])).toBe('TypeError: Load failed');
    });

    it('does not rewrite an abort the page made itself', async () => {
        const error = await fetchError(rejectWith(new DOMException('The operation was aborted.', 'AbortError')), [hide]);
        expect(error).toBe('AbortError: The operation was aborted.');
    });

    it('keeps a TimeoutError (an AbortSignal.timeout) as the request failure it is', async () => {
        const error = await fetchError(rejectWith(new DOMException('The operation timed out.', 'TimeoutError')), [hide]);
        expect(error).toBe('TimeoutError: The operation timed out.');
    });

    it('keeps the error of a fetch that threw synchronously', async () => {
        const error = await fetchError(() => {
            throw new TypeError('Invalid value');
        }, [hide]);
        expect(error).toBe('TypeError: Invalid value');
    });

    it('records an XHR that ended by error with status 0 as an abort that says why', () => {
        expect(xhrError(undefined, [hide])).toBe('AbortError: the page was unloading: network error');
    });

    it('keeps the timeout error of an XHR that timed out by its own timer', () => {
        expect(xhrError('timeout', [hide])).toBe('TimeoutError: the request timed out');
    });

    it('keeps the abort error of an XHR the page aborted', () => {
        expect(xhrError('abort', [hide])).toBe('AbortError: the request was aborted');
    });

    it('ignores a pagehide a page script dispatched (not trusted)', async () => {
        const forged = (): void => {
            win.fire('pagehide', { trusted: false });
        };
        expect(await fetchError(rejectWith(new TypeError('Load failed')), [forged])).toBe('TypeError: Load failed');
    });

    it('ignores a pagehide fired at a descendant and seen in the capture phase', async () => {
        const fromDescendant = (): void => {
            win.fire('pagehide', { at: {} });
        };
        expect(await fetchError(rejectWith(new TypeError('Load failed')), [fromDescendant])).toBe('TypeError: Load failed');
    });

    it('ignores an untrusted pageshow, so it cannot clear a real unload', async () => {
        const forgedShow = (): void => {
            win.fire('pageshow', { trusted: false });
        };
        expect(await fetchError(rejectWith(new TypeError('Load failed')), [hide, forgedShow]))
            .toBe('AbortError: the page was unloading: TypeError: Load failed');
    });

    it('ignores every event when the realm has no Event to read a target through', async () => {
        Reflect.deleteProperty(win.target, 'Event');
        expect(await fetchError(rejectWith(new TypeError('Load failed')), [hide])).toBe('TypeError: Load failed');
    });

    it('still installs fetch and XHR capture when addEventListener throws for pagehide', async () => {
        win = makeFakeWindow({ throwOnAdd: 'pagehide' });
        expect(await fetchError(rejectWith(new TypeError('Load failed')), [])).toBe('TypeError: Load failed');
        teardown?.();
        expect(win.listenerCount()).toBe(0);
        expect(xhrError(undefined, [])).toBe('network error');
    });

    it('is no longer watched after the teardown', async () => {
        teardown = installNetworkShim(win.target);
        expect(win.listenerCount()).toBe(2);
        hide();
        teardown();
        teardown = undefined;
        expect(win.listenerCount()).toBe(0);
        expect(await fetchError(rejectWith(new TypeError('Load failed')), [])).toBe('TypeError: Load failed');
    });
});
