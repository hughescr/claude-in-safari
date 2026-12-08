/**
 * Tool handlers for the `ext-drains` module: `read_console_messages`,
 * `read_network_requests`.
 *
 * Both handlers drain a per-tab capture buffer maintained by `ext-bg`. The
 * `ext-bg` composition root constructs a `BufferStore` (from
 * `extension/background/buffers.ts`), wires `runtime.onMessage` to push into
 * it, and passes a {@link DrainSource} adapter into the production registry
 * so these handlers can read it back without an upward dependency on
 * `ext-bg`.
 *
 * Filtering rules (mirroring the upstream snapshot):
 *   - `read_console_messages.pattern` is a JS regex (string) matched against
 *     the joined `args.map(String).join(' ')` of each entry.
 *   - `read_console_messages.onlyErrors` short-circuits to entries with
 *     `level === 'error'`.
 *   - `read_network_requests.urlPattern` is a substring (NOT regex) matched
 *     against `entry.url`.
 *   - `limit` defaults to 100 for `read_console_messages` and 250 for
 *     `read_network_requests` (L-06: bumped from 100 to outpace ad-heavy
 *     sites where the original default saturated on tracker noise alone).
 *   - `clear=true` discards all matching entries from the underlying buffer
 *     after the snapshot is returned.
 *
 * The handlers are intentionally non-throwing for empty / non-existent tabs:
 * an unattributed tab simply yields `messages: []` — that's the same shape
 * Chrome's connector returns when no logs exist.
 */

import { InvalidParamsError, NotSupportedError, PermissionDeniedError } from '../../errors';
import { isObject } from '../../utils';

/**
 * Captured console entry — narrow shape matching `CapturedConsoleMessage`
 * from `ext-shims`. We re-declare locally so this module doesn't need an
 * upward dependency on `ext-shims`; the wire shape is fixed by P5 and changes
 * to it would touch both files anyway.
 */
export interface DrainConsoleEntry {
    t:      number
    level:  string
    args:   unknown[]
    url?:   string
    stack?: string
}

/**
 * Captured network entry — same compact mirror of `CapturedNetworkRequest`.
 *
 * `requestTruncated` mirrors `responseTruncated` (review pass #13 fix #3).
 * Both flag whether the corresponding body string was cut to fit
 * MAX_BODY_BYTES; readers can distinguish a body that legitimately ends at
 * the cap from one that overflowed.
 *
 * `captureError` (`<stage>: <reason>` from a fixed vocabulary that never
 * carries page text, `; `-joined, at most 256 characters) is set when the
 * shim skipped or failed an observation of the request; it is distinct
 * from `error` (the request's own failure). It is request-side/diagnostic and
 * is therefore kept by every `details` projection.
 */
export interface DrainNetworkEntry {
    t:                  number
    durationMs?:        number
    type:               string
    method:             string
    url:                string
    requestHeaders?:    Record<string, string>
    requestBody?:       string | null
    requestTruncated?:  boolean
    status?:            number
    responseHeaders?:   Record<string, string>
    responseBody?:      string
    responseTruncated?: boolean
    error?:             string
    captureError?:      string
}

/**
 * Adapter the composition root supplies. Each method drains the underlying
 * `BufferStore` and (when `clear=true`) removes the returned entries.
 */
export interface DrainSource {
    drainConsole: (tabId: number, options: { clear?: boolean }) => DrainConsoleEntry[]
    drainNetwork: (tabId: number, options: { clear?: boolean }) => DrainNetworkEntry[]
}

/** Default per-call limit for `read_console_messages`. */
const DEFAULT_CONSOLE_LIMIT = 100;

/**
 * L-06: raised from 100 to 250 for the **network** path only. Ad-heavy sites
 * (search results, news, social feeds) generate dozens of analytics/tracker
 * requests per page-load alongside the actual API calls the model is trying to
 * debug. The original 100-limit default frequently saturated before any
 * meaningful payload reached the caller. 250 is generous enough to clear the
 * typical ad-tech noise floor without inviting unbounded envelope sizes;
 * combined with the new `excludeHosts` parameter callers can dial
 * signal-to-noise themselves.
 *
 * Console drain (`read_console_messages`) is unchanged at 100 — console
 * volume on typical pages is closer to 5-20 lines per page-load, not the
 * hundreds of network entries that motivated the network bump.
 */
const DEFAULT_NETWORK_LIMIT = 250;

