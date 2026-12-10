import { describe, expect, it } from 'bun:test';
import {
    type PlainReadPageNode,
    serializeTreeWithinBudget
} from '@/extension/dom/full-output';
import { FULL_OUTPUT_MAX } from '@/shared';

describe('FULL_OUTPUT_MAX', () => {
    it('is 5,000,000', () => {
        expect(FULL_OUTPUT_MAX).toBe(5_000_000);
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

    it('cuts in document order, keeps valid JSON, and stays within the character budget', () => {
        const full = serializeTreeWithinBudget(sample, 10_000).json;
        for(let budget = 0; budget <= full.length; budget += 7) {
            const out = serializeTreeWithinBudget(sample, budget);
            // 'null' (4 characters) is the floor when not even the root fits.
            expect(out.json.length).toBeLessThanOrEqual(Math.max(budget, 4));
            const parsed = JSON.parse(out.json) as PlainReadPageNode | null;
            if(parsed !== null) {
                expect(parsed.name).toBe('root');
            }
            expect(out.truncated).toBe(budget < full.length);
        }
    });

    it('drops later siblings before earlier ones (pre-order cut)', () => {
        const full = serializeTreeWithinBudget(sample, 10_000).json;
        const out = serializeTreeWithinBudget(sample, full.length - 10);
        const parsed = JSON.parse(out.json) as PlainReadPageNode;
        expect(out.truncated).toBe(true);
        expect(parsed.children.map(c => c.name)).toEqual(['a', 'b']);
        expect(parsed.children[0]?.children.map(c => c.name)).toEqual(['a1', 'a2']);
    });

    it('measures JS string length, so multi-byte and escaped characters count once per code unit', () => {
        const tree = node('root', [node('中'.repeat(10)), node('"'.repeat(10))]);
        const full = serializeTreeWithinBudget(tree, 10_000).json;
        const out = serializeTreeWithinBudget(tree, full.length);
        expect(out.truncated).toBe(false);
        expect(out.json).toBe(full);
        expect(serializeTreeWithinBudget(tree, full.length - 1).truncated).toBe(true);
    });
});
