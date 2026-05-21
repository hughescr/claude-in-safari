/**
 * Runtime configuration loader.
 *
 * Centralizes every `process.env` / `Bun.env` read in the codebase per the
 * `no-process-env-outside-config` ast-grep rule. The dispatcher and extension
 * call {@link loadConfig} once at startup and pass the resulting {@link Config}
 * down through composition.
 *
 * Every override is permissive: an invalid env value falls back to the default
 * and is recorded in `Config.warnings` so the bootstrap layer (ext-bg, app)
 * can surface the warning through whatever logger it has wired up. This file
 * deliberately doesn't `console.*` itself — see the `no-raw-console` rule.
 */

import { isObject } from '../utils';

/** Possible structured-log levels. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Runtime configuration values consumed across the codebase.
 *
 * Treat the object as immutable after construction; never mutate fields in
 * place.
 */
export interface Config {
    /**
     * Native-messaging host name registered in the macOS app's
     * `NativeMessagingHosts/com.rungie.claude-in-safari.json` plist.
     * The Safari extension's `runtime.connectNative` uses this string.
     */
    nativeMessagingHostName: string

    /** Maximum time a correlated tool request will wait for a response. */
    requestTimeoutMs: number

    /** Cadence of the lifecycle heartbeat from extension → dispatcher. */
    heartbeatIntervalMs: number

    /**
     * Backoff schedule (milliseconds) for re-establishing the native port
     * after disconnect. Walked index-by-index, then sticks at the final value.
     */
    reconnectBackoffMs: readonly number[]

    /** Initial log level. Bootstrap can raise/lower at runtime. */
    logLevel: LogLevel

    /**
     * Maximum number of captured console entries kept per tab in the
     * background's ring buffer. Older entries are evicted FIFO when the cap
     * is reached. The `read_console_messages` tool drains this buffer.
     */
    maxConsoleBufferPerTab: number

    /**
     * Maximum number of captured network entries kept per tab. Same FIFO
     * semantics as `maxConsoleBufferPerTab`. Drained by `read_network_requests`.
     */
    maxNetworkBufferPerTab: number

    /**
     * Non-fatal warnings collected during {@link loadConfig}. Bootstrap is
     * expected to drain this through the structured logger.
     */
    warnings: readonly string[]
}

const DEFAULTS = {
    nativeMessagingHostName: 'com.rungie.claude-in-safari',
    requestTimeoutMs:        30_000,
    // Alarm-based heartbeats fire every 60 s (periodInMinutes: 1 in the alarms API).
    // This matches the alarm granularity; the setTimeout-based 15 s default is no
    // longer used now that heartbeats are driven by browser.alarms.
    heartbeatIntervalMs:     60_000,
    /**
     * Roughly Fibonacci to space out reconnect attempts on a flapping host.
     */
    reconnectBackoffMs:      [500, 1000, 2000, 5000, 10_000] as readonly number[],
    logLevel:                'info' as LogLevel,
    maxConsoleBufferPerTab:  1000,
    // L-06: raised from 500 to 2000. The previous cap routinely hit FIFO
    // eviction on ad-heavy sites and long-running pages where the model
    // wanted to inspect requests issued early in the session. 2000 buys
    // ~4x the headroom at a per-entry cost capped by MAX_BODY_BYTES so
    // worst-case heap growth stays bounded.
    maxNetworkBufferPerTab:  2000,
} as const;

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'] as const;
const LOG_LEVEL_SET: ReadonlySet<string> = new Set(LOG_LEVELS);

/**
 * Read environment variables. Bun exposes both `process.env` and `Bun.env`
 * (they alias each other), but pulling from `process.env` keeps this loader
 * usable from any runtime that polyfills it.
 */
function readEnv(): Record<string, string | undefined> {
    const fromProcess = isObject(globalThis.process)

        ? (globalThis.process as { env?: unknown }).env
        : undefined;
    return isObject(fromProcess) ? fromProcess as Record<string, string | undefined> : {};
}

// Note: parser callers ({@link applyOverride}) guarantee `raw` is a non-empty
// string before invocation, so each parser can assume a value worth parsing.

function parsePositiveInt(raw: string): number | undefined {
    const n = Number(raw);
    if(!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
        return undefined;
    }
    return n;
}

