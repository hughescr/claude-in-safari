import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefMap } from '../../helpers/ref-map';
import { InvalidParamsError, InvalidRefError, RefStaleError, RefUnknownError, TabNotFoundError } from '@/errors';
import { type FullOutputPassLimits, buildReadPageHandler, refMap, resetRefMapForTesting } from '@/extension/dom';
import { INLINE_RESULT_MAX_BYTES } from '@/shared';

isolateRefMap();

const MCP_A   = 'test-mcp-a';
const TEST_CTX = { mcpUuid: MCP_A };

describe('read_page', () => {
    function makeFakeInjectedResult(): unknown {
        return [{
            result: {
                root: {
                    refId:      'inj_0',
                    tagName:    'body',
                    role:       'body',
                    name:       'body-name',
                    selector:   'inj_0',
                    attributes: { id: 'main' },
                    children:   [
                        {
                            refId:      'inj_1',
                            tagName:    'button',
                            role:       'button',
                            name:       'Click me',
                            selector:   'inj_1',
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

    it('pins the inline node key set: refId is the only ref-bearing field', async () => {
        // The app saves a ref-free copy of an over-limit inline tree by
        // removing `refId` from every node (`ToolDispatcher.withoutElementRefs`
        // in app/ClaudeSafariConnector/ToolDispatcher.swift). A new node field
        // that carries a ref would leak it into that file: this test fails
        // first, so update withoutElementRefs (and this list) together.
        resetRefMapForTesting();
        const injected = makeFakeInjectedResult() as [{ result: { root: Record<string, unknown> } }];
        const injectedRoot = injected[0].result.root;
        injectedRoot.value = 'v';
        injectedRoot.labelledBy = 'inj_1';
        const browser = createMockBrowserApi({ executeScriptStub: () => injected });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        const keySets = new Set<string>();
        function collect(node: unknown): void {
            const fields = node as Record<string, unknown> & { children: unknown[] };
            keySets.add(Object.keys(fields).toSorted((a, b) => a.localeCompare(b)).join(','));
            for(const child of fields.children) {
                collect(child);
            }
        }
        collect(result.root);
        expect([...keySets].toSorted((a, b) => a.localeCompare(b))).toEqual([
            'attributes,children,name,refId,role,tagName',
            'attributes,children,name,refId,role,tagName,value',
        ]);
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
        expect(resolved?.selector).toBe('inj_1');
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
            depth:      5,
            filter:     'interactive',
            maxChars:   1000,
            rootRefKey: undefined,
        });
    });

    it('resolves ref_id through the ref-map and forwards the stored registry key', async () => {
        // The wire `ref_<N>` and page-world registry key (`inj_<N>`) namespaces
        // are disjoint. The handler must consult the ref-map and forward the
        // *stored* registry key to the injected function as `rootRefKey` —
        // never the raw ref string.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_42');
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1, ref_id: entry.refId }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        expect(call?.args[0]).toMatchObject({
            rootRefKey: 'inj_42',
        });
    });

    it('throws RefUnknownError when ref_id is well-formed but not in the map (L-02)', async () => {
        // L-02: split the legacy `InvalidRefError` umbrella. Well-formed
        // ref (passes `validateRefId`) but absent from the RefMap →
        // `RefUnknownError` so the model can distinguish "id never
        // existed in my scope" from "id existed but DOM moved".
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await expect(handler({ tabId: 1, ref_id: 'ref_999' }, TEST_CTX))
            .rejects.toBeInstanceOf(RefUnknownError);
        // Injection MUST NOT happen when the ref doesn't resolve.
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    it('uses ISOLATED world for the injection (security: registry invisible to page)', async () => {
        // fix(dom): move ref registry to ISOLATED world (security)
        //
        // The registry at `globalThis.__csc_ref_registry__v1` must live in the
        // extension content-script world (ISOLATED), NOT the page's main world.
        // Running in ISOLATED means:
        //   - Pre-plant attack eliminated: page cannot write `globalThis.__csc_ref_registry__v1`
        //     before our `??=` runs (different `globalThis` object).
        //   - Post-tamper attack eliminated: page cannot write to `idToRef` or
        //     observe `counter` to predict future `inj_<N>` keys.
        //   - DOM walking is unaffected: both worlds share the live DOM tree.
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1 }, TEST_CTX);
        expect(browser.calls.executeScript[0]?.world).toBe('ISOLATED');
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
            allocate:       refMap.allocate.bind(refMap),
            allocateBatch:  refMap.allocateBatch.bind(refMap),
            bumpGeneration: refMap.bumpGeneration.bind(refMap),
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
        // isn't in the map now throws `RefUnknownError` (L-02 split),
        // but at the refMap.resolve lane — not at validateRefId. That's
        // the contract we're pinning: format-passing refs reach
        // refMap.resolve where the not-in-map condition is detected and
        // narrowed.
        resetRefMapForTesting();
        const browser = createMockBrowserApi();
        const handler = buildReadPageHandler({ browser, refMap });
        // ref_42 is well-formed by validateRefId but not in the (just-reset)
        // map. The handler must fail at refMap.resolve, not earlier. Note
        // `RefUnknownError extends SafariConnectorError` (not
        // `InvalidRefError`) — the codes are siblings post-L-02.
        await expect(handler({ tabId: 1, ref_id: 'ref_42' }, TEST_CTX))
            .rejects.toBeInstanceOf(RefUnknownError);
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
        const entry = refMap.allocate(1, MCP_A, 'inj_0');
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

    // ─── rootRefKey: WeakMap registry key (replaces idPrefix + rootSelector) ──
    //
    // The old approach used a crypto-random `idPrefix` (stamped as
    // `data-claude-ref` attributes) and `rootSelector` (a CSS attribute
    // selector string). The new approach uses the page-world WeakMap registry:
    // element identity is stored in `globalThis.__csc_ref_registry__v1`;
    // `rootRefKey` is the `inj_<N>` key that the injected function looks up
    // directly in the registry. No DOM mutation, no selector string injection.

    it('sends rootRefKey: undefined when no ref_id is provided', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1 }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { rootRefKey: unknown, idPrefix?: unknown };
        expect(args.rootRefKey).toBeUndefined();
        // idPrefix must NOT be present in the args (the old attribute approach is gone).
        expect(args.idPrefix).toBeUndefined();
    });

    it('sends rootRefKey equal to the stored selector when ref_id resolves', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_77');
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeFakeInjectedResult(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        await handler({ tabId: 1, ref_id: entry.refId }, TEST_CTX);
        const call = browser.calls.executeScript[0];
        const args = call?.args[0] as { rootRefKey: unknown };
        expect(args.rootRefKey).toBe('inj_77');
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

    it('throws RefStaleError when ref_id resolves but element is gone (R6 fix + L-02)', async () => {
        // L-02 cluster-1: the legacy code was `InvalidRefError`. After
        // splitting the umbrella, this case maps to `RefStaleError`
        // (RefMap had the entry, but the live DOM no longer has it).
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_3');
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
            .rejects.toBeInstanceOf(RefStaleError);
    });

    it('still walks subtree when ref_id resolves and element is present', async () => {
        // Positive control for the fix: when the page-world doesn't surface
        // `error`, the handler returns the walked tree as before.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_3');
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
        // `> FULL_OUTPUT_MAX`, so 5_000_000 is allowed.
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

// ─────────────────────────────────────────────────────────────────────────────
// M-03: handler-side hard-trim backstop
//
// The 2026-05-20 E2E test pass found `read_page max_chars:30000` returning 70k
// chars envelope-wide. The page-world walker's pre-serialization estimate is
// coarse — collected attributes, long names, and per-child overhead can push
// the final serialized envelope past the budget even when the walker reported
// no truncation. The handler-side hard-trim re-measures the actual
// `JSON.stringify` size and chops trailing-deep sub-trees until it fits.
// ─────────────────────────────────────────────────────────────────────────────

describe('read_page — M-03 handler-side hard-trim', () => {
    function makeOversizedTree(): unknown {
        // Build a tree whose serialized form is well over 30 000 chars even
        // though the walker would have reported `chars: 200`. Simulates the
        // E2E regression: the walker's coarse pre-estimate massively
        // undercounted real-world envelopes.
        const children: unknown[] = [];
        // Fat children: long names, many attributes.
        const fatAttrs: Record<string, string> = {
            id:           'a-very-very-very-long-id-that-takes-up-many-bytes',
            'aria-label': 'a verbose accessibility label '.repeat(20),
            href:         'https://example.com/some/very/long/url/path?with=many&query=params',
            title:        'tooltip text that is also quite long indeed',
        };
        for(let i = 0; i < 200; i += 1) {
            children.push({
                refId:      `inj_${(i + 1).toString()}`,
                tagName:    'button',
                role:       'button',
                name:       `Click me number ${i.toString()} with a verbose description`,
                selector:   `inj_${(i + 1).toString()}`,
                attributes: fatAttrs,
                children:   [],
            });
        }
        return [{
            result: {
                root: {
                    refId:      'inj_0',
                    tagName:    'body',
                    role:       'body',
                    name:       'body-name',
                    selector:   'inj_0',
                    attributes: {},
                    children,
                },
                // The walker UNDER-reported chars — that's the regression
                // surface this backstop guards against.
                truncated: false,
                chars:     200,
                url:       'https://example.com/',
                title:     'Example',
            },
        }];
    }

    it('hard-trims the envelope when serialized size exceeds max_chars', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeOversizedTree(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        const result = await handler({ tabId: 1, max_chars: 5000 }, TEST_CTX);
        // The serialized envelope (specifically: the root subtree) must be
        // ≤ max_chars after trimming.
        const serialized = JSON.stringify(result.root);
        expect(serialized.length).toBeLessThanOrEqual(5000);
        // And we must report the truncation.
        expect(result.truncated).toBe(true);
    });

    it('hard-trims when caller asked for 30 000 chars (the E2E regression case)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => makeOversizedTree(),
        });
        const handler = buildReadPageHandler({ browser, refMap });
        const result = await handler({ tabId: 1, max_chars: 30_000 }, TEST_CTX);
        const serialized = JSON.stringify(result.root);
        // 30 000-char budget MUST be honored envelope-wide. The pre-fix bug
        // surfaced ~70 000 chars here.
        expect(serialized.length).toBeLessThanOrEqual(30_000);
        expect(result.truncated).toBe(true);
    });

    it('passes through when the tree comfortably fits under max_chars', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{
                result: {
                    root: {
                        refId:      'inj_0',
                        tagName:    'body',
                        role:       'body',
                        name:       'small',
                        selector:   'inj_0',
                        attributes: {},
                        children:   [],
                    },
                    truncated: false,
                    chars:     50,
                    url:       'https://x.com',
                    title:     'X',
                },
            }],
        });
        const handler = buildReadPageHandler({ browser, refMap });
        const result = await handler({ tabId: 1, max_chars: 10_000 }, TEST_CTX);
        // Small tree → no trim, no truncation flag.
        expect(result.truncated).toBe(false);
        expect(result.root).not.toBeNull();
    });
});

describe('read_page — full-output second pass', () => {
    interface Node { refId?: string, selector?: string, tagName: string, role: string, name: string, attributes: Record<string, string>, children: Node[] }

    function leaf(i: number, withIds: boolean): Node {
        return {
            ...(withIds ? { refId: `inj_${i.toString()}`, selector: `inj_${i.toString()}` } : {}),
            tagName:    'BUTTON',
            role:       'button',
            name:       `b${i.toString()}`,
            attributes: {},
            children:   [],
        };
    }

    function tree(n: number, withIds: boolean): Node {
        return {
            ...(withIds ? { refId: 'inj_root', selector: 'inj_root' } : {}),
            tagName:    'BODY',
            role:       'body',
            name:       '',
            attributes: {},
            children:   Array.from({ length: n }, (_, i) => leaf(i, withIds)),
        };
    }

    function frame(root: Node | null, truncated: boolean, extra: Record<string, unknown> = {}): unknown {
        return [{ result: { root, truncated, chars: 0, url: 'https://x.com/', title: 'X', ...extra } }];
    }

    /** Stub: first call = pass 1 (walker-truncated), second = pass 2 (plain). */
    function twoPassStub(second: () => unknown): (details: { args: unknown[] }) => unknown {
        let calls = 0;
        return () => {
            calls += 1;
            return calls === 1 ? frame(tree(3, true), true) : second();
        };
    }

    it('does not run a second pass or attach _fullOutput when nothing was truncated', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({ executeScriptStub: () => frame(tree(3, true), false) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(browser.calls.executeScript).toHaveLength(1);
        expect(Object.keys(result)).not.toContain('_fullOutput');
    });

    it('fits a walk over the inline limit by bytes and runs pass 2, so the complete file is ref-free', async () => {
        resetRefMapForTesting();
        // A tree under max_chars whose result JSON is over the inline limit:
        // the inline tree is cut to fit, and the complete tree is saved.
        let calls = 0;
        const browser = createMockBrowserApi({
            executeScriptStub: () => {
                calls += 1;
                return calls === 1 ? frame(tree(1500, true), false) : frame(tree(1500, false), false);
            },
        });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1, max_chars: 1_000_000 }, TEST_CTX);
        const { _fullOutput: full, ...inline } = result;
        expect(inline.truncated).toBe(true);
        expect(new TextEncoder().encode(JSON.stringify(inline)).length).toBeLessThanOrEqual(INLINE_RESULT_MAX_BYTES - 1000);
        expect(inline.root?.children.length).toBeGreaterThan(0);
        expect(inline.root?.children.length).toBeLessThan(1500);
        expect(browser.calls.executeScript).toHaveLength(2);
        expect(full?.ext).toBe('json');
        expect(full?.content).not.toContain('refId');
        expect((JSON.parse(full?.content ?? 'null') as Node).children).toHaveLength(1500);
    });

    it('does not run pass 2 for an untruncated result at or under the inline limit', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({ executeScriptStub: () => frame(tree(10, true), false) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1, max_chars: 1_000_000 }, TEST_CTX);
        expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(INLINE_RESULT_MAX_BYTES);
        expect(browser.calls.executeScript).toHaveLength(1);
        expect(Object.keys(result)).not.toContain('_fullOutput');
    });

    it('runs pass 2 over the same scope in plain mode with the full budget', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_42');
        const browser = createMockBrowserApi({ executeScriptStub: twoPassStub(() => frame(tree(50, false), false)) });
        const result = await buildReadPageHandler({ browser, refMap })(
            { tabId: 1, depth: 7, filter: 'interactive', max_chars: 900, ref_id: entry.refId },
            TEST_CTX
        );
        expect(browser.calls.executeScript).toHaveLength(2);
        expect(browser.calls.executeScript[1]?.args[0]).toEqual({
            depth:           7,
            filter:          'interactive',
            maxChars:        5_000_000,
            rootRefKey:      'inj_42',
            plain:           true,
            plainDeadlineMs: 3000,
        });
        expect(result._fullOutput?.ext).toBe('json');
        expect(result._fullOutput?.truncated).toBe(false);
        const parsed = JSON.parse(result._fullOutput?.content ?? 'null') as Node;
        expect(parsed.children).toHaveLength(50);
        expect(parsed.children[49]?.name).toBe('b49');
    });

    it('keeps the inline result identical to a read with no second pass', async () => {
        resetRefMapForTesting();
        const withPass2 = await buildReadPageHandler({
            browser: createMockBrowserApi({ executeScriptStub: twoPassStub(() => frame(tree(50, false), false)) }),
            refMap,
        })({ tabId: 1 }, TEST_CTX);
        resetRefMapForTesting();
        const pass2Fails = await buildReadPageHandler({
            browser: createMockBrowserApi({ executeScriptStub: twoPassStub(() => Promise.reject(new Error('boom'))) }),
            refMap,
        })({ tabId: 1 }, TEST_CTX);
        const { _fullOutput: _ignored, ...inline } = withPass2;
        expect(inline).toEqual(pass2Fails);
    });

    it('never bumps the ref-map generation or allocates refs in pass 2', async () => {
        resetRefMapForTesting();
        let bumps = 0;
        const counting = {
            ...refMap,
            allocate:       refMap.allocate.bind(refMap),
            allocateBatch:  refMap.allocateBatch.bind(refMap),
            resolve:        refMap.resolve.bind(refMap),
            clearTab:       refMap.clearTab.bind(refMap),
            clearScope:     refMap.clearScope.bind(refMap),
            size:           refMap.size.bind(refMap),
            bumpGeneration: (tabId: number, mcp: string): number => {
                bumps += 1;
                return refMap.bumpGeneration(tabId, mcp);
            },
        };
        const browser = createMockBrowserApi({ executeScriptStub: twoPassStub(() => frame(tree(50, false), false)) });
        const result = await buildReadPageHandler({ browser, refMap: counting })({ tabId: 1 }, TEST_CTX);
        expect(result._fullOutput).toBeDefined();
        expect(bumps).toBe(1);
        // Only pass 1's four nodes hold refs; all still resolve.
        expect(refMap.size(1, MCP_A)).toBe(4);
        expect(refMap.resolve(1, MCP_A, result.root?.refId ?? '')).toBeDefined();
    });

    it('returns pass 1 unchanged when pass 2 throws', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({ executeScriptStub: twoPassStub(() => Promise.reject(new Error('No tab with id: 1'))) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(result.truncated).toBe(true);
        expect(result.root?.children).toHaveLength(3);
        expect(result._fullOutput).toBeUndefined();
    });

    it('returns pass 1 unchanged when pass 2 reports the root element gone', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: twoPassStub(() => frame(null, false, { error: 'element-not-found' })),
        });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(result.truncated).toBe(true);
        expect(result._fullOutput).toBeUndefined();
    });

    it('marks the full output truncated when pass 2 also hit its cap', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({ executeScriptStub: twoPassStub(() => frame(tree(50, false), true)) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(result._fullOutput?.truncated).toBe(true);
    });

    it('runs pass 2 when only the handler-side hard trim truncated the tree', async () => {
        resetRefMapForTesting();
        let calls = 0;
        const browser = createMockBrowserApi({
            executeScriptStub: () => {
                calls += 1;
                // Walker says "fits", but the tree is far over max_chars.
                return calls === 1 ? frame(tree(50, true), false) : frame(tree(50, false), false);
            },
        });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1, max_chars: 300 }, TEST_CTX);
        expect(result.truncated).toBe(true);
        expect(browser.calls.executeScript).toHaveLength(2);
        expect(result._fullOutput).toBeDefined();
    });

    /** Manual backstop scheduler: resolves `scheduled` with the timer's callback. */
    function manualLimits(): { limits: FullOutputPassLimits, scheduled: Promise<{ fire: () => void, ms: number }>, cancelled: () => boolean } {
        let cancelled = false;
        const { promise: scheduled, resolve: onScheduled } = Promise.withResolvers<{ fire: () => void, ms: number }>();
        const limits: FullOutputPassLimits = {
            walkDeadlineMs: 1234,
            backstopMs:     5000,
            schedule:       (cb, ms) => {
                onScheduled({ fire: cb, ms });
                return () => {
                    cancelled = true;
                };
            },
        };
        return { limits, scheduled, cancelled: () => cancelled };
    }

    it('passes the injected page-world deadline to pass 2', async () => {
        resetRefMapForTesting();
        const { limits } = manualLimits();
        const browser = createMockBrowserApi({ executeScriptStub: twoPassStub(() => frame(tree(5, false), false)) });
        await buildReadPageHandler({ browser, refMap, fullOutputLimits: limits })({ tabId: 1 }, TEST_CTX);
        expect((browser.calls.executeScript[1]?.args[0] as { plainDeadlineMs?: number }).plainDeadlineMs).toBe(1234);
    });

    it('returns pass 1 with no full output when pass 2 outlives the backstop', async () => {
        resetRefMapForTesting();
        const { limits, scheduled } = manualLimits();
        const browser = createMockBrowserApi({
            executeScriptStub: twoPassStub(() => new Promise(() => { /* pass 2 never settles */ })),
        });
        const pending = buildReadPageHandler({ browser, refMap, fullOutputLimits: limits })({ tabId: 1 }, TEST_CTX);
        const timer = await scheduled;
        expect(timer.ms).toBe(5000);
        timer.fire();
        const result = await pending;
        expect(result.truncated).toBe(true);
        expect(result.root?.children).toHaveLength(3);
        expect(result._fullOutput).toBeUndefined();
    });

    it('cancels the backstop when pass 2 finishes first', async () => {
        resetRefMapForTesting();
        const { limits, cancelled } = manualLimits();
        const browser = createMockBrowserApi({ executeScriptStub: twoPassStub(() => frame(tree(5, false), false)) });
        const result = await buildReadPageHandler({ browser, refMap, fullOutputLimits: limits })({ tabId: 1 }, TEST_CTX);
        expect(result._fullOutput).toBeDefined();
        expect(cancelled()).toBe(true);
    });

    it('attaches nothing when the plain walk returns no tree (deadline before the root)', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({ executeScriptStub: twoPassStub(() => frame(null, true)) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(result.truncated).toBe(true);
        expect(result._fullOutput).toBeUndefined();
    });

    /** A tree whose JSON is ~`n` million characters: `n` children with 1,000,000-char names. */
    function hugeTree(n: number): Node {
        const root = tree(0, false);
        root.children = Array.from({ length: n }, (_, i) => ({ ...leaf(i, false), name: 'x'.repeat(1_000_000) }));
        return root;
    }

    it('cuts the file at 5,000,000 characters, keeps it valid JSON, and flags it truncated', async () => {
        resetRefMapForTesting();
        // Seven ~1 MB children: five would already pass 5,000,000 characters.
        const browser = createMockBrowserApi({ executeScriptStub: twoPassStub(() => frame(hugeTree(7), false)) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        const full = result._fullOutput;
        expect(full?.ext).toBe('json');
        expect(full?.truncated).toBe(true);
        expect(full?.content.length).toBeLessThanOrEqual(5_000_000);
        // Nearly full: only the one child that did not fit is missing.
        expect(full?.content.length).toBeGreaterThan(4_000_000);
        const parsed = JSON.parse(full?.content ?? 'null') as Node;
        expect(parsed.children).toHaveLength(4);
        expect(full?.content).not.toContain('refId');
    });

    it('does not flag a file under the cap truncated', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({ executeScriptStub: twoPassStub(() => frame(hugeTree(4), false)) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(result._fullOutput?.truncated).toBe(false);
        expect(result._fullOutput?.content.length).toBeLessThanOrEqual(5_000_000);
        expect((JSON.parse(result._fullOutput?.content ?? 'null') as Node).children).toHaveLength(4);
    });
});

describe('read_page — inline tree fitted to the inline result limit', () => {
    interface Node { refId?: string, selector?: string, tagName: string, role: string, name: string, attributes: Record<string, string>, children: Node[] }

    const BUDGET = INLINE_RESULT_MAX_BYTES - 1000;
    const encoder = new TextEncoder();

    /** UTF-8 bytes of the result as the app measures it (without `_fullOutput`). */
    function inlineBytes(result: { _fullOutput?: unknown }): number {
        const { _fullOutput: _ignored, ...inline } = result;
        return encoder.encode(JSON.stringify(inline)).length;
    }

    function bigTree(n: number, withIds: boolean, name: (i: number) => string): Node {
        const ids = (key: string): Partial<Node> => (withIds ? { refId: key, selector: key } : {});
        return {
            ...ids('inj_root'),
            tagName:    'BODY',
            role:       'body',
            name:       '',
            attributes: {},
            children:   Array.from({ length: n }, (_, i) => ({
                ...ids(`inj_${i.toString()}`),
                tagName:    'A',
                role:       'link',
                name:       name(i),
                attributes: { href: `/item/${i.toString()}` },
                children:   [],
            })),
        };
    }

    function frame(root: Node | null, extra: Record<string, unknown> = {}): unknown {
        return [{ result: { root, truncated: false, chars: 0, url: 'https://x.com/', title: 'X', ...extra } }];
    }

    /** Pass 1 returns `first`; pass 2 returns the same tree without ids. */
    function stub(first: Node, extra: Record<string, unknown> = {}): () => unknown {
        let calls = 0;
        return () => {
            calls += 1;
            return calls === 1 ? frame(first, extra) : frame(stripIds(first));
        };
    }

    function stripIds(node: Node): Node {
        return { tagName: node.tagName, role: node.role, name: node.name, attributes: node.attributes, children: node.children.map(c => stripIds(c)) };
    }

    function allNodes(root: Node | null): Node[] {
        const out: Node[] = root === null ? [] : [root];
        // The iterator sees nodes appended while it runs.
        for(const n of out) {
            out.push(...n.children);
        }
        return out;
    }

    it('fits a default read of a large page with refs and saves the complete ref-free tree', async () => {
        resetRefMapForTesting();
        const page = bigTree(3000, true, i => `Product listing number ${i.toString()} with a description`);
        const browser = createMockBrowserApi({ executeScriptStub: stub(page) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(inlineBytes(result)).toBeLessThanOrEqual(BUDGET);
        expect(result.truncated).toBe(true);
        expect(result.chars).toBe(JSON.stringify(result.root).length);
        expect(result.chars).toBeLessThanOrEqual(50_000);
        const nodes = allNodes(result.root);
        expect(nodes.length).toBeGreaterThan(100);
        for(const n of nodes) {
            expect(refMap.resolve(1, MCP_A, n.refId ?? '')).toBeDefined();
        }
        const full = result._fullOutput;
        expect(full?.content).not.toContain('refId');
        expect((JSON.parse(full?.content ?? 'null') as Node).children).toHaveLength(3000);
    });

    it('fits a multi-byte tree that is under max_chars but over the byte budget', async () => {
        resetRefMapForTesting();
        const page = bigTree(250, true, () => '漢字😀'.repeat(15));
        expect(JSON.stringify(stripIds(page)).length).toBeLessThan(50_000);
        expect(encoder.encode(JSON.stringify(stripIds(page))).length).toBeGreaterThan(BUDGET);
        const browser = createMockBrowserApi({ executeScriptStub: stub(page) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(inlineBytes(result)).toBeLessThanOrEqual(BUDGET);
        expect(result.truncated).toBe(true);
        expect(result.root?.children.length).toBeGreaterThan(0);
        expect(result.root?.children.length).toBeLessThan(250);
        expect(result._fullOutput).toBeDefined();
    });

    it('returns a small page unchanged with no _fullOutput', async () => {
        resetRefMapForTesting();
        const page = bigTree(5, true, i => `b${i.toString()}`);
        const browser = createMockBrowserApi({ executeScriptStub: stub(page) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(browser.calls.executeScript).toHaveLength(1);
        expect(Object.keys(result)).toEqual(['root', 'truncated', 'chars', 'url', 'title']);
        expect(result.truncated).toBe(false);
        expect(result.chars).toBe(JSON.stringify(result.root).length);
        expect(result.root?.children.map(c => c.name)).toEqual(['b0', 'b1', 'b2', 'b3', 'b4']);
    });

    it('lets a max_chars smaller than the byte budget govern', async () => {
        resetRefMapForTesting();
        const page = bigTree(3000, true, i => `item ${i.toString()}`);
        const browser = createMockBrowserApi({ executeScriptStub: stub(page) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1, max_chars: 2000 }, TEST_CTX);
        expect(result.truncated).toBe(true);
        expect(result.chars).toBe(JSON.stringify(result.root).length);
        expect(result.chars).toBeLessThanOrEqual(2000);
        expect(result.chars).toBeGreaterThan(1800);
        expect(result._fullOutput).toBeDefined();
    });

    it('fits filter: "interactive" and ref_id reads the same way', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_42');
        const page = bigTree(3000, true, i => `Product listing number ${i.toString()} with a description`);
        for(const params of [{ tabId: 1, filter: 'interactive' }, { tabId: 1, ref_id: entry.refId }]) {
            const browser = createMockBrowserApi({ executeScriptStub: stub(page) });
            const result = await buildReadPageHandler({ browser, refMap })(params, TEST_CTX);
            expect(inlineBytes(result)).toBeLessThanOrEqual(BUDGET);
            expect(result.truncated).toBe(true);
            expect(result.root?.refId).toMatch(/^ref_\d+$/);
            expect(result._fullOutput).toBeDefined();
        }
    });

    it('cuts a huge url and title and still returns a tree', async () => {
        resetRefMapForTesting();
        const page = bigTree(5, true, i => `b${i.toString()}`);
        const url = `https://x.com/?q=${'q'.repeat(200_000)}`;
        const browser = createMockBrowserApi({ executeScriptStub: stub(page, { url, title: '😀'.repeat(100_000) }) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(inlineBytes(result)).toBeLessThanOrEqual(BUDGET);
        expect(result.truncated).toBe(true);
        expect(result.url.endsWith('…')).toBe(true);
        expect(result.title.endsWith('…')).toBe(true);
        expect(result.root?.children).toHaveLength(5);
    });

    it('returns a placeholder root when the root node alone is over the budget', async () => {
        resetRefMapForTesting();
        const page = bigTree(5, true, i => `b${i.toString()}`);
        page.name = 'x'.repeat(100_000);
        const browser = createMockBrowserApi({ executeScriptStub: stub(page) });
        const result = await buildReadPageHandler({ browser, refMap })({ tabId: 1 }, TEST_CTX);
        expect(inlineBytes(result)).toBeLessThanOrEqual(BUDGET);
        expect(result.truncated).toBe(true);
        expect(result.root?.name).toBe('');
        expect(result.root?.children).toEqual([]);
        expect(refMap.resolve(1, MCP_A, result.root?.refId ?? '')?.selector).toBe('inj_root');
    });
});
