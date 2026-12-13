/**
 * The background page's side of the capture pacing: the `setInterval` /
 * `clearInterval` pair `gif_creator` records with in production
 * (`GifTimerApi`), made of a dedicated `tick-worker.js` Worker that posts a
 * message every interval (`tick-worker.ts` has the protocol and the reason: a
 * timer on the page itself fires about 100 ms late in Safari). The page calls
 * the recorder's callback on each message.
 *
 * A worker that starts and then never ticks, and raises no event, would leave
 * the recording with its first frame only, so a watchdog on the page's own
 * `setTimeout` runs from the worker's start and is re-armed by every tick the
 * page receives. The watchdog acts on ticks not delivered to the page, which
 * it cannot tell apart from ticks not sent: a page that could not run for a
 * while finds its watchdog's timer and the worker's queued tick messages
 * waiting together, in no promised order. So when
 * {@link WORKER_SILENCE_INTERVALS} intervals pass without a tick, the
 * watchdog waits one interval more (a grace period, in which any tick
 * delivered re-arms it as usual), and only when that too passes without one
 * does the page's own timer take over (`worker-silent`).
 *
 * A message counts as a tick only when its `tick` is a positive safe integer
 * greater than that of the last tick the page took; anything else (a
 * duplicate, a number out of order, a malformed message) is ignored: it
 * neither calls the callback nor re-arms the watchdog.
 *
 * Each `setInterval` starts a Worker of its own, one per recording, and
 * `clearInterval` terminates it: no worker outlives the timer it paces. A tick
 * that arrives after `clearInterval` is ignored.
 *
 * The worker is never needed for a recording to work. When it cannot be
 * started (no `runtime.getURL`, no `Worker`, a constructor or `postMessage`
 * that throws), fails (an `error` or `messageerror` event, before or during
 * the recording) or falls silent (the watchdog above), the same timer goes on
 * from the page's own `setInterval`, from that moment, with the same callback.
 * The reason is a category ({@link TickFallbackReason}), never an error's
 * message text. {@link TickTimers.tickSource} reports whether the page's own
 * timer took over, and why, for the finished-recording log line.
 *
 * The worker script is resolved with `runtime.getURL` (`worker-host.ts`) and
 * is listed in the manifest's `web_accessible_resources`; the build smoke test
 * runs the built script as a Worker.
 */

import type { TickRequest } from './tick-worker';
import { extensionUrl, workerConstructor } from './worker-host';

/**
 * How many capture intervals the page may go without receiving a tick (from
 * the worker's start, or from the last tick) before the watchdog's grace
 * period of one interval more begins. The page's own timer runs up to about
 * 100 ms late in Safari (the watchdog's own wake-up included), and a worker's
 * ticks have been seen up to about 100 ms late, so a healthy gap between ticks
 * is at most about 300 ms at a 200 ms interval. A bound of 5 intervals (1 s at
 * 200 ms) is more than three times that, so lateness never trips it, and with
 * the grace period it still ends a silent worker within about 6 intervals
 * (1.2 s): the recording loses about 6 captures to one.
 */
export const WORKER_SILENCE_INTERVALS = 5;

/** Why a recording's ticks come from the page's own timer. */
type TickFallbackReason = 'unavailable' | 'worker-error' | 'worker-messageerror' | 'worker-silent' | 'worker-start-failed';

/** Where a timer's ticks come from, for the recording's log line. */
export interface TickSourceReport {
    /** Set once the page's own timer took over from the tick worker (or when there never was one): why. Absent: the tick worker. */
    fallback?: TickFallbackReason
}

/** The slice of a `Worker` the timer uses. */
export interface TickWorkerLike {
    postMessage:      (message: TickRequest) => void
    terminate:        () => void
    addEventListener: (type: 'message' | 'error' | 'messageerror', handler: (ev: { data?: unknown }) => void) => void
}

