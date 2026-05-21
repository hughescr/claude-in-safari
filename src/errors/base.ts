/**
 * Base error class for all SafariConnector errors.
 *
 * Every domain error in this codebase extends `SafariConnectorError`. This gives
 * us:
 * - A stable `.code` field (drawn from {@link ErrorCode}) that the dispatcher
 *   serializes into `ToolResponseErr.error.code` on the wire.
 * - An optional `.data` bag carrying error-specific debug context. It is
 *   forwarded into `ToolResponseErr.error.data` verbatim, so subclasses must
 *   keep it JSON-serializable.
 * - A `toJSON()` override that produces exactly the wire shape, so the
 *   dispatcher can do `JSON.stringify({ ..., error: err })` without further
 *   transformation.
 */

import { ErrorCode } from './codes';

/**
 * Wire shape produced by {@link SafariConnectorError.toJSON}.
 *
 * Mirrors the `error` field of `ToolResponseErr` in `src/shared/envelope.ts`.
 */
export interface SafariConnectorErrorJSON {
    code:    ErrorCode
    message: string
    data?:   unknown
}

/**
 * Root error class for all errors crossing the wire or thrown internally.
 *
 * Subclasses should:
 * - Pass an appropriate {@link ErrorCode} via `super(message, code, data)`.
 * - Set `this.name` to the subclass name (preserves it through minification).
 *
 * Avoid attaching anything in `data` that isn't JSON-safe — `JSON.stringify`
 * runs across the native-messaging boundary on every error response.
 */
export class SafariConnectorError extends Error {
    public readonly code: ErrorCode;

    public readonly data?: unknown;

    public constructor(message: string, code: ErrorCode, data?: unknown) {
        super(message);
        this.name = 'SafariConnectorError';
        this.code = code;
        this.data = data;

        // V8-specific stack-trace cleanup. Guarded for runtimes (Safari/JSCore)
        // that don't expose `captureStackTrace`.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive: V8-only API
        if(Error.captureStackTrace) {
            Error.captureStackTrace(this, this.constructor);
        }
    }

    /**
     * Produce the wire shape for `ToolResponseErr.error`.
     *
     * The `data` field is omitted when undefined to keep responses compact.
     */
    public toJSON(): SafariConnectorErrorJSON {
        const json: SafariConnectorErrorJSON = {
            code:    this.code,
            message: this.message,
        };
        if(this.data !== undefined) {
            json.data = this.data;
        }
        return json;
    }
}

/**
 * The native-messaging port delivered an envelope we couldn't parse or that
 * failed schema validation. Thrown by `parseEnvelope` in the shared layer.
 */
export class EnvelopeParseError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.EnvelopeParseError, data);
        this.name = 'EnvelopeParseError';
    }
}

/**
 * The dispatcher requested a tool name that isn't part of the snapshot.
 * Indicates an extension/dispatcher version mismatch.
 */
export class UnknownToolError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.UnknownTool, data);
        this.name = 'UnknownToolError';
    }
}

/**
 * The tool's params did not validate against the snapshot's `inputSchema`.
 */
export class InvalidParamsError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.InvalidParams, data);
        this.name = 'InvalidParamsError';
    }
}

/**
 * A tool action is intentionally not implemented on this platform/version
 * (e.g. an upstream-Chrome-only capability).
 */
export class NotSupportedError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.NotSupported, data);
        this.name = 'NotSupportedError';
    }
}

/**
 * The dispatcher couldn't reach a Safari instance (extension not installed,
 * port disconnected, browser quit, etc.).
 */
export class BrowserUnavailableError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.BrowserUnavailable, data);
        this.name = 'BrowserUnavailableError';
    }
}

/**
 * A correlated request didn't receive its response inside the timeout window.
 */
export class MailboxTimeoutError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.MailboxTimeout, data);
        this.name = 'MailboxTimeoutError';
    }
}

/**
 * An "impossible" runtime invariant was violated. Always indicates a bug in
 * this codebase (not a user/network/browser failure).
 */
