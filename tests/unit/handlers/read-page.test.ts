import { afterEach, describe, expect, it } from 'bun:test';
import { createPageBrowserApi, type ExecuteScriptDetailsLike, missingTabError } from '../../helpers/mock-browser';
import { isolateRefState, REF_REGISTRY_KEY } from '../../helpers/ref-hwm';
import { scrambleKeys } from '../../helpers/scramble-keys';
import { ErrorCode, InternalError, InvalidParamsError, InvalidRefError, InvalidStateError, RefStaleError, RefUnknownError, TabNotFoundError } from '@/errors';
import { buildFindHandler, buildReadPageHandler, refHwm } from '@/extension/dom';
import { FULL_OUTPUT_MAX, INLINE_RESULT_MAX_BYTES } from '@/shared';

isolateRefState();

// ─────────────────────────────── fixtures ───────────────────────────────────

interface TreeNode {
    refId:      string
    tagName:    string
    role:       string
    name:       string
    value?:     string
    attributes: Record<string, string>
    state?:     object
    children:   TreeNode[]
}

const URL_OF_PAGE = 'https://example.com/';
const encoder = new TextEncoder();

/** A wire node. Key order (refId, tagName, role, name, [value], attributes, children) is the serialiser's. */
function node(n: number, name = '', children: TreeNode[] = [], attributes: Record<string, string> = {}): TreeNode {
    return { refId: `ref_${n.toString()}`, tagName: 'DIV', role: 'div', name, attributes, children };
}

interface WalkExtras {
    truncated?:  boolean
    url?:        string
    title?:      string
    counter?:    number
    documentId?: number
    error?:      'element-not-found' | 'disconnected'
}

/** What `readPageInjected` returns, as `executeScript` frames. */
function walked(root: TreeNode | null, extras: WalkExtras = {}): unknown {
    return [{
        result: {
            root,
            truncated: false,
            url:       URL_OF_PAGE,
            title:     'Example',
            counter:   1,
            ...extras,
        },
    }];
}

function utf8Bytes(value: unknown): number {
    return encoder.encode(JSON.stringify(value)).length;
}

function sortedKeys(value: object): string[] {
    return Object.keys(value).toSorted((a, b) => a.localeCompare(b));
}

function readerFor(root: TreeNode | null, extras: WalkExtras = {}): { handler: ReturnType<typeof buildReadPageHandler>, calls: ExecuteScriptDetailsLike[] } {
    const browser = createPageBrowserApi({ executeScriptStub: () => walked(root, extras) });
    return { handler: buildReadPageHandler({ browser, refHwm }), calls: browser.calls.executeScript };
}

// ────────────────────────────── params & args ───────────────────────────────