/**
 * ReDoS defense for the model-supplied `read_console_messages.pattern`.
 *
 * **The problem.** JS regexes have no execution timeout. A catastrophic-
 * backtracking pattern (`(a+)+$` is 8 chars and exponential) run against a
 * long string wedges the thread inside `RegExp.test()` until the engine's own
 * heuristic limit (if any) fires. A same-thread `setTimeout` is useless here:
 * the timer callback can't run while the synchronous `re.test()` is still on
 * the stack. The previous "common-case length cap" was honest that it was not
 * a real defense — small patterns backtrack just as badly — so it is gone.
 *
 * **The defense.** The compile + match run in a dedicated Web Worker (see
 * `extension/shims/regex-worker/`). The background page is a non-persistent
 * background *page* (not an MV3 service worker — Safari 26's SW lifecycle is
 * broken), so it CAN construct `new Worker(...)`. The {@link ConsoleMatcher}
 * seam guards each call with a {@link MATCH_TIMEOUT_MS} watchdog: on overrun it
 * `worker.terminate()`s the wedged thread (the only thing that forcibly kills a
 * runaway match), recreates the worker for next use, and rejects with an
 * InvalidParamsError telling the model to simplify the pattern. A malformed
 * regex still surfaces as the existing "pattern is not a valid regex" error.
 *
 * **One worker, serialized requests.** The singleton worker is shared across
 * concurrent `read_console_messages` calls, but the host SERIALIZES them: a FIFO
 * queue feeds the worker ONE request at a time (see {@link makePendingRegistry}).
 * A request's watchdog clock starts when it is POSTED (becomes the in-flight
 * head), NOT when it is enqueued — so a benign request queued behind a slow or
 * catastrophic sibling can never false-timeout before it has even started
 * running. Each request still carries a unique id the worker echoes; a SINGLE
 * `message` + `error` handler attached at worker-creation routes the reply by id
 * (harmless and robust given only one is ever in flight). On a timeout (or a
 * worker `error`) ONLY the in-flight head is rejected — with its OWN pattern in
 * the error — the worker is terminated and respawned lazily, and the next queued
 * request runs on the fresh worker. Benign siblings therefore still complete; a
 * catastrophic head is rejected alone.
 *
 * **No same-thread fallback.** If no Worker can be constructed, the production
 * matcher rejects with {@link workerUnavailableError} ({@link NotSupportedError})
 * rather than matching unbounded on-thread — an on-thread match has no timeout
 * and would reintroduce the ReDoS hang the worker exists to prevent.
 *
 * The matcher is an injectable dependency of
 * {@link buildReadConsoleMessagesHandler} so the timeout/compile-error logic is
 * unit-testable with a fake matcher — no real extension Worker is spawned in
 * Bun.
 */

/** Watchdog window for a single worker-backed pattern match (milliseconds). */
const MATCH_TIMEOUT_MS = 250;

// ─────────────────── read_console_messages ───────────────────

/**
 * Pluggable pattern matcher. Given a regex source and the joined-arg strings of
 * each drained entry, resolves with the indices of `candidates` that match.
 *
 * Contract:
 *   - rejects with `InvalidParamsError` (message containing "not a valid
 *     regex") when `pattern` fails to compile — genuinely malformed input;
 *   - rejects with `InvalidParamsError` (message containing "timed out") when
 *     the match overruns the watchdog — catastrophic backtracking, a
 *     valid-but-pathological pattern the caller should simplify;
 *   - rejects with `NotSupportedError` (`requires: regex_worker`, the
 *     production matcher only) when the off-thread regex Worker is unavailable —
 *     either it could not be constructed in this runtime
 *     ({@link workerUnavailableError}) OR it errored at runtime mid-match
 *     ({@link workerErroredError}). Both are the documented `regex_worker`
 *     degradation: the pattern was fine, the capability to run it was not, so it
 *     is NEVER an `invalid_params`;
 *   - otherwise resolves with the matching indices.
 *
 * Production wires {@link makeWorkerConsoleMatcher}; tests inject a fake.
 */
export type ConsoleMatcher = (pattern: string, candidates: readonly string[]) => Promise<number[]>;

/**
 * Live lookup of a tab's CURRENT URL, used to detect tabs parked on a
 * privileged URL where content scripts can't attach (so no console entries are
 * ever buffered). Production wires it from `browser.tabs.get(tabId).url`; tests
 * inject a fake.
 *
 * Resolves with the URL string, or `undefined` when the tab is gone / unknown
 * or carries no URL — the handler treats `undefined` as "not privileged" and
 * falls through to the normal (possibly-empty) drain rather than throwing.
 */
export type TabUrlLookup = (tabId: number) => Promise<string | undefined>;

/**
 * Schemes that host privileged pages where the content script — and therefore
 * the console-capture shim — cannot attach. A tab parked on one of these never
 * buffers console entries, so `read_console_messages` reports a
 * `permission_denied` rather than a silently-empty result that the model would
 * misread as "the page logged nothing".
 *
 * Covers the Safari-specific extension-page scheme, the cross-browser
 * internal schemes, plus the non-scriptable pseudo-schemes `data:`, `blob:`,
 * and `view-source:` (content scripts cannot attach to any of these either).
 * Matching is scheme-prefix based (case-insensitive); the `about:` family
 * includes `about:blank`, which legitimately attaches no useful capture surface
 * either.
 *
 * The canonical non-scriptable scheme set is mirrored in
 * `src/extension/background/inject-page-world.ts` (the `isHttpUrl` allowlist,
 * which positively permits only http/https). These two definitions express the
 * SAME set from opposite sides — a negative denylist here, a positive allowlist
 * there — and must be kept in sync. This is the same dual-definition convention
 * the project uses for the wire-protocol envelope (TS + Swift). Do NOT collapse
 * them into one shared helper: the call sites have opposite default semantics
 * (default-permit here vs. default-deny there).
 */
const PRIVILEGED_URL_SCHEMES = [
    'safari-web-extension://',
    'about:',
    'safari-extension://',
    'chrome://',
    'edge://',
    'devtools://',
    'data:',
    'blob:',
    'view-source:',
] as const;

/** True when `url` is on a privileged scheme where content scripts can't attach. */
function isPrivilegedUrl(url: string): boolean {
    const lowered = url.toLowerCase();
    return PRIVILEGED_URL_SCHEMES.some(scheme => lowered.startsWith(scheme));
}

