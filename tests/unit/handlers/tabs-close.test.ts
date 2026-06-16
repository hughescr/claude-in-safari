import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { ErrorCode, InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildTabsCloseHandler } from '@/extension/tabs';

describe('tabs_close', () => {
    it('closes a tab and returns { tabId, closed: true }', async () => {
        const browser = createMockBrowserApi({
            tabs: [{ id: 7, windowId: 1, index: 0, url: 'about:blank', title: '', active: true }],
        });
        const handler = buildTabsCloseHandler(browser);
        const result = await handler({ tabId: 7 }, {});
        expect(result).toEqual({ tabId: 7, closed: true });
        // Existence probe runs first, then the remove.
        expect(browser.calls.get).toEqual([7]);
        expect(browser.calls.remove).toEqual([7]);
    });

    it('throws TabNotFoundError for nonexistent tab (existence probe, not message-match)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsCloseHandler(browser);
        await expect(handler({ tabId: 999 }, {})).rejects.toBeInstanceOf(TabNotFoundError);
        // The probe rejects before the mutating call, so `remove` is never reached.
        expect(browser.calls.get).toEqual([999]);
        expect(browser.calls.remove).toEqual([]);
    });

    it('maps an unknown tab to tab_not_found even when the browser rejection is a NON-Chrome message', async () => {
        // Regression guard for the Safari divergence: the previous
        // implementation only mapped to TabNotFoundError when `tabs.remove`
        // rejected with `/no tab with id/i`. Safari rejects an already-closed
        // tab with a different string, so message-matching surfaced
        // internal_error. The positive `tabs.get` probe is message-agnostic.
        let removeCalled = false;
        const browser = {
            tabs: {
                get:    (_tabId: number) => Promise.reject(new Error('Extension does not have access to this frame')),
                remove: () => {
                    removeCalled = true;
                    return Promise.resolve();
                },
                query:  () => Promise.resolve([]),
                create: () => Promise.resolve({}),
            },
            windows: { create: () => Promise.resolve({}) },
        };
        const handler = buildTabsCloseHandler(browser);
        const err = await handler({ tabId: 42 }, {})
            .then((): unknown => { throw new Error('should have thrown'); })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TabNotFoundError);
        expect((err as TabNotFoundError).code).toBe(ErrorCode.TabNotFound);
        expect(removeCalled).toBe(false);
    });

    it('maps a `tabs.get` that RESOLVES to undefined (polyfill no-throw) to tab_not_found', async () => {
        let removeCalled = false;
        const browser = {
            tabs: {
                get:    (_tabId: number) => Promise.resolve(undefined),
                remove: () => {
                    removeCalled = true;
                    return Promise.resolve();
                },
                query:  () => Promise.resolve([]),
                create: () => Promise.resolve({}),
            },
            windows: { create: () => Promise.resolve({}) },
        };
        const handler = buildTabsCloseHandler(browser);
        await expect(handler({ tabId: 7 }, {})).rejects.toBeInstanceOf(TabNotFoundError);
        expect(removeCalled).toBe(false);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsCloseHandler(browser);
        await expect(handler({}, {})).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for non-integer tabId', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsCloseHandler(browser);
        await expect(handler({ tabId: 'abc' }, {})).rejects.toBeInstanceOf(InvalidParamsError);
        await expect(handler({ tabId: 1.5 }, {})).rejects.toBeInstanceOf(InvalidParamsError);
    });
});