/** What the timer needs from the background page; tests inject their own. */
export interface TickHost {
    /** The extension URL of a packaged file, or `undefined` when the page has no `runtime.getURL`. */
    getResourceUrl: (path: string) => string | undefined
    /** Start a dedicated Worker running the script at `url`, or `undefined` when the page has no `Worker`. May throw. */
    createWorker:   (url: string) => TickWorkerLike | undefined
    /** The page's own `setInterval`. */
    setInterval:    (callback: () => void, ms: number) => unknown
    /** The page's own `clearInterval`. */
    clearInterval:  (handle: unknown) => void
    /** The page's own `setTimeout`, for the silent-worker watchdog. */
    setTimeout:     (callback: () => void, ms: number) => unknown
    /** The page's own `clearTimeout`. */
    clearTimeout:   (handle: unknown) => void
}

/** The timer pair, and what reports a timer's source. */
export interface TickTimers {
    setInterval:   (callback: () => void, ms: number) => unknown
    clearInterval: (handle: unknown) => void
    /** Where the ticks of the timer `handle` (from `setInterval`) came from; `undefined` for a handle that is not one of this pair's. */
    tickSource:    (handle: unknown) => TickSourceReport | undefined
}

/** Production {@link TickHost}: the background page's globals. */
const defaultTickHost: TickHost = {
    getResourceUrl: extensionUrl,
    createWorker:   (url) => {
        const WorkerCtor = workerConstructor<TickWorkerLike>();
        return WorkerCtor === undefined ? undefined : new WorkerCtor(url);
    },
    setInterval:   (callback, ms) => globalThis.setInterval(callback, ms),
    clearInterval: (handle) => {
        // The runtime accepts both the numeric ID and the Bun/Node Timer object; the handle is opaque here.
        // boundary cast: clearInterval is overloaded; we dispatch on whatever the matching setInterval returned
        globalThis.clearInterval(handle as Parameters<typeof globalThis.clearInterval>[0]);
    },
    setTimeout:   (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (handle) => {
        // boundary cast: clearTimeout is overloaded; we dispatch on whatever the matching setTimeout returned
        globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]);
    },
};

/** The deadline number of a tick message of the worker (a positive safe integer), or `undefined` when `data` is not one. */
function tickNumber(data: unknown): number | undefined {
    const tick = (data as { tick?: unknown } | null | undefined)?.tick;
    return typeof tick === 'number' && Number.isSafeInteger(tick) && tick > 0 ? tick : undefined;
}

/** One timer: ticks `callback` every `ms`, from the tick worker while it works, else from the page's own timer. */
class TickTimer {
    readonly #host:     TickHost;
    readonly #callback: () => void;
    readonly #ms:       number;
    #worker:            TickWorkerLike | undefined;
    #pageTimer:         unknown;
    #pageTimerRunning = false;
    #watchdog:          unknown;
    #watchdogArmed = false;
    #watchdogGeneration = 0;
    #stopped = false;
    /** The deadline number of the last tick the page took from the worker (0: none yet). */
    #lastTick = 0;
    #fallback:          TickFallbackReason | undefined;

    public constructor(host: TickHost, callback: () => void, ms: number) {
        this.#host = host;
        this.#callback = callback;
        this.#ms = ms;
        this.#startWorker();
    }

    /** Where the ticks come from. */
    public report(): TickSourceReport {
        return this.#fallback === undefined ? {} : { fallback: this.#fallback };
    }

    /** Terminate the worker and clear the page's timer; idempotent. Ticks that come after are ignored. */
    public stop(): void {
        this.#stopped = true;
        this.#disarmWatchdog();
        this.#releaseWorker();
        if(this.#pageTimerRunning) {
            this.#pageTimerRunning = false;
            this.#host.clearInterval(this.#pageTimer);
        }
    }

