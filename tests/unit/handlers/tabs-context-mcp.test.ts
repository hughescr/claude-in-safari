import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { InvalidParamsError } from '@/errors';
import { buildTabsContextHandler } from '@/extension/tabs';

describe('tabs_context_mcp', () => {
    it('returns all open tabs as a tab list', async () => {
        const browser = createMockBrowserApi({
            tabs: [
                { id: 1, windowId: 1, index: 0, url: 'https://a.com', title: 'A', active: true },
                { id: 2, windowId: 1, index: 1, url: 'https://b.com', title: 'B', active: false },
            ],
        });
        const handler = buildTabsContextHandler(browser);
        const result = await handler({}, {});
        expect(result.tabs).toHaveLength(2);
        expect(result.tabs[0]).toEqual({
            tabId: 1, windowId: 1, index: 0, url: 'https://a.com', title: 'A', active: true,
        });
    });

    it('accepts no params at all', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsContextHandler(browser);
        const result = await handler(undefined, {});
        expect(result.tabs).toHaveLength(0);
    });

    it('createIfEmpty=true creates a tab when none exist', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsContextHandler(browser);
        const result = await handler({ createIfEmpty: true }, {});
        expect(result.tabs).toHaveLength(1);
        expect(browser.calls.create).toHaveLength(1);
    });

    it('createIfEmpty has no effect when tabs already exist', async () => {
        const browser = createMockBrowserApi({
            tabs: [{ id: 1, windowId: 1, index: 0, url: 'https://x.com', title: 'X', active: true }],
        });
        const handler = buildTabsContextHandler(browser);
        const result = await handler({ createIfEmpty: true }, {});
        expect(result.tabs).toHaveLength(1);
        expect(browser.calls.create).toHaveLength(0);
    });

    it('throws InvalidParamsError for non-boolean createIfEmpty', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsContextHandler(browser);
        await expect(handler({ createIfEmpty: 'yes' }, {})).rejects.toBeInstanceOf(InvalidParamsError);
    });
});