function parseBackoff(raw: string): readonly number[] | undefined {
    const parts = raw.split(',').map(s => s.trim()).filter(s => s.length > 0);
    if(parts.length === 0) {
        return undefined;
    }
    const parsed: number[] = [];
    for(const p of parts) {
        const n = Number(p);
        if(!Number.isFinite(n) || n < 0) {
            return undefined;
        }
        parsed.push(n);
    }
    return parsed;
}

function parseLogLevel(raw: string): LogLevel | undefined {
    const lower = raw.toLowerCase();
    return LOG_LEVEL_SET.has(lower) ? lower as LogLevel : undefined;
}

interface OverrideSpec<T> {
    envKey:    string
    parse:     (raw: string) => T | undefined
    fieldName: string
}

function applyOverride<T>(
    env: Record<string, string | undefined>,
    spec: OverrideSpec<T>,
    warnings: string[],
    fallback: T
): T {
    const raw = env[spec.envKey];
    if(raw === undefined || raw === '') {
        return fallback;
    }
    const parsed = spec.parse(raw);
    if(parsed === undefined) {
        warnings.push(
            `Ignoring invalid ${spec.envKey}=${JSON.stringify(raw)}; falling back to default ${spec.fieldName}.`
        );
        return fallback;
    }
    return parsed;
}

/**
 * Build a {@link Config} from defaults, applying environment-variable
 * overrides where they exist and validate.
 *
 * Recognized overrides:
 *   - `CLAUDE_SAFARI_HOST`             string
 *   - `CLAUDE_SAFARI_REQUEST_TIMEOUT`  positive int (ms)
 *   - `CLAUDE_SAFARI_HEARTBEAT`        positive int (ms)
 *   - `CLAUDE_SAFARI_BACKOFF`          comma-separated non-negative numbers
 *   - `CLAUDE_SAFARI_LOG_LEVEL`        debug|info|warn|error
 */
export function loadConfig(): Config {
    const env = readEnv();
    const warnings: string[] = [];

    const nativeMessagingHostName = ((): string => {
        const raw = env.CLAUDE_SAFARI_HOST;
        if(raw === undefined || raw === '') {
            return DEFAULTS.nativeMessagingHostName;
        }
        return raw;
    })();

    const requestTimeoutMs = applyOverride(
        env,
        { envKey: 'CLAUDE_SAFARI_REQUEST_TIMEOUT', parse: parsePositiveInt, fieldName: 'requestTimeoutMs' },
        warnings,
        DEFAULTS.requestTimeoutMs
    );

    const heartbeatIntervalMs = applyOverride(
        env,
        { envKey: 'CLAUDE_SAFARI_HEARTBEAT', parse: parsePositiveInt, fieldName: 'heartbeatIntervalMs' },
        warnings,
        DEFAULTS.heartbeatIntervalMs
    );

    const reconnectBackoffMs = applyOverride(
        env,
        { envKey: 'CLAUDE_SAFARI_BACKOFF', parse: parseBackoff, fieldName: 'reconnectBackoffMs' },
        warnings,
        DEFAULTS.reconnectBackoffMs
    );

    const logLevel = applyOverride(
        env,
        { envKey: 'CLAUDE_SAFARI_LOG_LEVEL', parse: parseLogLevel, fieldName: 'logLevel' },
        warnings,
        DEFAULTS.logLevel
    );

    const maxConsoleBufferPerTab = applyOverride(
        env,
        { envKey: 'CLAUDE_SAFARI_MAX_CONSOLE_BUFFER', parse: parsePositiveInt, fieldName: 'maxConsoleBufferPerTab' },
        warnings,
        DEFAULTS.maxConsoleBufferPerTab
    );

    const maxNetworkBufferPerTab = applyOverride(
        env,
        { envKey: 'CLAUDE_SAFARI_MAX_NETWORK_BUFFER', parse: parsePositiveInt, fieldName: 'maxNetworkBufferPerTab' },
        warnings,
        DEFAULTS.maxNetworkBufferPerTab
    );

    return {
        nativeMessagingHostName,
        requestTimeoutMs,
        heartbeatIntervalMs,
        reconnectBackoffMs,
        logLevel,
        maxConsoleBufferPerTab,
        maxNetworkBufferPerTab,
        warnings,
    };
}
