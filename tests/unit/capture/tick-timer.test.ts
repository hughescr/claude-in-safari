import { describe, expect, it } from 'bun:test';
import { type FakeTickHost, fakeTickHost, fireTimeout, onlyTickWorker, pendingTimeout } from '../../helpers/tick-host-fake';
import { WORKER_SILENCE_INTERVALS, buildTickTimers } from '@/extension/capture/tick-timer';

/** Let the watchdog's whole wait run out: its silence bound, then its grace period, with no tick delivered. */
function runWatchdogOut(host: FakeTickHost): void {
    fireTimeout(host);
    fireTimeout(host);
}

describe('the capture tick timer', () => {
    it('starts a tick-worker.js Worker at the interval and calls back on each of its ticks, never touching the page\'s own timer', () => {
        const host = fakeTickHost();
        const timers = buildTickTimers(host);
        let calls = 0;
        const handle = timers.setInterval(() => {
            calls += 1;
        }, 200);
        const worker = onlyTickWorker(host);
        expect(host.urls).toEqual(['tick-worker.js']);
        expect(worker.posted).toEqual([{ start: 200 }]);
        expect(calls).toBe(0);
        worker.emit('message', { tick: 1 });
        worker.emit('message', { tick: 2 });
        expect(calls).toBe(2);
        expect(host.pageTimers).toEqual([]);
        expect(timers.tickSource(handle)).toEqual({});
        expect(worker.terminated).toBe(false);
    });

    it('terminates the worker when the timer is cleared (once or twice), and ignores a tick that arrives after', () => {
        const host = fakeTickHost();
        const timers = buildTickTimers(host);
        let calls = 0;
        const handle = timers.setInterval(() => {
            calls += 1;
        }, 200);
        const worker = onlyTickWorker(host);
        worker.emit('message', { tick: 1 });
        timers.clearInterval(handle);
        timers.clearInterval(handle);
        expect(worker.terminated).toBe(true);
        // A message already on its way when the worker was terminated.
        worker.emit('message', { tick: 2 });
        expect(calls).toBe(1);
        expect(timers.tickSource(handle)).toEqual({});
    });

    it('ignores a message that is not a tick', () => {
        const host = fakeTickHost();
        const timers = buildTickTimers(host);
        let calls = 0;
        timers.setInterval(() => {
            calls += 1;
        }, 200);
        const worker = onlyTickWorker(host);
        for(const data of [undefined, null, 'tick', {}, { tick: '1' }]) {
            worker.emit('message', data);
        }
        expect(calls).toBe(0);
    });

    it('takes as a tick only a positive safe integer greater than the last tick taken: a malformed, duplicate or earlier number neither calls back nor re-arms the watchdog', () => {
        const host = fakeTickHost();
        const timers = buildTickTimers(host);
        let calls = 0;
        timers.setInterval(() => {
            calls += 1;
        }, 200);
        const worker = onlyTickWorker(host);
        for(const tick of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            worker.emit('message', { tick });
        }
        expect(calls).toBe(0);
        expect(host.timeouts).toHaveLength(1);
        worker.emit('message', { tick: 3 });
        expect(calls).toBe(1);
        expect(host.timeouts).toHaveLength(2);
        // A duplicate, then an earlier deadline: neither is a tick.
        worker.emit('message', { tick: 3 });
        worker.emit('message', { tick: 2 });
        expect(calls).toBe(1);
        expect(host.timeouts).toHaveLength(2);
        // A deadline skipped is no gap: the next later number is a tick.
        worker.emit('message', { tick: 7 });
        expect(calls).toBe(2);
        expect(host.timeouts).toHaveLength(3);
    });

    it('gives every timer a worker of its own, and clearing one leaves the other', () => {
        const host = fakeTickHost();
        const timers = buildTickTimers(host);
        const first = timers.setInterval(() => undefined, 200);
        timers.setInterval(() => undefined, 200);
        expect(host.workers).toHaveLength(2);
        timers.clearInterval(first);
        expect(host.workers.map(w => w.terminated)).toEqual([true, false]);
    });

    describe('falls back to the page\'s own timer, from that moment and with the same callback', () => {
        it('when the page has no runtime.getURL', () => {
            const host = fakeTickHost({ noUrl: true });
            const timers = buildTickTimers(host);
            let calls = 0;
            const handle = timers.setInterval(() => {
                calls += 1;
            }, 200);
            expect(host.workers).toEqual([]);
            expect(host.pageTimers.map(t => t.ms)).toEqual([200]);
            host.pageTimers[0]?.cb();
            host.pageTimers[0]?.cb();
            expect(calls).toBe(2);
            expect(timers.tickSource(handle)).toEqual({ fallback: 'unavailable' });
            timers.clearInterval(handle);
            expect(host.pageTimers[0]?.cleared).toBe(true);
        });

        it('when the page has no Worker', () => {
            const host = fakeTickHost({ noWorker: true });
            const timers = buildTickTimers(host);
            const handle = timers.setInterval(() => undefined, 200);
            expect(host.pageTimers).toHaveLength(1);
            expect(timers.tickSource(handle)?.fallback).toBe('unavailable');
        });

        it('when the Worker constructor throws', () => {
            const host = fakeTickHost({ createThrows: true });
            const timers = buildTickTimers(host);
            const handle = timers.setInterval(() => undefined, 200);
            expect(host.pageTimers).toHaveLength(1);
            expect(timers.tickSource(handle)?.fallback).toBe('worker-start-failed');
        });

        it('when the worker cannot be given its start, and the worker made is terminated', () => {
            const host = fakeTickHost({ postThrows: true });
            const timers = buildTickTimers(host);
            let calls = 0;
            const handle = timers.setInterval(() => {
                calls += 1;
            }, 200);
            expect(onlyTickWorker(host).terminated).toBe(true);
            host.pageTimers[0]?.cb();
            expect(calls).toBe(1);
            expect(timers.tickSource(handle)).toEqual({ fallback: 'worker-start-failed' });
        });

        it('when the worker raises an error event before its first tick: the worker is terminated and the page\'s timer ticks at the same interval', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            let calls = 0;
            const handle = timers.setInterval(() => {
                calls += 1;
            }, 200);
            const worker = onlyTickWorker(host);
            worker.emit('error');
            expect(worker.terminated).toBe(true);
            expect(host.pageTimers.map(t => t.ms)).toEqual([200]);
            host.pageTimers[0]?.cb();
            expect(calls).toBe(1);
            expect(timers.tickSource(handle)).toEqual({ fallback: 'worker-error' });
        });

        it('when the worker fails during the recording: a message that arrives after the failure is ignored, and a second failure changes nothing', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            let calls = 0;
            const handle = timers.setInterval(() => {
                calls += 1;
            }, 200);
            const worker = onlyTickWorker(host);
            worker.emit('message', { tick: 1 });
            worker.emit('messageerror');
            worker.emit('error');
            worker.emit('message', { tick: 2 });
            expect(worker.terminated).toBe(true);
            expect(calls).toBe(1);
            // Exactly one page timer, however many failures.
            expect(host.pageTimers).toHaveLength(1);
            host.pageTimers[0]?.cb();
            expect(calls).toBe(2);
            expect(timers.tickSource(handle)).toEqual({ fallback: 'worker-messageerror' });
            timers.clearInterval(handle);
            expect(host.pageTimers[0]?.cleared).toBe(true);
            // A tick of the page's timer already on its way when it was cleared.
            host.pageTimers[0]?.cb();
            expect(calls).toBe(2);
        });

        it('not at all when the worker fails after the timer was cleared', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            const handle = timers.setInterval(() => undefined, 200);
            const worker = onlyTickWorker(host);
            timers.clearInterval(handle);
            worker.emit('error');
            expect(host.pageTimers).toEqual([]);
            expect(timers.tickSource(handle)?.fallback).toBeUndefined();
        });
    });

    describe('watches for ticks not delivered to the page', () => {
        const bound = 200 * WORKER_SILENCE_INTERVALS;

        it('bounds the silence at 5 intervals, 1 s at 200 ms, then grants one interval of grace', () => {
            expect(WORKER_SILENCE_INTERVALS).toBe(5);
            expect(bound).toBe(1000);
            const host = fakeTickHost();
            buildTickTimers(host).setInterval(() => undefined, 200);
            expect(host.timeouts.map(t => t.ms)).toEqual([bound]);
            fireTimeout(host);
            expect(host.timeouts.map(t => t.ms)).toEqual([bound, 200]);
            expect(pendingTimeout(host)).toBe(host.timeouts[1]);
        });

        it('falls back when the worker never ticks, only once the grace period too ran out: the page\'s timer ticks from then, the worker is terminated and a late message is ignored', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            let calls = 0;
            const handle = timers.setInterval(() => {
                calls += 1;
            }, 200);
            const worker = onlyTickWorker(host);
            fireTimeout(host);
            // The silence bound alone does not fall back.
            expect(worker.terminated).toBe(false);
            expect(host.pageTimers).toEqual([]);
            expect(timers.tickSource(handle)).toEqual({});
            fireTimeout(host);
            expect(worker.terminated).toBe(true);
            expect(host.pageTimers.map(t => t.ms)).toEqual([200]);
            host.pageTimers[0]?.cb();
            host.pageTimers[0]?.cb();
            expect(calls).toBe(2);
            worker.emit('message', { tick: 1 });
            expect(calls).toBe(2);
            expect(timers.tickSource(handle)).toEqual({ fallback: 'worker-silent' });
            expect(pendingTimeout(host)).toBeUndefined();
            timers.clearInterval(handle);
            expect(host.pageTimers[0]?.cleared).toBe(true);
        });

        it('keeps the worker when the watchdog fires before tick messages already queued: they are delivered in the grace period, taken, and re-arm the full wait', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            let calls = 0;
            const handle = timers.setInterval(() => {
                calls += 1;
            }, 200);
            const worker = onlyTickWorker(host);
            // The page could not run for over a second: its watchdog runs first, then the worker's queued ticks.
            fireTimeout(host);
            for(const tick of [1, 2, 3, 4, 5, 6]) {
                worker.emit('message', { tick });
            }
            expect(calls).toBe(6);
            expect(worker.terminated).toBe(false);
            expect(host.pageTimers).toEqual([]);
            expect(timers.tickSource(handle)).toEqual({});
            expect(pendingTimeout(host)?.ms).toBe(bound);
            // The grace period's timer, already queued, is stale.
            host.timeouts[1]?.cb();
            expect(host.pageTimers).toEqual([]);
            expect(worker.terminated).toBe(false);
        });

        it('takes queued tick messages delivered before the watchdog fires, every one', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            let calls = 0;
            timers.setInterval(() => {
                calls += 1;
            }, 200);
            const worker = onlyTickWorker(host);
            for(const tick of [1, 2, 3, 4, 5, 6]) {
                worker.emit('message', { tick });
            }
            expect(calls).toBe(6);
            expect(host.timeouts[0]?.cleared).toBe(true);
            host.timeouts[0]?.cb();
            expect(host.pageTimers).toEqual([]);
            expect(worker.terminated).toBe(false);
        });

        it('falls back when the worker goes silent after some ticks', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            let calls = 0;
            const handle = timers.setInterval(() => {
                calls += 1;
            }, 200);
            const worker = onlyTickWorker(host);
            worker.emit('message', { tick: 1 });
            worker.emit('message', { tick: 2 });
            worker.emit('message', { tick: 3 });
            expect(host.pageTimers).toEqual([]);
            runWatchdogOut(host);
            host.pageTimers[0]?.cb();
            expect(calls).toBe(4);
            expect(timers.tickSource(handle)).toEqual({ fallback: 'worker-silent' });
        });

        it('re-arms on every tick: the one before the bound clears the old wait and starts a whole new one, so no fallback', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            const handle = timers.setInterval(() => undefined, 200);
            const worker = onlyTickWorker(host);
            const first = host.timeouts[0];
            worker.emit('message', { tick: 1 });
            expect(first?.cleared).toBe(true);
            expect(host.timeouts.map(t => t.ms)).toEqual([bound, bound]);
            expect(pendingTimeout(host)).toBe(host.timeouts[1]);
            worker.emit('message', { tick: 2 });
            expect(host.timeouts).toHaveLength(3);
            expect(pendingTimeout(host)).toBe(host.timeouts[2]);
            expect(host.pageTimers).toEqual([]);
            expect(worker.terminated).toBe(false);
            // The first wait ran out in the browser at the same moment the tick came: it is stale and does nothing.
            first?.cb();
            expect(host.pageTimers).toEqual([]);
            expect(host.timeouts).toHaveLength(3);
            expect(worker.terminated).toBe(false);
            expect(timers.tickSource(handle)).toEqual({});
        });

        it('does not re-arm on a message that is not a tick', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            timers.setInterval(() => undefined, 200);
            onlyTickWorker(host).emit('message', { nope: 1 });
            expect(host.timeouts).toHaveLength(1);
            expect(host.timeouts[0]?.cleared).toBe(false);
        });

        it('is cleared when the timer is cleared, in its grace period too, and does nothing even if it fires after', () => {
            for(const inGrace of [false, true]) {
                const host = fakeTickHost();
                const timers = buildTickTimers(host);
                const handle = timers.setInterval(() => undefined, 200);
                const worker = onlyTickWorker(host);
                worker.emit('message', { tick: 1 });
                if(inGrace) {
                    fireTimeout(host);
                }
                timers.clearInterval(handle);
                timers.clearInterval(handle);
                expect(pendingTimeout(host)).toBeUndefined();
                expect(host.timeouts.every(t => t.cleared)).toBe(true);
                for(const timeout of host.timeouts) {
                    timeout.cb();
                }
                expect(host.pageTimers).toEqual([]);
                expect(timers.tickSource(handle)?.fallback).toBeUndefined();
            }
        });

        it('is cleared when another failure falls back first, and does not fall back twice', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            const handle = timers.setInterval(() => undefined, 200);
            const worker = onlyTickWorker(host);
            worker.emit('error');
            expect(pendingTimeout(host)).toBeUndefined();
            host.timeouts[0]?.cb();
            expect(host.pageTimers).toHaveLength(1);
            expect(host.timeouts).toHaveLength(1);
            expect(timers.tickSource(handle)?.fallback).toBe('worker-error');
        });

        it('starts no watchdog when the worker cannot be started', () => {
            for(const options of [{ noUrl: true }, { noWorker: true }, { createThrows: true }, { postThrows: true }]) {
                const host = fakeTickHost(options);
                buildTickTimers(host).setInterval(() => undefined, 200);
                expect(host.timeouts).toEqual([]);
            }
        });

        it('gives every timer a watchdog of its own', () => {
            const host = fakeTickHost();
            const timers = buildTickTimers(host);
            const first = timers.setInterval(() => undefined, 200);
            const second = timers.setInterval(() => undefined, 200);
            expect(host.timeouts).toHaveLength(2);
            timers.clearInterval(first);
            expect(host.timeouts.map(t => t.cleared)).toEqual([true, false]);
            runWatchdogOut(host);
            expect(timers.tickSource(second)?.fallback).toBe('worker-silent');
            expect(timers.tickSource(first)?.fallback).toBeUndefined();
        });
    });

    it('knows only its own handles', () => {
        const host = fakeTickHost();
        const timers = buildTickTimers(host);
        timers.clearInterval(42);
        timers.clearInterval(undefined);
        expect(timers.tickSource(42)).toBeUndefined();
        expect(timers.tickSource(undefined)).toBeUndefined();
        expect(host.workers).toEqual([]);
    });

    it('in a page with no extension runtime (the production host here), ticks from the page\'s own timer, which clearing stops', () => {
        const timers = buildTickTimers();
        const handle = timers.setInterval(() => undefined, 1_000_000);
        try {
            expect(timers.tickSource(handle)).toEqual({ fallback: 'unavailable' });
        } finally {
            timers.clearInterval(handle);
        }
    });
});
