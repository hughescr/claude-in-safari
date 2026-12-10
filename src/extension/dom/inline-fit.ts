/**
 * Fit `read_page`'s inline result to the inline result limit.
 *
 * The app sends at most {@link INLINE_RESULT_MAX_BYTES} UTF-8 bytes of result
 * JSON inline and files anything larger without its tree (see
 * `src/shared/full-output.ts`). So that a `read_page` reply always carries a
 * tree with element refs, the handler cuts the inline tree to whichever is
 * smaller: `max_chars` characters of tree JSON, or what keeps the whole
 * result JSON within {@link READ_PAGE_INLINE_MAX_BYTES} bytes.
 */

import { INLINE_RESULT_MAX_BYTES } from '../../shared';

/** A `read_page` tree node as the model receives it. */
export interface ReadPageNode {
    refId:      string
    tagName:    string
    role:       string
    name:       string
    value?:     string
    attributes: Record<string, string>
    children:   ReadPageNode[]
}

/** The inline part of a `read_page` result (everything but `_fullOutput`). */
export interface InlineReadPage {
    root:      ReadPageNode | null
    truncated: boolean
    /** Length (JS string length) of the JSON of `root`; 2 when there is none. */
    chars:     number
    url:       string
    title:     string
}

/**
 * Bytes kept free for the fields the app adds beside a cut tree once it has
 * saved the full one: `fullOutputPath`, `fullOutputBytes`,
 * `fullOutputTruncated` and `fullOutputNote`.
 *
 * Worst case: those four keys, their punctuation, an 8-digit byte count
 * (5,000,000 characters of JSON are at most 15,000,000 bytes), `false` and
 * a `read_page` note (`ToolDispatcher.readPageCutNote`) of at most 231 bytes
 * of JSON string content (guarded by
 * `tests/contract/inline-limits-parity.test.ts`) take 326
 * bytes. The path is the home directory followed by at most 147 bytes
 * (`/Library/Containers/com.rungie.claude-in-safari/Data/Library/Caches/page-reads/`
 * plus `<session>-read_page-<13-digit ms>-<n>.json`, counting a 36-character
 * session id, longer than the real one). That leaves 527 bytes for the home
 * directory: `/Users/` plus a 255-byte account name (the longest one path
 * component can be) is 262. The `,"step":N` a `browser_batch` adds is charged
 * by the app separately.
 */
export const FILE_FIELDS_RESERVE_BYTES = 1000;

/** The most UTF-8 bytes of result JSON a `read_page` result carries inline. */
export const READ_PAGE_INLINE_MAX_BYTES = INLINE_RESULT_MAX_BYTES - FILE_FIELDS_RESERVE_BYTES;

/**
 * In a cut result, `url` and `title` are cut to this many bytes of JSON
 * string content (ending in `…`), so they can never crowd out the tree.
 */
export const CUT_RESULT_STRING_MAX_BYTES = 4000;

/** A placeholder root's `tagName` and `role` are cut to this many bytes. */
const PLACEHOLDER_STRING_MAX_BYTES = 256;

const ELLIPSIS = '…';

