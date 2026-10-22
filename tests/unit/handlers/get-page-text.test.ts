import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefMap } from '../../helpers/ref-map';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildGetPageTextHandler, refMap } from '@/extension/dom';

isolateRefMap();

const TEST_CTX = { mcpUuid: 'A1B2C3D4E5F6' };

describe('get_page_text', () => {
    it('returns text/url/title and a truncated flag', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: { text: 'hello', url: 'https://x.com', title: 'X', truncated: false },
            }],
        });
        const handler = buildGetPageTextHandler({ browser, refMap });
        const result = await handler({ tabId: 1 }, TEST_CTX);
        expect(result).toEqual({ text: 'hello', url: 'https://x.com', title: 'X', truncated: false });
    });

    it('passes maxChars to the injected function', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: { text: '', url: '', title: '', truncated: false },
            }],
        });
        const handler = buildGetPageTextHandler({ browser, refMap });
        await handler({ tabId: 1 }, TEST_CTX);
        const args = browser.calls.executeScript[0]?.args[0] as { maxChars: number } | undefined;
        expect(args?.maxChars).toBe(100_000);
    });

    it('throws TabNotFoundError when tab does not exist', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => Promise.reject(new Error('No tab with id: 99')),
        });
        const handler = buildGetPageTextHandler({ browser, refMap });
        await expect(handler({ tabId: 99 }, TEST_CTX)).rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const browser = createMockBrowserApi();
        const handler = buildGetPageTextHandler({ browser, refMap });
        await expect(handler({}, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('flags truncation when the page exceeds the cap', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: { text: 'big', url: 'https://x.com', title: '', truncated: true },
            }],
        });
        const handler = buildGetPageTextHandler({ browser, refMap });
        const result = await handler({ tabId: 1 }, TEST_CTX);
        expect(result.truncated).toBe(true);
    });
});
