/**
 * Transparency of the page-world `fetch` shim.
 *
 * The shim must be indistinguishable from native `fetch` to page code:
 *   - `window.fetch` keeps the native DATA-property shape (so libraries that
 *     assign through the prototype chain, e.g. the `cross-fetch` ponyfill's
 *     `F.prototype = window; this.fetch = false`, do not hit a setter on our
 *     object and clobber the real `window.fetch`);
 *   - arguments are forwarded by identity and arity;
 *   - the page's result / error is exactly what the inner `fetch` produced,
 *     whatever happens inside capture;
 *   - request bodies are captured from a CLONE, never from the object sent.
 *
 * Real local HTTP server (`Bun.serve`) + real `fetch`/`Request`. No timers and
 * no wall-clock waits: the H-05 poll is driven by an injected `setInterval`,
 * and capture arrivals are awaited via a hook on the fake window's
 * `postMessage` (event-driven; the test timeout is only a hang guard).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { type PageEnv, setupPageEnv } from '../../helpers/page-env';
import { type CapturedNetworkRequest, type CapturedPayload, installNetworkShim, MAX_BODY_BYTES } from '@/extension/shims';

type FetchFn = (...args: unknown[]) => Promise<unknown>;

interface Target {
    fetch:               FetchFn
    setInterval?:        (handler: () => void, ms: number) => unknown
    clearInterval?:      (handle: unknown) => void
    [key:  PropertyKey]: unknown
}

interface Echo {
    method:  string
    url:     string
    headers: Record<string, string>
    body:    string
}

/** The runtime's real `fetch`, captured at load (network.test.ts restores rather than deletes the global). */
// boundary cast: the DOM `fetch` signature is narrower than the loose FetchFn the shim and these tests use.
const realFetch = globalThis.fetch.bind(globalThis) as unknown as FetchFn;

let server: ReturnType<typeof Bun.serve>;
let origin = '';

/** Size of the `/binary` endpoint's body: under the byte cap, but 3x over it once decoded as U+FFFD. */
const BINARY_BYTES = 40_000;

async function echoHandler(req: Request): Promise<Response> {
    if(new URL(req.url).pathname === '/binary') {
        return new Response(new Uint8Array(BINARY_BYTES).fill(0xFF), { status: 200 });
    }
    const echo: Echo = {
        method:  req.method,
        url:     req.url,
        headers: Object.fromEntries(req.headers.entries()),
        body:    await req.text(),
    };
    return Response.json(echo, { status: 200, headers: { 'x-echo': 'yes' } });
}

// ─── capture observation ─────────────────────────────────────────────────────

interface Waiter {
    count:   number
    resolve: () => void
}

const waitersByEnv = new WeakMap<PageEnv, Waiter[]>();

function readEntries(env: PageEnv): CapturedNetworkRequest[] {
    const out: CapturedNetworkRequest[] = [];
    for(const post of env.window._posted) {
        const payload = (post.data as { payload?: CapturedPayload }).payload;
        if(payload?.channel === 'network') {
            out.push(payload.entry as CapturedNetworkRequest);
        }
    }
    return out;
}

/** `setupPageEnv()` plus a hook that wakes `waitForEntries` when a capture is posted. */
function setupWatchedEnv(): PageEnv {
    const env = setupPageEnv();
    const waiters: Waiter[] = [];
    waitersByEnv.set(env, waiters);
    const original = env.window.postMessage;
    env.window.postMessage = (data, targetOrigin, transfer) => {
        original(data, targetOrigin, transfer);
        const have = readEntries(env).length;
        for(const waiter of waiters.splice(0)) {
            if(have >= waiter.count) {
                waiter.resolve();
            } else {
                waiters.push(waiter);
            }
        }
    };
    return env;
}

/** Resolve once at least `count` network entries have been dispatched. */
async function waitForEntries(env: PageEnv, count: number): Promise<CapturedNetworkRequest[]> {
    if(readEntries(env).length < count) {
        await new Promise<void>((resolve) => {
            waitersByEnv.get(env)?.push({ count, resolve });
        });
    }
    return readEntries(env);
}

// ─── injected timers for the H-05 poll ───────────────────────────────────────

interface Timers {
    setInterval:   (handler: () => void, ms: number) => unknown
    clearInterval: (handle: unknown) => void
    tick:          () => void
    active:        () => number
}

function makeTimers(): Timers {
    const handlers = new Map<number, () => void>();
    let next = 1;
    return {
        setInterval: (handler) => {
            const id = next;
            next += 1;
            handlers.set(id, handler);
            return id;
        },
        clearInterval: (handle) => {
            handlers.delete(handle as number);
        },
        tick: () => {
            for(const handler of handlers.values()) {
                handler();
            }
        },
        active: () => handlers.size,
    };
}

/**
 * The realm constructors the shim captures its observation natives from at
 * install (a real window carries them; a bare test target must too).
 */
const REALM_NATIVES = [
    'Request', 'Response', 'Headers', 'URL', 'Promise', 'ReadableStream', 'ReadableStreamDefaultReader',
    'URLSearchParams', 'Blob', 'ArrayBuffer', 'FormData', 'DOMException',
] as const;

function makeTarget(inner: FetchFn, timers?: Timers): Target {
    const target: Target = { fetch: inner };
    for(const name of REALM_NATIVES) {
        target[name] = (globalThis as Record<string, unknown>)[name];
    }
    if(timers !== undefined) {
        target.setInterval = timers.setInterval;
        target.clearInterval = timers.clearInterval;
    }
    return target;
}

async function readEcho(res: unknown): Promise<{ status: number, echo: Echo }> {
    const r = res as Response;
    const echo = await r.json() as Echo;
    return { status: r.status, echo };
}

// ─── cross-fetch (browser ponyfill) prelude replica ──────────────────────────

interface PreludeResult {
    instance: Record<string, unknown>
    polyfill: FetchFn
    exported: unknown
}

/**
 * Faithful replica of what the bundled `cross-fetch` browser build does at
 * module load: build a fake global whose prototype is the real global, then
 * run the embedded whatwg-fetch polyfill install against it, then export
 * whichever global has a truthy `fetch`.
 */
function runCrossFetchPrelude(g: Target): PreludeResult {
    function F(this: Record<string, unknown>): void {
        this.fetch = false;
        this.DOMException = g.DOMException;
    }
    F.prototype = g;
    const r = new (F as unknown as new () => Record<string, unknown>)();
    // whatwg-fetch's polyfill: the real one wraps non-polyfill inputs via
    // `new PolyRequest(input)` whose `url` is `String(input)`.
    const polyfill: FetchFn = input => Promise.resolve(new Response(`polyfilled:${String(input)}`, { status: 400 }));
    // The whatwg-fetch idiom `r.fetch || (r.fetch = polyfill)`: assign only
    // when falsy (here `false`, set by F above).
    if(r.fetch === false) {
        r.fetch = polyfill;
    }
    const host = g as { fetch?: unknown };
    const exported = (host.fetch ? host : r) as { fetch: unknown };
    return { instance: r, polyfill, exported: exported.fetch };
}

// ─── equivalence cases ───────────────────────────────────────────────────────

interface Case {
    name:      string
    /** Build FRESH inputs and perform the call through `f`. */
    run:       (f: FetchFn) => Promise<unknown>
    /** Expected echo method for sanity. */
    method:    string
    /** Present when the call sends a body the server must receive in full. */
    sentBody?: string
}

function cases(): Case[] {
    const u = (path: string): string => `${origin}${path}`;
    return [
        { name: 'string URL', method: 'GET', run: f => f(u('/s?x=1')) },
        { name: 'new Request(url)', method: 'GET', run: f => f(new Request(u('/r'))) },
        {
            name:   'Request + init override (method/headers/body)',
            method: 'PUT',
            run:    f => f(
                new Request(u('/ov'), { method: 'POST', body: 'orig', headers: { 'x-a': '1', 'content-type': 'text/plain' } }),
                { method: 'PUT', headers: { 'x-b': '2' }, body: 'over' }
            ),
            sentBody: 'over',
        },
        {
            name:     'POST Request with a body',
            method:   'POST',
            run:      f => f(new Request(u('/post'), { method: 'POST', body: 'hello=world', headers: { 'content-type': 'text/plain' } })),
            sentBody: 'hello=world',
        },
        {
            name:     'request.clone()',
            method:   'POST',
            run:      f => f(new Request(u('/clone'), { method: 'POST', body: 'cloned-body' }).clone()),
            sentBody: 'cloned-body',
        },
        {
            name:   'Request with a non-aborted AbortSignal',
            method: 'GET',
            run:    f => f(new Request(u('/sig'), { signal: new AbortController().signal })),
        },
        { name: 'URL object', method: 'GET', run: f => f(new URL(u('/url?y=2'))) },
    ];
}

async function outcome(f: FetchFn, run: Case['run']): Promise<unknown> {
    try {
        return await readEcho(await run(f));
    } catch (error) {
        return { rejected: error instanceof Error ? error.name : String(error) };
    }
}

// ─── lifecycle ───────────────────────────────────────────────────────────────

let env: PageEnv;
let teardown: (() => void) | undefined;
let timers: Timers;

