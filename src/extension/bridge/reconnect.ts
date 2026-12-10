/**
 * `ReconnectingBridge` — owns a {@link NativePort} and re-establishes it after
 * disconnects with a configured backoff schedule.
 *
 * Responsibilities:
 *   - Open the port; on transport failure, walk the backoff schedule.
 *   - Send a `Hello` envelope immediately on every successful connect.
 *   - Surface lifecycle to subscribers (`connecting | connected |
 *     disconnected | error`) without leaking the underlying `NativePort`.
 *
 * ## Heartbeat delivery
 *
 * Heartbeat ticks are no longer scheduled by a `setTimeout` chain inside
 * this class. Instead, callers wire `browser.alarms` via
 * `installBridgeAlarms` (see `src/extension/bridge/alarms.ts`) and call
 * `sendHeartbeatTick()` on each alarm fire. This design survives idle-unload
 * cycles of the non-persistent background page: alarms are persisted by the
 * browser and delivered after a page reload, whereas a `setTimeout` callback
 * is silently dropped when the page unloads.
 *
 * ## Backoff
 *
 * `Config.reconnectBackoffMs` is walked index-by-index up to its end and then
 * sticks at the final value (so we don't hammer a permanently-down host but we
 * also don't give up). The first reconnect attempt uses `backoffMs[0]`.
 */

import { ErrorCode } from '../../errors';
import {
    FRAGMENT_REASSEMBLY_TIMEOUT_MS,
    FragmentReassembler,
    FragmentSizeError,
    newId,
    PROTOCOL_VERSION,
    type Envelope,
    type Heartbeat,
    type Hello,
    type ToolResponse,
    type ToolResponseErr
} from '../../shared';
import {
    type ConnectNativeFn,
    defaultTimers,
    NativePort,
    type ParseErrorHandler,
    type TimerFns
} from './native-port';

/**
 * The small error `tool_response` sent in place of a response that could
 * not be delivered, so the app fails the waiting tool call at once instead
 * of at its request timeout.
 */
function undeliverableResponse(original: ToolResponse, err: unknown): ToolResponseErr {
    const reason = err instanceof Error ? err.message : String(err);
    const message = err instanceof FragmentSizeError
        ? `The tool response was ${err.bytes.toString()} bytes, over the connector's safety ceiling; it was not sent.`
        : `The extension could not deliver the tool response to the app: ${reason}`;
    return {
        v:       PROTOCOL_VERSION,
        id:      original.id,
        kind:    'tool_response',
        mcpUuid: original.mcpUuid,
        ok:      false,
        error:   { code: ErrorCode.InternalError, message },
    };
}

/**
 * Most replacement error responses held for the next connection (see
 * {@link ReconnectingBridge.postMessage}); beyond it the oldest is dropped and
 * that call falls back to the app's request timeout.
 */
export const MAX_QUEUED_REPLACEMENTS = 32;

/** Possible bridge states surfaced to subscribers. */
export type BridgeStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error';

export interface ReconnectingBridgeOptions {
    hostName:             string
    connectNative:        ConnectNativeFn
    /** Reconnect schedule (ms). Walked index-by-index; sticks at the last value. */
    reconnectBackoffMs:   readonly number[]
    /** Reported in the `Hello` envelope. */
    extensionVersion:     string
    /** Reported in the `Hello` envelope. */
    userAgent:            string
    /** Optional clock; defaults to `Date.now`. Tests inject a deterministic one. */
    now?:                 () => number
    /** Optional parse-error sink, forwarded to {@link NativePort}. */
    onParseError?:        ParseErrorHandler
    /**
     * Optional callback invoked when the reconnect backoff schedule enters
     * its long-tail phase (index ≥ 3 of the schedule). The caller should
     * register a `browser.alarms` one-shot to wake the bridge after an
     * appropriate delay; without it the bridge simply waits for an explicit
     * `connect()` call. See `makeRecoverAlarmTrigger` in `alarms.ts`.
     */
    onLongBackoffNeeded?: () => void
    /** Per-fragment ack wait, forwarded to {@link NativePort}. */
    ackTimeoutMs?:        number
    /** Outbound size guard, forwarded to {@link NativePort} (tests only). */
    messageCeiling?:      number
    /** Injectable one-shot timers (ack waits, reassembly expiry). */
    timers?:              TimerFns
}

export type StatusListener = (status: BridgeStatus) => void;
export type EnvelopeListener = (env: Envelope) => void;

/**
 * Long-lived bridge object. Construct once at background-page startup and
 * call {@link connect}. The bridge will keep itself connected for the
 * page's lifetime; consumers wire `onMessage` to the dispatcher and forget
 * about it.
 */
