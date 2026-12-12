/**
 * Hand-rolled page-environment shim for unit tests that exercise content-
 * script-world / page-world code under Bun.
 *
 * Pulling jsdom for these tests adds tens of MB to the test runtime and
 * couples us to its quirks. The shim layer never touches the real DOM
 * tree — it only needs:
 *   - a `console`-shaped object,
 *   - a `window` with `addEventListener`/`postMessage`,
 *   - an optional `document` with `createElement`/`documentElement.appendChild`,
 *   - `XMLHttpRequest` and `fetch` slots we can swap out.
 *
 * `setupPageEnv()` returns a {@link PageEnv} with explicit handles to the
 * pieces tests usually want to inspect, and a `restore()` to reset
 * `globalThis` to its prior state. Always `try { … } finally { env.restore(); }`.
 */

import { ownerChecked } from './owner-checked';

/**
 * Stand-in for `runtime.sendMessage`'s reply callback. Returns `undefined`
 * synchronously so the runtime treats the listener as fully handled.
 * Hoisted to module scope to satisfy `unicorn/consistent-function-scoping`.
 */
function noopSendResponse(): undefined {
    return undefined;
}

interface MessageEventShape {
    data:   unknown
    source: unknown
    origin: string
    ports?: unknown[]
}

interface ListenerSet {
    add:    (handler: (ev: MessageEventShape) => void) => void
    remove: (handler: (ev: MessageEventShape) => void) => void
    emit:   (ev: MessageEventShape) => void
    size:   () => number
}

function makeListenerSet(): ListenerSet {
    const handlers = new Set<(ev: MessageEventShape) => void>();
    return {
        add:    h => handlers.add(h),
        remove: h => handlers.delete(h),
        emit:   (ev) => {
            for(const h of handlers) {
                h(ev);
            }
        },
        size: () => handlers.size,
    };
}

export interface FakeConsole {
    log:    (...args: unknown[]) => void
    info:   (...args: unknown[]) => void
    warn:   (...args: unknown[]) => void
    error:  (...args: unknown[]) => void
    debug:  (...args: unknown[]) => void
    trace:  (...args: unknown[]) => void
    /** Test introspection: every call recorded as `{ level, args }`. */
    _calls: { level: string, args: unknown[] }[]
}

export function makeFakeConsole(): FakeConsole {
    const calls: { level: string, args: unknown[] }[] = [];
    const make = (level: string) => (...args: unknown[]): void => {
        calls.push({ level, args });
    };
    return {
        log:    make('log'),
        info:   make('info'),
        warn:   make('warn'),
        error:  make('error'),
        debug:  make('debug'),
        trace:  make('trace'),
        _calls: calls,
    };
}

export interface FakeRuntime {
    sendMessage: (msg: unknown) => Promise<undefined>
    /** Test introspection: messages received via sendMessage. */
    _sent:       unknown[]
    /** Test introspection: handlers attached via onMessage.addListener. */
    onMessage:   {
        addListener: (cb: (msg: unknown, sender: unknown, sendResponse: (r?: unknown) => void) => boolean | void) => void
        _emit:       (msg: unknown, sender: unknown) => void
        _size:       () => number
    }
    /** Test introspection: getURL invocations. */
    getURL: (path: string) => string
}

export function makeFakeRuntime(): FakeRuntime {
    const sent: unknown[] = [];
    type ListenerFn = (msg: unknown, sender: unknown, sendResponse: (r?: unknown) => void) => boolean | void;
    const listeners = new Set<ListenerFn>();
    const runtime: Omit<FakeRuntime, 'getURL' | 'sendMessage'> = {
        _sent:     sent,
        onMessage: {
            addListener: (cb) => {
                listeners.add(cb);
            },
            _emit: (msg, sender) => {
                for(const cb of listeners) {
                    // eslint-disable-next-line n/callback-return -- the listener's return value (boolean | void) is part of the runtime contract; tests don't read it
                    cb(msg, sender, noopSendResponse);
                }
            },
            _size: () => listeners.size,
        },
    };
    // Safari's API methods throw / misbehave when called detached from `runtime`.
    return ownerChecked(runtime, {
        sendMessage: (msg: unknown): Promise<undefined> => {
            sent.push(msg);
            return Promise.resolve(undefined);
        },
        getURL: (path: string): string => `chrome-extension://test/${path}`,
    });
}

/**
 * Minimal fake `MessagePort` for testing M3 MessageChannel dispatch.
 * Uses `addEventListener('message', ...)` matching the production
 * `MessagePortLike` interface.
 */
