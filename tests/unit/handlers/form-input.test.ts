import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefMap } from '../../helpers/ref-map';
import { InvalidParamsError, InvalidRefError, RefStaleError, RefUnknownError, TabNotFoundError } from '@/errors';
import { refMap, resetRefMapForTesting } from '@/extension/dom';
import { buildFormInputHandler } from '@/extension/input';

isolateRefMap();

const MCP_A   = 'test-mcp-a';
const TEST_CTX = { mcpUuid: MCP_A };

describe('form_input', () => {
    it('resolves the ref via the ref-map and applies the value', async () => {
        resetRefMapForTesting();
        // RefMap.selector stores the ISOLATED-world registry key (`inj_<N>`)
        // produced by `findInjected` / `readPageInjected` — NOT a CSS
        // selector. The field name is legacy from before commit b1929ec
        // moved the registry into ISOLATED.
        const entry = refMap.allocate(1, MCP_A, 'inj_0');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: 'hello' } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });
        const result = await handler({ ref: entry.refId, value: 'hello', tabId: 1 }, TEST_CTX);
        expect(result.applied).toBe(true);
        expect(result.ref).toBe(entry.refId);
        expect(result.value).toBe('hello');
        // The handler forwards the registry key verbatim as `refKey` to the
        // ISOLATED-world injected helper. (Pre-cluster-1 the field was
        // `selector` and the helper ran in MAIN — both have changed.)
        const args = browser.calls.executeScript[0]?.args[0] as { refKey: string, value: unknown } | undefined;
        expect(args?.refKey).toBe('inj_0');
        // ISOLATED is mandatory: MAIN world has no visibility into the
        // `__csc_ref_registry__v1` WeakMap that resolves `inj_<N>` keys.
        expect(browser.calls.executeScript[0]?.world).toBe('ISOLATED');
    });

    it('handles boolean values for checkboxes', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_3');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: true } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });
        const result = await handler({ ref: entry.refId, value: true, tabId: 1 }, TEST_CTX);
        expect(result.value).toBe(true);
    });

    it('throws RefUnknownError when the ref is not in the map (L-02)', async () => {
        // L-02: `RefMap.resolve` returned undefined — the model either
        // invented the id, copied it across tab/MCP scopes, or the scope
        // was evicted. Distinct from `RefStaleError` (the entry was
        // present but the live DOM element is gone).
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: 'ref_999', value: 'x', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(RefUnknownError);
    });

    it('throws RefStaleError when the page-world registry no longer has the element (L-02)', async () => {
        // L-02: the RefMap entry exists (background-side) but the
        // ISOLATED-world `__csc_ref_registry__v1` lookup returns no
        // connected element. The injected helper signals this via
        // `reason: 'ref-stale'`, and the handler escalates to a wire-level
        // `RefStaleError` (`code: ref_stale`).
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_42');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'ref-stale' } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: entry.refId, value: 'x', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(RefStaleError);
    });

    it('rejects ref that does not match the allowlist (selector-injection guard)', async () => {
        // Allowlist enforcement at the parse boundary: even though the
        // page-world helper never uses `args.refKey` as a CSS selector
        // any more (it's a registry key, not a selector), the allowlist
        // still rejects non-`ref_<digits>` values so a future regression
        // that re-introduced a selector path can't sneak through. The
        // boundary throws the legacy `InvalidRefError` (parse-time
        // rejection — the value never reached the RefMap or registry).
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: 'x"],*[id="', value: 'x', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
        await expect(handler({ ref: 'ref_abc', value: 'x', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
        await expect(handler({ ref: '', value: 'x', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
    });

    it('throws InvalidRefError for missing ref', async () => {
        // Post-validateRefId rollout: an absent or non-string ref is
        // rejected by the allowlist (parse-time, before RefMap lookup).
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ value: 'x', tabId: 1 }, TEST_CTX)).rejects.toBeInstanceOf(InvalidRefError);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: 'ref_1', value: 'x' }, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for invalid value type (object)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: 'ref_1', value: {}, tabId: 1 }, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    // ─── string[] value (review pass #14 fix #2) ─────────────────────────
    //
    // Safari-specific schema lift: the upstream `claude-in-chrome` schema
    // accepts `string|number|boolean` only, but the Safari connector lifts
    // `value` to `oneOf: [string, boolean, number, string[]]` so the
    // multi-select REPLACE-semantics path in `injected-form-input` is
    // reachable from the wire. Without the lift the array branch would be
    // unreachable dead code. See `docs/PROTOCOL.md` "Safari-specific
    // schema differences".

    it('accepts string[] for <select multiple> REPLACE semantics (fix-up #14 fix #2)', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_1');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: 'a,c' } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });
        const result = await handler({ ref: entry.refId, value: ['a', 'c'], tabId: 1 }, TEST_CTX);
        expect(result.applied).toBe(true);
        // Round-trip: page returns comma-joined selectedValues; handler
        // forwards verbatim.
        expect(result.value).toBe('a,c');
        // The handler MUST forward the array shape verbatim to the page-
        // world helper. Pre-fix the validation rejected the array before
        // it could reach executeScript.
        const args = browser.calls.executeScript[0]?.args[0] as { refKey: string, value: unknown };
        expect(args.value).toEqual(['a', 'c']);
    });

    it('rejects mixed-type arrays (e.g. [string, number]) with InvalidParamsError (fix-up #14 fix #2)', async () => {
        // The schema allows `string[]` only; a mixed array would create
        // ambiguity (does `1` mean the string `"1"` for option matching?).
        // The strict shape avoids that ambiguity.
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: 'ref_1', value: ['a', 1], tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('rejects array of non-strings (e.g. [number, number]) with InvalidParamsError (fix-up #14 fix #2)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: 'ref_1', value: [1, 2], tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('accepts an empty string[] (no-op REPLACE that deselects everything will surface as no-matching-option)', async () => {
        // An empty array is a valid `string[]` per the schema; the page-
        // world helper sees `requested = []`, the match-set is empty, and
        // the no-match path returns `applied: false, reason:
        // 'no-matching-option'`. This pins that the boundary doesn't
        // reject empty arrays — the page-world helper handles them.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_1');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: '', reason: 'no-matching-option' } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });
        const result = await handler({ ref: entry.refId, value: [], tabId: 1 }, TEST_CTX);
        expect(result.applied).toBe(false);
        expect(result.reason).toBe('no-matching-option');
    });

    it('rejects string[] longer than MAX_FORM_INPUT_ARRAY_LENGTH (review pass #14 OOM cap)', async () => {
        // Hostile or buggy producer hands us a 10k-element array; without
        // the cap, the page-world helper would build a Set of every entry
        // and burn memory before realizing nothing matches. The boundary
        // cap rejects anything above 64 with a clear InvalidParamsError so
        // the caller can fall back to per-option calls.
        resetRefMapForTesting();
        refMap.allocate(1, MCP_A, 'inj_1');
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refMap });
        const oversized = Array.from({ length: 65 }, (_, i) => `opt-${i.toString()}`);
        await expect(handler({ ref: 'ref_1', value: oversized, tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
        // Cap boundary: exactly 64 must pass through (we'd accept it
        // even if no options match — the page-world helper handles the
        // no-match path; for this test the executeScript stub satisfies
        // the round-trip so we just need the boundary not to reject).
        const browserAtLimit = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: '', reason: 'no-matching-option' } }],
        });
        const handlerAtLimit = buildFormInputHandler({ browser: browserAtLimit, refMap });
        const atLimit = Array.from({ length: 64 }, (_, i) => `opt-${i.toString()}`);
        const result = await handlerAtLimit({ ref: 'ref_1', value: atLimit, tabId: 1 }, TEST_CTX);
        expect(result.applied).toBe(false);
    });

    it('reports applied=false when the page reports no-matching-option', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_7');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'no-matching-option' } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });
        const result = await handler({ ref: entry.refId, value: 'x', tabId: 1 }, TEST_CTX);
        expect(result.applied).toBe(false);
        expect(result.reason).toBe('no-matching-option');
    });

    it('throws TabNotFoundError when the tab does not exist', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(99, MCP_A, 'inj_99');
        const browser = createMockBrowserApi({
            executeScriptStub: () => Promise.reject(new Error('No tab with id: 99')),
        });
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: entry.refId, value: 'x', tabId: 99 }, TEST_CTX))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });
});