export class ReconnectingBridge {
    private readonly opts: Required<Omit<ReconnectingBridgeOptions, 'onParseError' | 'onLongBackoffNeeded' | 'ackTimeoutMs' | 'messageCeiling'>> & {
        onParseError?:        ParseErrorHandler
        onLongBackoffNeeded?: () => void
        ackTimeoutMs?:        number
        messageCeiling?:      number
    };

    /**
     * Inbound fragments outlive any one port: Safari may deliver the rest of
     * a message on a reconnected port.
     */
    private readonly reassembler: FragmentReassembler;

    /** Armed while the reassembler holds incomplete messages. */
    private expiryTimer: unknown;

    private port: NativePort | undefined;

    private status: BridgeStatus = 'idle';

    private attempt = 0;

    private startedAt: number | undefined;

    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    private stopped = false;

    private readonly statusListeners = new Set<StatusListener>();

    private readonly messageListeners = new Set<EnvelopeListener>();

    /** Replacement error responses waiting for the next successful connect. */
    private readonly queuedReplacements: ToolResponseErr[] = [];

    public constructor(options: ReconnectingBridgeOptions) {
        this.opts = {
            hostName:            options.hostName,
            connectNative:       options.connectNative,
            reconnectBackoffMs:  options.reconnectBackoffMs,
            extensionVersion:    options.extensionVersion,
            userAgent:           options.userAgent,
            now:                 options.now ?? ((): number => Date.now()),
            onParseError:        options.onParseError,
            onLongBackoffNeeded: options.onLongBackoffNeeded,
            ackTimeoutMs:        options.ackTimeoutMs,
            messageCeiling:      options.messageCeiling,
            timers:              options.timers ?? defaultTimers,
        };
        this.reassembler = new FragmentReassembler({ now: this.opts.now });
    }

    public getStatus(): BridgeStatus {
        return this.status;
    }

    public onStatus(listener: StatusListener): () => void {
        this.statusListeners.add(listener);
        return () => this.statusListeners.delete(listener);
    }

    public onMessage(listener: EnvelopeListener): () => void {
        this.messageListeners.add(listener);
        return () => this.messageListeners.delete(listener);
    }

    /**
     * Open the bridge. Safe to call multiple times — subsequent calls while
     * already connecting/connected are no-ops.
     *
     * Also clears any pending reconnect timer so that a stale backoff timer
     * cannot fire later and overwrite `this.port` with a redundant
     * connection (review pass #9 finding).
     *
     * Pass #10 fix: explicit `connect()` resets `this.attempt = 0` so a
     * user-initiated re-connect (e.g. after the user fixed the host config)
     * starts from `backoffMs[0]` rather than inheriting the previous
     * cycle's accumulated attempt count. Without the reset, a `connect()`
     * call after several failed reconnect cycles whose own
     * `attemptConnect` happens to fail would land in `scheduleReconnect`
     * with `this.attempt` still pointing at the tail of the schedule —
     * penalizing the explicit retry with the slowest backoff value rather
     * than the fastest.
     */
    public connect(): void {
        if(this.stopped) {
            return;
        }
        // Always clear any pending reconnect timer up front. Without this, a
        // backoff timer scheduled by an earlier disconnect could fire after
        // an explicit `connect()` and stomp the live port with a fresh
        // (possibly broken) connection.
        this.clearReconnectTimer();
        if(this.status === 'connecting' || this.status === 'connected') {
            return;
        }
        // Pass #10: an explicit `connect()` is the user-visible "try again
        // now" action — it MUST start from the front of the backoff schedule
        // even if prior reconnect cycles had walked us to the tail.
        this.attempt = 0;
        this.attemptConnect();
    }

    /**
     * Permanently stop the bridge. Cancels any pending reconnect timers
     * and disconnects the underlying port. Idempotent.
     */
    public stop(): void {
        this.stopped = true;
        this.clearReconnectTimer();
        this.clearExpiryTimer();
        this.reassembler.clear();
        this.queuedReplacements.length = 0;
        if(this.port !== undefined) {
            this.port.disconnect();
            this.port = undefined;
        }
        this.setStatus('disconnected');
    }

