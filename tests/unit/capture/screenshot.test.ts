/**
 * Tests for `captureTabScreenshot` — the primitive behind both the
 * `computer.screenshot` and `gif_creator` capture paths.
 *
 * The H-01 fix added pre-capture tab/window activation so screenshots taken
 * against a non-frontmost `tabId` capture the requested tab instead of
 * whichever happens to be active. The N-01 follow-up added a verify-and-
 * retry loop on top so multi-agent foreground contention doesn't cause us
 * to capture the wrong tab. These tests pin both behaviours.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { missingTabError } from '../../helpers/mock-browser';
import { TabActivationLostError, TabNotFoundError } from '@/errors';
import {
    captureTabScreenshot,
    resetImageStoreForTesting,
    resolveImageBytes
} from '@/extension/capture';

interface Call<P> { tabId?: number, windowId?: number, props: P }

interface FakeBrowser {
    tabs: {
        get:               (tabId: number) => Promise<{ windowId?: number }>
        captureVisibleTab: (windowId: number | undefined, options: { format?: 'png' | 'jpeg' }) => Promise<string>
        update:            (tabId: number, props: { active?: boolean }) => Promise<unknown>
        query?:            (info: { active?: boolean, windowId?: number }) => Promise<{ id?: number }[]>
    }
    windows: {
        update: (windowId: number, props: { focused?: boolean }) => Promise<unknown>
    }
    calls: {
        get:           number[]
        update:        Call<{ active?: boolean }>[]
        windowsUpdate: Call<{ focused?: boolean }>[]
        capture:       (number | undefined)[]
        query:         { active?: boolean, windowId?: number }[]
    }
}

interface FakeBrowserOpts {
    tabs?:                 { id: number, windowId: number }[]
    /** Make tabs.update reject because the tab vanished (Safari-style message), so `tabs.get` no longer finds it. */
    updateRejectNoTab?:    boolean
    /** Make tabs.update reject for a reason other than a vanished tab. */
    updateRejects?:        boolean
    /** Make windows.update throw to simulate sandbox failure. */
    windowsUpdateThrows?:  boolean
    /**
     * Per-call queue for `tabs.query({active:true,windowId})`. Each call
     * shifts the head; if exhausted, returns the head of the most recent
     * entry. Each entry is the `id` of the active tab to report (or
     * `undefined` for "no active tab"). Lets tests simulate N-01 races —
     * "wrong tab on attempt 1, right tab on attempt 2".
     */
    activeTabSequence?:    (number | undefined)[]
    /**
     * Make `tabs.query` itself throw — used to test the verify-failure
     * fallthrough (treated as a mismatch, loop keeps retrying).
     */
    queryThrows?:          boolean
    /**
     * If set, omit `tabs.query` from the runtime surface — tests the
     * minimal-browser fallthrough to H-01-only behaviour.
     */
    omitQuery?:            boolean
    /**
     * If set, `captureVisibleTab` throws this error message. Used to test
     * the defense-in-depth activeTab-permission path.
     */
    captureThrowsMessage?: string
}

function makeBrowser(opts: FakeBrowserOpts = {}): FakeBrowser {
    const tabs = opts.tabs ?? [{ id: 1, windowId: 100 }];
    const calls: FakeBrowser['calls'] = {
        get: [], update: [], windowsUpdate: [], capture: [], query: [],
    };
    const queryQueue = opts.activeTabSequence === undefined ? undefined : [...opts.activeTabSequence];
    const browser: FakeBrowser = {
        tabs: {
            get(tabId) {
                calls.get.push(tabId);
                const tab = tabs.find(t => t.id === tabId);
                if(tab === undefined) {
                    return Promise.reject(missingTabError(tabId));
                }
                return Promise.resolve({ windowId: tab.windowId });
            },
            captureVisibleTab(windowId, _options) {
                calls.capture.push(windowId);
                if(opts.captureThrowsMessage !== undefined) {
                    return Promise.reject(new Error(opts.captureThrowsMessage));
                }
                return Promise.resolve('data:image/png;base64,AAA');
            },
            update(tabId, props) {
                calls.update.push({ tabId, props });
                if(opts.updateRejectNoTab === true) {
                    // The tab vanished: `tabs.get` no longer finds it.
                    tabs.splice(0);
                    return Promise.reject(missingTabError(tabId));
                }
                if(opts.updateRejects === true) {
                    return Promise.reject(new Error('Safari is not focused'));
                }
                return Promise.resolve(undefined);
            },
        },
        windows: {
            update(windowId, props) {
                calls.windowsUpdate.push({ windowId, props });
                if(opts.windowsUpdateThrows === true) {
                    return Promise.reject(new Error('focus failed'));
                }
                return Promise.resolve(undefined);
            },
        },
        calls,
    };
    if(opts.omitQuery !== true) {
        browser.tabs.query = (info) => {
            calls.query.push(info);
            if(opts.queryThrows === true) {
                return Promise.reject(new Error('query failed'));
            }
            // Per-call queue: each call shifts; when exhausted, repeat the
            // last entry so the loop has a stable "current state" view.
            let activeId: number | undefined;
            if(queryQueue !== undefined && queryQueue.length > 0) {
                activeId = queryQueue.shift();
            } else if(opts.activeTabSequence !== undefined && opts.activeTabSequence.length > 0) {
                activeId = opts.activeTabSequence[opts.activeTabSequence.length - 1];
            } else {
                // Default: report the requested tab as the active one so
                // existing tests (which don't supply a sequence) keep
                // single-shot semantics.
                activeId = info.windowId === 100 ? 1 : undefined;
            }
            return Promise.resolve(activeId === undefined ? [] : [{ id: activeId }]);
        };
    }
    return browser;
}

