import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildTabsCloseHandler } from '@/extension/tabs';

describe('tabs_close_mcp', () => {
    it('closes a tab and returns { tabId, closed: true }', async () => {
        const browser = createMockBrowserApi({
            tabs: [{ id: 7, windowId: 1, index: 0, url: 'about:blank', title: '', active: true }],
        });
        const handler = buildTabsCloseHandler(browser);
        const result = await handler({ tabId: 7 }, {});
        expect(result).toEqual({ tabId: 7, closed: true });
        expect(browser.calls.remove).toEqual([7]);
    });

    it('throws TabNotFoundError for nonexistent tab', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsCloseHandler(browser);
        await expect(handler({ tabId: 999 }, {})).rejects.toBeInstanceOf(TabNotFoundError);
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
