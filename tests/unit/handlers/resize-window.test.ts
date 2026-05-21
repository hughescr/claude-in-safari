import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildResizeWindowHandler } from '@/extension/tabs';

describe('resize_window', () => {
    const baseTab = { id: 1, windowId: 7, index: 0, url: '', title: '', active: true };

    it('resizes the window for a given tab', async () => {
        const browser = createMockBrowserApi({ tabs: [baseTab] });
        const handler = buildResizeWindowHandler(browser);
        const result = await handler({ tabId: 1, width: 1200, height: 800 }, {});
        expect(result).toEqual({ windowId: 7, width: 1200, height: 800 });
        expect(browser.calls.windowsUpdate).toEqual([{ windowId: 7, props: { width: 1200, height: 800 } }]);
    });

    it('throws TabNotFoundError when tab does not exist', async () => {
        const browser = createMockBrowserApi();
        const handler = buildResizeWindowHandler(browser);
        await expect(handler({ tabId: 99, width: 800, height: 600 }, {}))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const browser = createMockBrowserApi();
        const handler = buildResizeWindowHandler(browser);
        await expect(handler({ width: 800, height: 600 }, {})).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for non-positive width', async () => {
        const browser = createMockBrowserApi();
        const handler = buildResizeWindowHandler(browser);
        await expect(handler({ tabId: 1, width: 0, height: 600 }, {})).rejects.toBeInstanceOf(InvalidParamsError);
        await expect(handler({ tabId: 1, width: -1, height: 600 }, {})).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for non-positive height', async () => {
        const browser = createMockBrowserApi();
        const handler = buildResizeWindowHandler(browser);
        await expect(handler({ tabId: 1, width: 800, height: 0 }, {})).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('L-EA: success-shape lock — returns {windowId, width, height} with the WebExtension fallback dimensions, and calls browser.windows.update exactly once', async () => {
        // Pass-2 E2E observation (L-EA): the L-01 spec said resize_window was a
        // NotSupportedError stub, but the implementation is reachable from
        // dispatch and works against `browser.windows.update`. Lock the
        // success shape here so a future refactor cannot regress this back
        // into a stub silently. The Swift native path (AppleScript
        // WindowControlBridge) is the preferred production path; this test
        // covers the .appex fallback that ships in the same binary and is
        // exercised by the contract suite.
        //
        // The handler's contract: pass through whatever `browser.windows.update`
        // ACTUALLY applied (which may differ from the request, e.g. if the OS
        // clamps to screen bounds), falling back to the requested dimensions
        // only if the API returned no value. We assert both arms by faking a
        // browser whose `windows.update` returns deliberately-clamped values.
        const calls: { windowId: number, props: { width: number, height: number } }[] = [];
        const browser = {
            tabs: {
                get: async (tabId: number) => {
                    if(tabId !== 42) {
                        throw new Error('No tab with id: 42');
                    }
                    return { windowId: 99 };
                },
            },
            windows: {
                update: async (windowId: number, props: { width: number, height: number }) => {
                    calls.push({ windowId, props });
                    // Simulate the OS clamping width to a max of 1500 (e.g.
                    // because the screen is 1500px wide). The handler must
                    // surface the actually-applied dimensions, not the
                    // requested ones, so a future caller can observe the
                    // clamp.
                    return { id: windowId, width: 1500, height: props.height };
                },
            },
        };
        const handler = buildResizeWindowHandler(browser);
        const result = await handler({ tabId: 42, width: 4000, height: 800 }, {});
        // Success shape lock — keys + values.
        expect(result).toEqual({ windowId: 99, width: 1500, height: 800 });
        // browser.windows.update called exactly once with the REQUESTED
        // dimensions (the clamp happens inside the API, not before the call).
        expect(calls).toEqual([{ windowId: 99, props: { width: 4000, height: 800 } }]);
    });

    it('L-EA: success-shape lock — falls back to requested dimensions when browser.windows.update returns an empty object', async () => {
        // Some WebExtension implementations return `{}` from windows.update
        // (no echo of the applied dimensions). The handler must fall back
        // to the requested values in that case so the response is still a
        // valid success envelope rather than `{width: undefined, height:
        // undefined}` — which would crash any caller that destructures.
        const browser = {
            tabs: {
                get: async (_tabId: number) => ({ windowId: 5 }),
            },
            windows: {
                update: async (_windowId: number, _props: { width: number, height: number }) => ({}),
            },
        };
        const handler = buildResizeWindowHandler(browser);
        const result = await handler({ tabId: 1, width: 1024, height: 768 }, {});
        expect(result).toEqual({ windowId: 5, width: 1024, height: 768 });
    });
});
