/**
 * Dedicated Web Worker that runs the `read_console_messages` regex compile +
 * match off the background page's main thread.
 *
 * ## Why a worker?
 *
 * A same-thread `setTimeout` cannot interrupt a synchronous `RegExp.test()`
 * call — JavaScript regexes have no execution timeout, so a catastrophic-
 * backtracking pattern (`(a+)+$` against a long string) wedges the thread that
 * runs it until the engine's own heuristic limit (if any) fires. The only
 * portable way to bound that work is to run it on a *separate* thread and
 * `worker.terminate()` it if it overruns — terminating a Worker forcibly kills
 * the runaway match. The handler (`drains/handlers.ts`) owns the watchdog; this
 * file is just the worker body that does the actual matching.
 *
 * ## Protocol
 *
 * The handler posts a {@link RegexMatchRequest} (`{ id, pattern, candidates }`).
 * The `id` is a per-request correlation token: because the background page
 * reuses ONE long-lived worker across concurrent `read_console_messages`
 * calls, every reply must echo the request's `id` so the handler can route it
 * back to the right pending promise (two concurrent matches must not
 * cross-resolve). This worker replies with exactly one
 * {@link RegexMatchResponse}, carrying that same `id`:
 *
 *   - `{ id, ok: true, indices }` — the pattern compiled and matched; `indices`
 *     lists the positions in `candidates` whose string matched.
 *   - `{ id, ok: false, error }` — the pattern failed to compile (`new RegExp`
 *     threw). `error` carries the engine's message so the handler can surface
 *     the existing "pattern is not a valid regex" InvalidParamsError path.
 *
 * A *runaway match* produces no reply at all: the worker is busy inside
 * `re.test()` and never reaches `postMessage`. The handler distinguishes that
 * from a compile error purely by its watchdog timeout — there is no in-band
 * "timed out" message because the worker cannot send one while wedged. On
 * timeout the handler `terminate()`s this worker (the only way to kill a
 * wedged match), so a never-echoed `id` is simply dropped with the worker.
 *
 * ## Bundling
 *
 * Built by `tools/build-extension.ts` as a standalone IIFE → `regex-worker.js`
 * in the extension Resources. It is spawned by the **background page** via
 * `new Worker(runtime.getURL('regex-worker.js'))`, with `getURL` called as a
 * method of `runtime`: Safari's API methods lose their `this` when detached
 * and a detached `getURL` returns a wrong URL (a 404, so the worker fires
 * `error`). A worker the background page loads from its own extension-origin
 * URL is permitted by the default MV3 extension CSP (`worker-src 'self'`
 * inherits from `script-src 'self'`).
 *
 * This module is intentionally self-contained: it declares the narrow slice of
 * the worker global (`onmessage` / `postMessage`) it uses rather than pulling
 * in the DOM/WebWorker lib, keeping `tsconfig`'s `types: ["bun"]` untouched.
 */

/** Request posted from the handler to the worker. */
interface RegexMatchRequest {
    /**
     * Per-request correlation token. Echoed verbatim in the reply so the
     * handler can route the response back to the matching pending promise
     * when several `read_console_messages` calls share this one worker.
     */
    id:         number
    /** The model-supplied JS regex source string. */
    pattern:    string
    /** The `args.map(String).join(' ')` text of each drained console entry. */
    candidates: readonly string[]
}

/**
 * Reply posted from the worker back to the handler. Carries the request's
 * {@link RegexMatchRequest.id} so the handler can correlate concurrent
 * matches sharing the singleton worker.
 */
export type RegexMatchResponse
    = | { id: number, ok: true,  indices: number[] }
      | { id: number, ok: false, error: string };

/**
 * Narrow slice of the `DedicatedWorkerGlobalScope` we touch. Declared locally
 * so we don't need the WebWorker lib in `tsconfig` (which only pulls `bun`).
 */
interface WorkerScope {
    addEventListener: (type: 'message', handler: (ev: { data?: unknown }) => void) => void
    postMessage:      (message: RegexMatchResponse) => void
}

/**
 * Compile `pattern` and return the indices of `candidates` that match. Throws
 * (propagated as an `ok:false` reply) only on compile failure; a runaway match
 * never returns — that is the handler's watchdog's job to terminate.
 */
function runMatch(req: RegexMatchRequest): RegexMatchResponse {
    let re: RegExp;
    try {
        re = new RegExp(req.pattern);
    } catch (err) {
        return { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const indices: number[] = [];
    for(let i = 0; i < req.candidates.length; i += 1) {
        // candidates[i] is always a string (the handler builds it via
        // `args.map(String).join(' ')`); the `?? ''` keeps
        // noUncheckedIndexedAccess happy without changing behaviour.
        if(re.test(req.candidates[i] ?? '')) {
            indices.push(i);
        }
    }
    return { id: req.id, ok: true, indices };
}

/** Type guard for the inbound message payload. */
function isRegexMatchRequest(value: unknown): value is RegexMatchRequest {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const v = value as Partial<RegexMatchRequest>;
    return typeof v.id === 'number' && typeof v.pattern === 'string' && Array.isArray(v.candidates);
}

/**
 * Wire the worker scope's `onmessage` to {@link runMatch}. Exported and called
 * with the live scope at module load so the body is unit-testable with a fake
 * scope (no real Worker needed in Bun).
 */
export function installRegexWorker(scope: WorkerScope): void {
    scope.addEventListener('message', (ev: { data?: unknown }): void => {
        if(!isRegexMatchRequest(ev.data)) {
            // A malformed request carries no usable correlation id. Echo the
            // numeric `id` if one was at least present (best-effort routing),
            // otherwise fall back to a -1 sentinel the handler treats as
            // "unroutable" (no pending entry will match -1).
            const maybeId = (ev.data as { id?: unknown } | undefined)?.id;
            const id = typeof maybeId === 'number' ? maybeId : -1;
            scope.postMessage({ id, ok: false, error: 'malformed regex-worker request' });
            return;
        }
        scope.postMessage(runMatch(ev.data));
    });
}

// Install against the real worker global when bundled and run as a worker.
// `self` is the DedicatedWorkerGlobalScope at runtime; guarded so importing
// this module in a non-worker context (tests) is a harmless no-op.
const workerSelf = (globalThis as { self?: unknown }).self;
if(workerSelf !== undefined && workerSelf === globalThis) {
    installRegexWorker(globalThis);
}
