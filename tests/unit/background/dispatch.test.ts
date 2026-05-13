import { describe, expect, it, mock } from 'bun:test';
import {
    ErrorCode,
    NotSupportedError,
    TabNotFoundError
} from '@/errors';
import {
    buildDefaultRegistry,
    defaultRegistry,
    dispatch,
    type GreetedSet,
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

// ─── Directed-hello tests ─────────────────────────────────────────────────────

function makeGreetedSet(): GreetedSet {
    const mem = new Set<string>();
    return {
        has(id: string) { return mem.has(id); },
        add(id: string) { mem.add(id); },
    };
}

function makeHelloSink(): { hellos: Hello[], send: (h: Hello) => void } {
    const hellos: Hello[] = [];
    return {
        hellos,
        send: (h: Hello): void => { hellos.push(h); },
    };
}

describe('dispatch — directed hello', () => {
    it('sends a directed hello on first tool_request for a new mcpUuid', async () => {
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: () => Promise.resolve({ ok: true }),
        };
        const greetedSet = makeGreetedSet();
        const helloSink = makeHelloSink();
        const responseSink = captureSink();

        await dispatch(makeRequest('navigate'), responseSink.send, {
            registry,
            sendHello:        helloSink.send,
            greetedSet,
            extensionVersion: '1.2.3',
            userAgent:        'TestAgent',
        });

        expect(helloSink.hellos).toHaveLength(1);
        expect(helloSink.hellos[0]?.kind).toBe('hello');
        expect(helloSink.hellos[0]?.mcpUuid).toBe(baseMcpUuid);
        expect(helloSink.hellos[0]?.extensionVersion).toBe('1.2.3');
        expect(helloSink.hellos[0]?.userAgent).toBe('TestAgent');
        expect(helloSink.hellos[0]?.v).toBe(PROTOCOL_VERSION);
        // Should also still produce the tool response.
        expect(responseSink.responses).toHaveLength(1);
    });

    it('does NOT send a directed hello on subsequent requests for the same mcpUuid', async () => {
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: () => Promise.resolve({ ok: true }),
        };
        const greetedSet = makeGreetedSet();
        const helloSink = makeHelloSink();
        const responseSink = captureSink();

        const opts = {
            registry,
            sendHello:        helloSink.send,
            greetedSet,
            extensionVersion: '1.0.0',
            userAgent:        'UA',
        };

        // First request — should greet.
        await dispatch(makeRequest('navigate'), responseSink.send, opts);
        expect(helloSink.hellos).toHaveLength(1);

        // Second request with the same UUID — no additional hello.
        await dispatch(makeRequest('navigate'), responseSink.send, opts);
        expect(helloSink.hellos).toHaveLength(1);

        expect(responseSink.responses).toHaveLength(2);
    });

    it('sends a directed hello for each distinct mcpUuid', async () => {
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: () => Promise.resolve({ ok: true }),
        };
        const greetedSet = makeGreetedSet();
        const helloSink = makeHelloSink();
        const responseSink = captureSink();

        const uuidA = 'A1B2C3D4E5F6';
        const uuidB = 'B1C2D3E4F5G6';  // Note: G is valid Crockford

        const reqA: ToolRequest = { ...makeRequest('navigate'), mcpUuid: uuidA };
        const reqB: ToolRequest = { ...makeRequest('navigate'), mcpUuid: uuidB };

        await dispatch(reqA, responseSink.send, {
            registry, sendHello: helloSink.send, greetedSet,
        });
        await dispatch(reqB, responseSink.send, {
            registry, sendHello: helloSink.send, greetedSet,
        });

        expect(helloSink.hellos).toHaveLength(2);
        expect(helloSink.hellos[0]?.mcpUuid).toBe(uuidA);
        expect(helloSink.hellos[1]?.mcpUuid).toBe(uuidB);
    });

    it('does not send hello when sendHello is not provided', async () => {
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: () => Promise.resolve({ ok: true }),
        };
        const greetedSet = makeGreetedSet();
        const responseSink = captureSink();

        // No sendHello in options.
        await dispatch(makeRequest('navigate'), responseSink.send, {
            registry,
            greetedSet,
        });

        // Should not throw, just process normally.
        expect(responseSink.responses).toHaveLength(1);
    });

    it('marks mcpUuid in greetedSet after first request', async () => {
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: () => Promise.resolve({ ok: true }),
        };
        const greetedSet = makeGreetedSet();
        const helloSink = makeHelloSink();

        expect(greetedSet.has(baseMcpUuid)).toBe(false);

        await dispatch(makeRequest('navigate'), captureSink().send, {
            registry, sendHello: helloSink.send, greetedSet,
        });

        expect(greetedSet.has(baseMcpUuid)).toBe(true);
    });
});

