import { describe, expect, it } from 'bun:test';
import {
    BrowserUnavailableError,
    EnvelopeParseError,
    ErrorCode,
    InternalError,
    InvalidParamsError,
    InvalidRefError,
    InvalidStateError,
    InvalidUrlError,
    InvariantViolationError,
    MailboxTimeoutError,
    NotSupportedError,
    PermissionDeniedError,
    SafariConnectorError,
    type SafariConnectorErrorJSON,
    TabNotFoundError,
    UnknownToolError
} from '@/errors';

interface ErrorCase {
    cls:  new (message: string, data?: unknown) => SafariConnectorError
    name: string
    code: (typeof ErrorCode)[keyof typeof ErrorCode]
}

const SIMPLE_CASES: ErrorCase[] = [
    { cls: EnvelopeParseError,       name: 'EnvelopeParseError',       code: ErrorCode.EnvelopeParseError },
    { cls: UnknownToolError,         name: 'UnknownToolError',         code: ErrorCode.UnknownTool },
    { cls: InvalidParamsError,       name: 'InvalidParamsError',       code: ErrorCode.InvalidParams },
    { cls: NotSupportedError,        name: 'NotSupportedError',        code: ErrorCode.NotSupported },
    { cls: BrowserUnavailableError,  name: 'BrowserUnavailableError',  code: ErrorCode.BrowserUnavailable },
    { cls: MailboxTimeoutError,      name: 'MailboxTimeoutError',      code: ErrorCode.MailboxTimeout },
    { cls: InternalError,            name: 'InternalError',            code: ErrorCode.InternalError },
    { cls: PermissionDeniedError,    name: 'PermissionDeniedError',    code: ErrorCode.PermissionDenied },
    { cls: TabNotFoundError,         name: 'TabNotFoundError',         code: ErrorCode.TabNotFound },
    { cls: InvalidRefError,          name: 'InvalidRefError',          code: ErrorCode.InvalidRef },
    // Pass #8 addition; per-class behavior (toJSON, name, instanceof,
    // wire-shape round-trip) must match the other 10 subclasses.
    { cls: InvalidStateError,        name: 'InvalidStateError',        code: ErrorCode.InvalidState },
    // H-03 addition (Cluster 3 E2E-findings fix). Same per-class contract:
    // toJSON/name/instanceof/wire-shape. The error is thrown by the
    // navigate handler's URL pre-validator and by the post-navigate
    // `wait-for-complete` short-no-event timer.
    { cls: InvalidUrlError,          name: 'InvalidUrlError',          code: ErrorCode.InvalidUrl },
];

describe.each(SIMPLE_CASES)('$name', (cse) => {
    it('is a SafariConnectorError + Error', () => {
        const err = new cse.cls('msg');
        expect(err).toBeInstanceOf(SafariConnectorError);
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(cse.cls);
    });

    it('exposes the expected code', () => {
        const err = new cse.cls('msg');
        expect(err.code).toBe(cse.code);
    });

    it('preserves the message', () => {
        const err = new cse.cls('boom');
        expect(err.message).toBe('boom');
    });

    it('sets name to the subclass name', () => {
        const err = new cse.cls('msg');
        expect(err.name).toBe(cse.name);
    });

    it('toJSON omits data when not provided', () => {
        const err = new cse.cls('msg');
        const json = err.toJSON();
        expect(json).toEqual({ code: cse.code, message: 'msg' });
    });

    it('toJSON includes data when provided', () => {
        const err = new cse.cls('msg', { detail: 1 });
        const json: SafariConnectorErrorJSON = err.toJSON();
        expect(json).toEqual({ code: cse.code, message: 'msg', data: { detail: 1 } });
    });

    it('JSON.stringify produces the wire shape', () => {
        const err = new cse.cls('msg', { x: 'y' });
        // We deliberately exercise the literal JSON serialize/parse path here
        // because that's what crosses the native-messaging wire. structuredClone
        // would test object cloning, not the wire format we care about.
        // eslint-disable-next-line unicorn/prefer-structured-clone -- testing wire serialization
        const wire = JSON.parse(JSON.stringify(err)) as SafariConnectorErrorJSON;
        expect(wire).toEqual({ code: cse.code, message: 'msg', data: { x: 'y' } });
    });

    it('captures a stack trace', () => {
        const err = new cse.cls('msg');
        expect(typeof err.stack).toBe('string');
        expect(err.stack?.length).toBeGreaterThan(0);
    });
});

