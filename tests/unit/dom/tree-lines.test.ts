import { describe, expect, it } from 'bun:test';
import type { InjectedReadPageNode } from '@/extension/dom/injected-read-page';
import { hashLines, nodeFields, printTreeLines } from '@/extension/dom/tree-lines';

function leaf(n: number, extra: Partial<InjectedReadPageNode> = {}): InjectedReadPageNode {
    return { refId: `ref_${n.toString()}`, tagName: 'DIV', role: 'div', name: '', attributes: {}, children: [], ...extra };
}

/** U+2028 LINE SEPARATOR: not a line break to `split('\n')`, nor escaped by `JSON.stringify`. */
const LINE_SEPARATOR = String.fromCodePoint(0x20_28);

describe('printTreeLines', () => {
    it('prints one line per node in document order, two spaces per level of depth', () => {
        const tree = leaf(1, {
            tagName:  'BODY',
            role:     'body',
            children: [leaf(2, { children: [leaf(3)] }), leaf(4)],
        });
        const printed = printTreeLines(tree, 100_000);
        expect(printed.text.split('\n')).toEqual([
            '{"refId":"ref_1","tagName":"BODY","role":"body","name":"","attributes":{}}',
            '  {"refId":"ref_2","tagName":"DIV","role":"div","name":"","attributes":{}}',
            '    {"refId":"ref_3","tagName":"DIV","role":"div","name":"","attributes":{}}',
            '  {"refId":"ref_4","tagName":"DIV","role":"div","name":"","attributes":{}}',
        ]);
        expect(printed.lineCount).toBe(4);
        expect(printed.truncated).toBe(false);
    });

    it('keeps the tree key order (value before attributes, state after them) and drops children', () => {
        const node = leaf(7, {
            tagName:    'INPUT',
            role:       'input',
            name:       'Agree',
            state:      { checked: true },
            attributes: { type: 'checkbox' },
            value:      'on',
        });
        const [line] = printTreeLines(node, 100_000).text.split('\n');
        expect(Object.keys(JSON.parse(line ?? '{}') as object)).toEqual(['refId', 'tagName', 'role', 'name', 'value', 'attributes', 'state']);
        expect(line).toBe('{"refId":"ref_7","tagName":"INPUT","role":"input","name":"Agree","value":"on","attributes":{"type":"checkbox"},"state":{"checked":true}}');
        expect(nodeFields(node)).not.toHaveProperty('children');
    });

    it('keeps one line per node whatever the values hold: line breaks are escaped', () => {
        const name = 'two\nlines\r\nand a\ttab';
        const tree = leaf(1, { children: [leaf(2, { name, value: `a${LINE_SEPARATOR}b` })] });
        const printed = printTreeLines(tree, 100_000);
        const lines = printed.text.split('\n');
        expect(lines).toHaveLength(2);
        expect(printed.lineCount).toBe(2);
        expect(lines[1]).toContain(String.raw`"name":"two\nlines\r\nand a\ttab"`);
        expect(JSON.parse(lines[1] ?? '{}') as object).toMatchObject({ name, value: `a${LINE_SEPARATOR}b` });
    });

    it('cuts on a line boundary: a line that does not fit is left out with every line after it', () => {
        const tree = leaf(1, { children: [leaf(2), leaf(3), leaf(4)] });
        const full = printTreeLines(tree, 100_000);
        const lines = full.text.split('\n');
        // Exactly the first two lines and the newline between them.
        const twoLines = (lines[0] ?? '').length + 1 + (lines[1] ?? '').length;
        const cut = printTreeLines(tree, twoLines);
        expect(cut.text).toBe(lines.slice(0, 2).join('\n'));
        expect(cut.lineCount).toBe(2);
        expect(cut.truncated).toBe(true);
        expect(printTreeLines(tree, twoLines - 1)).toEqual({ text: lines[0] ?? '', lineCount: 1, truncated: true });
        expect(printTreeLines(tree, full.text.length)).toEqual(full);
    });

    it('prints nothing for no tree, and nothing (truncated) when not even the root fits', () => {
        expect(printTreeLines(null, 100)).toEqual({ text: '', lineCount: 0, truncated: false });
        expect(printTreeLines(leaf(1), 10)).toEqual({ text: '', lineCount: 0, truncated: true });
    });
});

describe('hashLines', () => {
    it('is the hex SHA-256 of the text', async () => {
        expect(await hashLines('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
        expect(await hashLines('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });
});
