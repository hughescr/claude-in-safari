import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createMockAlarms, type MockAlarmsApi } from '../../helpers/mock-browser';
import {
    BRIDGE_HEARTBEAT_ALARM,
    BRIDGE_RECOVER_ALARM,
    installBridgeAlarms,
    makeRecoverAlarmTrigger,
    type BridgeLike,
} from '@/extension/bridge';

// ─────────────────────────── helpers ─────────────────────────────────────────

function makeBridgeSpy(status = 'connected'): BridgeLike & {
    readonly heartbeatCalls: number
    readonly connectCalls:   number
} {
    let heartbeatCalls = 0;
    let connectCalls = 0;
    let currentStatus = status;
    return {
        get heartbeatCalls() {
            return heartbeatCalls;
        },
        get connectCalls() {
            return connectCalls;
        },
        getStatus() {
            return currentStatus;
        },
        connect() {
            connectCalls += 1;
            currentStatus = 'connected';
        },
        sendHeartbeatTick() {
            heartbeatCalls += 1;
        },
        /** Test helper: simulate a disconnect so `getStatus()` returns 'disconnected'. */
        _setStatus(s: string) {
            currentStatus = s;
        },
    } as BridgeLike & { readonly heartbeatCalls: number, readonly connectCalls: number };
}

// ─────────────────────────── tests ───────────────────────────────────────────

describe('installBridgeAlarms', () => {
    let mockAlarms: MockAlarmsApi;
    let now = 0;

    beforeEach(() => {
        now = 0;
        mockAlarms = createMockAlarms({ now: () => now });
    });

    afterEach(() => {
        // No fake timers used — nothing to restore.
    });

    it('creates the heartbeat alarm on install', () => {
        const bridge = makeBridgeSpy('connected');
        installBridgeAlarms({ alarms: mockAlarms, bridge });

        const pending = mockAlarms._pending();
        const heartbeat = pending.find(a => a.name === BRIDGE_HEARTBEAT_ALARM);
        expect(heartbeat).toBeDefined();
        expect(heartbeat?.periodInMinutes).toBe(1);
    });

    it('registers an onAlarm listener', () => {
        const bridge = makeBridgeSpy('connected');
        // Verify no error on install; listener count would require deeper mock.
        // We verify indirectly by firing the alarm and observing the effect.
        installBridgeAlarms({ alarms: mockAlarms, bridge });
        // Firing the heartbeat alarm must invoke sendHeartbeatTick when connected.
        mockAlarms._fire(BRIDGE_HEARTBEAT_ALARM);
        expect(bridge.heartbeatCalls).toBe(1);
    });

    it('calls sendHeartbeatTick when heartbeat alarm fires and bridge is connected', () => {
        const bridge = makeBridgeSpy('connected');
        installBridgeAlarms({ alarms: mockAlarms, bridge });

        mockAlarms._fire(BRIDGE_HEARTBEAT_ALARM);
        mockAlarms._fire(BRIDGE_HEARTBEAT_ALARM);

        expect(bridge.heartbeatCalls).toBe(2);
    });

    it('does NOT call sendHeartbeatTick when bridge is not connected', () => {
        const bridge = makeBridgeSpy('disconnected');
        installBridgeAlarms({ alarms: mockAlarms, bridge });

        mockAlarms._fire(BRIDGE_HEARTBEAT_ALARM);

        expect(bridge.heartbeatCalls).toBe(0);
    });

    it('calls bridge.connect() when recover alarm fires and bridge is disconnected', () => {
        const bridge = makeBridgeSpy('disconnected');
        installBridgeAlarms({ alarms: mockAlarms, bridge });

        mockAlarms._fire(BRIDGE_RECOVER_ALARM);

        expect(bridge.connectCalls).toBe(1);
    });

    it('does NOT call bridge.connect() when recover alarm fires and bridge is already connected', () => {
        const bridge = makeBridgeSpy('connected');
        installBridgeAlarms({ alarms: mockAlarms, bridge });

        mockAlarms._fire(BRIDGE_RECOVER_ALARM);

        expect(bridge.connectCalls).toBe(0);
    });

    it('handles bridges without sendHeartbeatTick gracefully (optional method)', () => {
        // Provide a bridge that does NOT have sendHeartbeatTick.
        const bridge: BridgeLike = {
            getStatus: () => 'connected',
            connect:   () => undefined,
            // sendHeartbeatTick intentionally omitted
        };
        installBridgeAlarms({ alarms: mockAlarms, bridge });
        // Should not throw when the heartbeat alarm fires.
        expect(() => mockAlarms._fire(BRIDGE_HEARTBEAT_ALARM)).not.toThrow();
    });

    it('unsubscribes the listener when the returned function is called', () => {
        const bridge = makeBridgeSpy('connected');
        const unsubscribe = installBridgeAlarms({ alarms: mockAlarms, bridge });

        unsubscribe();

        // After unsubscribe, firing the alarm should not call the bridge.
        mockAlarms._fire(BRIDGE_HEARTBEAT_ALARM);
        expect(bridge.heartbeatCalls).toBe(0);
    });

    it('ignores unknown alarm names', () => {
        const bridge = makeBridgeSpy('connected');
        installBridgeAlarms({ alarms: mockAlarms, bridge });

        // Fire an alarm with an unrecognized name — must not throw.
        expect(() => mockAlarms._fire('some-other-alarm')).not.toThrow();
        expect(bridge.heartbeatCalls).toBe(0);
        expect(bridge.connectCalls).toBe(0);
    });
});

