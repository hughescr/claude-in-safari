import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi, type MockTabRecord } from '../../helpers/mock-browser';
import { InvalidParamsError } from '@/errors';
import { buildTabsContextHandler } from '@/extension/tabs';

describe('tabs_context', () => {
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

    it('createIfEmpty=true opens a NEW WINDOW (not a same-window tab) when none exist', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsContextHandler(browser);
        const result = await handler({ createIfEmpty: true }, {});
        expect(result.tabs).toHaveLength(1);
        // The fix: createIfEmpty must spawn a new Window via windows.create,
        // never a same-window tab via tabs.create.
        expect(browser.calls.windowsCreate).toHaveLength(1);
        expect(browser.calls.create).toHaveLength(0);
        // The returned entry is the new window's empty tab.
        const created = result.tabs[0];
        expect(created?.url).toBe('about:blank');
        expect(created?.active).toBe(true);
    });

    it('createIfEmpty=true triggers when only id-less half-realized tabs exist', async () => {
        // tabs.query reports a tab, but it has no usable id, so shapeContextEntry
        // drops it. The old whole-profile-empty trigger (tabs.query length === 0)
        // would NOT fire here; the new shaped-entries trigger MUST. We override
        // query to return a record whose `id` is undefined (MockTabRecord can't
        // express that, so the cast is the minimal escape hatch).
        const browser = createMockBrowserApi();
        const idLessTab = { windowId: 1, index: 0, url: 'about:blank', title: '', active: true };
        browser.tabs.query = (): Promise<MockTabRecord[]> => Promise.resolve([idLessTab as unknown as MockTabRecord]);
        const handler = buildTabsContextHandler(browser);
        const result = await handler({ createIfEmpty: true }, {});
        expect(browser.calls.windowsCreate).toHaveLength(1);
        expect(result.tabs).toHaveLength(1);
    });

    it('createIfEmpty has no effect when tabs already exist', async () => {
        const browser = createMockBrowserApi({
            tabs: [{ id: 1, windowId: 1, index: 0, url: 'https://x.com', title: 'X', active: true }],
        });
        const handler = buildTabsContextHandler(browser);
        const result = await handler({ createIfEmpty: true }, {});
        expect(result.tabs).toHaveLength(1);
        expect(browser.calls.windowsCreate).toHaveLength(0);
        expect(browser.calls.create).toHaveLength(0);
    });

    it('createIfEmpty=false leaves an empty profile empty (no window created)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsContextHandler(browser);
        const result = await handler({ createIfEmpty: false }, {});
        expect(result.tabs).toHaveLength(0);
        expect(browser.calls.windowsCreate).toHaveLength(0);
    });

    it('throws InvalidParamsError for non-boolean createIfEmpty', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsContextHandler(browser);
        await expect(handler({ createIfEmpty: 'yes' }, {})).rejects.toBeInstanceOf(InvalidParamsError);
    });
});
