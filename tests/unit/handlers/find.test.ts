import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefMap } from '../../helpers/ref-map';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildFindHandler, refMap, resetRefMapForTesting } from '@/extension/dom';

isolateRefMap();

// MCP UUID for this test suite — must match what's passed to handler ctx so
// refMap.resolve() finds entries allocated by refMap.allocate(tabId, MCP_A, ...).
const MCP_A   = 'test-mcp-a';
const TEST_CTX = { mcpUuid: MCP_A };

describe('find', () => {
    function makeMatchesResult(count: number, total: number = count): unknown {
        const matches = Array.from({ length: count }, (_, i) => ({
            refId:      `inj_${i.toString()}`,
            selector:   `inj_${i.toString()}`,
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
        expect(resolved?.selector).toBe('inj_0');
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

    // ─── WeakMap registry: no idPrefix in args ───────────────────────────
    //
    // The old approach sent a crypto-random `idPrefix` to the page world so
    // the injected function could stamp `data-claude-ref="${prefix}_N"` on
    // each element. The new WeakMap registry approach stores element identity
    // in `globalThis.__csc_ref_registry__v1` — no prefix, no DOM mutation.

    it('does NOT send idPrefix in the injected args (registry approach)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(0),
        });
        const handler = buildFindHandler({ browser, refMap });
        await handler({ query: 'q', tabId: 1 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { idPrefix?: unknown, query: string, limit: number };
        // idPrefix must NOT be present in the args.
        expect(args.idPrefix).toBeUndefined();
        // query and limit are still present.
        expect(args.query).toBe('q');
        expect(args.limit).toBe(20);
    });

    // ─── ISOLATED-world injection (security regression) ──────────────────
    //
    // fix(dom): move ref registry to ISOLATED world (security)
    //
    // `find` must inject into `world: 'ISOLATED'` so that the
    // `__csc_ref_registry__v1` WeakMap lives in the extension content-script
    // world — invisible to page-world JS. This prevents:
    //   - Pre-plant attacks: page cannot write `globalThis.__csc_ref_registry__v1`
    //     before our `??=` runs (different `globalThis` in ISOLATED vs MAIN).
    //   - Post-tamper attacks: page cannot write to `idToRef` or observe `counter`
    //     to predict future `inj_<N>` keys.

    it('uses ISOLATED world for the injection (security: registry invisible to page)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeMatchesResult(0),
        });
        const handler = buildFindHandler({ browser, refMap });
        await handler({ query: 'q', tabId: 1 }, TEST_CTX);
        expect(browser.calls.executeScript[0]?.world).toBe('ISOLATED');
    });

    // ─── Security: registry isolation model ──────────────────────────────
    //
    // Because the tests run in a single-world environment (no real MAIN/ISOLATED
    // separation — both are the test's `globalThis`), we cannot directly verify
    // that a page-world `globalThis.__csc_ref_registry__v1` plant is invisible to
    // the injected function. The world-isolation guarantee is enforced by the
    // browser's extension sandbox — the `world: 'ISOLATED'` test above confirms
    // we're requesting it.
    //
    // What we CAN test: the handler's executeScript call uses `world: 'ISOLATED'`
    // (verified in the test above) and the injected function's registry init is
    // the `??=` pattern. In a real browser, because both are in ISOLATED world,
    // the page's `globalThis` (MAIN) is a completely different object — the page
    // cannot touch the registry. This conceptual invariant is documented here so
    // a future refactor that accidentally switches back to MAIN world is caught
    // by the `world: 'ISOLATED'` assertion above.
    //
    // The handler-level test below verifies that the world field propagates
    // correctly — the most testable proxy for the security property in a
    // single-world test environment.

    it('handler passes world:ISOLATED through to executeScript (security proxy for isolation)', async () => {
        // This test is a stronger proxy for the isolation security property than
        // a registry-shape test: if the handler passes `world: 'ISOLATED'` to
        // the browser, the browser ensures the injected function runs in the
        // extension world where the page cannot read or write `globalThis`.
        resetRefMapForTesting();
        const capturedDetails: { world?: string }[] = [];
        const browser = createMockBrowserApi({
            executeScriptStub: (details) => {
                capturedDetails.push({ world: details.world });
                return makeMatchesResult(0);
            },
        });
        const handler = buildFindHandler({ browser, refMap });
        await handler({ query: 'q', tabId: 1 }, TEST_CTX);
        expect(capturedDetails).toHaveLength(1);
        expect(capturedDetails[0]?.world).toBe('ISOLATED');
    });
});
