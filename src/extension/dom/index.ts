/**
 * Public barrel for the `ext-dom` module.
 *
 * Exposes the tool handlers for `read_page`, `get_page_text`, `find` plus the
 * per-tab ref-map singleton consumed by `ext-input` (transitively via the
 * shared `RefMap` type).
 */

export type { DomBrowserApi, FullOutputPassLimits } from './handlers';
export {
    buildFindHandler,
    buildGetPageTextHandler,
    buildReadPageHandler
} from './handlers';
export type { ExtendedRefMap } from './ref-map';
export { MAX_REF_MAP_TABS, refMap, resetRefMapForTesting } from './ref-map';
