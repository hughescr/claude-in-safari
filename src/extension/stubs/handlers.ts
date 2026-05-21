/**
 * Tool handlers for the `ext-stubs` module.
 *
 * Each export here returns a handler that immediately rejects with
 * `NotSupportedError`. Stubs exist so the production registry covers every
 * tool name in the snapshot — callers always get a typed `not_supported`
 * response instead of `unknown_tool`, which they can interpret as
 * "intentionally absent on this platform" and surface a clearer message.
 *
 * The error envelope's `requires` field (top-level sibling of `code`/`message`
 * per `docs/PROTOCOL.md`) names the missing capability so external MCP
 * clients can reason about whether a future release might add support:
 * `native_bridge` (needs the Swift host process to mediate), or
 * `platform_specific_capability` (concept doesn't translate to Safari at all).
 *
 * Constructors here pass `requires` inside the `data` bag for ergonomic
 * reasons; `SafariConnectorError.toJSON()` lifts it to the top level on the
 * wire. See `docs/PROTOCOL.md` "Error data: the `requires` field".
 */

import { NotSupportedError } from '../../errors';
import { validateRefId } from '../../shared';
import { isObject } from '../../utils';

type StubHandler = (params: unknown, ctx: unknown) => Promise<never>;

/**
 * Build a handler that rejects with `NotSupportedError(message, data)`. Hoisted
 * to module scope so each call returns a fresh closure without inlining the
 * arrow inside the per-tool builder (the `consistent-function-scoping` lint
 * rule forbids that pattern when the inner arrow has no per-builder captures).
 */
function buildNotSupportedHandler(message: string, data: Record<string, unknown>): StubHandler {
    return (_params, _ctx) => Promise.reject(new NotSupportedError(message, data));
}

/**
 * Defense-in-depth ref validation for stub handlers.
 *
 * The stubs throw `NotSupportedError` immediately, so today there is no path
 * by which an attacker-controlled `ref` reaches a CSS selector via these
 * tools. We still validate at the boundary so a future implementation that
 * resolves the ref through `refMap` can never accidentally bypass the
 * allowlist — the rejection happens before {@link buildNotSupportedHandler}
 * runs.
 *
 * Returns a handler that:
 *   1. Calls {@link validateRefId} on `params.ref` (when present, per the
 *      tool schema — `file_upload.ref` is required, `upload_image.ref` is
 *      optional and may be absent if `coordinate` is supplied instead).
 *   2. Falls through to {@link buildNotSupportedHandler} on success.
 */
function buildRefAwareNotSupportedHandler(
    tool: string,
    refRequired: boolean,
    message: string,
    data: Record<string, unknown>
): StubHandler {
    const inner = buildNotSupportedHandler(message, data);
    return (params, ctx) => {
        // Run the validator inside the returned Promise so a thrown
        // InvalidRefError surfaces as a rejected Promise (matching the
        // async contract every handler honors); otherwise tests asserting
        // `await expect(...).rejects.toBeInstanceOf(...)` see a synchronous
        // throw and fail the type assertion.
        try {
            if(isObject(params)) {
                const ref = params.ref;
                // When the tool schema marks `ref` as required, an absent
                // value must also be rejected at the boundary; otherwise
                // we let optional-`ref` callers (e.g. upload_image's
                // coordinate path) through without a ref and they'll fall
                // to NotSupportedError.
                if(ref !== undefined || refRequired) {
                    validateRefId(ref, tool);
                }
            }
        } catch (err) {
            return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
        return inner(params, ctx);
    };
}

/**
 * `file_upload` — requires the Swift native bridge to read absolute
 * filesystem paths and forward base64-encoded contents into the page. The
 * WebExtension API has no way to read arbitrary host paths from JS.
 *
 * For v1, callers should fall back to Safari's standard file-picker UI by
 * dispatching a click on the file input.
 */
export function buildFileUploadHandler(): StubHandler {
    return buildRefAwareNotSupportedHandler(
        'file_upload',
        true,
        'file_upload requires the native bridge to read host filesystem paths. '
        + "For now, please use Safari's standard file picker UI.",
        { tool: 'file_upload', requires: 'native_bridge' }
    );
}

/**
 * `upload_image` — same constraint as `file_upload`: drag-and-drop or file
 * input population from a captured screenshot needs the native bridge to
 * synthesize a `DataTransfer` payload with real file bytes.
 */
export function buildUploadImageHandler(): StubHandler {
    return buildRefAwareNotSupportedHandler(
        'upload_image',
        false,
        'upload_image requires the native bridge to synthesize a DataTransfer '
        + 'with file bytes.',
        { tool: 'upload_image', requires: 'native_bridge' }
    );
}

/**
 * `switch_browser` — a Chrome connector concept. Safari has no equivalent at
 * the WebExtension level: there is one Safari instance and one extension. The
 * stub documents this divergence so callers see a clear message rather than
 * a generic `unknown_tool`.
 *
 * L-08 wording fix: the prior message described the tool as a "no-op", but the
 * handler actually rejects with `not_supported`. The new wording matches the
 * `not_supported` reality so callers don't read "no-op" and conclude the call
 * silently succeeded.
 */
export function buildSwitchBrowserHandler(): StubHandler {
    return buildNotSupportedHandler(
        'switch_browser is not supported on Safari: there is a single Safari '
        + 'instance and a single extension, so there is no other browser to '
        + 'switch to.',
        { tool: 'switch_browser', requires: 'platform_specific_capability' }
    );
}

/**
 * `shortcuts_execute` — Chrome's "shortcuts" feature exposes an optional
 * `chrome.commands` API plus user-defined macros. Safari's WebExtension
 * surface has no equivalent registry; we'd need an OS-level Shortcuts.app
 * bridge to make this work end-to-end.
 */
export function buildShortcutsExecuteHandler(): StubHandler {
    return buildNotSupportedHandler(
        'shortcuts_execute is not supported on Safari. A future release may '
        + 'surface macOS Shortcuts.app integration via the native bridge.',
        { tool: 'shortcuts_execute', requires: 'native_bridge' }
    );
}

/**
 * `shortcuts_list` — companion to `shortcuts_execute`; same reasoning.
 */
export function buildShortcutsListHandler(): StubHandler {
    return buildNotSupportedHandler(
        'shortcuts_list is not supported on Safari. A future release may '
        + 'surface macOS Shortcuts.app integration via the native bridge.',
        { tool: 'shortcuts_list', requires: 'native_bridge' }
    );
}