describe('InvariantViolationError', () => {
    it('formats message from location + invariant', () => {
        const err = new InvariantViolationError('place', 'thing must hold');
        expect(err.message).toBe('Invariant violated in place: thing must hold');
        expect(err.code).toBe(ErrorCode.InvariantViolation);
        expect(err.name).toBe('InvariantViolationError');
    });

    it('falls back to {location, invariant} as data when none supplied', () => {
        const err = new InvariantViolationError('place', 'thing');
        expect(err.data).toEqual({ location: 'place', invariant: 'thing' });
    });

    it('honors explicit data argument', () => {
        const err = new InvariantViolationError('place', 'thing', { extra: 1 });
        expect(err.data).toEqual({ extra: 1 });
    });

    it('toJSON includes the data field', () => {
        const err = new InvariantViolationError('place', 'thing');
        expect(err.toJSON()).toEqual({
            code:    ErrorCode.InvariantViolation,
            message: 'Invariant violated in place: thing',
            data:    { location: 'place', invariant: 'thing' },
        });
    });
});

describe('SafariConnectorError direct', () => {
    it('still works as a plain typed throw', () => {
        const err = new SafariConnectorError('x', ErrorCode.InternalError, { foo: 1 });
        expect(err.code).toBe(ErrorCode.InternalError);
        expect(err.toJSON()).toEqual({ code: ErrorCode.InternalError, message: 'x', data: { foo: 1 } });
    });
});

describe('L-01: toJSON promotes string-valued `data.requires` to a top-level sibling', () => {
    it('lifts requires out of data and strips it from data when other keys remain', () => {
        const err = new SafariConnectorError('msg', ErrorCode.NotSupported, {
            tool:     'resize_window',
            requires: 'native_bridge',
        });
        expect(err.toJSON()).toEqual({
            code:     ErrorCode.NotSupported,
            message:  'msg',
            requires: 'native_bridge',
            data:     { tool: 'resize_window' },
        });
    });

    it('drops the empty data bag entirely when requires was the only key', () => {
        const err = new SafariConnectorError('msg', ErrorCode.NotSupported, { requires: 'native_bridge' });
        expect(err.toJSON()).toEqual({
            code:     ErrorCode.NotSupported,
            message:  'msg',
            requires: 'native_bridge',
        });
    });

    it('leaves non-string `requires` nested in data untouched (schema strictness)', () => {
        // A non-string `requires` shouldn't silently disappear from `data` —
        // the wire schema for the top-level `requires` is `z.string().optional()`
        // so promoting a non-string would corrupt the envelope. We keep it
        // inside `data` so the validation error surfaces the bug.
        const err = new SafariConnectorError('msg', ErrorCode.NotSupported, { requires: 42 });
        expect(err.toJSON()).toEqual({
            code:    ErrorCode.NotSupported,
            message: 'msg',
            data:    { requires: 42 },
        });
    });

    it('passes data through unchanged when no requires key is present', () => {
        const err = new SafariConnectorError('msg', ErrorCode.NotSupported, { tool: 'x' });
        expect(err.toJSON()).toEqual({
            code:    ErrorCode.NotSupported,
            message: 'msg',
            data:    { tool: 'x' },
        });
    });

    it('does not lift requires from non-object data (string, array, primitive)', () => {
        // The lift only inspects plain objects; everything else passes
        // through untouched.
        const arrErr = new SafariConnectorError('msg', ErrorCode.InternalError, ['requires', 'native_bridge']);
        expect(arrErr.toJSON()).toEqual({
            code:    ErrorCode.InternalError,
            message: 'msg',
            data:    ['requires', 'native_bridge'],
        });
        const strErr = new SafariConnectorError('msg', ErrorCode.InternalError, 'opaque');
        expect(strErr.toJSON()).toEqual({
            code:    ErrorCode.InternalError,
            message: 'msg',
            data:    'opaque',
        });
    });
});

describe('ErrorCode constants', () => {
    it('matches the documented wire values', () => {
        // L-02 cluster-1 additions: `RefUnknown` + `RefStale` split the
        // legacy `InvalidRef` umbrella into "no map entry" vs "map entry
        // but DOM gone" — see `src/errors/codes.ts` doc-comments for the
        // recovery semantics.
        expect(ErrorCode).toEqual({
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
            RefUnknown:         'ref_unknown',
            RefStale:           'ref_stale',
            InvalidState:       'invalid_state',
            TabMismatch:        'tab_mismatch',
            InvalidUrl:         'invalid_url',
            TabActivationLost:  'tab_activation_lost',
        });
    });
});
