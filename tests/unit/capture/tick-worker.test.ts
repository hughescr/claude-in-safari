import { describe, expect, it } from 'bun:test';
import { type TickReply, type TickTimers, type TickWorkerScope, installTickWorker } from '@/extension/capture/tick-worker';

/** One timeout the worker started on the fake timers. */
interface Pending {
    id:  number
    due: number
    run: () => void
}

/**
 * The worker body behind a fake scope, a hand-advanced clock and fake timers:
 * nothing waits. `fire(lateBy)` moves the clock to the earliest pending
 * timeout's due time plus `lateBy` and runs it.
 */
function harness(): {
    posted:        TickReply[]
    /** Every delay the worker asked a timeout for, in order. */
    delays:        number[]
    clock:         { now: number }
    send:          (data: unknown) => void
    fire:          (lateBy?: number) => void
    pending:       () => number
    cleared:       number[]
    /** The next `postMessage` takes `ms`: the clock moves on that much while it runs. */
    stallNextPost: (ms: number) => void
} {
    const posted: TickReply[] = [];
    const delays: number[] = [];
    const cleared: number[] = [];
    const clock = { now: 1000 };
    const timeouts = new Map<number, Pending>();
    let nextId = 0;
    let stall = 0;
    const handlers: ((ev: { data?: unknown }) => void)[] = [];
    const scope: TickWorkerScope = {
        addEventListener: (_type, handler) => {
            handlers.push(handler);
        },
        postMessage: (message) => {
            posted.push(message);
            clock.now += stall;
            stall = 0;
        },
    };
    const timers: TickTimers = {
        setTimeout: (run, ms) => {
            nextId += 1;
            delays.push(ms);
            timeouts.set(nextId, { id: nextId, due: clock.now + ms, run });
            return nextId;
        },
        clearTimeout: (handle) => {
            cleared.push(handle as number);
            timeouts.delete(handle as number);
        },
    };
    installTickWorker(scope, () => clock.now, timers);
    return {
        posted,
        delays,
        clock,
        cleared,
        send: (data) => {
            for(const handler of handlers) {
                handler({ data });
            }
        },
        fire: (lateBy = 0) => {
            const next = [...timeouts.values()].toSorted((a, b) => a.due - b.due)[0];
            if(next === undefined) {
                throw new Error('no timeout is pending');
            }
            timeouts.delete(next.id);
            clock.now = Math.max(clock.now, next.due + lateBy);
            next.run();
        },
        pending:       () => timeouts.size,
        stallNextPost: (ms) => {
            stall = ms;
        },
    };
}