/** Test seam: a sleep that resolves immediately so retry backoffs are
 *  deterministic. Captures sleep durations for assertion. */
function makeFakeSleep(): { sleep: (ms: number) => Promise<void>, calls: number[] } {
    const calls: number[] = [];
    return {
        sleep(ms) {
            calls.push(ms);
            return Promise.resolve();
        },
        calls,
    };
}

describe('captureTabScreenshot — H-01 pre-capture activation', () => {
    it('activates the tab and focuses its window before capturing', async () => {
        const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }] });
        const fakeSleep = makeFakeSleep();
        const result = await captureTabScreenshot(browser, 1, { sleep: fakeSleep.sleep });

        // Order: get → tabs.update → windows.update → tabs.query (verify) → captureVisibleTab.
        expect(browser.calls.get).toEqual([1]);
        expect(browser.calls.update).toEqual([{ tabId: 1, props: { active: true } }]);
        expect(browser.calls.windowsUpdate).toEqual([{ windowId: 100, props: { focused: true } }]);
        expect(browser.calls.query).toEqual([{ active: true, windowId: 100 }]);
        expect(browser.calls.capture).toEqual([100]);

        // No retry → no sleep.
        expect(fakeSleep.calls).toEqual([]);

        // Capture result shape.
        expect(result.format).toBe('png');
        expect(result.dataUrl).toBe('data:image/png;base64,AAA');
        expect(result.imageId).toMatch(/^img_/);
    });

    it('throws TabNotFoundError if tabs.update reports the tab vanished mid-call', async () => {
        // Race: tabs.get succeeded but the tab was closed before tabs.update
        // could fire. The error path must map to TabNotFoundError so the
        // model sees the same code it would have if tabs.get had failed.
        const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }], updateRejectNoTab: true });
        await expect(captureTabScreenshot(browser, 1))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('a tabs.update rejection for a tab that still exists is non-fatal: the capture goes ahead', async () => {
        const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }], updateRejects: true });
        const result = await captureTabScreenshot(browser, 1, { sleep: makeFakeSleep().sleep });
        expect(result.dataUrl).toBe('data:image/png;base64,AAA');
        // Probed once up front, once more after the failed update.
        expect(browser.calls.get).toEqual([1, 1]);
    });

    it('throws TabNotFoundError for a missing tab whose rejection is Safari-worded (not Chrome\'s "no tab with id")', async () => {
        const browser = makeBrowser({ tabs: [] });
        const err = await captureTabScreenshot(browser, 7).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TabNotFoundError);
        expect(missingTabError(7).message).not.toMatch(/no tab with id/i);
    });

    it('proceeds with capture even when windows.update fails (best-effort)', async () => {
        // A windows.update failure is non-fatal — the worst case is the
        // captured window isn't actually frontmost, but we've already done
        // the tabs.update activation which is the most important step.
        const browser = makeBrowser({
            tabs:                [{ id: 1, windowId: 100 }],
            windowsUpdateThrows: true,
        });
        const result = await captureTabScreenshot(browser, 1);
        expect(result.dataUrl).toBe('data:image/png;base64,AAA');
        // We tried to focus the window (and observed the failure).
        expect(browser.calls.windowsUpdate).toEqual([{ windowId: 100, props: { focused: true } }]);
        // Capture still happened (verify reported tab 1 active by default).
        expect(browser.calls.capture).toEqual([100]);
    });

    it('throws TabNotFoundError when tabs.get reports no such tab', async () => {
        const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }] });
        await expect(captureTabScreenshot(browser, 999))
            .rejects.toBeInstanceOf(TabNotFoundError);
        // No activation attempts should have been recorded.
        expect(browser.calls.update).toEqual([]);
        expect(browser.calls.windowsUpdate).toEqual([]);
    });

    it('falls back to plain capture when tabs.update is absent', async () => {
        // Minimal browser surface (e.g. older test harness): only
        // tabs.get/captureVisibleTab. No tabs.update, no windows.update, no
        // tabs.query. The H-01 activation + N-01 verify are both best-effort
        // enhancements — capture must still succeed.
        const minimalBrowser = {
            tabs: {
                get:               (_tabId: number) => Promise.resolve({ windowId: 100 }),
                captureVisibleTab: (_w: number | undefined, _o: { format?: 'png' | 'jpeg' }) =>
                    Promise.resolve('data:image/png;base64,YYY'),
            },
        };
        const result = await captureTabScreenshot(minimalBrowser, 1);
        expect(result.dataUrl).toBe('data:image/png;base64,YYY');
    });

    it('skips the verify loop when tabs.query is absent (H-01-only fallback)', async () => {
        // tabs.update + windows.update exist but tabs.query does not —
        // simulates an older polyfill / minimal harness. Behaviour should
        // collapse to the pre-N-01 single-shot activation: one update, one
        // windows.update, no query, immediate capture.
        const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }], omitQuery: true });
        const result = await captureTabScreenshot(browser, 1);
        expect(result.dataUrl).toBe('data:image/png;base64,AAA');
        expect(browser.calls.update).toHaveLength(1);
        expect(browser.calls.windowsUpdate).toHaveLength(1);
        expect(browser.calls.query).toEqual([]);
        expect(browser.calls.capture).toEqual([100]);
    });
});

