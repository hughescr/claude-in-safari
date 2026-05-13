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
});
