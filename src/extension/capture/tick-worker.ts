/**
 * Dedicated Web Worker that paces a `gif_creator` recording's captures: its
 * only job is to post a tick message every interval. The background page
 * starts a capture on each message (`tick-timer.ts`, `gif-creator.ts`).
 *
 * A timer on the background page itself is delivered late in Safari, about
 * 100 ms after its deadline unless some other event wakes the page first, so a
 * 200 ms interval fires about every 300 ms. A message from a Worker wakes the
 * page at once, so the pacing is kept here and the page only reacts.
 *
 * ## Protocol
 *
 * One worker paces one recording.
 *
 *   - page → worker, once: {@link TickRequest} `{ start: intervalMs }`, the
 *     interval a finite number of at least 1 ms. The worker's schedule begins
 *     at that message (a second one restarts it). Anything else, a `start`
 *     with another interval included, is ignored.
 *   - worker → page, on each interval: {@link TickReply} `{ tick: n }`, where
 *     `n` is the number of the deadline the tick is for: a positive integer,
 *     greater than the one of the tick before.
 *
 * There is no stop message: the page terminates the worker when the
 * recording's timer is cleared.
 *
 * ## Schedule
 *
 * The deadlines are `origin + n × interval` (n = 1, 2, …) on the worker's
 * clock, `origin` read once when the schedule begins, so a late tick never
 * shifts the ones after it and the schedule does not drift. Each tick is
 * posted when its timer fires; then the clock is read once more, and that
 * reading both chooses the next deadline (the first one the clock has not
 * reached, and never one at or before the tick just posted) and sets the
 * `setTimeout` delay to it. So a deadline already reached when the worker is
 * ready to arm is skipped, never posted late: a tick that fires more than one
 * interval late, or a post that stalls, is followed by the next deadline still
 * ahead, not by one tick per deadline missed. What the schedule does not
 * promise is a minimum spacing: a tick posted late is followed by the next
 * deadline on time, so two ticks can be closer than one interval (at worst
 * the next deadline comes just after a late tick). A timer that fires a little
 * early posts its tick (the page takes it as the tick of that deadline) and
 * the next one is for the following deadline.
 *
 * ## Bundling
 *
 * Built by `tools/build-extension.ts` as a standalone IIFE, `tick-worker.js`,
 * and started by the background page with
 * `new Worker(runtime.getURL('tick-worker.js'))` (listed in
 * `web_accessible_resources`, like every resource resolved that way). It
 * imports nothing and reads only `performance.now()`, so the bundle is tiny.
 */

/** Milliseconds on a clock meant not to go backwards: `performance.now()` unless a test supplies its own. */
type Clock = () => number;

/** What the page sends the worker: the interval to tick at, in ms. */
export interface TickRequest {
    start: number
}

/** What the worker sends the page on each interval: the number of the deadline it is for. */
export interface TickReply {
    tick: number
}

/**
 * Narrow slice of the `DedicatedWorkerGlobalScope` the worker touches,
 * declared locally so the WebWorker lib is not needed.
 */
export interface TickWorkerScope {
    addEventListener: (type: 'message', handler: (ev: { data?: unknown }) => void) => void
    postMessage:      (message: TickReply) => void
}

/** The timers the worker schedules with; tests advance their own by hand. */
export interface TickTimers {
    setTimeout:   (callback: () => void, ms: number) => unknown
    clearTimeout: (handle: unknown) => void
}

const globalTimers: TickTimers = {
    setTimeout:   (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (handle) => {
        // boundary cast: clearTimeout is overloaded; the handle is whatever the matching setTimeout returned
        globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]);
    },
};

/** The shortest interval a `start` may ask for, ms. */
const MIN_INTERVAL_MS = 1;

/** The interval of a `start` request, or `undefined` when `data` is not one (or its interval is not a finite number of at least {@link MIN_INTERVAL_MS}). */
function intervalOf(data: unknown): number | undefined {
    const start = (data as { start?: unknown } | null | undefined)?.start;
    return typeof start === 'number' && Number.isFinite(start) && start >= MIN_INTERVAL_MS ? start : undefined;
}

/**
 * The number of the first deadline after `n` that the clock has not reached: at
 * `elapsed` ms since the origin the deadlines up to `floor(elapsed / interval)`
 * are reached, so a late tick skips those and an early or punctual one takes
 * the next.
 */
function nextDeadlineNumber(n: number, elapsed: number, interval: number): number {
    return Math.max(n + 1, Math.floor(elapsed / interval) + 1);
}

/** Read the clock: `performance.now()`. */
function performanceClock(): number {
    return performance.now();
}

/**
 * Wire the worker scope's `start` message to the schedule. Exported and called
 * with the live scope at module load, so the unit tests can drive it through a
 * fake scope, clock and timers. `now` is the clock the deadlines are on.
 */
export function installTickWorker(scope: TickWorkerScope, now: Clock = performanceClock, timers: TickTimers = globalTimers): void {
    let pending: unknown;

    const begin = (interval: number): void => {
        if(pending !== undefined) {
            timers.clearTimeout(pending);
        }
        const origin = now();
        // Arm deadline `n` from the clock's reading `at`, the one that chose it.
        const arm = (n: number, at: number): void => {
            pending = timers.setTimeout(() => {
                scope.postMessage({ tick: n });
                // Read after the post: a post that stalls cannot leave the next deadline already past.
                const after = now();
                arm(nextDeadlineNumber(n, after - origin, interval), after);
            }, Math.max(0, origin + (n * interval) - at));
        };
        arm(1, origin);
    };

    scope.addEventListener('message', (ev: { data?: unknown }): void => {
        const interval = intervalOf(ev.data);
        if(interval !== undefined) {
            begin(interval);
        }
    });
}

// Install against the worker global when run as a worker, where `self` is the
// global. Only `tick-worker.js` bundles this module's code (the background page
// imports its types only). Bun's global is its own `self` too, so importing it
// in a test installs on that global, where nothing posts a `start`.
const workerSelf = (globalThis as { self?: unknown }).self;
if(workerSelf !== undefined && workerSelf === globalThis) {
    installTickWorker(globalThis);
}
