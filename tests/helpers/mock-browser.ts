/**
 * Test-only mock for the slice of `browser.*` the bridge layer touches.
 *
 * The production bridge takes a `connectNative` factory by injection, so tests
 * never need to monkey-patch `globalThis.browser`. Instead they grab a
 * {@link MockBrowser} from {@link createMockBrowser}, pass its `connectNative`
 * to whatever they're testing, then drive inbound traffic through
 * `_emitMessage` and `_emitDisconnect`.
 *
 * The mock intentionally exposes the same `addListener` / `removeListener`
 * shape the polyfill does — same as `Events.Event<T>` — so swapping in a real
 * `runtime.connectNative` requires no test refactor.
 */

import { ackFor, dispatchMessagesFor, envelopesFrom, isFragment } from './fragments';
import type { Envelope } from '@/shared';

export interface MockListenerSet<T> {
    addListener(callback: T): void
    removeListener(callback: T): void
    /** Test-only: number of currently registered listeners. */
    _size(): number
    /** Test-only: invoke each listener with the given args. */
    _emit(...args: unknown[]): void
}

export function makeListenerSet<T extends (...args: never[]) => unknown>(): MockListenerSet<T> {
    type AnyListener = (...a: unknown[]) => unknown;
    const listeners = new Set<T>();
    return {
        addListener(callback) {
            listeners.add(callback);
        },
        removeListener(callback) {
            listeners.delete(callback);
        },
        _size: () => listeners.size,
        _emit(...args) {
            for(const cb of listeners) {
                (cb as unknown as AnyListener)(...args);
            }
        },
    };
}

export interface MockPort {
    readonly applicationName: string
    /** Outgoing payloads, in send order. */
    readonly sentMessages:    unknown[]
    onMessage:                MockListenerSet<(message: unknown) => void>
    onDisconnect:             MockListenerSet<(port: MockPort) => void>
    postMessage(message: unknown): void
    disconnect(): void
    /** Test-only: simulate native delivering a message. */
    _emitMessage(env: unknown): void
    /** Test-only: simulate native (or Safari) dropping the connection. */
    _emitDisconnect(): void
    /**
     * Test-only: deliver an envelope the way the app does (hop 1): as
     * fragments, each wrapped `{ name, userInfo }`.
     */
    _deliverEnvelope(env: Envelope, sliceBytes?: number): void
    /** Test-only: the envelopes reassembled from the fragments posted so far. */
    sentEnvelopes(): Envelope[]
    /** True after `disconnect()` or a simulated drop. */
    readonly disconnected:    boolean
}

export interface MockBrowserOptions {
    /**
     * Ack each posted fragment synchronously the way the appex does (default
     * `true`). `false` leaves acking to the test (`_emitMessage(ackFor(…))`).
     */
    autoAck?: boolean
}

export interface MockBrowser {
    /** All ports created via `connectNative`, in creation order. */
    readonly ports: MockPort[]
    /** Drop-in for `browser.runtime.connectNative`. */
    connectNative(applicationName: string): MockPort
    /** Convenience accessor for the most recently created port. */
    latestPort(): MockPort
}

/**
 * The rejection a call for a tab that does not exist produces in these mocks.
 * Safari-style on purpose: Safari words it differently from Chrome's "No tab
 * with id: N", so nothing may rely on matching that text. Tests assert
 * `tab_not_found` through the shared existence probe, never through this
 * message.
 */
export function missingTabError(tabId: number): Error {
    return new Error(`Extension does not have access to tab ${tabId.toString()}`);
}

/**
 * Tab record used by the mock `browser.tabs.*` API. Mirrors the upstream
 * `Tabs.Tab` shape loosely enough for handler tests.
 */
export interface MockTabRecord {
    id:       number
    windowId: number
    index:    number
    url:      string
    title:    string
    active:   boolean
    /** `tabs.Tab.status`; absent for a tab whose status the test does not care about. */
    status?:  'loading' | 'complete'
}

/**
 * Configuration for a {@link MockBrowserApi}. Tests pre-seed tabs and the
 * canned responses they want each API call to emit.
 */
