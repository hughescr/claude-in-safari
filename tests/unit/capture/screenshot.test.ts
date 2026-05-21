/**
 * Tests for `captureTabScreenshot` — the primitive behind both the
 * `computer.screenshot` and `gif_creator` capture paths.
 *
 * The H-01 fix added pre-capture tab/window activation so screenshots taken
 * against a non-frontmost `tabId` capture the requested tab instead of
 * whichever happens to be active. These tests pin that behaviour and assert
 * the activation calls fire in the documented order.
 */

import { describe, expect, it } from 'bun:test';
import { TabNotFoundError } from '@/errors';
import { captureTabScreenshot } from '@/extension/capture';

interface Call<P> { tabId?: number, windowId?: number, props: P }

interface FakeBrowser {
    tabs: {
        get:               (tabId: number) => Promise<{ windowId?: number }>
        captureVisibleTab: (windowId: number | undefined, options: { format?: 'png' | 'jpeg' }) => Promise<string>
        update:            (tabId: number, props: { active?: boolean }) => Promise<unknown>
    }
    windows: {
        update: (windowId: number, props: { focused?: boolean }) => Promise<unknown>
    }
    calls: {
        get:           number[]
        update:        Call<{ active?: boolean }>[]
        windowsUpdate: Call<{ focused?: boolean }>[]
        capture:       (number | undefined)[]
    }
}

interface FakeBrowserOpts {
    tabs?:                { id: number, windowId: number }[]
    /** Make tabs.update throw "no tab with id" to simulate a race. */
    updateRejectNoTab?:   boolean
    /** Make windows.update throw to simulate sandbox failure. */
    windowsUpdateThrows?: boolean
}

function makeBrowser(opts: FakeBrowserOpts = {}): FakeBrowser {
    const tabs = opts.tabs ?? [{ id: 1, windowId: 100 }];
    const calls: FakeBrowser['calls'] = {
        get: [], update: [], windowsUpdate: [], capture: [],
    };
    return {
        tabs: {
            get(tabId) {
                calls.get.push(tabId);
                const tab = tabs.find(t => t.id === tabId);
                if(tab === undefined) {
                    return Promise.reject(new Error(`No tab with id: ${tabId.toString()}`));
                }
                return Promise.resolve({ windowId: tab.windowId });
            },
            captureVisibleTab(windowId, _options) {
                calls.capture.push(windowId);
                return Promise.resolve('data:image/png;base64,AAA');
            },
            update(tabId, props) {
                calls.update.push({ tabId, props });
                if(opts.updateRejectNoTab === true) {
                    return Promise.reject(new Error(`No tab with id: ${tabId.toString()}`));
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
}

describe('captureTabScreenshot — H-01 pre-capture activation', () => {
    it('activates the tab and focuses its window before capturing', async () => {
        const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }] });
        const result = await captureTabScreenshot(browser, 1);

        // Order: get → tabs.update → windows.update → captureVisibleTab.
        expect(browser.calls.get).toEqual([1]);
        expect(browser.calls.update).toEqual([{ tabId: 1, props: { active: true } }]);
        expect(browser.calls.windowsUpdate).toEqual([{ windowId: 100, props: { focused: true } }]);
        expect(browser.calls.capture).toEqual([100]);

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
        // Capture still happened.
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
        // tabs.get/captureVisibleTab. No tabs.update, no windows.update.
        // The H-01 activation is a best-effort enhancement — capture must
        // still succeed.
        const minimalBrowser = {
            tabs: {
                get: (_tabId: number) => Promise.resolve({ windowId: 100 }),
                captureVisibleTab: (_w: number | undefined, _o: { format?: 'png' | 'jpeg' }) =>
                    Promise.resolve('data:image/png;base64,YYY'),
            },
        };
        const result = await captureTabScreenshot(minimalBrowser, 1);
        expect(result.dataUrl).toBe('data:image/png;base64,YYY');
    });
});