/**
 * Probe the tab's current URL and throw {@link PermissionDeniedError} when it is
 * privileged. A `undefined` lookup or a rejected `tabs.get` (tab closed /
 * unknown) is swallowed — only a positively-identified privileged URL trips the
 * error; everything else falls through to the normal drain path.
 *
 * This is ONLY called once the caller has confirmed the tab's raw console buffer
 * is empty: a privileged URL is the *explanation* for an empty buffer, not a
 * reason to hide already-captured logs. A tab that logged on a normal page and
 * then navigated to e.g. `about:blank` still has its buffered entries returned —
 * `permission_denied` applies only when there is genuinely nothing to return.
 */
async function assertNotPrivileged(tabId: number, lookup: TabUrlLookup): Promise<void> {
    let url: string | undefined;
    try {
        url = await lookup(tabId);
    } catch{
        // Tab closed / unknown / lookup unavailable — not a privileged-URL
        // signal. Fall through to the normal (possibly-empty) path.
        return;
    }
    if(url !== undefined && isPrivilegedUrl(url)) {
        throw new PermissionDeniedError(
            `read_console_messages: tab ${tabId.toString()} is on a privileged URL where content scripts cannot attach`,
            { tabId, url }
        );
    }
}

/**
 * Reply shape from `regex-worker.js`. Mirrors `RegexMatchResponse` in
 * `extension/shims/regex-worker/`. Re-declared locally because `ext-drains`
 * may not import from `ext-shims` (boundary policy) and the worker is spawned
 * by URL, not by a TS import — the only coupling is this wire shape.
 *
 * `id` is the per-request correlation token: the singleton worker is shared
 * across concurrent `read_console_messages` calls, so each reply echoes the
 * request id and the matcher routes it back to the matching pending promise.
 */
type RegexWorkerReply
    = | { id: number, ok: true,  indices: number[] }
      | { id: number, ok: false, error: string };

/**
 * Narrow slice of a Web Worker we drive. Avoids pulling in the WebWorker lib.
 *
 * Note there is intentionally NO `removeEventListener`: the matcher attaches
 * exactly one `message` and one `error` handler at worker-creation time (not
 * per request) and routes replies by id, so it never needs to detach. A
 * terminated worker is simply dropped and GC'd along with its handlers.
 *
 * Exported (with {@link WorkerFactory} and {@link makeWorkerConsoleMatcher}) so
 * the unit tests can drive a fake worker through the real matcher — exercising
 * the per-request correlation, the timeout/recreate path, and the
 * listener-attach-once guarantee without spawning a real extension Worker.
 */
export interface WorkerLike {
    postMessage:      (message: { id: number, pattern: string, candidates: readonly string[] }) => void
    terminate:        () => void
    addEventListener: (type: 'message' | 'error', handler: (ev: { data?: unknown }) => void) => void
}

/** Factory that spawns a fresh `regex-worker.js` Worker, or `undefined` if unavailable. */
export type WorkerFactory = () => WorkerLike | undefined;

/**
 * Resolve `runtime.getURL('regex-worker.js')` from whichever extension global
 * is present, then construct a Worker over it. Returns `undefined` when neither
 * `runtime.getURL` nor the `Worker` constructor is available (e.g. a test or a
 * page context) — the caller falls back to a same-thread match.
 */
function spawnRegexWorker(): WorkerLike | undefined {
    const root = globalThis as Record<string, unknown>;
    const WorkerCtor = root.Worker as (new (url: string) => WorkerLike) | undefined;
    if(typeof WorkerCtor !== 'function') {
        return undefined;
    }
    for(const key of ['browser', 'chrome'] as const) {
        const host = root[key] as { runtime?: { getURL?: (path: string) => string } } | undefined;
        const getURL = host?.runtime?.getURL;
        if(typeof getURL === 'function') {
            try {
                return new WorkerCtor(getURL('regex-worker.js'));
            } catch{
                return undefined;
            }
        }
    }
    return undefined;
}

/**
 * Build the typed error thrown when no Worker can be constructed on the
 * PRODUCTION path. We deliberately do NOT fall back to a same-thread regex
 * match: a same-thread match has no timeout (a synchronous `re.test()` can't be
 * interrupted), so a catastrophic-backtracking pattern would wedge the
 * long-lived background page — the exact ReDoS hang the worker exists to
 * prevent. A Safari packaging / runtime regression that strips the worker must
 * surface as a typed, recoverable error, not a silent same-thread hang.
 *
 * {@link NotSupportedError} is the most semantically correct existing class:
 * regex filtering of console messages is a capability that is *unavailable*
 * in this runtime (no `Worker` / no `runtime.getURL`), not a bad parameter
 * (InvalidParams) nor a bug in our code (InternalError). The `requires` field
 * names the missing capability so the wire envelope advertises it.
 */
function workerUnavailableError(pattern: string): NotSupportedError {
    return new NotSupportedError(
        'read_console_messages: regex pattern filtering is unavailable — the off-thread '
        + 'regex worker could not be constructed in this runtime. Re-call without `pattern` '
        + '(then filter the returned messages yourself).',
        { requires: 'regex_worker', pattern }
    );
}

