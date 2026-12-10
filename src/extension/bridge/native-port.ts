/**
 * `NativePort` — thin, typed wrapper around `browser.runtime.connectNative`,
 * and the extension's end of the fragment layer (`src/shared/fragment.ts`).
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
 * port-like object. Production wiring (background page) imports the
 * polyfill once at the composition root and passes its `runtime.connectNative`
 * binding in; tests pass a {@link MockPort}-style stub.
 *
 * ## Inbound: fragments from the app (hop 1)
 *
 * The app sends every envelope as fragments, one
 * `SFSafariApplication.dispatchMessage` per fragment. Safari delivers each on
 * this port wrapped as `{ name, userInfo: <fragment> }`. Each fragment goes to
 * the shared {@link FragmentReassembler}; a completed message is decoded with
 * {@link decodeEnvelopeBytes} and handed to the `onMessage` handlers. A
 * rejected fragment or an undecodable message surfaces as an
 * {@link EnvelopeParseError} through `onParseError` — never thrown, never a
 * disconnect.
 *
 * ## Outbound: fragments to the appex (hop 2)
 *
 * {@link postMessage} splits the envelope's UTF-8 JSON into fragments and
 * posts them one at a time. Every `port.postMessage` is one `beginRequest` in
 * the appex, whose reply (a small, unfragmented `tool_response`-shaped ack
 * whose `id` is the fragment `id`, with the fragment's `seq` echoed as a
 * top-level `seq`) arrives on this port NOT wrapped in `{ name, userInfo }`.
 * Acks are matched by `id` AND `seq`, so a duplicate or late ack can never
 * resolve another fragment's wait. The next fragment is sent only after the previous one
 * is acked; an error ack, a port disconnect or {@link ACK_TIMEOUT_MS} without
 * an ack rejects the returned promise straight away.
 */

import { EnvelopeParseError } from '../../errors';
import {
    decodeEnvelopeBytes,
    encodeEnvelopeBytes,
    type Envelope,
    envelopeRouteUuid,
    type Fragment,
    FragmentReassembler,
    newId,
    splitMessage,
    zodToolResponse
} from '../../shared';

/** How long to wait for the appex to ack one fragment. */
export const ACK_TIMEOUT_MS = 10_000;

/**
 * Shape delivered by `SFSafariApplication.dispatchMessage` on the JS side.
 * Safari wraps the `userInfo` dict in an outer object:
 *   { name: <withName parameter>, userInfo: <userInfo parameter> }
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
    // Must NOT look like an appex ack (which has top-level `v` and `kind`).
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

/** Injectable one-shot timer (tests pass fakes; defaults to the globals). */
export interface TimerFns {
    set:   (callback: () => void, ms: number) => unknown
    clear: (handle: unknown) => void
}

export const defaultTimers: TimerFns = {
    set:   (callback, ms) => setTimeout(callback, ms),
    clear: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};

/**
 * The appex echoes the acked fragment's `seq` as a top-level sibling of the
 * ack's `tool_response` fields: every fragment of a message shares its `id`,
 * so `id` alone cannot tell which fragment a (duplicate or late) ack is for.
 */
function ackSeq(raw: unknown): number | undefined {
    if(typeof raw !== 'object' || raw === null) {
        return undefined;
    }
    const { seq } = raw as { seq?: unknown };
    return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined;
}

/** `pendingAcks` key: one per fragment (`id` is shared by a message's fragments). */
function ackKey(id: string, seq: number): string {
    return `${id}#${seq.toString()}`;
}

/** A fragment send that did not get an ok ack. */
export class FragmentDeliveryError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'FragmentDeliveryError';
    }
}

export interface NativePortOptions {
    /** Native-messaging host name registered with macOS. */
    hostName:           string
    /** Injected factory for `connectNative`. See file header. */
    connectNative:      ConnectNativeFn
    /**
     * Optional sink for envelope-parse errors (including rejected fragments).
     * When omitted, they are silently swallowed.
     */
    onParseError?:      ParseErrorHandler
    /**
     * Reassembler for inbound fragments. The {@link ReconnectingBridge}
     * passes one that outlives individual ports; defaults to a fresh one.
     */
    reassembler?:       FragmentReassembler
    /** Called when a fragment leaves a message incomplete (owner arms expiry). */
    onFragmentPending?: () => void
    /** Ack wait per fragment. Defaults to {@link ACK_TIMEOUT_MS}. */
    ackTimeoutMs?:      number
    /** Outbound size guard. Defaults to `FRAGMENT_MESSAGE_CEILING_BYTES`. */
    messageCeiling?:    number
    timers?:            TimerFns
}

/**
 * Lifecycle states of a {@link NativePort}.
 *
 * Connections are eager but not implicit: callers must call {@link connect}
 * before sending or registering message handlers fires.
 */
export type NativePortState = 'idle' | 'connected' | 'disconnected';