export interface FakeMessagePort {
    postMessage:      (msg: unknown) => void
    addEventListener: (type: 'message', handler: (ev: { data: unknown }) => void) => void
    close:            () => void
    start:            () => void
    /** Test introspection: messages posted to this port. */
    _messages:        unknown[]
    /** Deliver a message to all attached listeners (simulates cross-port receive). */
    _deliver:         (data: unknown) => void
}

/**
 * Minimal fake `MessageChannel` for testing M3 MessageChannel dispatch.
 * port1 and port2 are wired: posting to port1 delivers to port2 listeners
 * and vice versa.
 */
export interface FakeMessageChannel {
    port1: FakeMessagePort
    port2: FakeMessagePort
}

export function makeFakeMessageChannel(): FakeMessageChannel {
    // Use shared listener sets so each port can deliver to the other's
    // handlers without a forward reference.
    const port1Listeners = new Set<(ev: { data: unknown }) => void>();
    const port2Listeners = new Set<(ev: { data: unknown }) => void>();
    const port1Messages: unknown[] = [];
    const port2Messages: unknown[] = [];

    function deliver(listeners: Set<(ev: { data: unknown }) => void>, data: unknown): void {
        for(const h of listeners) {
            h({ data });
        }
    }

    const port1: FakeMessagePort = {
        _messages: port1Messages,
        close(): void { /* no-op */ },
        start(): void { /* no-op */ },
        addEventListener(_type: 'message', handler: (ev: { data: unknown }) => void): void {
            port1Listeners.add(handler);
        },
        postMessage(msg: unknown): void {
            port1Messages.push(msg);
            // Posting on port1 delivers to port2's listeners.
            deliver(port2Listeners, msg);
        },
        _deliver(data: unknown): void {
            deliver(port1Listeners, data);
        },
    };

    const port2: FakeMessagePort = {
        _messages: port2Messages,
        close(): void { /* no-op */ },
        start(): void { /* no-op */ },
        addEventListener(_type: 'message', handler: (ev: { data: unknown }) => void): void {
            port2Listeners.add(handler);
        },
        postMessage(msg: unknown): void {
            port2Messages.push(msg);
            // Posting on port2 delivers to port1's listeners.
            deliver(port1Listeners, msg);
        },
        _deliver(data: unknown): void {
            deliver(port2Listeners, data);
        },
    };

    return { port1, port2 };
}

export interface FakeWindow {
    postMessage:           (data: unknown, target: string, transfer?: unknown[]) => void
    addEventListener:      (type: string, handler: (ev: MessageEventShape) => void) => void
    removeEventListener:   (type: string, handler: (ev: MessageEventShape) => void) => void
    /**
     * Test introspection: emit a synthetic `error` event (window.onerror lane).
     * `message` + best-effort `error` mirror the real `ErrorEvent` fields the
     * uncaught-exception capture reads.
     */
    _emitError:            (event: { message?: string, error?: unknown, filename?: string }) => void
    /**
     * Test introspection: emit a synthetic `unhandledrejection` event.
     * `reason` mirrors the real `PromiseRejectionEvent.reason`.
     */
    _emitRejection:        (event: { reason?: unknown }) => void
    /**
     * Test introspection: deliver a `pagehide` / `pageshow` to the window's
     * listeners. Defaults are what the browser fires (measured in Safari
     * 27.2): trusted, at-target phase (2); `isTrusted: false` is a page
     * script's synthetic event, `eventPhase: 1` one seen from a descendant.
     */
    _emitPageTransition:   (type: 'pagehide' | 'pageshow', event?: { isTrusted?: boolean, eventPhase?: number }) => void
    /** Test introspection: number of currently-attached `pagehide` and `pageshow` listeners. */
    _pageListenerCount:    () => number
    /**
     * Test introspection: emit a synthetic 'message' event.
     *
     * Defaults `source` to the window itself (matches a same-window
     * postMessage round-trip — the case the trampoline accepts) and
     * `origin` to `https://example.test`. Pass overrides via the second
     * argument to drive the source/origin guards directly.
     */
    _emitMessage:          (data: unknown, override?: { source?: unknown, origin?: string, ports?: unknown[] }) => void
    /** Test introspection: messages posted via postMessage. */
    _posted:               { data: unknown, target: string, transfer?: unknown[] }[]
    /** Test introspection: number of currently-attached 'message' listeners. */
    _messageListenerCount: () => number
    /**
     * Mirror the production `window.location.origin` field the trampoline
     * snapshots at install time. Override before installing to drive the
     * origin-guard tests.
     */
    location:              { origin: string }
    /** Optional: fake MessageChannel constructor for M3 tests. */
    MessageChannel?:       new () => FakeMessageChannel
}