/** Per-describe server + env setup/teardown (shared module state so helpers stay at module level). */
function useShimEnv(): void {
    beforeEach(() => {
        server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: echoHandler });
        origin = `http://127.0.0.1:${server.port}`;
        env = setupWatchedEnv();
        timers = makeTimers();
    });
    afterEach(async () => {
        teardown?.();
        teardown = undefined;
        Reflect.deleteProperty(globalThis, 'chrome');
        env.restore();
        await server.stop(true);
    });
}

describe('fetch shim — native property shape', () => {
    useShimEnv();

    it('installs a plain writable/enumerable/configurable DATA property like native fetch', () => {
        const native = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const desc = Object.getOwnPropertyDescriptor(target, 'fetch');
        expect(desc).toBeDefined();
        expect(typeof desc?.value).toBe('function');
        expect(desc?.get).toBeUndefined();
        expect(desc?.set).toBeUndefined();
        expect(desc?.writable).toBe(native?.writable);
        expect(desc?.enumerable).toBe(native?.enumerable);
        expect(desc?.configurable).toBe(native?.configurable);
        expect(desc?.value).not.toBe(realFetch);
    });

    it('looks native: [native code] toString, name "fetch", length 1, no prototype', () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const wrapped = target.fetch as unknown as { toString: () => string, name: string, length: number, prototype?: unknown };
        expect(wrapped.toString()).toContain('[native code]');
        expect(wrapped.name).toBe('fetch');
        expect(wrapped.length).toBe(1);
        expect(wrapped.prototype).toBeUndefined();
    });

    it('page assignment (strict mode) works and teardown restores a data property holding the original', () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const pageFn: FetchFn = () => Promise.resolve(new Response('x'));
        expect(() => {
            target.fetch = pageFn;
        }).not.toThrow();
        expect(target.fetch).toBe(pageFn);
        teardown();
        teardown = undefined;
        const desc = Object.getOwnPropertyDescriptor(target, 'fetch');
        expect(desc?.value).toBe(realFetch);
        expect(desc?.get).toBeUndefined();
        expect(desc?.writable).toBe(true);
    });
});

function registerEquivalenceSuite(withPrelude: boolean): void {
    describe(withPrelude ? 'after the cross-fetch prelude' : 'plain install', () => {
        function install(): Target {
            const target = makeTarget(realFetch);
            teardown = installNetworkShim(target);
            if(withPrelude) {
                const result = runCrossFetchPrelude(target);
                expect(typeof target.fetch).toBe('function');
                expect(target.fetch).not.toBe(result.polyfill);
                expect(result.exported).toBe(target.fetch);
                expect(Object.hasOwn(result.instance, 'fetch')).toBe(true);
                expect(result.instance.fetch).toBe(result.polyfill);
                const desc = Object.getOwnPropertyDescriptor(target, 'fetch');
                expect(desc?.get).toBeUndefined();
                expect(typeof desc?.value).toBe('function');
                expect(desc?.writable).toBe(true);
                expect(desc?.enumerable).toBe(true);
                expect(desc?.configurable).toBe(true);
            }
            return target;
        }

        for(const c of cases()) {
            it(`${c.name}: same server-visible request and same result as unwrapped fetch`, async () => {
                const target = install();
                const wrapped = await outcome(target.fetch, c.run);
                const baseline = await outcome(realFetch, c.run);
                expect(wrapped).toEqual(baseline);
                expect((wrapped as { echo: Echo }).echo.method).toBe(c.method);
                if(c.sentBody !== undefined) {
                    expect((wrapped as { echo: Echo }).echo.body).toBe(c.sentBody);
                }
            });
        }

        it('aborted Request signal rejects with the same error name as unwrapped, and an error entry is captured', async () => {
            const target = install();
            const run = (f: FetchFn): Promise<unknown> => {
                const ac = new AbortController();
                ac.abort();
                return f(new Request(`${origin}/abort`, { signal: ac.signal }));
            };
            const wrapped = await outcome(target.fetch, run);
            const baseline = await outcome(realFetch, run);
            expect(wrapped).toEqual(baseline);
            expect((wrapped as { rejected?: string }).rejected).toBeDefined();
            const entries = await waitForEntries(env, 1);
            const last = entries[entries.length - 1];
            expect(last?.url).toBe(`${origin}/abort`);
            expect(last?.error).toBeDefined();
        });
    });
}

describe('fetch shim — transparency vs native fetch', () => {
    useShimEnv();

    registerEquivalenceSuite(false);
    registerEquivalenceSuite(true);

    it('captures url, method, status, durationMs, request body and response body for string and Request calls', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);

        await target.fetch(`${origin}/string?q=1`);
        await target.fetch(new Request(`${origin}/req`, { method: 'POST', body: 'payload-1', headers: { 'content-type': 'text/plain' } }));
        await target.fetch(`${origin}/init`, { method: 'POST', body: 'payload-2' });

        const entries = await waitForEntries(env, 3);
        expect(entries).toHaveLength(3);
        const byPath = (p: string): CapturedNetworkRequest | undefined => entries.find(e => e.url.endsWith(p));

        const s = byPath('/string?q=1');
        expect(s?.method).toBe('GET');
        expect(s?.status).toBe(200);
        expect(typeof s?.durationMs).toBe('number');
        const sBody = JSON.parse(s?.responseBody ?? '{}') as Echo;
        expect(sBody.method).toBe('GET');
        expect(s?.captureError).toBeUndefined();

        const r = byPath('/req');
        expect(r?.method).toBe('POST');
        expect(r?.status).toBe(200);
        expect(r?.requestBody).toBe('payload-1');
        const rBody = JSON.parse(r?.responseBody ?? '{}') as Echo;
        expect(rBody.body).toBe('payload-1');
        expect(r?.captureError).toBeUndefined();

        const i = byPath('/init');
        expect(i?.requestBody).toBe('payload-2');
    });

    it('POST Request: the complete body is sent, bodyUsed is false and the body unlocked at send, and the entry carries the full body', async () => {
        // What the shim guarantees: it never reads, locks or uses the Request
        // being sent. (It DOES tee it via the native clone, so `request.body`
        // is a new stream object afterwards; that is the accepted cost of
        // reading the body without consuming the page's copy.)
        let seenUnused: boolean | undefined;
        let seenUnlocked: boolean | undefined;
        const spyThenReal: FetchFn = (input, init) => {
            const req = input as Request;
            seenUnused = !req.bodyUsed;
            seenUnlocked = req.body?.locked === false;
            return realFetch(input, init);
        };
        const target = makeTarget(spyThenReal);
        teardown = installNetworkShim(target);
        const res = await target.fetch(new Request(`${origin}/full`, { method: 'POST', body: 'full-body-content' }));
        expect(seenUnused).toBe(true);
        expect(seenUnlocked).toBe(true);
        const echoed = await readEcho(res);
        expect(echoed.echo.body).toBe('full-body-content');
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.requestBody).toBe('full-body-content');
        expect(entries[0]?.requestTruncated).toBeUndefined();
    });

    it('Request body capture applies form-body redaction and the request cap', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        await target.fetch(new Request(`${origin}/form`, {
            method: 'POST',
            body:   new URLSearchParams({ user: 'u', password: 'hunter2' }),
        }));
        const big = 'z'.repeat(70 * 1024);
        await target.fetch(new Request(`${origin}/big`, { method: 'POST', body: big }));
        const entries = await waitForEntries(env, 2);
        const form = entries.find(e => e.url.endsWith('/form'));
        expect(form?.requestBody).toContain('password=%3Credacted%3E');
        expect(form?.requestBody).not.toContain('hunter2');
        const bigEntry = entries.find(e => e.url.endsWith('/big'));
        expect(bigEntry?.requestTruncated).toBe(true);
        expect(bigEntry?.requestBody?.length).toBe(64 * 1024);
    });
});

describe('fetch shim — identity and arity of forwarded arguments', () => {
    useShimEnv();

    it('forwards the exact input/init references, the same argument count, and this === target', async () => {
        const seen: { thisArg: unknown, args: unknown[], count: number }[] = [];
        const spy = function spy(this: unknown, ...args: unknown[]): Promise<unknown> {
            seen.push({ thisArg: this, args, count: arguments.length });
            return Promise.resolve(new Response('ok'));
        };
        const target = makeTarget(spy);
        teardown = installNetworkShim(target);

        const input = new Request(`${origin}/id`);
        const init = { method: 'POST', body: 'b' };
        const extra = { extra: true };

        await target.fetch(input);
        await target.fetch(input, undefined);
        await target.fetch(input, init);
        await target.fetch(input, init, extra);
        await target.fetch();

        expect(seen.map(s => s.count)).toEqual([1, 2, 2, 3, 0]);
        expect(seen[0]?.args[0]).toBe(input);
        expect(seen[2]?.args[0]).toBe(input);
        expect(seen[2]?.args[1]).toBe(init);
        expect(seen[3]?.args[2]).toBe(extra);
        for(const s of seen) {
            expect(s.thisArg).toBe(target);
        }
    });

    it('returns exactly the inner result: same Response object, and a rejection with the same reason object', async () => {
        const response = new Response('same');
        const reason = Object.create(null) as object; // String(reason) throws: hostile to naive error formatting
        let mode: 'ok' | 'fail' = 'ok';
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the page may reject with any value; that is the point of this test
        const inner: FetchFn = () => (mode === 'ok' ? Promise.resolve(response) : Promise.reject(reason));
        const target = makeTarget(inner);
        teardown = installNetworkShim(target);

        expect(await target.fetch('https://x.example/')).toBe(response);

        mode = 'fail';
        let caught: unknown;
        try {
            await target.fetch('https://x.example/');
        } catch (error) {
            caught = error;
        }
        expect(caught).toBe(reason);
        const entries = await waitForEntries(env, 2);
        expect(entries[entries.length - 1]?.url).toBe('https://x.example/');
    });

    it('a synchronous throw from the inner fetch propagates unchanged', () => {
        const boom = new Error('sync boom');
        const inner: FetchFn = () => {
            throw boom;
        };
        const target = makeTarget(inner);
        teardown = installNetworkShim(target);
        expect(() => target.fetch('https://x.example/')).toThrow(boom);
    });
});

