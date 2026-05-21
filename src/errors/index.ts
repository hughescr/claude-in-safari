/**
 * Public barrel for the errors module.
 *
 * Per the boundaries config, only `index.ts` is publicly importable from
 * `src/errors`. Add new error subclasses to `base.ts` and re-export them here.
 */

export {
    SafariConnectorError,
    EnvelopeParseError,
    UnknownToolError,
    InvalidParamsError,
    NotSupportedError,
    BrowserUnavailableError,
    MailboxTimeoutError,
    InvariantViolationError,
    InternalError,
    PermissionDeniedError,
    TabNotFoundError,
    InvalidRefError,
    RefUnknownError,
    RefStaleError,
    InvalidStateError,
    InvalidUrlError,
    TabActivationLostError
} from './base';
export type { SafariConnectorErrorJSON } from './base';
export { ErrorCode } from './codes';
