/**
 * `NativePort` — thin, typed wrapper around `browser.runtime.connectNative`.
 *
 * The polyfill's `Port` exposes Chrome's `Events.Event<T>` shape
 * (`addListener` / `removeListener`); we hide that behind a minimal callback
 * surface so the rest of the bridge stack never has to think about whether
 * `browser` is the polyfill, the real `chrome` global, or our test mock.
 *
 * ## Why dependency injection rather than a direct import?
 *
 * Importing `webextension-polyfill` at module load reads `globalThis.browser`
 * eagerly. Under Bun's test runner there's no extension host, so the import
 * blows up. Instead `NativePort` takes a factory function that produces a
 * port-like object. Production wiring (background service worker) imports the
 * polyfill once at the composition root and passes its `runtime.connectNative`
 * binding in; tests pass a {@link MockPort}-style stub.
 *
 * ## Inbound message validation
 *
 * Every message the native handler sends is parsed through the shared
 * {@link parseEnvelope}. A failure surfaces as an
 * {@link EnvelopeParseError}, which the consumer (the dispatcher) is
 * responsible for handling. We don't drop the connection — a malformed message
 * is a protocol bug worth surfacing, not necessarily a transport failure.
 */

import { EnvelopeParseError } from '../../errors';
import { type Envelope, parseEnvelope } from '../../shared';

/**
 * Shape delivered by `SFSafariApplication.dispatchMessage` on the JS side.
 * Safari wraps the `userInfo` dict in an outer object:
 *   { name: <withName parameter>, userInfo: <userInfo parameter> }
 * This is distinct from a raw `Envelope` (which has `v` and `kind` at the
 * top level). We detect and unwrap it before handing off to `parseEnvelope`.
 */
interface DispatchMessageShape {
    name:     string
    userInfo: unknown
}

function isDispatchMessageShape(raw: unknown): raw is DispatchMessageShape {
    if(typeof raw !== 'object' || raw === null) {
        return false;
    }
    const obj = raw as Record<string, unknown>;
    // Must have a string `name` and a `userInfo` property.
    if(typeof obj.name !== 'string') {
        return false;
    }
    if(!('userInfo' in obj)) {
        return false;
    }
    // Must NOT look like a raw Envelope (which has top-level `v` and `kind`).
    // This guards against a valid Envelope that happens to have a `name` field.
    if('v' in obj && 'kind' in obj) {
        return false;
    }
    return true;
}

/**
 * Subset of the polyfill's `Runtime.Port` we depend on. Defining it locally
 * keeps the `webextension-polyfill` types from leaking into every module that
 * touches the bridge — and gives the test mock an obvious target to satisfy.
 */
export interface PortLike {
    postMessage(message: unknown): void
    disconnect(): void
    onMessage: {
        addListener(callback: (message: unknown) => void): void
        removeListener(callback: (message: unknown) => void): void
    }
    onDisconnect: {
        addListener(callback: (port: PortLike) => void): void
        removeListener(callback: (port: PortLike) => void): void
    }
}

/**
 * Factory used to obtain a fresh native port. Mirrors
 * `browser.runtime.connectNative(applicationName)`.
 */
export type ConnectNativeFn = (applicationName: string) => PortLike;

export type MessageHandler = (env: Envelope) => void;
export type ParseErrorHandler = (err: EnvelopeParseError) => void;
export type DisconnectHandler = () => void;

export interface NativePortOptions {
    /** Native-messaging host name registered with macOS. */
    hostName:      string
    /** Injected factory for `connectNative`. See file header. */
    connectNative: ConnectNativeFn
    /**
     * Optional sink for envelope-parse errors. When omitted, parse errors are
     * silently swallowed — but {@link NativePort.connect} consumers should
     * always wire this up so protocol mismatches don't go unseen.
     */
    onParseError?: ParseErrorHandler
}

/**
 * Lifecycle states of a {@link NativePort}.
 *
 * Connections are eager but not implicit: callers must call {@link connect}
 * before sending or registering message handlers fires.
 */
export type NativePortState = 'idle' | 'connected' | 'disconnected';

/**
 * Typed wrapper around a single native messaging port instance.
 *
 * Lifecycle:
 *   1. `new NativePort(opts)` — store config, no I/O yet.
 *   2. `connect()` — open the port and register listeners.
 *   3. `postMessage(env)` / inbound callbacks via `onMessage`.
 *   4. Either explicit `disconnect()` or asynchronous transport teardown
 *      delivered through `onDisconnect`.
 *
 * One instance models one connection. Reconnect is the
 * {@link ReconnectingBridge}'s job — that class owns a sequence of
 * `NativePort`s, not a single long-lived one.
 */