describe('fetch shim — capture failures never change the page result', () => {
    useShimEnv();

    function hostileHeaders(): unknown {
        const boom = (): never => {
            throw new Error('headers boom');
        };
        return new Proxy({}, { get: boom, ownKeys: boom, has: boom, getOwnPropertyDescriptor: boom });
    }

    async function settle(f: FetchFn, input: unknown, init?: unknown): Promise<{ ok?: unknown, err?: unknown }> {
        try {
            return { ok: await f(input, init) };
        } catch (error) {
            return { err: error };
        }
    }

    it('hostile headers proxy: result identical, entry keeps url+method and carries captureError', async () => {
        const response = new Response('r');
        const target = makeTarget(() => Promise.resolve(response));
        teardown = installNetworkShim(target);
        const out = await settle(target.fetch, 'https://h.example/hostile', { method: 'POST', headers: hostileHeaders() });
        expect(out.ok).toBe(response);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.url).toBe('https://h.example/hostile');
        expect(entries[0]?.method).toBe('POST');
        expect(entries[0]?.captureError).toBe('request-headers: threw');
    });

    it('hostile headers proxy on a rejecting fetch: same rejection, error entry carries captureError', async () => {
        const reason = new Error('network down');
        const target = makeTarget(() => Promise.reject(reason));
        teardown = installNetworkShim(target);
        const out = await settle(target.fetch, 'https://h.example/hostile2', { headers: hostileHeaders() });
        expect(out.err).toBe(reason);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.error).toBe('Error: network down');
        expect(entries[0]?.captureError).toBe('request-headers: threw');
    });

    it('url unreadable (throwing Proxy input): unreadable sentinel, fixed captureError, no trap invoked', async () => {
        const response = new Response('r');
        const target = makeTarget(() => Promise.resolve(response));
        teardown = installNetworkShim(target);
        const traps: string[] = [];
        const hostileInput = new Proxy({}, {
            get: () => {
                traps.push('get');
                throw new Error('url boom');
            },
        });
        const out = await settle(target.fetch, hostileInput);
        expect(out.ok).toBe(response);
        expect(traps).toEqual([]);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.url).toBe('<unreadable>');
        expect(entries[0]?.captureError).toBe('request-meta: input not a native Request or URL');
    });

    it('Request-like plain object: none of its members is invoked, result identical (success and failure)', async () => {
        const response = new Response('r');
        const reason = new Error('inner failed');
        let mode: 'ok' | 'fail' = 'ok';
        const inner: FetchFn = () => (mode === 'ok' ? Promise.resolve(response) : Promise.reject(reason));
        const target = makeTarget(inner);
        teardown = installNetworkShim(target);
        const touched: string[] = [];
        const makeInput = (): unknown => {
            const input = {};
            for(const key of ['url', 'method', 'headers', 'body', 'bodyUsed', 'clone']) {
                Object.defineProperty(input, key, {
                    enumerable: true,
                    get:        () => {
                        touched.push(key);
                        return undefined;
                    },
                });
            }
            return input;
        };
        const ok = await settle(target.fetch, makeInput());
        expect(ok.ok).toBe(response);
        mode = 'fail';
        const bad = await settle(target.fetch, makeInput());
        expect(bad.err).toBe(reason);
        expect(touched).toEqual([]);
        const entries = await waitForEntries(env, 2);
        expect(entries).toHaveLength(2);
        for(const e of entries) {
            expect(e.url).toBe('<unreadable>');
            expect(e.captureError).toBe('request-meta: input not a native Request or URL');
        }
    });

    it('dispatch throwing: page result identical (success and failure) and a slim entry still arrives with captureError', async () => {
        const response = new Response('r');
        const reason = Object.create(null) as object;
        let mode: 'ok' | 'fail' = 'ok';
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the page may reject with any value; that is the point of this test
        const inner: FetchFn = () => (mode === 'ok' ? Promise.resolve(response) : Promise.reject(reason));
        const target = makeTarget(inner);
        teardown = installNetworkShim(target);

        // `findRuntime()` reads globalThis.chrome once per dispatch attempt;
        // make every odd read throw so each capture's first (full-entry)
        // dispatch fails and only the slim retry gets through.
        let reads = 0;
        Object.defineProperty(globalThis, 'chrome', {
            configurable: true,
            get:          (): unknown => {
                reads += 1;
                if(reads % 2 === 1) {
                    throw new Error('dispatch boom');
                }
                return undefined;
            },
        });

        const ok = await settle(target.fetch, 'https://d.example/ok');
        expect(ok.ok).toBe(response);
        mode = 'fail';
        const bad = await settle(target.fetch, 'https://d.example/fail');
        expect(bad.err).toBe(reason);

        const entries = await waitForEntries(env, 2);
        expect(entries).toHaveLength(2);
        for(const e of entries) {
            expect(e.captureError).toBe('dispatch: threw');
        }
        expect(entries.find(e => e.url.endsWith('/ok'))?.status).toBe(200);
        expect(entries.find(e => e.url.endsWith('/fail'))?.error).toBe('<non-error rejection>');
    });
});

describe('fetch shim — H-05 re-wrap poll with a data property', () => {
    useShimEnv();

    interface PageWrapper {
        fn:    FetchFn
        calls: { args: unknown[], thisArg: unknown }[]
    }

    function makePageWrapper(): PageWrapper {
        const calls: PageWrapper['calls'] = [];
        const fn = function pageWrapper(this: unknown, ...args: unknown[]): Promise<unknown> {
            calls.push({ args, thisArg: this });
            return Promise.resolve(new Response('page'));
        };
        return { fn, calls };
    }

    it('page reassigns target.fetch: after a tick calls are captured and still reach the page wrapper with unchanged args', async () => {
        const target = makeTarget(realFetch, timers);
        teardown = installNetworkShim(target);
        const page = makePageWrapper();
        target.fetch = page.fn;
        expect(timers.active()).toBe(1);
        timers.tick();
        expect(target.fetch).not.toBe(page.fn);

        const init = { method: 'POST', body: 'x' };
        await target.fetch('https://p.example/after', init);
        expect(page.calls).toHaveLength(1);
        expect(page.calls[0]?.args[1]).toBe(init);
        expect(page.calls[0]?.args).toHaveLength(2);
        expect(page.calls[0]?.thisArg).toBe(target);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.url).toBe('https://p.example/after');
        expect(entries[0]?.requestBody).toBe('x');
    });

    it('never nests wrappers across many ticks, and a second page reassignment is re-wrapped once', async () => {
        const target = makeTarget(realFetch, timers);
        teardown = installNetworkShim(target);
        const page = makePageWrapper();
        target.fetch = page.fn;
        timers.tick();
        const wrappedOnce = target.fetch;
        for(let i = 0; i < 50; i++) {
            timers.tick();
        }
        expect(target.fetch).toBe(wrappedOnce);

        await target.fetch('https://p.example/once');
        const first = await waitForEntries(env, 1);
        expect(first).toHaveLength(1);
        expect(page.calls).toHaveLength(1);

        const page2 = makePageWrapper();
        target.fetch = page2.fn;
        timers.tick();
        const wrappedTwice = target.fetch;
        expect(wrappedTwice).not.toBe(page2.fn);
        for(let i = 0; i < 50; i++) {
            timers.tick();
        }
        expect(target.fetch).toBe(wrappedTwice);
        await target.fetch('https://p.example/twice');
        const second = await waitForEntries(env, 2);
        expect(second).toHaveLength(2);
        expect(page2.calls).toHaveLength(1);
    });

    it('page turns fetch into an accessor: poll leaves it alone', async () => {
        const target = makeTarget(realFetch, timers);
        teardown = installNetworkShim(target);
        const page = makePageWrapper();
        let stored: FetchFn = page.fn;
        const getter = (): FetchFn => stored;
        const setter = (v: FetchFn): void => {
            stored = v;
        };
        Object.defineProperty(target, 'fetch', { get: getter, set: setter, configurable: true, enumerable: true });
        for(let i = 0; i < 20; i++) {
            timers.tick();
        }
        const desc = Object.getOwnPropertyDescriptor(target, 'fetch');
        expect(desc?.get).toBe(getter);
        expect(desc?.set).toBe(setter);
        expect(target.fetch).toBe(page.fn);
        await target.fetch('https://p.example/accessor');
        expect(page.calls).toHaveLength(1);
        expect(readEntries(env)).toHaveLength(0);
    });

    it('page makes fetch non-writable: poll leaves it alone', () => {
        const target = makeTarget(realFetch, timers);
        teardown = installNetworkShim(target);
        const page = makePageWrapper();
        Object.defineProperty(target, 'fetch', { value: page.fn, writable: false, configurable: true, enumerable: true });
        for(let i = 0; i < 20; i++) {
            timers.tick();
        }
        expect(target.fetch).toBe(page.fn);
        expect(Object.getOwnPropertyDescriptor(target, 'fetch')?.writable).toBe(false);
    });

    it('a write that does not stick is attempted once, then the foreign value is never wrapped again', () => {
        let fetchWrites = 0;
        let swallow = false;
        const backing = makeTarget(realFetch, timers);
        const proxied = new Proxy(backing, {
            set: (t, key, value): boolean => {
                if(swallow && key === 'fetch') {
                    fetchWrites += 1;
                    return true;
                }
                return Reflect.set(t, key, value);
            },
        });
        teardown = installNetworkShim(proxied);
        const page = makePageWrapper();
        proxied.fetch = page.fn;
        swallow = true;
        for(let i = 0; i < 20; i++) {
            timers.tick();
        }
        expect(fetchWrites).toBe(1);
        expect(proxied.fetch).toBe(page.fn);
    });

    it('teardown clears the poll and restores the original as a data property', () => {
        const target = makeTarget(realFetch, timers);
        teardown = installNetworkShim(target);
        expect(timers.active()).toBe(1);
        teardown();
        teardown = undefined;
        expect(timers.active()).toBe(0);
        expect(Object.getOwnPropertyDescriptor(target, 'fetch')?.value).toBe(realFetch);
    });
});

