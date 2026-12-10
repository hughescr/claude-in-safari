import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { InvalidParamsError, NotSupportedError, UnknownToolError } from '@/errors';
import { type BatchHandlerLookup, buildBrowserBatchHandler, type NavWaitFn } from '@/extension/batch';
import { buildGetPageTextHandler, refMap } from '@/extension/dom';
import { FRAME_HEADROOM_BYTES, FRAME_MAX_BYTES, type ToolHandlerContext, jsonWireWeight } from '@/shared';

const TEST_CTX = { mcpUuid: 'test-mcp' };

function makeLookup(handlers: Record<string, (params: unknown, ctx: { mcpUuid: string }) => Promise<unknown>>): BatchHandlerLookup {
    return name => handlers[name];
}

describe('browser_batch', () => {
    it('runs each action sequentially and collects ok results', async () => {
        const lookup = makeLookup({
            navigate: (input, _ctx) => Promise.resolve({ kind: 'navigate', input }),
            find:     (input, _ctx) => Promise.resolve({ kind: 'find', input }),
        });
        const handler = buildBrowserBatchHandler(lookup);
        const result = await handler({
            actions: [
                { name: 'navigate', input: { url: 'https://x.com', tabId: 1 } },
                { name: 'find', input: { query: 'q', tabId: 1 } },
            ],
        }, TEST_CTX);
        expect(result.results).toHaveLength(2);
        expect(result.results[0]?.ok).toBe(true);
        expect(result.results[1]?.ok).toBe(true);
    });

    it('stops at the first error and surfaces the typed payload', async () => {
        const lookup = makeLookup({
            navigate: (_p, _ctx) => Promise.resolve({ ok: true }),
            broken:   (_p, _ctx) => Promise.reject(new NotSupportedError('nope', { tool: 'broken' })),
            after:    (_p, _ctx) => Promise.resolve({ ok: 'never-runs' }),
        });
        const handler = buildBrowserBatchHandler(lookup);
        const result = await handler({
            actions: [
                { name: 'navigate', input: { url: 'a' } },
                { name: 'broken', input: {} },
                { name: 'after', input: {} },
            ],
        }, TEST_CTX);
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
            a: (_p, _ctx) => Promise.resolve({ ok: 'a' }),
            b: (_p, _ctx) => Promise.resolve({ ok: 'b' }),
        });
        const handler = buildBrowserBatchHandler(lookup);
        const result = await handler({
            actions: [
                { name: 'a', input: {} },
                { name: 'b', input: {} },
            ],
        }, TEST_CTX);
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
            handler({ actions: [{ name: 'definitely_not_a_tool', input: {} }] }, TEST_CTX)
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
            tabs_context: (_p, _ctx) => Promise.resolve({ tabs: [] }),
        }));
        let err!: UnknownToolError;
        await expect(
            handler({
                actions: [
                    { name: 'tabs_context', input: {} },
                    { name: 'definitely_not_a_tool', input: {} },
                ],
            }, TEST_CTX)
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
        }, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for empty actions array', async () => {
        const handler = buildBrowserBatchHandler(makeLookup({}));
        await expect(handler({ actions: [] }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for non-string action name', async () => {
        const handler = buildBrowserBatchHandler(makeLookup({}));
        await expect(handler({ actions: [{ name: 1, input: {} }] }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('coerces missing input to an empty object', async () => {
        let captured: unknown;
        const lookup = makeLookup({
            ping: (input, _ctx) => {
                captured = input;
                return Promise.resolve({ ok: true });
            },
        });
        const handler = buildBrowserBatchHandler(lookup);
        await handler({ actions: [{ name: 'ping', input: {} }] }, TEST_CTX);
        expect(captured).toEqual({});
    });

    it('forwards mcpUuid context to nested handlers', async () => {
        let capturedCtx: { mcpUuid: string } | undefined;
        const lookup = makeLookup({
            ping: (_input, ctx) => {
                capturedCtx = ctx;
                return Promise.resolve({ ok: true });
            },
        });
        const handler = buildBrowserBatchHandler(lookup);
        await handler({ actions: [{ name: 'ping', input: {} }] }, { mcpUuid: 'mcp-abc' });
        expect(capturedCtx?.mcpUuid).toBe('mcp-abc');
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
            navigate: (_p, _ctx) => Promise.resolve({ tabId: 7, url: 'https://x.com' }),
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        const result = await handler({
            actions: [{ name: 'navigate', input: { url: 'https://x.com', tabId: 7 } }],
        }, TEST_CTX);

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
            navigate: (_p, _ctx) => {
                order.push('navigate');
                return Promise.resolve({ tabId: 1, url: 'https://x.com' });
            },
            javascript_tool: (_p, _ctx) => {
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
        }, TEST_CTX);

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
            navigate: (_p, _ctx) => Promise.resolve({ tabId: 1, url: 'https://x.com' }),
            find:     (_p, _ctx) => {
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
        }, TEST_CTX);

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
            navigate: (_p, _ctx) => Promise.resolve({ tabId: 1, url: 'https://x.com' }),
            find:     (_p, _ctx) => Promise.resolve({ elements: [] }),
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        const result = await handler({
            actions: [
                { name: 'navigate', input: { url: 'https://x.com', tabId: 1 } },
                { name: 'find', input: { query: 'q', tabId: 1 } },
            ],
        }, TEST_CTX);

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
            find: (_p, _ctx) => Promise.resolve({ elements: [] }),
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        await handler({ actions: [{ name: 'find', input: { query: 'q', tabId: 1 } }] }, TEST_CTX);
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
            navigate: (_p, _ctx) => Promise.resolve({ tabId: 0, url: 'back' }),
        });
        const handler = buildBrowserBatchHandler(lookup, navWait);
        // Pass input without tabId to trigger the defensive branch.
        const result = await handler({
            actions: [{ name: 'navigate', input: { url: 'back' } }],
        }, TEST_CTX);
        expect(waitCalled).toBe(false);
        expect(result.results[0]?.ok).toBe(true);
        expect((result.results[0] as { waitedForLoad?: unknown }).waitedForLoad).toBeUndefined();
    });

    it('works correctly without navWait (backwards-compatible)', async () => {
        const lookup = makeLookup({
            navigate: (_p, _ctx) => Promise.resolve({ tabId: 1, url: 'https://x.com' }),
            find:     (_p, _ctx) => Promise.resolve({ elements: [] }),
        });
        // No navWait passed — old behaviour.
        const handler = buildBrowserBatchHandler(lookup);
        const result = await handler({
            actions: [
                { name: 'navigate', input: { url: 'https://x.com', tabId: 1 } },
                { name: 'find', input: { query: 'q', tabId: 1 } },
            ],
        }, TEST_CTX);
        expect(result.results).toHaveLength(2);
        expect(result.results[0]?.ok).toBe(true);
        expect(result.results[1]?.ok).toBe(true);
    });
});

