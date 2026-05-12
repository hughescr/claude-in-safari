/**
 * `ReconnectingBridge` — owns a {@link NativePort} and re-establishes it after
 * disconnects with a configured backoff schedule.
 *
 * Responsibilities:
 *   - Open the port; on transport failure, walk the backoff schedule.
 *   - Send a `Hello` envelope immediately on every successful connect.
 *   - Run a periodic `Heartbeat` while connected.
 *   - Surface lifecycle to subscribers (`connecting | connected |
 *     disconnected | error`) without leaking the underlying `NativePort`.
 *
 * ## Why is the heartbeat a setTimeout chain rather than setInterval?
 *
 * Non-persistent background pages can be unloaded by the browser between
 * tool calls; `setInterval` drift in that environment is a footgun. We
 * schedule the next tick after each successful post, which gives us natural
 * cancellation on disconnect and avoids the "fire 50 stacked heartbeats
 * when the page reloads" failure mode.
 *
 * ## Backoff
 *
 * `Config.reconnectBackoffMs` is walked index-by-index up to its end and then
 * sticks at the final value (so we don't hammer a permanently-down host but we
 * also don't give up). The first reconnect attempt uses `backoffMs[0]`.
 */

import { newId, PROTOCOL_VERSION, type Envelope, type Heartbeat, type Hello  } from '../../shared';
import {
    type ConnectNativeFn,
    NativePort,
    type ParseErrorHandler
} from './native-port';

/** Possible bridge states surfaced to subscribers. */
export type BridgeStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error';

export interface ReconnectingBridgeOptions {
    hostName:            string
    connectNative:       ConnectNativeFn
    /** Reconnect schedule (ms). Walked index-by-index; sticks at the last value. */
    reconnectBackoffMs:  readonly number[]
    /** Cadence of the lifecycle heartbeat. */
    heartbeatIntervalMs: number
    /** Reported in the `Hello` envelope. */
    extensionVersion:    string
    /** Reported in the `Hello` envelope. */
    userAgent:           string
    /** Optional clock; defaults to `Date.now`. Tests inject a deterministic one. */
    now?:                () => number
    /** Optional parse-error sink, forwarded to {@link NativePort}. */
    onParseError?:       ParseErrorHandler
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
    private readonly opts: Required<Omit<ReconnectingBridgeOptions, 'onParseError'>> & {
        onParseError?: ParseErrorHandler
    };

    private port: NativePort | undefined;

    private status: BridgeStatus = 'idle';

    private attempt = 0;

    private startedAt: number | undefined;

    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    private heartbeatTimer: ReturnType<typeof setTimeout> | undefined;

    private stopped = false;

    private readonly statusListeners = new Set<StatusListener>();

    private readonly messageListeners = new Set<EnvelopeListener>();

    public constructor(options: ReconnectingBridgeOptions) {
        this.opts = {
            hostName:            options.hostName,
            connectNative:       options.connectNative,
            reconnectBackoffMs:  options.reconnectBackoffMs,
            heartbeatIntervalMs: options.heartbeatIntervalMs,
            extensionVersion:    options.extensionVersion,
            userAgent:           options.userAgent,
            now:                 options.now ?? ((): number => Date.now()),
            onParseError:        options.onParseError,
        };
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
     * Permanently stop the bridge. Cancels any pending reconnect/heartbeat
     * timers and disconnects the underlying port. Idempotent.
     */
    public stop(): void {
        this.stopped = true;
        this.clearReconnectTimer();
        this.clearHeartbeatTimer();
        if(this.port !== undefined) {
            this.port.disconnect();
            this.port = undefined;
        }
        this.setStatus('disconnected');
    }

    /**
     * Forward a raw envelope to native. Drops silently when not connected
     * (consumers waiting for a response will time out via their mailbox).
     */
    public postMessage(env: Envelope): void {
        this.port?.postMessage(env);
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
            hostName:      this.opts.hostName,
            connectNative: this.opts.connectNative,
            onParseError:  this.opts.onParseError,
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
        // deferred to `sendHeartbeat()`, which only fires after the
        // connection has survived for at least `heartbeatIntervalMs`.
        // An explicit `public connect()` call (user-initiated "try again
        // now") still resets `attempt = 0` synchronously per Pass #10.
        this.setStatus('connected');
        this.sendHello();
        this.scheduleHeartbeat();
    }

    private handleDisconnect(disconnectedPort: NativePort): void {
        // If the disconnect is for a port that's no longer authoritative
        // (e.g. it was replaced by a fresh `connect()` before its
        // teardown completed), ignore it. Otherwise the stale disconnect
        // would tear down our currently-live port, send the bridge
        // through a needless reconnect cycle, and discard the in-flight
        // heartbeat schedule.
        if(this.port !== undefined && this.port !== disconnectedPort) {
            return;
        }
        this.clearHeartbeatTimer();
        this.port = undefined;
        if(this.stopped) {
            return;
        }
        this.setStatus('disconnected');
        this.scheduleReconnect();
    }

    private scheduleReconnect(): void {
        if(this.stopped) {
            return;
        }
        this.clearReconnectTimer();
        const delay = this.nextBackoffMs();
        this.attempt += 1;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            this.attemptConnect();
        }, delay);
    }

    private nextBackoffMs(): number {
        const schedule = this.opts.reconnectBackoffMs;
        if(schedule.length === 0) {
            return 0;
        }
        const idx = Math.min(this.attempt, schedule.length - 1);
        // schedule.length > 0 and idx clamped to range — guaranteed defined.
        return schedule[idx] ?? 0;
    }

    private clearReconnectTimer(): void {
        if(this.reconnectTimer !== undefined) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
    }

    private scheduleHeartbeat(): void {
        this.clearHeartbeatTimer();
        this.heartbeatTimer = setTimeout(() => {
            this.heartbeatTimer = undefined;
            this.sendHeartbeat();
            // Only schedule the next tick if we're still connected.
            if(this.status === 'connected' && !this.stopped) {
                this.scheduleHeartbeat();
            }
        }, this.opts.heartbeatIntervalMs);
    }

    private clearHeartbeatTimer(): void {
        if(this.heartbeatTimer !== undefined) {
            clearTimeout(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
    }

    private sendHello(): void {
        const hello: Hello = {
            v:                PROTOCOL_VERSION,
            id:               newId(),
            kind:             'hello',
            extensionVersion: this.opts.extensionVersion,
            userAgent:        this.opts.userAgent,
        };
        this.port?.postMessage(hello);
    }

    private sendHeartbeat(): void {
        const startedAt = this.startedAt ?? this.opts.now();
        const uptimeMs = Math.max(0, this.opts.now() - startedAt);
        const heartbeat: Heartbeat = {
            v:    PROTOCOL_VERSION,
            id:   newId(),
            kind: 'heartbeat',
            uptimeMs,
        };
        this.port?.postMessage(heartbeat);
        // Pass #11 fix: a connection that survived long enough for the
        // first heartbeat tick to fire is no longer in the "rapid
        // disconnect" flapping window — reset the backoff counter so a
        // future legitimate disconnect starts fresh from
        // `schedule[0]`. We reset on every heartbeat (not just the
        // first) for simplicity: it's idempotent, and "currently
        // connected and posting heartbeats" is exactly the predicate
        // we want.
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