// ─── review-driven transparency cases ────────────────────────────────────────

const SECRET = 'SECRET-MARKER-7f3a';

/** Every network entry dispatched so far, serialized: the haystack for "page text never leaks". */
function serializedEntries(pageEnv: PageEnv): string {
    return JSON.stringify(readEntries(pageEnv));
}

/** Drain the microtask queue a bounded number of times (fakes settle via microtasks only). */
async function drainMicrotasks(times = 200): Promise<void> {
    for(let i = 0; i < times; i++) {
        await Promise.resolve();
    }
}

/** A fresh real text/plain Response (capture observes only native Responses). */
function textResponse(body: string, status = 200): Response {
    return new Response(body, { status, headers: { 'content-type': 'text/plain' } });
}

interface ControlledSource {
    stream:    ReadableStream<Uint8Array>
    /** Resolves once the underlying source's `cancel` has run. */
    cancelled: Promise<void>
}

/** A stream source that enqueues `chunks` on demand and reports cancellation. */
function controlledSource(chunks: string[]): ControlledSource {
    const encoder = new TextEncoder();
    let markCancelled: () => void = () => undefined;
    const cancelled = new Promise<void>((resolve) => {
        markCancelled = resolve;
    });
    let next = 0;
    const stream = new ReadableStream<Uint8Array>({
        pull: (controller) => {
            const chunk = chunks[next];
            next += 1;
            if(chunk === undefined) {
                controller.close();
            } else {
                controller.enqueue(encoder.encode(chunk));
            }
        },
        cancel: () => {
            markCancelled();
        },
    });
    return { stream, cancelled };
}

/**
 * A stream source that enqueues `chunk` on every pull and never closes, so it
 * ends only by cancellation (which tees propagate only once every branch is
 * cancelled). `cancelled` resolves when the underlying source's `cancel` runs.
 */
function endlessSource(chunk: string): ControlledSource {
    const bytes = new TextEncoder().encode(chunk);
    let markCancelled: () => void = () => undefined;
    const cancelled = new Promise<void>((resolve) => {
        markCancelled = resolve;
    });
    const stream = new ReadableStream<Uint8Array>({
        pull: (controller) => {
            controller.enqueue(bytes);
        },
        cancel: () => {
            markCancelled();
        },
    });
    return { stream, cancelled };
}

/** POST Request whose body is a ReadableStream (needs `duplex: 'half'`). */
function streamingRequest(url: string, stream: ReadableStream<Uint8Array>): Request {
    // boundary cast: `duplex` is required for stream bodies but missing from this lib's RequestInit.
    return new Request(url, { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
}

async function settleAny(run: () => unknown): Promise<{ ok?: unknown, err?: unknown }> {
    try {
        return { ok: await run() };
    } catch (error) {
        return { err: error };
    }
}

let subclassCloneCalls = 0;

/** A Request subclass whose `clone` returns the very object being sent. */
class SelfCloningRequest extends Request {
    override clone(): Request {
        subclassCloneCalls += 1;
        return this;
    }
}

describe('fetch shim — the page consumes the response immediately', () => {
    useShimEnv();

    it('every entry has the real response body and no captureError', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const bodies = ['alpha', 'beta', 'gamma'];
        for(const body of bodies) {
            // Sequential on purpose: each response is consumed before the next request starts.
            const res = await target.fetch(new Request(`${origin}/consume/${body}`, { method: 'POST', body })) as Response;
            const text = await res.text();
            expect((JSON.parse(text) as Echo).body).toBe(body);
        }
        const entries = await waitForEntries(env, 3);
        for(const body of bodies) {
            const entry = entries.find(e => e.url.endsWith(`/consume/${body}`));
            expect(entry?.captureError).toBeUndefined();
            expect(entry?.requestBody).toBe(body);
            expect((JSON.parse(entry?.responseBody ?? '{}') as Echo).body).toBe(body);
        }
    });
});

describe('fetch shim — init members are observed only as own data properties', () => {
    useShimEnv();

    function countingInit(): { init: object, reads: () => number } {
        let reads = 0;
        const init = { method: 'POST' };
        Object.defineProperty(init, 'body', {
            enumerable: true,
            get:        () => {
                reads += 1;
                return `read-${reads}`;
            },
        });
        return { init, reads: () => reads };
    }

    function firstReadThrowsInit(): { init: object, reads: () => number, boom: Error } {
        let reads = 0;
        const boom = new Error('first read');
        const init = { method: 'POST' };
        Object.defineProperty(init, 'body', {
            enumerable: true,
            get:        () => {
                reads += 1;
                if(reads === 1) {
                    throw boom;
                }
                return 'later';
            },
        });
        return { init, reads: () => reads, boom };
    }

    it('counting body getter: server receives what unwrapped fetch sends, same getter count, skip captureError', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const wrappedInit = countingInit();
        const baselineInit = countingInit();
        const wrapped = await outcome(target.fetch, f => f(`${origin}/getter`, wrappedInit.init));
        const baseline = await outcome(realFetch, f => f(`${origin}/getter`, baselineInit.init));
        expect(wrapped).toEqual(baseline);
        expect(wrappedInit.reads()).toBe(baselineInit.reads());
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.captureError).toBe('request-meta: init.body skipped (not an own data property)');
        expect(entries[0]?.requestBody).toBeUndefined();
    });

    it('first-read-throws body getter: same failure as unwrapped, same getter count, skip captureError', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const wrappedInit = firstReadThrowsInit();
        const baselineInit = firstReadThrowsInit();
        const wrapped = await settleAny(() => target.fetch(`${origin}/getter-throws`, wrappedInit.init));
        const baseline = await settleAny(() => realFetch(`${origin}/getter-throws`, baselineInit.init));
        expect(baseline.err).toBeDefined();
        expect(wrapped.err === wrappedInit.boom).toBe(baseline.err === baselineInit.boom);
        expect(wrappedInit.reads()).toBe(baselineInit.reads());
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.captureError).toContain('request-meta: init.body skipped (not an own data property)');
    });

    it('inherited init.method is skipped with a captureError and never read', async () => {
        let reads = 0;
        const proto = {};
        Object.defineProperty(proto, 'method', {
            get: () => {
                reads += 1;
                return 'PUT';
            },
        });
        const target = makeTarget(() => Promise.resolve(textResponse('ok')));
        teardown = installNetworkShim(target);
        await target.fetch('https://i.example/inherited', Object.create(proto) as object);
        expect(reads).toBe(0);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.captureError).toBe('request-meta: init.method skipped (not an own data property)');
    });
});

describe('fetch shim — init.headers replaces the Request headers; redaction uses the effective content type', () => {
    useShimEnv();

    it('array-of-pairs init.headers replaces the Request headers and its form content type redacts the Request body', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const req = new Request(`${origin}/replace`, {
            method:  'POST',
            body:    'user=alice&password=hunter2',
            headers: { 'content-type': 'text/plain', 'x-old': '1' },
        });
        const res = await target.fetch(req, { headers: [['Content-Type', 'application/x-www-form-urlencoded'], ['X-New', '2']] });
        const echoed = await readEcho(res);
        expect(echoed.echo.headers['x-old']).toBeUndefined();
        expect(echoed.echo.headers['x-new']).toBe('2');
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.requestHeaders).toEqual({ 'content-type': 'application/x-www-form-urlencoded', 'x-new': '2' });
        expect(entries[0]?.requestBody).toContain('password=%3Credacted%3E');
        expect(entries[0]?.requestBody).not.toContain('hunter2');
        expect(entries[0]?.captureError).toBeUndefined();
    });

    it('a real body that begins with the unread-body sentinel text is still redacted', async () => {
        const target = makeTarget(() => Promise.resolve(textResponse('ok')));
        teardown = installNetworkShim(target);
        await target.fetch('https://s.example/sentinel', {
            method:  'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body:    '[unread body: x]=1&password=hunter2',
        });
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.requestBody).not.toContain('hunter2');
        expect(entries[0]?.requestBody).toContain('password=%3Credacted%3E');
    });

    it('a string body with no known content type that parses as form data still has sensitive keys redacted', async () => {
        const target = makeTarget(() => Promise.resolve(textResponse('ok')));
        teardown = installNetworkShim(target);
        // A byte body carries no content type (a string body would be text/plain, as Fetch derives it).
        await target.fetch(new Request('https://s.example/untyped', { method: 'POST', body: new TextEncoder().encode('user=alice&token=t0ps3cret') }));
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.requestBody).not.toContain('t0ps3cret');
        expect(entries[0]?.requestBody).toContain('user=alice');
    });
});

