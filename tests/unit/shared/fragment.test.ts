import { describe, expect, it } from 'bun:test';
import { EnvelopeParseError } from '@/errors';
import {
    decodeEnvelopeBytes,
    encodeEnvelopeBytes,
    envelopeRouteUuid,
    type Fragment,
    FRAGMENT_MAX_DATA_BYTES,
    FRAGMENT_MAX_ID_LENGTH,
    FRAGMENT_MAX_INCOMPLETE_SETS,
    FRAGMENT_MESSAGE_CEILING_BYTES,
    FRAGMENT_REASSEMBLY_TIMEOUT_MS,
    FRAGMENT_SLICE_BYTES,
    FragmentReassembler,
    FragmentSizeError,
    PROTOCOL_VERSION,
    splitMessage,
    UNDIRECTED_MCP_UUID,
    zodFragment
} from '@/shared';

const UUID = 'A1B2C3D4E5F6';
const OTHER = 'B1B2C3D4E5F6';

function bytesOf(length: number, seed = 7): Uint8Array {
    const out = new Uint8Array(length);
    for(let i = 0; i < length; i++) {
        out[i] = (i * 31 + seed) % 251;
    }
    return out;
}

function complete(r: FragmentReassembler, fragments: Fragment[]): Uint8Array | undefined {
    let result: Uint8Array | undefined;
    for(const f of fragments) {
        const outcome = r.accept(f);
        if(outcome.status === 'complete') {
            result = outcome.bytes;
        }
    }
    return result;
}

describe('splitMessage', () => {
    it('sends a small message as one fragment', () => {
        const fragments = splitMessage(bytesOf(10), { id: 'm', mcpUuid: UUID });
        expect(fragments).toHaveLength(1);
        expect(fragments[0]).toMatchObject({ kind: 'fragment', id: 'm', mcpUuid: UUID, seq: 0, total: 1, bytes: 10 });
    });

    it('cuts FRAGMENT_SLICE_BYTES per fragment, the last shorter', () => {
        const message = bytesOf(FRAGMENT_SLICE_BYTES * 2 + 5);
        const fragments = splitMessage(message, { id: 'm', mcpUuid: UUID });
        expect(fragments.map(f => f.seq)).toEqual([0, 1, 2]);
        expect(fragments.every(f => f.total === 3 && f.bytes === message.length)).toBe(true);
        expect(atob(fragments[2]?.data ?? '')).toHaveLength(5);
    });

    it('every fragment it makes satisfies zodFragment', () => {
        const fragments = splitMessage(bytesOf(FRAGMENT_SLICE_BYTES + 1), { id: 'm', mcpUuid: UUID });
        expect(fragments.every(f => zodFragment.safeParse(f).success)).toBe(true);
    });

    it('refuses an empty message and one over the ceiling', () => {
        expect(() => splitMessage(new Uint8Array(0), { id: 'm', mcpUuid: UUID })).toThrow(FragmentSizeError);
        expect(() => splitMessage(bytesOf(11), { id: 'm', mcpUuid: UUID, ceiling: 10 })).toThrow(FragmentSizeError);
    });
});