export interface MockBrowserApiOptions {
    tabs?:               MockTabRecord[]
    /**
     * `true`: `tabs.get` answers a tab id that is not in `tabs` with a loaded
     * page at {@link PAGE_TAB_URL} instead of rejecting (the tab is not added
     * to `tabs`, so `query` and `remove` do not see it). For tests of calls
     * that probe the tab before injecting (`read_page`, `find`) and do not
     * care which tab it is; the default `false` keeps an unknown tab missing.
     */
    pageForUnknownTabs?: boolean
    /**
     * Optional stub for `scripting.executeScript`. If undefined, executeScript
     * returns `[{ result: undefined }]` and tests can introspect via
     * {@link MockBrowserApi.executeScriptCalls}.
     */
    executeScriptStub?:  (details: ExecuteScriptDetailsLike) => unknown
    /**
     * What `tabs.update` / `goBack` / `goForward` report through
     * `tabs.onUpdated` for the tab, synchronously inside the call. Defaults
     * to a normal load: `{ status: 'loading', url }` then
     * `{ status: 'complete' }`. `[]` models a navigation that starts no load.
     */
    navigationEvents?:   (url: string | undefined) => MockTabChangeInfo[]
}

/** A `tabs.onUpdated` change record emitted by the mock. */
export interface MockTabChangeInfo {
    status?: string
    url?:    string
}

/** The load a real navigation reports: `loading` with the new URL, then `complete`. */
export function normalLoadEvents(url: string | undefined): MockTabChangeInfo[] {
    return [url === undefined ? { status: 'loading' } : { status: 'loading', url }, { status: 'complete' }];
}

export interface ExecuteScriptDetailsLike {
    target: { tabId: number, allFrames?: boolean }
    func:   (...args: never[]) => unknown
    args:   unknown[]
    world?: 'MAIN' | 'ISOLATED'
}

/**
 * Mock surface mirroring the slice of `browser.{tabs,windows,scripting}` the
 * P6 handlers consume. Tests pass this directly to `buildXxxHandler(...)` and
 * inspect the recorded calls afterwards.
 */
export interface MockBrowserApi {
    tabs: {
        update:    (tabId: number, props: { url: string }) => Promise<{ id: number, url: string }>
        goForward: (tabId: number) => Promise<void>
        goBack:    (tabId: number) => Promise<void>
        get:       (tabId: number) => Promise<MockTabRecord>
        query:     (queryInfo: Record<string, unknown>) => Promise<MockTabRecord[]>
        create:    (props: Record<string, unknown>) => Promise<MockTabRecord>
        remove:    (tabId: number) => Promise<void>
        onUpdated: MockListenerSet<(tabId: number, changeInfo: MockTabChangeInfo) => void>
        onRemoved: MockListenerSet<(tabId: number) => void>
    }
    windows: {
        update: (windowId: number, props: { width: number, height: number }) => Promise<{ id: number, width: number, height: number }>
        create: (props: Record<string, unknown>) => Promise<{ id: number, tabs: MockTabRecord[] }>
    }
    scripting: {
        executeScript: <T, A extends unknown[]>(details: {
            target: { tabId: number, allFrames?: boolean }
            func:   (...args: A) => T
            args:   A
            world?: 'MAIN' | 'ISOLATED'
        }) => Promise<{ result?: T, error?: unknown }[]>
    }
    /** Test introspection: every recorded call. */
    readonly calls: {
        update:        { tabId: number, props: { url: string } }[]
        goForward:     number[]
        goBack:        number[]
        get:           number[]
        query:         Record<string, unknown>[]
        create:        Record<string, unknown>[]
        remove:        number[]
        windowsUpdate: { windowId: number, props: { width: number, height: number } }[]
        windowsCreate: Record<string, unknown>[]
        executeScript: ExecuteScriptDetailsLike[]
    }
    /** Mutate the internal tabs list (e.g. simulate close). */
    _setTabs(tabs: MockTabRecord[]): void
}

/** The URL of the page `pageForUnknownTabs` gives every tab id the mock does not hold. */
export const PAGE_TAB_URL = 'https://example.test/';

/**
 * {@link createMockBrowserApi} where every tab id the test does not seed has a
 * loaded page (`pageForUnknownTabs`): for tests of calls that probe the tab
 * before injecting. A test of a missing tab passes `pageForUnknownTabs: false`.
 */
export function createPageBrowserApi(options: MockBrowserApiOptions = {}): MockBrowserApi {
    return createMockBrowserApi({ pageForUnknownTabs: true, ...options });
}