export class NativePort {
    private readonly hostName: string;

    private readonly connectNative: ConnectNativeFn;

    private readonly onParseError?: ParseErrorHandler;

    private port: PortLike | undefined;

    private state: NativePortState = 'idle';

    private readonly messageHandlers = new Set<MessageHandler>();

    private readonly disconnectHandlers = new Set<DisconnectHandler>();

    /** Bound trampoline so `removeListener` finds the same reference. */
    private readonly handleRawMessage = (raw: unknown): void => {
        // [DIAG NativePort.handleRawMessage] BEGIN — native-port.ts:141
        console.log('[DIAG NativePort.onMessage] raw:', (JSON.stringify(raw) ?? '(unserializable)').slice(0, 300));
        try {
            // `SFSafariApplication.dispatchMessage` wraps payloads as
            //   { name: <withName>, userInfo: <envelope> }
            // rather than delivering the envelope directly. Unwrap before
            // parsing so both the direct-port and dispatchMessage paths share
            // the same handler.
            const isDispatch = isDispatchMessageShape(raw);
            console.log('[DIAG NativePort.onMessage] isDispatchMessageShape:', isDispatch);
            const payload: unknown = isDispatch ? raw.userInfo : raw;
            console.log('[DIAG NativePort.onMessage] payload:', (JSON.stringify(payload) ?? '(unserializable)').slice(0, 300));
            const env = parseEnvelope(payload);
            console.log('[DIAG NativePort.onMessage] parsed envelope kind:', env.kind, 'id:', env.id);
            for(const handler of this.messageHandlers) {
                console.log('[DIAG NativePort.onMessage] invoking handler for kind:', env.kind);
                handler(env);
            }
        } catch (err) {
            console.log('[DIAG NativePort.onMessage] threw:', String(err));
            if(err instanceof EnvelopeParseError) {
                this.onParseError?.(err);
                return;
            }
            // Any other thrown value is a programming error — re-throw so
            // it surfaces in the worker's unhandledrejection / error log.
            throw err;
        }
    };

    private readonly handleRawDisconnect = (): void => {
        this.state = 'disconnected';
        for(const handler of this.disconnectHandlers) {
            handler();
        }
    };

    public constructor(options: NativePortOptions) {
        this.hostName = options.hostName;
        this.connectNative = options.connectNative;
        this.onParseError = options.onParseError;
    }

    public getState(): NativePortState {
        return this.state;
    }

    /**
     * Open the underlying native port. Idempotent: re-calling on an already
     * `connected` port is a no-op.
     */
    public connect(): void {
        if(this.state === 'connected') {
            return;
        }
        const port = this.connectNative(this.hostName);
        // [DIAG NativePort.connect] native-port.ts:196
        console.log('[DIAG bridge] connectNative returned port at', new Date().toISOString(), 'host:', this.hostName);
        port.onMessage.addListener(this.handleRawMessage);
        port.onDisconnect.addListener(this.handleRawDisconnect);
        this.port = port;
        this.state = 'connected';
    }

    /**
     * Send an envelope. Caller is responsible for validating outbound shape;
     * we don't double-parse to keep the hot path cheap.
     */
    public postMessage(env: Envelope): void {
        if(this.state !== 'connected' || this.port === undefined) {
            return;
        }
        this.port.postMessage(env);
    }

    public onMessage(handler: MessageHandler): () => void {
        this.messageHandlers.add(handler);
        return () => this.messageHandlers.delete(handler);
    }

    public onDisconnect(handler: DisconnectHandler): () => void {
        this.disconnectHandlers.add(handler);
        return () => this.disconnectHandlers.delete(handler);
    }

    /**
     * Tear the port down explicitly. Triggers the same `onDisconnect`
     * notifications a transport-level drop would.
     */
    public disconnect(): void {
        if(this.port === undefined) {
            this.state = 'disconnected';
            return;
        }
        const port = this.port;
        port.onMessage.removeListener(this.handleRawMessage);
        port.onDisconnect.removeListener(this.handleRawDisconnect);
        try {
            port.disconnect();
        } finally {
            this.port = undefined;
            this.state = 'disconnected';
            for(const handler of this.disconnectHandlers) {
                handler();
            }
        }
    }
}