describe('FragmentReassembler', () => {
    it('reassembles many fragments out of order, byte-exactly', () => {
        const message = bytesOf(FRAGMENT_SLICE_BYTES * 4 + 123);
        const fragments = splitMessage(message, { id: 'm', mcpUuid: UUID });
        const shuffled = [fragments[3], fragments[0], fragments[4], fragments[2], fragments[1]].filter(f => f !== undefined);
        expect(complete(new FragmentReassembler(), shuffled)).toEqual(message);
    });

    it('restores a multi-byte character split across a fragment boundary', () => {
        const text = '€€€ 🎉 ü';
        const message = new TextEncoder().encode(text);
        const fragments = splitMessage(message, { id: 'm', mcpUuid: UUID, sliceBytes: 2 });
        const bytes = complete(new FragmentReassembler(), fragments.toReversed());
        expect(new TextDecoder().decode(bytes)).toBe(text);
    });

    it('ignores an identical duplicate and rejects a conflicting one', () => {
        const fragments = splitMessage(bytesOf(6), { id: 'm', mcpUuid: UUID, sliceBytes: 3 });
        const r = new FragmentReassembler();
        const first = fragments[0];
        if(first === undefined) {
            throw new RangeError('no fragment');
        }
        expect(r.accept(first).status).toBe('pending');
        expect(r.accept(first).status).toBe('duplicate');
        expect(r.accept({ ...first, data: btoa('xyz') })).toMatchObject({ status: 'rejected', reason: 'conflicting_duplicate' });
        expect(r.pendingCount).toBe(0);
    });

    it('keys sets by (mcpUuid, id)', () => {
        const a = splitMessage(bytesOf(4, 1), { id: 'same', mcpUuid: UUID, sliceBytes: 2 });
        const b = splitMessage(bytesOf(4, 2), { id: 'same', mcpUuid: OTHER, sliceBytes: 2 });
        const r = new FragmentReassembler();
        expect(r.accept(a[0]).status).toBe('pending');
        expect(r.accept(b[1]).status).toBe('pending');
        expect(r.accept(a[1])).toMatchObject({ status: 'complete', bytes: bytesOf(4, 1) });
        expect(r.accept(b[0])).toMatchObject({ status: 'complete', bytes: bytesOf(4, 2) });
    });

    it('discards a set after the timeout without a new fragment (injected clock)', () => {
        let now = 0;
        const r = new FragmentReassembler({ now: () => now });
        const fragments = splitMessage(bytesOf(4), { id: 'm', mcpUuid: UUID, sliceBytes: 2 });
        r.accept(fragments[0]);
        now = FRAGMENT_REASSEMBLY_TIMEOUT_MS - 1;
        expect(r.expire()).toBe(0);
        now = FRAGMENT_REASSEMBLY_TIMEOUT_MS;
        expect(r.expire()).toBe(1);
        expect(r.pendingCount).toBe(0);
        // The missing fragment alone now starts a new, incomplete set.
        expect(r.accept(fragments[1]).status).toBe('pending');
    });

    it('a new fragment resets the timeout', () => {
        let now = 0;
        const r = new FragmentReassembler({ now: () => now });
        const fragments = splitMessage(bytesOf(6), { id: 'm', mcpUuid: UUID, sliceBytes: 2 });
        r.accept(fragments[0]);
        now = FRAGMENT_REASSEMBLY_TIMEOUT_MS - 1;
        r.accept(fragments[1]);
        now = FRAGMENT_REASSEMBLY_TIMEOUT_MS + 10;
        expect(r.expire()).toBe(0);
        expect(r.accept(fragments[2]).status).toBe('complete');
    });

    it('discardSession drops only that session; clear drops everything', () => {
        const r = new FragmentReassembler();
        r.accept(splitMessage(bytesOf(4), { id: 'a', mcpUuid: UUID, sliceBytes: 2 })[0]);
        r.accept(splitMessage(bytesOf(4), { id: 'b', mcpUuid: OTHER, sliceBytes: 2 })[0]);
        expect(r.discardSession(UUID)).toBe(1);
        expect(r.pendingCount).toBe(1);
        r.clear();
        expect(r.pendingCount).toBe(0);
    });

    it('rejects a fragment whose bytes exceed the ceiling', () => {
        const r = new FragmentReassembler();
        const outcome = r.accept({
            kind:    'fragment',
            id:      'm',
            mcpUuid: UUID,
            seq:     0,
            total:   Math.ceil((FRAGMENT_MESSAGE_CEILING_BYTES + 1) / FRAGMENT_MAX_DATA_BYTES),
            bytes:   FRAGMENT_MESSAGE_CEILING_BYTES + 1,
            data:    btoa('a'),
        });
        expect(outcome).toMatchObject({ status: 'rejected', reason: 'over_ceiling' });
    });

    it('rejects an oversize fragment', () => {
        const big = bytesOf(FRAGMENT_MAX_DATA_BYTES + 1);
        const [fragment] = splitMessage(big, { id: 'm', mcpUuid: UUID, sliceBytes: big.length });
        if(fragment === undefined) {
            throw new RangeError('no fragment');
        }
        const outcome = new FragmentReassembler().accept({ ...fragment, total: 2 });
        expect(outcome).toMatchObject({ status: 'rejected', reason: 'oversize_data' });
    });

    it('holds at most FRAGMENT_MAX_INCOMPLETE_SETS incomplete messages by default', () => {
        const r = new FragmentReassembler();
        for(let i = 0; i < FRAGMENT_MAX_INCOMPLETE_SETS; i++) {
            r.accept(splitMessage(bytesOf(4), { id: `s${i.toString()}`, mcpUuid: UUID, sliceBytes: 2 })[0]);
        }
        expect(r.accept(splitMessage(bytesOf(4), { id: 'over', mcpUuid: UUID, sliceBytes: 2 })[0]))
            .toMatchObject({ status: 'rejected', reason: 'too_many_incomplete' });
    });

    it('refuses an id longer than FRAGMENT_MAX_ID_LENGTH', () => {
        const [fragment] = splitMessage(bytesOf(4), { id: 'x'.repeat(FRAGMENT_MAX_ID_LENGTH + 1), mcpUuid: UUID });
        expect(new FragmentReassembler().accept(fragment)).toMatchObject({ status: 'rejected', reason: 'malformed' });
    });

    it('caps the number of incomplete sets', () => {
        const r = new FragmentReassembler({ maxIncompleteSets: 2 });
        for(const id of ['a', 'b']) {
            expect(r.accept(splitMessage(bytesOf(4), { id, mcpUuid: UUID, sliceBytes: 2 })[0]).status).toBe('pending');
        }
        expect(r.accept(splitMessage(bytesOf(4), { id: 'c', mcpUuid: UUID, sliceBytes: 2 })[0]))
            .toMatchObject({ status: 'rejected', reason: 'too_many_incomplete' });
        expect(r.accept(splitMessage(bytesOf(4), { id: 'd', mcpUuid: UUID })[0]).status).toBe('complete');
    });
});

