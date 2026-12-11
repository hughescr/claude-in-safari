/**
 * Public barrel for the `ext-stubs` module.
 *
 * Each handler rejects with `NotSupportedError`. See the per-handler JSDoc in
 * `./handlers.ts`.
 */

export {
    buildBrowserBatchHandler,
    buildResizeWindowHandler
} from './handlers';