    /** Start the worker, or tick from the page's own timer when it cannot be started. */
    #startWorker(): void {
        let failure: TickFallbackReason | undefined;
        try {
            failure = this.#tryWorker();
        } catch{
            failure = 'worker-start-failed';
        }
        if(failure !== undefined) {
            this.#fallBack(failure);
        }
    }

    /** Start the worker and its schedule; why it could not be started, if it could not (it may also throw). */
    #tryWorker(): TickFallbackReason | undefined {
        const url = this.#host.getResourceUrl('tick-worker.js');
        const worker = url === undefined ? undefined : this.#host.createWorker(url);
        if(worker === undefined) {
            return 'unavailable';
        }
        this.#worker = worker;
        this.#listen(worker);
        worker.postMessage({ start: this.#ms });
        this.#armWatchdog(worker);
        return undefined;
    }

    /**
     * (Re)start the wait for the worker's next tick. When the wait of
     * {@link WORKER_SILENCE_INTERVALS} intervals runs out, the grace period
     * (`grace`: one interval) follows, for tick messages already queued behind
     * the watchdog's timer; when that runs out too, the page's own timer takes
     * over. A tick delivered in either re-arms the full wait.
     */
    #armWatchdog(worker: TickWorkerLike, grace = false): void {
        this.#disarmWatchdog();
        const generation = this.#watchdogGeneration;
        this.#watchdogArmed = true;
        this.#watchdog = this.#host.setTimeout(() => {
            // A wait that was cleared or replaced is stale even if the browser had already queued it.
            if(generation !== this.#watchdogGeneration) {
                return;
            }
            this.#watchdogArmed = false;
            if(this.#stopped || this.#worker !== worker) {
                return;
            }
            if(grace) {
                this.#fallBack('worker-silent');
            } else {
                this.#armWatchdog(worker, true);
            }
        }, grace ? this.#ms : this.#ms * WORKER_SILENCE_INTERVALS);
    }

    #disarmWatchdog(): void {
        this.#watchdogGeneration += 1;
        if(this.#watchdogArmed) {
            this.#watchdogArmed = false;
            this.#host.clearTimeout(this.#watchdog);
        }
    }

    #listen(worker: TickWorkerLike): void {
        worker.addEventListener('message', (ev) => {
            // A message of a worker the timer has let go, after `stop`, or not a tick later than the last one taken, is not a tick.
            const tick = tickNumber(ev.data);
            if(this.#stopped || this.#worker !== worker || tick === undefined || tick <= this.#lastTick) {
                return;
            }
            this.#lastTick = tick;
            this.#armWatchdog(worker);
            this.#callback();
        });
        worker.addEventListener('error', () => {
            if(this.#worker === worker) {
                this.#fallBack('worker-error');
            }
        });
        worker.addEventListener('messageerror', () => {
            if(this.#worker === worker) {
                this.#fallBack('worker-messageerror');
            }
        });
    }

    #releaseWorker(): void {
        const worker = this.#worker;
        this.#worker = undefined;
        worker?.terminate();
    }

    /** Let the worker go, if there is one, and tick from the page's own timer from now on. */
    #fallBack(reason: TickFallbackReason): void {
        if(this.#stopped || this.#pageTimerRunning) {
            return;
        }
        this.#fallback = reason;
        this.#disarmWatchdog();
        this.#releaseWorker();
        this.#pageTimerRunning = true;
        this.#pageTimer = this.#host.setInterval(() => {
            if(!this.#stopped) {
                this.#callback();
            }
        }, this.#ms);
    }
}

/** The recorder's timer pair over `host`: the tick worker, with the page's own timer as the fallback. */
export function buildTickTimers(host: TickHost = defaultTickHost): TickTimers {
    return {
        setInterval:   (callback, ms) => new TickTimer(host, callback, ms),
        clearInterval: (handle) => {
            if(handle instanceof TickTimer) {
                handle.stop();
            }
        },
        tickSource: handle => (handle instanceof TickTimer ? handle.report() : undefined),
    };
}