/**
 * Build the typed error thrown when the off-thread regex Worker was constructed
 * successfully but its `error` event fired mid-match (the worker script failed
 * to load/execute, or the WebKit runtime tore the worker down under it). Like
 * {@link workerUnavailableError} this is the documented `regex_worker`
 * DEGRADATION — `not_supported`, NOT `invalid_params`.
 *
 * The model is instructed to ALWAYS pass `pattern` (it is the filter), so a
 * perfectly VALID pattern whose match could not RUN because the worker errored
 * must never be reported as a bad parameter — that would tell the model to
 * "fix" a pattern that is fine. The capability that is unavailable is the
 * off-thread match itself; the recovery is identical to the never-constructed
 * case ("re-call without `pattern`, then filter yourself"), so the wire shape
 * is identical: `not_supported` + `requires: regex_worker`.
 *
 * `invalid_params` remains reserved for genuinely malformed input on the two
 * paths that can detect it: a compile-error reply from the worker
 * (`pattern is not a valid regex`, {@link makePendingRegistry}'s `onReply`) and
 * a catastrophic-backtracking watchdog timeout (`pattern match timed out`,
 * `postNext`'s timer) — a VALID-but-pathological pattern the caller should
 * simplify.
 *
 * `pattern` may be `undefined` when the worker errored with no request in
 * flight (a race against idle teardown); the field is then simply omitted from
 * the wire `data` rather than carrying a misleading sibling's pattern.
 */
function workerErroredError(pattern: string | undefined): NotSupportedError {
    return new NotSupportedError(
        'read_console_messages: regex pattern filtering is unavailable — the off-thread '
        + 'regex worker errored at runtime. Re-call without `pattern` '
        + '(then filter the returned messages yourself).',
        pattern === undefined ? { requires: 'regex_worker' } : { requires: 'regex_worker', pattern }
    );
}

/**
 * One queued worker request. A request sits in the FIFO queue carrying only its
 * inputs (`pattern`, `candidates`) and its settlers until it is promoted to the
 * in-flight head — at which point it is posted, assigned a correlation `id`, and
 * armed with the watchdog `timer`. Settling (reply, timeout, worker error)
 * clears the timer and drops the head, then the next queued request is posted.
 */
interface PendingMatch {
    resolve:    (indices: number[]) => void
    reject:     (err: Error) => void
    pattern:    string
    candidates: readonly string[]
    /** Correlation id + watchdog timer, assigned only once this becomes the head. */
    id?:        number
    timer?:     ReturnType<typeof setTimeout>
}

/**
 * Owns ONE singleton `regex-worker.js` Worker and a FIFO queue of requests that
 * it feeds to the worker ONE at a time (host-side serialization). Exactly one
 * `message` + one `error` handler are attached at worker-creation time (NOT per
 * request), so listeners never accumulate on the long-lived background page;
 * replies are routed by the echoed id (a robustness belt — only one request is
 * ever in flight).
 *
 * Serialization is the point: a request's {@link MATCH_TIMEOUT_MS} watchdog
 * starts when the request is POSTED (becomes the in-flight head), NOT when it is
 * enqueued, so a benign request waiting behind a slow/catastrophic sibling can
 * never time out before it has even started running. On a timeout (or a worker
 * `error`) ONLY the in-flight head is rejected — with its OWN pattern in the
 * error — then the wedged worker is `terminate()`d (the only way to kill a
 * runaway synchronous match), dropped, respawned lazily, and the next queued
 * request is posted to the fresh worker. Benign siblings still complete; a
 * catastrophic head is rejected alone and carries its own pattern.
 */
