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

/**
 * Marker embedded in the one-time setup message that transfers a
 * `MessagePort` from the content-script world to the page world.
 *
 * Why a separate marker? The setup message is the only broadcast we send on
 * `window.postMessage('*')` after M3. Every subsequent capture dispatch uses
 * the transferred port exclusively. Third-party `message` listeners (Stripe,
 * OAuth, WalletConnect, …) still see this one-time setup message, but it
 * carries no user data and arrives exactly once per content-script lifetime.
 */
export const PORT_SETUP_MARKER = '__claude-safari-connector-port__';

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

/**
 * What the content script sends the background when its page is hidden (a
 * trusted `pagehide`): the background then re-records the requests the
 * unloading cancelled (`BufferStore.markUnloadCancelled`). Only the content
 * script sends it, and the trampoline never relays it, so a page cannot.
 */
export interface PageHiddenNotice {
    kind: 'page-hidden'
}

const PAGE_HIDDEN_NOTICE: PageHiddenNotice = { kind: 'page-hidden' };

/** Type guard for {@link PageHiddenNotice}. */
export function isPageHiddenNotice(value: unknown): value is PageHiddenNotice {
    return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === PAGE_HIDDEN_NOTICE.kind;
}

/** Marker-wrapped postMessage envelope used by the page-world fallback. */
interface MarkerEnvelope {
    [POSTMESSAGE_MARKER]: true
    payload:              CapturedPayload
}

/**
 * One-time setup envelope sent from the content-script world to the page
 * world to transfer a `MessagePort`. After this single broadcast, all
 * subsequent capture traffic flows through the port exclusively.
 */
interface PortSetupEnvelope {
    [PORT_SETUP_MARKER]: true
}

/**
 * Page-world dedicated `MessagePort`, installed by
 * {@link installPageWorldPortReceiver}. When set, {@link dispatchCaptured}
 * uses it instead of `window.postMessage` — avoiding wakeups on every
 * third-party `message` listener (Stripe, OAuth, WalletConnect, etc.).
 *
 * Module-level so `dispatchCaptured` and `installPageWorldPortReceiver`
 * share the reference. Set once at page-world startup; never cleared in
 * production. Tests must call {@link _resetPageWorldPortForTest} in `afterEach`
 * to avoid cross-test contamination.
 */
let pageWorldPort: { postMessage: (msg: unknown) => void } | undefined;

/**
 * Reset the module-level `pageWorldPort` to `undefined`. **Only for use in
 * unit tests** — call this in `afterEach` to prevent cross-test contamination
 * of the page-world port state.
 *
 * @internal
 */
