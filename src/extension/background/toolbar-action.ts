/**
 * Toolbar-action wiring: clicking the extension's toolbar button opens the
 * native Claude Safari Connector settings UI via a custom URL scheme.
 *
 * ## Why a custom URL scheme instead of a popup?
 *
 * The `.appex` sandbox forbids launching the companion app directly from
 * JavaScript. The only reliable path is to open a tab with the custom URL
 * `claude-safari-connector://settings`; LaunchServices recognises the scheme
 * and activates the registered app. Safari may leave a stray blank tab behind
 * after the scheme handoff (the OS takes over the tab's navigation), so we
 * schedule a `tabs.remove` ~400 ms later to defensively clean it up.
 *
 * ## Why `active: false`?
 *
 * We do not want to surface the intermediate tab to the user — it is purely a
 * delivery vehicle for the URL scheme. Opening with `active: false` keeps the
 * user's current tab focused while LaunchServices processes the scheme.
 *
 * ## Synchronous listener registration requirement
 *
 * Safari wakes the non-persistent background page only for events whose
 * listeners were registered at the top level (synchronously) during the
 * previous load. `wireToolbarAction` must therefore be called at module
 * evaluation time in `background/index.ts` — before any `await` or
 * asynchronous branching.
 */

/** Custom URL scheme string shared with the Swift companion app. */
export const TOOLBAR_ACTION_URL = 'claude-safari-connector://settings';

/**
 * Narrow slice of `browser.action.onClicked` consumed by this module.
 * Typed as a narrowed interface (rather than the full extension API) so
 * unit tests can pass a minimal stub without constructing the entire
 * `browser` / `chrome` global shape.
 */
interface ActionApi {
    onClicked: {
        addListener(callback: () => void): void
    }
}

/**
 * Narrow slice of `browser.tabs` consumed by this module.
 */
interface TabsApi {
    create(props: { url: string, active: boolean }): Promise<{ id?: number }>
    remove(tabId: number): Promise<void>
}

/** Aggregate browser API shape consumed by {@link wireToolbarAction}. */
export interface ToolbarActionBrowserApi {
    action: ActionApi
    tabs:   TabsApi
}

/** Delay before the cleanup `tabs.remove` call, in milliseconds. */
const CLEANUP_DELAY_MS = 400;

/**
 * Schedule a deferred `tabs.remove` for the given tab id. Swallows any
 * rejection from `tabs.remove` so a tab that is already gone (navigated away
 * or closed by the user within the delay window) is not treated as an error.
 *
 * Extracted as a named function to stay within the sonarjs/no-nested-functions
 * depth limit (max 4 nesting levels).
 */
function scheduleTabCleanup(
    tabs:        TabsApi,
    tabId:       number,
    scheduleFn:  (callback: () => void, ms: number) => unknown
): void {
    scheduleFn(() => {
        void tabs.remove(tabId).catch(() => {
            // Ignore: tab was already closed or navigated away.
        });
    }, CLEANUP_DELAY_MS);
}

/**
 * Register the toolbar-button click handler.
 *
 * On click, opens a tab navigating to {@link TOOLBAR_ACTION_URL}. After
 * {@link CLEANUP_DELAY_MS} ms, attempts to remove the tab so the stray
 * blank/redirected tab Safari may leave behind is cleaned up. The remove is
 * wrapped in a try/catch so it is a harmless no-op if the tab was already
 * closed or never created.
 *
 * @param browserApi - Resolved `browser` / `chrome` surface. Must expose
 * `action.onClicked` and `tabs.{create,remove}`. The production caller
 * (`background/index.ts`) passes the `ProductionBrowserApi` cast through the
 * narrower `ToolbarActionBrowserApi` slice.
 * @param scheduleFn - Injectable timer used by `setTimeout`. Defaults to
 * the global `setTimeout`. Tests inject a synchronous stub so they can
 * advance time without real delays.
 */
export function wireToolbarAction(
    browserApi: ToolbarActionBrowserApi,
    scheduleFn: (callback: () => void, ms: number) => unknown = setTimeout
): void {
    browserApi.action.onClicked.addListener(() => {
        void (async () => {
            let tabId: number | undefined;
            try {
                const tab = await browserApi.tabs.create({
                    url:    TOOLBAR_ACTION_URL,
                    active: false,
                });
                tabId = tab.id;
            } catch{
                // Tab creation failed — nothing to clean up.
                return;
            }

            if(tabId === undefined) {
                // Safari returned a tab without an id (should not happen in
                // practice; treated as a no-op for cleanup).
                return;
            }

            scheduleTabCleanup(browserApi.tabs, tabId, scheduleFn);
        })();
    });
}