export function makeFakeWindow(): FakeWindow {
    const messageListeners = makeListenerSet();
    // Generic event listeners for the error / unhandledrejection lanes the
    // uncaught-exception capture registers. Typed loosely (the handlers receive
    // synthetic ErrorEvent / PromiseRejectionEvent-shaped objects).
    const errorListeners = new Set<(ev: unknown) => void>();
    const rejectionListeners = new Set<(ev: unknown) => void>();
    const pageTransitionListeners = new Map<string, Set<(ev: unknown) => void>>([['pagehide', new Set()], ['pageshow', new Set()]]);
    const posted: { data: unknown, target: string, transfer?: unknown[] }[] = [];
    const win: FakeWindow = {
        postMessage: (data, target, transfer?) => {
            posted.push({ data, target, transfer });
            // If transferring ports, also emit a message event so listeners
            // (like installPageWorldPortReceiver) see it with `ports` attached.
            if(transfer !== undefined && transfer.length > 0) {
                messageListeners.emit({
                    data,
                    source: win,
                    origin: win.location.origin,
                    ports:  transfer,
                });
            }
        },
        addEventListener: (type, handler) => {
            switch(type) {
                case 'message': {
                    messageListeners.add(handler);

                    break;
                }
                case 'error': {
                    errorListeners.add(handler as (ev: unknown) => void);

                    break;
                }
                case 'unhandledrejection': {
                    rejectionListeners.add(handler as (ev: unknown) => void);

                    break;
                }
                default: {
                    pageTransitionListeners.get(type)?.add(handler as (ev: unknown) => void);
                }
            }
        },
        removeEventListener: (type, handler) => {
            switch(type) {
                case 'message': {
                    messageListeners.remove(handler);

                    break;
                }
                case 'error': {
                    errorListeners.delete(handler as (ev: unknown) => void);

                    break;
                }
                case 'unhandledrejection': {
                    rejectionListeners.delete(handler as (ev: unknown) => void);

                    break;
                }
                default: {
                    pageTransitionListeners.get(type)?.delete(handler as (ev: unknown) => void);
                }
            }
        },
        _emitError: (event) => {
            for(const h of errorListeners) {
                h(event);
            }
        },
        _emitRejection: (event) => {
            for(const h of rejectionListeners) {
                h(event);
            }
        },
        _emitPageTransition: (type, event) => {
            const ev = { type, isTrusted: event?.isTrusted ?? true, eventPhase: event?.eventPhase ?? 2 };
            for(const h of pageTransitionListeners.get(type) ?? []) {
                h(ev);
            }
        },
        _emitMessage: (data, override) => {
            messageListeners.emit({
                data,
                source: override?.source === undefined ? win : override.source,
                origin: override?.origin ?? win.location.origin,
                ports:  override?.ports,
            });
        },
        _posted:               posted,
        _messageListenerCount: () => messageListeners.size(),
        _pageListenerCount:    () => [...pageTransitionListeners.values()].reduce((sum, set) => sum + set.size, 0),
        location:              { origin: 'https://example.test' },
    };
    return win;
}

/** Minimal shape of a Trusted Types TrustedScript (for test stubs). */
export interface FakeTrustedScript {
    readonly _trustedScript: true
    toString(): string
}

export interface FakeScriptElement {
    /** Accepts plain strings or fake TrustedScript objects. */
    textContent:  string | FakeTrustedScript | null
    src:          string | null
    setAttribute: (name: string, value: string) => void
    remove:       () => void
}

/** Minimal CSP violation event shape passed to `securitypolicyviolation` listeners. */
export interface FakeCspViolationEvent {
    violatedDirective: string
}

type CspViolationListener = (ev: FakeCspViolationEvent) => void;

export interface FakeDocument {
    createElement:       (tag: string) => FakeScriptElement
    documentElement:     { append: (el: FakeScriptElement) => void }
    /** Test introspection: every script element ever appended. */
    _scripts:            FakeScriptElement[]
    addEventListener:    (type: string, handler: CspViolationListener, options?: { capture?: boolean }) => void
    removeEventListener: (type: string, handler: CspViolationListener, options?: { capture?: boolean }) => void
    /** Test introspection: emit a synthetic `securitypolicyviolation` event. */
    _emitCspViolation:   (event: FakeCspViolationEvent) => void
    /** Test introspection: current number of attached `securitypolicyviolation` listeners. */
    _cspListenerCount:   () => number
}

