import { describe, expect, it } from 'bun:test';
import { EnvelopeParseError, ErrorCode } from '@/errors';
import {
    type Envelope,
    type Heartbeat,
    type Hello,
    newId,
    parseEnvelope,
    PROTOCOL_VERSION,
    serializeEnvelope,
    type ToolRequest,
    type ToolResponseErr,
    type ToolResponseOk
} from '@/shared';

const baseId = '00000000-0000-4000-8000-000000000000';

const baseMcpUuid = 'A1B2C3D4E5F6';

const sampleRequest: ToolRequest = {
    v:       PROTOCOL_VERSION,
    id:      baseId,
    kind:    'tool_request',
    mcpUuid: baseMcpUuid,
    tool:    'navigate',
    params:  { url: 'https://example.com', tabId: 1 },
};

const sampleResponseOk: ToolResponseOk = {
    v:       PROTOCOL_VERSION,
    id:      baseId,
    kind:    'tool_response',
    mcpUuid: baseMcpUuid,
    ok:      true,
    result:  { ok: true, navigated: true },
};

const sampleResponseErr: ToolResponseErr = {
    v:       PROTOCOL_VERSION,
    id:      baseId,
    kind:    'tool_response',
    mcpUuid: baseMcpUuid,
    ok:      false,
    error:   {
        code:    ErrorCode.TabNotFound,
        message: 'no such tab',
        data:    { tabId: 99 },
    },
};

const sampleHello: Hello = {
    v:                PROTOCOL_VERSION,
    id:               baseId,
    kind:             'hello',
    extensionVersion: '0.1.0',
    userAgent:        'Mozilla/5.0 (Macintosh) Safari/19',
};

const sampleHeartbeat: Heartbeat = {
    v:        PROTOCOL_VERSION,
    id:       baseId,
    kind:     'heartbeat',
    uptimeMs: 1234,
};

describe('envelope round-trip', () => {
    it.each<[string, Envelope]>([
        ['tool_request',          sampleRequest],
        ['tool_response (ok)',    sampleResponseOk],
        ['tool_response (error)', sampleResponseErr],
        ['hello',                 sampleHello],
        ['heartbeat',             sampleHeartbeat],
    ])('serialize → parse → deepEqual for %s', (_label, env) => {
        const wire = serializeEnvelope(env);
        const parsed = parseEnvelope(JSON.parse(wire));
        expect(parsed).toEqual(env);
    });
});

describe('envelope rejection', () => {
    it('throws EnvelopeParseError on missing kind', () => {
        const bad = { v: PROTOCOL_VERSION, id: baseId, tool: 'navigate', params: {} };
        expect(() => parseEnvelope(bad)).toThrow(EnvelopeParseError);
    });

    it('throws EnvelopeParseError on wrong version', () => {
        const bad = { ...sampleRequest, v: 99 };
        expect(() => parseEnvelope(bad)).toThrow(EnvelopeParseError);
    });

    it('throws EnvelopeParseError on missing id', () => {
        const { id: _id, ...rest } = sampleHeartbeat;
        expect(() => parseEnvelope(rest)).toThrow(EnvelopeParseError);
    });

    it('throws EnvelopeParseError on empty id', () => {
        expect(() => parseEnvelope({ ...sampleHeartbeat, id: '' })).toThrow(EnvelopeParseError);
    });

    it('throws EnvelopeParseError on unknown kind discriminator', () => {
        const bad = { v: PROTOCOL_VERSION, id: baseId, kind: 'mystery_meat' };
        expect(() => parseEnvelope(bad)).toThrow(EnvelopeParseError);
    });

    it('throws EnvelopeParseError on null input', () => {
        expect(() => parseEnvelope(null)).toThrow(EnvelopeParseError);
    });

    it('throws EnvelopeParseError on tool_response with non-boolean ok', () => {
        const bad = { ...sampleResponseOk, ok: 'yes' };
        expect(() => parseEnvelope(bad)).toThrow(EnvelopeParseError);
    });

    it('throws EnvelopeParseError on tool_response_err with unknown code', () => {
        const bad = { ...sampleResponseErr, error: { ...sampleResponseErr.error, code: 'not_a_real_code' } };
        expect(() => parseEnvelope(bad)).toThrow(EnvelopeParseError);
    });

    it('throws EnvelopeParseError on tool_request missing tool field', () => {
        const { tool: _tool, ...rest } = sampleRequest;
        expect(() => parseEnvelope(rest)).toThrow(EnvelopeParseError);
    });

    it('throws EnvelopeParseError on heartbeat with negative uptime', () => {
        expect(() => parseEnvelope({ ...sampleHeartbeat, uptimeMs: -1 })).toThrow(EnvelopeParseError);
    });

    it('thrown EnvelopeParseError exposes Zod issues in data', () => {
        try {
            parseEnvelope({ kind: 'unknown' });
            expect.unreachable();
        } catch (err) {
            expect(err).toBeInstanceOf(EnvelopeParseError);
            const data = (err as EnvelopeParseError).data;
            expect(data).toMatchObject({ issues: expect.any(Array) });
        }
    });
});

describe('newId', () => {
    it('returns a UUID v4 string', () => {
        const id = newId();
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it('returns distinct values across calls', () => {
        const a = newId();
        const b = newId();
        expect(a).not.toBe(b);
    });
});
