/**
 * Tool handlers for the `ext-stubs` module.
 *
 * Each export here returns a handler that immediately rejects with
 * `NotSupportedError`. They cover the tools the app serves itself
 * (`browser_batch`, `resize_window`), so the production registry covers every
 * tool name and a stray request for one of them gets a typed `not_supported`
 * response instead of being run.
 *
 * The error envelope's `requires` field (top-level sibling of `code`/`message`
 * per `docs/PROTOCOL.md`) names the missing capability: `native_bridge` (needs
 * the Swift host process to mediate). Constructors here pass `requires` inside
 * the `data` bag; `SafariConnectorError.toJSON()` lifts it to the top level on
 * the wire. See `docs/PROTOCOL.md` "Error data: the `requires` field".
 */

import { NotSupportedError } from '../../errors';

type StubHandler = (params: unknown) => Promise<never>;

/**
 * Build a handler that rejects with `NotSupportedError(message, data)`. Hoisted
 * to module scope so each call returns a fresh closure without inlining the
 * arrow inside the per-tool builder (the `consistent-function-scoping` lint
 * rule forbids that pattern when the inner arrow has no per-builder captures).
 */
function buildNotSupportedHandler(message: string, data: Record<string, unknown>): StubHandler {
    return _params => Promise.reject(new NotSupportedError(message, data));
}

/**
 * `browser_batch` — runs in the Swift app (`ToolDispatcher.runBatch`), which
 * sends each step to the extension as its own tool request through the same
 * path as that tool called alone (native bridge first). The app never sends
 * `browser_batch` itself; a stray one is refused here rather than run, so
 * there is one batch loop.
 */
export function buildBrowserBatchHandler(): StubHandler {
    return buildNotSupportedHandler(
        'browser_batch runs in the app, which sends each step to the extension '
        + 'as its own tool request; the extension does not run batches.',
        { tool: 'browser_batch', requires: 'native_bridge' }
    );
}

/**
 * `resize_window` — runs in the app (`ToolDispatcher.dispatchResizeWindowNatively`),
 * which resizes the window through AppleScript. Safari does not reliably
 * resize the real window from `browser.windows.update`, and the app never
 * forwards the tool here (it refuses the call itself when it has no window
 * bridge), so a stray request is refused rather than run.
 */
export function buildResizeWindowHandler(): StubHandler {
    return buildNotSupportedHandler(
        'resize_window runs in the app, which resizes the window through AppleScript; '
        + 'the extension cannot resize a Safari window.',
        { tool: 'resize_window', requires: 'native_bridge' }
    );
}
