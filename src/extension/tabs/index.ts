/**
 * Public barrel for the `ext-tabs` module.
 *
 * Exposes the tool handlers for `navigate`, `tabs_create`,
 * `tabs_close`, `tabs_context`, and `resize_window`. The internal
 * Params/Result interfaces stay private to the handler files; the wire shape
 * is established by the handlers' return values, not by an exported type.
 */

export type { NavigateBrowserApi } from './navigate';
export { buildNavigateHandler, InvalidUrlReason, resolveUrl, validateNavigationUrl } from './navigate';
export type { TabsBrowserApi } from './tabs';
export {
    buildTabsCloseHandler,
    buildTabsContextHandler,
    buildTabsCreateHandler
} from './tabs';
export type { ResizeBrowserApi } from './resize';
export { buildResizeWindowHandler } from './resize';
export type { WaitForCompleteBrowserApi, WaitForCompleteResult } from './wait-for-complete';
export { waitForTabComplete } from './wait-for-complete';
