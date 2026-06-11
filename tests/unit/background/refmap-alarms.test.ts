import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createMockAlarms, type MockAlarmsApi } from '../../helpers/mock-browser';
import { REFMAP_TTL_SWEEP_ALARM, installRefMapAlarms } from '@/extension/background/refmap-alarms';
import type { ExtendedRefMap } from '@/extension/dom';

// ─────────────────────────── helpers ─────────────────────────────────────────

function makeRefMapSpy(): ExtendedRefMap & {
    readonly sweepExpiredCalls: number[]
} {
    const sweepExpiredCalls: number[] = [];
    const stub: ExtendedRefMap = {
        allocate:       () => ({ refId: 'ref_1', selector: 'a', allocatedAt: 0, generation: 0 }),
        allocateBatch:  () => [],
        allocateAt:     () => undefined,
        seedGeneration: () => undefined,
        bumpGeneration: () => 0,
        resolve:        () => undefined,
        clearTab:       () => undefined,
        clearScope:     () => undefined,
        snapshot:       () => ({ byTab: [], savedAt: 0 }),
        wireOnMutate:   () => undefined,
        sweepExpired:   (now: number) => {
            sweepExpiredCalls.push(now);
        },
        sweepClosedTabs: () => undefined,
        clearAll:        () => undefined,
        size:            () => 0,
    };
    return Object.assign(stub, {
        get sweepExpiredCalls() { return sweepExpiredCalls; },
    });
}

function makeFlusherSpy(): { schedule(): void, readonly scheduleCalls: number } {
    let scheduleCalls = 0;
    return {
        schedule() {
            scheduleCalls += 1;
        },
        get scheduleCalls() {
            return scheduleCalls;
        },
    };
}

// ─────────────────────────── tests ───────────────────────────────────────────

describe('installRefMapAlarms', () => {
    let mockAlarms: MockAlarmsApi;

    beforeEach(() => {
        mockAlarms = createMockAlarms({ now: () => 0 });
    });

    afterEach(() => {
        // createMockAlarms has no global side-effects; nothing to restore.
    });

    it('creates the TTL sweep alarm with the right name and period', () => {
        const refMap = makeRefMapSpy();
        installRefMapAlarms({ alarms: mockAlarms, refMap });

        const pending = mockAlarms._pending();
        const alarm = pending.find(a => a.name === REFMAP_TTL_SWEEP_ALARM);
        expect(alarm).toBeDefined();
        expect(alarm?.periodInMinutes).toBe(10);
    });

    it('calls sweepExpired with Date.now() when the alarm fires', () => {
        const refMap = makeRefMapSpy();
        const flusher = makeFlusherSpy();
        installRefMapAlarms({ alarms: mockAlarms, refMap, refMapFlusher: flusher });

        const before = Date.now();
        mockAlarms._fire(REFMAP_TTL_SWEEP_ALARM);
        const after = Date.now();

        expect(refMap.sweepExpiredCalls).toHaveLength(1);
        const ts = refMap.sweepExpiredCalls[0];
        expect(ts).toBeGreaterThanOrEqual(before);
        expect(ts).toBeLessThanOrEqual(after);
    });

    it('calls refMapFlusher.schedule() after sweepExpired', () => {
        const refMap = makeRefMapSpy();
        const flusher = makeFlusherSpy();
        installRefMapAlarms({ alarms: mockAlarms, refMap, refMapFlusher: flusher });

        mockAlarms._fire(REFMAP_TTL_SWEEP_ALARM);

        expect(flusher.scheduleCalls).toBe(1);
    });

    it('fires sweepExpired each time the alarm fires', () => {
        const refMap = makeRefMapSpy();
        const flusher = makeFlusherSpy();
        installRefMapAlarms({ alarms: mockAlarms, refMap, refMapFlusher: flusher });

        mockAlarms._fire(REFMAP_TTL_SWEEP_ALARM);
        mockAlarms._fire(REFMAP_TTL_SWEEP_ALARM);

        expect(refMap.sweepExpiredCalls).toHaveLength(2);
        expect(flusher.scheduleCalls).toBe(2);
    });

    it('ignores an unrelated alarm name', () => {
        const refMap = makeRefMapSpy();
        const flusher = makeFlusherSpy();
        installRefMapAlarms({ alarms: mockAlarms, refMap, refMapFlusher: flusher });

        mockAlarms._fire('some-other-alarm');

        expect(refMap.sweepExpiredCalls).toHaveLength(0);
        expect(flusher.scheduleCalls).toBe(0);
    });

    it('does not throw when refMapFlusher is absent', () => {
        const refMap = makeRefMapSpy();
        installRefMapAlarms({ alarms: mockAlarms, refMap }); // no flusher

        expect(() => mockAlarms._fire(REFMAP_TTL_SWEEP_ALARM)).not.toThrow();
        expect(refMap.sweepExpiredCalls).toHaveLength(1);
    });

    it('teardown removes the listener so subsequent firings are no-ops', () => {
        const refMap = makeRefMapSpy();
        const flusher = makeFlusherSpy();
        const teardown = installRefMapAlarms({ alarms: mockAlarms, refMap, refMapFlusher: flusher });

        teardown();

        mockAlarms._fire(REFMAP_TTL_SWEEP_ALARM);

        expect(refMap.sweepExpiredCalls).toHaveLength(0);
        expect(flusher.scheduleCalls).toBe(0);
    });

    it('teardown clears the alarm from the pending queue', async () => {
        const refMap = makeRefMapSpy();
        const teardown = installRefMapAlarms({ alarms: mockAlarms, refMap });

        expect(mockAlarms._pending().some(a => a.name === REFMAP_TTL_SWEEP_ALARM)).toBe(true);

        teardown();

        // Allow any async clear to settle.
        await Promise.resolve();

        expect(mockAlarms._pending().some(a => a.name === REFMAP_TTL_SWEEP_ALARM)).toBe(false);
    });

    // ─────────────────────────── readyPromise gating ─────────────────────────

    it('does NOT sweep while readyPromise is still pending', async () => {
        const refMap = makeRefMapSpy();
        let resolveReady!: () => void;
        const readyPromise = new Promise<void>((resolve) => {
            resolveReady = resolve;
        });
        installRefMapAlarms({ alarms: mockAlarms, refMap, readyPromise });

        mockAlarms._fire(REFMAP_TTL_SWEEP_ALARM);

        // The async gate has not resolved yet — sweep must NOT have run yet.
        // Drain a microtask tick to let any synchronous code run but not the async chain.
        await Promise.resolve();
        expect(refMap.sweepExpiredCalls).toHaveLength(0);

        // Now resolve the gate and let the async chain complete.
        resolveReady();
        await Promise.resolve();
        await Promise.resolve(); // two ticks to drain the async IIFE
        expect(refMap.sweepExpiredCalls).toHaveLength(1);
    });

    it('still sweeps after readyPromise rejects (hydrate failure)', async () => {
        const refMap = makeRefMapSpy();
        // Attach .catch on the same statement to avoid a microtask race where
        // the runtime's unhandled-rejection reporter fires before the catch
        // is attached on a subsequent statement.
        const readyPromise = Promise.reject(new Error('hydrate failed')).catch((err: unknown) => {
            throw err;
        });
        installRefMapAlarms({ alarms: mockAlarms, refMap, readyPromise });

        mockAlarms._fire(REFMAP_TTL_SWEEP_ALARM);

        // Let the async rejection + continuation settle.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve(); // drain fully
        expect(refMap.sweepExpiredCalls).toHaveLength(1);
    });
});
