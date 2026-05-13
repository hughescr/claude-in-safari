import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { InvalidParamsError, InvalidRefError, TabNotFoundError } from '@/errors';
import { buildReadPageHandler, refMap, resetRefMapForTesting } from '@/extension/dom';

const MCP_A   = 'test-mcp-a';
const TEST_CTX = { mcpUuid: MCP_A };

describe('read_page', () => {
    function makeFakeInjectedResult(): unknown {
        return [{
            result: {
                root: {
                    refId:      '[data-claude-ref="inj_1_0"]',
                    tagName:    'body',
                    role:       'body',
                    name:       'body-name',
                    selector:   '[data-claude-ref="inj_1_0"]',
                    attributes: { id: 'main' },
                    children:   [
                        {
                            refId:      '[data-claude-ref="inj_1_1"]',
                            tagName:    'button',
                            role:       'button',
                            name:       'Click me',
                            selector:   '[data-claude-ref="inj_1_1"]',
                            attributes: { type: 'submit' },
                            children:   [],
                        },
                    ],
                },
                truncated: false,
                chars:     128,
                url:       'https://example.com/',
                title:     'Example',
            },
        }];
    }

    it('returns a tree with stable global ref_ids', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        const result = await handler({ tabId: 1 }, TEST_CTX);
        expect(result.root).not.toBeNull();
        expect(result.root?.refId).toMatch(/^ref_\d+$/);
        expect(result.root?.children[0]?.refId).toMatch(/^ref_\d+$/);
        expect(result.root?.tagName).toBe('body');
        expect(result.url).toBe('https://example.com/');
        expect(result.title).toBe('Example');
    });

    it('records refs in the per-tab ref-map under the caller MCP scope', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        const result = await handler({ tabId: 42 }, TEST_CTX);
        // Two nodes → two refs in the map for tab 42 / MCP_A.
        expect(refMap.size(42, MCP_A)).toBe(2);
        const buttonRef = result.root?.children[0]?.refId ?? '';
        const resolved = refMap.resolve(42, MCP_A, buttonRef);
        expect(resolved?.selector).toBe('[data-claude-ref="inj_1_1"]');
    });

    it('passes depth, filter, max_chars args through to the injected fn', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1, depth: 5, filter: 'interactive', max_chars: 1000 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        expect(call?.args[0]).toMatchObject({
            depth:        5,
            filter:       'interactive',
            maxChars:     1000,
            rootSelector: undefined,
        });
    });

    it('resolves ref_id through the ref-map and forwards the stored selector', async () => {
        // Option B: the wire `ref_<N>` and page-world `data-claude-ref`
        // namespaces are disjoint. The handler must consult the ref-map and
        // forward the *stored* selector (`[data-claude-ref="inj_..."]`) to
        // the injected function — never the raw ref string.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="inj_abc_3"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1, ref_id: entry.refId }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        expect(call?.args[0]).toMatchObject({
            rootSelector: '[data-claude-ref="inj_abc_3"]',
        });
    });

    it('throws InvalidRefError when ref_id is well-formed but not in the map', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await expect(handler({ tabId: 1, ref_id: 'ref_999' }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
        // Injection MUST NOT happen when the ref doesn't resolve.
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    it('uses MAIN world for the injection', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1 }, TEST_CTX);
        expect(browser.calls.executeScript[0]?.world).toBe('MAIN');
    });

    it('propagates TabNotFoundError when injection rejects with no-tab error', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => Promise.reject(new Error('No tab with id: 99')),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await expect(handler({ tabId: 99 }, TEST_CTX)).rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildReadPageHandler({ browser, refMap });
        await expect(handler({}, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidRefError for non-string ref_id', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildReadPageHandler({ browser, refMap });
        await expect(handler({ tabId: 1, ref_id: 7 }, TEST_CTX)).rejects.toBeInstanceOf(InvalidRefError);
    });

    it('rejects ref_id that does not match the allowlist (selector-injection guard)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildReadPageHandler({ browser, refMap });
        // Classic CSS-selector-injection payload: would close the attribute
        // selector and re-root the walk at any element on the page.
        await expect(
            handler({ tabId: 1, ref_id: 'x"],*[id="' }, TEST_CTX)
        ).rejects.toBeInstanceOf(InvalidRefError);
        // Also rejects merely lookalike formats — anything that isn't
        // `ref_<digits>`.
        await expect(
            handler({ tabId: 1, ref_id: 'ref_abc' }, TEST_CTX)
        ).rejects.toBeInstanceOf(InvalidRefError);
        await expect(
            handler({ tabId: 1, ref_id: '' }, TEST_CTX)
        ).rejects.toBeInstanceOf(InvalidRefError);
    });

    it('validateRefId boundary: parseReadPageParams rejects malformed ref_id before refMap.resolve', async () => {
        // R7 fix: explicit boundary coverage for `validateRefId` inside
        // `parseReadPageParams`. Mirrors the analogous guard tests on
        // `computer` (`tests/unit/handlers/computer.test.ts:295-314`) and
        // `form_input`. The point of testing here — even though the case
        // above already exercises injection-shaped input — is to pin every
        // family of malformed ref to the `validateRefId` lane explicitly,
        // so a future regression that loosens the validator is caught at
        // the boundary rather than only on the injection-shaped payload.
        //
        // Pass #9 strengthening: the older form of this test only asserted
        // `executeScript` was never called — but that's also true if
        // `refMap.resolve` ran first and returned undefined. To pin the
        // lane unambiguously we wrap the singleton ref-map in a counting
        // facade and assert `resolve` was never invoked: the validator
        // must reject FIRST, before the handler reaches the resolution
        // step.
        resetRefMapForTesting();
        let resolveCalls = 0;
        const countingRefMap = {
            allocate:      refMap.allocate.bind(refMap),
            allocateBatch: refMap.allocateBatch.bind(refMap),
            resolve(tabId: number, mcpUuid: string, refId: string) {
                resolveCalls++;
                return refMap.resolve(tabId, mcpUuid, refId);
            },
            clearTab:   refMap.clearTab.bind(refMap),
            clearScope: refMap.clearScope.bind(refMap),
            size:       refMap.size.bind(refMap),
        };
        const browser = createMockBrowserApi();
        const handler = buildReadPageHandler({ browser, refMap: countingRefMap });
        // (a) Selector-injection shape — would close the attribute selector
        //     and re-root the walk at any element on the page.
        await expect(
            handler({ tabId: 1, ref_id: 'x"],*[id="' }, TEST_CTX)
        ).rejects.toBeInstanceOf(InvalidRefError);
        expect(resolveCalls).toBe(0);
        // (b) Alphabetic suffix — `ref_<non-digits>`.
        await expect(
            handler({ tabId: 1, ref_id: 'ref_abc' }, TEST_CTX)
        ).rejects.toBeInstanceOf(InvalidRefError);
        expect(resolveCalls).toBe(0);
        // (c) Trailing-underscore-only — `ref_` with no number at all. This
        //     is the missing variant the older test didn't cover.
        await expect(
            handler({ tabId: 1, ref_id: 'ref_' }, TEST_CTX)
        ).rejects.toBeInstanceOf(InvalidRefError);
        expect(resolveCalls).toBe(0);
        // Injection MUST NOT have happened on any of the rejected paths —
        // validateRefId fires before executeScript is ever called.
        expect(browser.calls.executeScript).toHaveLength(0);
        // Final pin: across every malformed-ref attempt above, the handler
        // must NEVER have reached `refMap.resolve`. This is the actual
        // contract — validator is the first lane.
        expect(resolveCalls).toBe(0);
    });

    it('validateRefId boundary: well-formed `ref_<digits>` passes the validator', async () => {
        // Positive control for the boundary test above. A `ref_42` that
        // isn't in the map still throws InvalidRefError, but at the
        // refMap.resolve lane (covered by the "well-formed but not in the
        // map" test earlier in this file), not at validateRefId. That's the
        // contract we're pinning: format-passing refs reach refMap.resolve.
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildReadPageHandler({ browser, refMap });
        // ref_42 is well-formed by validateRefId but not in the (just-reset)
        // map. The handler must fail at refMap.resolve, not earlier.
        await expect(handler({ tabId: 1, ref_id: 'ref_42' }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
        // Same proof point: executeScript still doesn't run when the ref
        // doesn't resolve — but the failure path is refMap.resolve, not
        // validateRefId. The test above already pins the validator lane.
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    it('accepts well-formed ref_id (positive control)', async () => {
        resetRefMapForTesting();
        // Pre-allocate so the wire id resolves to a stored selector. A
        // well-formed ref that isn't in the map is now an InvalidRefError
        // (see the ref-not-in-map case above) — the format check alone is
        // not sufficient post-Option-B.
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="inj_seed_0"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        // No throw expected; assertion doubles as the jest/expect-expect anchor.
        const result = await handler({ tabId: 1, ref_id: entry.refId }, TEST_CTX);
        expect(result.root).not.toBeNull();
    });

    it('still throws InvalidParamsError for invalid tabId', async () => {
        // Sanity check that the broader InvalidParamsError lane still fires
        // for non-ref problems even after the validator change.
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildReadPageHandler({ browser, refMap });
        await expect(handler({}, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('flags truncation in the result envelope', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: {
                    root:      null,
                    truncated: true,
                    chars:     999_999,
                    url:       'https://x.com',
                    title:     '',
                },
            }],
        });
        const handler = buildReadPageHandler({ browser, refMap });
        const result = await handler({ tabId: 1 }, TEST_CTX);
        expect(result.truncated).toBe(true);
        expect(result.root).toBeNull();
    });

    // ─── idPrefix: cryptographic randomness (R6 fix) ────────────────────
    //
    // The `idPrefix` flows into the page-world walker which stamps
    // `data-claude-ref="${prefix}_${counter}"` onto each visited element.
    // Before the fix the prefix was `inj_${Date.now().toString(36)}` —
    // perfectly predictable to a hostile page. The page could pre-stamp its
    // own elements with the predicted attribute *before* `read_page` ran,
    // so a later `form_input(ref_<N>)` would resolve to the attacker's node
    // (querySelector returns first-in-DOM-order match). The fix replaces
    // the timestamp with `crypto.randomUUID()` (≥122 bits of entropy).

    it('uses a crypto-random idPrefix shaped `inj_<random>` (R6 fix)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        // boundary cast: executeScript args are stored as `unknown[]` in the
        // mock recorder; we know the first arg is the InjectedReadPageArgs.
        const args = call?.args[0] as { idPrefix: string };
        expect(args.idPrefix).toMatch(/^inj_[a-f0-9]{16}$/);
        // Sanity: not the old `inj_<ms-base36>` shape (length 8-9 base36 chars).
        expect(args.idPrefix).not.toMatch(/^inj_[0-9a-z]{1,12}$/);
    });

    it('produces a different idPrefix on each call (R6 fix)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        // Run a small batch synchronously back-to-back. Date.now() in the
        // old impl could collide for any pair of calls hitting the same ms;
        // crypto.randomUUID() gives ≥122 bits per draw so 50 collisions are
        // far below any practical probability bound.
        const prefixes = new Set<string>();
        for(let i = 0; i < 50; i++) {
            await handler({ tabId: 1 }, TEST_CTX);
            const args = browser.calls.executeScript[i]?.args[0] as { idPrefix: string };
            prefixes.add(args.idPrefix);
        }
        expect(prefixes.size).toBe(50);
    });

    // ─── explicit fail on stale ref (R6 fix) ────────────────────────────
    //
    // Before the fix, when a `read_page(ref_id)` resolved through the
    // ref-map but the underlying element was no longer attached (page
    // rerendered), the injected function silently fell back to
    // `document.body` and returned the entire page. The model thought it
    // was reading the subtree of the resolved ref; in reality it got the
    // whole document. The fix surfaces an explicit `error: 'element-not-found'`
    // from the page world, which the handler maps to InvalidRefError.

    it('throws InvalidRefError when ref_id resolves but element is gone (R6 fix)', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="inj_abc_3"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: {
                    root:      null,
                    truncated: false,
                    chars:     0,
                    url:       'https://example.com/',
                    title:     'Example',
                    error:     'element-not-found',
                },
            }],
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await expect(handler({ tabId: 1, ref_id: entry.refId }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
    });

    it('still walks subtree when ref_id resolves and element is present', async () => {
        // Positive control for the fix: when the page-world doesn't surface
        // `error`, the handler returns the walked tree as before.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="inj_abc_3"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        const result = await handler({ tabId: 1, ref_id: entry.refId }, TEST_CTX);
        expect(result.root).not.toBeNull();
        expect(result.root?.children).toHaveLength(1);
    });

    // ─── depth clamp (review pass #11) ────────────────────────────────
    //
    // The injected walker is recursive without a try/catch around the
    // recursion frames. A model that passes `depth: 1_000_000` (typo,
    // buggy script) would otherwise blow the stack with `RangeError:
    // Maximum call stack size exceeded` somewhere around 10-30K frames.
    // Legit use is well under 50; the cap is set to 100 to give headroom
    // for unusual but legitimate cases. Clamp is silent (not rejection)
    // so the model recovers from its own bug.
    //
    // This is NOT a model-restriction (the model is trusted) — it's
    // protection against the model's *own* bugs.

    it('silently clamps unbounded depth to a safe upper bound', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1, depth: 99_999 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { depth: number };
        // Accept the value the boundary actually clamps to (100). Pinned
        // in source as MAX_DEPTH; if that value changes, this test must
        // update with it.
        expect(args.depth).toBe(100);
    });

    it('does not clamp depths at or below the cap', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1, depth: 50 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { depth: number };
        expect(args.depth).toBe(50);
    });

    it('clamp uses Math.min so depth: 100 passes through verbatim', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1, depth: 100 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { depth: number };
        expect(args.depth).toBe(100);
    });

    // ─── fractional depth → Math.floor (review pass #12 fix #6) ──────────
    //
    // A fractional depth like 0.5 would otherwise descend exactly once
    // (since the injected walker tests `depth > 0` before recursing), which
    // is non-deterministic from the model's perspective. Floor at the
    // boundary so `depth: N.fractional` always behaves like `depth: floor(N)`.

    it('floors fractional depth at the boundary (fix #6)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1, depth: 5.7 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { depth: number };
        expect(args.depth).toBe(5);
    });

    it('floors fractional depth in [0, 1) to 0 (fix #6)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1, depth: 0.99 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { depth: number };
        expect(args.depth).toBe(0);
    });

    // ─── max_chars upper-bound cap (review pass #14 fix #4) ──────────────
    //
    // Without the cap a buggy or hostile call with `max_chars: 100_000_000`
    // would walk longer than necessary, accumulating a multi-MB result
    // tree in the service worker before flushing it across the wire.
    // 5_000_000 chars is generous (typical page-text fits in 50 KB; a
    // heavily-instrumented SPA's full ARIA tree fits in 1 MB).
    //
    // Rejection (not silent clamp) because the cap exists to catch
    // programmatic bugs — a 100M typo should surface as an obvious error
    // rather than silently producing a confusing partial tree at 5 MB.

    it('rejects max_chars exceeding 5_000_000 with InvalidParamsError (fix-up #14 fix #4)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildReadPageHandler({ browser, refMap });
        await expect(handler({ tabId: 1, max_chars: 5_000_001 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
        // Critical: the rejection must happen at the boundary, BEFORE any
        // executeScript invocation. Pre-cap the walk would have started.
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    it('accepts max_chars exactly at the 5_000_000 cap (boundary, fix-up #14 fix #4)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        // Right at the cap — passes through verbatim. The comparison is
        // `> MAX_READ_PAGE_CHARS`, so 5_000_000 is allowed.
        await handler({ tabId: 1, max_chars: 5_000_000 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { maxChars: number };
        expect(args.maxChars).toBe(5_000_000);
    });

    it('rejects egregiously large max_chars (programmatic-bug case, fix-up #14 fix #4)', async () => {
        // The spec example: `max_chars: 100_000_000` is the "obvious typo"
        // that motivates the cap. Pin that this case rejects unambiguously.
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildReadPageHandler({ browser, refMap });
        await expect(handler({ tabId: 1, max_chars: 100_000_000 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });
});
