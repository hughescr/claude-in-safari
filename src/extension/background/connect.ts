/**
 * Bridge bootstrap — keeps the background-page entry-point ({@link ./index})
 * a thin wiring file. Handles the dependency-injection of `connectNative`
 * and `userAgent` so neither the entry-point nor the bridge layer have to
 * touch globals directly.
 *
 * ## Why a separate module?
 *
 * Two reasons:
 *   1. The entry-point runs at import time inside the background page; it
 *      must stay tiny and side-effect-light so unit tests can `await import`
 *      it without spinning up the bridge.
 *   2. Choosing the `connectNative` implementation here gives us one obvious
 *      place to swap in a different transport (e.g. an integration-test harness)
 *      without rewriting every dependent module.
 */

import { loadConfig } from '../../config';
import { type ConnectNativeFn, type ReconnectingBridge, ReconnectingBridge as ReconnectingBridgeImpl } from '../bridge';

interface BrowserGlobalShape {
    /**
     * Polyfill-provided or Firefox/Safari-native `browser.*` namespace.
     * On Safari, `browser` is provided natively; the polyfill re-exports it
     * unchanged. Either way, `browser.runtime.connectNative` may not have the
     * correct `this` binding when retrieved as a standalone function, which can
     * cause the returned port to disconnect immediately (confirmed empirically
     * in Safari 26 testing). Prefer the raw `chrome.*` path below.
     */
    browser?: {
        runtime?: {
            connectNative?: ConnectNativeFn
        }
    }
    /**
     * Raw Chrome-compatible extension API. Safari also exposes this. Using
     * `chrome.runtime.connectNative.bind(chrome.runtime)` ensures the native
     * function always runs with the correct `this` context, which the
     * `browser.*` path does not guarantee when the method is detached.
     */
    chrome?: {
        runtime?: {
            connectNative?: ConnectNativeFn
            id?:            string
            getManifest?:   () => { version?: string }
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
 * Lazy default: call `chrome.runtime.connectNative` with the correct `this`
 * binding. We deliberately prefer the raw `chrome.*` path over the polyfill-
 * wrapped `browser.*` path.
 *
 * ## Why `chrome.*` rather than `browser.*`?
 *
 * Empirical testing on Safari 26 showed that retrieving
 * `browser.runtime.connectNative` as a detached function and calling it without
 * `this` causes the returned port to fire `onDisconnect` within 500 ms, before
 * any messages can be exchanged. The same connection opened via
 * `chrome.runtime.connectNative(host)` (a direct method call that preserves
 * the correct `this = chrome.runtime`) worked correctly in the same test
 * (hello ack + subsequent dispatchMessage payloads received). We replicate that
 * by using `chrome.runtime.connectNative.bind(chrome.runtime)`, which is
 * call-equivalent to the raw `chrome.runtime.connectNative(host)` invocation.
 *
 * Falls back to `browser.runtime.connectNative` when `chrome` is unavailable.
 *
 * Verifies the function exists at runtime so a misconfigured environment fails
 * loudly with a typed error.
 */
export const defaultConnectNative: ConnectNativeFn = (applicationName) => {
    // Prefer the raw chrome.* path: bind ensures the correct `this` context.
    const chromeFn = browserGlobals.chrome?.runtime?.connectNative;
    if(typeof chromeFn === 'function') {
        const bound = chromeFn.bind(browserGlobals.chrome?.runtime);
        return bound(applicationName);
    }
    // Fallback: browser.runtime.connectNative (polyfill or native).
    const browserFn = browserGlobals.browser?.runtime?.connectNative;
    if(typeof browserFn === 'function') {
        return browserFn(applicationName);
    }
    // TypeError (not a domain error) is intentional: this path runs only
    // if the extension shipped without webextension-polyfill loaded,
    // i.e. a packaging bug rather than a wire-protocol error. The
    // ast-grep `no-throw-new-error` rule bans `throw new Error(...)`
    // specifically and lets typed Errors like TypeError through.
    throw new TypeError('browser.runtime.connectNative is unavailable; is the polyfill loaded?');
};

function readUserAgent(): string {
    return browserGlobals.navigator?.userAgent ?? 'unknown';
}

/**
 * Pull the live extension version out of the manifest so the Hello
 * envelope reports the actual installed build rather than a stale
 * hard-coded default. Falls back to `'0.0.0'` only when the runtime
 * isn't available (e.g. in non-extension hosts during unit tests),
 * which is a strong signal something is mis-wired.
 */
function readExtensionVersion(): string {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive guard: chrome globals declared non-optional by DOM types but absent in test/page-world contexts
    return browserGlobals.chrome?.runtime?.getManifest?.()?.version ?? '0.0.0';
}

/** Optional injection points; production code never passes any of these. */
export interface SetupBridgeOptions {
    /**
     * Override the `connectNative` factory. Tests pass a stub. Defaults to
     * {@link defaultConnectNative} which uses `chrome.runtime.connectNative`
     * with a correct `this` binding (see that function for rationale).
     */
    connectNative?:       ConnectNativeFn
    extensionVersion?:    string
    userAgent?:           string
    /**
     * Forwarded to {@link ReconnectingBridgeOptions.onLongBackoffNeeded}.
     * Production code passes `makeRecoverAlarmTrigger(alarms)` from
     * `src/extension/background/index.ts` so the bridge schedules a one-shot
     * alarm when its backoff enters the long-tail phase.
     */
    onLongBackoffNeeded?: () => void
}

/**
 * Construct (but do not yet connect) a {@link ReconnectingBridge} configured
 * from `loadConfig()`. Caller is responsible for calling `bridge.connect()`
 * after wiring the message/status listeners.
 */
export function setupBridge(options: SetupBridgeOptions = {}): ReconnectingBridge {
    const config = loadConfig();
    const userAgent = options.userAgent ?? readUserAgent();
    const extensionVersion = options.extensionVersion ?? readExtensionVersion();

    const connectNative = options.connectNative ?? defaultConnectNative;

    return new ReconnectingBridgeImpl({
        hostName:            config.nativeMessagingHostName,
        connectNative,
        reconnectBackoffMs:  config.reconnectBackoffMs,
        extensionVersion,
        userAgent,
        onLongBackoffNeeded: options.onLongBackoffNeeded,
    });
}