describe('tick worker', () => {
    it('posts nothing and schedules nothing until it is told to start', () => {
        const h = harness();
        expect(h.pending()).toBe(0);
        expect(h.posted).toEqual([]);
    });

    it('ticks at start + n x interval, each tick numbered by its deadline', () => {
        const h = harness();
        h.send({ start: 200 });
        // The first tick is one interval after the start message.
        expect(h.delays).toEqual([200]);
        h.fire();
        expect(h.clock.now).toBe(1200);
        expect(h.posted).toEqual([{ tick: 1 }]);
        h.fire();
        h.fire();
        expect(h.clock.now).toBe(1600);
        expect(h.posted).toEqual([{ tick: 1 }, { tick: 2 }, { tick: 3 }]);
        expect(h.delays).toEqual([200, 200, 200, 200]);
    });

    it('does not let a late tick shift the ones after it: each timeout is for the next deadline from the clock\'s reading', () => {
        const h = harness();
        h.send({ start: 200 });
        // Tick 1 fires 60 ms late (at 1260): tick 2 is still for 1400, 140 ms on.
        h.fire(60);
        expect(h.delays).toEqual([200, 140]);
        h.fire(0);
        expect(h.clock.now).toBe(1400);
        expect(h.posted).toEqual([{ tick: 1 }, { tick: 2 }]);
    });

    it('does not drift: a hundred ticks each a little late are still on their own deadlines', () => {
        const h = harness();
        h.send({ start: 200 });
        for(let i = 0; i < 100; i++) {
            h.fire(7);
        }
        expect(h.posted).toHaveLength(100);
        expect(h.posted.at(-1)).toEqual({ tick: 100 });
        // Tick 100's deadline is 1000 + 100 x 200; it fired 7 ms past it, and the next timeout is for the deadline after.
        expect(h.clock.now).toBe(1000 + (100 * 200) + 7);
        expect(h.delays.at(-1)).toBe(200 - 7);
    });

    it('does not burst after a long stall: the deadlines passed are skipped, and one tick comes', () => {
        const h = harness();
        h.send({ start: 200 });
        // Tick 1 (due 1200) fires 450 ms late, at 1650: deadlines 2 (1400) and 3 (1600) have passed too.
        h.fire(450);
        expect(h.posted).toEqual([{ tick: 1 }]);
        // The next timeout is for deadline 4 (1800), 150 ms on; nothing else is pending.
        expect(h.delays).toEqual([200, 150]);
        expect(h.pending()).toBe(1);
        h.fire();
        expect(h.clock.now).toBe(1800);
        expect(h.posted).toEqual([{ tick: 1 }, { tick: 4 }]);
    });

    it('chooses the next deadline from a clock reading taken after the post: a post that stalls past deadlines is followed by the next deadline still ahead, not an overdue tick', () => {
        const h = harness();
        h.send({ start: 200 });
        // Tick 1 fires on time (1200), and posting it takes 900 ms: the clock reads 2100 when the worker arms again.
        h.stallNextPost(900);
        h.fire();
        expect(h.clock.now).toBe(2100);
        expect(h.posted).toEqual([{ tick: 1 }]);
        // Deadlines 2 to 5 (1400 to 2000) have passed: the next is deadline 6 (2200), 100 ms on, from the reading after the post.
        expect(h.delays).toEqual([200, 100]);
        expect(h.pending()).toBe(1);
        h.fire();
        expect(h.clock.now).toBe(2200);
        expect(h.posted).toEqual([{ tick: 1 }, { tick: 6 }]);
    });

    it('can tick closer than one interval after a late tick: the next deadline keeps its time', () => {
        const h = harness();
        h.send({ start: 200 });
        // Tick 1 (due 1200) fires at 1999, just before deadline 5 (2000): deadlines 2 to 4 are skipped, and deadline 5 comes 1 ms later.
        h.fire(799);
        expect(h.delays).toEqual([200, 1]);
        h.fire();
        expect(h.clock.now).toBe(2000);
        expect(h.posted).toEqual([{ tick: 1 }, { tick: 5 }]);
    });

    it('takes a tick exactly one interval late as having passed the next deadline too', () => {
        const h = harness();
        h.send({ start: 200 });
        // Fires at 1400, which is deadline 2's time: deadline 2 is skipped, the next is deadline 3 (1600).
        h.fire(200);
        expect(h.delays).toEqual([200, 200]);
        h.fire();
        expect(h.posted).toEqual([{ tick: 1 }, { tick: 3 }]);
    });

    it('takes a timer that fires early as the tick of its deadline, and schedules the next deadline', () => {
        const h = harness();
        h.send({ start: 200 });
        // Fires 5 ms before its due time (at 1195): the tick is posted, and the next one is for deadline 2 (1400), 205 ms on, not a repeat of deadline 1.
        h.fire(-5);
        expect(h.clock.now).toBe(1195);
        expect(h.posted).toEqual([{ tick: 1 }]);
        expect(h.delays).toEqual([200, 205]);
    });

    it('restarts its schedule from a second start message', () => {
        const h = harness();
        h.send({ start: 200 });
        h.fire();
        h.clock.now = 5000;
        h.send({ start: 100 });
        // The pending timeout of the first schedule was cleared, and the new one is one interval on from now.
        expect(h.cleared).toHaveLength(1);
        expect(h.pending()).toBe(1);
        expect(h.delays.at(-1)).toBe(100);
        h.fire();
        expect(h.clock.now).toBe(5100);
        expect(h.posted).toEqual([{ tick: 1 }, { tick: 1 }]);
    });

    it('ignores a message that is not a start with a finite interval of at least 1 ms', () => {
        const h = harness();
        const intervals = [0, -5, Number.MIN_VALUE, 0.5, 0.999, Number.NaN, Number.POSITIVE_INFINITY, '200'];
        for(const data of [undefined, null, 'start', {}, ...intervals.map(start => ({ start })), { stop: true }]) {
            h.send(data);
        }
        expect(h.pending()).toBe(0);
        expect(h.delays).toEqual([]);
        expect(h.posted).toEqual([]);
    });

    it('takes a start of exactly 1 ms, and one of a fraction above it', () => {
        for(const start of [1, 1.5]) {
            const h = harness();
            h.send({ start });
            expect(h.delays).toEqual([start]);
            h.fire();
            expect(h.posted).toEqual([{ tick: 1 }]);
        }
    });
});
