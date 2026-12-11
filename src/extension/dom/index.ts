/**
 * Public barrel for the `ext-dom` module.
 *
 * Exposes the tool handlers for `read_page`, `get_page_text`, `find` plus the
 * global ref high-water-mark singleton (`refHwm`) that every ref-handling
 * handler receives through the shared `RefHwm` type.
 */

export type { DomBrowserApi } from './handlers';
export {
    buildFindHandler,
    buildGetPageTextHandler,
    buildReadPageHandler
} from './handlers';
export type { PersistedRefHwm, RefHwmClock, RefHwmStorage, RefHwmStore, RefHwmTimer } from './ref-hwm';
export {
    REF_HWM_CALL_BUDGET_MS,
    REF_HWM_DEFAULT_LIMITS,
    REF_HWM_LOAD_WAIT_MS,
    REF_HWM_RUN_WAIT_MS,
    REF_HWM_TURN_MAX_MS,
    REF_HWM_WRITE_WAIT_MS,
    refHwm,
    resetRefHwmForTesting
} from './ref-hwm';
