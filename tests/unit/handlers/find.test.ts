import { describe, expect, it } from 'bun:test';
import { createPageBrowserApi, missingTabError } from '../../helpers/mock-browser';
import { isolateRefState } from '../../helpers/ref-hwm';
import { InternalError, InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildFindHandler, refHwm } from '@/extension/dom';

isolateRefState();

describe('find', () => {
    /** What `findInjected` returns: refs straight from the page registry, plus its counter. */
    function makeMatchesResult(count: number, total: number = count, counter: number = count): unknown {
        const matches = Array.from({ length: count }, (_, i) => ({
            refId:      `ref_${(i + 1).toString()}`,
            tagName:    'button',
            text:       `Result ${i.toString()}`,
            role:       'button',
            attributes: { id: `btn-${i.toString()}` },
            score:      100 - i,
        }));
        return [{ result: { matches, total, counter } }];
    }

    it('returns the page refs verbatim', async () => {
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(3),
        });
        const handler = buildFindHandler({ browser, refHwm });
        const result = await handler({ query: 'click', tabId: 1 });
        expect(result.matches.map(m => m.refId)).toEqual(['ref_1', 'ref_2', 'ref_3']);
        expect(result.total).toBe(3);
        expect(result.returned).toBe(3);
        for(const m of result.matches) {
            expect(m.tagName).toBe('button');
        }
    });

    it('drops the page-internal score: a match has exactly refId, tagName, text, role, attributes', async () => {
        const browser = createPageBrowserApi({ executeScriptStub: () => makeMatchesResult(1) });
        const result = await buildFindHandler({ browser, refHwm })({ query: 'click', tabId: 1 });
        const keys = Object.keys(result.matches[0] ?? {}).toSorted((a, b) => a.localeCompare(b));
        expect(keys).toEqual(['attributes', 'refId', 'role', 'tagName', 'text']);
        expect(Object.keys(result).toSorted((a, b) => a.localeCompare(b))).toEqual(['matches', 'returned', 'total']);
    });

    it('with unnumbered 0, adds no truncation fields', async () => {
        const browser = createPageBrowserApi({
            executeScriptStub: () => [{ result: { matches: [], total: 0, unnumbered: 0, counter: 0 } }],
        });
        const result = await buildFindHandler({ browser, refHwm })({ query: 'click', tabId: 1 });
        expect(Object.keys(result).toSorted((a, b) => a.localeCompare(b))).toEqual(['matches', 'returned', 'total']);
    });

    it('matches the page could not give a ref are reported: truncated, with a note saying to call find again', async () => {
        const browser = createPageBrowserApi({
            executeScriptStub: () => {
                const [frame] = makeMatchesResult(1, 3, 40) as [{ result: Record<string, unknown> }];
                return [{ result: { ...frame.result, unnumbered: 2 } }];
            },
        });
        const result = await buildFindHandler({ browser, refHwm })({ query: 'click', tabId: 1 });
        expect(result).toMatchObject({ total: 3, returned: 1, truncated: true });
        expect(result.note).toBe('find: 2 of the best matches could not be given a ref in this call and were left out; call find again');
        // The page's counter is still folded into the mark, so the next call can number them.
        expect(refHwm.get()).toBe(40);
    });

    it('caps total at limit+1 when the page has more than the limit (info-leak hygiene, fix #7)', async () => {
        // The page-world walker scored 47 elements against the needle, but
        // exposing that raw count is an unnecessary disclosure of the page's
        // DOM structure. We surface the boolean-ish "more than 20" by capping
        // at FIND_LIMIT + 1.
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(20, 47),
        });
        const handler = buildFindHandler({ browser, refHwm });
        const result = await handler({ query: 'item', tabId: 1 });
        expect(result.returned).toBe(20);
        expect(result.total).toBe(21);
    });

    it('passes total through verbatim when below the limit and at the limit', async () => {
        for(const total of [3, 20]) {
            const browser = createPageBrowserApi({
                executeScriptStub: () => makeMatchesResult(3, total),
            });
            const result = await buildFindHandler({ browser, refHwm })({ query: 'q', tabId: 1 });
            expect(result.total).toBe(total);
        }
    });

    it('caps total at exactly limit+1 even when raw is much larger', async () => {
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(20, 9999),
        });
        const result = await buildFindHandler({ browser, refHwm })({ query: 'q', tabId: 1 });
        expect(result.total).toBe(21);
    });

    it('throws InvalidParamsError for missing query', async () => {
        const browser = createPageBrowserApi();
        const handler = buildFindHandler({ browser, refHwm });
        await expect(handler({ tabId: 1 })).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for empty query', async () => {
        const browser = createPageBrowserApi();
        const handler = buildFindHandler({ browser, refHwm });
        await expect(handler({ query: '', tabId: 1 })).rejects.toBeInstanceOf(InvalidParamsError);
    });

    // ─── query length cap (review pass #12 fix #5) ───────────────────────

    it('rejects query exceeding 1024 chars with InvalidParamsError (fix #5)', async () => {
        const browser = createPageBrowserApi();
        const handler = buildFindHandler({ browser, refHwm });
        const huge = 'x'.repeat(1025); // one over the cap
        await expect(handler({ query: huge, tabId: 1 })).rejects.toBeInstanceOf(InvalidParamsError);
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    it('accepts query exactly at the 1024 char cap (boundary, fix #5)', async () => {
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(0),
        });
        const handler = buildFindHandler({ browser, refHwm });
        const exact = 'x'.repeat(1024);
        const result = await handler({ query: exact, tabId: 1 });
        expect(result.returned).toBe(0);
    });

    it('throws TabNotFoundError when the tab closed after the probe (Safari-worded rejection)', async () => {
        const browser = createPageBrowserApi({
            pageForUnknownTabs: false,
            tabs:               [{ id: 99, windowId: 1, index: 0, url: 'https://x.test/', title: '', active: true }],
            executeScriptStub:  () => {
                browser._setTabs([]);
                return Promise.reject(missingTabError(99));
            },
        });
        const handler = buildFindHandler({ browser, refHwm });
        await expect(handler({ query: 'x', tabId: 99 })).rejects.toBeInstanceOf(TabNotFoundError);
        expect(browser.calls.executeScript).toHaveLength(1);
    });

    it('reports an injection rejection as internal_error, quoting it, when the tab still exists', async () => {
        const rejection = new Error('Extension context invalidated');
        const browser = createPageBrowserApi({
            tabs:              [{ id: 1, windowId: 1, index: 0, url: 'https://x.test/', title: '', active: true }],
            executeScriptStub: () => Promise.reject(rejection),
        });
        const err = await buildFindHandler({ browser, refHwm })({ query: 'x', tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as InternalError).message).toContain('(Extension context invalidated)');
    });

    // ─── injected args ───────────────────────────────────────────────────

    it('sends exactly query, limit and the global high-water mark to the page', async () => {
        refHwm.observe(41);
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(0, 0, 41),
        });
        const handler = buildFindHandler({ browser, refHwm });
        await handler({ query: 'q', tabId: 7 });
        const call = browser.calls.executeScript[0];
        expect(call?.args).toHaveLength(1);
        expect(call?.args[0]).toEqual({ query: 'q', limit: 20, hwm: 41 });
    });

    it('sends hwm 0 before any ref was issued, and the same global mark to every tab', async () => {
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(0, 0, 0),
        });
        const handler = buildFindHandler({ browser, refHwm });
        await handler({ query: 'q', tabId: 1 });
        refHwm.observe(9);
        await handler({ query: 'q', tabId: 1 });
        await handler({ query: 'q', tabId: 2 });
        expect((browser.calls.executeScript[0]?.args[0] as { hwm: number }).hwm).toBe(0);
        expect((browser.calls.executeScript[1]?.args[0] as { hwm: number }).hwm).toBe(9);
        expect((browser.calls.executeScript[2]?.args[0] as { hwm: number }).hwm).toBe(9);
    });

    it('uses ISOLATED world for the injection (security: registry invisible to page)', async () => {
        // The ref registry lives on the extension content-script world's
        // `globalThis`; the page (MAIN) can neither read nor tamper with it.
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(0),
        });
        const handler = buildFindHandler({ browser, refHwm });
        await handler({ query: 'q', tabId: 1 });
        expect(browser.calls.executeScript[0]?.world).toBe('ISOLATED');
    });

    // ─── high-water mark ─────────────────────────────────────────────────

    it('observes the page counter into the one global mark', async () => {
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(3, 3, 12),
        });
        const handler = buildFindHandler({ browser, refHwm });
        await handler({ query: 'q', tabId: 5 });
        expect(refHwm.get()).toBe(12);
    });

    it('is max-wins: a lower returned counter never lowers the mark', async () => {
        refHwm.observe(50);
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(1, 1, 8),
        });
        await buildFindHandler({ browser, refHwm })({ query: 'q', tabId: 5 });
        expect(refHwm.get()).toBe(50);
    });

    it('a second find continues above the first: the mark from call 1 is the hwm of call 2', async () => {
        let counter = 0;
        const browser = createPageBrowserApi({
            executeScriptStub: (details) => {
                // Emulates the page registry: new numbers start above max(counter, hwm).
                const { hwm } = details.args[0] as { hwm: number };
                counter = Math.max(counter, hwm) + 3;
                return [{ result: { matches: [], total: 0, counter } }];
            },
        });
        const handler = buildFindHandler({ browser, refHwm });
        await handler({ query: 'a', tabId: 1 });
        await handler({ query: 'b', tabId: 1 });
        expect((browser.calls.executeScript[0]?.args[0] as { hwm: number }).hwm).toBe(0);
        expect((browser.calls.executeScript[1]?.args[0] as { hwm: number }).hwm).toBe(3);
        expect(refHwm.get()).toBe(6);
    });

    it('has no per-session scope: handlers take no ctx and every caller sees the same refs and mark', async () => {
        // Refs live in the page, and the high-water mark is one global number.
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(2, 2, 2),
        });
        const handler = buildFindHandler({ browser, refHwm });
        expect(handler.length).toBe(1);
        const first = await handler({ query: 'click', tabId: 1 });
        const second = await handler({ query: 'click', tabId: 1 });
        expect(second.matches.map(m => m.refId)).toEqual(first.matches.map(m => m.refId));
        expect(refHwm.get()).toBe(2);
    });

    it('find resets and invalidates nothing: the mark and earlier refs survive a later find', async () => {
        refHwm.observe(30);
        const browser = createPageBrowserApi({
            executeScriptStub: () => makeMatchesResult(1, 1, 30),
        });
        const handler = buildFindHandler({ browser, refHwm });
        await handler({ query: 'q', tabId: 1 });
        expect(refHwm.get()).toBe(30);
        // Nothing else was touched: one injection, no extra calls.
        expect(browser.calls.executeScript).toHaveLength(1);
    });
});