export function _resetPageWorldPortForTest(): void {
    pageWorldPort = undefined;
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
 *
 * Returns `false` only when the send threw synchronously. An asynchronous
 * rejection arrives after the caller has moved on, so it is swallowed here
 * and cannot be reported in-band.
 */
function sendAndSwallow(runtime: RuntimeLike, payload: CapturedPayload | PageHiddenNotice): boolean {
    try {
        const result = runtime.sendMessage(payload);
        if(isPromiseLike(result)) {
            (result as Promise<unknown>).catch(swallowAsyncReject);
        }
        return true;
    } catch{
        // Sync throw — swallowed, reported to the caller as not delivered.
        return false;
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
 * Send a captured payload toward the background. Picks the delivery path in
 * priority order:
 *
 *   1. **Content-script runtime** — when `chrome.runtime.sendMessage` is
 *      available, forward directly to the background.
 *   2. **Dedicated MessagePort** (M3) — when the page world received its port
 *      from the content-script via {@link installPageWorldPortReceiver}, post
 *      directly on that port. Only the content-script's `port2` listener sees
 *      the message; no third-party `window.message` listener wakes up.
 *   3. **window.postMessage broadcast** — last-resort fallback used before the
 *      port handshake completes (or if the browser doesn't support
 *      `MessageChannel`). Wakes every site listener; the trampoline in the
 *      content-script world forwards it to the background.
 *
 * Errors at the boundary are swallowed: the shim is a best-effort capture and
 * must never break page execution, so this function never throws. We
 * deliberately do not log here — the only available logger would be
 * `console.*`, which we are in the middle of overriding.
 *
 * Returns whether the payload was handed off: `false` when every synchronous
 * delivery step threw (e.g. a `DataCloneError` from `postMessage` on an entry
 * that cannot be structured-cloned) or no delivery path exists, so a caller
 * can retry with a smaller payload. `true` means the synchronous hand-off
 * succeeded; an asynchronous `runtime.sendMessage` rejection that happens
 * later is swallowed and cannot be reported back.
 */
export function dispatchCaptured(channel: ShimChannel, entry: CapturedConsoleMessage | CapturedNetworkRequest): boolean {
    const payload: CapturedPayload = { kind: 'captured', channel, entry };

    let runtime: RuntimeLike | undefined;
    try {
        runtime = findRuntime();
    } catch{
        // A hostile `chrome` global (throwing getter): no delivery path.
        return false;
    }
    if(runtime !== undefined) {
        return sendAndSwallow(runtime, payload);
    }

    // M3: use the dedicated port when available. Port messages only reach the
    // content-script's `port2.onmessage` listener — third-party `window.message`
    // handlers (Stripe, OAuth, WalletConnect, Disqus, Intercom, …) are not
    // woken up. Fall back to postMessage if the port hasn't been received yet
    // (race before the handshake message arrives) or isn't supported.
    if(pageWorldPort !== undefined) {
        try {
            pageWorldPort.postMessage(payload);
            return true;
        } catch{
            // Port may have been closed (e.g. extension reload), or the entry
            // is not cloneable.
            return false;
        }
    }

    // Page-world fallback: broadcast postMessage. The content-script trampoline
    // listens for POSTMESSAGE_MARKER and forwards to the background. Third-
    // party listeners will also wake and must filter our marker out.
    const win = (globalThis as { window?: { postMessage?: (msg: unknown, target: string) => void } }).window;
    if(win?.postMessage === undefined) {
        return false;
    }
    const envelope: MarkerEnvelope = {
        [POSTMESSAGE_MARKER]: true,
        payload,
    };
    try {
        win.postMessage(envelope, '*');
        return true;
    } catch{
        return false;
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
    ports?:  unknown
}

/** Minimal `MessagePort` shape we interact with. */
interface MessagePortLike {
    postMessage:      (msg: unknown) => void
    addEventListener: (type: 'message', handler: (ev: { data: unknown }) => void) => void
    close?:           () => void
    start?:           () => void
}

/** Minimal `MessageChannel` shape — only the two ports matter here. */
interface MessageChannelLike {
    port1: MessagePortLike
    port2: MessagePortLike
}

/** Slice of a `pagehide` event that {@link watchUnload} reads. */
interface PageTransitionEventLike {
    isTrusted?:  unknown
    eventPhase?: unknown
}

/** A listener on the window: `message` or `pagehide`. */
type WindowListener = (ev: MessageEventLike & PageTransitionEventLike) => void;

interface WindowLike {
    addEventListener:     (type: string, handler: WindowListener, capture?: boolean) => void
    removeEventListener?: (type: string, handler: WindowListener, capture?: boolean) => void
    postMessage?:         (msg: unknown, target: string, transfer?: unknown[]) => void
    location?:            { origin?: unknown }
    MessageChannel?:      new () => MessageChannelLike
}

/**
 * Install a one-time listener in the **page world** that receives the
 * `MessagePort` sent by the content-script trampoline. Once the port is
 * received, {@link dispatchCaptured} switches to posting on it rather than
 * broadcasting on `window.postMessage`.
 *
 * ## Why this exists (M3)
 *
 * `window.postMessage(envelope, '*')` wakes every site-side `message`
 * listener, including Stripe Elements, OAuth flows, WalletConnect, Disqus,
 * and Intercom. Each of these checks the marker and returns — but the wakeup
 * itself is the cost. A dedicated `MessagePort` delivers only to its paired
 * port; no broadcast occurs.
 *
 * ## Handshake protocol
 *
 * 1. Content world calls {@link installPostMessageTrampoline}, which creates a
 *    `MessageChannel` and posts `port1` to the page world via a one-time
 *    `window.postMessage` with `PORT_SETUP_MARKER`.
 * 2. Page world calls this function at startup. It installs a one-time
 *    `window.message` listener that watches for `PORT_SETUP_MARKER`, captures
 *    `port1`, stores it in {@link pageWorldPort}, and removes itself.
 * 3. All subsequent {@link dispatchCaptured} calls use `port1.postMessage()`
 *    instead of `window.postMessage()`.
 *
 * The `port1` transfer happens during page-world initialisation and is
 * invisible to the page (the `PORT_SETUP_MARKER` message carries no user
 * data). Any captures that race the handshake fall back to `window.postMessage`
 * normally — no entries are lost.
 *
 * ## Safari notes
 *
 * `MessageChannel` and port transfer via `postMessage` work in Safari 15+.
 * The function guards `MessageChannel` availability and falls back gracefully
 * if it is absent.
 *
 * Returns a teardown function (for tests).
 */
export function installPageWorldPortReceiver(
    win?: WindowLike
): () => void {
    const target = win ?? (globalThis as { window?: WindowLike }).window;
    if(target === undefined || typeof target.addEventListener !== 'function') {
        return noop;
    }

    let removed = false;
    const handler = (ev: MessageEventLike): void => {
        if(removed) {
            return;
        }
        const data = ev.data;
        if(typeof data !== 'object' || data === null) {
            return;
        }
        const tagged = data as Record<string, unknown>;
        if(tagged[PORT_SETUP_MARKER] !== true) {
            return;
        }
        // The port is delivered in `event.ports[0]`. It may be undefined if
        // the browser doesn't support port transfer or if the message was
        // forged — guard defensively.
        const ports = ev.ports;
        if(!Array.isArray(ports) || ports.length === 0) {
            return;
        }
        const port = ports[0] as MessagePortLike | undefined;
        if(port === undefined || typeof port.postMessage !== 'function') {
            return;
        }
        // Start the port so it can deliver queued messages (needed for some
        // browsers when using `onmessage` style; a no-op in others).
        port.start?.();
        pageWorldPort = port;
        // Tear down the setup listener: we only need the port once.
        removed = true;
        if(typeof target.removeEventListener === 'function') {
            target.removeEventListener('message', handler);
        }
    };
    target.addEventListener('message', handler);
    return () => {
        removed = true;
        if(typeof target.removeEventListener === 'function') {
            target.removeEventListener('message', handler);
        }
    };
}

/**
 * Install the content-script-world trampoline that forwards page-world
 * captured payloads to `runtime.sendMessage`.
 *
 * Two paths are established (M3):
 *
 *   1. **Dedicated MessagePort** — if `MessageChannel` is available, creates a
 *      channel, sends `port1` to the page world via a one-time setup broadcast,
 *      and listens on `port2` for captured payloads. Third-party `message`
 *      listeners are not woken for subsequent captures.
 *   2. **postMessage trampoline** — always installed as a fallback for captures
 *      that arrive before the port handshake or on environments without
 *      `MessageChannel`.
 *
 * It also watches the page being hidden ({@link watchUnload}), so that the
 * requests its unloading cancels are not recorded as failures.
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
    const unwatchUnload = watchUnload(target, runtime);

    // M3: if MessageChannel is available, create a channel and send port1 to
    // the page world. The page world's installPageWorldPortReceiver() will
    // receive it and use it for subsequent dispatches.
    let port2: MessagePortLike | undefined;
    let portTeardown: (() => void) | undefined;
    if(typeof target.MessageChannel === 'function') {
        try {
            const channel = new target.MessageChannel();
            port2 = channel.port2;
            // Listen on port2 for captured payloads from the page world.
            const port2Handler = (ev: { data: unknown }): void => {
                const payload = ev.data;
                if(!isCapturedPayload(payload)) {
                    return;
                }
                sendAndSwallow(runtime, payload);
            };
            port2.addEventListener('message', port2Handler);
            port2.start?.();
            // One-time broadcast to hand port1 to the page world. The page world
            // and content world share the same origin, so we use the known origin
            // for the target (same-origin restriction). If origin is unknown
            // (unit-test stubs), we use '/' which the browser interprets as same
            // origin; a foreign page cannot receive the port that way.
            const setupEnvelope: PortSetupEnvelope = { [PORT_SETUP_MARKER]: true };
            const origin = typeof target.location?.origin === 'string'
                ? target.location.origin
                : '/';
            target.postMessage?.(setupEnvelope, origin, [channel.port1]);
            portTeardown = () => {
                port2!.close?.();
            };
        } catch{
            // MessageChannel creation or port transfer failed — fall through to
            // the postMessage-only path.
            port2 = undefined;
            portTeardown = undefined;
        }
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
        portTeardown?.();
        unwatchUnload();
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

/** `Event.AT_TARGET`: the phase of a `pagehide` seen by a listener on the window. */
const AT_TARGET = 2;

/**
 * True for a `pagehide` the browser fired at the window: trusted (a page
 * script's synthetic event is not) and in the at-target phase. The browser
 * fires it at the window with the document as `target` (the HTML "legacy
 * target override"), so `target` is never the window; an event a listener on
 * the window sees from a descendant is in the capture or bubble phase
 * instead. Read in the content script's isolated world, where a page cannot
 * redefine `isTrusted` or wrap the listener.
 */
function firedAtWindow(ev: PageTransitionEventLike): boolean {
    return ev.isTrusted === true && ev.eventPhase === AT_TARGET;
}

/**
 * Tell the background when the page is hidden, so the requests its
 * unloading cancelled are not recorded as failures.
 *
 * Measured in Safari 27.2 (macOS 27.2) with a pending `fetch` and a pending
 * XHR, for `location.href`, a scripted link `click()`, a native click on the
 * link, and `tabs.update` (the `navigate` tool), same-site and cross-site:
 * the request fails FIRST (fetch rejects `TypeError: Load failed`, XHR fires
 * `error` with status 0), then, 1 to 26 ms later (1.5 s when the next page's
 * server was slow to answer), a trusted `pagehide` (`persisted: true`) and
 * `visibilitychange`; no `unload`. A same-site navigation fires a trusted
 * `beforeunload` about 1 ms before the failure; a cross-site one fires none.
 * So nothing in the page says "unloading" when the request fails, and its
 * entry has normally been relayed by the time `pagehide` fires.
 *
 * So on each trusted `pagehide` fired at the window ({@link firedAtWindow})
 * the content script sends the background a {@link PageHiddenNotice},
 * synchronously in the handler, and the background re-records the tab's
 * requests that ended like an unload cancel shortly before it
 * (`BufferStore.markUnloadCancelled`), including any whose entry arrives
 * after the notice. A page cannot wrap or forge this: the isolated world has
 * its own `addEventListener` and `isTrusted`. A window whose
 * `addEventListener` throws anyway is not watched. Returns the teardown.
 */
function watchUnload(target: WindowLike, runtime: RuntimeLike): () => void {
    const onHide: WindowListener = (ev) => {
        if(firedAtWindow(ev)) {
            sendAndSwallow(runtime, PAGE_HIDDEN_NOTICE);
        }
    };
    try {
        target.addEventListener('pagehide', onHide, true);
    } catch{
        return noop;
    }
    return () => {
        target.removeEventListener?.('pagehide', onHide, true);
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