describe('envelope helpers', () => {
    it('round-trips an envelope through bytes', () => {
        const env = { v: PROTOCOL_VERSION, id: 'x', kind: 'heartbeat', uptimeMs: 1 } as const;
        expect(decodeEnvelopeBytes(encodeEnvelopeBytes(env))).toEqual(env);
    });

    it('throws EnvelopeParseError on invalid UTF-8 or JSON', () => {
        expect(() => decodeEnvelopeBytes(new Uint8Array([0xFF]))).toThrow(EnvelopeParseError);
        expect(() => decodeEnvelopeBytes(new TextEncoder().encode('{'))).toThrow(EnvelopeParseError);
    });

    it('routes undirected lifecycle envelopes to the sentinel', () => {
        expect(envelopeRouteUuid({ v: PROTOCOL_VERSION, id: 'h', kind: 'heartbeat', uptimeMs: 0 })).toBe(UNDIRECTED_MCP_UUID);
        expect(envelopeRouteUuid({ v: PROTOCOL_VERSION, id: 'h', kind: 'hello', extensionVersion: '1', userAgent: 'u' })).toBe(UNDIRECTED_MCP_UUID);
        expect(envelopeRouteUuid({ v: PROTOCOL_VERSION, id: 'h', kind: 'hello', extensionVersion: '1', userAgent: 'u', mcpUuid: UUID })).toBe(UUID);
        expect(envelopeRouteUuid({ v: PROTOCOL_VERSION, id: 'r', kind: 'tool_response', mcpUuid: UUID, ok: true, result: null })).toBe(UUID);
    });
});
