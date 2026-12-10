import { afterEach, describe, expect, it } from 'bun:test';
import {
    CUT_RESULT_STRING_MAX_BYTES,
    FILE_FIELDS_RESERVE_BYTES,
    type InlineReadPage,
    READ_PAGE_INLINE_MAX_BYTES,
    type ReadPageNode,
    cutJsonString,
    fitInlineReadPage,
    utf8ByteLength
} from '@/extension/dom/inline-fit';
import { INLINE_RESULT_MAX_BYTES } from '@/shared';

const encoder = new TextEncoder();
function bytes(s: string): number {
    return encoder.encode(s).length;
}

let nextRef = 0;
function node(name: string, children: ReadPageNode[] = []): ReadPageNode {
    nextRef += 1;
    return { refId: `ref_${nextRef.toString()}`, tagName: 'DIV', role: 'generic', name, attributes: {}, children };
}

function walked(root: ReadPageNode | null, extra: Partial<InlineReadPage> = {}): Omit<InlineReadPage, 'chars'> {
    return { root, truncated: false, url: 'https://x.com/', title: 'X', ...extra };
}

/** Every node of `root` in level order. */
function levelOrder(root: ReadPageNode): ReadPageNode[] {
    const out = [root];
    // The iterator sees nodes appended while it runs.
    for(const n of out) {
        out.push(...n.children);
    }
    return out;
}

describe('inline-fit constants', () => {
    it('reserves 1,000 bytes of the inline limit for the file fields', () => {
        expect(FILE_FIELDS_RESERVE_BYTES).toBe(1000);
        expect(READ_PAGE_INLINE_MAX_BYTES).toBe(INLINE_RESULT_MAX_BYTES - 1000);
    });
});

describe('utf8ByteLength', () => {
    it('matches TextEncoder for ASCII, 2-, 3- and 4-byte characters', () => {
        for(const s of ['', 'abc', 'é', 'ß¿', '漢字', '😀', 'a😀漢é', '\u0000\u007F\u0080߿ࠀ￿']) {
            expect(utf8ByteLength(s)).toBe(bytes(s));
        }
    });

    it('counts a lone surrogate as 3 bytes, like TextEncoder', () => {
        expect(utf8ByteLength('\uD800')).toBe(bytes('\uD800'));
        expect(utf8ByteLength('a\uDC00b')).toBe(bytes('a\uDC00b'));
        expect(utf8ByteLength('\uD83D')).toBe(3);
    });
});

describe('cutJsonString', () => {
    it('returns a string whose JSON content fits unchanged', () => {
        expect(cutJsonString('hello', 5)).toBe('hello');
    });

    it('cuts at a code-point boundary and appends an ellipsis within the budget', () => {
        const cut = cutJsonString('😀'.repeat(100), 20);
        expect(cut.endsWith('…')).toBe(true);
        expect(bytes(JSON.stringify(cut)) - 2).toBeLessThanOrEqual(20);
        // 4 emoji (16 bytes) + ellipsis (3 bytes); never half an emoji.
        expect(cut).toBe(`${'😀'.repeat(4)}…`);
    });

    it('counts JSON escapes', () => {
        const cut = cutJsonString('\u0001'.repeat(100), 20);
        // Each control character is a 6-byte \u0001 escape.
        expect(cut).toBe(`${'\u0001'.repeat(2)}…`);
    });
});

