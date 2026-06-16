/**
 * `tabs_create`, `tabs_close`, `tabs_context` handlers.
 *
 * Chrome's connector implements an "MCP tab group" — a managed set of tabs
 * scoped to the conversation. Safari's WebExtensions API has no tab-group
 * primitive, so all three handlers operate over the full set of open tabs.
 * This is intentionally documented as a divergence: the Safari connector
 * trades the group abstraction for visibility into every tab the user has open
 * (which is one of our wins over the upstream behavior).
 */

import { InvalidParamsError, TabNotFoundError } from '../../errors';
import { isObject } from '../../utils';

/** Subset of a Tabs.Tab returned by `tabs.create` / `tabs.query`. */
interface BrowserTabSnapshot {
    id?:       number
    windowId?: number
    index?:    number
    url?:      string
    title?:    string
    active?:   boolean
}

/** Subset of a Windows.Window returned by `windows.create`. */
interface BrowserWindowSnapshot {
    id?:   number
    tabs?: BrowserTabSnapshot[]
}

/**
 * Slice of `browser.{tabs,windows}` the three tabs_* handlers depend on.
 */
export interface TabsBrowserApi {
    tabs: {
        create: (props: Record<string, unknown>) => Promise<BrowserTabSnapshot>
        remove: (tabId: number) => Promise<unknown>
        query:  (queryInfo: Record<string, unknown>) => Promise<BrowserTabSnapshot[]>
        // Positive existence probe for `tabs_close` — see buildTabsCloseHandler.
        get:    (tabId: number) => Promise<BrowserTabSnapshot | null | undefined>
    }
    windows: {
        create: (props: Record<string, unknown>) => Promise<BrowserWindowSnapshot>
    }
}

// ──────────────── tabs_create ────────────────

interface TabsCreateResult {
    tabId:    number
    windowId: number
    index:    number
    url:      string
}

export function buildTabsCreateHandler(browser: TabsBrowserApi): (_params: unknown, _ctx: unknown) => Promise<TabsCreateResult> {
    return async (_params: unknown, _ctx: unknown): Promise<TabsCreateResult> => {
        const tab = await browser.tabs.create({});
        return shapeCreateResult(tab);
    };
}

function shapeCreateResult(tab: BrowserTabSnapshot): TabsCreateResult {
    return {
        tabId:    tab.id ?? -1,
        windowId: tab.windowId ?? -1,
        index:    tab.index ?? -1,
        url:      tab.url ?? '',
    };
}

// ──────────────── tabs_close ────────────────

interface TabsCloseParams { tabId: number }
interface TabsCloseResult { tabId: number, closed: true }

function parseCloseParams(params: unknown): TabsCloseParams {
    if(!isObject(params)) {
        throw new InvalidParamsError('tabs_close: params must be an object');
    }
    const { tabId } = params;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('tabs_close: tabId must be an integer', { received: tabId });
    }
    return { tabId };
}

/**
 * Positive existence probe for `tabs_close`. Calls `browser.tabs.get(tabId)`
 * BEFORE `browser.tabs.remove(tabId)` and throws {@link TabNotFoundError}
 * (→ wire `tab_not_found`) if the tab is gone.
 *
 * This replaces the previous message-matching approach (`/no tab with id/i`
 * against `tabs.remove`'s rejection). That regex is a Chrome-ism: Safari
 * rejects an already-closed tab with a DIFFERENT message, which failed the
 * regex and surfaced as the non-recoverable `internal_error`. A positive
 * existence check is browser-message-agnostic, so the recoverable
 * `tab_not_found` path the tool description promises fires on both engines.
 *
 * A `get` that resolves to `undefined`/no-id (some polyfills resolve rather
 * than reject for an absent tab) is treated as "not found" too. A TOCTOU
 * window — the tab closing between this probe and `remove` — is accepted as
 * best-effort.
 */
async function assertTabExists(browser: TabsBrowserApi, tabId: number): Promise<void> {
    let tab: BrowserTabSnapshot | null | undefined;
    try {
        tab = await browser.tabs.get(tabId);
    } catch{
        throw new TabNotFoundError(`tabs_close: tab ${tabId.toString()} not found`, { tabId });
    }
    if(tab === undefined || tab === null) {
        throw new TabNotFoundError(`tabs_close: tab ${tabId.toString()} not found`, { tabId });
    }
}