function makePendingRegistry(factory: WorkerFactory): {
    submit: (pattern: string, candidates: readonly string[]) => Promise<number[]>
} {
    const queue: PendingMatch[] = [];
    /** The request currently posted to the worker and awaiting its reply. */
    let inFlight: PendingMatch | undefined;
    let worker: WorkerLike | undefined;
    let nextId = 0;

    /** Lazily (re)create the worker, attaching the two persistent handlers ONCE. */
    function ensureWorker(): WorkerLike | undefined {
        if(worker !== undefined) {
            return worker;
        }
        const w = factory();
        if(w === undefined) {
            return undefined;
        }
        w.addEventListener('message', (ev: { data?: unknown }): void => {
            onReply(ev.data as RegexWorkerReply);
        });
        w.addEventListener('error', (): void => {
            // Ignore a late `error` from an already-terminated/replaced worker:
            // its closure still references the mutable `inFlight`/`worker`, so a
            // stale fire would wrongly reject a FRESH worker's in-flight head.
            if(worker !== w) {
                return;
            }
            // The worker died mid-match. This is the documented `regex_worker`
            // DEGRADATION, not a bad-parameter error: the model is told to ALWAYS
            // pass `pattern` (it filters), so a VALID pattern whose match could not
            // run because the off-thread worker errored at runtime must surface as
            // `not_supported` with `requires: regex_worker` — exactly like a worker
            // that could never be constructed (`workerUnavailableError`). The
            // recovery is identical ("re-call without `pattern`"), so the wire code
            // is identical. `invalid_params` is reserved for genuinely malformed
            // input: a compile-error reply (`onReply` ok:false) or a
            // catastrophic-backtracking watchdog timeout (`postNext`'s timer).
            // Reject ONLY the in-flight head (its pattern), drop+respawn the worker,
            // then run the next queued request.
            failHead(workerErroredError(inFlight === undefined ? undefined : inFlight.pattern));
        });
        worker = w;
        return w;
    }

    /**
     * Promote the next queued request to in-flight: post it to the worker and
     * arm its watchdog. No-op when something is already in flight or the queue is
     * empty. A worker-spawn failure rejects the whole queue with the typed
     * NotSupportedError (every queued request needs the worker that can't exist).
     */
    function postNext(): void {
        if(inFlight !== undefined) {
            return;
        }
        const head = queue.shift();
        if(head === undefined) {
            return;
        }
        const w = ensureWorker();
        if(w === undefined) {
            head.reject(workerUnavailableError(head.pattern));
            postNext(); // drain the rest of the queue with the same failure
            return;
        }
        const id = nextId;
        nextId += 1;
        head.id = id;
        head.timer = setTimeout(() => {
            // The head's match is wedged (runaway backtracking). Reject ONLY the
            // head with its own pattern, then terminate+respawn and run the next.
            failHead(new InvalidParamsError(
                'read_console_messages: pattern match timed out — likely catastrophic '
                + 'backtracking; simplify the pattern',
                { pattern: head.pattern, timeoutMs: MATCH_TIMEOUT_MS }
            ));
        }, MATCH_TIMEOUT_MS);
        inFlight = head;
        w.postMessage({ id, pattern: head.pattern, candidates: head.candidates });
    }

    /**
     * Reject the in-flight head, terminate + drop the wedged worker (so the next
     * request respawns a clean one), then post the next queued request. Used by
     * both the watchdog and the worker `error` event — a worker that timed out or
     * errored can never reply, so it must be killed before reuse.
     */
    function failHead(err: Error): void {
        const head = inFlight;
        if(head === undefined) {
            return;
        }
        clearTimeout(head.timer);
        inFlight = undefined;
        worker?.terminate();
        worker = undefined;
        head.reject(err);
        postNext();
    }

    /** Route a reply to the in-flight head (by echoed id), then run the next. */
    function onReply(reply: RegexWorkerReply): void {
        const head = inFlight;
        if(head?.id !== reply.id) {
            return; // unroutable (no head, terminated/dropped already, or sentinel -1)
        }
        clearTimeout(head.timer);
        inFlight = undefined;
        if(reply.ok) {
            head.resolve(reply.indices);
        } else {
            head.reject(new InvalidParamsError(
                `read_console_messages: pattern is not a valid regex: ${reply.error}`,
                { pattern: head.pattern }
            ));
        }
        postNext();
    }

    function submit(pattern: string, candidates: readonly string[]): Promise<number[]> {
        return new Promise<number[]>((resolve, reject) => {
            queue.push({ resolve, reject, pattern, candidates });
            postNext();
        });
    }

    return { submit };
}

/**
 * Production {@link ConsoleMatcher}: drives a singleton `regex-worker.js` Worker
 * via {@link makePendingRegistry}, correlating each request by id so the shared
 * worker can serve concurrent `read_console_messages` calls without
 * cross-resolving. The non-persistent background page may unload (and tear
 * down) the worker at any time, so it is recreated on demand; after a timeout,
 * the terminated (forcibly-killed) instance is likewise recreated lazily.
 *
 * When no Worker can be constructed (no `runtime.getURL` / no `Worker`
 * constructor) the matcher rejects with {@link workerUnavailableError} — it does
 * NOT fall back to an unbounded same-thread match (that reintroduces the ReDoS
 * hang the worker exists to prevent).
 */
export function makeWorkerConsoleMatcher(factory: WorkerFactory = spawnRegexWorker): ConsoleMatcher {
    const registry = makePendingRegistry(factory);
    return (pattern, candidates): Promise<number[]> => registry.submit(pattern, candidates);
}

interface ReadConsoleParams {
    tabId:       number
    pattern?:    string
    onlyErrors?: boolean
    limit:       number
    clear:       boolean
}

interface ReadConsoleResult {
    messages: DrainConsoleEntry[]
    cleared:  boolean
}

/**
 * Validate the pattern field's *type* only. There is intentionally no length
 * cap any more: a length cap was never a ReDoS defense (small patterns
 * backtrack catastrophically), and the real defense is the worker-backed
 * {@link ConsoleMatcher} watchdog. Compile validity is checked off-thread by
 * the matcher, not here.
 */
function validatePattern(pattern: unknown): void {
    if(pattern !== undefined && typeof pattern !== 'string') {
        throw new InvalidParamsError('read_console_messages: pattern must be a string', { received: pattern });
    }
}

/** Validate optional read_console_messages fields; throw on invalid values. */
function validateConsoleOptionals(onlyErrors: unknown, limit: unknown, clear: unknown): void {
    if(onlyErrors !== undefined && typeof onlyErrors !== 'boolean') {
        throw new InvalidParamsError('read_console_messages: onlyErrors must be a boolean', { received: onlyErrors });
    }
    if(limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)) {
        throw new InvalidParamsError('read_console_messages: limit must be a positive number', { received: limit });
    }
    if(clear !== undefined && typeof clear !== 'boolean') {
        throw new InvalidParamsError('read_console_messages: clear must be a boolean', { received: clear });
    }
}

function parseReadConsoleParams(raw: unknown): ReadConsoleParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('read_console_messages: params must be an object');
    }
    const { tabId, pattern, onlyErrors, limit, clear } = raw;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('read_console_messages: tabId must be an integer', { received: tabId });
    }
    validatePattern(pattern);
    validateConsoleOptionals(onlyErrors, limit, clear);
    const out: ReadConsoleParams = {
        tabId,
        limit: typeof limit === 'number' ? Math.floor(limit) : DEFAULT_CONSOLE_LIMIT,
        clear: clear === true,
    };
    if(typeof pattern === 'string') {
        out.pattern = pattern;
    }
    if(typeof onlyErrors === 'boolean') {
        out.onlyErrors = onlyErrors;
    }
    return out;
}