describe('browser_batch — sharing the response frame between full outputs', () => {
    const FRAME_BUDGET = FRAME_MAX_BYTES - FRAME_HEADROOM_BYTES;

    /** A real `get_page_text` handler over a page of `chars` ASCII characters per tab. */
    function pageTextHandler(charsByTab: Record<string, number>): (params: unknown, ctx: ToolHandlerContext) => Promise<unknown> {
        const browser = createMockBrowserApi({
            executeScriptStub: (details: { target: { tabId: number } }) => {
                const full = 'x'.repeat(charsByTab[details.target.tabId.toString()] ?? 0);
                const truncated = full.length > 100_000;
                return [{
                    result: {
                        text:  full.slice(0, 100_000),
                        url:   '',
                        title: '',
                        truncated,
                        ...(truncated ? { full: { text: full, truncated: false } } : {}),
                    },
                }];
            },
        });
        return buildGetPageTextHandler({ browser, refMap });
    }

    interface Side { content: string, truncated: boolean }
    function sideOf(entry: unknown): Side | undefined {
        return ((entry as { result?: Record<string, unknown> }).result?._fullOutput) as Side | undefined;
    }

    it('gives every batched large read a file, each cut to its share, and stays inside the frame', async () => {
        const lookup = makeLookup({ get_page_text: pageTextHandler({ '1': 6_000_000, '2': 6_000_000, '3': 6_000_000, '4': 6_000_000 }) });
        const result = await buildBrowserBatchHandler(lookup)({
            actions: [1, 2, 3, 4].map(tabId => ({ name: 'get_page_text', input: { tabId } })),
        }, TEST_CTX);

        expect(result.results).toHaveLength(4);
        for(const entry of result.results) {
            const side = sideOf(entry);
            expect(side).toBeDefined();
            expect(side?.truncated).toBe(true);
            // Each gets roughly a quarter of the frame, not 5 MB for the first three.
            expect(side?.content.length).toBeGreaterThan(3_000_000);
            expect(side?.content.length).toBeLessThan(FRAME_BUDGET / 4);
        }
        expect(jsonWireWeight(result)).toBeLessThanOrEqual(FRAME_BUDGET);
    });

    it('rolls a step\'s unused share forward to later reads', async () => {
        const lookup = makeLookup({ get_page_text: pageTextHandler({ '1': 10, '2': 6_000_000 }) });
        const result = await buildBrowserBatchHandler(lookup)({
            actions: [{ name: 'get_page_text', input: { tabId: 1 } }, { name: 'get_page_text', input: { tabId: 2 } }],
        }, TEST_CTX);
        expect(sideOf(result.results[0])).toBeUndefined();
        // The second read gets the whole per-file cap.
        expect(sideOf(result.results[1])?.content.length).toBe(5_000_000);
    });

    it('passes a frame share only to read steps', async () => {
        const seen: Record<string, number | undefined> = {};
        const record = (name: string) => (_p: unknown, ctx: ToolHandlerContext): Promise<unknown> => {
            seen[name] = ctx.fullOutputFrameShare;
            return Promise.resolve({ ok: name });
        };
        const lookup = makeLookup({ navigate: record('navigate'), read_page: record('read_page'), get_page_text: record('get_page_text') });
        await buildBrowserBatchHandler(lookup)({
            actions: [{ name: 'navigate', input: {} }, { name: 'read_page', input: {} }, { name: 'get_page_text', input: {} }],
        }, TEST_CTX);
        expect(seen.navigate).toBeUndefined();
        expect(seen.read_page).toBeLessThanOrEqual(FRAME_BUDGET / 2);
        expect(seen.read_page).toBeGreaterThan(FRAME_BUDGET / 2 - 1000);
        // The first read used almost nothing, so the last one gets nearly everything.
        expect(seen.get_page_text).toBeGreaterThan(FRAME_BUDGET - 1000);
    });

    it('drops full outputs, last attached first, when a later step overflows the frame, keeping every result', async () => {
        const bigImage = `data:image/png;base64,${'A'.repeat(10_000_000)}`;
        const lookup = makeLookup({
            get_page_text: pageTextHandler({ '1': 6_000_000, '2': 6_000_000 }),
            computer:      (_p, _ctx) => Promise.resolve({ action: 'screenshot', imageId: 'img_1', format: 'png', dataUrl: bigImage }),
        });
        const result = await buildBrowserBatchHandler(lookup)({
            actions: [
                { name: 'get_page_text', input: { tabId: 1 } },
                { name: 'get_page_text', input: { tabId: 2 } },
                { name: 'computer', input: { action: 'screenshot', tabId: 1 } },
            ],
        }, TEST_CTX);

        expect(result.results.map(r => r.ok)).toEqual([true, true, true]);
        expect(sideOf(result.results[0])).toBeDefined();
        expect(sideOf(result.results[1])).toBeUndefined();
        // The dropped step keeps its inline result.
        expect((result.results[1] as { result: { truncated: boolean, text: string } }).result.truncated).toBe(true);
        expect((result.results[1] as { result: { text: string } }).result.text).toHaveLength(100_000);
        expect((result.results[2] as { result: { dataUrl: string } }).result.dataUrl).toBe(bigImage);
        expect(jsonWireWeight(result)).toBeLessThanOrEqual(FRAME_BUDGET);
    });
});
