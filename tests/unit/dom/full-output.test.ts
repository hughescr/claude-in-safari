import { describe, expect, it } from 'bun:test';
import { scrambleKeys } from '../../helpers/scramble-keys';
import { serializeTreeWithinBudget } from '@/extension/dom/full-output';
import type { InjectedReadPageNode } from '@/extension/dom/injected-read-page';
import { printTreeLines } from '@/extension/dom/tree-lines';
import { FULL_OUTPUT_MAX } from '@/shared';

describe('FULL_OUTPUT_MAX', () => {
    it('is 5,000,000', () => {
        expect(FULL_OUTPUT_MAX).toBe(5_000_000);
    });
});

describe('serializeTreeWithinBudget', () => {
    function node(refId: string, name: string, children: InjectedReadPageNode[] = []): InjectedReadPageNode {
        return { refId, tagName: 'DIV', role: 'div', name, attributes: {}, children };
    }

    // Pre-order: root=1, a=2, a1=3, a2=4, b=5, c=6.
    const sample = node('ref_1', 'root', [
        node('ref_2', 'a', [node('ref_3', 'a1'), node('ref_4', 'a2')]),
        { refId: 'ref_5', tagName: 'DIV', role: 'div', name: 'b', value: 'v', attributes: {}, children: [] },
        node('ref_6', 'c'),
    ]);

    it('emits exactly the JSON of the tree when it fits', () => {
        const out = serializeTreeWithinBudget(sample, 10_000);
        expect(out.truncated).toBe(false);
        expect(JSON.parse(out.json)).toEqual(structuredClone(sample));
    });

    it('is byte-identical to JSON.stringify of the same tree when it fits', () => {
        // The inline tree and the saved file must serialise identically.
        expect(serializeTreeWithinBudget(sample, 10_000).json).toBe(JSON.stringify(sample));
    });

    it('emits state between attributes and children, byte-identical to JSON.stringify', () => {
        const withState: InjectedReadPageNode = {
            refId:      'ref_1',
            tagName:    'BODY',
            role:       'body',
            name:       '',
            attributes: {},
            state:      { scroll: { x: 0, y: 40, scrollWidth: 800, scrollHeight: 2000, clientWidth: 800, clientHeight: 600 } },
            children:   [{
                refId:      'ref_2',
                tagName:    'INPUT',
                role:       'input',
                name:       '',
                attributes: { type: 'checkbox' },
                state:      { checked: true, 'aria-expanded': 'false' },
                children:   [],
            }],
        };
        const out = serializeTreeWithinBudget(withState, 10_000);

        expect(out.truncated).toBe(false);
        expect(out.json).toBe(JSON.stringify(withState));
        expect(Object.keys(JSON.parse(out.json) as object)).toEqual(['refId', 'tagName', 'role', 'name', 'attributes', 'state', 'children']);
    });

    it('writes nested objects in canonical key order whatever order they arrive in, as the line printer does', () => {
        const input: InjectedReadPageNode = {
            refId:      'ref_1',
            tagName:    'INPUT',
            role:       'input',
            name:       '',
            attributes: { id: 'agree', type: 'checkbox' },
            state:      { checked: true, 'aria-expanded': 'false', scroll: { x: 0, y: 0, scrollWidth: 2056, scrollHeight: 1238, clientWidth: 2056, clientHeight: 1238 } },
            children:   [],
        };
        const expected = JSON.stringify(input);
        for(let seed = 0; seed < 6; seed += 1) {
            const scrambled = scrambleKeys(input, seed) as InjectedReadPageNode;
            expect(serializeTreeWithinBudget(scrambled, 10_000).json).toBe(expected);
            expect(printTreeLines(scrambled, 10_000).text).toBe(JSON.stringify({ ...input, children: undefined }));
        }
    });

    it('counts state against the budget', () => {
        const heavy: InjectedReadPageNode = {
            refId:      'ref_1',
            tagName:    'DIV',
            role:       'div',
            name:       '',
            attributes: {},
            state:      { selectedText: 's'.repeat(500) },
            children:   [],
        };
        expect(serializeTreeWithinBudget(heavy, 400)).toEqual({ json: 'null', truncated: true });
        expect(serializeTreeWithinBudget(heavy, 10_000).json).toBe(JSON.stringify(heavy));
    });

    it('keeps every ref', () => {
        const out = serializeTreeWithinBudget(sample, 10_000);
        const refs = [...out.json.matchAll(/"refId":"(ref_\d+)"/g)].map(m => m[1]);
        expect(refs).toEqual(['ref_1', 'ref_2', 'ref_3', 'ref_4', 'ref_5', 'ref_6']);
    });

    it('emits refId first in every node, with value before attributes', () => {
        const withValue: InjectedReadPageNode = {
            refId:      'ref_9',
            tagName:    'INPUT',
            role:       'input',
            name:       'q',
            value:      'typed',
            attributes: { type: 'text' },
            children:   [],
        };
        const out = serializeTreeWithinBudget(withValue, 10_000);

        expect(out.json.startsWith('{"refId":"ref_9",')).toBe(true);
        expect(Object.keys(JSON.parse(out.json) as object)).toEqual(['refId', 'tagName', 'role', 'name', 'value', 'attributes', 'children']);
        expect(out.json).toBe(JSON.stringify(withValue));

        // In a nested tree every node opens with its refId.
        const nested = serializeTreeWithinBudget(sample, 10_000).json;
        expect(nested.match(/\{"refId":/g)).toHaveLength(6);
        expect(nested.match(/\{"/g)).toHaveLength(6);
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
            const parsed = JSON.parse(out.json) as InjectedReadPageNode | null;
            if(parsed !== null) {
                expect(parsed.name).toBe('root');
                // A cut tree still carries its refs.
                expect(parsed.refId).toBe('ref_1');
            }
            expect(out.truncated).toBe(budget < full.length);
        }
    });

    it('drops later siblings before earlier ones (pre-order cut), keeping refs on what survives', () => {
        const full = serializeTreeWithinBudget(sample, 10_000).json;
        const out = serializeTreeWithinBudget(sample, full.length - 10);
        const parsed = JSON.parse(out.json) as InjectedReadPageNode;
        expect(out.truncated).toBe(true);
        expect(parsed.children.map(c => c.name)).toEqual(['a', 'b']);
        expect(parsed.children[0]?.children.map(c => c.name)).toEqual(['a1', 'a2']);
        expect(parsed.children.map(c => c.refId)).toEqual(['ref_2', 'ref_5']);
        expect(parsed.children[0]?.children.map(c => c.refId)).toEqual(['ref_3', 'ref_4']);
    });

    it('measures JS string length, so multi-byte and escaped characters count once per code unit', () => {
        const tree = node('ref_1', 'root', [node('ref_2', '中'.repeat(10)), node('ref_3', '"'.repeat(10))]);
        const full = serializeTreeWithinBudget(tree, 10_000).json;
        const out = serializeTreeWithinBudget(tree, full.length);
        expect(out.truncated).toBe(false);
        expect(out.json).toBe(full);
        expect(serializeTreeWithinBudget(tree, full.length - 1).truncated).toBe(true);
    });

    it('yields "null" flagged truncated when the root alone does not fit the budget (defensive floor)', () => {
        // The page function caps every string it emits, so this cannot happen
        // with a real walk; the serialiser still has to be safe on its own.
        const huge = node('ref_1', 'x'.repeat(FULL_OUTPUT_MAX + 1));

        expect(serializeTreeWithinBudget(huge, FULL_OUTPUT_MAX)).toEqual({ json: 'null', truncated: true });
    });

    it('counts the refId toward the budget: a longer ref no longer fits the same budget', () => {
        const short = node('ref_1', '');
        const long = node('ref_1000000001', '');
        const budget = JSON.stringify(short).length;

        expect(serializeTreeWithinBudget(short, budget)).toEqual({ json: JSON.stringify(short), truncated: false });
        expect(serializeTreeWithinBudget(long, budget)).toEqual({ json: 'null', truncated: true });
    });
});
