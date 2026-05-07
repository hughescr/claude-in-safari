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

export interface MockListenerSet<T> {
    addListener(callback: T): void
    removeListener(callback: T): void
    /** Test-only: number of currently registered listeners. */
    _size(): number
    /** Test-only: invoke each listener with the given args. */
    _emit(...args: unknown[]): void
}

function makeListenerSet<T extends (...args: never[]) => unknown>(): MockListenerSet<T> {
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
    /** True after `disconnect()` or a simulated drop. */
    readonly disconnected:    boolean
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
}

/**
 * Configuration for a {@link MockBrowserApi}. Tests pre-seed tabs and the
 * canned responses they want each API call to emit.
 */
export interface MockBrowserApiOptions {
    tabs?:              MockTabRecord[]
    /**
     * Optional stub for `scripting.executeScript`. If undefined, executeScript
     * returns `[{ result: undefined }]` and tests can introspect via
     * {@link MockBrowserApi.executeScriptCalls}.
     */
    executeScriptStub?: (details: ExecuteScriptDetailsLike) => unknown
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
    }
    windows: {
        update: (windowId: number, props: { width: number, height: number }) => Promise<{ id: number, width: number, height: number }>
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
        executeScript: ExecuteScriptDetailsLike[]
    }
    /** Mutate the internal tabs list (e.g. simulate close). */
    _setTabs(tabs: MockTabRecord[]): void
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
        executeScript: [],
    };

    function findTab(tabId: number): MockTabRecord | undefined {
        return tabsList.find(t => t.id === tabId);
    }

    return {
        tabs: {
            update(tabId, props) {
                calls.update.push({ tabId, props });
                const tab = findTab(tabId);
                if(tab === undefined) {
                    return Promise.reject(new Error(`No tab with id: ${tabId.toString()}`));
                }
                tab.url = props.url;
                return Promise.resolve({ id: tab.id, url: tab.url });
            },
            goForward(tabId) {
                calls.goForward.push(tabId);
                if(findTab(tabId) === undefined) {
                    return Promise.reject(new Error(`No tab with id: ${tabId.toString()}`));
                }
                return Promise.resolve();
            },
            goBack(tabId) {
                calls.goBack.push(tabId);
                if(findTab(tabId) === undefined) {
                    return Promise.reject(new Error(`No tab with id: ${tabId.toString()}`));
                }
                return Promise.resolve();
            },
            get(tabId) {
                calls.get.push(tabId);
                const tab = findTab(tabId);
                if(tab === undefined) {
                    return Promise.reject(new Error(`No tab with id: ${tabId.toString()}`));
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
                    return Promise.reject(new Error(`No tab with id: ${tabId.toString()}`));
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

/**
 * Build a fresh {@link MockBrowser}. Call once per test so state never bleeds.
 */
export function createMockBrowser(): MockBrowser {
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
            return ports[ports.length - 1];
        },
    };
}