describe('read_page: params and what is sent to the page', () => {
    it('sends exactly depth, filter, maxChars, rootRef, hwm, deadlineMs and maxRefs, in ISOLATED', async () => {
        const { handler, calls } = readerFor(node(1));
        await handler({ tabId: 1 });
        expect(calls).toHaveLength(1);
        expect(calls[0]?.world).toBe('ISOLATED');
        expect(calls[0]?.target).toEqual({ tabId: 1 });
        expect(calls[0]?.args).toHaveLength(1);
        const args = calls[0]?.args[0] as Record<string, unknown>;
        expect(sortedKeys(args)).toEqual(['deadlineMs', 'depth', 'filter', 'hwm', 'maxChars', 'maxRefs', 'rootRef']);
        expect(args).toEqual({
            depth:      15,
            filter:     'all',
            maxChars:   FULL_OUTPUT_MAX,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 3000,
            // floor(5,000,000 / 47) numbered nodes + 1, plus one wrapper per
            // stack frame (MAX_DEPTH + 1 = 101).
            maxRefs:    106_484,
        });
    });

    it('passes depth and filter through, and always asks the page for the full 5,000,000 characters', async () => {
        // `max_chars` only decides inline-vs-file afterwards; the walk always
        // runs to the full-output size.
        const { handler, calls } = readerFor(node(1));
        await handler({ tabId: 1, depth: 5, filter: 'interactive', max_chars: 1000 });
        expect(calls[0]?.args[0]).toMatchObject({ depth: 5, filter: 'interactive', maxChars: 5_000_000 });
    });

    it('passes the walkDeadlineMs seam through as deadlineMs (default 3000)', async () => {
        const browser = createPageBrowserApi({ executeScriptStub: () => walked(node(1)) });
        await buildReadPageHandler({ browser, refHwm, walkDeadlineMs: 1234 })({ tabId: 1 });
        await buildReadPageHandler({ browser, refHwm })({ tabId: 1 });
        expect((browser.calls.executeScript[0]?.args[0] as { deadlineMs: number }).deadlineMs).toBe(1234);
        expect((browser.calls.executeScript[1]?.args[0] as { deadlineMs: number }).deadlineMs).toBe(3000);
    });

    it('sends no idPrefix, selector or plain-mode fields', async () => {
        const { handler, calls } = readerFor(node(1));
        await handler({ tabId: 1 });
        const args = calls[0]?.args[0] as Record<string, unknown>;
        for(const gone of ['idPrefix', 'rootRefKey', 'rootSelector', 'plain', 'plainDeadlineMs']) {
            expect(gone in args).toBe(false);
        }
    });

    it('takes only the params: there is no per-session context', () => {
        const browser = createPageBrowserApi();
        expect(buildReadPageHandler({ browser, refHwm }).length).toBe(1);
    });

    it('is TabNotFoundError when injection rejects for a tab that closed after the probe (Safari-worded rejection)', async () => {
        const browser = createPageBrowserApi({
            pageForUnknownTabs: false,
            tabs:               [{ id: 99, windowId: 1, index: 0, url: URL_OF_PAGE, title: '', active: true }],
            executeScriptStub:  () => {
                browser._setTabs([]);
                return Promise.reject(missingTabError(99));
            },
        });
        const handler = buildReadPageHandler({ browser, refHwm });
        await expect(handler({ tabId: 99 })).rejects.toBeInstanceOf(TabNotFoundError);
        expect(browser.calls.executeScript).toHaveLength(1);
    });

    it('is TabNotFoundError for a missing tab, found by the tab probe before anything is injected, the ref mark untouched', async () => {
        refHwm.observe(30);
        const browser = createPageBrowserApi({
            pageForUnknownTabs: false,
            executeScriptStub:  () => Promise.reject(missingTabError(99)),
        });
        await expect(buildReadPageHandler({ browser, refHwm })({ tabId: 99 })).rejects.toBeInstanceOf(TabNotFoundError);
        expect(browser.calls.executeScript).toHaveLength(0);
        expect(refHwm.get()).toBe(30);
    });

    it('reports an injection rejection as internal_error, quoting it, when the tab still exists', async () => {
        const rejection = new Error('Extension context invalidated');
        const browser = createPageBrowserApi({
            tabs:              [{ id: 1, windowId: 1, index: 0, url: 'https://x.test/', title: '', active: true }],
            executeScriptStub: () => Promise.reject(rejection),
        });
        const err = await buildReadPageHandler({ browser, refHwm })({ tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as InternalError).message).toContain('(Extension context invalidated)');
    });

    it('throws InvalidParamsError for missing or non-integer tabId', async () => {
        const browser = createPageBrowserApi();
        const handler = buildReadPageHandler({ browser, refHwm });
        await expect(handler({})).rejects.toBeInstanceOf(InvalidParamsError);
        await expect(handler({ tabId: 1.5 })).rejects.toBeInstanceOf(InvalidParamsError);
        await expect(handler('nope')).rejects.toBeInstanceOf(InvalidParamsError);
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    it('rejects a bad depth or filter before injecting', async () => {
        const browser = createPageBrowserApi();
        const handler = buildReadPageHandler({ browser, refHwm });
        for(const params of [{ depth: -1 }, { depth: Number.NaN }, { depth: '3' }, { filter: 'some' }]) {
            await expect(handler({ tabId: 1, ...params })).rejects.toBeInstanceOf(InvalidParamsError);
        }
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    // ─── depth clamp (review pass #11) ────────────────────────────────
    //
    // The injected walker is recursive without a try/catch around the
    // recursion frames; `depth: 1_000_000` would blow the stack. The clamp is
    // silent (not a rejection) so the model recovers from its own bug.

    it('silently clamps unbounded depth to 100, and leaves depths at or below the cap alone', async () => {
        const { handler, calls } = readerFor(node(1));
        for(const depth of [99_999, 50, 100]) {
            await handler({ tabId: 1, depth });
        }
        expect(calls.map(c => (c.args[0] as { depth: number }).depth)).toEqual([100, 50, 100]);
    });

    it('floors fractional depth at the boundary (fix #6)', async () => {
        const { handler, calls } = readerFor(node(1));
        await handler({ tabId: 1, depth: 5.7 });
        await handler({ tabId: 1, depth: 0.99 });
        expect(calls.map(c => (c.args[0] as { depth: number }).depth)).toEqual([5, 0]);
    });

    // ─── max_chars bounds (review pass #14 fix #4) ────────────────────

    it('rejects max_chars above 5,000,000 before any injection, and accepts exactly 5,000,000', async () => {
        const { handler, calls } = readerFor(node(1));
        for(const max_chars of [5_000_001, 100_000_000]) {
            await expect(handler({ tabId: 1, max_chars })).rejects.toBeInstanceOf(InvalidParamsError);
        }
        expect(calls).toHaveLength(0);
        await handler({ tabId: 1, max_chars: 5_000_000 });
        expect(calls).toHaveLength(1);
    });

    it('rejects a non-positive or non-numeric max_chars', async () => {
        const { handler, calls } = readerFor(node(1));
        for(const max_chars of [0, -5, '100']) {
            await expect(handler({ tabId: 1, max_chars })).rejects.toBeInstanceOf(InvalidParamsError);
        }
        expect(calls).toHaveLength(0);
    });
});

// ───────────────────────────── ref_id (re-rooting) ──────────────────────────

describe('read_page: ref_id', () => {
    it('passes the ref number as rootRef, in ISOLATED, and returns the subtree', async () => {
        const subtree = node(42, 'sub', [node(43)]);
        const { handler, calls } = readerFor(subtree, { counter: 43 });
        const result = await handler({ tabId: 1, ref_id: 'ref_42' });
        expect(calls[0]?.world).toBe('ISOLATED');
        expect((calls[0]?.args[0] as { rootRef: unknown }).rootRef).toBe(42);
        expect(result.root).toEqual(subtree);
    });

    it('rejects a ref_id that does not match ref_<digits> with invalid_ref before any injection', async () => {
        const { handler, calls } = readerFor(node(1));
        // The classic CSS-selector-injection payload, lookalikes, and non-strings.
        for(const ref_id of ['x"],*[id="', 'ref_abc', '', 'ref_', 'ref_-1', 'ref_1.5', 'inj_3', ' ref_1', 7, null]) {
            await expect(handler({ tabId: 1, ref_id })).rejects.toBeInstanceOf(InvalidRefError);
        }
        expect(calls).toHaveLength(0);
    });

    it('a miss at or below the global mark is ref_stale with the reason element-not-found', async () => {
        refHwm.observe(50);
        const { handler } = readerFor(null, { counter: 50, error: 'element-not-found' });
        const err = await handler({ tabId: 1, ref_id: 'ref_42' }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        expect((err as RefStaleError).code).toBe(ErrorCode.RefStale);
        expect((err as RefStaleError).data).toEqual({ ref: 'ref_42', tabId: 1, reason: 'element-not-found' });
        expect((err as RefStaleError).message).toContain('read_page');
    });

    it('a detached root is ref_stale with the reason disconnected', async () => {
        const { handler } = readerFor(null, { counter: 50, error: 'disconnected' });
        const err = await handler({ tabId: 1, ref_id: 'ref_7' }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        expect((err as RefStaleError).data).toEqual({ ref: 'ref_7', tabId: 1, reason: 'disconnected' });
    });

    it('a miss above both the mark and the counter is ref_unknown', async () => {
        refHwm.observe(20);
        const { handler } = readerFor(null, { counter: 10, error: 'element-not-found' });
        const err = await handler({ tabId: 1, ref_id: 'ref_21' }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefUnknownError);
        expect((err as RefUnknownError).code).toBe(ErrorCode.RefUnknown);
        expect((err as RefUnknownError).data).toEqual({ ref: 'ref_21', tabId: 1 });
        // The boundary: the mark itself is still stale.
        await expect(handler({ tabId: 1, ref_id: 'ref_20' })).rejects.toBeInstanceOf(RefStaleError);
    });

    it('classifies against max(mark, returned counter) and observes the counter before throwing', async () => {
        // Fresh background page (mark 0) over a page that already issued up to 12.
        const { handler } = readerFor(null, { counter: 12, error: 'element-not-found' });
        await expect(handler({ tabId: 3, ref_id: 'ref_12' })).rejects.toBeInstanceOf(RefStaleError);
        expect(refHwm.get()).toBe(12);
        await expect(handler({ tabId: 3, ref_id: 'ref_13' })).rejects.toBeInstanceOf(RefUnknownError);
    });

    it('does not fall back to a whole-page read when the root is gone', async () => {
        // The page returns root: null and an error; the handler must throw
        // rather than hand back an (empty) successful result.
        const { handler } = readerFor(null, { counter: 5, error: 'element-not-found' });
        await expect(handler({ tabId: 1, ref_id: 'ref_5' })).rejects.toBeInstanceOf(RefStaleError);
    });
});

// ─────────────────────────── high-water mark ────────────────────────────────

describe('read_page: ref high-water mark', () => {
    it('sends the one global mark as hwm, whatever the tab', async () => {
        refHwm.observe(17);
        const { handler, calls } = readerFor(node(1), { counter: 17 });
        await handler({ tabId: 3 });
        await handler({ tabId: 4 });
        expect((calls[0]?.args[0] as { hwm: number }).hwm).toBe(17);
        expect((calls[1]?.args[0] as { hwm: number }).hwm).toBe(17);
    });

    it('observes the returned counter into the global mark', async () => {
        const { handler } = readerFor(node(1), { counter: 9 });
        await handler({ tabId: 3 });
        expect(refHwm.get()).toBe(9);
    });

    it('is max-wins: a lower returned counter never lowers the mark', async () => {
        refHwm.observe(40);
        const { handler } = readerFor(node(1), { counter: 6 });
        await handler({ tabId: 3 });
        expect(refHwm.get()).toBe(40);
    });

    it('a second read continues above the first: each call sends the mark the previous one left', async () => {
        // Emulates the page registry: new numbers start above max(counter, hwm).
        let counter = 0;
        const browser = createPageBrowserApi({
            executeScriptStub: (details) => {
                const { hwm } = details.args[0] as { hwm: number };
                counter = Math.max(counter, hwm) + 2;
                return walked(node(counter - 1, '', [node(counter)]), { counter });
            },
        });
        const handler = buildReadPageHandler({ browser, refHwm });
        const first = await handler({ tabId: 1 });
        const second = await handler({ tabId: 1 });
        expect((browser.calls.executeScript[0]?.args[0] as { hwm: number }).hwm).toBe(0);
        expect((browser.calls.executeScript[1]?.args[0] as { hwm: number }).hwm).toBe(2);
        expect(first.root?.refId).toBe('ref_1');
        expect(second.root?.refId).toBe('ref_3');
        expect(refHwm.get()).toBe(4);
    });
});

// ───────────────────── inline vs file: exact boundaries ─────────────────────

describe('read_page: inline vs file', () => {
    const BASE_LENGTH = JSON.stringify(node(1)).length;

    /** A single-node tree whose JSON is exactly `length` characters. */
    function treeOfJsonLength(length: number): TreeNode {
        const tree = node(1, 'x'.repeat(length - BASE_LENGTH));
        expect(JSON.stringify(tree).length).toBe(length);
        return tree;
    }

    it('an inline result has exactly root, truncated (false), chars, url, title', async () => {
        const tree = node(1, 'body', [node(2, 'a'), node(3, 'b')]);
        const { handler } = readerFor(tree);
        const result = await handler({ tabId: 1 });
        expect(sortedKeys(result)).toEqual(['chars', 'root', 'title', 'truncated', 'url']);
        expect(result).toEqual({
            root:      tree,
            truncated: false,
            chars:     JSON.stringify(tree).length,
            url:       URL_OF_PAGE,
            title:     'Example',
        });
        expect('_fullOutput' in result).toBe(false);
    });

    it('the inline root is the walked tree, refs included', async () => {
        const tree = node(1, 'body', [node(2, 'a'), node(3, 'b')]);
        const { handler } = readerFor(tree);
        const result = await handler({ tabId: 1 });
        expect(result.root?.refId).toBe('ref_1');
        expect(result.root?.children.map(c => c.refId)).toEqual(['ref_2', 'ref_3']);
    });

    it('a node with a value keeps value between name and attributes', async () => {
        const valued: TreeNode = {
            refId: 'ref_1', tagName: 'INPUT', role: 'textbox', name: 'q', value: 'hello', attributes: { id: 'q' }, children: [],
        };
        const { handler } = readerFor(valued);
        const result = await handler({ tabId: 1, max_chars: 1 });
        // Over max_chars → file; the file has the same key order as the walk.
        expect(result._fullOutput?.content).toBe(JSON.stringify(valued));
        expect(Object.keys(JSON.parse(result._fullOutput?.content ?? '{}') as object)).toEqual(
            ['refId', 'tagName', 'role', 'name', 'value', 'attributes', 'children']
        );
    });

    it('a null tree is inline: root null, chars 4', async () => {
        const { handler } = readerFor(null);
        const result = await handler({ tabId: 1 });
        expect(result).toEqual({ root: null, truncated: false, chars: 4, url: URL_OF_PAGE, title: 'Example' });
    });

    it('a walk stopped before its first node is inline too: root null, truncated true, no file', async () => {
        const { handler } = readerFor(null, { truncated: true });
        const result = await handler({ tabId: 1 });
        expect(result).toEqual({ root: null, truncated: true, chars: 4, url: URL_OF_PAGE, title: 'Example' });
    });

    it('a null tree stays inline even under a tiny max_chars', async () => {
        const { handler } = readerFor(null);
        const result = await handler({ tabId: 1, max_chars: 1 });
        expect(result).toEqual({ root: null, truncated: false, chars: 4, url: URL_OF_PAGE, title: 'Example' });
    });

    describe('tree JSON length against max_chars', () => {
        it('tree JSON length == max_chars: inline', async () => {
            const tree = treeOfJsonLength(1000);
            const { handler } = readerFor(tree);
            const result = await handler({ tabId: 1, max_chars: 1000 });
            expect(result.truncated).toBe(false);
            expect(result.root).toEqual(tree);
            expect(result.chars).toBe(1000);
            expect('_fullOutput' in result).toBe(false);
        });

        it('tree JSON length == max_chars + 1: file', async () => {
            const tree = treeOfJsonLength(1000);
            const { handler } = readerFor(tree);
            const result = await handler({ tabId: 1, max_chars: 999 });
            expect(result.truncated).toBe(true);
            expect('root' in result).toBe(false);
            expect(result.chars).toBe(1000);
            expect(result._fullOutput?.content).toBe(JSON.stringify(tree));
            expect(result._fullOutput?.ext).toBe('json');
            // Nothing was cut: the walk was whole and the serialiser kept it all.
            expect(result._fullOutput?.truncated).toBe(false);
        });

        it('defaults max_chars to 50,000: a 49,000-char tree is inline, a 50,001-char tree is a file', async () => {
            // (The whole result must also fit 50,000 bytes, so the largest
            // inline tree is a little under the default max_chars.)
            const inline = await readerFor(treeOfJsonLength(49_000)).handler({ tabId: 1 });
            expect(inline.truncated).toBe(false);
            expect(inline.chars).toBe(49_000);
            const file = await readerFor(treeOfJsonLength(50_001)).handler({ tabId: 1 });
            expect(file.truncated).toBe(true);
            expect(file.chars).toBe(50_001);
            expect('root' in file).toBe(false);
        });

        it('a max_chars above 50,000 does not lift the 50,000-byte result limit', async () => {
            const tree = treeOfJsonLength(60_000);
            // The tree is within max_chars but the whole result is over the
            // inline limit, so it goes to a file.
            const result = await readerFor(tree).handler({ tabId: 1, max_chars: 100_000 });
            expect(result.truncated).toBe(true);
            expect('root' in result).toBe(false);
        });
    });

    describe('whole-result UTF-8 bytes against the 50,000-byte limit', () => {
        const tree = node(1, 'x'.repeat(38_000));

        function resultFor(title: string): object {
            return { root: tree, truncated: false, chars: JSON.stringify(tree).length, url: URL_OF_PAGE, title };
        }

        /** A title (multi-byte `€` plus up to two `a`s) that makes the inline result exactly `totalBytes` UTF-8 bytes. */
        function titleForResultBytes(totalBytes: number): string {
            const need = totalBytes - utf8Bytes(resultFor(''));
            const euros = Math.floor(need / 3);
            return '€'.repeat(euros) + 'a'.repeat(need - (3 * euros));
        }

        it('50,000 bytes is inline, even though it is fewer than 50,000 characters', async () => {
            const title = titleForResultBytes(INLINE_RESULT_MAX_BYTES);
            expect(utf8Bytes(resultFor(title))).toBe(50_000);
            // Multi-byte characters: the character count is below the byte count.
            expect(JSON.stringify(resultFor(title)).length).toBeLessThan(50_000);
            const { handler } = readerFor(tree, { title });
            const inline = await handler({ tabId: 1 });
            expect(inline.truncated).toBe(false);
            expect(inline.root).toEqual(tree);
            expect(utf8Bytes(inline)).toBe(50_000);
        });

        it('50,001 bytes is a file, though the result is under 50,000 characters', async () => {
            const title = titleForResultBytes(INLINE_RESULT_MAX_BYTES + 1);
            expect(utf8Bytes(resultFor(title))).toBe(50_001);
            expect(JSON.stringify(resultFor(title)).length).toBeLessThan(50_000);
            const { handler } = readerFor(tree, { title });
            const file = await handler({ tabId: 1 });
            expect(file.truncated).toBe(true);
            expect('root' in file).toBe(false);
            expect(file.title).toBe(title);
            expect(file._fullOutput?.content).toBe(JSON.stringify(tree));
        });

        it('a multi-byte url counts bytes too: 50,000 inline, 50,001 file', async () => {
            const urlWithBytes = (totalBytes: number): string => {
                const need = totalBytes - utf8Bytes(resultFor(''));
                const euros = Math.floor(need / 3);
                return URL_OF_PAGE + '€'.repeat(euros) + 'a'.repeat(need - (3 * euros));
            };
            const atLimit = urlWithBytes(INLINE_RESULT_MAX_BYTES);
            const overLimit = urlWithBytes(INLINE_RESULT_MAX_BYTES + 1);
            const bytesWith = (url: string): number => utf8Bytes({ ...resultFor(''), url });
            expect(bytesWith(atLimit)).toBe(50_000);
            expect(bytesWith(overLimit)).toBe(50_001);
            const inline = await readerFor(tree, { url: atLimit, title: '' }).handler({ tabId: 1 });
            expect(inline.truncated).toBe(false);
            expect(inline.root).toEqual(tree);
            const file = await readerFor(tree, { url: overLimit, title: '' }).handler({ tabId: 1 });
            expect(file.truncated).toBe(true);
            expect('root' in file).toBe(false);
        });
    });

    describe('the file shape', () => {
        it('has no root key, truncated true, chars = content length, ext json, content with the refs', async () => {
            const tree = node(1, 'page', Array.from({ length: 3000 }, (_, i) => node(i + 2, `Product listing number ${i.toString()} with a description`)));
            const { handler } = readerFor(tree, { counter: 3001 });
            const result = await handler({ tabId: 1 });
            expect(sortedKeys(result)).toEqual(['_fullOutput', 'chars', 'title', 'truncated', 'url']);
            expect(result.truncated).toBe(true);
            expect('root' in result).toBe(false);
            expect(result.url).toBe(URL_OF_PAGE);
            expect(result.title).toBe('Example');
            const full = result._fullOutput;
            expect(full?.ext).toBe('json');
            expect(full?.truncated).toBe(false);
            expect(result.chars).toBe(full?.content.length ?? -1);
            const parsed = JSON.parse(full?.content ?? 'null') as TreeNode;
            expect(parsed).toEqual(tree);
            expect(parsed.children).toHaveLength(3000);
            expect(parsed.children.at(-1)?.refId).toBe('ref_3001');
            // The walker's counter still reached the mark.
            expect(refHwm.get()).toBe(3001);
        });

        it('the result sent to the app is small: only the file carries the tree', async () => {
            const tree = node(1, 'page', Array.from({ length: 3000 }, (_, i) => node(i + 2, `Product ${i.toString()}`)));
            const { handler } = readerFor(tree);
            const { _fullOutput: _file, ...inlinePart } = await handler({ tabId: 1 });
            expect(utf8Bytes(inlinePart)).toBeLessThan(1000);
        });

        it('a walk that stopped early (truncated) goes to a file even when the tree is tiny', async () => {
            const tree = node(1, 'tiny');
            const { handler } = readerFor(tree, { truncated: true });
            const result = await handler({ tabId: 1 });
            expect(result.truncated).toBe(true);
            expect('root' in result).toBe(false);
            expect(result.chars).toBe(JSON.stringify(tree).length);
            expect(result._fullOutput).toEqual({ content: JSON.stringify(tree), ext: 'json', truncated: true });
        });

        it('a walk that stopped early with no tree saves no file (see "a walk stopped before its first node")', async () => {
            const { handler } = readerFor(null, { truncated: true });
            const result = await handler({ tabId: 1 });
            expect(result.truncated).toBe(true);
            expect(result.root).toBeNull();
            expect('_fullOutput' in result).toBe(false);
        });

        it('the serialiser cut at 5,000,000 characters keeps valid JSON and flags the file truncated', async () => {
            // Six ~1 MB children: five would already pass 5,000,000 characters.
            const big = node(1, '', Array.from({ length: 6 }, (_, i) => node(i + 2, 'x'.repeat(1_000_000))));
            const { handler } = readerFor(big);
            const result = await handler({ tabId: 1 });
            const full = result._fullOutput;
            expect(result.truncated).toBe(true);
            expect('root' in result).toBe(false);
            expect(full?.ext).toBe('json');
            expect(full?.truncated).toBe(true);
            expect(full?.content.length).toBeLessThanOrEqual(FULL_OUTPUT_MAX);
            expect(full?.content.length).toBeGreaterThan(4_000_000);
            expect(result.chars).toBe(full?.content.length ?? -1);
            const parsed = JSON.parse(full?.content ?? 'null') as TreeNode;
            expect(parsed.children).toHaveLength(4);
            expect(parsed.children[3]?.refId).toBe('ref_5');
        });

        it('a file under the 5,000,000-character cap is not flagged truncated', async () => {
            const big = node(1, '', Array.from({ length: 4 }, (_, i) => node(i + 2, 'x'.repeat(1_000_000))));
            const result = await readerFor(big).handler({ tabId: 1 });
            expect(result._fullOutput?.truncated).toBe(false);
            expect((JSON.parse(result._fullOutput?.content ?? 'null') as TreeNode).children).toHaveLength(4);
        });
    });
});

// ─────────────── the real page function over a fake DOM ─────────────────────

interface FakeText { nodeType: 3, nodeValue: string }

class FakeEl {
    public readonly nodeType = 1;

    public readonly tagName: string;

    public children: FakeEl[];

    public isConnected = true;

    public shadowRoot = null;

    public onclick = null;

    private readonly attrs: Map<string, string>;

    private readonly text: string;

    public constructor(tag: string, init: { attrs?: Record<string, string>, text?: string, kids?: FakeEl[] } = {}) {
        this.tagName = tag.toUpperCase();
        this.attrs = new Map(Object.entries(init.attrs ?? {}));
        this.text = init.text ?? '';
        this.children = init.kids ?? [];
    }

    public getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    public hasAttribute(name: string): boolean {
        return this.attrs.has(name);
    }

    /** No selector matches: the fake has no form state. */
    public matches(_selector: string): boolean {
        return false;
    }

    public get childNodes(): (FakeEl | FakeText)[] {
        const own: FakeText[] = this.text === '' ? [] : [{ nodeType: 3, nodeValue: this.text }];
        return [...own, ...this.children];
    }

    /** Every descendant in document order (what `body.querySelectorAll('*')` returns). */
    public querySelectorAll(_selector: string): FakeEl[] {
        const out: FakeEl[] = [];
        const visit = (el: FakeEl): void => {
            for(const child of el.children) {
                out.push(child);
                visit(child);
            }
        };
        visit(this);
        return out;
    }
}

describe('read_page with the real page function and find (shared registry, no sessions)', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    const HOST = globalThis as Record<string, unknown>;
    const FAKE_GLOBALS = ['document', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'CSS'] as const;

    function installDom(body: FakeEl): void {
        const saved = FAKE_GLOBALS.map(key => [key, Object.hasOwn(HOST, key), HOST[key]] as const);
        class NeverMatch {}
        HOST.document = { body, URL: URL_OF_PAGE, title: 'Fake page' };
        HOST.HTMLInputElement = NeverMatch;
        HOST.HTMLTextAreaElement = NeverMatch;
        HOST.HTMLSelectElement = NeverMatch;
        HOST.CSS = { escape: (v: string): string => v };
        restore = () => {
            for(const [key, had, prev] of saved) {
                if(had) {
                    HOST[key] = prev;
                } else {
                    Reflect.deleteProperty(HOST, key);
                }
            }
        };
    }

    /** body > [nav > [a "Home"], button "Buy now"] */
    function buildPage(): { body: FakeEl, nav: FakeEl, home: FakeEl, buy: FakeEl } {
        const home = new FakeEl('a', { text: 'Home', attrs: { href: '/' } });
        const nav = new FakeEl('nav', { kids: [home] });
        const buy = new FakeEl('button', { text: 'Buy now' });
        const body = new FakeEl('body', { kids: [nav, buy] });
        installDom(body);
        return { body, nav, home, buy };
    }

    /** Runs the injected function the handler names, against the fake DOM. */
    function runInPage(details: ExecuteScriptDetailsLike): unknown {
        return [{ result: (details.func as (...a: unknown[]) => unknown)(...details.args) }];
    }

    function handlers(): { read: ReturnType<typeof buildReadPageHandler>, find: ReturnType<typeof buildFindHandler>, calls: ExecuteScriptDetailsLike[] } {
        const browser = createPageBrowserApi({ executeScriptStub: runInPage });
        return {
            read:  buildReadPageHandler({ browser, refHwm }),
            find:  buildFindHandler({ browser, refHwm }),
            calls: browser.calls.executeScript,
        };
    }

    const refsOf = (root: TreeNode | null | undefined): string[] => (root === null || root === undefined ? [] : [root.refId, ...root.children.flatMap(c => refsOf(c))]);

    it('numbers elements in document order from 1 and keeps their numbers across reads', async () => {
        buildPage();
        const { read } = handlers();
        const first = await read({ tabId: 1 });
        const second = await read({ tabId: 1 });
        expect(refsOf(first.root)).toEqual(['ref_1', 'ref_2', 'ref_3', 'ref_4']);
        // What used to be a second MCP session sees exactly the same refs.
        expect(refsOf(second.root)).toEqual(['ref_1', 'ref_2', 'ref_3', 'ref_4']);
        expect(refHwm.get()).toBe(4);
        expect(Object.keys(first.root ?? {})).toEqual(['refId', 'tagName', 'role', 'name', 'attributes', 'children']);
    });

    it('find and read_page agree on an element\'s ref, and find resets nothing', async () => {
        buildPage();
        const { read, find } = handlers();
        const tree = await read({ tabId: 1 });
        const found = await find({ query: 'Buy now', tabId: 1 });
        expect(found.matches.map(m => m.refId)).toContain('ref_4');
        expect(tree.root?.children[1]?.refId).toBe('ref_4');
        // Reading again after find: same numbers.
        const again = await read({ tabId: 1 });
        expect(refsOf(again.root)).toEqual(refsOf(tree.root));
    });

    it('a new element gets the next number above the mark; old numbers stay put', async () => {
        const { body } = buildPage();
        const { read } = handlers();
        await read({ tabId: 1 });
        body.children.push(new FakeEl('button', { text: 'Extra' }));
        const grown = await read({ tabId: 1 });
        expect(refsOf(grown.root)).toEqual(['ref_1', 'ref_2', 'ref_3', 'ref_4', 'ref_5']);
        expect(refHwm.get()).toBe(5);
    });

    it('re-roots at ref_id: the page gets the number and returns that subtree with the same refs', async () => {
        buildPage();
        const { read, calls } = handlers();
        await read({ tabId: 1 });
        const sub = await read({ tabId: 1, ref_id: 'ref_2' });
        // The first read installed the registry (sentinel, install, retry); the re-rooted read is the last call.
        expect(calls).toHaveLength(4);
        expect((calls.at(-1)?.args[0] as { rootRef: number }).rootRef).toBe(2);
        expect(refsOf(sub.root)).toEqual(['ref_2', 'ref_3']);
        expect(sub.root?.tagName).toBe('NAV');
    });

    it('a detached element is ref_stale with reason disconnected, and the walk is not widened', async () => {
        const { nav } = buildPage();
        const { read } = handlers();
        await read({ tabId: 1 });
        nav.isConnected = false;
        const err = await read({ tabId: 1, ref_id: 'ref_2' }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        expect((err as RefStaleError).data).toEqual({ ref: 'ref_2', tabId: 1, reason: 'disconnected' });
    });

    it('a number the page never issued is ref_unknown', async () => {
        buildPage();
        const { read } = handlers();
        await read({ tabId: 1 });
        await expect(read({ tabId: 1, ref_id: 'ref_99' })).rejects.toBeInstanceOf(RefUnknownError);
    });

    it('a ref_id root with a value over 5,000,000 chars returns that node with the capped value, inline', async () => {
        const home = new FakeEl('a', { text: 'Home' });
        const body = new FakeEl('body', { kids: [home] });
        installDom(body);
        // The page function reads `.value` on anything `instanceof HTMLTextAreaElement`.
        class FakeTextarea extends FakeEl {
            public value = 'v'.repeat(FULL_OUTPUT_MAX + 1);
        }
        const ta = new FakeTextarea('textarea');
        body.children.push(ta);
        HOST.HTMLTextAreaElement = FakeTextarea;
        const { read } = handlers();

        // The whole page: the value is capped, so the tree is small and inline.
        const whole = await read({ tabId: 1 });
        expect(whole.truncated).toBe(false);
        expect(whole._fullOutput).toBeUndefined();
        const taRef = whole.root?.children[1]?.refId ?? '';
        expect(taRef).toBe('ref_3');

        // Re-rooted at the textarea: that node comes back, not "null".
        const sub = await read({ tabId: 1, ref_id: taRef });
        const cut = FULL_OUTPUT_MAX + 1 - 2000;
        expect(sub.truncated).toBe(false);
        expect(sub._fullOutput).toBeUndefined();
        expect(sub.root?.refId).toBe(taRef);
        expect(sub.root?.tagName).toBe('TEXTAREA');
        expect(sub.root?.value).toBe(`${'v'.repeat(2000)}…[cut: ${cut.toString()} more chars]`);
    });

    it('after a navigation (fresh page registry) old refs are stale, never unknown, and new numbers continue above the mark', async () => {
        buildPage();
        const { read } = handlers();
        await read({ tabId: 1 });
        expect(refHwm.get()).toBe(4);
        // The new document: its ISOLATED world, and so its registry, is new.
        Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
        const err = await read({ tabId: 1, ref_id: 'ref_3' }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        expect((err as RefStaleError).data).toEqual({ ref: 'ref_3', tabId: 1, reason: 'element-not-found' });
        const fresh = await read({ tabId: 1 });
        expect(refsOf(fresh.root)).toEqual(['ref_5', 'ref_6', 'ref_7', 'ref_8']);
        expect(refHwm.get()).toBe(8);
    });
});

// ───────────────────── page-diff snapshot hop (`_snapshot`) ─────────────────────

describe('read_page: the app\'s page-diff snapshot hop (_snapshot)', () => {
    const DOCUMENT_ID = 1_700_000_000_123.25;
    const tree = node(1, 'body', [node(2, 'a', [node(3, 'b\nc')]), node(4, 'd')]);
    const expectedLines = [
        '{"refId":"ref_1","tagName":"DIV","role":"div","name":"body","attributes":{}}',
        '  {"refId":"ref_2","tagName":"DIV","role":"div","name":"a","attributes":{}}',
        String.raw`    {"refId":"ref_3","tagName":"DIV","role":"div","name":"b\nc","attributes":{}}`,
        '  {"refId":"ref_4","tagName":"DIV","role":"div","name":"d","attributes":{}}',
    ].join('\n');

    /** A reader whose tab 1 exists, with `status` (the snapshot probes it with `tabs.get`). */
    function snapshotReader(
        root: TreeNode | null,
        extras: WalkExtras = {},
        status: 'loading' | 'complete' = 'complete'
    ): { handler: ReturnType<typeof buildReadPageHandler>, calls: ExecuteScriptDetailsLike[] } {
        const browser = createPageBrowserApi({
            tabs:              [{ id: 1, windowId: 1, index: 0, url: 'https://example.com/next', title: 'T', active: true, status }],
            executeScriptStub: () => walked(root, { documentId: DOCUMENT_ID, ...extras }),
        });
        return { handler: buildReadPageHandler({ browser, refHwm }), calls: browser.calls.executeScript };
    }

    it('walks the whole page with filter all and the deepest depth, whatever else the params say', async () => {
        const { handler, calls } = snapshotReader(tree);
        await handler({ tabId: 1, _snapshot: true, depth: 2, filter: 'interactive', ref_id: 'ref_9', max_chars: 10 });
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args[0]).toEqual({
            depth:      100,
            filter:     'all',
            maxChars:   FULL_OUTPUT_MAX,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 3000,
            maxRefs:    106_484,
        });
    });

    it('allocates like read_page: the global mark goes in as hwm and the page counter is folded back', async () => {
        refHwm.observe(30);
        const { handler, calls } = snapshotReader(tree, { counter: 34, documentId: DOCUMENT_ID });
        await handler({ tabId: 1, _snapshot: true });
        expect((calls[0]?.args[0] as { hwm: number }).hwm).toBe(30);
        expect(refHwm.get()).toBe(34);
    });

    it('returns exactly lines, lineCount, truncated, url, title, documentId, hash, loading and tabUrl', async () => {
        const { handler } = snapshotReader(tree);
        const snap = await handler({ tabId: 1, _snapshot: true });
        expect(sortedKeys(snap)).toEqual([
            'documentId', 'hash', 'lineCount', 'lines', 'loading', 'tabUrl', 'title', 'truncated', 'url',
        ]);
        expect(snap).toEqual({
            lines:      expectedLines,
            lineCount:  4,
            truncated:  false,
            url:        URL_OF_PAGE,
            title:      'Example',
            documentId: DOCUMENT_ID,
            hash:       new Bun.CryptoHasher('sha256').update(expectedLines).digest('hex'),
            loading:    false,
            tabUrl:     'https://example.com/next',
        });
    });

    it('prints the same lines and hash when executeScript returns the same page with its keys in another order', async () => {
        // Safari hands nested objects back in no fixed order, a different one each call.
        const withNested = {
            ...node(1, 'body', [
                { ...node(2, 'agree', [], { type: 'checkbox', id: 'agree' }), state: { checked: true, scroll: { y: 0, x: 0, scrollHeight: 1238, clientWidth: 2056, clientHeight: 1238, scrollWidth: 2056 } } },
            ], { id: 'b', name: 'n' }),
            value: 'v',
        } as TreeNode;
        let call = 0;
        const browser = createPageBrowserApi({
            tabs:              [{ id: 1, windowId: 1, index: 0, url: 'https://example.com/next', title: 'T', active: true, status: 'complete' }],
            executeScriptStub: () => {
                call += 1;
                return walked(scrambleKeys(withNested, call) as TreeNode, { documentId: DOCUMENT_ID });
            },
        });
        const handler = buildReadPageHandler({ browser, refHwm });
        const first = await handler({ tabId: 1, _snapshot: true });
        const second = await handler({ tabId: 1, _snapshot: true });
        const third = await handler({ tabId: 1, _snapshot: true, _since: first.hash });
        expect(call).toBe(3);
        expect(second.lines).toBe(first.lines);
        expect(second.hash).toBe(first.hash);
        expect(third.unchanged).toBe(true);
        expect(first.lines?.split('\n')[1]).toBe(
            '  {"refId":"ref_2","tagName":"DIV","role":"div","name":"agree","attributes":{"id":"agree","type":"checkbox"},'
            + '"state":{"checked":true,"scroll":{"x":0,"y":0,"scrollWidth":2056,"scrollHeight":1238,"clientWidth":2056,"clientHeight":1238}}}'
        );
    });

    it('reports a loading tab and its URL from the tab probe', async () => {
        const { handler } = snapshotReader(tree, { documentId: DOCUMENT_ID }, 'loading');
        const snap = await handler({ tabId: 1, _snapshot: true });
        expect(snap.loading).toBe(true);
        expect(snap.tabUrl).toBe('https://example.com/next');
        expect(snap.url).toBe(URL_OF_PAGE);
    });

    it('reads the tab\'s status and URL right after the walk, inside its allocation turn', async () => {
        // The page changes its URL (history.pushState) while it is walked:
        // the tab state reported is the one after the walk, not before it.
        const before = { id: 1, windowId: 1, index: 0, url: 'https://example.com/a', title: 'T', active: true, status: 'complete' as const };
        const after = { ...before, url: 'https://example.com/b', status: 'loading' as const };
        const browser = createPageBrowserApi({
            tabs:              [before],
            executeScriptStub: () => {
                browser._setTabs([after]);
                return walked(tree, { documentId: DOCUMENT_ID, url: 'https://example.com/b' });
            },
        });
        const snap = await buildReadPageHandler({ browser, refHwm })({ tabId: 1, _snapshot: true });
        expect(snap.tabUrl).toBe('https://example.com/b');
        expect(snap.url).toBe('https://example.com/b');
        expect(snap.loading).toBe(true);
        // One existence probe before the turn, one read after the walk.
        expect(browser.calls.get).toEqual([1, 1]);
    });

    it('is TabNotFoundError when the tab closes during the walk, with the walk\'s counter folded in and no reserve taken', async () => {
        refHwm.observe(30);
        const browser = createPageBrowserApi({
            pageForUnknownTabs: false,
            tabs:               [{ id: 1, windowId: 1, index: 0, url: URL_OF_PAGE, title: 'T', active: true, status: 'complete' }],
            executeScriptStub:  () => {
                browser._setTabs([]);
                return walked(tree, { documentId: DOCUMENT_ID, counter: 34 });
            },
        });
        const err = await buildReadPageHandler({ browser, refHwm })({ tabId: 1, _snapshot: true }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TabNotFoundError);
        expect(refHwm.get()).toBe(34);
    });

    it('with _since equal to the new hash returns unchanged: true and no lines', async () => {
        const { handler } = snapshotReader(tree);
        const first = await handler({ tabId: 1, _snapshot: true });
        const again = await handler({ tabId: 1, _snapshot: true, _since: first.hash });
        expect(again).toEqual({
            unchanged:  true,
            lineCount:  4,
            truncated:  false,
            url:        URL_OF_PAGE,
            title:      'Example',
            documentId: DOCUMENT_ID,
            hash:       first.hash,
            loading:    false,
            tabUrl:     'https://example.com/next',
        });
        const changed = await handler({ tabId: 1, _snapshot: true, _since: 'not-the-hash' });
        expect(changed.lines).toBe(expectedLines);
        expect(changed.unchanged).toBeUndefined();
    });

    it('is truncated when the walk stopped early', async () => {
        const { handler } = snapshotReader(tree, { truncated: true, documentId: DOCUMENT_ID });
        const snap = await handler({ tabId: 1, _snapshot: true });
        expect(snap.truncated).toBe(true);
        expect(snap.lineCount).toBe(4);
    });

    it('prints no lines for a page with no tree', async () => {
        const { handler } = snapshotReader(null);
        const snap = await handler({ tabId: 1, _snapshot: true });
        expect(snap).toMatchObject({ lines: '', lineCount: 0, truncated: false });
    });

    it('is TabNotFoundError for a missing tab, found by the tab probe before anything is injected, the ref reserve untouched', async () => {
        refHwm.observe(30);
        const browser = createPageBrowserApi({ pageForUnknownTabs: false, executeScriptStub: () => Promise.reject(missingTabError(99)) });
        const handler = buildReadPageHandler({ browser, refHwm });
        await expect(handler({ tabId: 99, _snapshot: true })).rejects.toBeInstanceOf(TabNotFoundError);
        expect(browser.calls.executeScript).toHaveLength(0);
        expect(refHwm.get()).toBe(30);
    });

    it('refuses a non-boolean _snapshot or a non-string _since', async () => {
        const { handler } = readerFor(tree);
        await expect(handler({ tabId: 1, _snapshot: 'yes' })).rejects.toBeInstanceOf(InvalidParamsError);
        await expect(handler({ tabId: 1, _snapshot: true, _since: 5 })).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('_snapshot: false is an ordinary read_page', async () => {
        const { handler } = readerFor(tree);
        const result = await handler({ tabId: 1, _snapshot: false });
        expect(result.root).toEqual(tree);
    });
});

// ───────────────── a tab with no page: every allocating entry point ─────────────────

describe('a tab that reports no URL (a new tab, a start page, or a site the extension has no access to)', () => {
    type Browser = ReturnType<typeof createPageBrowserApi>;
    const DOCUMENT_ID = 1_700_000_000_123.25;

    /** `read_page`, the snapshot hop (both hops) and `find`: the calls that probe the tab before `RefHwm.allocate`. */
    const entryPoints = [
        ['read_page', 'read_page', (browser: Browser): Promise<unknown> => buildReadPageHandler({ browser, refHwm })({ tabId: 1 })],
        ['the read_page snapshot hop', 'read_page', (browser: Browser): Promise<unknown> => buildReadPageHandler({ browser, refHwm })({ tabId: 1, _snapshot: true })],
        ['the read_page snapshot "after" hop (_since)', 'read_page', (browser: Browser): Promise<unknown> => buildReadPageHandler({ browser, refHwm })({ tabId: 1, _snapshot: true, _since: 'abc' })],
        ['find', 'find', (browser: Browser): Promise<unknown> => buildFindHandler({ browser, refHwm })({ query: 'x', tabId: 1 })],
    ] as const;

    // Safari reports `url: ''` for a fresh tab and will not run a script in
    // it; a missing `url` (what it gives for a real page of a site the
    // extension has no access to) is the same case.
    const noUrlTabs = [
        ['an empty url', ''],
        ['a missing url', undefined],
    ] as const;

    describe.each(entryPoints)('%s', (_label, tool, call) => {
        it.each(noUrlTabs)('with %s is invalid_state with reason no_page, before anything is injected or the mark is touched', async (_urlLabel, url) => {
            refHwm.observe(30);
            const browser = createPageBrowserApi({
                // boundary cast: a tab record with no `url`, as the probe may return it
                tabs:              [{ id: 1, windowId: 1, index: 0, url: url as unknown as string, title: '', active: true }],
                executeScriptStub: () => Promise.reject(new Error('Safari would not run the script')),
            });
            const err = await call(browser).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(InvalidStateError);
            expect((err as InvalidStateError).code).toBe(ErrorCode.InvalidState);
            expect((err as InvalidStateError).data).toEqual({ reason: 'no_page', tabId: 1 });
            // The message does not say there is no page (a real page may be there) and says what to do.
            expect((err as InvalidStateError).message).toBe(
                `${tool}: tab 1 reports no URL (a new tab, or a site the extension has no access to); navigate it to a page, or grant the extension access to the site, and retry`
            );
            expect(browser.calls.executeScript).toHaveLength(0);
            expect(browser.calls.get).toEqual([1]);
            expect(refHwm.get()).toBe(30);
        });

        it('a missing tab is tab_not_found, before anything is injected or the mark is touched', async () => {
            refHwm.observe(30);
            const browser = createPageBrowserApi({ pageForUnknownTabs: false, executeScriptStub: () => Promise.reject(missingTabError(1)) });
            const err = await call(browser).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(TabNotFoundError);
            expect(browser.calls.executeScript).toHaveLength(0);
            expect(refHwm.get()).toBe(30);
        });

        it('about:blank takes the normal path: the page is injected', async () => {
            const browser = createPageBrowserApi({
                tabs:              [{ id: 1, windowId: 1, index: 0, url: 'about:blank', title: '', active: true, status: 'complete' }],
                // the reply of a page with no matches serves `find`; its `root: null` serves `read_page`
                executeScriptStub: () => [{ result: { root: null, truncated: false, url: 'about:blank', title: '', counter: 1, documentId: DOCUMENT_ID, matches: [], total: 0 } }],
            });
            await call(browser);
            expect(browser.calls.executeScript).toHaveLength(1);
        });
    });

    it('the snapshot hop reports an about:blank tab\'s URL as its tabUrl', async () => {
        const browser = createPageBrowserApi({
            tabs:              [{ id: 1, windowId: 1, index: 0, url: 'about:blank', title: '', active: true, status: 'complete' }],
            executeScriptStub: () => walked(null, { documentId: DOCUMENT_ID }),
        });
        const snap = await buildReadPageHandler({ browser, refHwm })({ tabId: 1, _snapshot: true });
        expect(snap.tabUrl).toBe('about:blank');
    });
});
