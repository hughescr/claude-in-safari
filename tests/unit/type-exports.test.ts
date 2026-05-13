/**
 * Type-only exports from the shared/config layer don't show up as runtime
 * usage to tooling like knip. Anchoring them here keeps them visibly consumed
 * until the dispatcher and tool-handler phases (P4/P6) start using them
 * directly.
 *
 * Each `describe` exists to give a meaningful test name; the body asserts the
 * type is actually instantiable and behaves as documented.
 */
import { describe, expect, it } from 'bun:test';
import { type Config, loadConfig, type LogLevel } from '@/config';
import { ErrorCode } from '@/errors';
import {
    type BufferCapacities,
    type DrainOptions,
    BufferStore,
    DEFAULT_CAPACITIES
} from '@/extension/background/buffers';
import type { SetupBridgeOptions } from '@/extension/background/connect';
import type {
    DispatchOptions,
    SendFn,
    ToolHandler
} from '@/extension/background/dispatch';
import type {
    BridgeStatus,
    DisconnectHandler,
    EnvelopeListener,
    MessageHandler,
    NativePortOptions,
    NativePortState,
    ParseErrorHandler,
    PortLike,
    ReconnectingBridgeOptions,
    StatusListener
} from '@/extension/bridge';
import type { ConsoleLevel, ShimChannel } from '@/extension/shims';
import {
    type JSONSchema,
    type ToolName,
    type ToolResponse,
    PROTOCOL_VERSION,
    TOOL_NAMES,
    getInputSchema
} from '@/shared';

describe('Config + LogLevel types', () => {
    it('Config matches loadConfig() return shape', () => {
        const cfg: Config = loadConfig();
        const lvl: LogLevel = cfg.logLevel;
        expect(['debug', 'info', 'warn', 'error']).toContain(lvl);
    });
});

describe('JSONSchema + ToolName types', () => {
    it('navigate schema is assignable to JSONSchema', () => {
        const schema = getInputSchema('navigate');
        expect(schema).toBeDefined();
        const asSchema: JSONSchema = schema ?? {};
        expect(asSchema.type).toBe('object');
    });

    it('TOOL_NAMES entries are valid ToolName values', () => {
        const first: ToolName = TOOL_NAMES[0];
        expect(typeof first).toBe('string');
    });
});

describe('Bridge + dispatch types', () => {
    it('NativePortOptions / ReconnectingBridgeOptions and friends are usable', () => {
        const noopPort: PortLike = {
            postMessage: (_msg: unknown) => undefined,
            disconnect:  () => undefined,
            onMessage:   {
                addListener:    (_cb: (m: unknown) => void) => undefined,
                removeListener: (_cb: (m: unknown) => void) => undefined,
            },
            onDisconnect: {
                addListener:    (_cb: (p: PortLike) => void) => undefined,
                removeListener: (_cb: (p: PortLike) => void) => undefined,
            },
        };
        const nativeOpts: NativePortOptions = {
            hostName:      'h',
            connectNative: (_name: string) => noopPort,
        };

        const onParse: ParseErrorHandler = _err => undefined;
        const onMsg: MessageHandler = _env => undefined;
        const onDisc: DisconnectHandler = () => undefined;
        const state: NativePortState = 'idle';

        expect(nativeOpts.hostName).toBe('h');
        onParse(new Error('x') as never);
        onMsg({ kind: 'heartbeat' } as never);
        onDisc();
        expect(state).toBe('idle');

        const reconnectOpts: ReconnectingBridgeOptions = {
            hostName:           'h',
            connectNative:      nativeOpts.connectNative,
            reconnectBackoffMs: [100],
            extensionVersion:   '0.0.0',
            userAgent:          'ua',
        };
        const status: BridgeStatus = 'idle';
        const statusListener: StatusListener = _s => undefined;
        const envListener: EnvelopeListener = _e => undefined;
        statusListener(status);
        envListener({ kind: 'heartbeat' } as never);
        expect(reconnectOpts.userAgent).toBe('ua');

        const handler: ToolHandler = (_p: unknown) => Promise.resolve(null);
        const send: SendFn = _r => undefined;
        const dispatchOpts: DispatchOptions = {};
        const setupOpts: SetupBridgeOptions = {};
        send({ v: PROTOCOL_VERSION, id: 'a', kind: 'tool_response', mcpUuid: 'A1B2C3D4E5F6', ok: true, result: null });
        expect(dispatchOpts).toBeDefined();
        expect(setupOpts).toBeDefined();
        expect(typeof handler).toBe('function');
    });
});

describe('Shim + buffer types', () => {
    it('BufferCapacities, DrainOptions, ConsoleLevel, ShimChannel are usable', () => {
        const caps: BufferCapacities = { console: 100, network: 50 };
        expect(caps.console).toBe(100);
        const defaults: BufferCapacities = DEFAULT_CAPACITIES;
        expect(defaults.console).toBeGreaterThan(0);

        const drain: DrainOptions = { clear: true, limit: 10 };
        expect(drain.clear).toBe(true);

        const level: ConsoleLevel = 'log';
        const channel: ShimChannel = 'console';
        expect(level).toBe('log');
        expect(channel).toBe('console');

        // Sanity: BufferStore accepts caps shaped like the type.
        const store = new BufferStore(caps);
        expect(store.sizes(0).console).toBe(0);
    });
});

describe('ToolResponse type', () => {
    function summarise(resp: ToolResponse): unknown {
        return resp.ok ? resp.result : resp.error;
    }

    it('the type narrows on `ok`', () => {
        const ok: ToolResponse = {
            v:       PROTOCOL_VERSION,
            id:      'a',
            kind:    'tool_response',
            mcpUuid: 'A1B2C3D4E5F6',
            ok:      true,
            result:  1,
        };
        const err: ToolResponse = {
            v:       PROTOCOL_VERSION,
            id:      'a',
            kind:    'tool_response',
            mcpUuid: 'A1B2C3D4E5F6',
            ok:      false,
            error:   { code: ErrorCode.InternalError, message: 'x' },
        };
        expect(summarise(ok)).toBe(1);
        expect(summarise(err)).toMatchObject({ code: ErrorCode.InternalError });
    });
});