export function createMockBrowserApi(options: MockBrowserApiOptions = {}): MockBrowserApi {
    let tabsList: MockTabRecord[] = [...(options.tabs ?? [])];
    let nextTabId = 1;
    for(const t of tabsList) {
        if(t.id >= nextTabId) {
            nextTabId = t.id + 1;
        }
    }
    const calls: MockBrowserApi['calls'] = {
        update:        [],
        goForward:     [],
        goBack:        [],
        get:           [],
        query:         [],
        create:        [],
        remove:        [],
        windowsUpdate: [],
        windowsCreate: [],
        executeScript: [],
    };
    let nextWindowId = 1;
    for(const t of tabsList) {
        if(t.windowId >= nextWindowId) {
            nextWindowId = t.windowId + 1;
        }
    }

    function findTab(tabId: number): MockTabRecord | undefined {
        return tabsList.find(t => t.id === tabId);
    }

    const onUpdated = makeListenerSet<(tabId: number, changeInfo: MockTabChangeInfo) => void>();
    const onRemoved = makeListenerSet<(tabId: number) => void>();
    const navigationEvents = options.navigationEvents ?? normalLoadEvents;
    function reportLoad(tabId: number, url: string | undefined): void {
        for(const changeInfo of navigationEvents(url)) {
            onUpdated._emit(tabId, changeInfo);
        }
    }

    return {
        tabs: {
            update(tabId, props) {
                calls.update.push({ tabId, props });
                const tab = findTab(tabId);
                if(tab === undefined) {
                    return Promise.reject(missingTabError(tabId));
                }
                tab.url = props.url;
                reportLoad(tabId, props.url);
                return Promise.resolve({ id: tab.id, url: tab.url });
            },
            goForward(tabId) {
                calls.goForward.push(tabId);
                if(findTab(tabId) === undefined) {
                    return Promise.reject(missingTabError(tabId));
                }
                reportLoad(tabId, undefined);
                return Promise.resolve();
            },
            goBack(tabId) {
                calls.goBack.push(tabId);
                if(findTab(tabId) === undefined) {
                    return Promise.reject(missingTabError(tabId));
                }
                reportLoad(tabId, undefined);
                return Promise.resolve();
            },
            onUpdated,
            onRemoved,
            get(tabId) {
                calls.get.push(tabId);
                const tab = findTab(tabId);
                if(tab === undefined) {
                    return options.pageForUnknownTabs === true
                        ? Promise.resolve({ id: tabId, windowId: 1, index: 0, url: PAGE_TAB_URL, title: '', active: true, status: 'complete' })
                        : Promise.reject(missingTabError(tabId));
                }
                return Promise.resolve(tab);
            },
            query(queryInfo) {
                calls.query.push(queryInfo);
                return Promise.resolve([...tabsList]);
            },
            create(props) {
                calls.create.push(props);
                const created: MockTabRecord = {
                    id:       nextTabId,
                    windowId: 1,
                    index:    tabsList.length,
                    url:      typeof props.url === 'string' ? props.url : 'about:blank',
                    title:    '',
                    active:   true,
                };
                nextTabId += 1;
                tabsList.push(created);
                return Promise.resolve(created);
            },
            remove(tabId) {
                calls.remove.push(tabId);
                const idx = tabsList.findIndex(t => t.id === tabId);
                if(idx === -1) {
                    return Promise.reject(missingTabError(tabId));
                }
                tabsList.splice(idx, 1);
                return Promise.resolve();
            },
        },
        windows: {
            update(windowId, props) {
                calls.windowsUpdate.push({ windowId, props });
                return Promise.resolve({ id: windowId, width: props.width, height: props.height });
            },
            create(props) {
                calls.windowsCreate.push(props);
                const windowId = nextWindowId;
                nextWindowId += 1;
                const created: MockTabRecord = {
                    id:     nextTabId,
                    windowId,
                    index:  0,
                    url:    typeof props.url === 'string' ? props.url : 'about:blank',
                    title:  '',
                    active: true,
                };
                nextTabId += 1;
                tabsList.push(created);
                return Promise.resolve({ id: windowId, tabs: [created] });
            },
        },
        scripting: {
            executeScript<T, A extends unknown[]>(details: {
                target: { tabId: number, allFrames?: boolean }
                func:   (...args: A) => T
                args:   A
                world?: 'MAIN' | 'ISOLATED'
            }): Promise<{ result?: T, error?: unknown }[]> {
                // boundary cast: ExecuteScriptDetailsLike erases the per-call generics so the recorder stores a uniform shape; widening through unknown is the only way to do that without polluting the public API
                const erased = details as unknown as ExecuteScriptDetailsLike;
                calls.executeScript.push(erased);
                if(options.executeScriptStub !== undefined) {
                    const stubResult = options.executeScriptStub(erased);
                    // boundary cast: test stubs return values shaped like the per-call generic; we trust the test setup since the production type carries the generics back through
                    return (stubResult instanceof Promise ? stubResult : Promise.resolve(stubResult)) as Promise<{ result?: T, error?: unknown }[]>;
                }
                return Promise.resolve([{ result: undefined }]);
            },
        },
        calls,
        _setTabs(tabs) {
            tabsList = [...tabs];
        },
    };
}

