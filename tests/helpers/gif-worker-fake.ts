/**
 * An in-process stand-in for the `gif-worker.js` Worker: the real worker body
 * (`installGifWorker`) behind a fake scope, with each message delivered on a
 * later microtask, as a Worker delivers it, so the GIF encoder's background
 * side (`buildWorkerGifEncoder`) can be driven with the real WebAssembly
 * module and no real Worker.
 */

import type { GifWorkerHost, GifWorkerLike } from '@/extension/capture/gif-encoder';
import { type GifWorkerReply, type GifWorkerRequest, installGifWorker } from '@/extension/capture/gif-worker';

type PageEvent = 'message' | 'error' | 'messageerror';
type PageHandler = (ev: { data?: unknown, message?: unknown }) => void;

export interface FakeGifWorker extends GifWorkerLike {
    /** Every request the page posted, in order. */
    readonly posted:    GifWorkerRequest[]
    /** Every reply the worker sent, in order. */
    readonly replies:   GifWorkerReply[]
    /** The buffers each post listed to transfer. */
    readonly transfers: ArrayBuffer[][]
    terminated:         boolean
    /** Fire the page-side `error` event, as a worker that failed to load or threw does. */
    fail:               (message?: string) => void
}

/** Deliver `fn` on a later microtask. */
function later(fn: () => void): void {
    Promise.resolve().then(fn).catch((err: unknown) => {
        throw err;
    });
}

/**
 * A fake worker running the real worker body over the module bytes `wasm`
 * gives (the shipped worker embeds them). `replyFilter` may drop or rewrite
 * replies.
 */
export function inProcessGifWorker(
    wasm: () => Uint8Array<ArrayBuffer>,
    replyFilter: (reply: GifWorkerReply) => unknown = reply => reply
): FakeGifWorker {
    const pageHandlers: Record<PageEvent, PageHandler[]> = { message: [], error: [], messageerror: [] };
    const workerHandlers: ((ev: { data?: unknown }) => void)[] = [];
    const fake: FakeGifWorker = {
        posted:      [],
        replies:     [],
        transfers:   [],
        terminated:  false,
        postMessage: (message, transfer = []) => {
            fake.posted.push(message);
            fake.transfers.push(transfer);
            later(() => {
                if(!fake.terminated) {
                    for(const handler of workerHandlers) {
                        handler({ data: message });
                    }
                }
            });
        },
        terminate: () => {
            fake.terminated = true;
        },
        addEventListener: (type, handler) => {
            pageHandlers[type].push(handler);
        },
        fail: (message) => {
            for(const handler of pageHandlers.error) {
                handler({ message });
            }
        },
    };
    installGifWorker({
        addEventListener: (_type, handler) => {
            workerHandlers.push(handler);
        },
        postMessage: (reply) => {
            fake.replies.push(reply);
            const data = replyFilter(reply);
            later(() => {
                if(!fake.terminated) {
                    for(const handler of pageHandlers.message) {
                        handler({ data });
                    }
                }
            });
        },
    }, wasm);
    return fake;
}

/** One timeout the encoder started through the fake {@link GifWorkerHost.startTimeout}. */
export interface FakeTimeout {
    readonly ms: number
    cancelled:   boolean
    fired:       boolean
}

export interface FakeTimeouts {
    /** The host's `startTimeout`. Nothing fires by itself. */
    readonly startTimeout: GifWorkerHost['startTimeout']
    /** Every timeout started, in order. */
    readonly started:      FakeTimeout[]
    /** Run the callback of every timeout that is neither cancelled nor fired: time passes the limit. */
    advancePastLimit:      () => void
}

/** A hand-advanced clock for the encoder's reply timeouts: tests never wait on a real one. */
export function fakeTimeouts(): FakeTimeouts {
    const callbacks: (() => void)[] = [];
    const started: FakeTimeout[] = [];
    return {
        started,
        startTimeout: (callback, ms) => {
            const timeout: FakeTimeout = { ms, cancelled: false, fired: false };
            started.push(timeout);
            callbacks.push(callback);
            return () => {
                timeout.cancelled = true;
            };
        },
        advancePastLimit: () => {
            for(const [i, timeout] of started.entries()) {
                if(!timeout.cancelled && !timeout.fired) {
                    timeout.fired = true;
                    callbacks[i]?.();
                }
            }
        },
    };
}