/**
 * Apply a regex pattern via the injected {@link ConsoleMatcher}, returning only
 * the entries whose `args.map(String).join(' ')` matched. The matcher rejects
 * (invalid-regex or timed-out) and that rejection propagates out of the handler
 * as the appropriate `InvalidParamsError`.
 */
async function filterByPattern(
    entries: readonly DrainConsoleEntry[],
    pattern: string,
    matcher: ConsoleMatcher
): Promise<DrainConsoleEntry[]> {
    const candidates = entries.map(e => e.args.map(String).join(' '));
    const indices = await matcher(pattern, candidates);
    const keep = new Set(indices);
    return entries.filter((_e, i) => keep.has(i));
}

/**
 * Default tab-URL lookup: always `undefined` (never privileged). Keeps the
 * privileged-URL check inert for call sites — chiefly tests — that don't wire a
 * real lookup; production passes one backed by `browser.tabs.get`.
 */
const noTabUrlLookup: TabUrlLookup = () => Promise.resolve(undefined);

export function buildReadConsoleMessagesHandler(
    source: DrainSource,
    matcher: ConsoleMatcher = makeWorkerConsoleMatcher(),
    tabUrlLookup: TabUrlLookup = noTabUrlLookup
): (params: unknown, ctx: unknown) => Promise<ReadConsoleResult> {
    return async (rawParams: unknown, _ctx: unknown): Promise<ReadConsoleResult> => {
        const parsed = parseReadConsoleParams(rawParams);
        // Always drain a non-clearing snapshot first so we can apply filters in
        // memory; only mutate the underlying buffer if `clear=true` AND the
        // caller actually wanted the snapshot. Doing it in two steps is simpler
        // than threading the filter into the BufferStore.
        const all = source.drainConsole(parsed.tabId, {});
        // Privileged-URL gate — must run AFTER the raw drain so it can NEVER hide
        // already-captured logs. Console buffers persist per-tab: a tab that
        // logged on a normal page and then navigated to e.g. `about:blank` /
        // `safari-web-extension://` still has those entries buffered, and the
        // caller must get them back. permission_denied is a pure error envelope —
        // it applies ONLY when there is genuinely nothing to return, i.e. the
        // RAW (unfiltered) buffer is empty AND the tab's current URL is
        // privileged (the privileged URL then explains the emptiness: the
        // content-script capture shim can't attach there to buffer anything).
        // If the raw buffer has ANY entries we fall through to normal filtering —
        // even a filter that yields zero matches is a normal "no matching logs"
        // result, NOT permission_denied.
        if(all.length === 0) {
            await assertNotPrivileged(parsed.tabId, tabUrlLookup);
        }
        let filtered: DrainConsoleEntry[] = all;
        if(parsed.onlyErrors === true) {
            filtered = filtered.filter(e => e.level === 'error');
        }
        if(parsed.pattern !== undefined) {
            // Match off-thread with a watchdog so catastrophic backtracking
            // can't wedge the background page. `matcher` rejects on a bad regex
            // or a timeout; the rejection surfaces as InvalidParamsError.
            filtered = await filterByPattern(filtered, parsed.pattern, matcher);
        }
        if(filtered.length > parsed.limit) {
            filtered = filtered.slice(-parsed.limit);
        }
        if(parsed.clear) {
            // Discard the entire underlying buffer. We can't selectively remove
            // only the filtered subset because BufferStore is positional, and
            // the upstream Chrome connector clears the whole buffer too.
            source.drainConsole(parsed.tabId, { clear: true });
        }
        return { messages: filtered, cleared: parsed.clear };
    };
}

// ─────────────────── read_network_requests ───────────────────

/**
 * L-AB: payload-shaping for `read_network_requests` responses. Each captured
 * entry may carry full `responseHeaders` + `responseBody`, which on real-world
 * pages (Linear, Cloudflare dashboards, etc.) inflates the envelope to
 * hundreds of KB even after `excludeHosts` filtering. `details` lets the
 * caller trade payload completeness for envelope size:
 *
 *   - `"all"` (default) — emit the entry untouched. Backward-compatible.
 *   - `"headers"`       — drop `responseBody`, keep `responseHeaders`.
 *   - `"none"`          — drop both `responseHeaders` AND `responseBody`.
 *
 * Request-side fields (`requestHeaders`, `requestBody`) are unaffected: they
 * are typically small (auth headers + a JSON payload the caller already
 * knows) and the model usually needs them to correlate the entry with the
 * call it just made. The response-side fields are the giants.
 *
 * Choosing the type alias instead of a union literal lets the same string
 * literal flow through `parseReadNetworkParams` and the projection helper
 * without a second type definition. Module-local: the wire shape is opaque
 * (`params: unknown` on the envelope), so no consumer outside this file
 * needs the type.
 */
type ReadNetworkDetails = 'none' | 'headers' | 'all';

