import { describe, expect, it } from 'bun:test';
import { scrambleKeys } from '../../helpers/scramble-keys';
import { type ElementState, SCROLL_KEY_ORDER, STATE_KEY_ORDER } from '@/extension/dom/element-state';
import type { InjectedReadPageNode } from '@/extension/dom/injected-read-page';
import { ATTRIBUTE_KEYS } from '@/extension/dom/node-key-order';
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

describe('canonical key order of nested objects', () => {
    /** Every key of `state`: a compile error here means `STATE_KEY_ORDER` may be missing one. */
    const EVERY_STATE_KEY: Record<keyof ElementState, true> = {
        checked:           true,
        indeterminate:     true,
        disabled:          true,
        readonly:          true,
        required:          true,
        selectedText:      true,
        multiple:          true,
        invalid:           true,
        validationMessage: true,
        contenteditable:   true,
        'aria-expanded':   true,
        'aria-selected':   true,
        'aria-checked':    true,
        'aria-pressed':    true,
        'aria-current':    true,
        'aria-disabled':   true,
        'aria-invalid':    true,
        'aria-busy':       true,
        'aria-haspopup':   true,
        'aria-modal':      true,
        focused:           true,
        open:              true,
        inert:             true,
        hidden:            true,
        scroll:            true,
    };

    const fullState: ElementState = {
        checked:           true,
        indeterminate:     true,
        disabled:          true,
        readonly:          true,
        required:          true,
        selectedText:      ['b', 'a'],
        multiple:          true,
        invalid:           true,
        validationMessage: 'bad',
        contenteditable:   true,
        'aria-expanded':   'true',
        'aria-selected':   'false',
        'aria-checked':    'mixed',
        'aria-pressed':    'true',
        'aria-current':    'page',
        'aria-disabled':   'false',
        'aria-invalid':    'false',
        'aria-busy':       'false',
        'aria-haspopup':   'menu',
        'aria-modal':      'true',
        focused:           true,
        open:              true,
        inert:             true,
        hidden:            true,
        scroll:            { x: 1, y: 2, scrollWidth: 3, scrollHeight: 4, clientWidth: 5, clientHeight: 6 },
    };

    const fullAttributes = Object.fromEntries(ATTRIBUTE_KEYS.map(key => [key, `v-${key}`]));

    function tree(): InjectedReadPageNode {
        return leaf(1, {
            tagName:    'INPUT',
            role:       'input',
            name:       'n',
            value:      'v',
            attributes: fullAttributes,
            state:      fullState,
            children:   [leaf(2, { attributes: { type: 'checkbox', id: 'agree' }, state: { scroll: { y: 0, x: 0, scrollWidth: 2056, scrollHeight: 1238, clientWidth: 2056, clientHeight: 1238 } } })],
        });
    }

    it('lists every state key, once', () => {
        const byName = (a: string, b: string): number => a.localeCompare(b);
        const stateKeys: string[] = [...STATE_KEY_ORDER];
        expect(stateKeys.toSorted(byName)).toEqual(Object.keys(EVERY_STATE_KEY).toSorted(byName));
        expect(new Set(STATE_KEY_ORDER).size).toBe(STATE_KEY_ORDER.length);
        const scrollKeys: string[] = [...SCROLL_KEY_ORDER];
        expect(scrollKeys.toSorted(byName)).toEqual(['clientHeight', 'clientWidth', 'scrollHeight', 'scrollWidth', 'x', 'y']);
    });

    it('prints attributes, state and scroll in their documented order', () => {
        const [first, second] = printTreeLines(tree(), 1_000_000).text.split('\n').map(line => JSON.parse(line) as Record<string, Record<string, unknown>>);
        expect(Object.keys(first?.attributes ?? {})).toEqual([...ATTRIBUTE_KEYS]);
        expect(Object.keys(first?.state ?? {})).toEqual([...STATE_KEY_ORDER]);
        expect(Object.keys(first?.state?.scroll ?? {})).toEqual([...SCROLL_KEY_ORDER]);
        expect(Object.keys(second?.attributes ?? {})).toEqual(['id', 'type']);
        expect(Object.keys(second?.state?.scroll ?? {})).toEqual([...SCROLL_KEY_ORDER]);
        expect(second?.attributes).toEqual({ id: 'agree', type: 'checkbox' });
    });

    it('prints the same text and the same hash whatever order the keys arrive in, at every level', async () => {
        const reference = printTreeLines(tree(), 1_000_000);
        const referenceHash = await hashLines(reference.text);
        for(let seed = 0; seed < 12; seed += 1) {
            const scrambled = scrambleKeys(tree(), seed) as InjectedReadPageNode;
            // The scramble really did reorder: not just a copy.
            expect(Object.keys(scrambled.attributes)).not.toEqual(Object.keys(tree().attributes));
            const printed = printTreeLines(scrambled, 1_000_000);
            expect(printed.text).toBe(reference.text);
            expect(await hashLines(printed.text)).toBe(referenceHash);
        }
    });

    it('is unaffected by the order of the node\'s own keys, and drops children', () => {
        const scrambled = scrambleKeys(tree(), 3) as InjectedReadPageNode;
        expect(Object.keys(scrambled)).not.toEqual(Object.keys(tree()));
        expect(JSON.stringify(nodeFields(scrambled))).toBe(JSON.stringify(nodeFields(tree())));
        expect(Object.keys(nodeFields(scrambled))).toEqual(['refId', 'tagName', 'role', 'name', 'value', 'attributes', 'state']);
    });

    it('puts keys it does not know after the known ones, sorted', () => {
        const node = leaf(1, { attributes: { zeta: '1', title: 't', 'data-b': '2', id: 'i', 'data-a': '3' }, state: { zzz: 'x', checked: true, aaa: 'y' } as ElementState });
        const line = printTreeLines(node, 100_000).text;
        expect(line).toBe('{"refId":"ref_1","tagName":"DIV","role":"div","name":"","attributes":{"id":"i","title":"t","data-a":"3","data-b":"2","zeta":"1"},"state":{"checked":true,"aaa":"y","zzz":"x"}}');
    });

    it('keeps the order of an array value (selectedText) and leaves undefined keys out', () => {
        const node = leaf(1, { state: { selectedText: ['b', 'a'], checked: undefined } });
        expect(printTreeLines(node, 100_000).text).toContain('"state":{"selectedText":["b","a"]}');
    });

    it('orders any nested plain object in a value, at any depth, and keeps an array\'s order', () => {
        const state = {
            checked:      true,
            future:       { zebra: 1, apple: { y: 2, x: [{ b: 1, a: 2 }, 'z', 3] }, mid: null },
            selectedText: ['b', 'a'],
        } as unknown as ElementState;
        const reversed = JSON.parse('{"selectedText":["b","a"],"future":{"mid":null,"apple":{"x":[{"a":2,"b":1},"z",3],"y":2},"zebra":1},"checked":true}') as ElementState;

        const expected = '"state":{"checked":true,"selectedText":["b","a"],"future":{"apple":{"x":[{"a":2,"b":1},"z",3],"y":2},"mid":null,"zebra":1}}';

        expect(printTreeLines(leaf(1, { state }), 100_000).text).toContain(expected);
        expect(printTreeLines(leaf(1, { state: reversed }), 100_000).text).toContain(expected);
    });

    it('keeps the documented order of `scroll` inside a state whose other nested values are sorted', () => {
        const state = { scroll: { clientHeight: 1, y: 2, x: 3, scrollWidth: 4, clientWidth: 5, scrollHeight: 6 }, future: { b: 1, a: 2 } } as unknown as ElementState;

        expect(printTreeLines(leaf(1, { state }), 100_000).text)
            .toContain('"state":{"scroll":{"x":3,"y":2,"scrollWidth":4,"scrollHeight":6,"clientWidth":5,"clientHeight":1},"future":{"a":2,"b":1}}');
    });

    it('keeps a __proto__ key as a key', () => {
        const attributes = JSON.parse('{"__proto__":"p","id":"i"}') as Record<string, string>;
        expect(printTreeLines(leaf(1, { attributes }), 100_000).text).toContain('"attributes":{"id":"i","__proto__":"p"}');
    });
});

describe('hashLines', () => {
    it('is the hex SHA-256 of the text', async () => {
        expect(await hashLines('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
        expect(await hashLines('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });
});