describe('captureTabScreenshot — N-01 verify-and-retry under multi-agent contention', () => {
    it('retries when verify reports a different tab is active, then succeeds', async () => {
        // Sibling agent wins the race on attempt 1 (active = tab 2), but
        // releases foreground by attempt 2 (active = tab 1). The retry
        // backoff fires once between the two attempts.
        const browser = makeBrowser({
            tabs:              [{ id: 1, windowId: 100 }, { id: 2, windowId: 100 }],
            activeTabSequence: [2, 1],
        });
        const fakeSleep = makeFakeSleep();
        const result = await captureTabScreenshot(browser, 1, { sleep: fakeSleep.sleep });

        // Two activate cycles, two verify queries, one capture.
        expect(browser.calls.update).toHaveLength(2);
        expect(browser.calls.windowsUpdate).toHaveLength(2);
        expect(browser.calls.query).toHaveLength(2);
        expect(browser.calls.capture).toEqual([100]);

        // Exactly one backoff between the two attempts.
        expect(fakeSleep.calls).toEqual([50]);

        // Successful capture result.
        expect(result.dataUrl).toBe('data:image/png;base64,AAA');
    });

    it('raises tab_activation_lost after N=3 verify mismatches', async () => {
        // Sibling agent never releases foreground — every verify reports
        // tab 2 active. We must give up after the third attempt with the
        // canonical envelope shape.
        const browser = makeBrowser({
            tabs:              [{ id: 1, windowId: 100 }, { id: 2, windowId: 100 }],
            activeTabSequence: [2, 2, 2],
        });
        const fakeSleep = makeFakeSleep();
        await expect(captureTabScreenshot(browser, 1, { sleep: fakeSleep.sleep }))
            .rejects.toBeInstanceOf(TabActivationLostError);

        // Three activate cycles, three verifies, NO capture (we never
        // observed a verify success, so captureVisibleTab is never called).
        expect(browser.calls.update).toHaveLength(3);
        expect(browser.calls.query).toHaveLength(3);
        expect(browser.calls.capture).toEqual([]);

        // Backoff fires between attempts only (n-1 sleeps).
        expect(fakeSleep.calls).toEqual([50, 50]);
    });

    it('error envelope carries requestedTabId and actuallyActiveTabId', async () => {
        // After the loop exhausts retries the error's wire shape must
        // expose the requested vs. observed tab ids so the model can tell
        // the user/orchestrator who won the race.
        const browser = makeBrowser({
            tabs:              [{ id: 1, windowId: 100 }, { id: 7, windowId: 100 }],
            activeTabSequence: [7, 7, 7],
        });
        const fakeSleep = makeFakeSleep();
        try {
            await captureTabScreenshot(browser, 1, { sleep: fakeSleep.sleep });
            throw new Error('expected TabActivationLostError');
        } catch (err) {
            expect(err).toBeInstanceOf(TabActivationLostError);
            const e = err as TabActivationLostError;
            expect(e.code).toBe('tab_activation_lost');
            expect(e.message).toContain('Could not maintain target tab');
            // .data is the open-shape extras bag.
            expect(e.data).toEqual({ requestedTabId: 1, actuallyActiveTabId: 7 });

            // toJSON() produces the canonical wire shape
            // {code, message, data: {...extras}}. No `requires` here —
            // this isn't a capability-missing error.
            const wire = e.toJSON();
            expect(wire.code).toBe('tab_activation_lost');
            expect(wire.message).toContain('Could not maintain target tab');
            expect(wire.requires).toBeUndefined();
            expect(wire.data).toEqual({ requestedTabId: 1, actuallyActiveTabId: 7 });
        }
    });

    it('treats query failures as verify mismatches (loop continues to retry)', async () => {
        // A tabs.query rejection mid-loop must not crash — it's a verify
        // miss, so the loop should retry. With queryThrows for all three
        // attempts we exhaust retries and surface tab_activation_lost with
        // actuallyActiveTabId undefined (we never got a valid query response).
        const browser = makeBrowser({
            tabs:        [{ id: 1, windowId: 100 }],
            queryThrows: true,
        });
        const fakeSleep = makeFakeSleep();
        try {
            await captureTabScreenshot(browser, 1, { sleep: fakeSleep.sleep });
            throw new Error('expected TabActivationLostError');
        } catch (err) {
            expect(err).toBeInstanceOf(TabActivationLostError);
            const e = err as TabActivationLostError;
            expect(e.data).toEqual({ requestedTabId: 1, actuallyActiveTabId: undefined });
        }
        expect(browser.calls.query).toHaveLength(3);
        expect(browser.calls.capture).toEqual([]);
    });

    it('raises tab_activation_lost when captureVisibleTab itself reports activeTab-permission error after a successful verify (defense in depth)', async () => {
        // Verify reports the right tab, but between verify and capture a
        // sibling agent steals foreground — captureVisibleTab fails with
        // the canonical Safari error from the N-01 E2E re-run. The
        // dispatcher must surface tab_activation_lost rather than letting
        // the raw error bubble.
        const browser = makeBrowser({
            tabs:                 [{ id: 1, windowId: 100 }],
            activeTabSequence:    [1],
            captureThrowsMessage: 'Invalid call to tabs.captureVisibleTab(). Either the \'activeTab\' permission or granted host permissions for the current website are required.',
        });
        const fakeSleep = makeFakeSleep();
        try {
            await captureTabScreenshot(browser, 1, { sleep: fakeSleep.sleep });
            throw new Error('expected TabActivationLostError');
        } catch (err) {
            expect(err).toBeInstanceOf(TabActivationLostError);
            const e = err as TabActivationLostError;
            expect(e.code).toBe('tab_activation_lost');
            expect(e.data).toEqual({ requestedTabId: 1, actuallyActiveTabId: 1 });
        }
        // Verify ran, capture was attempted once and failed.
        expect(browser.calls.query).toHaveLength(1);
        expect(browser.calls.capture).toEqual([100]);
    });

    it('does not raise tab_activation_lost for non-activeTab-permission capture errors', async () => {
        // Defense-in-depth heuristic must NOT swallow unrelated capture
        // failures (e.g. a transient runtime error). Anything other than
        // the activeTab-permission text bubbles up verbatim.
        const browser = makeBrowser({
            tabs:                 [{ id: 1, windowId: 100 }],
            activeTabSequence:    [1],
            captureThrowsMessage: 'Some other runtime error',
        });
        await expect(captureTabScreenshot(browser, 1, { sleep: makeFakeSleep().sleep }))
            .rejects.toThrow('Some other runtime error');
    });
});

