/**
 * Direct exercises of the per-variant Zod schemas exported from `@/shared`.
 *
 * The aggregate `parseEnvelope` covers the discriminated-union surface, but
 * downstream code (e.g. the contract-tests phase) imports the individual
 * schemas to validate just one variant at a time. These tests pin that
 * behaviour and double as the canonical "this export is consumed" anchor for
 * tooling like knip.
 */
import { describe, expect, it } from 'bun:test';
import { ErrorCode } from '@/errors';
import {
    PROTOCOL_VERSION,
    zodEnvelope,
    zodHeartbeat,
    zodHello,
    zodMcpUuid,
    zodToolRequest,
    zodToolResponse,
    zodToolResponseErr,
    zodToolResponseOk
} from '@/shared';

const id = '11111111-1111-4111-8111-111111111111';
const mcpUuid = 'A1B2C3D4E5F6';

describe('zodMcpUuid', () => {
    it('accepts a valid 12-char Crockford base-32 string', () => {
        expect(zodMcpUuid.safeParse('A1B2C3D4E5F6').success).toBe(true);
        expect(zodMcpUuid.safeParse('0123456789AB').success).toBe(true);
        expect(zodMcpUuid.safeParse('HJKMNPQRSTVW').success).toBe(true);
        expect(zodMcpUuid.safeParse('XYZ012345678').success).toBe(true);
    });

    it('rejects strings with excluded characters (I, L, O, U)', () => {
        expect(zodMcpUuid.safeParse('A1B2C3D4E5FI').success).toBe(false);
        expect(zodMcpUuid.safeParse('A1B2C3D4E5FL').success).toBe(false);
        expect(zodMcpUuid.safeParse('A1B2C3D4E5FO').success).toBe(false);
        expect(zodMcpUuid.safeParse('A1B2C3D4E5FU').success).toBe(false);
    });

    it('rejects strings of wrong length', () => {
        expect(zodMcpUuid.safeParse('A1B2C3D4E5').success).toBe(false);   // 10 chars
        expect(zodMcpUuid.safeParse('A1B2C3D4E5F6G7').success).toBe(false); // 14 chars
        expect(zodMcpUuid.safeParse('').success).toBe(false);
    });

    it('rejects lowercase characters', () => {
        expect(zodMcpUuid.safeParse('a1b2c3d4e5f6').success).toBe(false);
    });
});

describe('zodToolRequest', () => {
    it('accepts a valid request', () => {
        const r = zodToolRequest.safeParse({
            v: PROTOCOL_VERSION, id, kind: 'tool_request', mcpUuid, tool: 'navigate', params: {},
        });
        expect(r.success).toBe(true);
    });

    it('rejects a request missing mcpUuid', () => {
        const r = zodToolRequest.safeParse({
            v: PROTOCOL_VERSION, id, kind: 'tool_request', tool: 'navigate', params: {},
        });
        expect(r.success).toBe(false);
    });

    it('rejects a request with invalid mcpUuid (wrong length)', () => {
        const r = zodToolRequest.safeParse({
            v: PROTOCOL_VERSION, id, kind: 'tool_request', mcpUuid: 'SHORT', tool: 'navigate', params: {},
        });
        expect(r.success).toBe(false);
    });

    it('rejects an empty tool name', () => {
        const r = zodToolRequest.safeParse({
            v: PROTOCOL_VERSION, id, kind: 'tool_request', mcpUuid, tool: '', params: {},
        });
        expect(r.success).toBe(false);
    });
});

describe('zodToolResponseOk and zodToolResponseErr', () => {
    it('accepts an ok response via the ok schema', () => {
        const r = zodToolResponseOk.safeParse({
            v: PROTOCOL_VERSION, id, kind: 'tool_response', mcpUuid, ok: true, result: {},
        });
        expect(r.success).toBe(true);
    });

    it('rejects an ok response missing mcpUuid', () => {
        const r = zodToolResponseOk.safeParse({
            v: PROTOCOL_VERSION, id, kind: 'tool_response', ok: true, result: {},
        });
        expect(r.success).toBe(false);
    });

    it('accepts an err response via the err schema', () => {
        const r = zodToolResponseErr.safeParse({
            v:     PROTOCOL_VERSION,
            id,
            kind:  'tool_response',
            mcpUuid,
            ok:    false,
            error: { code: ErrorCode.InvalidParams, message: 'no' },
        });
        expect(r.success).toBe(true);
    });

    it('zodToolResponse discriminates on ok', () => {
        const ok = zodToolResponse.safeParse({
            v: PROTOCOL_VERSION, id, kind: 'tool_response', mcpUuid, ok: true, result: 1,
        });
        expect(ok.success).toBe(true);
        const err = zodToolResponse.safeParse({
            v:     PROTOCOL_VERSION, id, kind:  'tool_response', mcpUuid, ok:    false,
            error: { code: ErrorCode.InternalError, message: 'x' },
        });
        expect(err.success).toBe(true);
    });

    it('zodToolResponseOk rejects an err-shaped payload', () => {
        const r = zodToolResponseOk.safeParse({
            v:     PROTOCOL_VERSION, id, kind:  'tool_response', mcpUuid, ok:    false,
            error: { code: ErrorCode.InternalError, message: 'x' },
        });
        expect(r.success).toBe(false);
    });
});

describe('zodHello and zodHeartbeat', () => {
    it('accepts a valid hello', () => {
        const r = zodHello.safeParse({
            v:                PROTOCOL_VERSION,
            id,
            kind:             'hello',
            extensionVersion: '0.1.0',
            userAgent:        'ua',
        });
        expect(r.success).toBe(true);
    });

    it('rejects a hello with empty userAgent', () => {
        const r = zodHello.safeParse({
            v:                PROTOCOL_VERSION,
            id,
            kind:             'hello',
            extensionVersion: '0.1.0',
            userAgent:        '',
        });
        expect(r.success).toBe(false);
    });

    it('accepts a valid heartbeat', () => {
        const r = zodHeartbeat.safeParse({
            v: PROTOCOL_VERSION, id, kind: 'heartbeat', uptimeMs: 0,
        });
        expect(r.success).toBe(true);
    });

    it('rejects a heartbeat with non-integer uptime', () => {
        const r = zodHeartbeat.safeParse({
            v: PROTOCOL_VERSION, id, kind: 'heartbeat', uptimeMs: 1.5,
        });
        expect(r.success).toBe(false);
    });
});

describe('zodEnvelope', () => {
    it('accepts each variant', () => {
        const variants: unknown[] = [
            { v: PROTOCOL_VERSION, id, kind: 'tool_request', mcpUuid, tool: 'navigate', params: {} },
            { v: PROTOCOL_VERSION, id, kind: 'tool_response', mcpUuid, ok: true, result: 1 },
            { v: PROTOCOL_VERSION, id, kind: 'tool_response', mcpUuid, ok: false, error: { code: ErrorCode.InternalError, message: 'x' } },
            { v: PROTOCOL_VERSION, id, kind: 'hello', extensionVersion: '0.1.0', userAgent: 'ua' },
            { v: PROTOCOL_VERSION, id, kind: 'heartbeat', uptimeMs: 0 },
        ];
        for(const v of variants) {
            expect(zodEnvelope.safeParse(v).success).toBe(true);
        }
    });
});