interface PendingAck {
    resolve: () => void
    reject:  (err: Error) => void
    timer:   unknown
}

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

    private readonly reassembler: FragmentReassembler;

    private readonly onFragmentPending?: () => void;

    private readonly ackTimeoutMs: number;

    private readonly messageCeiling?: number;

    private readonly timers: TimerFns;

    private port: PortLike | undefined;

    private state: NativePortState = 'idle';

    private readonly messageHandlers = new Set<MessageHandler>();

    private readonly disconnectHandlers = new Set<DisconnectHandler>();

    /** Fragment id → the send waiting for its ack. */
    private readonly pendingAcks = new Map<string, PendingAck>();

    /** Bound trampoline so `removeListener` finds the same reference. */
    private readonly handleRawMessage = (raw: unknown): void => {
        if(isDispatchMessageShape(raw)) {
            this.handleFragment(raw.userInfo);
        } else {
            this.handleAck(raw);
        }
    };

    private readonly handleRawDisconnect = (): void => {
        this.state = 'disconnected';
        this.failPendingAcks('the native port disconnected');
        for(const handler of this.disconnectHandlers) {
            handler();
        }
    };

    public constructor(options: NativePortOptions) {
        this.hostName = options.hostName;
        this.connectNative = options.connectNative;
        this.onParseError = options.onParseError;
        this.reassembler = options.reassembler ?? new FragmentReassembler();
        this.onFragmentPending = options.onFragmentPending;
        this.ackTimeoutMs = options.ackTimeoutMs ?? ACK_TIMEOUT_MS;
        this.messageCeiling = options.messageCeiling;
        this.timers = options.timers ?? defaultTimers;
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
        port.onMessage.addListener(this.handleRawMessage);
        port.onDisconnect.addListener(this.handleRawDisconnect);
        this.port = port;
        this.state = 'connected';
    }

    /**
     * Send an envelope as fragments, each after the previous one is acked.
     * The first fragment is posted synchronously. Resolves once every
     * fragment is acked; resolves without sending when not connected (the
     * peer's own request timeout covers that, as before).
     *
     * @throws {@link FragmentSizeError} (before sending anything) when the
     * message is over the safety ceiling; {@link FragmentDeliveryError} when
     * a fragment is refused, times out, or the port drops.
     */
    public async postMessage(env: Envelope): Promise<void> {
        if(this.state !== 'connected' || this.port === undefined) {
            return;
        }
        const fragments = splitMessage(encodeEnvelopeBytes(env), {
            id:      newId(),
            mcpUuid: envelopeRouteUuid(env),
            ...(this.messageCeiling === undefined ? {} : { ceiling: this.messageCeiling }),
        });
        for(const fragment of fragments) {
            // eslint-disable-next-line no-await-in-loop -- fragments of one message go strictly one at a time, each after the previous ack
            await this.postFragment(fragment);
        }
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
        this.failPendingAcks('the native port was closed');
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

    private postFragment(fragment: Fragment): Promise<void> {
        const port = this.port;
        if(this.state !== 'connected' || port === undefined) {
            return Promise.reject(new FragmentDeliveryError('the native port is not connected'));
        }
        const key = ackKey(fragment.id, fragment.seq);
        return new Promise<void>((resolve, reject) => {
            const timer = this.timers.set(() => {
                this.settleAck(key, `no ack from the native handler within ${this.ackTimeoutMs.toString()} ms`);
            }, this.ackTimeoutMs);
            this.pendingAcks.set(key, { resolve, reject, timer });
            try {
                port.postMessage(fragment);
            } catch (err) {
                this.settleAck(key, err instanceof Error ? err.message : 'port.postMessage threw');
            }
        });
    }

    /** Resolve (no `failure`) or reject the send waiting on `key` ({@link ackKey}). */
    private settleAck(key: string, failure?: string): void {
        const pending = this.pendingAcks.get(key);
        if(pending === undefined) {
            return;
        }
        this.pendingAcks.delete(key);
        this.timers.clear(pending.timer);
        if(failure === undefined) {
            pending.resolve();
        } else {
            pending.reject(new FragmentDeliveryError(failure));
        }
    }

    private failPendingAcks(reason: string): void {
        // Deleting the current entry while iterating a Map is well-defined.
        for(const id of this.pendingAcks.keys()) {
            this.settleAck(id, reason);
        }
    }

    private handleAck(raw: unknown): void {
        const parsed = zodToolResponse.safeParse(raw);
        if(!parsed.success) {
            this.onParseError?.(new EnvelopeParseError('Unrecognised message from the native handler', { issues: parsed.error.issues }));
            return;
        }
        const seq = ackSeq(raw);
        if(seq === undefined) {
            this.onParseError?.(new EnvelopeParseError('Ack from the native handler has no fragment seq', { id: parsed.data.id }));
            return;
        }
        const ack = parsed.data;
        this.settleAck(ackKey(ack.id, seq), ack.ok ? undefined : `${ack.error.code}: ${ack.error.message}`);
    }

    private handleFragment(payload: unknown): void {
        const outcome = this.reassembler.accept(payload);
        switch(outcome.status) {
            case 'pending': {
                this.onFragmentPending?.();
                return;
            }
            case 'duplicate': {
                return;
            }
            case 'rejected': {
                this.onParseError?.(new EnvelopeParseError(`Fragment rejected: ${outcome.reason}`, { reason: outcome.reason }));
                return;
            }
            case 'complete': {
                this.deliver(outcome.bytes);
            }
        }
    }

    private deliver(bytes: Uint8Array): void {
        let env: Envelope;
        try {
            env = decodeEnvelopeBytes(bytes);
        } catch (err) {
            if(err instanceof EnvelopeParseError) {
                this.onParseError?.(err);
                return;
            }
            // Any other thrown value is a programming error — re-throw so
            // it surfaces in the page's error log.
            throw err;
        }
        for(const handler of this.messageHandlers) {
            handler(env);
        }
    }
}
