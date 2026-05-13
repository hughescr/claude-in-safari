/**
 * Alarm-based TTL sweep scheduling for the ref-map.
 *
 * The ref-map accumulates element references (`ref_id` → CSS selector) that
 * are allocated by `read_page` / `find` and consumed by downstream tools. In
 * the worst case a long-lived background page could accumulate entries for tabs
 * that no longer exist or refs that were allocated hours ago and will never be
 * used again. A periodic TTL sweep (every 10 minutes via the alarms API)
 * prevents unbounded growth.
 *
 * ## Why alarms instead of setTimeout?
 *
 * Non-persistent MV3 background pages can be unloaded by Safari between tool
 * calls. Any `setTimeout` callback scheduled before an unload is silently
 * dropped. The `alarms` API is persisted by the browser and fires even after
 * a bg-page reload; Safari wakes the page to deliver the alarm.
 *
 * ## Integration
 *
 * Call `installRefMapAlarms` once at background-page startup, after the
 * `refMap` singleton and `refMapFlusher` are initialized. The returned
 * teardown function is used in tests to clean up between cases.
 */

import type { ExtendedRefMap } from '../dom';

/** Alarm name for the periodic ref-map TTL sweep. */
export const REFMAP_TTL_SWEEP_ALARM = 'csc:refmap:ttl-sweep';

/**
 * Minimal slice of `browser.alarms` needed by this module.
 * Includes `clear` for teardown so the alarm does not persist after the
 * background page is shut down in tests.
 */
export interface RefMapAlarmsLike {
    create(name: string, info: { delayInMinutes?: number, periodInMinutes?: number }): void
    clear(name: string): void | Promise<boolean>
    onAlarm: {
        addListener(callback: (alarm: { name: string }) => void): void
        removeListener(callback: (alarm: { name: string }) => void): void
    }
}

/**
 * Minimal flusher surface consumed by this module.
 */
export interface RefMapFlusherLike {
    schedule(): void
}

export interface InstallRefMapAlarmsOptions {
    alarms:         RefMapAlarmsLike
    refMap:         ExtendedRefMap
    refMapFlusher?: RefMapFlusherLike
    /**
     * Optional promise that resolves when the background-page startup
     * hydration is complete. When provided, the TTL-sweep alarm handler
     * awaits this promise before sweeping — ensuring freshly-restored old
     * entries are not immediately evicted. If absent, the sweep runs
     * immediately (fine for test environments where hydration is synchronous).
     */
    readyPromise?:  Promise<void>
}

/**
 * Register the ref-map TTL sweep alarm and wire the `onAlarm` listener.
 *
 * Call once at background-page startup. The returned function removes the
 * listener and clears the alarm; call it in tests to clean up between cases.
 *
 * @returns Teardown function.
 */
export function installRefMapAlarms({ alarms, refMap, refMapFlusher, readyPromise }: InstallRefMapAlarmsOptions): () => void {
    // `create` is idempotent by name: if the alarm already exists from a
    // previous bg-page load, Safari replaces it. This is fine — the period
    // is the same.
    alarms.create(REFMAP_TTL_SWEEP_ALARM, { periodInMinutes: 10 });

    // Hoisted to `installRefMapAlarms` scope so `unicorn/consistent-function-scoping`
    // is satisfied: `doSweep` only closes over variables from this function's
    // scope (not from the inner alarm handler closure).
    const doSweep = (): void => {
        refMap.sweepExpired(Date.now());
        refMapFlusher?.schedule();
    };

    const onAlarmFired = (alarm: { name: string }): void => {
        if(alarm.name !== REFMAP_TTL_SWEEP_ALARM) {
            return;
        }
        // Gate the sweep on hydration completion so freshly-restored entries
        // are not immediately evicted by a sweep that fires before `allocateAt`
        // has finished restoring them.
        //
        // Use a rejection-safe gate: if readyPromise rejects (e.g. the storage
        // backend threw during hydration), we still run the sweep. A failed
        // hydrate does not disable TTL cleanup for the remainder of the bg-page
        // lifetime — that would silently allow unbounded ref-map growth.
        if(readyPromise === undefined) {
            doSweep();
        } else {
            void (async () => {
                try {
                    await readyPromise;
                } catch{
                    // Hydrate failed — sweep anyway. TTL cleanup is still
                    // useful on partially-restored state. No structured logger
                    // is wired at this layer (no-raw-console). The rejection
                    // is silently swallowed in both this consumer and the
                    // hydratePromise backstop at index.ts:~191. A failed
                    // hydrate just means the in-memory refMap is empty until
                    // next allocation, which is benign (refs are ephemeral).
                }
                doSweep();
            })();
        }
    };

    alarms.onAlarm.addListener(onAlarmFired);

    return (): void => {
        alarms.onAlarm.removeListener(onAlarmFired);
        void alarms.clear(REFMAP_TTL_SWEEP_ALARM);
    };
}