describe('captureTabScreenshot — in-session imageId byte store', () => {
    afterEach(() => {
        resetImageStoreForTesting();
    });

    it('retains the captured dataUrl so resolveImageBytes returns it by imageId', async () => {
        const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }] });
        const result = await captureTabScreenshot(browser, 1, { sleep: makeFakeSleep().sleep });
        // The minted imageId resolves back to the exact captured PNG dataUrl.
        expect(resolveImageBytes(result.imageId)).toBe(result.dataUrl);
    });

    it('retains bytes for the no-verify (no tabs.query) capture path too', async () => {
        const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }], omitQuery: true });
        const result = await captureTabScreenshot(browser, 1);
        expect(resolveImageBytes(result.imageId)).toBe(result.dataUrl);
    });

    it('returns undefined for an imageId that was never minted', () => {
        expect(resolveImageBytes('img_never_minted')).toBeUndefined();
    });

    it('resetImageStoreForTesting drops retained bytes', async () => {
        const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }] });
        const result = await captureTabScreenshot(browser, 1, { sleep: makeFakeSleep().sleep });
        expect(resolveImageBytes(result.imageId)).toBe(result.dataUrl);
        resetImageStoreForTesting();
        expect(resolveImageBytes(result.imageId)).toBeUndefined();
    });
});
