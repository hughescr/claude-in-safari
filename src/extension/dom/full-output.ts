/**
 * `read_page`'s part of the full-output side channel: the plain (ref-less)
 * tree and its size-bounded JSON serialisation. The side channel itself
 * (`FULL_OUTPUT_MAX`, `FullOutput`) lives in `src/shared/full-output.ts`.
 */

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