describe('fetch shim — overridden clone is never called', () => {
    useShimEnv();

    it('Request subclass and own-property clone overrides: never invoked; server gets the full body; capture uses the native clone', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        subclassCloneCalls = 0;
        let ownCloneCalls = 0;
        const own = new Request(`${origin}/own-clone`, { method: 'POST', body: 'own-body' });
        Object.defineProperty(own, 'clone', {
            value: () => {
                ownCloneCalls += 1;
                return own;
            },
        });
        const sub = new SelfCloningRequest(`${origin}/sub-clone`, { method: 'POST', body: 'sub-body' });
        const subEcho = await readEcho(await target.fetch(sub));
        const ownEcho = await readEcho(await target.fetch(own));
        expect(subEcho.echo.body).toBe('sub-body');
        expect(ownEcho.echo.body).toBe('own-body');
        expect(subclassCloneCalls).toBe(0);
        expect(ownCloneCalls).toBe(0);
        const entries = await waitForEntries(env, 2);
        expect(entries.find(e => e.url.endsWith('/sub-clone'))?.requestBody).toBe('sub-body');
        expect(entries.find(e => e.url.endsWith('/own-clone'))?.requestBody).toBe('own-body');
    });
});

describe('fetch shim — exotic inputs are not touched', () => {
    useShimEnv();

    function recordingProxy<T extends object>(inner: T, log: string[]): T {
        const handler: ProxyHandler<T> = {};
        for(const trap of ['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'set', 'defineProperty'] as const) {
            (handler as Record<string, unknown>)[trap] = (...args: unknown[]): unknown => {
                log.push(trap);
                // boundary cast: forwarding the trap's own argument list to its Reflect twin.
                return (Reflect[trap] as (...a: unknown[]) => unknown)(...args);
            };
        }
        return new Proxy(inner, handler);
    }

    function recordingToString(url: string, log: string[]): object {
        const input = {
            toString: () => {
                log.push('toString');
                return url;
            },
        };
        for(const key of ['url', 'method', 'headers', 'clone', 'bodyUsed']) {
            Object.defineProperty(input, key, {
                get: () => {
                    log.push(key);
                    return undefined;
                },
            });
        }
        return input;
    }

    it('Proxy-wrapped Request: no trap invoked by capture; result identical to unwrapped; captureError present', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const wrappedLog: string[] = [];
        const baselineLog: string[] = [];
        const wrapped = await outcome(target.fetch, f => f(recordingProxy(new Request(`${origin}/proxied`), wrappedLog)));
        const baseline = await outcome(realFetch, f => f(recordingProxy(new Request(`${origin}/proxied`), baselineLog)));
        expect(wrapped).toEqual(baseline);
        expect(wrappedLog).toEqual(baselineLog);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.url).toBe('<unreadable>');
        expect(entries[0]?.captureError).toContain('request-meta: input not a native Request or URL');
    });

    it('object with a recording toString: capture invokes nothing on it; result identical to unwrapped', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const wrappedLog: string[] = [];
        const baselineLog: string[] = [];
        const wrapped = await outcome(target.fetch, f => f(recordingToString(`${origin}/tostring`, wrappedLog)));
        const baseline = await outcome(realFetch, f => f(recordingToString(`${origin}/tostring`, baselineLog)));
        expect(wrapped).toEqual(baseline);
        expect(wrappedLog).toEqual(baselineLog);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.url).toBe('<unreadable>');
        expect(entries[0]?.captureError).toContain('request-meta: input not a native Request or URL');
    });
});

describe('fetch shim — inner throws synchronously on a streaming Request', () => {
    useShimEnv();

    it('the same error object propagates, inner runs once, and the clone branch is cancelled', async () => {
        const boom = new Error('sync boom');
        let innerCalls = 0;
        const target = makeTarget(() => {
            innerCalls += 1;
            throw boom;
        });
        teardown = installNetworkShim(target);

        // A retry that reads the original body completes with every byte.
        const retrySource = controlledSource(['a', 'b', 'c']);
        const retryReq = streamingRequest(`${origin}/retry`, retrySource.stream);
        let caught: unknown;
        try {
            await target.fetch(retryReq);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBe(boom);
        expect(innerCalls).toBe(1);
        expect(await retryReq.text()).toBe('abc');

        // The capture branch was cancelled: once the page cancels its own
        // branch, the tee cancels the underlying source (it waits for both).
        const cancelSource = controlledSource(['x']);
        const cancelReq = streamingRequest(`${origin}/cancel`, cancelSource.stream);
        try {
            await target.fetch(cancelReq);
        } catch (error) {
            expect(error).toBe(boom);
        }
        await cancelReq.body?.cancel();
        await cancelSource.cancelled;

        const entries = await waitForEntries(env, 2);
        expect(entries.every(e => e.error === 'Error: sync boom')).toBe(true);
    });
});

describe('fetch shim — bounded on every exit', () => {
    useShimEnv();

    it('response body over the cap whose reader cancel() never settles: entry still dispatched, truncated', async () => {
        // A real Response over an endless source. Cancelling OUR tee branch
        // returns a promise that stays pending until the page's branch is
        // cancelled too, so the capture must not wait on it.
        const endless = endlessSource('a'.repeat(16 * 1024));
        const response = new Response(endless.stream);
        const target = makeTarget(() => Promise.resolve(response));
        teardown = installNetworkShim(target);
        const res = await target.fetch('https://b.example/forever') as Response;
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.responseTruncated).toBe(true);
        expect(new TextEncoder().encode(entries[0]?.responseBody ?? '').length).toBe(MAX_BODY_BYTES);
        // Our branch was cancelled: the source is cancelled once the page cancels its own branch.
        await res.body?.cancel();
        await endless.cancelled;
    });

    it('binary request and response bodies: stored strings are at most MAX_BODY_BYTES UTF-8 bytes and flagged truncated', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const res = await target.fetch(new Request(`${origin}/binary`, { method: 'POST', body: new Uint8Array(BINARY_BYTES).fill(0xFF) })) as Response;
        const received = await res.arrayBuffer();
        expect(received.byteLength).toBe(BINARY_BYTES);
        const entries = await waitForEntries(env, 1);
        const entry = entries[0];
        expect(new TextEncoder().encode(entry?.requestBody ?? '').length).toBeLessThanOrEqual(MAX_BODY_BYTES);
        expect(entry?.requestTruncated).toBe(true);
        expect(new TextEncoder().encode(entry?.responseBody ?? '').length).toBeLessThanOrEqual(MAX_BODY_BYTES);
        expect(entry?.responseTruncated).toBe(true);
    });
});

describe('fetch shim — captureError never carries page text', () => {
    useShimEnv();

    function hostileError(): Error {
        const error = new Error(SECRET);
        error.name = SECRET;
        return error;
    }

    it('throwing init.headers getter, response headers getter and response clone: none runs, marker appears nowhere in the entry', async () => {
        // A real Response whose own `headers` getter and `clone` throw: capture
        // reads through the captured prototype natives, so neither runs.
        const response = new Response('real-body');
        let ownMemberCalls = 0;
        Object.defineProperty(response, 'headers', {
            get: (): never => {
                ownMemberCalls += 1;
                throw hostileError();
            },
        });
        Object.defineProperty(response, 'clone', {
            value: (): never => {
                ownMemberCalls += 1;
                throw hostileError();
            },
        });
        const target = makeTarget(() => Promise.resolve(response));
        teardown = installNetworkShim(target);
        const init = { method: 'POST' };
        Object.defineProperty(init, 'headers', {
            enumerable: true,
            get:        () => {
                throw hostileError();
            },
        });
        const out = await target.fetch(new Request(`${origin}/secret`, { method: 'POST', body: 'b' }), init);
        expect(out).toBe(response);
        const entries = await waitForEntries(env, 1);
        expect(serializedEntries(env)).not.toContain(SECRET);
        expect(ownMemberCalls).toBe(0);
        expect(entries[0]?.status).toBe(200);
        expect(entries[0]?.responseBody).toBe('real-body');
        expect(entries[0]?.captureError).toBe('request-meta: init.headers skipped (not an own data property)');
    });

    it('error with a null-prototype message: inner called once, same error, no new exception', async () => {
        const weird = new Error('x');
        Object.defineProperty(weird, 'message', { value: Object.create(null) as object });
        let calls = 0;
        const target = makeTarget(() => {
            calls += 1;
            return Promise.reject(weird);
        });
        teardown = installNetworkShim(target);
        const out = await settleAny(() => target.fetch('https://w.example/weird'));
        expect(out.err).toBe(weird);
        expect(calls).toBe(1);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.error).toBe('<non-error rejection>');
    });
});

