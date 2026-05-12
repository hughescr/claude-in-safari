/**
 * Dispatch utility for shim-captured payloads.
 *
 * Two delivery paths exist because the page-world script (the override that
 * actually intercepts `console.*` / `fetch` / `XHR`) runs in the page's main
 * world and has no access to `chrome.runtime`. The content-script-world entry
 * does have `runtime`, so it acts as a trampoline:
 *
 * ```
 *  page-world  --window.postMessage(MARKER, ...)-->  content-script  --runtime.sendMessage--> background
 * ```
 *
 * `dispatchCaptured` autodetects which world it is in:
 *   - If `chrome` is present **and** `chrome.runtime.sendMessage` (or
 *     `browser.runtime.sendMessage`) is available, it forwards directly to the
 *     background.
 *   - Otherwise it falls back to `window.postMessage` with the magic marker.
 *
 * ## Safari page-world leak
 *
 * Safari Web Extensions leak `browser.*` (including `browser.runtime`) into
 * the page world even though the page world has no extension identity. Chrome
 * does NOT leak either global into the page world. We use the presence of
 * `chrome` as the discriminator: it is defined in extension contexts on both
 * browsers, and absent in the page world on both. When `chrome` is absent we
 * skip the runtime path entirely and use the postMessage trampoline, regardless
 * of whether `browser.runtime` appears to be present.
 *
 * `installPostMessageTrampoline` is called by the content script to listen for
 * marker-tagged page-world messages and forward them to the background.
 */

import type { CapturedConsoleMessage } from './console';
import type { CapturedNetworkRequest } from './network';

/**
 * Marker used to distinguish shim-captured `window.postMessage` payloads from
 * unrelated traffic on the same channel. Pages routinely use postMessage; we
 * filter aggressively so the trampoline doesn't relay arbitrary site messages
 * to the background.
 */
export const POSTMESSAGE_MARKER = '__claude-safari-connector__';

/** Channels supported by the shim layer. */
export type ShimChannel = 'console' | 'network';

/**
 * Wire shape of a captured payload sent to the background. The `kind` is
 * `'captured'` so the background's `runtime.onMessage` can route via a single
 * field; `channel` discriminates entry types. Note: this is *not* a tool
 * envelope — it never crosses the native bridge.
 */
export interface CapturedPayload {
    kind:    'captured'
    channel: ShimChannel
    entry:   CapturedConsoleMessage | CapturedNetworkRequest
}

/** Marker-wrapped postMessage envelope used by the page-world fallback. */
interface MarkerEnvelope {
    [POSTMESSAGE_MARKER]: true
    payload:              CapturedPayload
}

/** Slice of `chrome.runtime` we actually call. Cross-world-safe. */
interface RuntimeLike {
    /**
     * Returns a Promise on the polyfill, `undefined` on raw chrome. We type the
     * return as `unknown` and discriminate at runtime via {@link isPromiseLike}.
     */
    sendMessage: (message: unknown) => unknown
}

interface RuntimeHostShape {
    runtime?: RuntimeLike
}

/**
 * Find a runtime binding without referencing the typed `chrome` / `browser`
 * globals (they aren't in TS lib for this project). Returns `undefined` when
 * the shim is running in the page world.
 *
 * ## Page-world discriminator
 *
 * Safari Web Extensions leak `browser.*` into the page world but NOT
 * `chrome.*`. If `chrome` is absent we are in the page world (on both Safari
 * and Chrome — neither browser exposes `chrome` to page-world JS), so we
 * return `undefined` immediately and let the caller fall back to the
 * `window.postMessage` trampoline. Without this early-out, Safari's leaked
 * `browser.runtime.sendMessage` would be mistaken for a real extension runtime,
 * causing the call to be silently rejected (no extension identity in the page
 * world) or to arrive at the background without `sender.tab.id`, which
 * `handleShimMessage` drops — producing an always-empty `read_console_messages`
 * buffer.
 */
