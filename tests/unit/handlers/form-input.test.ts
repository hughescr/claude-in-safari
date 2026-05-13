import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { InvalidParamsError, InvalidRefError, TabNotFoundError } from '@/errors';
import { refMap, resetRefMapForTesting } from '@/extension/dom';
import { buildFormInputHandler } from '@/extension/input';

const MCP_A   = 'test-mcp-a';
const TEST_CTX = { mcpUuid: MCP_A };

describe('form_input', () => {
    it('resolves the ref via the ref-map and applies the value', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="x_0"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: 'hello' } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });
        const result = await handler({ ref: entry.refId, value: 'hello', tabId: 1 }, TEST_CTX);
        expect(result.applied).toBe(true);
        expect(result.ref).toBe(entry.refId);
        expect(result.value).toBe('hello');
        const args = browser.calls.executeScript[0]?.args[0] as { selector: string, value: unknown } | undefined;
        expect(args?.selector).toBe('[data-claude-ref="x_0"]');
    });

    it('handles boolean values for checkboxes', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="cb"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: true } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });
        const result = await handler({ ref: entry.refId, value: true, tabId: 1 }, TEST_CTX);
        expect(result.value).toBe(true);
    });

    it('throws InvalidRefError when the ref is not in the map', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: 'ref_999', value: 'x', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
    });

    it('rejects ref that does not match the allowlist (selector-injection guard)', async () => {
        // CSS-selector-injection payload: would close the attribute selector
        // in `[data-claude-ref="..."]` and re-root the lookup at any element
        // on the page. validateRefId must reject before the ref is ever
        // forwarded to refMap.resolve.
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
        // Post-validateRefId rollout: an absent or non-string ref is rejected
        // by the allowlist, not by the broader InvalidParamsError lane.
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
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="multi"]');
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
        const args = browser.calls.executeScript[0]?.args[0] as { selector: string, value: unknown };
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
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="multi"]');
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
        refMap.allocate(1, MCP_A, '[data-claude-ref="multi"]');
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
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="sel"]');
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
        const entry = refMap.allocate(99, MCP_A, '[data-claude-ref="x"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => Promise.reject(new Error('No tab with id: 99')),
        });
        const handler = buildFormInputHandler({ browser, refMap });
        await expect(handler({ ref: entry.refId, value: 'x', tabId: 99 }, TEST_CTX))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });
});
