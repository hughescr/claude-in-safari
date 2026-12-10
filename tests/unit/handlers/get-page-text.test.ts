import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefMap } from '../../helpers/ref-map';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildGetPageTextHandler, refMap } from '@/extension/dom';
import { jsonWireWeight, wireWeight } from '@/shared';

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

    it('asks the page for the full text up to the 5,000,000-byte cap', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { text: '', url: '', title: '', truncated: false } }],
        });
        const handler = buildGetPageTextHandler({ browser, refMap });
        await handler({ tabId: 1 }, TEST_CTX);
        const args = browser.calls.executeScript[0]?.args[0] as { fullMaxBytes: number } | undefined;
        expect(args?.fullMaxBytes).toBe(5_000_000);
    });

    it('attaches _fullOutput only when truncated, and never leaks the page-world `full` key', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: {
                    text:      'big',
                    url:       'https://x.com',
                    title:     'X',
                    truncated: true,
                    full:      { text: 'big text, all of it', truncated: false },
                },
            }],
        });
        const handler = buildGetPageTextHandler({ browser, refMap });
        const result = await handler({ tabId: 1 }, TEST_CTX);
        expect(result).toEqual({
            text:        'big',
            url:         'https://x.com',
            title:       'X',
            truncated:   true,
            _fullOutput: { content: 'big text, all of it', ext: 'txt', truncated: false },
        });
    });

    it('marks the full output truncated when the page hit the full cap', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: { text: 'a', url: '', title: '', truncated: true, full: { text: 'abc', truncated: true } },
            }],
        });
        const handler = buildGetPageTextHandler({ browser, refMap });
        const result = await handler({ tabId: 1 }, TEST_CTX);
        expect(result._fullOutput?.truncated).toBe(true);
    });

    it('leaves a small page as one plain result with no side channel', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { text: 'hi', url: '', title: '', truncated: false } }],
        });
        const handler = buildGetPageTextHandler({ browser, refMap });
        const result = await handler({ tabId: 1 }, TEST_CTX);
        expect(new Set(Object.keys(result))).toEqual(new Set(['text', 'title', 'truncated', 'url']));
    });

    function truncatedPage(fullText: string): () => unknown {
        return () => [{
            result: { text: fullText.slice(0, 10), url: '', title: '', truncated: true, full: { text: fullText, truncated: false } },
        }];
    }

    it('cuts the file to a batch frame share and flags it truncated', async () => {
        const handler = buildGetPageTextHandler({ browser: createMockBrowserApi({ executeScriptStub: truncatedPage('line\n'.repeat(1000)) }), refMap });
        const result = await handler({ tabId: 1 }, { ...TEST_CTX, fullOutputFrameShare: 2000 });
        const { _fullOutput: full, ...inline } = result;
        expect(full?.truncated).toBe(true);
        expect(wireWeight(full?.content ?? '')).toBeLessThanOrEqual(2000 - jsonWireWeight(inline));
        expect(full?.content.length).toBeGreaterThan(10);
    });

    it('attaches nothing when the frame share would hold no more than the inline text', async () => {
        const handler = buildGetPageTextHandler({ browser: createMockBrowserApi({ executeScriptStub: truncatedPage('x'.repeat(1000)) }), refMap });
        // The inline result weighs ~59; 65 leaves room for 6 chars, fewer than the 10 inline.
        const result = await handler({ tabId: 1 }, { ...TEST_CTX, fullOutputFrameShare: 65 });
        expect(result._fullOutput).toBeUndefined();
        expect(result.truncated).toBe(true);
    });
});