function findRuntime(): RuntimeLike | undefined {
    const root = globalThis as Record<string, unknown>;
    // Page-world detector: `chrome` is present in extension contexts on both
    // Chrome and Safari, but absent in the page world on both. Safari leaks
    // `browser.*` into the page world, so we cannot use `browser` as the
    // discriminator — we must check `chrome` first. If `chrome` is missing,
    // treat ourselves as page world and skip the runtime path entirely, forcing
    // the postMessage trampoline.
    if(typeof root.chrome !== 'object' || root.chrome === null) {
        return undefined;
    }
    for(const key of ['browser', 'chrome'] as const) {
        const host = root[key];
        if(typeof host !== 'object' || host === null) {
            continue;
        }
        const runtime = (host as RuntimeHostShape).runtime;
        if(runtime !== undefined && typeof runtime.sendMessage === 'function') {
            return runtime;
        }
    }
    return undefined;
}

/**
 * Send a runtime message and silently swallow any rejection from the
 * returned promise. The `chrome.runtime.sendMessage` polyfill returns a
 * Promise; the raw `chrome` API returns undefined. Either way we don't await.
 */
function sendAndSwallow(runtime: RuntimeLike, payload: CapturedPayload): void {
    try {
        const result = runtime.sendMessage(payload);
        if(isPromiseLike(result)) {
            (result as Promise<unknown>).catch(swallowAsyncReject);
        }
    } catch{
        // Sync throw — swallow per docstring.
    }
}

/**
 * Swallow a runtime.sendMessage rejection. We don't have a logger inside the
 * shim (we're mid-override of `console.*`); the only sane response is to drop
 * the error. The handler takes the rejection so the catch is non-empty per the
 * `no-restricted-syntax` rule that bans `.catch(() => undefined)`.
 */
function swallowAsyncReject(err: unknown): void {
    // Intentional: shim must never break the page; rejected sendMessage is
    // typically "extension context invalidated" during an extension reload.
    // We do not have a logger inside the shim — `console.*` is currently being
    // overridden — so the only sane response is to drop the error. The `err`
    // parameter is read into a discard binding so the body is non-empty (per
    // the `no-empty` rule) without invoking the `void` operator (banned by
    // `sonarjs/void-use`) or rethrowing.

    const _swallow = err;
}

/**
 * Send a captured payload toward the background. Picks the runtime path when
 * available; otherwise posts to `window.postMessage` for the trampoline to
 * forward.
 *
 * Errors at the boundary are swallowed: the shim is a best-effort capture and
 * must never break page execution. We deliberately do not log here — the only
 * available logger would be `console.*`, which we are in the middle of
 * overriding.
 */
export function dispatchCaptured(channel: ShimChannel, entry: CapturedConsoleMessage | CapturedNetworkRequest): void {
    const payload: CapturedPayload = { kind: 'captured', channel, entry };

    const runtime = findRuntime();
    if(runtime !== undefined) {
        sendAndSwallow(runtime, payload);
        return;
    }

    // Page-world fallback.
    const win = (globalThis as { window?: { postMessage?: (msg: unknown, target: string) => void } }).window;
    if(win?.postMessage === undefined) {
        return;
    }
    const envelope: MarkerEnvelope = {
        [POSTMESSAGE_MARKER]: true,
        payload,
    };
    try {
        win.postMessage(envelope, '*');
    } catch{
        // Swallow.
    }
}

/**
 * Slice of the `MessageEvent` shape we read off `window.message` events. Typed
 * locally so we don't pull in the full DOM lib.
 */
interface MessageEventLike {
    source?: unknown
    origin?: unknown
    data?:   unknown
}

interface WindowLike {
    addEventListener:     (type: string, handler: (ev: MessageEventLike) => void) => void
    removeEventListener?: (type: string, handler: (ev: MessageEventLike) => void) => void
    location?:            { origin?: unknown }
}