    /**
     * Send an envelope to native as fragments. Never rejects. Any other kind
     * is dropped when it cannot be sent. When a `tool_response` cannot be
     * sent — not connected, over the safety ceiling, or a fragment refused /
     * unacked / cut off by a disconnect — a small error `tool_response`
     * (`internal_error`) for the same request id goes in its place so the app
     * fails the call promptly. If the port is down (or drops while that
     * replacement is going out) the replacement is queued, at most
     * {@link MAX_QUEUED_REPLACEMENTS}, and sent right after the next
     * successful connect's `hello`. If the appex refuses the replacement
     * itself, the app's own request timeout is the last resort.
     */
    public async postMessage(env: Envelope): Promise<void> {
        const port = this.port;
        if(port?.getState() !== 'connected') {
            if(env.kind === 'tool_response') {
                this.queueReplacement(undeliverableResponse(env, new Error('the native port was not connected')));
            }
            return;
        }
        try {
            await port.postMessage(env);
        } catch (err) {
            if(env.kind === 'tool_response') {
                await this.sendReplacement(undeliverableResponse(env, err));
            }
        }
    }

    /** Send a replacement response now, or queue it if the port is down. */
    private async sendReplacement(replacement: ToolResponseErr): Promise<void> {
        const port = this.port;
        if(port?.getState() !== 'connected') {
            this.queueReplacement(replacement);
            return;
        }
        try {
            await port.postMessage(replacement);
        } catch{
            // Cut off by a disconnect: try again on the next connection. A
            // refusal on a live port is final; the app times the call out.
            if(this.port !== port || port.getState() !== 'connected') {
                this.queueReplacement(replacement);
            }
        }
    }

    private queueReplacement(replacement: ToolResponseErr): void {
        if(this.stopped) {
            return;
        }
        this.queuedReplacements.push(replacement);
        if(this.queuedReplacements.length > MAX_QUEUED_REPLACEMENTS) {
            this.queuedReplacements.shift();
        }
    }

    /** Send every queued replacement (called after a connect's hello). */
    private async flushReplacements(): Promise<void> {
        const pending = this.queuedReplacements.splice(0);
        await Promise.all(pending.map(async replacement => this.sendReplacement(replacement)));
    }

    private attemptConnect(): void {
        // A reconnect timer that fires while attemptConnect is mid-flight
        // could spawn a duplicate port. Clearing here ensures that even if
        // `attemptConnect()` is called from anywhere other than
        // `connect()` (e.g. directly from the reconnect timer's closure),
        // any other queued reconnect timer is dropped first.
        this.clearReconnectTimer();
        this.setStatus('connecting');

        const port = new NativePort({
            hostName:          this.opts.hostName,
            connectNative:     this.opts.connectNative,
            onParseError:      this.opts.onParseError,
            reassembler:       this.reassembler,
            onFragmentPending: () => { this.armExpiryTimer(); },
            timers:            this.opts.timers,
            ...(this.opts.ackTimeoutMs === undefined ? {} : { ackTimeoutMs: this.opts.ackTimeoutMs }),
            ...(this.opts.messageCeiling === undefined ? {} : { messageCeiling: this.opts.messageCeiling }),
        });
        this.port = port;

        port.onMessage((env) => {
            // Ignore messages from a port that's no longer the authoritative
            // one (e.g. a stale port that hasn't fully torn down yet).
            if(this.port !== port) {
                return;
            }
            for(const listener of this.messageListeners) {
                listener(env);
            }
        });
        port.onDisconnect(() => {
            this.handleDisconnect(port);
        });

        try {
            port.connect();
        } catch{
            // Connect-time failures (host process missing, sandbox refusal,
            // …) are surfaced as a status transition only; the next backoff
            // attempt is the recovery path. No structured logger is wired in
            // P4 — when one lands the catch parameter can be reintroduced.
            this.setStatus('error');
            this.scheduleReconnect();
            return;
        }

        this.startedAt = this.opts.now();
        // Pass #11 fix: do NOT reset `this.attempt` here. The transport
        // can claim "connected" before the host has actually accepted the
        // session (rapid-disconnect path: a peer that drops the port
        // milliseconds after `port.connect()` returns successfully). If
        // we reset the backoff counter on every transient connect, a
        // chronically-flapping host would loop at `schedule[0]` forever
        // — defeating the backoff schedule's purpose. The reset is
        // deferred to `sendHeartbeatTick()`, which only fires after the
        // alarm-scheduled heartbeat interval has elapsed. An explicit
        // `public connect()` call (user-initiated "try again now") still
        // resets `attempt = 0` synchronously per Pass #10.
        this.setStatus('connected');
        // Hello first (its first fragment goes out synchronously), then any
        // replacement responses queued while the port was down.
        void this.helloThenFlush(port);
    }

    /**
     * Send the hello on `port`, then flush the queued replacements only if
     * `port` is still the live one when ITS hello settles: a stale port's
     * hello settling after a newer port opened must not flush onto the newer
     * port ahead of that port's hello (the newer port flushes when its own
     * hello settles).
     */
    private async helloThenFlush(port: NativePort): Promise<void> {
        await this.sendHello();
        if(this.port === port) {
            await this.flushReplacements();
        }
    }