export function makeFakeDocument(): FakeDocument {
    const scripts: FakeScriptElement[] = [];
    const cspListeners = new Set<CspViolationListener>();
    return {
        createElement: () => {
            const el: FakeScriptElement = {
                textContent: null,
                src:         null,
                setAttribute(name, value) {
                    if(name === 'src') {
                        el.src = value;
                    }
                },
                remove() {
                    // no-op
                },
            };
            return el;
        },
        documentElement: {
            append(el) {
                scripts.push(el);
            },
        },
        _scripts: scripts,
        addEventListener(type, handler) {
            if(type === 'securitypolicyviolation') {
                cspListeners.add(handler);
            }
        },
        removeEventListener(type, handler) {
            if(type === 'securitypolicyviolation') {
                cspListeners.delete(handler);
            }
        },
        _emitCspViolation(event) {
            for(const h of cspListeners) {
                h(event);
            }
        },
        _cspListenerCount: () => cspListeners.size,
    };
}

export interface PageEnv {
    console:  FakeConsole
    window:   FakeWindow
    document: FakeDocument
    runtime:  FakeRuntime | undefined
    /** Restore globalThis to its pre-`setupPageEnv` state. */
    restore:  () => void
}

export interface SetupPageEnvOptions {
    /** Install a `chrome.runtime` mock (the trampoline target). Default: false. */
    withRuntime?:        boolean
    /**
     * Install a `browser.runtime` mock **without** a `chrome` global,
     * simulating the Safari page-world leak. Default: false.
     *
     * When set, `chrome` is explicitly absent on `globalThis` and
     * `browser.runtime` carries a `FakeRuntime`. Use this to exercise the
     * page-world discriminator in `findRuntime()`.
     */
    withBrowserOnly?:    boolean
    /** Skip installing `document`. Useful for exercising headless code paths. */
    withoutDocument?:    boolean
    /** Skip installing `window`. */
    withoutWindow?:      boolean
    /**
     * Install a `MessageChannel` constructor on the fake window for M3 tests.
     * The constructor creates a `FakeMessageChannel` whose ports are wired:
     * posting to port1 delivers to port2 listeners and vice versa.
     */
    withMessageChannel?: boolean
}

/**
 * Install fake `console` / `window` / `document` (and optionally `chrome`)
 * on `globalThis`. Returns a {@link PageEnv} with handles to each fake plus
 * a `restore()` that reverts `globalThis` to its prior state.
 */
export function setupPageEnv(options: SetupPageEnvOptions = {}): PageEnv {
    const root = globalThis as Record<string, unknown>;
    const original: Record<string, { had: boolean, value: unknown }> = {};
    const remember = (key: string): void => {
        original[key] = {
            had:   Object.hasOwn(root, key),
            value: root[key],
        };
    };

    remember('console');
    const fakeConsole = makeFakeConsole();
    root.console = fakeConsole;

    let fakeWindow: FakeWindow = makeFakeWindow();
    if(options.withoutWindow === true) {
        fakeWindow = makeFakeWindow();
    } else {
        remember('window');
        root.window = fakeWindow;
    }

    if(options.withMessageChannel === true) {
        fakeWindow.MessageChannel = makeFakeMessageChannel as unknown as new () => FakeMessageChannel;
    }

    let fakeDocument: FakeDocument = makeFakeDocument();
    if(options.withoutDocument === true) {
        fakeDocument = makeFakeDocument();
    } else {
        remember('document');
        root.document = fakeDocument;
    }

    let fakeRuntime: FakeRuntime | undefined;
    if(options.withRuntime === true) {
        remember('chrome');
        fakeRuntime = makeFakeRuntime();
        root.chrome = { runtime: fakeRuntime };
    } else if(options.withBrowserOnly === true) {
        // Simulate the Safari page-world leak: `browser.runtime` is present but
        // `chrome` is absent. `findRuntime()` must treat this as page world.
        remember('browser');
        remember('chrome');
        fakeRuntime = makeFakeRuntime();
        root.browser = { runtime: fakeRuntime };
        delete root.chrome;
    }

    const restore = (): void => {
        for(const [key, snap] of Object.entries(original)) {
            if(snap.had) {
                root[key] = snap.value;
            } else {
                delete root[key];
            }
        }
    };

    return {
        console:  fakeConsole,
        window:   fakeWindow,
        document: fakeDocument,
        runtime:  fakeRuntime,
        restore,
    };
}
