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
    InvalidRef:         'invalid_ref',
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
} as const;

// Pair the runtime `ErrorCode` constant object with a same-named string-literal
// union type so consumers can write `code: ErrorCode` for the type and
// `ErrorCode.UnknownTool` for the value (idiomatic TS const-object pattern).
// eslint-disable-next-line @typescript-eslint/no-redeclare -- value/type pairing is intentional
export type ErrorCode = typeof ErrorCode[keyof typeof ErrorCode];
