/**
 * Public barrel for the `ext-stubs` module.
 *
 * Each handler rejects with `NotSupportedError`. See the per-handler JSDoc in
 * `./handlers.ts` for the rationale and the planned follow-up phase.
 */

export {
    buildFileUploadHandler,
    buildShortcutsExecuteHandler,
    buildShortcutsListHandler,
    buildSwitchBrowserHandler,
    buildUploadImageHandler
} from './handlers';