describe('fetch shim — the clock is captured at install', () => {
    useShimEnv();
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('Date.now replaced by a throwing function after install: page result unchanged, inner called once', async () => {
        const response = new Response('ok');
        let calls = 0;
        const target = makeTarget(() => {
            calls += 1;
            return Promise.resolve(response);
        });
        teardown = installNetworkShim(target);
        const spy = jest.spyOn(Date, 'now').mockImplementation(() => {
            throw new Error('clock boom');
        });
        let out: { ok?: unknown, err?: unknown };
        try {
            out = await settleAny(() => target.fetch('https://c.example/clock'));
        } finally {
            spy.mockRestore();
        }
        expect(out.ok).toBe(response);
        expect(calls).toBe(1);
        const entries = await waitForEntries(env, 1);
        expect(typeof entries[0]?.durationMs).toBe('number');
    });
});

describe('fetch shim — the promise returned to the page', () => {
    useShimEnv();

    it('decorated promise (own .abort): the caller gets the very same object; entry says non-native promise', async () => {
        const decorated = Object.assign(Promise.resolve(textResponse('d')), { abort: (): undefined => undefined });
        const target = makeTarget(() => decorated);
        teardown = installNetworkShim(target);
        const out = target.fetch('https://p.example/decorated');
        expect(out).toBe(decorated);
        await out;
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.captureError).toBe('response: non-native promise');
        expect(entries[0]?.status).toBeUndefined();
    });

    it('thenable with a throwing then getter: the caller gets the same object and then is never read', async () => {
        let thenReads = 0;
        const thenable = {};
        // eslint-disable-next-line unicorn/no-thenable -- the test needs a thenable: it proves the shim never reads `.then` off the page's result
        Object.defineProperty(thenable, 'then', {
            get: () => {
                thenReads += 1;
                throw new Error('then getter');
            },
        });
        const target = makeTarget(() => thenable as Promise<unknown>);
        teardown = installNetworkShim(target);
        let out: unknown;
        expect(() => {
            out = target.fetch('https://p.example/thenable');
        }).not.toThrow();
        expect(out).toBe(thenable);
        expect(thenReads).toBe(0);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.captureError).toBe('response: non-native promise');
    });

    it('native promise rejection: the returned promise rejects with the original reason object', async () => {
        // Bun's test runner fails a test on any unhandled rejection, so the
        // "reported once as unhandled" half is asserted via identity of the
        // reason on the derived promise rather than an unhandledrejection hook.
        const reason = new Error('native reject');
        const target = makeTarget(() => Promise.reject(reason));
        teardown = installNetworkShim(target);
        const out = await settleAny(() => target.fetch('https://p.example/reject'));
        expect(out.err).toBe(reason);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.error).toBe('Error: native reject');
        expect(entries[0]?.captureError).toBeUndefined();
    });
});

describe('fetch shim — layering with page wrappers', () => {
    useShimEnv();

    /** The page's `target.fetch = (...a) => wrap(prev(...a))`, then a poll tick so our outer wrapper sits on it. */
    function addPageLayer(target: Target, wrap: (result: Promise<unknown>) => Promise<unknown> = r => r): void {
        const prev = target.fetch;
        target.fetch = (...args: unknown[]): Promise<unknown> => wrap(prev(...args));
        timers.tick();
    }

    it('three synchronous page layers with a tick between each: one complete entry per request, every layer runs', async () => {
        const target = makeTarget(() => Promise.resolve(textResponse('layered')), timers);
        teardown = installNetworkShim(target);
        const layerCalls = [0, 0, 0];
        for(let i = 0; i < 3; i++) {
            addPageLayer(target, (result) => {
                layerCalls[i] = (layerCalls[i] ?? 0) + 1;
                return result;
            });
        }
        await target.fetch('https://l.example/one');
        await target.fetch('https://l.example/two');
        await waitForEntries(env, 2);
        await drainMicrotasks();
        const entries = readEntries(env);
        expect(entries.map(e => e.url).toSorted((a, b) => a.localeCompare(b))).toEqual(['https://l.example/one', 'https://l.example/two']);
        expect(layerCalls).toEqual([2, 2, 2]);
        for(const entry of entries) {
            expect(entry.status).toBe(200);
            expect(entry.responseBody).toBe('layered');
            expect(entry.captureError).toBeUndefined();
        }
    });

    it('zone-style layer returning a Promise subclass: the caller gets that object; ONE complete entry from the inner wrapper', async () => {
        class FakeZonePromise<T> extends Promise<T> {}
        let zoneResult: Promise<unknown> | undefined;
        const target = makeTarget(realFetch, timers);
        teardown = installNetworkShim(target);
        addPageLayer(target, (result) => {
            // Adopts the native promise; the object handed back is NOT a plain Promise.
            zoneResult = new FakeZonePromise<unknown>((resolve) => {
                resolve(result);
            });
            return zoneResult;
        });

        const out = target.fetch(new Request(`${origin}/zone`, { method: 'POST', body: 'zone-body', headers: { 'content-type': 'text/plain' } }));
        expect<unknown>(out).toBe(zoneResult);
        const { status, echo } = await readEcho(await out);
        expect(status).toBe(200);
        expect(echo.body).toBe('zone-body');
        await waitForEntries(env, 1);
        await drainMicrotasks();
        const entries = readEntries(env);
        expect(entries).toHaveLength(1);
        const entry = entries[0];
        expect(entry?.url).toBe(`${origin}/zone`);
        expect(entry?.method).toBe('POST');
        expect(entry?.status).toBe(200);
        expect(entry?.requestBody).toBe('zone-body');
        expect((JSON.parse(entry?.responseBody ?? '{}') as Echo).body).toBe('zone-body');
        expect(entry?.captureError).toBeUndefined();
    });

    it('outer wrapper discards cleanly: a streaming POST reaches the server whole, and the outer clone branch is cancelled', async () => {
        // Server leg: outer -> page layer -> inner -> real fetch.
        const target = makeTarget(realFetch, timers);
        teardown = installNetworkShim(target);
        addPageLayer(target);
        const sent = controlledSource(['p', 'q', 'r']);
        const { echo } = await readEcho(await target.fetch(streamingRequest(`${origin}/stream`, sent.stream)));
        expect(echo.body).toBe('pqr');
        await waitForEntries(env, 1);

        // Cancellation leg: the bottom fetch never reads the body, the inner
        // capture stops at the byte cap, and the page then cancels its own
        // branch. The endless source is cancelled only once EVERY tee branch
        // is, so this resolves only if the outer wrapper cancelled its clone.
        const stubTarget = makeTarget(() => Promise.resolve(textResponse('stub')), timers);
        const stubTeardown = installNetworkShim(stubTarget);
        try {
            addPageLayer(stubTarget);
            const endless = endlessSource('z'.repeat(16 * 1024));
            const req = streamingRequest(`${origin}/endless`, endless.stream);
            await stubTarget.fetch(req);
            await waitForEntries(env, 2);
            await req.body?.cancel();
            await endless.cancelled;
        } finally {
            stubTeardown();
        }
        await drainMicrotasks();
        const entries = readEntries(env);
        expect(entries).toHaveLength(2);
        expect(entries[0]?.requestBody).toBe('pqr');
        expect(entries[0]?.status).toBe(200);
        expect(entries[1]?.requestTruncated).toBe(true);
        expect(entries[1]?.responseBody).toBe('stub');
    });

    it('no inner wrapper reached and a decorated promise: one entry carrying response: non-native promise', async () => {
        const pristine: FetchFn = input => Promise.resolve(textResponse(String(input)));
        const target = makeTarget(pristine, timers);
        teardown = installNetworkShim(target);
        let decorated: Promise<unknown> | undefined;
        target.fetch = (...args: unknown[]): Promise<unknown> => {
            decorated = Object.assign(pristine(...args), { abort: (): undefined => undefined });
            return decorated;
        };
        timers.tick();
        const out = target.fetch('https://n.example/pristine');
        expect<unknown>(out).toBe(decorated);
        await out;
        await waitForEntries(env, 1);
        await drainMicrotasks();
        const entries = readEntries(env);
        expect(entries).toHaveLength(1);
        expect(entries[0]?.captureError).toBe('response: non-native promise');
        expect(entries[0]?.status).toBeUndefined();
    });

    it('inner throws synchronously through a page layer: same error, both clone branches cancelled, next call captured once', async () => {
        const boom = new Error('layered boom');
        let throwNext = true;
        const target = makeTarget(() => {
            if(throwNext) {
                throw boom;
            }
            return Promise.resolve(textResponse('after'));
        }, timers);
        teardown = installNetworkShim(target);
        addPageLayer(target);

        const source = controlledSource(['x']);
        const req = streamingRequest(`${origin}/throws`, source.stream);
        let caught: unknown;
        try {
            await target.fetch(req);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBe(boom);
        // Resolves only if both our clone branches (inner and outer) were cancelled.
        await req.body?.cancel();
        await source.cancelled;
        await waitForEntries(env, 1);

        throwNext = false;
        await target.fetch('https://t.example/after');
        await waitForEntries(env, 2);
        await drainMicrotasks();
        const entries = readEntries(env);
        expect(entries).toHaveLength(2);
        expect(entries[0]?.error).toBe('Error: layered boom');
        expect(entries[1]?.url).toBe('https://t.example/after');
        expect(entries[1]?.responseBody).toBe('after');
        expect(entries[1]?.captureError).toBeUndefined();
    });

    it('page restores an earlier wrapper of ours: the poll creates no new wrapper', () => {
        const target = makeTarget(realFetch, timers);
        teardown = installNetworkShim(target);
        const first = target.fetch;
        target.fetch = (...args: unknown[]): Promise<unknown> => first(...args);
        timers.tick();
        expect(target.fetch).not.toBe(first);
        target.fetch = first;
        timers.tick();
        expect(target.fetch).toBe(first);
    });

    it('a target that swallows writes for values A, B, A: exactly two write attempts', () => {
        let fetchWrites = 0;
        let swallow = false;
        const backing = makeTarget(realFetch, timers);
        const proxied = new Proxy(backing, {
            set: (t, key, value): boolean => {
                if(swallow && key === 'fetch') {
                    fetchWrites += 1;
                    return true;
                }
                return Reflect.set(t, key, value);
            },
        });
        teardown = installNetworkShim(proxied);
        swallow = true;
        const a: FetchFn = () => Promise.resolve(textResponse('a'));
        const b: FetchFn = () => Promise.resolve(textResponse('b'));
        for(const value of [a, b, a]) {
            Object.defineProperty(backing, 'fetch', { value, writable: true, configurable: true, enumerable: true });
            timers.tick();
        }
        expect(fetchWrites).toBe(2);
    });
});

describe('fetch shim — response members are read in independent stages', () => {
    useShimEnv();

    it('unobservable response headers lose neither status nor body; captureError names only response-headers', async () => {
        // The headers stage fails (its natives are missing); status and body are separate stages.
        const target = makeTarget(() => Promise.resolve(new Response('body-ok', { status: 201 })));
        Reflect.deleteProperty(target, 'Headers');
        teardown = installNetworkShim(target);
        await target.fetch('https://r.example/headers-unavailable');
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.status).toBe(201);
        expect(entries[0]?.responseBody).toBe('body-ok');
        expect(entries[0]?.responseHeaders).toBeUndefined();
        expect(entries[0]?.captureError).toBe('response-headers: natives unavailable');
    });
});