export class InvariantViolationError extends SafariConnectorError {
    public constructor(location: string, invariant: string, data?: unknown) {
        super(
            `Invariant violated in ${location}: ${invariant}`,
            ErrorCode.InvariantViolation,
            data ?? { location, invariant }
        );
        this.name = 'InvariantViolationError';
    }
}

/**
 * Catch-all for unexpected failures that aren't more specifically classified.
 * Prefer a more specific subclass when you can.
 */
export class InternalError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.InternalError, data);
        this.name = 'InternalError';
    }
}

/**
 * The OS denied a permission required to satisfy the request (Accessibility,
 * Screen Recording, etc.).
 */
export class PermissionDeniedError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.PermissionDenied, data);
        this.name = 'PermissionDeniedError';
    }
}

/**
 * Tool params referenced a tab id that no longer exists or is outside the
 * MCP-managed tab group.
 */
export class TabNotFoundError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.TabNotFound, data);
        this.name = 'TabNotFoundError';
    }
}

/**
 * Tool params referenced a `ref_id` (or similar element handle) that doesn't
 * match a live element.
 *
 * Cluster-1 L-02 split this into two narrower subclasses for cases the
 * model can recover from differently:
 *   - {@link RefUnknownError} — the background `RefMap` has no record of
 *     the id (the model invented it, the scope was evicted, or it came
 *     from a different tab/MCP scope).
 *   - {@link RefStaleError} — the RefMap had the id but the ISOLATED
 *     registry no longer has a live element for the corresponding key
 *     (the page rerendered between the originating `read_page`/`find`
 *     and this call).
 *
 * `InvalidRefError` is retained for parse-time allowlist rejections
 * (`validateRefId` throws this when the value doesn't match
 * `/^ref_\d+$/`) — that's neither "unknown" nor "stale", it's "this
 * value was never a valid ref id". New code should pick the narrowest
 * subclass that applies.
 */
export class InvalidRefError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.InvalidRef, data);
        this.name = 'InvalidRefError';
    }
}

/**
 * The supplied `ref_id` is well-formed (passed `validateRefId`) but the
 * background `RefMap` has no entry for it under the current
 * `(tabId, mcpUuid)` scope.
 *
 * Distinct from {@link RefStaleError}: this is the "I have no record of this
 * id" case — the model either invented the ref, copied it from a different
 * tab/MCP scope, or the scope was cleared (FIFO eviction, TTL sweep, a
 * subsequent `find` call that reset the scope counter, or the tab closed
 * and reopened). The recovery is the same in both cases — re-issue
 * `read_page` / `find` — but the distinct code lets the model surface a
 * more accurate diagnostic to its own caller.
 *
 * Wire code: `ref_unknown`.
 */
export class RefUnknownError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.RefUnknown, data);
        this.name = 'RefUnknownError';
    }
}

/**
 * The supplied `ref_id` resolved through the background `RefMap` to an
 * ISOLATED-world registry key, but the registry no longer has a live element
 * for that key — typically because the page rerendered between the
 * originating `read_page` / `find` and this call, the element was removed
 * from the DOM and garbage-collected, or top-frame navigation cleared the
 * ISOLATED-world `globalThis` (taking the registry with it).
 *
 * Distinct from {@link RefUnknownError}: the model DID observe this ref
 * from a prior tool response. The data was just stale.
 *
 * Wire code: `ref_stale`.
 */
export class RefStaleError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.RefStale, data);
        this.name = 'RefStaleError';
    }
}

/**
 * The tool's state precondition was invalidated mid-call by a concurrent
 * operation (e.g. `start_recording` was canceled by a concurrent `clear()`
 * or replacement `start_recording` while it was awaiting a browser RPC).
 *
 * Distinct from `InvariantViolationError`: this is not a code bug, it's a
 * legitimate user-induced race that the caller may choose to retry. Distinct
 * from `InvalidParamsError`: the params themselves were valid; the live
 * state changed underneath.
 */
export class InvalidStateError extends SafariConnectorError {
    public constructor(message: string, data?: unknown) {
        super(message, ErrorCode.InvalidState, data);
        this.name = 'InvalidStateError';
    }
}
