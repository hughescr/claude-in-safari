import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildFindHandler, refMap, resetRefMapForTesting } from '@/extension/dom';

// MCP UUID for this test suite — must match what's passed to handler ctx so
// refMap.resolve() finds entries allocated by refMap.allocate(tabId, MCP_A, ...).
const MCP_A   = 'test-mcp-a';
const TEST_CTX = { mcpUuid: MCP_A };

describe('find', () => {
    function makeMatchesResult(count: number, total: number = count): unknown {
        const matches = Array.from({ length: count }, (_, i) => ({
            refId:      `[data-claude-ref="find_${i.toString()}"]`,
            selector:   `[data-claude-ref="find_${i.toString()}"]`,
            tagName:    'button',
            text:       `Result ${i.toString()}`,
            role:       'button',
            attributes: { id: `btn-${i.toString()}` },
            score:      100 - i,
        }));
        return [{ result: { matches, total } }];
    }

    it('returns matches with stable global ref_ids', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(3),
        });
        const handler = buildFindHandler({ browser, refMap });
        const result = await handler({ query: 'click', tabId: 1 }, TEST_CTX);
        expect(result.matches).toHaveLength(3);
        expect(result.total).toBe(3);
        expect(result.returned).toBe(3);
        for(const m of result.matches) {
            expect(m.refId).toMatch(/^ref_\d+$/);
            expect(m.tagName).toBe('button');
        }
    });

    it('caps total at limit+1 when the page has more than the limit (info-leak hygiene, fix #7)', async () => {
        // Pass #12 fix #7: the upstream page-world walker scored 47 elements
        // against the needle, but exposing that raw count to the model is an
        // unnecessary disclosure of the page's DOM structure. We surface the
        // boolean-ish "more than 20" by capping at FIND_LIMIT + 1.
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(20, 47),
        });
        const handler = buildFindHandler({ browser, refMap });
        const result = await handler({ query: 'item', tabId: 1 }, TEST_CTX);
        expect(result.returned).toBe(20);
        // FIND_LIMIT = 20, so capped total = 21 (the "boolean-ish > 20" signal).
        expect(result.total).toBe(21);
    });

    it('passes total through verbatim when below the limit', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(3, 3),
        });
        const handler = buildFindHandler({ browser, refMap });
        const result = await handler({ query: 'q', tabId: 1 }, TEST_CTX);
        expect(result.total).toBe(3);
    });

    it('caps total at exactly limit+1 even when raw is much larger', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(20, 9999),
        });
        const handler = buildFindHandler({ browser, refMap });
        const result = await handler({ query: 'q', tabId: 1 }, TEST_CTX);
        expect(result.total).toBe(21);
    });

    it('records refs in the per-tab ref-map under the caller MCP scope', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(2),
        });
        const handler = buildFindHandler({ browser, refMap });
        const result = await handler({ query: 'click', tabId: 5 }, TEST_CTX);
        expect(refMap.size(5, MCP_A)).toBe(2);
        const first = result.matches[0];
        expect(first).toBeDefined();
        const resolved = refMap.resolve(5, MCP_A, first?.refId ?? '');
        expect(resolved?.selector).toBe('[data-claude-ref="find_0"]');
    });

    it('throws InvalidParamsError for missing query', async () => {
        const browser = createMockBrowserApi();
        const handler = buildFindHandler({ browser, refMap });
        await expect(handler({ tabId: 1 }, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for empty query', async () => {
        const browser = createMockBrowserApi();
        const handler = buildFindHandler({ browser, refMap });
        await expect(handler({ query: '', tabId: 1 }, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    // ─── query length cap (review pass #12 fix #5) ───────────────────────
    //
    // Bound the per-element string-comparison work the page-world walker
    // does. 1024 chars is comfortably above any realistic phrase yet
    // small enough that scoring 1000 elements against the needle is fast.

    it('rejects query exceeding 1024 chars with InvalidParamsError (fix #5)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildFindHandler({ browser, refMap });
        const huge = 'x'.repeat(1025); // one over the cap
        await expect(handler({ query: huge, tabId: 1 }, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('accepts query exactly at the 1024 char cap (boundary, fix #5)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(0),
        });
        const handler = buildFindHandler({ browser, refMap });
        const exact = 'x'.repeat(1024);
        const result = await handler({ query: exact, tabId: 1 }, TEST_CTX);
        expect(result.returned).toBe(0);
    });

    it('throws TabNotFoundError when tab does not exist', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => Promise.reject(new Error('No tab with id: 99')),
        });
        const handler = buildFindHandler({ browser, refMap });
        await expect(handler({ query: 'x', tabId: 99 }, TEST_CTX)).rejects.toBeInstanceOf(TabNotFoundError);
    });

    // ─── idPrefix: cryptographic randomness (R6 fix) ────────────────────
    //
    // See `read-page.test.ts` for the full rationale. Same threat model
    // applies: a predictable `find_<ms-base36>` prefix lets a hostile page
    // pre-stamp `data-claude-ref="find_<predicted>_0"` on its own DOM nodes,
    // aliasing later `ref_<N>` lookups onto attacker-controlled elements.
    // The fix uses `crypto.randomUUID()` (≥122 bits of entropy).

    it('uses a crypto-random idPrefix shaped `find_<random>` (R6 fix)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(0),
        });
        const handler = buildFindHandler({ browser, refMap });
        await handler({ query: 'q', tabId: 1 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { idPrefix: string };
        expect(args.idPrefix).toMatch(/^find_[a-f0-9]{16}$/);
    });

    it('produces a different idPrefix on each call and disjoint from inj_ prefixes (R6 fix)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(0),
        });
        const handler = buildFindHandler({ browser, refMap });
        const prefixes = new Set<string>();
        for(let i = 0; i < 50; i++) {
            await handler({ query: 'q', tabId: 1 }, TEST_CTX);
            const args = browser.calls.executeScript[i]?.args[0] as { idPrefix: string };
            prefixes.add(args.idPrefix);
            // No collision with the `inj_` namespace — different kind tag.
            expect(args.idPrefix.startsWith('inj_')).toBe(false);
        }
        expect(prefixes.size).toBe(50);
    });
});