    private handleDisconnect(disconnectedPort: NativePort): void {
        // If the disconnect is for a port that's no longer authoritative
        // (e.g. it was replaced by a fresh `connect()` before its
        // teardown completed), ignore it. Otherwise the stale disconnect
        // would tear down our currently-live port and send the bridge
        // through a needless reconnect cycle.
        if(this.port !== undefined && this.port !== disconnectedPort) {
            return;
        }
        this.port = undefined;
        if(this.stopped) {
            return;
        }
        this.setStatus('disconnected');
        this.scheduleReconnect();
    }

    /**
     * Threshold index at which the reconnect strategy switches from the
     * short-backoff `setTimeout` path to the alarm-based long-tail path.
     * Backoff indices 0, 1, 2 (the three fastest values in the schedule)
     * use `setTimeout`; index 3 and above hand off to the caller via
     * `onLongBackoffNeeded`. This keeps the in-process rapid-flap
     * recovery snappy while surviving page unloads for slower backoffs.
     */
    private static readonly LONG_BACKOFF_THRESHOLD = 3;

    private scheduleReconnect(): void {
        if(this.stopped) {
            return;
        }
        this.clearReconnectTimer();
        const currentAttempt = this.attempt;
        this.attempt += 1;

        if(currentAttempt >= ReconnectingBridge.LONG_BACKOFF_THRESHOLD) {
            // Long-tail phase: delegate to the caller (typically the
            // alarms layer) rather than scheduling a setTimeout that
            // won't survive a bg-page unload. If `onLongBackoffNeeded`
            // is not wired, the bridge simply waits for an explicit
            // `connect()` call.
            this.opts.onLongBackoffNeeded?.();
            return;
        }

        const delay = this.nextBackoffMs(currentAttempt);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            this.attemptConnect();
        }, delay);
    }

    private nextBackoffMs(attempt: number): number {
        const schedule = this.opts.reconnectBackoffMs;
        if(schedule.length === 0) {
            return 0;
        }
        const idx = Math.min(attempt, schedule.length - 1);
        // schedule.length > 0 and idx clamped to range — guaranteed defined.
        return schedule[idx] ?? 0;
    }

    private clearReconnectTimer(): void {
        if(this.reconnectTimer !== undefined) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
    }

    /**
     * Drop incomplete inbound messages that have gone
     * {@link FRAGMENT_REASSEMBLY_TIMEOUT_MS} without a new fragment. One
     * timer at a time; it re-arms while anything is still incomplete.
     */
    private armExpiryTimer(): void {
        if(this.expiryTimer !== undefined) {
            return;
        }
        this.expiryTimer = this.opts.timers.set(() => {
            this.expiryTimer = undefined;
            this.reassembler.expire();
            if(this.reassembler.pendingCount > 0) {
                this.armExpiryTimer();
            }
        }, FRAGMENT_REASSEMBLY_TIMEOUT_MS);
    }

    private clearExpiryTimer(): void {
        if(this.expiryTimer !== undefined) {
            this.opts.timers.clear(this.expiryTimer);
            this.expiryTimer = undefined;
        }
    }

    private async sendHello(): Promise<void> {
        const hello: Hello = {
            v:                PROTOCOL_VERSION,
            id:               newId(),
            kind:             'hello',
            extensionVersion: this.opts.extensionVersion,
            userAgent:        this.opts.userAgent,
        };
        await this.postMessage(hello);
    }

    /**
     * Send one heartbeat envelope if status is `'connected'`, else no-op.
     *
     * Called by `installBridgeAlarms` on each `bridge-heartbeat` alarm
     * tick. Public so the alarms module can call it without bypassing the
     * class boundary.
     *
     * Also resets the backoff attempt counter (Pass #11 semantics): a
     * connection that survived long enough for an alarm-scheduled heartbeat
     * to fire is no longer in the "rapid disconnect" flapping window.
     */
    public sendHeartbeatTick(): void {
        if(this.status !== 'connected' || this.stopped) {
            return;
        }
        const startedAt = this.startedAt ?? this.opts.now();
        const uptimeMs = Math.max(0, this.opts.now() - startedAt);
        const heartbeat: Heartbeat = {
            v:    PROTOCOL_VERSION,
            id:   newId(),
            kind: 'heartbeat',
            uptimeMs,
        };
        void this.postMessage(heartbeat);
        // Reset the backoff counter so a future disconnect starts fresh
        // from `schedule[0]`. Idempotent — we reset on every tick.
        this.attempt = 0;
    }

    private setStatus(status: BridgeStatus): void {
        if(this.status === status) {
            return;
        }
        this.status = status;
        for(const listener of this.statusListeners) {
            listener(status);
        }
    }
}
