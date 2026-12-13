/**
 * A stand-in for the background page as the capture tick timer
 * (`buildTickTimers`) sees it: a `tick-worker.js` Worker that does nothing by
 * itself (the test emits its messages and events), and the page's own timer
 * as a list of timers nothing fires by itself. No clock, no real Worker.
 */

import type { TickHost, TickWorkerLike } from '@/extension/capture/tick-timer';
import type { TickRequest } from '@/extension/capture/tick-worker';

type PageEvent = 'message' | 'error' | 'messageerror';

/** A tick worker the page started, as the page sees it. */
export interface FakeTickWorker extends TickWorkerLike {
    readonly posted: TickRequest[]
    terminated:      boolean
    /** Deliver an event to the page's handlers, as the browser does (also after `terminate`, to see that it is ignored). */
    emit:            (type: PageEvent, data?: unknown) => void
}

/** One timer the page's own `setInterval` started. */
export interface FakePageTimer {
    readonly ms: number
    cleared:     boolean
    readonly cb: () => void
}

/** One timeout the page's own `setTimeout` started (the silent-worker watchdog); nothing fires it by itself. */
export interface FakePageTimeout {
    readonly ms: number
    cleared:     boolean
    readonly cb: () => void
}

export interface FakeTickHost extends TickHost {
    readonly urls:       string[]
    readonly workers:    FakeTickWorker[]
    readonly pageTimers: FakePageTimer[]
    readonly timeouts:   FakePageTimeout[]
}

export interface FakeTickHostOptions {
    /** `getResourceUrl` gives no URL (no `runtime.getURL`). */
    noUrl?:        boolean
    /** `createWorker` gives no worker (no `Worker`). */
    noWorker?:     boolean
    /** `createWorker` throws. */
    createThrows?: boolean
    /** The worker's `postMessage` throws. */
    postThrows?:   boolean
}

function fakeWorker(postThrows: boolean): FakeTickWorker {
    const handlers: Record<PageEvent, ((ev: { data?: unknown }) => void)[]> = { message: [], error: [], messageerror: [] };
    const worker: FakeTickWorker = {
        posted:      [],
        terminated:  false,
        postMessage: (message) => {
            if(postThrows) {
                throw new Error('postMessage failed');
            }
            worker.posted.push(message);
        },
        terminate: () => {
            worker.terminated = true;
        },
        addEventListener: (type, handler) => {
            handlers[type].push(handler);
        },
        emit: (type, data) => {
            for(const handler of handlers[type]) {
                handler({ data });
            }
        },
    };
    return worker;
}

/** A {@link TickHost} that records the workers and page timers it makes. */
export function fakeTickHost(options: FakeTickHostOptions = {}): FakeTickHost {
    const host: FakeTickHost = {
        urls:           [],
        workers:        [],
        pageTimers:     [],
        timeouts:       [],
        getResourceUrl: (path) => {
            host.urls.push(path);
            return options.noUrl === true ? undefined : `safari-web-extension://id/${path}`;
        },
        createWorker: (url) => {
            if(url !== 'safari-web-extension://id/tick-worker.js') {
                throw new Error(`the tick timer started a worker from ${url}`);
            }
            if(options.createThrows === true) {
                throw new Error('Worker constructor failed');
            }
            if(options.noWorker === true) {
                return undefined;
            }
            const worker = fakeWorker(options.postThrows === true);
            host.workers.push(worker);
            return worker;
        },
        setInterval: (cb, ms) => {
            host.pageTimers.push({ ms, cb, cleared: false });
            return host.pageTimers.length - 1;
        },
        clearInterval: (handle) => {
            const timer = host.pageTimers[handle as number];
            if(timer !== undefined) {
                timer.cleared = true;
            }
        },
        setTimeout: (cb, ms) => {
            host.timeouts.push({ ms, cb, cleared: false });
            return host.timeouts.length - 1;
        },
        clearTimeout: (handle) => {
            const timeout = host.timeouts[handle as number];
            if(timeout !== undefined) {
                timeout.cleared = true;
            }
        },
    };
    return host;
}

/** The watchdog timeout that is still pending (started and not cleared), if exactly one is. */
export function pendingTimeout(host: FakeTickHost): FakePageTimeout | undefined {
    const pending = host.timeouts.filter(t => !t.cleared);
    return pending.length === 1 ? pending[0] : undefined;
}

/** Let the pending watchdog timeout run out, as the browser does after its delay; it then is no longer pending. */
export function fireTimeout(host: FakeTickHost): void {
    const timeout = pendingTimeout(host);
    if(timeout === undefined) {
        throw new Error(`expected one pending timeout, saw ${host.timeouts.filter(t => !t.cleared).length.toString()}`);
    }
    timeout.cleared = true;
    timeout.cb();
}

/** The one worker `host` started. */
export function onlyTickWorker(host: FakeTickHost): FakeTickWorker {
    const [worker] = host.workers;
    if(worker === undefined || host.workers.length !== 1) {
        throw new Error(`expected one tick worker, saw ${host.workers.length.toString()}`);
    }
    return worker;
}
