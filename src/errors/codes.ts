/**
 * Wire-level error codes shared between the Swift dispatcher and the TS extension.
 *
 * These strings appear inside `ToolResponseErr.error.code` and are part of the
 * cross-process protocol — keep them stable, snake_case, and lowercase.
 *
 * The values double as a discriminant the receiving side can switch on for
 * programmatic recovery (e.g. retry on `mailbox_timeout`, surface UI permission
 * prompt on `permission_denied`).
 */
export const ErrorCode = {
    EnvelopeParseError: 'envelope_parse_error',
    UnknownTool:        'unknown_tool',
    InvalidParams:      'invalid_params',
    NotSupported:       'not_supported',
    BrowserUnavailable: 'browser_unavailable',
    MailboxTimeout:     'mailbox_timeout',
    InvariantViolation: 'invariant_violation',
    InternalError:      'internal_error',
    PermissionDenied:   'permission_denied',
    TabNotFound:        'tab_not_found',
    /**
     * Legacy ref-resolution umbrella. New code should prefer `RefUnknown`
     * (ref id not in the background `RefMap`) or `RefStale` (entry in
     * the map but the live DOM element is gone) — L-02 in the cluster-1
     * fixes split the umbrella into those two codes. `InvalidRef` is
     * retained for:
     *   - `validateRefId` (allowlist rejections — the value was never
     *     well-formed and never reached the RefMap)
     *   - back-compat for any wire consumers still switching on
     *     `invalid_ref`
     */
    InvalidRef:         'invalid_ref',
    /**
     * The supplied `ref_id` is not present in the background `RefMap` for
     * the requested `(tabId, mcpUuid)` scope. The model never observed this
     * id from a `read_page` / `find` response (or the scope was cleared by
     * a subsequent `find` / tab close / TTL sweep / FIFO eviction).
     *
     * Recovery: re-issue `read_page` / `find` on the target tab; the
     * response delivers a fresh batch of ref ids the model can use.
     */
    RefUnknown:         'ref_unknown',
    /**
     * The supplied `ref_id` IS present in the background `RefMap` but the
     * element it points at is no longer reachable in the page-world
     * ISOLATED registry — either the page rerendered, the element was
     * removed from the DOM and garbage-collected, or the registry was
     * cleared by navigation. Distinguishing this from `ref_unknown` lets
     * the model decide between "I had stale data, re-read the page" and
     * "I sent garbage, double-check the ref".
     */
    RefStale:           'ref_stale',
    InvalidState:       'invalid_state',
} as const;

// Pair the runtime `ErrorCode` constant object with a same-named string-literal
// union type so consumers can write `code: ErrorCode` for the type and
// `ErrorCode.UnknownTool` for the value (idiomatic TS const-object pattern).
// eslint-disable-next-line @typescript-eslint/no-redeclare -- value/type pairing is intentional
export type ErrorCode = typeof ErrorCode[keyof typeof ErrorCode];
