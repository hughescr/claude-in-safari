/**
 * Content-script entry point.
 *
 * Runs at `document_start` on every URL (per `manifest.ts`'s `content_scripts`
 * entry). Two responsibilities:
 *
 *   1. **Install shims** for `console.*` and network APIs. They must run
 *      before any page script so we capture a complete log.
 *   2. **Bridge background → page** via `runtime.onMessage`. The background
 *      page forwards page-context tool calls (`read_page`, `find`,
 *      `form_input`, …) into this listener; the listener currently responds
 *      with a typed `not_supported` error for any tool not yet implemented
 *      in the content-script tier, preserving the wire-protocol contract.
 */

import { installShims } from '../shims';

/**
 * Wire-shape we send back over `runtime.onMessage`. Mirrors the `error` field
 * of `ToolResponseErr` so the background dispatcher can pass it through
 * untransformed.
 *
 * The `code` field is intentionally a string literal (not the imported
 * `ErrorCode` enum). Per the boundaries config, `ext-content` is not allowed
 * to import from `errors`; the literal stays in lockstep with the value via
 * the wire-protocol contract test in `tests/contract/`.
 */
interface ContentToolError {
    code:    'not_supported'
    message: string
    data?:   unknown
}

interface ContentToolResponse {
    ok:     boolean
    error?: ContentToolError
}

interface RuntimeMessageBus {
    runtime: {
        onMessage: {
            addListener(callback: (
                message: unknown,
                sender: unknown,
                sendResponse: (response: unknown) => void
            ) => boolean | void): void
        }
    }
}

void installShims();

const browserApi = (globalThis as { browser?: RuntimeMessageBus, chrome?: RuntimeMessageBus })
    .browser
    ?? (globalThis as { browser?: RuntimeMessageBus, chrome?: RuntimeMessageBus }).chrome;

if(browserApi !== undefined) {
    browserApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        // Stub: respond with `not_supported` until the content-script side
        // gains a dispatcher analogous to background/dispatch.ts.
        const response: ContentToolResponse = {
            ok:    false,
            error: {
                code:    'not_supported',
                message: 'Content-script tool dispatch is not yet implemented.',
                data:    { receivedKind: typeof message },
            },
        };
        sendResponse(response);
        // Returning false signals synchronous response handling to the
        // polyfill / Chrome runtime; safer than implicit-undefined which the
        // V3 runtime sometimes treats as "promise expected".
        return false;
    });
}
