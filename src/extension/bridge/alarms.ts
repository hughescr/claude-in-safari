/**
 * Alarm-based scheduling for the bridge layer.
 *
 * Owns the two alarm names used by `installBridgeAlarms` and registers them
 * with the browser's `alarms` API so that heartbeat ticks and reconnect
 * attempts survive idle-unload cycles of the non-persistent background page.
 *
 * ## Why alarms instead of setTimeout?
 *
 * Non-persistent background pages can be unloaded by Safari between tool
 * calls. Any `setTimeout` / `setInterval` callback scheduled before an
 * unload is silently dropped — the timer ID is gone. The `alarms` API
 * (Manifest V3) is persisted by the browser and delivered even after a
 * bg-page reload; Safari wakes the page to fire the listener.
 *
 * ## Heartbeat alarm (`BRIDGE_HEARTBEAT_ALARM`)
 *
 * Fires every `periodInMinutes: 1` (60 s). On each tick the bridge's
 * `sendHeartbeatTick()` method is called when connected; the bridge
 * handles the no-op case when not connected.
 *
 * ## Recover alarm (`BRIDGE_RECOVER_ALARM`)
 *
 * Scheduled on demand by `onLongBackoffNeeded` (wired by the caller) when
 * the reconnect backoff schedule enters its long-tail phase. Fires once
 * after a short delay and calls `bridge.connect()` if the bridge is not
 * already connected. The alarm is a one-shot (no `periodInMinutes`); the
 * caller re-schedules if needed.
 */

/** Alarm name for the periodic heartbeat tick. */
export const BRIDGE_HEARTBEAT_ALARM = 'bridge-heartbeat';

/** Alarm name for the one-shot long-tail reconnect trigger. */
export const BRIDGE_RECOVER_ALARM = 'bridge-recover';

/**
 * Minimal slice of `browser.alarms` needed by this module.
 * Defined locally to avoid importing the full `@types/chrome` surface and
 * to give the test mock a narrow, obvious target to satisfy.
 */
export interface AlarmsLike {
    create(name: string, info: { delayInMinutes?: number, periodInMinutes?: number }): void
    onAlarm: {
        addListener(callback: (alarm: { name: string }) => void): void
        removeListener(callback: (alarm: { name: string }) => void): void
    }
}

/**
 * Minimal slice of the bridge surface consumed by this module.
 * Defining it locally keeps the alarms module free of a circular import
 * on `ReconnectingBridge` — only the specific methods we call.
 */
export interface BridgeLike {
    getStatus(): string
    connect(): void
    /**
     * Send one heartbeat envelope if status === 'connected', else no-op.
     * Added in the commit that migrates the heartbeat timer (T11 commit 3);
     * callers that provide a bridge without this method are handled
     * gracefully.
     */
    sendHeartbeatTick?(): void
}

export interface InstallBridgeAlarmsOptions {
    alarms: AlarmsLike
    bridge: BridgeLike
}

/**
 * Register the bridge alarms and wire the `onAlarm` listener.
 *
 * Call once at background-page startup, after `bridge.connect()`. The
 * returned function unregisters the listener; call it in tests to clean up.
 *
 * @returns Unsubscribe function.
 */
export function installBridgeAlarms({ alarms, bridge }: InstallBridgeAlarmsOptions): () => void {
    // Register the periodic heartbeat alarm. `create` is idempotent by name:
    // if the alarm already exists from a previous bg-page load, Safari
    // replaces it. This is fine — the period is the same.
    alarms.create(BRIDGE_HEARTBEAT_ALARM, { periodInMinutes: 1 });

    const onAlarmFired = (alarm: { name: string }): void => {
        if(alarm.name === BRIDGE_HEARTBEAT_ALARM && bridge.getStatus() === 'connected') {
            bridge.sendHeartbeatTick?.();
        } else if(alarm.name === BRIDGE_RECOVER_ALARM && bridge.getStatus() !== 'connected') {
            bridge.connect();
        }
    };

    alarms.onAlarm.addListener(onAlarmFired);

    return () => {
        alarms.onAlarm.removeListener(onAlarmFired);
    };
}

/**
 * Returns a callback suitable for wiring to
 * `ReconnectingBridgeOptions.onLongBackoffNeeded`. When invoked, schedules
 * the one-shot recover alarm so that the bridge is woken up after an idle
 * period without a live setTimeout chain.
 *
 * @param alarms  The browser alarms API surface.
 * @param delayInMinutes  Delay before the recover alarm fires. Default 0.5 min (30 s).
 */
export function makeRecoverAlarmTrigger(
    alarms: AlarmsLike,
    delayInMinutes = 0.5
): () => void {
    return (): void => {
        alarms.create(BRIDGE_RECOVER_ALARM, { delayInMinutes });
    };
}
