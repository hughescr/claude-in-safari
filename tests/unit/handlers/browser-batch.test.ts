import { describe, expect, it } from 'bun:test';
import { InvalidParamsError, NotSupportedError } from '@/errors';
import { type BatchHandlerLookup, buildBrowserBatchHandler } from '@/extension/batch';

const TEST_CTX = { mcpUuid: 'test-mcp' };

function makeLookup(handlers: Record<string, (params: unknown, ctx: { mcpUuid?: string }) => Promise<unknown>>): BatchHandlerLookup {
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
    });

    it('records unknown_tool when a name does not resolve', async () => {
        const handler = buildBrowserBatchHandler(makeLookup({}));
        const result = await handler({
            actions: [{ name: 'no_such_tool', input: {} }],
        }, TEST_CTX);
        expect(result.results).toHaveLength(1);
        const entry = result.results[0] as { ok: false, error: { code: string } };
        expect(entry.ok).toBe(false);
        expect(entry.error.code).toBe('unknown_tool');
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
        let capturedCtx: { mcpUuid?: string } | undefined;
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
