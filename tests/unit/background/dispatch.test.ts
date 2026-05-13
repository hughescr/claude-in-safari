import { describe, expect, it } from 'bun:test';
import {
    ErrorCode,
    NotSupportedError,
    TabNotFoundError
} from '@/errors';
import {
    buildDefaultRegistry,
    defaultRegistry,
    dispatch,
    type ToolHandler,
    type ToolRegistry
} from '@/extension/background/dispatch';
import {
    type Envelope,
    type Heartbeat,
    type Hello,
    PROTOCOL_VERSION,
    type ToolName,
    type ToolRequest,
    type ToolResponse,
    type ToolResponseErr,
    type ToolResponseOk,
    TOOL_NAMES
} from '@/shared';

const baseId = '00000000-0000-4000-8000-000000000000';
const baseMcpUuid = 'A1B2C3D4E5F6';

function makeRequest(tool: string, params: unknown = {}): ToolRequest {
    return {
        v:       PROTOCOL_VERSION,
        id:      baseId,
        kind:    'tool_request',
        mcpUuid: baseMcpUuid,
        tool,
        params,
    };
}

function captureSink(): { responses: ToolResponse[], send: (r: ToolResponse) => void } {
    const responses: ToolResponse[] = [];
    return {
        responses,
        send: (r: ToolResponse): void => {
            responses.push(r);
        },
    };
}

describe('buildDefaultRegistry', () => {
    it('contains an entry for every tool name', () => {
        const reg = buildDefaultRegistry();
        for(const name of TOOL_NAMES) {
            expect(typeof reg[name]).toBe('function');
        }
    });

    it('every default handler rejects with NotSupportedError', async () => {
        const reg = buildDefaultRegistry();
        const ctx = { mcpUuid: 'A1B2C3D4E5F6' };
        // Run all handlers concurrently and assert each rejection's class.
        const errors = await Promise.all(
            TOOL_NAMES.map(async (name) => {
                try {
                    await reg[name]({}, ctx);
                    return undefined;
                } catch (err) {
                    return err;
                }
            })
        );
        for(const err of errors) {
            expect(err).toBeInstanceOf(NotSupportedError);
        }
    });
});

describe('dispatch', () => {
    it('routes a tool_request to the matching handler and sends a tool_response_ok', async () => {
        const registry = {
            ...defaultRegistry,
            navigate: (params: unknown, _ctx: { mcpUuid: string }): Promise<unknown> =>
                Promise.resolve({ ok: true, params }),
        } satisfies Partial<Record<ToolName, ToolHandler>> as ToolRegistry;

        const sink = captureSink();
        await dispatch(makeRequest('navigate', { url: 'https://example.com' }), sink.send, { registry });

        expect(sink.responses).toHaveLength(1);
        const resp = sink.responses[0] as ToolResponseOk;
        expect(resp.kind).toBe('tool_response');
        expect(resp.ok).toBe(true);
        expect(resp.id).toBe(baseId);
        expect(resp.v).toBe(PROTOCOL_VERSION);
        expect(resp.result).toEqual({ ok: true, params: { url: 'https://example.com' } });
    });

    it('converts handler-thrown SafariConnectorError into a tool_response_err with matching code', async () => {
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: () => Promise.reject(new TabNotFoundError('no tab', { tabId: 99 })),
        };

        const sink = captureSink();
        await dispatch(makeRequest('navigate'), sink.send, { registry });

        expect(sink.responses).toHaveLength(1);
        const resp = sink.responses[0] as ToolResponseErr;
        expect(resp.ok).toBe(false);
        expect(resp.error.code).toBe(ErrorCode.TabNotFound);
        expect(resp.error.message).toBe('no tab');
        expect(resp.error.data).toEqual({ tabId: 99 });
    });

    it('wraps a non-SafariConnectorError in InternalError', async () => {
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: () => Promise.reject(new RangeError('boom')),
        };

        const sink = captureSink();
        await dispatch(makeRequest('navigate'), sink.send, { registry });

        const resp = sink.responses[0] as ToolResponseErr;
        expect(resp.ok).toBe(false);
        expect(resp.error.code).toBe(ErrorCode.InternalError);
        expect(resp.error.message).toBe('boom');
    });

    it('replies with NotSupported for the default registry stubs', async () => {
        const sink = captureSink();
        await dispatch(makeRequest('navigate'), sink.send);

        const resp = sink.responses[0] as ToolResponseErr;
        expect(resp.ok).toBe(false);
        expect(resp.error.code).toBe(ErrorCode.NotSupported);
    });

    it('replies with UnknownTool for a tool name absent from the registry', async () => {
        // Build a registry missing `navigate` entirely.
        const partial = { ...defaultRegistry } as Record<string, unknown>;
        delete partial.navigate;
        const registry = partial as unknown as ToolRegistry;

        const sink = captureSink();
        await dispatch(makeRequest('navigate'), sink.send, { registry });

        const resp = sink.responses[0] as ToolResponseErr;
        expect(resp.ok).toBe(false);
        expect(resp.error.code).toBe(ErrorCode.UnknownTool);
    });

    it('is a no-op for hello envelopes', async () => {
        const hello: Hello = {
            v:                PROTOCOL_VERSION,
            id:               baseId,
            kind:             'hello',
            extensionVersion: '1.0.0',
            userAgent:        'test',
        };
        const sink = captureSink();
        await dispatch(hello, sink.send);
        expect(sink.responses).toHaveLength(0);
    });

    it('is a no-op for heartbeat envelopes', async () => {
        const heartbeat: Heartbeat = {
            v:        PROTOCOL_VERSION,
            id:       baseId,
            kind:     'heartbeat',
            uptimeMs: 5,
        };
        const sink = captureSink();
        await dispatch(heartbeat, sink.send);
        expect(sink.responses).toHaveLength(0);
    });

    it('is a no-op for tool_response envelopes (native should not send these)', async () => {
        const resp: Envelope = {
            v:       PROTOCOL_VERSION,
            id:      baseId,
            kind:    'tool_response',
            mcpUuid: baseMcpUuid,
            ok:      true,
            result:  null,
        };
        const sink = captureSink();
        await dispatch(resp, sink.send);
        expect(sink.responses).toHaveLength(0);
    });
});