// ─────────────────────────── Alarms mock ─────────────────────────────────────

/**
 * Represents a pending alarm entry in the mock.
 */
export interface MockAlarmEntry {
    name:             string
    /** Absolute fire time (ms) relative to the fake `now` at creation. */
    scheduledTime:    number
    /** If set, the alarm repeats every `periodInMinutes` minutes. */
    periodInMinutes?: number
}

/**
 * Minimal `browser.alarms` surface consumed by `installBridgeAlarms`.
 * Mirrors the real shape closely enough for injection; tests can also
 * use this interface when providing the alarms API to handlers.
 */
export interface AlarmsApi {
    create(name: string, info: { delayInMinutes?: number, periodInMinutes?: number }): void
    clear(name: string): Promise<boolean>
    clearAll(): Promise<boolean>
    getAll(): Promise<MockAlarmEntry[]>
    onAlarm: {
        addListener(callback: (alarm: { name: string }) => void): void
        removeListener(callback: (alarm: { name: string }) => void): void
    }
}

/**
 * Testable extension of {@link AlarmsApi} with helper methods for
 * triggering alarms and inspecting the pending queue.
 */
export interface MockAlarmsApi extends AlarmsApi {
    /** Test-only: fire the named alarm immediately (calls all listeners). */
    _fire(name: string): void
    /** Test-only: snapshot of all currently pending alarms. */
    _pending(): readonly MockAlarmEntry[]
}

export interface CreateMockAlarmsOptions {
    /** Clock function; defaults to `Date.now`. Tests should pass a deterministic one. */
    now?: () => number
}

/**
 * Build a fresh {@link MockAlarmsApi}. Mirror the `createMockBrowser`
 * pattern: call once per test so state never bleeds between cases.
 */
export function createMockAlarms(options: CreateMockAlarmsOptions = {}): MockAlarmsApi {
    const now = options.now ?? ((): number => Date.now());
    const pending = new Map<string, MockAlarmEntry>();
    const onAlarm = makeListenerSet<(alarm: { name: string }) => void>();

    return {
        create(name, info) {
            const delayMs = ((info.delayInMinutes ?? 0) * 60_000);
            const entry: MockAlarmEntry = {
                name,
                scheduledTime:   now() + delayMs,
                periodInMinutes: info.periodInMinutes,
            };
            pending.set(name, entry);
        },
        clear(name) {
            const had = pending.has(name);
            pending.delete(name);
            return Promise.resolve(had);
        },
        clearAll() {
            pending.clear();
            return Promise.resolve(true);
        },
        getAll() {
            return Promise.resolve([...pending.values()]);
        },
        onAlarm: {
            addListener(callback) {
                onAlarm.addListener(callback);
            },
            removeListener(callback) {
                onAlarm.removeListener(callback);
            },
        },
        _fire(name) {
            onAlarm._emit({ name });
        },
        _pending() {
            return [...pending.values()];
        },
    };
}

// ─────────────────────────── MockStorageLocal ────────────────────────────────

/**
 * Testable mock for `browser.storage.local` / `chrome.storage.local`.
 * Implements the {@link StorageLocalLike} shape used by {@link BackgroundStorage}.
 */
