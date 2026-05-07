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
} as const;

// Pair the runtime `ErrorCode` constant object with a same-named string-literal
// union type so consumers can write `code: ErrorCode` for the type and
// `ErrorCode.UnknownTool` for the value (idiomatic TS const-object pattern).
// eslint-disable-next-line @typescript-eslint/no-redeclare -- value/type pairing is intentional
export type ErrorCode = typeof ErrorCode[keyof typeof ErrorCode];