describe('makeRecoverAlarmTrigger', () => {
    it('schedules the recover alarm with the default delay (0.5 min)', () => {
        // Pin `now` to 0 so scheduledTime is deterministic.
        const mockAlarms = createMockAlarms({ now: () => 0 });
        const trigger = makeRecoverAlarmTrigger(mockAlarms);
        trigger();

        const pending = mockAlarms._pending();
        const recover = pending.find(a => a.name === BRIDGE_RECOVER_ALARM);
        expect(recover).toBeDefined();
        // Default delay is 0.5 minutes = 30_000 ms.
        expect(recover?.scheduledTime).toBe(30_000);
    });

    it('schedules the recover alarm with a custom delay', () => {
        const mockAlarms = createMockAlarms({ now: () => 0 });
        const trigger = makeRecoverAlarmTrigger(mockAlarms, 2);
        trigger();

        const pending = mockAlarms._pending();
        const recover = pending.find(a => a.name === BRIDGE_RECOVER_ALARM);
        // 2 minutes = 120_000 ms.
        expect(recover?.scheduledTime).toBe(120_000);
    });
});

describe('createMockAlarms', () => {
    it('_fire calls all registered onAlarm listeners', () => {
        const alarms = createMockAlarms();
        const seen: string[] = [];
        alarms.onAlarm.addListener(a => seen.push(a.name));
        alarms.create('my-alarm', { delayInMinutes: 1 });
        alarms._fire('my-alarm');
        expect(seen).toEqual(['my-alarm']);
    });

    it('clear removes the alarm from _pending', async () => {
        const alarms = createMockAlarms();
        alarms.create('x', {});
        expect(alarms._pending()).toHaveLength(1);
        await alarms.clear('x');
        expect(alarms._pending()).toHaveLength(0);
    });

    it('clearAll empties the pending list', async () => {
        const alarms = createMockAlarms();
        alarms.create('a', {});
        alarms.create('b', {});
        await alarms.clearAll();
        expect(alarms._pending()).toHaveLength(0);
    });

    it('getAll returns all pending alarms', async () => {
        const alarms = createMockAlarms({ now: () => 0 });
        alarms.create('a', { delayInMinutes: 1 });
        alarms.create('b', { periodInMinutes: 2 });
        const all = await alarms.getAll();
        expect(all).toHaveLength(2);
        expect(all.map(a => a.name).toSorted((x, y) => x.localeCompare(y))).toEqual(['a', 'b']);
    });

    it('removeListener stops the callback from receiving future firings', () => {
        const alarms = createMockAlarms();
        const calls: string[] = [];
        const cb = (a: { name: string }): void => {
            calls.push(a.name);
        };
        alarms.onAlarm.addListener(cb);
        alarms._fire('x');
        alarms.onAlarm.removeListener(cb);
        alarms._fire('x');
        expect(calls).toEqual(['x']); // only the first firing
    });
});
