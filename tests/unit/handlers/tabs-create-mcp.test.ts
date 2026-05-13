import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { buildTabsCreateHandler } from '@/extension/tabs';

describe('tabs_create_mcp', () => {
    it('creates a new tab and returns its identifying fields', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsCreateHandler(browser);
        const result = await handler({}, {});
        expect(result.tabId).toBeGreaterThan(0);
        expect(result.windowId).toBe(1);
        expect(result.index).toBeGreaterThanOrEqual(0);
        expect(typeof result.url).toBe('string');
        expect(browser.calls.create).toHaveLength(1);
    });

    it('passes empty props to browser.tabs.create (no MCP tab group concept on Safari)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildTabsCreateHandler(browser);
        await handler({}, {});
        expect(browser.calls.create[0]).toEqual({});
    });

    it('returns the browser-assigned tab id, not a hardcoded value', async () => {
        const browser = createMockBrowserApi({
            tabs: [
                { id: 5, windowId: 1, index: 0, url: 'about:blank', title: '', active: true },
            ],
        });
        const handler = buildTabsCreateHandler(browser);
        const result = await handler({}, {});
        expect(result.tabId).toBe(6);
    });
});