export interface MockStorageLocal {
    get(keys: string | string[]): Promise<Record<string, unknown>>
    set(items: Record<string, unknown>): Promise<void>
    remove(keys: string | string[]): Promise<void>
    clear(): Promise<void>
    /** Test-only: dump the full in-memory store. */
    _dump(): Record<string, unknown>
    /**
     * Test-only: simulate a quota limit. Any `set` call whose total stored
     * bytes (JSON) would exceed `n` throws a QuotaExceededError.
     * Pass `Infinity` (the default) to disable.
     */
    _setQuotaBytes(n: number): void
    /**
     * Test-only: make the next `set` call throw the given error.
     * Cleared after one use.
     */
    _failNextSet(err: Error): void
}

/**
 * Build a fresh {@link MockStorageLocal}. Optionally pre-seed with data.
 */
export function createMockStorageLocal(initial?: Record<string, unknown>): MockStorageLocal {
    let store: Record<string, unknown> = { ...initial };
    let quotaBytes = Infinity;
    let nextSetError: Error | undefined;

    function checkQuota(incoming: Record<string, unknown>): void {
        if(quotaBytes === Infinity) {
            return;
        }
        const merged = { ...store, ...incoming };
        const size = JSON.stringify(merged).length;
        if(size > quotaBytes) {
            const err = new Error(`QUOTA_BYTES exceeded: ${size.toString()} > ${quotaBytes.toString()}`);
            err.name = 'QuotaExceededError';
            throw err;
        }
    }

    return {
        get(keys) {
            const keyList = typeof keys === 'string' ? [keys] : keys;
            const result: Record<string, unknown> = {};
            for(const k of keyList) {
                if(Object.hasOwn(store, k)) {
                    result[k] = store[k];
                }
            }
            return Promise.resolve(result);
        },
        set(items) {
            if(nextSetError !== undefined) {
                const err = nextSetError;
                nextSetError = undefined;
                return Promise.reject(err);
            }
            checkQuota(items);
            store = { ...store, ...items };
            return Promise.resolve();
        },
        remove(keys) {
            const keyList = typeof keys === 'string' ? [keys] : keys;
            for(const k of keyList) {
                delete store[k];
            }
            return Promise.resolve();
        },
        clear() {
            store = {};
            return Promise.resolve();
        },
        _dump() {
            return { ...store };
        },
        _setQuotaBytes(n) {
            quotaBytes = n;
        },
        _failNextSet(err) {
            nextSetError = err;
        },
    };
}

// ─────────────────────────── MockBrowser ─────────────────────────────────────

/**
 * Build a fresh {@link MockBrowser}. Call once per test so state never bleeds.
 */
export function createMockBrowser(options: MockBrowserOptions = {}): MockBrowser {
    const autoAck = options.autoAck ?? true;
    const ports: MockPort[] = [];

    const connectNative = (applicationName: string): MockPort => {
        const onMessage = makeListenerSet<(message: unknown) => void>();
        const onDisconnect = makeListenerSet<(port: MockPort) => void>();
        const sentMessages: unknown[] = [];
        let disconnected = false;

        const port: MockPort = {
            applicationName,
            sentMessages,
            onMessage,
            onDisconnect,
            postMessage(message) {
                if(disconnected) {
                    return;
                }
                sentMessages.push(message);
                if(autoAck && isFragment(message)) {
                    onMessage._emit(ackFor(message));
                }
            },
            disconnect() {
                if(disconnected) {
                    return;
                }
                disconnected = true;
                onDisconnect._emit(port);
            },
            _emitMessage(env) {
                if(disconnected) {
                    return;
                }
                onMessage._emit(env);
            },
            _emitDisconnect() {
                if(disconnected) {
                    return;
                }
                disconnected = true;
                onDisconnect._emit(port);
            },
            _deliverEnvelope(env, sliceBytes) {
                for(const message of dispatchMessagesFor(env, sliceBytes)) {
                    port._emitMessage(message);
                }
            },
            sentEnvelopes() {
                return envelopesFrom(sentMessages);
            },
            get disconnected() {
                return disconnected;
            },
        };

        ports.push(port);
        return port;
    };

    return {
        ports,
        connectNative,
        latestPort() {
            if(ports.length === 0) {
                throw new RangeError('createMockBrowser: no ports have been created yet');
            }
            return ports[ports.length - 1]!; // length checked above
        },
    };
}
