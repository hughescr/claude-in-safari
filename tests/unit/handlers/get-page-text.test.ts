import { afterEach, describe, expect, it } from 'bun:test';
import { createMockBrowserApi, missingTabError } from '../../helpers/mock-browser';
import { InternalError, InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildGetPageTextHandler } from '@/extension/dom';
import { getPageTextInjected } from '@/extension/dom/injected-get-page-text';
import { FULL_OUTPUT_MAX, INLINE_RESULT_MAX_BYTES } from '@/shared';

describe('get_page_text', () => {
    it('takes only the params and needs no ref state: the deps are just the browser', () => {
        const browser = createMockBrowserApi();
        expect(buildGetPageTextHandler({ browser }).length).toBe(1);
    });

    it('returns text/url/title and a truncated flag', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: { text: 'hello', url: 'https://x.com', title: 'X', truncated: false },
            }],
        });
        const handler = buildGetPageTextHandler({ browser });
        const result = await handler({ tabId: 1 });
        expect(result).toEqual({ text: 'hello', url: 'https://x.com', title: 'X', truncated: false });
    });

    it('asks the page for the text up to the 5,000,000-byte cap (FULL_OUTPUT_MAX)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: { text: '', url: '', title: '', truncated: false },
            }],
        });
        const handler = buildGetPageTextHandler({ browser });
        await handler({ tabId: 1 });
        expect(browser.calls.executeScript[0]?.args).toEqual([{ maxChars: FULL_OUTPUT_MAX }]);
    });

    it('throws TabNotFoundError when tab does not exist', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => Promise.reject(missingTabError(99)),
        });
        const handler = buildGetPageTextHandler({ browser });
        await expect(handler({ tabId: 99 })).rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('reports an injection rejection as internal_error, quoting it, when the tab still exists', async () => {
        const rejection = new Error('Extension context invalidated');
        const browser = createMockBrowserApi({
            tabs:              [{ id: 1, windowId: 1, index: 0, url: 'https://x.test/', title: '', active: true }],
            executeScriptStub: () => Promise.reject(rejection),
        });
        const err = await buildGetPageTextHandler({ browser })({ tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as InternalError).message).toContain('(Extension context invalidated)');
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const browser = createMockBrowserApi();
        const handler = buildGetPageTextHandler({ browser });
        await expect(handler({})).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('flags truncation when the page exceeds the cap', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: { text: 'big', url: 'https://x.com', title: '', truncated: true },
            }],
        });
        const handler = buildGetPageTextHandler({ browser });
        const result = await handler({ tabId: 1 });
        expect(result.truncated).toBe(true);
    });

    /** The page text whose whole result JSON is exactly `bytes` UTF-8 bytes. */
    function textForResultBytes(bytes: number): string {
        const shell = JSON.stringify({ text: '', url: 'https://x.com', title: 'X', truncated: false });
        return 'a'.repeat(bytes - shell.length);
    }

    it('keeps a result of exactly the inline limit inline, with no side channel', async () => {
        const text = textForResultBytes(INLINE_RESULT_MAX_BYTES);
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { text, url: 'https://x.com', title: 'X', truncated: false } }],
        });
        const result = await buildGetPageTextHandler({ browser })({ tabId: 1 });
        expect(result).toEqual({ text, url: 'https://x.com', title: 'X', truncated: false });
    });

    it('one byte over the inline limit: no inline text, the whole text in _fullOutput', async () => {
        const text = textForResultBytes(INLINE_RESULT_MAX_BYTES + 1);
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { text, url: 'https://x.com', title: 'X', truncated: false } }],
        });
        const result = await buildGetPageTextHandler({ browser })({ tabId: 1 });
        expect(result).toEqual({
            url:         'https://x.com',
            title:       'X',
            truncated:   true,
            _fullOutput: { content: text, ext: 'txt', truncated: false },
        });
    });

    it('marks the full output truncated when the page hit the 5,000,000-byte cap', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: { text: 'a'.repeat(INLINE_RESULT_MAX_BYTES), url: '', title: '', truncated: true },
            }],
        });
        const handler = buildGetPageTextHandler({ browser });
        const result = await handler({ tabId: 1 });
        expect(result._fullOutput?.truncated).toBe(true);
        expect(result.text).toBeUndefined();
    });

    it('leaves a small page as one plain result with no side channel', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { text: 'hi', url: '', title: '', truncated: false } }],
        });
        const handler = buildGetPageTextHandler({ browser });
        const result = await handler({ tabId: 1 });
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
            return buildGetPageTextHandler({ browser })({ tabId: 1 });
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
            expect(result.text).toBeUndefined();
            expect(result._fullOutput?.content).toBe(text);
            expect(result._fullOutput?.truncated).toBe(false);
        });
    });
});