interface ReadNetworkParams {
    tabId:         number
    urlPattern?:   string
    /**
     * L-06: optional host-block list. Each entry is a literal hostname
     * (`"foo.com"`), the everything-wildcard `"*"`, or a left-anchored
     * wildcard (`"*.foo.com"`). A request is excluded when its URL's
     * hostname matches **any** entry. Wildcards only support the bare-`*`
     * everything form or a single leading `*.` segment — multi-segment
     * globs and regexes are intentionally out of scope to keep the match
     * cost O(N×K) with K small.
     *
     * Empty array / undefined → no filtering. Compose with `urlPattern`:
     * both apply (intersection — entry passes only if `urlPattern` matches
     * AND `excludeHosts` does NOT match).
     */
    excludeHosts?: readonly string[]
    /**
     * L-AB: response payload projection (see {@link ReadNetworkDetails}).
     * Defaults to `"all"` if omitted to preserve the historical envelope
     * shape for callers that haven't opted in.
     */
    details:       ReadNetworkDetails
    limit:         number
    clear:         boolean
}

interface ReadNetworkResult {
    requests: DrainNetworkEntry[]
    cleared:  boolean
}

/**
 * L-06: hard cap on the number of entries in the `excludeHosts` list. Without
 * a cap an adversarial caller could pass millions of patterns and burn
 * service-worker CPU per drain. 64 is well above any legitimate use case
 * (the typical "kill ads + analytics" list is ~10–20 hostnames).
 */
const MAX_EXCLUDE_HOSTS = 64;

/**
 * L-06: hard cap on each `excludeHosts` entry's length. Same reasoning as
 * MAX_EXCLUDE_HOSTS — bounds the per-entry cost of `matchHost`.
 */
const MAX_EXCLUDE_HOST_LENGTH = 253;

/**
 * L-06: hoisted out of `parseReadNetworkParams` to keep that function below
 * the project's cognitive-complexity cap. Validates the `excludeHosts` param
 * end-to-end: must be an array (or absent), each entry must be a non-empty
 * string ≤ {@link MAX_EXCLUDE_HOST_LENGTH} chars, total entries
 * ≤ {@link MAX_EXCLUDE_HOSTS}. Returns the validated array (or `undefined`
 * for absent input).
 */
function parseExcludeHosts(raw: unknown): readonly string[] | undefined {
    if(raw === undefined) {
        return undefined;
    }
    if(!Array.isArray(raw)) {
        throw new InvalidParamsError(
            'read_network_requests: excludeHosts must be an array of strings',
            { received: raw }
        );
    }
    if(raw.length > MAX_EXCLUDE_HOSTS) {
        throw new InvalidParamsError(
            `read_network_requests: excludeHosts exceeds maximum length (${MAX_EXCLUDE_HOSTS.toString()} entries). `
            + 'Reduce the list and re-call; the cap bounds per-drain match cost.',
            { length: raw.length, max: MAX_EXCLUDE_HOSTS }
        );
    }
    for(const [idx, entry] of (raw as readonly unknown[]).entries()) {
        if(typeof entry !== 'string' || entry === '') {
            throw new InvalidParamsError(
                `read_network_requests: excludeHosts[${idx.toString()}] must be a non-empty string`,
                { index: idx, received: entry }
            );
        }
        if(entry.length > MAX_EXCLUDE_HOST_LENGTH) {
            throw new InvalidParamsError(
                `read_network_requests: excludeHosts[${idx.toString()}] exceeds maximum length (${MAX_EXCLUDE_HOST_LENGTH.toString()} chars)`,
                { index: idx, length: entry.length, max: MAX_EXCLUDE_HOST_LENGTH }
            );
        }
    }
    return raw as readonly string[];
}

/**
 * L-AB: validated `details` literal. Accepts `undefined` (→ default `"all"`),
 * one of the three literals, or throws `InvalidParamsError` for anything else.
 * Returning the resolved literal (never `undefined`) lets the caller assign
 * unconditionally without a second default lookup.
 */
function parseDetails(raw: unknown): ReadNetworkDetails {
    if(raw === undefined) {
        return 'all';
    }
    if(raw === 'none' || raw === 'headers' || raw === 'all') {
        return raw;
    }
    throw new InvalidParamsError(
        'read_network_requests: details must be "none", "headers", or "all"',
        { received: raw }
    );
}

function parseReadNetworkParams(raw: unknown): ReadNetworkParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('read_network_requests: params must be an object');
    }
    const { tabId, urlPattern, excludeHosts, details, limit, clear } = raw;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('read_network_requests: tabId must be an integer', { received: tabId });
    }
    if(urlPattern !== undefined && typeof urlPattern !== 'string') {
        throw new InvalidParamsError('read_network_requests: urlPattern must be a string', { received: urlPattern });
    }
    if(limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)) {
        throw new InvalidParamsError('read_network_requests: limit must be a positive number', { received: limit });
    }
    if(clear !== undefined && typeof clear !== 'boolean') {
        throw new InvalidParamsError('read_network_requests: clear must be a boolean', { received: clear });
    }
    const parsedExcludeHosts = parseExcludeHosts(excludeHosts);
    const parsedDetails = parseDetails(details);
    const out: ReadNetworkParams = {
        tabId,
        details: parsedDetails,
        limit:   typeof limit === 'number' ? Math.floor(limit) : DEFAULT_NETWORK_LIMIT,
        clear:   clear === true,
    };
    if(typeof urlPattern === 'string') {
        out.urlPattern = urlPattern;
    }
    if(parsedExcludeHosts !== undefined) {
        out.excludeHosts = parsedExcludeHosts;
    }
    return out;
}

