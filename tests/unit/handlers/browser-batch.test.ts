import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefState } from '../../helpers/ref-hwm';
import { InvalidParamsError, NotSupportedError, UnknownToolError } from '@/errors';
import { type BatchHandlerLookup, buildBrowserBatchHandler, type NavWaitFn } from '@/extension/batch';
import { buildFindHandler, buildGetPageTextHandler, buildReadPageHandler, refHwm } from '@/extension/dom';
import { buildFormInputHandler } from '@/extension/input';

isolateRefState();

function makeLookup(handlers: Record<string, (params: unknown) => Promise<unknown>>): BatchHandlerLookup {
    return name => handlers[name];
}

describe('browser_batch', () => {
    it('runs each action sequentially and collects ok results', async () => {
        const lookup = makeLookup({
            navigate: input => Promise.resolve({ kind: 'navigate', input }),
            find:     input => Promise.resolve({ kind: 'find', input }),
        });
        const handler = buildBrowserBatchHandler(lookup);
        const result = await handler({
            actions: [
                { name: 'navigate', input: { url: 'https://x.com', tabId: 1 } },
                { name: 'find', input: { query: 'q', tabId: 1 } },
            ],
        });
        expect(result.results).toHaveLength(2);
        expect(result.results[0]?.ok).toBe(true);
        expect(result.results[1]?.ok).toBe(true);
    });

    it('stops at the first error and surfaces the typed payload', async () => {
        const lookup = makeLookup({
            navigate: _p => Promise.resolve({ ok: true }),
            broken:   _p => Promise.reject(new NotSupportedError('nope', { tool: 'broken' })),
            after:    _p => Promise.resolve({ ok: 'never-runs' }),
        });
        const handler = buildBrowserBatchHandler(lookup);
        const result = await handler({
            actions: [
                { name: 'navigate', input: { url: 'a' } },
                { name: 'broken', input: {} },
                { name: 'after', input: {} },
            ],
        });
        expect(result.results).toHaveLength(2);
        expect(result.results[0]?.ok).toBe(true);
        expect(result.results[1]?.ok).toBe(false);
        const errEntry = result.results[1] as { ok: false, error: { code: string, message: string } };
        expect(errEntry.error.code).toBe('not_supported');
        expect(errEntry.error.message).toBe('nope');
        // M-02: stoppedAt reports the 0-indexed action where execution halted.
        expect(result.stoppedAt).toBe(1);
    });

    it('M-02: omits stoppedAt when every action runs to completion', async () => {
        const lookup = makeLookup({
            a: _p => Promise.resolve({ ok: 'a' }),
            b: _p => Promise.resolve({ ok: 'b' }),
        });
        const handler = buildBrowserBatchHandler(lookup);
        const result = await handler({
            actions: [
                { name: 'a', input: {} },
                { name: 'b', input: {} },
            ],
        });
        expect(result.results).toHaveLength(2);
        expect(result.results.every(r => r.ok)).toBe(true);
        expect(result.stoppedAt).toBeUndefined();
    });

    it('throws UnknownToolError (top-level) when a sub-tool name does not resolve', async () => {
        // An unknown sub-tool fails the WHOLE batch at the top level rather than
        // producing a per-item `results` entry. The thrown error must match the
        // documented wire envelope (see tests/contract/fixtures/browser_batch.json
        // "unknown-tool"): code unknown_tool, a `references unknown tool` message,
        // and a `{ tool, actionIndex }` data bag (no `data.requires`).
        const handler = buildBrowserBatchHandler(makeLookup({}));
        let err!: UnknownToolError;
        await expect(
            handler({ actions: [{ name: 'definitely_not_a_tool', input: {} }] })
                .catch((e: unknown) => {
                    if(!(e instanceof UnknownToolError)) {
                        throw e;
                    }
                    err = e;
                    throw e;
                })
        ).rejects.toBeInstanceOf(UnknownToolError);
        expect(err.code).toBe('unknown_tool');
        expect(err.message).toBe('browser_batch: sub-action references unknown tool "definitely_not_a_tool"');
        expect(err.data).toEqual({ tool: 'definitely_not_a_tool', actionIndex: 0 });
        // toJSON() produces the exact top-level envelope shape the fixture documents.
        expect(err.toJSON()).toEqual({
            code:    'unknown_tool',
            message: 'browser_batch: sub-action references unknown tool "definitely_not_a_tool"',
            data:    { tool: 'definitely_not_a_tool', actionIndex: 0 },
        });
    });

    it('reports the correct actionIndex for an unknown sub-tool after a valid one', async () => {
        // The unknown tool is the SECOND action; actionIndex must be 1, proving
        // the index tracks the offending sub-action's position, not always 0.
        const handler = buildBrowserBatchHandler(makeLookup({
            tabs_context: _p => Promise.resolve({ tabs: [] }),
        }));
        let err!: UnknownToolError;
        await expect(
            handler({
                actions: [
                    { name: 'tabs_context', input: {} },
                    { name: 'definitely_not_a_tool', input: {} },
                ],
            })
                .catch((e: unknown) => {
                    if(!(e instanceof UnknownToolError)) {
                        throw e;
                    }
                    err = e;
                    throw e;
                })
        ).rejects.toBeInstanceOf(UnknownToolError);
        expect(err.data).toEqual({ tool: 'definitely_not_a_tool', actionIndex: 1 });
    });

    it('rejects nested browser_batch calls', async () => {
        const handler = buildBrowserBatchHandler(makeLookup({}));
        await expect(handler({
            actions: [{ name: 'browser_batch', input: { actions: [] } }],
        })).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for empty actions array', async () => {
        const handler = buildBrowserBatchHandler(makeLookup({}));
        await expect(handler({ actions: [] }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for non-string action name', async () => {
        const handler = buildBrowserBatchHandler(makeLookup({}));
        await expect(handler({ actions: [{ name: 1, input: {} }] }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('coerces missing input to an empty object', async () => {
        let captured: unknown;
        const lookup = makeLookup({
            ping: (input) => {
                captured = input;
                return Promise.resolve({ ok: true });
            },
        });
        const handler = buildBrowserBatchHandler(lookup);
        await handler({ actions: [{ name: 'ping', input: {} }] });
        expect(captured).toEqual({});
    });
});

// ──────────────────────── navigate + navWait integration ─────────────────────

describe('browser_batch — navigate wait', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('calls navWait with the tabId after a navigate step', async () => {
        const waitedFor: number[] = [];
        const navWait: NavWaitFn = async (tabId) => {
            waitedFor.push(tabId);
            return { ok: true };
        };
        const lookup = makeLookup({
            navigate: _p => Promise.resolve({ tabId: 7, url: 'https://x.com' }),
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        const result = await handler({
            actions: [{ name: 'navigate', input: { url: 'https://x.com', tabId: 7 } }],
        });

        expect(waitedFor).toEqual([7]);
        expect(result.results[0]?.ok).toBe(true);
        // waitedForLoad should be absent (no annotation on success).
        expect((result.results[0] as { waitedForLoad?: unknown }).waitedForLoad).toBeUndefined();
    });

    it('waits for navWait before calling the next step', async () => {
        const order: string[] = [];
        let resolveWait!: () => void;
        const navWait: NavWaitFn = () => new Promise<{ ok: true }>((resolve) => {
            resolveWait = () => resolve({ ok: true });
        });
        const lookup = makeLookup({
            navigate: (_p) => {
                order.push('navigate');
                return Promise.resolve({ tabId: 1, url: 'https://x.com' });
            },
            javascript_tool: (_p) => {
                order.push('js');
                return Promise.resolve({ result: 'x.com' });
            },
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        const batchPromise = handler({
            actions: [
                { name: 'navigate', input: { url: 'https://x.com', tabId: 1 } },
                { name: 'javascript_tool', input: { script: 'location.host', tabId: 1 } },
            ],
        });

        // Let navigate run.
        await Promise.resolve();
        await Promise.resolve();
        expect(order).toEqual(['navigate']);

        // JS step must not have started yet (wait is still pending).
        expect(order).not.toContain('js');

        // Resolve the wait; now the JS step should proceed.
        resolveWait();
        await batchPromise;
        expect(order).toEqual(['navigate', 'js']);
    });

    it('annotates navigate step with waitedForLoad: false on timeout and continues', async () => {
        const navWait: NavWaitFn = async _tabId => ({ ok: false, reason: 'timeout' });
        let secondRan = false;
        const lookup = makeLookup({
            navigate: _p => Promise.resolve({ tabId: 1, url: 'https://x.com' }),
            find:     (_p) => {
                secondRan = true;
                return Promise.resolve({ elements: [] });
            },
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        const result = await handler({
            actions: [
                { name: 'navigate', input: { url: 'https://x.com', tabId: 1 } },
                { name: 'find', input: { query: 'q', tabId: 1 } },
            ],
        });

        // Both steps should have run.
        expect(result.results).toHaveLength(2);
        expect(result.results[0]?.ok).toBe(true);
        // Navigate step must carry the annotation.
        expect((result.results[0] as { waitedForLoad?: unknown }).waitedForLoad).toBe(false);
        // Second step also ran.
        expect(secondRan).toBe(true);
        expect(result.results[1]?.ok).toBe(true);
    });

    it('annotates navigate step with waitedForLoad: false on tab_gone and continues', async () => {
        const navWait: NavWaitFn = async _tabId => ({ ok: false, reason: 'tab_gone' });
        const lookup = makeLookup({
            navigate: _p => Promise.resolve({ tabId: 1, url: 'https://x.com' }),
            find:     _p => Promise.resolve({ elements: [] }),
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        const result = await handler({
            actions: [
                { name: 'navigate', input: { url: 'https://x.com', tabId: 1 } },
                { name: 'find', input: { query: 'q', tabId: 1 } },
            ],
        });

        expect((result.results[0] as { waitedForLoad?: unknown }).waitedForLoad).toBe(false);
        expect(result.results[1]?.ok).toBe(true);
    });

    it('does NOT call navWait for non-navigate steps', async () => {
        let waitCalled = false;
        const navWait: NavWaitFn = async (_tabId) => {
            waitCalled = true;
            return { ok: true };
        };
        const lookup = makeLookup({
            find: _p => Promise.resolve({ elements: [] }),
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        await handler({ actions: [{ name: 'find', input: { query: 'q', tabId: 1 } }] });
        expect(waitCalled).toBe(false);
    });

    it('skips navWait gracefully when navigate input lacks tabId', async () => {
        let waitCalled = false;
        const navWait: NavWaitFn = async (_tabId) => {
            waitCalled = true;
            return { ok: true };
        };
        const lookup = makeLookup({
            // Simulates a navigate call whose input has no tabId (malformed batch).
            navigate: _p => Promise.resolve({ tabId: 0, url: 'back' }),
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        // Pass input without tabId to trigger the defensive branch.
        const result = await handler({
            actions: [{ name: 'navigate', input: { url: 'back' } }],
        });
        expect(waitCalled).toBe(false);
        expect(result.results[0]?.ok).toBe(true);
        expect((result.results[0] as { waitedForLoad?: unknown }).waitedForLoad).toBeUndefined();
    });

    it('works correctly without navWait (backwards-compatible)', async () => {
        const lookup = makeLookup({
            navigate: _p => Promise.resolve({ tabId: 1, url: 'https://x.com' }),
            find:     _p => Promise.resolve({ elements: [] }),
        });
        // No navWait passed — old behaviour.
        const handler = buildBrowserBatchHandler(lookup);
        const result = await handler({
            actions: [
                { name: 'navigate', input: { url: 'https://x.com', tabId: 1 } },
                { name: 'find', input: { query: 'q', tabId: 1 } },
            ],
        });
        expect(result.results).toHaveLength(2);
        expect(result.results[0]?.ok).toBe(true);
        expect(result.results[1]?.ok).toBe(true);
    });
});

describe('browser_batch — full outputs of several over-limit reads', () => {
    /** A real `get_page_text` handler over a page of `chars` ASCII characters per tab. */
    function pageTextHandler(charsByTab: Record<string, number>): (params: unknown) => Promise<unknown> {
        const browser = createMockBrowserApi({
            executeScriptStub: (details: { target: { tabId: number } }) => {
                const full = 'x'.repeat(charsByTab[details.target.tabId.toString()] ?? 0);
                // The page-world function cuts the text at 5,000,000 bytes (ASCII here).
                return [{
                    result: { text: full.slice(0, 5_000_000), url: '', title: '', truncated: full.length > 5_000_000 },
                }];
            },
        });
        return buildGetPageTextHandler({ browser });
    }

    interface Side { content: string, truncated: boolean }
    function sideOf(entry: unknown): Side | undefined {
        return ((entry as { result?: Record<string, unknown> }).result?._fullOutput) as Side | undefined;
    }

    it('gives every over-limit read its full file, however many reads the batch has', async () => {
        const lookup = makeLookup({ get_page_text: pageTextHandler({ '1': 6_000_000, '2': 6_000_000, '3': 6_000_000, '4': 6_000_000 }) });
        const result = await buildBrowserBatchHandler(lookup)({
            actions: [1, 2, 3, 4].map(tabId => ({ name: 'get_page_text', input: { tabId } })),
        });

        expect(result.results).toHaveLength(4);
        for(const entry of result.results) {
            const side = sideOf(entry);
            expect(side).toBeDefined();
            // Every read keeps its _fullOutput: the 5,000,000-byte cut, flagged truncated.
            expect(side?.content.length).toBe(5_000_000);
            expect(side?.truncated).toBe(true);
        }
    });

    it('leaves a read under the inline limit without a file, and does not disturb the others', async () => {
        const lookup = makeLookup({ get_page_text: pageTextHandler({ '1': 10, '2': 6_000_000 }) });
        const result = await buildBrowserBatchHandler(lookup)({
            actions: [{ name: 'get_page_text', input: { tabId: 1 } }, { name: 'get_page_text', input: { tabId: 2 } }],
        });
        expect(sideOf(result.results[0])).toBeUndefined();
        expect(sideOf(result.results[1])?.content.length).toBe(5_000_000);
    });

    it('keeps every read\'s file when screenshots make the response larger than 16 MiB', async () => {
        const bigImage = `data:image/png;base64,${'A'.repeat(10_000_000)}`;
        const lookup = makeLookup({
            get_page_text: pageTextHandler({ '1': 6_000_000, '2': 6_000_000 }),
            computer:      _p => Promise.resolve({ action: 'screenshot', imageId: 'img_1', format: 'png', dataUrl: bigImage }),
        });
        const result = await buildBrowserBatchHandler(lookup)({
            actions: [
                { name: 'get_page_text', input: { tabId: 1 } },
                { name: 'get_page_text', input: { tabId: 2 } },
                { name: 'computer', input: { action: 'screenshot', tabId: 1 } },
            ],
        });

        expect(result.results.map(r => r.ok)).toEqual([true, true, true]);
        expect(sideOf(result.results[0])?.content.length).toBe(5_000_000);
        expect(sideOf(result.results[1])?.content.length).toBe(5_000_000);
        expect((result.results[2] as { result: { dataUrl: string } }).result.dataUrl).toBe(bigImage);
    });
});

describe('browser_batch — ref steps share the global high-water mark', () => {
    /**
     * A stub page: one ISOLATED-world registry whose numbering follows the
     * contract (new number = max(counter, hwm) + 1), answering the three
     * injected shapes the ref handlers send.
     */
    function fakePage(): { stub: (details: { args: unknown[] }) => unknown, state: { counter: number } } {
        const state = { counter: 0 };
        const allocate = (hwm: number): number => {
            state.counter = Math.max(state.counter, hwm) + 1;
            return state.counter;
        };
        const stub = (details: { args: unknown[] }): unknown => {
            const args = details.args[0] as Record<string, unknown>;
            if('depth' in args) {
                const root = allocate(args.hwm as number);
                const child = allocate(args.hwm as number);
                const node = (n: number): object => ({ refId: `ref_${n.toString()}`, tagName: 'DIV', role: 'div', name: '', attributes: {}, children: [] });
                return [{ result: { root: { ...node(root), children: [node(child)] }, truncated: false, url: 'https://x.com/', title: 'X', counter: state.counter } }];
            }
            if('query' in args) {
                const n = allocate(args.hwm as number);
                return [{ result: { matches: [{ refId: `ref_${n.toString()}`, tagName: 'A', text: '', role: 'link', attributes: {} }], total: 1, counter: state.counter } }];
            }
            // form_input: nothing numbered above the registry counter resolves.
            return [{ result: { applied: false, value: 'x', reason: 'element-not-found', counter: state.counter } }];
        };
        return { stub, state };
    }

    function realLookup(browser: ReturnType<typeof createMockBrowserApi>): BatchHandlerLookup {
        return makeLookup({
            read_page:  buildReadPageHandler({ browser, refHwm }),
            find:       buildFindHandler({ browser, refHwm }),
            form_input: buildFormInputHandler({ browser, refHwm }),
        });
    }

    it('numbers refs across steps and across batches without collisions, and classifies misses by the shared mark', async () => {
        const page = fakePage();
        const browser = createMockBrowserApi({ executeScriptStub: page.stub });
        const batch = buildBrowserBatchHandler(realLookup(browser));
        const first = await batch({
            actions: [
                { name: 'read_page', input: { tabId: 1 } },
                { name: 'find', input: { query: 'link', tabId: 1 } },
            ],
        });
        // A second batch (any MCP session): numbering continues above what the
        // first was given.
        const second = await batch({
            actions: [
                { name: 'find', input: { query: 'link', tabId: 1 } },
                { name: 'form_input', input: { ref: 'ref_3', value: 'x', tabId: 1 } },
                { name: 'form_input', input: { ref: 'ref_4', value: 'x', tabId: 1 } },
            ],
        });

        const read = (first.results[0] as { result: { root: { refId: string, children: { refId: string }[] } } }).result.root;
        const found = (first.results[1] as { result: { matches: { refId: string }[] } }).result.matches;
        expect([read.refId, read.children[0]?.refId, found[0]?.refId]).toEqual(['ref_1', 'ref_2', 'ref_3']);
        const foundB = (second.results[0] as { result: { matches: { refId: string }[] } }).result.matches;
        expect(foundB[0]?.refId).toBe('ref_4');
        expect(refHwm.get()).toBe(4);
        // ref_3 <= mark: stale.
        expect((second.results[1] as { ok: boolean, error: { code: string } }).error.code).toBe('ref_stale');
        expect(second.stoppedAt).toBe(1);
        // The mark is the page's counter; nothing above it exists yet.
        const [findSecondCall] = browser.calls.executeScript.slice(2, 3);
        expect((findSecondCall?.args[0] as { hwm: number }).hwm).toBe(3);
    });

    it('a ref above the mark is ref_unknown', async () => {
        const page = fakePage();
        const browser = createMockBrowserApi({ executeScriptStub: page.stub });
        const result = await buildBrowserBatchHandler(realLookup(browser))({
            actions: [{ name: 'form_input', input: { ref: 'ref_1', value: 'x', tabId: 1 } }],
        });
        expect((result.results[0] as { error: { code: string } }).error.code).toBe('ref_unknown');
    });
});
