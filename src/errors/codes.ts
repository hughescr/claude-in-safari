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
    /**
     * Pre-/post-verify on the native keyboard fast-path detected that the
     * requested tab was NOT the active tab in its window (either at the
     * moment of delivery, or focus was stolen mid-delivery). The dispatcher
     * raises this rather than silently typing into the wrong tab.
     *
     * Carried as `data.extras`: `requestedTabId`, `activeTabIdInWindow`,
     * `activeUrlInWindow`, `phase` ("pre" | "post"), and on post-mismatch
     * `bestEstimateMisdeliveredChars` (best-guess of the keystroke count
     * delivered after focus was stolen).
     */
    TabMismatch:        'tab_mismatch',
    /**
     * The URL handed to `navigate` (or to a `navigate` step inside a
     * `browser_batch`) failed pre-validation. Returned without contacting the
     * browser, so the mailbox round-trip is sub-millisecond — the model never
     * pays the 30 s mailbox-timeout on a typo / unreachable scheme.
     *
     * Carries a `data.reason` discriminator naming which check failed
     * (`malformed_url`, `disallowed_scheme`, `reserved_tld`, `invalid_hostname`,
     * `invalid_ip_literal`, `no_load_event`). The batch handler aborts the
     * rest of the batch when it sees this code so a single bad URL doesn't
     * waste the per-step navigation budget for every subsequent step.
     */
    InvalidUrl:         'invalid_url',
    /**
     * Pre-capture screenshot tab activation could not be maintained under
     * multi-agent contention. The screenshot path does `tabs.update({active:
     * true})` + `windows.update({focused: true})` then verifies the active
     * tab via `tabs.query({active: true, windowId})`. If verification fails
     * after N retries — or if `captureVisibleTab` itself reports an
     * `activeTab`-permission error after a successful verify — the
     * dispatcher raises this rather than capturing the wrong tab.
     *
     * Distinct from `TabMismatch`: that's the keyboard fast-path's
     * pre-/post-delivery verify on the native CGEvent bridge. This one is
     * the screenshot path's `captureVisibleTab` verify-and-retry loop (N-01).
     *
     * Carries as `data` extras: `requestedTabId`,
     * `actuallyActiveTabId` (the tab that won the race, may be undefined).
     * Recovery: retry — the contending agent will eventually release
     * foreground.
     */
    TabActivationLost:  'tab_activation_lost',
} as const;

// Pair the runtime `ErrorCode` constant object with a same-named string-literal
// union type so consumers can write `code: ErrorCode` for the type and
// `ErrorCode.UnknownTool` for the value (idiomatic TS const-object pattern).
// eslint-disable-next-line @typescript-eslint/no-redeclare -- value/type pairing is intentional
export type ErrorCode = typeof ErrorCode[keyof typeof ErrorCode];
