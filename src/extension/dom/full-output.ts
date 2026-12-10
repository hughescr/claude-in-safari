/**
 * Full-output side channel for `read_page` and `get_page_text`.
 *
 * When a read's inline result is truncated, the handler also attaches the
 * complete output (up to {@link FULL_OUTPUT_MAX}) in the reserved
 * `_fullOutput` field. The Swift dispatcher always strips that field before
 * the result reaches the MCP client, writes the content to a file in the
 * app's sandbox Caches directory, and adds `fullOutputPath` /
 * `fullOutputBytes` / `fullOutputTruncated` / `fullOutputNote` instead. See
 * `docs/PROTOCOL.md` "Result data: full output of truncated reads".
 *
 * ## Size cap
 *
 * One plain constant, {@link FULL_OUTPUT_MAX} (5,000,000), whatever else is in
 * the response and however many reads share a `browser_batch`:
 *
 * - `get_page_text`: the saved text is at most that many UTF-8 bytes, cut at a
 *   code-point boundary (the page-world function does the cut; see
 *   `fullMaxBytes` in `injected-get-page-text.ts`).
 * - `read_page`: the saved JSON is at most that many characters (JS string
 *   length) and is still valid JSON ({@link serializeTreeWithinBudget}).
 *
 * Content longer than the cap is cut and flagged `truncated`.
 */

/**
 * Hard cap shared by `read_page.max_chars` (upper bound) and the full-output
 * side channel (UTF-8 bytes of `get_page_text` text; characters of
 * `read_page` JSON).
 */
export const FULL_OUTPUT_MAX = 5_000_000;

/** Reserved result field carrying the full output to the Swift side. */
export interface FullOutput {
    content:   string
    ext:       'json' | 'txt'
    /** True when the content itself had to be cut to fit {@link FULL_OUTPUT_MAX}. */
    truncated: boolean
}

/** Node shape of the plain (ref-less) `read_page` full-output tree. */
export interface PlainReadPageNode {
    tagName:    string
    role:       string
    name:       string
    value?:     string
    attributes: Record<string, string>
    children:   PlainReadPageNode[]
}

/** `{"tagName":…,"children":[` — the node's JSON up to its first child. */
function nodeHead(node: PlainReadPageNode): string {
    const own: Record<string, unknown> = { tagName: node.tagName, role: node.role, name: node.name };
    if(node.value !== undefined) {
        own.value = node.value;
    }
    own.attributes = node.attributes;
    own.children = [];
    // Drop the trailing `]}` so children can be appended.
    return JSON.stringify(own).slice(0, -2);
}

/**
 * Serialise a plain tree as JSON of at most `budget` characters (JS string
 * length).
 *
 * Emits nodes in document (pre-)order and stops at the first node that does
 * not fit, keeping every node emitted so far and closing all open brackets,
 * so the output is always valid JSON. Linear in the tree size: each node is
 * stringified once (without its children).
 */
export function serializeTreeWithinBudget(root: PlainReadPageNode | null, budget: number): { json: string, truncated: boolean } {
    if(root === null) {
        return { json: 'null', truncated: false };
    }
    const parts: string[] = [];
    let used = 0;
    let truncated = false;
    // `reserve` is the length of the closing `]}` of every open ancestor.
    function emit(node: PlainReadPageNode, separator: string, reserve: number): boolean {
        const head = separator + nodeHead(node);
        if(used + head.length + 2 + reserve > budget) {
            truncated = true;
            return false;
        }
        parts.push(head);
        used += head.length;
        for(const [i, child] of node.children.entries()) {
            if(!emit(child, i === 0 ? '' : ',', reserve + 2)) {
                break;
            }
        }
        parts.push(']}');
        used += 2;
        return !truncated;
    }
    emit(root, '', 0);
    if(parts.length === 0) {
        // Not even the root fits.
        return { json: 'null', truncated: true };
    }
    return { json: parts.join(''), truncated };
}
