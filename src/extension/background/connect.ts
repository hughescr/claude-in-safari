/**
 * Bridge bootstrap — keeps the service-worker entry-point ({@link ./index})
 * a thin wiring file. Handles the dependency-injection of `connectNative`
 * and `userAgent` so neither the entry-point nor the bridge layer have to
 * touch globals directly.
 *
 * ## Why a separate module?
 *
 * Two reasons:
 *   1. The entry-point runs at import time inside the service worker; it must
 *      stay tiny and side-effect-light so unit tests can `await import` it
 *      without spinning up the bridge.
 *   2. Wiring `webextension-polyfill` lazily here gives us one obvious place
 *      to swap in a different transport (e.g. an integration-test harness)
 *      without rewriting every dependent module.
 */

import { loadConfig } from '../../config';
import { type ConnectNativeFn, type ReconnectingBridge, ReconnectingBridge as ReconnectingBridgeImpl } from '../bridge';

interface BrowserGlobalShape {
    browser?: {
        runtime?: {
            connectNative?: ConnectNativeFn
        }
    }
    navigator?: {
        userAgent?: string
    }
}

/**
 * `globalThis` typed as the slice we depend on. The polyfill installs
 * `browser` on the worker global; reading it through this typed view avoids
 * a `(globalThis as unknown as ...)` double-cast and gives the rest of the
 * file precise narrowing.
 *
 * `Reflect.get` would be the alternative but produces `unknown` and forces a
 * cast at the call site instead — same audit footprint, worse ergonomics.
 */
const browserGlobals: BrowserGlobalShape = globalThis;

/**
 * Lazy default: read `globalThis.browser` (set by the polyfill or, on real
 * Safari/Chrome, the host) and call `runtime.connectNative`.
 *
 * Verifies the call exists at runtime so a misconfigured environment fails
 * loudly with a typed error.
 */
const defaultConnectNative: ConnectNativeFn = (applicationName) => {
    const fn = browserGlobals.browser?.runtime?.connectNative;
    if(typeof fn !== 'function') {
        // TypeError (not a domain error) is intentional: this path runs only
        // if the extension shipped without `webextension-polyfill` loaded,
        // i.e. a packaging bug rather than a wire-protocol error. The
        // ast-grep `no-throw-new-error` rule bans `throw new Error(...)`
        // specifically and lets typed Errors like TypeError through.
        throw new TypeError('browser.runtime.connectNative is unavailable; is the polyfill loaded?');
    }
    return fn(applicationName);
};

function readUserAgent(): string {
    return browserGlobals.navigator?.userAgent ?? 'unknown';
}

/** Optional injection points; production code never passes any of these. */
export interface SetupBridgeOptions {
    /**
     * Override the `connectNative` factory. Production wiring should pass the
     * polyfill's binding; tests pass a stub. Defaults to a function that
     * loads `webextension-polyfill` on demand.
     */
    connectNative?:    ConnectNativeFn
    extensionVersion?: string
    userAgent?:        string
}

/**
 * Construct (but do not yet connect) a {@link ReconnectingBridge} configured
 * from `loadConfig()`. Caller is responsible for calling `bridge.connect()`
 * after wiring the message/status listeners.
 */
export function setupBridge(options: SetupBridgeOptions = {}): ReconnectingBridge {
    const config = loadConfig();
    const userAgent = options.userAgent ?? readUserAgent();
    const extensionVersion = options.extensionVersion ?? '0.1.0';

    const connectNative = options.connectNative ?? defaultConnectNative;

    return new ReconnectingBridgeImpl({
        hostName:            config.nativeMessagingHostName,
        connectNative,
        reconnectBackoffMs:  config.reconnectBackoffMs,
        heartbeatIntervalMs: config.heartbeatIntervalMs,
        extensionVersion,
        userAgent,
    });
}
