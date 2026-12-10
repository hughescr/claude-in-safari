import { describe, expect, it } from 'bun:test';
import {
    FULL_OUTPUT_MAX,
    type PlainReadPageNode,
    fullOutputBudget,
    serializeTreeWithinBudget
} from '@/extension/dom/full-output';
import { FRAME_HEADROOM_BYTES, FRAME_MAX_BYTES, jsonWireWeight, wireWeight } from '@/shared';

describe('fullOutputBudget', () => {
    it('is the 5,000,000 cap for a small inline result', () => {
        expect(fullOutputBudget({ text: 'small' })).toBe(FULL_OUTPUT_MAX);
    });

    it('shrinks so inline + full stay inside the 16 MiB frame', () => {
        // A max_chars = 5,000,000 inline read of CJK text: ~15 MB worst case.
        const inline = { name: '中'.repeat(4_900_000) };
        const budget = fullOutputBudget(inline);
        expect(budget).toBeLessThan(FULL_OUTPUT_MAX);
        expect(jsonWireWeight(inline) + budget).toBeLessThanOrEqual(FRAME_MAX_BYTES - FRAME_HEADROOM_BYTES);
    });

    it('defaults the frame share to the whole frame minus headroom', () => {
        const inline = { text: 'x'.repeat(100) };
        expect(fullOutputBudget(inline)).toBe(fullOutputBudget(inline, FRAME_MAX_BYTES - FRAME_HEADROOM_BYTES));
    });

    it('takes a smaller frame share (a batched read) and counts the inline result against it', () => {
        const inline = { text: 'x'.repeat(100) };
        expect(fullOutputBudget(inline, 1_000_000)).toBe(1_000_000 - jsonWireWeight(inline));
        expect(fullOutputBudget(inline, 50)).toBeLessThanOrEqual(0);
    });

    it('goes to zero or below when the inline result alone fills the frame', () => {
        expect(fullOutputBudget({ text: '\u0001'.repeat(3_000_000) })).toBeLessThanOrEqual(0);
    });
});

describe('serializeTreeWithinBudget', () => {
    function node(name: string, children: PlainReadPageNode[] = []): PlainReadPageNode {
        return { tagName: 'DIV', role: 'div', name, attributes: {}, children };
    }

    const sample = node('root', [
        node('a', [node('a1'), node('a2')]),
        { ...node('b'), value: 'v' },
        node('c'),
    ]);

    it('emits exactly the JSON of the tree when it fits', () => {
        const out = serializeTreeWithinBudget(sample, 10_000);
        expect(out.truncated).toBe(false);
        expect(JSON.parse(out.json)).toEqual(structuredClone(sample));
    });

    it('never emits refId or selector keys, even if the input has them', () => {
        const withIds = { ...node('x'), refId: 'ref_1', selector: 'inj_1' } as PlainReadPageNode;
        const out = serializeTreeWithinBudget(withIds, 10_000);
        expect(out.json).not.toContain('refId');
        expect(out.json).not.toContain('selector');
    });

    it('returns null for a null root', () => {
        expect(serializeTreeWithinBudget(null, 10)).toEqual({ json: 'null', truncated: false });
    });

    it('cuts in document order, keeps valid JSON, and stays within budget', () => {
        const full = serializeTreeWithinBudget(sample, 10_000).json;
        for(let budget = 0; budget <= wireWeight(full); budget += 7) {
            const out = serializeTreeWithinBudget(sample, budget);
            // 'null' (weight 4) is the floor when not even the root fits.
            expect(wireWeight(out.json)).toBeLessThanOrEqual(Math.max(budget, 4));
            const parsed = JSON.parse(out.json) as PlainReadPageNode | null;
            if(parsed !== null) {
                expect(parsed.name).toBe('root');
            }
            expect(out.truncated).toBe(budget < wireWeight(full));
        }
    });

    it('drops later siblings before earlier ones (pre-order cut)', () => {
        const full = serializeTreeWithinBudget(sample, 10_000).json;
        const out = serializeTreeWithinBudget(sample, wireWeight(full) - 10);
        const parsed = JSON.parse(out.json) as PlainReadPageNode;
        expect(out.truncated).toBe(true);
        expect(parsed.children.map(c => c.name)).toEqual(['a', 'b']);
        expect(parsed.children[0]?.children.map(c => c.name)).toEqual(['a1', 'a2']);
    });
});
