/**
 * The one tab-existence probe. Whether a tab still exists is asked of
 * `browser.tabs.get`, never read off the message of some other call's
 * rejection: Chrome rejects an unknown tab with "No tab with id: N", Safari
 * with a different message (e.g. "Extension does not have access to this
 * frame"), so a message match silently fails on Safari and surfaces as the
 * non-recoverable `internal_error` instead of the recoverable `tab_not_found`
 * every tool description promises.
 */
import { TabNotFoundError } from '../errors';

/**
 * Slice of `browser.tabs` the probe needs. Call it as a method of the
 * `tabs` object (`requireTab(browser.tabs, …)`) so `this` is preserved: the
 * Safari polyfill's methods lose their binding when detached.
 */
export interface TabsGetApi<T extends object> {
    get: (tabId: number) => Promise<T | null | undefined>
}

/**
 * The tab `tabId`, or a `TabNotFoundError` (→ wire `tab_not_found`) naming
 * `tool` when it is gone: `tabs.get` rejects with ANY error, or resolves to
 * `undefined` / `null` (some polyfills resolve rather than reject for an
 * absent tab).
 *
 * A tab that closes between this probe and the call it guards is a TOCTOU
 * window, accepted as best-effort.
 */
export async function requireTab<T extends object>(tabs: TabsGetApi<T>, tool: string, tabId: number): Promise<T> {
    let tab: T | null | undefined;
    try {
        tab = await tabs.get(tabId);
    } catch{
        tab = undefined;
    }
    if(tab === undefined || tab === null) {
        throw new TabNotFoundError(`${tool}: tab ${tabId.toString()} not found`, { tabId });
    }
    return tab;
}