describe('fitInlineReadPage', () => {
    afterEach(() => {
        nextRef = 0;
    });

    it('returns a result that fits unchanged, byte for byte', () => {
        const root = node('root', [node('a'), node('b', [node('b1')])]);
        const out = fitInlineReadPage(walked(root), 50_000);
        const chars = JSON.stringify(root).length;
        expect(JSON.stringify(out)).toBe(JSON.stringify({ root, truncated: false, chars, url: 'https://x.com/', title: 'X' }));
        expect(out.root).toBe(root);
    });

    it('keeps the walker\'s truncated flag on a result that fits', () => {
        const out = fitInlineReadPage(walked(node('root'), { truncated: true }), 50_000);
        expect(out.truncated).toBe(true);
    });

    it('reports chars 2 for no tree', () => {
        expect(fitInlineReadPage(walked(null), 50_000)).toEqual({ root: null, truncated: false, chars: 2, url: 'https://x.com/', title: 'X' });
    });

    it('fits exactly at the byte budget and cuts one byte over it', () => {
        function at(nameLength: number): InlineReadPage {
            const root = node('r', [node('x'.repeat(nameLength))]);
            nextRef = 0;
            return { root, truncated: false, chars: JSON.stringify(root).length, url: 'https://x.com/', title: 'X' };
        }
        // 20,000 keeps `chars` at five digits, as at the budget.
        const base = bytes(JSON.stringify(at(20_000)));
        const exact = 20_000 + READ_PAGE_INLINE_MAX_BYTES - base;
        const atBudget = at(exact);
        expect(bytes(JSON.stringify(atBudget))).toBe(READ_PAGE_INLINE_MAX_BYTES);
        expect(JSON.stringify(fitInlineReadPage(atBudget, 1_000_000))).toBe(JSON.stringify(atBudget));

        const over = fitInlineReadPage(at(exact + 1), 1_000_000);
        expect(over.truncated).toBe(true);
        expect(over.root?.children).toEqual([]);
    });

    it('fits exactly at max_chars and cuts one character over it', () => {
        const root = node('root', [node('a'), node('b')]);
        const chars = JSON.stringify(root).length;
        expect(fitInlineReadPage(walked(root), chars).truncated).toBe(false);
        const cut = fitInlineReadPage(walked(root), chars - 1);
        expect(cut.truncated).toBe(true);
        expect(cut.root?.children.map(c => c.name)).toEqual(['a']);
        expect(cut.chars).toBe(JSON.stringify(cut.root).length);
    });

    it('fits a multi-byte tree under max_chars but over the byte budget by bytes', () => {
        const name = '漢字😀'.repeat(15);
        const root = node('root', Array.from({ length: 250 }, () => node(name)));
        expect(JSON.stringify(root).length).toBeLessThan(50_000);
        expect(bytes(JSON.stringify(root))).toBeGreaterThan(READ_PAGE_INLINE_MAX_BYTES);
        const out = fitInlineReadPage(walked(root), 50_000);
        expect(out.truncated).toBe(true);
        expect(bytes(JSON.stringify(out))).toBeLessThanOrEqual(READ_PAGE_INLINE_MAX_BYTES);
        // Nearly full: fewer than one more child would have fitted.
        expect(bytes(JSON.stringify(out))).toBeGreaterThan(READ_PAGE_INLINE_MAX_BYTES - bytes(JSON.stringify(node(name))) - 10);
        expect(out.chars).toBe(JSON.stringify(out.root).length);
        expect(out.root?.children.every(c => c.name === name)).toBe(true);
    });

    it('keeps whole levels in order and a document-order prefix of the last one', () => {
        const root = node('root', [
            node('a', [node('a1'), node('a2'), node('a3')]),
            node('b', [node('b1'), node('b2')]),
        ]);
        const all = levelOrder(root);
        // Room for root, a, b, a1, a2 only.
        const kept = all.slice(0, 5);
        // Plus two commas (between a and b, and between a1 and a2).
        const budget = kept.reduce((sum, n) => sum + JSON.stringify({ ...n, children: [] }).length, 0) + 2;
        const out = fitInlineReadPage(walked(root), budget);
        expect(out.root?.children.map(c => c.name)).toEqual(['a', 'b']);
        expect(out.root?.children[0]?.children.map(c => c.name)).toEqual(['a1', 'a2']);
        expect(out.root?.children[1]?.children).toEqual([]);
        expect(out.chars).toBe(budget);
        // The input tree is not modified.
        expect(root.children[0]?.children).toHaveLength(3);
    });

    it('stops at a node larger than the budget instead of leaving a gap', () => {
        const root = node('root', [node('small'), node('x'.repeat(60_000)), node('after')]);
        const out = fitInlineReadPage(walked(root), 1_000_000);
        expect(out.truncated).toBe(true);
        expect(out.root?.children.map(c => c.name)).toEqual(['small']);
        expect(bytes(JSON.stringify(out))).toBeLessThanOrEqual(READ_PAGE_INLINE_MAX_BYTES);
    });

    it('replaces a root larger than the budget with a placeholder that keeps its ref', () => {
        const root = node('x'.repeat(60_000), [node('child')]);
        root.attributes = { id: 'big' };
        root.value = 'v';
        const out = fitInlineReadPage(walked(root), 50_000);
        expect(out.truncated).toBe(true);
        expect(out.root).toEqual({ refId: root.refId, tagName: 'DIV', role: 'generic', name: '', attributes: {}, children: [] });
        expect(out.chars).toBe(JSON.stringify(out.root).length);
    });

    it('cuts the placeholder\'s tagName and role when they alone are huge', () => {
        const root = node('n');
        root.tagName = 'T'.repeat(100_000);
        root.role = 'r'.repeat(100_000);
        const out = fitInlineReadPage(walked(root), 50_000);
        expect(out.root?.refId).toBe(root.refId);
        expect(bytes(out.root?.tagName ?? '')).toBeLessThanOrEqual(256);
        expect(bytes(out.root?.role ?? '')).toBeLessThanOrEqual(256);
        expect(bytes(JSON.stringify(out))).toBeLessThanOrEqual(READ_PAGE_INLINE_MAX_BYTES);
    });

    it('cuts a huge url and title so the tree still fits', () => {
        const root = node('root', [node('a'), node('b')]);
        const url = `https://x.com/?q=${'q'.repeat(100_000)}`;
        const title = '😀\n'.repeat(50_000);
        const out = fitInlineReadPage(walked(root, { url, title }), 50_000);
        expect(out.truncated).toBe(true);
        expect(bytes(JSON.stringify(out))).toBeLessThanOrEqual(READ_PAGE_INLINE_MAX_BYTES);
        expect(out.url.startsWith('https://x.com/?q=qqq')).toBe(true);
        expect(out.url.endsWith('…')).toBe(true);
        expect(bytes(JSON.stringify(out.url)) - 2).toBeLessThanOrEqual(CUT_RESULT_STRING_MAX_BYTES);
        expect(bytes(JSON.stringify(out.title)) - 2).toBeLessThanOrEqual(CUT_RESULT_STRING_MAX_BYTES);
        // The whole (small) tree still fits beside them.
        expect(out.root).toEqual(root);
    });

    it('cuts a huge url with no tree', () => {
        const out = fitInlineReadPage(walked(null, { url: `https://x.com/${'p'.repeat(100_000)}` }), 50_000);
        expect(out.root).toBeNull();
        expect(out.truncated).toBe(true);
        expect(out.chars).toBe(2);
        expect(bytes(JSON.stringify(out))).toBeLessThanOrEqual(READ_PAGE_INLINE_MAX_BYTES);
    });

    it('serialises a 12,000-node tree a bounded number of times', () => {
        const root = node('root', Array.from({ length: 120 }, (_section, i) => node(`section ${i.toString()}`,
            Array.from({ length: 100 }, (_item, j) => node(`item ${i.toString()}.${j.toString()}`)))));
        const nodeCount = levelOrder(root).length;
        expect(nodeCount).toBeGreaterThan(12_000);
        const fullLength = JSON.stringify(root).length;

        const original = JSON.stringify.bind(JSON);
        let calls = 0;
        let serialised = 0;
        JSON.stringify = ((...args: Parameters<typeof JSON.stringify>): string => {
            calls += 1;
            const out = original(...args);
            serialised += out.length;
            return out;
        }) as typeof JSON.stringify;
        let out: InlineReadPage;
        try {
            out = fitInlineReadPage(walked(root), 50_000);
        } finally {
            JSON.stringify = original;
        }
        expect(out.truncated).toBe(true);
        // One full measurement, one own-node pass over the kept nodes plus the
        // first that did not fit, and a few envelopes: never a re-serialisation
        // of the whole tree per removed node.
        expect(calls).toBeLessThanOrEqual(nodeCount + 10);
        expect(serialised).toBeLessThanOrEqual(3 * fullLength);
    });
});