/** UTF-8 byte length of a string (a lone surrogate counts 3, as U+FFFD). */
export function utf8ByteLength(s: string): number {
    let bytes = 0;
    for(let i = 0; i < s.length; i += 1) {
        // A surrogate pair gives its code point; a lone surrogate itself.
        const cp = s.codePointAt(i) ?? 0;
        if(cp < 0x80) {
            bytes += 1;
        } else if(cp < 0x8_00) {
            bytes += 2;
        } else if(cp > 0xFF_FF) {
            bytes += 4;
            i += 1;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

/** UTF-8 bytes `s` takes inside a JSON string literal (escapes included). */
function jsonStringBytes(s: string): number {
    return utf8ByteLength(JSON.stringify(s)) - 2;
}

/**
 * `s` unchanged if its JSON string content is at most `maxBytes` UTF-8
 * bytes; otherwise its longest code-point prefix that fits with `…` appended.
 */
export function cutJsonString(s: string, maxBytes: number): string {
    if(jsonStringBytes(s) <= maxBytes) {
        return s;
    }
    const room = maxBytes - utf8ByteLength(ELLIPSIS);
    let used = 0;
    let end = 0;
    for(const cp of s) {
        const cost = jsonStringBytes(cp);
        if(used + cost > room) {
            break;
        }
        used += cost;
        end += cp.length;
    }
    return s.slice(0, end) + ELLIPSIS;
}

/** JSON of `node` without its children (`"children":[]`). */
function ownJson(node: ReadPageNode): string {
    return JSON.stringify({ ...node, children: [] });
}

/** A root with no name, attributes, value or children, for a root that alone is over budget. */
function placeholderRoot(root: ReadPageNode): ReadPageNode {
    return {
        refId:      root.refId,
        tagName:    cutJsonString(root.tagName, PLACEHOLDER_STRING_MAX_BYTES),
        role:       cutJsonString(root.role, PLACEHOLDER_STRING_MAX_BYTES),
        name:       '',
        attributes: {},
        children:   [],
    };
}

/**
 * The largest level-order prefix of `root`'s tree whose JSON is at most
 * `maxChars` characters and `maxBytes` UTF-8 bytes, or `null` if not even
 * the root fits.
 *
 * Nodes are taken breadth-first (every level before the next, each level in
 * document order) and the walk stops at the first node that does not fit, so
 * the result keeps the page's shallow structure, has no gaps among siblings,
 * and every kept node's ancestors are kept. Linear: each node is serialised
 * once, without its children; the sizes add up exactly to the JSON of the
 * kept tree.
 */
function levelOrderPrefix(root: ReadPageNode, maxChars: number, maxBytes: number): ReadPageNode | null {
    // `parent` is the kept copy the node joins. The loop sees entries
    // appended while it runs (an array iterator re-reads the length).
    const queue: { node: ReadPageNode, parent: ReadPageNode | null }[] = [{ node: root, parent: null }];
    let fittedRoot: ReadPageNode | null = null;
    let chars = 0;
    let bytes = 0;
    for(const { node, parent } of queue) {
        const own = ownJson(node);
        // A comma before every kept sibling after the first.
        const separator = parent !== null && parent.children.length > 0 ? 1 : 0;
        const nodeChars = own.length + separator;
        const nodeBytes = utf8ByteLength(own) + separator;
        if(chars + nodeChars > maxChars || bytes + nodeBytes > maxBytes) {
            break;
        }
        chars += nodeChars;
        bytes += nodeBytes;
        const copy: ReadPageNode = { ...node, children: [] };
        if(parent === null) {
            fittedRoot = copy;
        } else {
            parent.children.push(copy);
        }
        for(const child of node.children) {
            queue.push({ node: child, parent: copy });
        }
    }
    return fittedRoot;
}

/**
 * `walked` if its tree JSON is at most `maxChars` characters and its whole
 * JSON at most {@link READ_PAGE_INLINE_MAX_BYTES} UTF-8 bytes (returned as
 * is, byte for byte). Otherwise a cut result, `truncated: true`:
 *
 * - `url` and `title` cut to {@link CUT_RESULT_STRING_MAX_BYTES};
 * - the largest level-order prefix of the tree that keeps both limits
 *   ({@link levelOrderPrefix});
 * - if not even the root node fits, a placeholder root (same `refId`, no
 *   name, attributes or children), which always fits the byte limit and is
 *   the only case where `chars` can exceed `maxChars`.
 *
 * `chars` stays the JS string length of the JSON of the returned `root`.
 */
export function fitInlineReadPage(walked: Omit<InlineReadPage, 'chars'>, maxChars: number): InlineReadPage {
    const rootJson = walked.root === null ? null : JSON.stringify(walked.root);
    const full: InlineReadPage = {
        root:      walked.root,
        truncated: walked.truncated,
        chars:     rootJson?.length ?? 2,
        url:       walked.url,
        title:     walked.title,
    };
    if(fits(full, rootJson, maxChars)) {
        return full;
    }
    const url = cutJsonString(walked.url, CUT_RESULT_STRING_MAX_BYTES);
    const title = cutJsonString(walked.title, CUT_RESULT_STRING_MAX_BYTES);
    if(walked.root === null) {
        return { root: null, truncated: true, chars: 2, url, title };
    }
    // Any root that fits the byte limit has fewer than INLINE_RESULT_MAX_BYTES
    // characters, so this `chars` has at least as many digits as the real one.
    // `false` is one byte longer than the real `true`: measuring with it means
    // a tree is never kept whole only thanks to that byte, so a cut result
    // with its url and title intact always lost at least one node.
    const envelope = JSON.stringify({ root: null, truncated: false, chars: INLINE_RESULT_MAX_BYTES, url, title });
    const treeBytes = READ_PAGE_INLINE_MAX_BYTES - (utf8ByteLength(envelope) - 'null'.length);
    const root = levelOrderPrefix(walked.root, maxChars, treeBytes) ?? placeholderRoot(walked.root);
    return { root, truncated: true, chars: JSON.stringify(root).length, url, title };
}

/** True when `result` (whose root serialises to `rootJson`) is within both limits. */
function fits(result: InlineReadPage, rootJson: string | null, maxChars: number): boolean {
    if(rootJson === null) {
        return utf8ByteLength(JSON.stringify(result)) <= READ_PAGE_INLINE_MAX_BYTES;
    }
    if(rootJson.length > maxChars) {
        return false;
    }
    const envelope = JSON.stringify({ ...result, root: null });
    return utf8ByteLength(envelope) - 'null'.length + utf8ByteLength(rootJson) <= READ_PAGE_INLINE_MAX_BYTES;
}