export function buildTabsCloseHandler(browser: TabsBrowserApi): (params: unknown, ctx: unknown) => Promise<TabsCloseResult> {
    return async (rawParams: unknown, _ctx: unknown): Promise<TabsCloseResult> => {
        const { tabId } = parseCloseParams(rawParams);
        await assertTabExists(browser, tabId);
        await browser.tabs.remove(tabId);
        return { tabId, closed: true };
    };
}

// ──────────────── tabs_context ────────────────

interface TabsContextParams { createIfEmpty?: boolean }
interface TabsContextEntry {
    tabId:    number
    windowId: number
    url:      string
    title:    string
    active:   boolean
    index:    number
}
interface TabsContextResult {
    tabs: TabsContextEntry[]
}

function parseContextParams(params: unknown): TabsContextParams {
    if(params === undefined || params === null) {
        return {};
    }
    if(!isObject(params)) {
        throw new InvalidParamsError('tabs_context: params must be an object');
    }
    const { createIfEmpty } = params;
    if(createIfEmpty !== undefined && typeof createIfEmpty !== 'boolean') {
        throw new InvalidParamsError('tabs_context: createIfEmpty must be boolean', { received: createIfEmpty });
    }
    return { createIfEmpty };
}

/**
 * Shape a tab snapshot into the wire response. Returns `null` when the tab is
 * missing an id — the WebExtensions Tabs.Tab type allows it (it's only set
 * after the tab is fully realized), and silently emitting a `-1` sentinel
 * leaks a confusing value onto the wire that downstream tools then have to
 * special-case. The caller filters nulls out of the response and logs a
 * warning so the operator can see if it happens.
 */
function shapeContextEntry(tab: BrowserTabSnapshot): TabsContextEntry | null {
    if(tab.id === undefined) {
        return null;
    }
    return {
        tabId:    tab.id,
        windowId: tab.windowId ?? -1,
        url:      tab.url ?? '',
        title:    tab.title ?? '',
        active:   tab.active ?? false,
        index:    tab.index ?? -1,
    };
}

/**
 * Shape a list of tab snapshots into wire entries, dropping any whose `id` is
 * undefined.
 *
 * Skip tabs whose id is undefined rather than emitting a `-1` sentinel. The
 * WebExtensions Tabs.Tab type technically allows `id` to be undefined (e.g.
 * tabs not yet committed), but we'd rather drop them than confuse downstream
 * tools that key on tabId. We do NOT throw — a single half-realized tab
 * shouldn't kill the whole `tabs_context` call.
 *
 * No structured logger is wired at this layer (planned: P5/P6); raw `console.*`
 * is banned by the project's ast-grep rule. The drop is silent — operators see
 * fewer entries returned than tabs.query reported, which is the most we can
 * convey without a logger.
 */
function shapeContextEntries(tabs: BrowserTabSnapshot[]): TabsContextEntry[] {
    const entries: TabsContextEntry[] = [];
    for(const tab of tabs) {
        const entry = shapeContextEntry(tab);
        if(entry === null) {
            continue;
        }
        entries.push(entry);
    }
    return entries;
}

export function buildTabsContextHandler(browser: TabsBrowserApi): (params: unknown, ctx: unknown) => Promise<TabsContextResult> {
    return async (rawParams: unknown, _ctx: unknown): Promise<TabsContextResult> => {
        const { createIfEmpty } = parseContextParams(rawParams);
        const tabs = await browser.tabs.query({});
        const entries = shapeContextEntries(tabs);
        // `createIfEmpty` mirrors the upstream Chrome connector: when no usable
        // tab exists to return (the Safari analogue of "no MCP tab group"), open
        // a NEW WINDOW containing a fresh empty tab the conversation can use. If
        // a usable tab already exists, the flag is a no-op. We gate on the
        // SHAPED `entries` (not the raw `tabs.query` count) so a profile holding
        // only half-realized, id-less tabs — which we drop above and could never
        // hand back — still triggers the create. The old whole-profile-empty
        // `tabs.query({}).length === 0` trigger was near-unreachable on Safari
        // (the browser keeps at least one window/tab open).
        if(entries.length === 0 && createIfEmpty === true) {
            // BEST-EFFORT: if `windows.create` returns a window whose tabs are
            // all id-less (never fully realized), `shapeContextEntries` drops
            // them and we still hand back `{tabs: []}` despite createIfEmpty.
            // We do not throw or retry — consistent with the drop-don't-throw
            // philosophy above; the caller can re-issue tabs_context.
            const created = await browser.windows.create({});
            return { tabs: shapeContextEntries(created.tabs ?? []) };
        }
        return { tabs: entries };
    };
}
