/**
 * Public barrel for the `ext-input` module.
 *
 * Exposes the tool handlers for `javascript_tool` and `form_input`.
 */

export type { InputBrowserApi } from './handlers';
export { buildFormInputHandler, buildJavascriptHandler } from './handlers';
