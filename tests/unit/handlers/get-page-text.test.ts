import { afterEach, describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefMap } from '../../helpers/ref-map';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildGetPageTextHandler, refMap } from '@/extension/dom';
import { getPageTextInjected } from '@/extension/dom/injected-get-page-text';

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

    // The real page-world function over a fake document, so the byte cut is
    // exercised end to end through the handler.
    describe('with the real injected function (5,000,000-byte file cap)', () => {
        let restore: (() => void) | undefined;

        afterEach(() => {
            restore?.();
            restore = undefined;
        });

        async function readPage(innerText: string): Promise<Awaited<ReturnType<ReturnType<typeof buildGetPageTextHandler>>>> {
            const root = globalThis as Record<string, unknown>;
            const had = Object.hasOwn(root, 'document');
            const prev = root.document;
            root.document = { body: { innerText }, URL: 'https://x.com/', title: 'X' };
            restore = () => {
                if(had) {
                    root.document = prev;
                } else {
                    delete root.document;
                }
            };
            const browser = createMockBrowserApi({
                executeScriptStub: (details) => {
                    const args = details.args[0] as Parameters<typeof getPageTextInjected>[0];
                    return [{ result: getPageTextInjected(args) }];
                },
            });
            return buildGetPageTextHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        }

        const utf8Length = (s: string): number => new TextEncoder().encode(s).length;

        it('cuts before a multi-byte character that straddles the 5,000,000-byte boundary', async () => {
            // 4,999,999 ASCII bytes, then a 3-byte character whose last two bytes would pass the cap.
            const result = await readPage(`${'a'.repeat(4_999_999)}€tail`);
            const full = result._fullOutput;
            expect(result.truncated).toBe(true);
            expect(full?.ext).toBe('txt');
            expect(full?.truncated).toBe(true);
            expect(full?.content).toBe('a'.repeat(4_999_999));
            expect(utf8Length(full?.content ?? '')).toBeLessThanOrEqual(5_000_000);
            expect(full?.content).not.toContain('�');
        });

        it('never splits a surrogate pair at the boundary', async () => {
            // 4,999,998 ASCII bytes, then a 4-byte emoji (one UTF-16 surrogate pair).
            const result = await readPage(`${'a'.repeat(4_999_998)}🚀tail`);
            const content = result._fullOutput?.content ?? '';
            expect(content).toBe('a'.repeat(4_999_998));
            expect(utf8Length(content)).toBeLessThanOrEqual(5_000_000);
        });

        it('keeps a character that ends exactly on the boundary', async () => {
            const result = await readPage(`${'a'.repeat(4_999_997)}€tail`);
            const content = result._fullOutput?.content ?? '';
            expect(content).toBe(`${'a'.repeat(4_999_997)}€`);
            expect(utf8Length(content)).toBe(5_000_000);
            expect(result._fullOutput?.truncated).toBe(true);
        });

        it('is not flagged truncated when the whole page fits the file cap', async () => {
            const text = 'x'.repeat(200_000);
            const result = await readPage(text);
            expect(result.truncated).toBe(true);
            expect(result.text).toHaveLength(100_000);
            expect(result._fullOutput?.content).toBe(text);
            expect(result._fullOutput?.truncated).toBe(false);
        });
    });
});
