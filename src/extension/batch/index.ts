/**
 * Public barrel for the `ext-batch` module.
 *
 * Exposes `buildBrowserBatchHandler` plus the {@link BatchHandlerLookup}
 * adapter the `ext-bg` composition root implements over its registry.
 */

export type { BatchHandlerLookup, NavWaitFn } from './handlers';
export { buildBrowserBatchHandler } from './handlers';
