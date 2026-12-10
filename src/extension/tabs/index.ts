/**
 * Public barrel for the `ext-tabs` module.
 *
 * Exposes the tool handlers for `navigate`, `tabs_create`,
 * `tabs_close`, and `tabs_context`. The internal
 * Params/Result interfaces stay private to the handler files; the wire shape
 * is established by the handlers' return values, not by an exported type.
 */

export type { NavigateBrowserApi } from './navigate';
export { buildNavigateHandler, InvalidUrlReason, isSameDocumentNavigation, resolveUrl, validateNavigationUrl } from './navigate';
export type { TabsBrowserApi } from './tabs';
export {
    buildTabsCloseHandler,
    buildTabsContextHandler,
    buildTabsCreateHandler
} from './tabs';