describe('fetch shim — dispatch failure and install fences', () => {
    useShimEnv();

    it('a postMessage that throws on the full entry but accepts the slim one: the slim entry arrives with captureError', async () => {
        const target = makeTarget(() => Promise.resolve(textResponse('full-body')));
        teardown = installNetworkShim(target);
        const accept = env.window.postMessage;
        env.window.postMessage = (data, targetOrigin, transfer) => {
            const entry = (data as { payload?: CapturedPayload }).payload?.entry as CapturedNetworkRequest | undefined;
            if(entry?.responseBody !== undefined) {
                throw new Error('DataCloneError');
            }
            accept(data, targetOrigin, transfer);
        };
        await target.fetch('https://d.example/slim');
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.responseBody).toBeUndefined();
        expect(entries[0]?.status).toBe(200);
        expect(entries[0]?.captureError).toBe('dispatch: threw');
    });

    it('install on a target whose fetch is non-configurable: no throw, no-op teardown, fetch untouched', () => {
        const target = makeTarget(realFetch);
        Object.defineProperty(target, 'fetch', { value: realFetch, writable: true, configurable: false, enumerable: true });
        let noopTeardown: (() => void) | undefined;
        expect(() => {
            noopTeardown = installNetworkShim(target);
        }).not.toThrow();
        expect(target.fetch).toBe(realFetch);
        noopTeardown?.();
        expect(target.fetch).toBe(realFetch);
    });
});

// ─── second-review fixes ─────────────────────────────────────────────────────

/** A plain stub `fetch` that never touches its arguments and resolves to a fresh real Response. */
function okInner(body = 'ok'): FetchFn {
    return () => Promise.resolve(new Response(body));
}

/** A recording Proxy over `inner` that logs every trap as `trap` or `trap:key` (and forwards it). */
function trapLog<T extends object>(inner: T, log: string[]): T {
    const handler: ProxyHandler<T> = {};
    for(const trap of ['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'set', 'defineProperty', 'apply'] as const) {
        (handler as Record<string, unknown>)[trap] = (...args: unknown[]): unknown => {
            const key = args[1];
            log.push(typeof key === 'string' ? `${trap}:${key}` : trap);
            // boundary cast: forwarding the trap's own argument list to its Reflect twin.
            return (Reflect[trap] as (...a: unknown[]) => unknown)(...args);
        };
    }
    return new Proxy(inner, handler);
}

/** Replace `proto[key]` with `value` for the duration of `run` (restored in `finally`). */
function withPatched<T>(proto: object, key: string, value: unknown, run: () => T): T {
    const saved = Object.getOwnPropertyDescriptor(proto, key);
    // `{ value }` alone keeps the other attributes (some natives are non-configurable but writable).
    Object.defineProperty(proto, key, { value });
    try {
        return run();
    } finally {
        if(saved !== undefined) {
            Object.defineProperty(proto, key, saved);
        }
    }
}

function returnsReceiver(this: unknown): unknown {
    return this;
}

function throwsPatched(): never {
    throw new Error('patched prototype method');
}

describe('fetch shim — effective content type for redaction', () => {
    useShimEnv();

    it('init.body replaces a text/plain Request body: the URLSearchParams body kind decides, and the password is redacted', async () => {
        const target = makeTarget(realFetch);
        teardown = installNetworkShim(target);
        const req = new Request(`${origin}/ct`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
        const res = await target.fetch(req, { headers: { 'x-other': '1' }, body: new URLSearchParams({ password: SECRET }) });
        const { echo } = await readEcho(res);
        expect(echo.headers['content-type']).toStartWith('application/x-www-form-urlencoded');
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.requestBody).toBe('password=%3Credacted%3E');
        // (The echo server's JSON response repeats the body; JSON responses are not redacted, so only the request side is checked.)
        expect(echo.body).toBe(`password=${SECRET}`);
    });

    it('a record content type padded with HTTP whitespace is trimmed, stored trimmed, and still redacts', async () => {
        const target = makeTarget(okInner());
        teardown = installNetworkShim(target);
        await target.fetch('https://w.example/pad', {
            method:  'POST',
            headers: { 'content-type': ' \tapplication/x-www-form-urlencoded \r\n' },
            body:    `password=${SECRET}&keep=1`,
        });
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.requestHeaders?.['content-type']).toBe('application/x-www-form-urlencoded');
        expect(entries[0]?.requestBody).toBe('password=%3Credacted%3E&keep=1');
    });

    it('replacement headers that cannot be read make the type unknown: never the Request\'s old type', async () => {
        const target = makeTarget(okInner());
        teardown = installNetworkShim(target);
        const init = { body: `password=${SECRET}` };
        Object.defineProperty(init, 'headers', { enumerable: true, get: () => ({ 'content-type': 'text/plain' }) });
        await target.fetch(new Request('https://u.example/unknown', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'old' }), init);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.requestBody).toBe('password=%3Credacted%3E');
        expect(serializedEntries(env)).not.toContain(SECRET);
    });

    it('a string init.body with no content type is text/plain (as Fetch derives it) and stored verbatim', async () => {
        // Fetch extracts a string body with `text/plain;charset=UTF-8` (Safari
        // does; Bun's own fetch omits it, so this uses a stub).
        const target = makeTarget(okInner());
        teardown = installNetworkShim(target);
        await target.fetch('https://p.example/plain', { method: 'POST', body: 'user=alice&token=visible' });
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.requestBody).toBe('user=alice&token=visible');
    });

    it('a response whose headers cannot be observed has its form-looking body redacted', async () => {
        const body = new TextEncoder().encode(`access_token=${SECRET}&x=1`);
        const target = makeTarget(() => Promise.resolve(new Response(body)));
        Reflect.deleteProperty(target, 'Headers');
        teardown = installNetworkShim(target);
        await target.fetch('https://r.example/form');
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.responseBody).toBe('access_token=%3Credacted%3E&x=1');
        expect(entries[0]?.status).toBe(200);
        expect(entries[0]?.captureError).toBe('response-headers: natives unavailable');
    });
});