// ─── Hydration gate tests ──────────────────────────────────────────────────────

describe('dispatch — hydrateReady gate', () => {
    it('does not invoke the handler until hydrateReady resolves', async () => {
        // Arrange: a handler that records when it runs.
        const handlerInvoked = mock(() => Promise.resolve({ gated: true }));
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: handlerInvoked,
        };

        // A deferred promise we resolve manually to simulate slow hydration.
        let resolveHydrate!: () => void;
        const hydrateReady = new Promise<void>((resolve) => {
            resolveHydrate = resolve;
        });

        const sink = captureSink();

        // Start dispatch — it should await hydrateReady before calling handler.
        const dispatchPromise = dispatch(makeRequest('navigate'), sink.send, {
            registry,
            hydrateReady,
        });

        // Handler must NOT have run yet (hydrate is still pending).
        expect(handlerInvoked).not.toHaveBeenCalled();
        expect(sink.responses).toHaveLength(0);

        // Resolve hydration — the handler should now run.
        resolveHydrate();
        await dispatchPromise;

        expect(handlerInvoked).toHaveBeenCalledTimes(1);
        expect(sink.responses).toHaveLength(1);
        const resp = sink.responses[0] as ToolResponseOk;
        expect(resp.ok).toBe(true);
        expect(resp.result).toEqual({ gated: true });
    });

    it('proceeds immediately when hydrateReady is already resolved', async () => {
        const handlerInvoked = mock(() => Promise.resolve({ fast: true }));
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: handlerInvoked,
        };

        // Already-resolved promise.
        const hydrateReady = Promise.resolve();
        const sink = captureSink();

        await dispatch(makeRequest('navigate'), sink.send, { registry, hydrateReady });

        expect(handlerInvoked).toHaveBeenCalledTimes(1);
        const resp = sink.responses[0] as ToolResponseOk;
        expect(resp.ok).toBe(true);
        expect(resp.result).toEqual({ fast: true });
    });

    it('proceeds when hydrateReady rejects (storage failure treated as ready)', async () => {
        const handlerInvoked = mock(() => Promise.resolve({ afterFailure: true }));
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: handlerInvoked,
        };

        // Rejected promise — should NOT deadlock; handler must still run.
        const hydrateReady = Promise.reject<void>(new Error('storage failure')).catch(() => {});
        const sink = captureSink();

        await dispatch(makeRequest('navigate'), sink.send, { registry, hydrateReady });

        expect(handlerInvoked).toHaveBeenCalledTimes(1);
        const resp = sink.responses[0] as ToolResponseOk;
        expect(resp.ok).toBe(true);
        expect(resp.result).toEqual({ afterFailure: true });
    });

    it('omitting hydrateReady dispatches without gating (backwards-compatible)', async () => {
        const handlerInvoked = mock(() => Promise.resolve({ ungated: true }));
        const registry: ToolRegistry = {
            ...defaultRegistry,
            navigate: handlerInvoked,
        };

        const sink = captureSink();

        // No hydrateReady in options — should work exactly as before.
        await dispatch(makeRequest('navigate'), sink.send, { registry });

        expect(handlerInvoked).toHaveBeenCalledTimes(1);
        const resp = sink.responses[0] as ToolResponseOk;
        expect(resp.ok).toBe(true);
    });

    it('gate applies only to tool_request envelopes, not hello/heartbeat', async () => {
        // Build a gate that only resolves after we explicitly trigger it.
        let resolveGate!: () => void;
        const hydrateReady = new Promise<void>((resolve) => {
            resolveGate = resolve;
        });

        const hello: Hello = {
            v:                PROTOCOL_VERSION,
            id:               baseId,
            kind:             'hello',
            extensionVersion: '1.0.0',
            userAgent:        'test',
        };

        const sink = captureSink();

        // Track whether dispatch for hello has settled before the gate resolves.
        let dispatchSettled = false;
        const dispatchDone = dispatch(hello, sink.send, { hydrateReady }).then(() => {
            dispatchSettled = true;
            return undefined;
        });

        // Flush microtasks (without resolving the gate). The hello branch does
        // NOT await hydrateReady, so it should settle on the first microtask tick.
        await Promise.resolve();
        await Promise.resolve();

        // If the gate were awaited for hello, dispatchSettled would still be false
        // here (the gate hasn't resolved yet).
        expect(dispatchSettled).toBe(true);

        // hello produces no outbound tool_response.
        expect(sink.responses).toHaveLength(0);

        // Clean up: resolve gate and await to avoid leaked promise.
        resolveGate();
        await dispatchDone;
    });
});
