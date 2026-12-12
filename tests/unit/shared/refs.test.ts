import { describe, expect, it } from 'bun:test';
import { RefStaleError, RefUnknownError } from '@/errors';
import { refMissError } from '@/shared';

/**
 * The stale-or-unknown rule at its boundary. The ref mark is global (every
 * tab, every MCP session), so a live test cannot name "mark + 1" without
 * another allocation raising the mark in between; the e2e suite therefore
 * probes a number far above any mark (`NEVER_ISSUED_REF`), and the exact
 * boundary is pinned here.
 */

describe('refMissError', () => {
    const miss = (issuedUpTo: number, n: number): RefStaleError | RefUnknownError =>
        refMissError('form_input', `ref_${n.toString()}`, 4, issuedUpTo, 'element-not-found');

    it('is ref_stale for the mark itself and every number below it', () => {
        for(const [mark, n] of [[1, 1], [20, 20], [20, 1], [1_000_000, 1_000_000], [1_000_000, 999_999]] as const) {
            const err = miss(mark, n);
            expect(err, `ref_${n.toString()} at mark ${mark.toString()}`).toBeInstanceOf(RefStaleError);
            expect(err.data).toEqual({ ref: `ref_${n.toString()}`, tabId: 4, reason: 'element-not-found' });
        }
    });

    it('is ref_unknown for the number just above the mark, and every number above it', () => {
        for(const [mark, n] of [[0, 1], [20, 21], [20, 22], [1_000_000, 1_000_001], [20, Number.MAX_SAFE_INTEGER]] as const) {
            const err = miss(mark, n);
            expect(err, `ref_${n.toString()} at mark ${mark.toString()}`).toBeInstanceOf(RefUnknownError);
            expect(err.data).toEqual({ ref: `ref_${n.toString()}`, tabId: 4 });
        }
    });

    it('moves with the mark: the number that was unknown is stale once the mark reaches it', () => {
        expect(miss(20, 21)).toBeInstanceOf(RefUnknownError);
        expect(miss(21, 21)).toBeInstanceOf(RefStaleError);
        expect(miss(21, 22)).toBeInstanceOf(RefUnknownError);
    });

    it('names the location and the ref in the message', () => {
        expect(miss(20, 20).message).toContain('form_input: ref "ref_20" is stale');
        expect(miss(20, 21).message).toBe('form_input: ref "ref_21" was never issued');
    });
});