describe('fetch shim — responses are observed only through captured natives', () => {
    useShimEnv();

    it('a real Response with an own clone returning itself: the override is never called and the page still reads the body', async () => {
        let overrideCalls = 0;
        const target = makeTarget(() => {
            const res = new Response('page-body', { status: 203 });
            Object.defineProperty(res, 'clone', {
                value: () => {
                    overrideCalls += 1;
                    return res;
                },
            });
            return Promise.resolve(res);
        });
        teardown = installNetworkShim(target);
        const res = await target.fetch('https://c.example/self-clone') as Response;
        expect(await res.text()).toBe('page-body');
        expect(overrideCalls).toBe(0);
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.status).toBe(203);
        expect(entries[0]?.responseBody).toBe('page-body');
        expect(entries[0]?.captureError).toBeUndefined();
    });

    it('a non-Response result is handed back untouched and the entry says so', async () => {
        const log: string[] = [];
        const fake = trapLog({ status: 200, headers: new Headers(), body: null, clone: (): unknown => undefined }, log);
        const target = makeTarget(() => Promise.resolve(fake));
        teardown = installNetworkShim(target);
        expect(await target.fetch('https://n.example/fake')).toBe(fake);
        const entries = await waitForEntries(env, 1);
        // Only the Promise machinery's thenable probes (`Promise.resolve` in the
        // stub, and the derived promise re-assimilating its value — an accepted
        // limit) touch it; capture itself runs no trap.
        expect(log.filter(entry => entry !== 'get:then')).toEqual([]);
        expect(entries[0]?.status).toBeUndefined();
        expect(entries[0]?.captureError).toBe('response: not a native Response');
    });

    it('a response body already used on arrival is skipped with a fixed reason; status is kept', async () => {
        const target = makeTarget(async () => {
            const res = new Response('consumed');
            await res.text();
            return res;
        });
        teardown = installNetworkShim(target);
        await target.fetch('https://u.example/used');
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.status).toBe(200);
        expect(entries[0]?.responseBody).toBeUndefined();
        expect(entries[0]?.captureError).toBe('response-body: already used');
    });

    it('Response.prototype.clone replaced before install: the alias is detected and the page body is untouched', async () => {
        const target = makeTarget(okInner('aliased'));
        teardown = withPatched(Response.prototype, 'clone', returnsReceiver, () => installNetworkShim(target));
        const res = await target.fetch('https://a.example/response-alias') as Response;
        expect(await res.text()).toBe('aliased');
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.status).toBe(200);
        expect(entries[0]?.responseBody).toBeUndefined();
        expect(entries[0]?.captureError).toBe('response-body: clone unavailable');
    });

    it('Request.prototype.clone replaced before install: nothing reads or locks the original; a later POST reaches the server whole', async () => {
        let held: Request | undefined;
        const holder = makeTarget((input) => {
            held = input as Request;
            return Promise.resolve(new Response('held'));
        });
        const sender = makeTarget(realFetch);
        withPatched(Request.prototype, 'clone', returnsReceiver, () => {
            teardown = installNetworkShim(holder);
            const second = installNetworkShim(sender);
            const first = teardown;
            teardown = () => {
                second();
                first();
            };
        });
        await holder.fetch(new Request('https://h.example/held', { method: 'POST', body: 'held-body' }));
        await waitForEntries(env, 1);
        await drainMicrotasks();
        expect(held?.bodyUsed).toBe(false);
        expect(held?.body?.locked).toBe(false);
        expect(await held?.text()).toBe('held-body');

        const lateResponse = await sender.fetch(new Request(`${origin}/late`, { method: 'POST', body: 'late-body' }));
        const { echo } = await readEcho(lateResponse);
        expect(echo.body).toBe('late-body');
        const entries = await waitForEntries(env, 2);
        for(const entry of entries) {
            expect(entry.requestBody).toBeUndefined();
            expect(entry.captureError).toBe('request-body: clone unavailable');
        }
    });
});

describe('fetch shim — the request error text never runs page code', () => {
    useShimEnv();

    it('a reason with a recording toString or a message getter: neither is invoked; a fixed literal is stored', async () => {
        const log: string[] = [];
        const plain = { toString: (): string => {
            log.push('toString');
            return SECRET;
        } };
        const errorLike = Object.create(Error.prototype, {
            message: { get: (): string => {
                log.push('message');
                return SECRET;
            } },
        }) as object;
        let next: unknown = plain;
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the page may reject with any value; that is the point of this test
        const target = makeTarget(() => Promise.reject(next));
        teardown = installNetworkShim(target);
        const first = await settleAny(() => target.fetch('https://e.example/a'));
        expect(first.err).toBe(plain);
        next = errorLike;
        const second = await settleAny(() => target.fetch('https://e.example/b'));
        expect(second.err).toBe(errorLike);
        const entries = await waitForEntries(env, 2);
        expect(log).toEqual([]);
        expect(entries.map(e => e.error)).toEqual(['<non-error rejection>', '<non-error rejection>']);
        expect(serializedEntries(env)).not.toContain(SECRET);
    });

    it('a 10k-character message is capped at 256 characters; name comes from the prototype data property', async () => {
        const target = makeTarget(() => Promise.reject(new RangeError('m'.repeat(10_000))));
        teardown = installNetworkShim(target);
        await settleAny(() => target.fetch('https://e.example/long'));
        const entries = await waitForEntries(env, 1);
        expect(entries[0]?.error).toHaveLength(256);
        expect(entries[0]?.error).toStartWith('RangeError: mmm');
    });

    it('a string rejection is used directly; a native AbortError is described through captured natives', async () => {
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the page may reject with any value; that is the point of this test
        const target = makeTarget(() => Promise.reject('plain reason'));
        teardown = installNetworkShim(target);
        await settleAny(() => target.fetch('https://e.example/string'));
        const real = makeTarget(realFetch);
        const realTeardown = installNetworkShim(real);
        try {
            const ac = new AbortController();
            ac.abort();
            await settleAny(() => real.fetch(new Request(`${origin}/aborted`, { signal: ac.signal })));
        } finally {
            realTeardown();
        }
        const entries = await waitForEntries(env, 2);
        expect(entries.find(e => e.url.endsWith('/string'))?.error).toBe('plain reason');
        expect(entries.find(e => e.url.endsWith('/aborted'))?.error).toStartWith('AbortError: ');
    });
});

describe('fetch shim — final fail-open fence', () => {
    useShimEnv();

    it('Array.prototype.includes and String.prototype.toLowerCase throwing after install: page result identical, inner called once', async () => {
        const response = new Response('fenced');
        let calls = 0;
        const inner: FetchFn = () => {
            calls += 1;
            return Promise.resolve(response);
        };
        const target = makeTarget(inner);
        teardown = installNetworkShim(target);
        const args = ['https://f.example/x?token=1', { method: 'POST', headers: { 'X-A': '1' }, body: 'b' }] as const;
        const pending = withPatched(Array.prototype, 'includes', throwsPatched, () => withPatched(String.prototype, 'toLowerCase', throwsPatched, () => ({
            wrapped:  settleAny(() => target.fetch(...args)),
            baseline: settleAny(() => Reflect.apply(inner, undefined, [...args])),
        })));
        const wrapped = await pending.wrapped;
        const baseline = await pending.baseline;
        expect(wrapped).toEqual(baseline);
        expect(wrapped.ok).toBe(response);
        expect(calls).toBe(2);
    });
});

describe('fetch shim — no silent header or method misreports', () => {
    useShimEnv();

    it('a Map as init.headers is skipped (never iterated) and makes the body type unknown', async () => {
        const log: string[] = [];
        const headers = trapLog(new Map([['content-type', 'text/plain']]), log);
        const target = makeTarget(okInner());
        teardown = installNetworkShim(target);
        await target.fetch('https://m.example/map', { method: 'POST', headers, body: `password=${SECRET}` });
        const entries = await waitForEntries(env, 1);
        // Descriptor and prototype reads only (the `Symbol.iterator` probe): no get, no call, no iteration.
        expect(log.every(entry => entry.startsWith('getOwnPropertyDescriptor') || entry === 'getPrototypeOf')).toBe(true);
        expect(entries[0]?.requestHeaders).toBeUndefined();
        expect(entries[0]?.requestBody).toBe('password=%3Credacted%3E');
        expect(entries[0]?.captureError).toBe('request-headers: unsupported value skipped');
    });

    it('a record with more than 256 header keys is truncated and says so', async () => {
        const headers: Record<string, string> = {};
        for(let i = 0; i < 300; i++) {
            headers[`x-h${i}`] = String(i);
        }
        const target = makeTarget(okInner());
        teardown = installNetworkShim(target);
        await target.fetch('https://m.example/many', { headers });
        const entries = await waitForEntries(env, 1);
        expect(Object.keys(entries[0]?.requestHeaders ?? {})).toHaveLength(256);
        expect(entries[0]?.captureError).toBe('request-headers: unsupported value skipped');
    });

    it('init.method present but skipped (accessor, inherited, unsupported value): method is <unknown>', async () => {
        const accessor = {};
        Object.defineProperty(accessor, 'method', { enumerable: true, get: () => 'PUT' });
        const inherited = Object.create({ method: 'PUT' }) as object;
        const objectValue = { method: { toString: () => 'PUT' } };
        const target = makeTarget(okInner());
        teardown = installNetworkShim(target);
        await target.fetch('https://m.example/accessor', accessor);
        await target.fetch('https://m.example/inherited', inherited);
        await target.fetch('https://m.example/object', objectValue);
        await target.fetch(new Request('https://m.example/request', { method: 'PUT' }), inherited);
        await target.fetch('https://m.example/none', {});
        const entries = await waitForEntries(env, 5);
        const methodOf = (path: string): string | undefined => entries.find(e => e.url.endsWith(path))?.method;
        expect(methodOf('/accessor')).toBe('<unknown>');
        expect(methodOf('/inherited')).toBe('<unknown>');
        expect(methodOf('/object')).toBe('<unknown>');
        expect(methodOf('/request')).toBe('<unknown>');
        expect(methodOf('/none')).toBe('GET');
    });
});
