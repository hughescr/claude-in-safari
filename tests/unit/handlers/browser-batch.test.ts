import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { InvalidParamsError, NotSupportedError, UnknownToolError } from '@/errors';
import { type BatchHandlerLookup, buildBrowserBatchHandler, type NavWaitFn } from '@/extension/batch';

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