/**
 * L-06: extract the hostname from a captured request URL. Returns `undefined`
 * for malformed URLs so the filter degrades to "include" rather than throwing.
 * Lowercased to match RFC 1035: hostnames are case-insensitive on the wire.
 */
function extractHost(url: string): string | undefined {
    try {
        return new URL(url).hostname.toLowerCase();
    } catch{
        return undefined;
    }
}

/**
 * L-06: match a hostname against a single `excludeHosts` pattern.
 *
 * Patterns are case-insensitive. Supported forms:
 *   - `"*"` — everything-wildcard: matches every (well-formed) host, including
 *     the empty string. Lets callers pass `excludeHosts: ["*"]` as a
 *     "drop all network entries" sentinel (M-EC: pass-2 E2E found the bare
 *     `*` was previously parsed as a literal hostname, so the filter was a
 *     no-op).
 *   - `"foo.com"` — exact match (only `host === "foo.com"`)
 *   - `"*.foo.com"` — single leading-wildcard, matches any subdomain
 *     (`"a.foo.com"`, `"b.c.foo.com"`) but NOT the apex (`"foo.com"`)
 *
 * Anything else (e.g. mid-string `*`, regex characters) is treated as a
 * literal string for compare — `matchHost` does NOT compile patterns to
 * regex, so wildcard semantics are precisely the three cases above.
 */
function matchHost(host: string, pattern: string): boolean {
    const p = pattern.toLowerCase();
    // M-EC: bare-`*` matches everything. Must be checked BEFORE the
    // `startsWith('*.')` branch so the lone `*` doesn't fall through to the
    // exact-match arm (where it'd never match a real hostname).
    if(p === '*') {
        return true;
    }
    if(p.startsWith('*.')) {
        const suffix = p.slice(2);
        // Subdomain match: host must end with `.<suffix>` AND have at least
        // one label before it (i.e. not equal to the suffix on its own).
        return host !== suffix && host.endsWith(`.${suffix}`);
    }
    return host === p;
}

/**
 * L-06: returns `true` iff `url`'s hostname matches any entry in
 * `excludeHosts`. Used to drop requests from known-noisy hosts (analytics,
 * ads, telemetry) so the caller's envelope shows the signal they care about.
 *
 * M-EC: when the pattern list contains the everything-wildcard `"*"`, we
 * exclude the entry even if `extractHost` could not parse a hostname — the
 * caller's intent is "drop every captured request", and slipping malformed
 * URLs through would partially defeat that. For all other patterns we keep
 * the historical "no host → not excluded" behavior so a single bad URL can't
 * silently drop entries the caller wanted to keep.
 */
function isExcludedHost(url: string, excludeHosts: readonly string[]): boolean {
    const host = extractHost(url);
    if(host === undefined) {
        // Only the bare-`*` everything-wildcard reaches malformed-URL entries.
        return excludeHosts.some(p => p.toLowerCase() === '*');
    }
    for(const pattern of excludeHosts) {
        if(matchHost(host, pattern)) {
            return true;
        }
    }
    return false;
}

/**
 * L-AB: project a `DrainNetworkEntry` per the caller's `details` choice.
 * Returns the entry unchanged for `"all"` (the hot path / default) so we
 * don't churn allocations on backward-compatible calls.
 *
 * For `"none"` / `"headers"` we shallow-copy and delete the response-side
 * fields. The copy avoids mutating the underlying buffer (the BufferStore
 * is positional; clobbering its entries would corrupt future drains for
 * the same tab when `clear` is left false).
 */
function projectByDetails(entry: DrainNetworkEntry, details: ReadNetworkDetails): DrainNetworkEntry {
    if(details === 'all') {
        return entry;
    }
    const out: DrainNetworkEntry = { ...entry };
    // `"none"` and `"headers"` both drop the body.
    delete out.responseBody;
    delete out.responseTruncated;
    if(details === 'none') {
        delete out.responseHeaders;
    }
    return out;
}

export function buildReadNetworkRequestsHandler(
    source: DrainSource
): (params: unknown, ctx: unknown) => Promise<ReadNetworkResult> {
    return async (rawParams: unknown, _ctx: unknown): Promise<ReadNetworkResult> => {
        const parsed = parseReadNetworkParams(rawParams);
        const all = source.drainNetwork(parsed.tabId, {});
        let filtered = all;
        if(parsed.urlPattern !== undefined) {
            const needle = parsed.urlPattern;
            filtered = filtered.filter(e => e.url.includes(needle));
        }
        // L-06: drop requests whose hostname matches any `excludeHosts` entry.
        // Run BEFORE the limit slice so the limit budget is spent on entries
        // the caller actually wants — otherwise on an ad-heavy page the FIFO
        // tail could be 90% trackers and the caller's API call would never
        // appear within the limit.
        if(parsed.excludeHosts !== undefined && parsed.excludeHosts.length > 0) {
            const list = parsed.excludeHosts;
            filtered = filtered.filter(e => !isExcludedHost(e.url, list));
        }
        if(filtered.length > parsed.limit) {
            filtered = filtered.slice(-parsed.limit);
        }
        // L-AB: project AFTER filter + limit so we only allocate copies for the
        // entries we're actually returning. Skipped on the default `"all"` path.
        if(parsed.details !== 'all') {
            filtered = filtered.map(e => projectByDetails(e, parsed.details));
        }
        if(parsed.clear) {
            source.drainNetwork(parsed.tabId, { clear: true });
        }
        return { requests: filtered, cleared: parsed.clear };
    };
}