/**
 * Install the content-script-world trampoline that turns marker-wrapped
 * `window.postMessage` payloads into `runtime.sendMessage` calls.
 *
 * Returns a teardown function (mostly for tests; in production the listener
 * lives for the content script's lifetime).
 */
export function installPostMessageTrampoline(
    win?: WindowLike
): () => void {
    const target = win ?? (globalThis as { window?: WindowLike }).window;
    if(target === undefined || typeof target.addEventListener !== 'function') {
        return noop;
    }
    const runtime = findRuntime();
    if(runtime === undefined) {
        // No runtime in this world either — nothing to forward to. The
        // background is the only valid receiver of the marker traffic, so we
        // skip silently rather than re-broadcasting.
        return noop;
    }
    // The expected `event.source` for a legitimate trampoline message is the
    // window object the trampoline runs in (the page-world script and the
    // content-script trampoline share the same `window`). Anything else —
    // including a postMessage from an iframe or a `MessagePort` — is an
    // attempt by page code to forge captured-payload entries. We snapshot the
    // expected origin once at install time for an extra cross-origin check
    // against iframes embedding a hostile parent.
    const expectedSource: unknown = target;
    const expectedOrigin: unknown = target.location?.origin;
    let removed = false;
    // Stable reference: we both `addEventListener` and `removeEventListener`
    // with the same function so the teardown actually unhooks the listener.
    // The `removed` flag is kept as a belt-and-braces no-op guard against
    // any in-flight event delivery that races teardown.
    const handler = (ev: MessageEventLike): void => {
        if(removed) {
            return;
        }
        // Source check: `event.source === window` (the same window the
        // trampoline lives in). A page that does
        // `window.postMessage({[POSTMESSAGE_MARKER]: true, payload}, '*')`
        // _will_ pass this check (it is the same window) — that's expected
        // and intentional, since that's exactly how our page-world shim
        // delivers captured traffic. The check rejects iframes / workers /
        // foreign windows that didn't allocate the message themselves.
        if(ev.source !== expectedSource) {
            return;
        }
        // Origin check: when we have a known origin, only accept messages
        // from the same origin. If `expectedOrigin` is unavailable (e.g.
        // unit-test stubs that don't model `location`), this guard becomes a
        // no-op — the source-equality check above is still load-bearing.
        if(typeof expectedOrigin === 'string'
          && typeof ev.origin === 'string'
          && ev.origin !== expectedOrigin) {
            return;
        }
        const data = ev.data;
        if(typeof data !== 'object' || data === null) {
            return;
        }
        const tagged = data as Record<string, unknown>;
        if(tagged[POSTMESSAGE_MARKER] !== true) {
            return;
        }
        const payload = tagged.payload;
        if(!isCapturedPayload(payload)) {
            return;
        }
        sendAndSwallow(runtime, payload);
    };
    target.addEventListener('message', handler);
    return () => {
        removed = true;
        // Actually detach from the underlying event target. In production
        // (the SW's content-script lifetime) this is largely cosmetic —
        // listeners get reaped when the world tears down — but in tests
        // that reinstall the trampoline repeatedly the unremoved listeners
        // accumulate and leak across cases.
        if(typeof target.removeEventListener === 'function') {
            target.removeEventListener('message', handler);
        }
    };
}

/**
 * Type guard for shim-captured payloads. Exported so the background's buffer
 * store can route inbound `runtime.onMessage` traffic through the same
 * predicate the trampoline uses — keeps the contract single-sourced.
 */
export function isCapturedPayload(value: unknown): value is CapturedPayload {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const p = value as Partial<CapturedPayload>;
    if(p.kind !== 'captured') {
        return false;
    }
    if(p.channel !== 'console' && p.channel !== 'network') {
        return false;
    }
    return typeof p.entry === 'object' && p.entry as unknown !== null;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return typeof value === 'object'
      && value !== null
      && typeof (value as { then?: unknown }).then === 'function';
}

function noop(): void {
    // Intentionally empty — used as a swallow handler for fire-and-forget
    // promises and as a fallback teardown when the runtime isn't available.
}
