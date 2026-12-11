/**
 * Size-bounded JSON serialisation of a `read_page` tree. The full-output side
 * channel itself (`FULL_OUTPUT_MAX`, `FullOutput`) lives in
 * `src/shared/full-output.ts`.
 */

import type { InjectedReadPageNode } from './injected-read-page';

/** `{"refId":…,"children":[` — the node's JSON up to its first child. */
function nodeHead(node: InjectedReadPageNode): string {
    const own: Record<string, unknown> = { refId: node.refId, tagName: node.tagName, role: node.role, name: node.name };
    if(node.value !== undefined) {
        own.value = node.value;
    }
    own.attributes = node.attributes;
    if(node.state !== undefined) {
        own.state = node.state;
    }
    own.children = [];
    // Drop the trailing `]}` so children can be appended.
    return JSON.stringify(own).slice(0, -2);
}

/**
 * Serialise a `read_page` tree as JSON of at most `budget` characters (JS
 * string length).
 *
 * Emits nodes in document (pre-)order and stops at the first node that does
 * not fit, keeping every node emitted so far and closing all open brackets,
 * so the output is always valid JSON. Linear in the tree size: each node is
 * stringified once (without its children). `truncated` is true when a node was
 * left out; `json` is `'null'` for no tree, or when not even the root fits
 * (then `truncated` is true).
 */
export function serializeTreeWithinBudget(root: InjectedReadPageNode | null, budget: number): { json: string, truncated: boolean } {
    if(root === null) {
        return { json: 'null', truncated: false };
    }
    const parts: string[] = [];
    let used = 0;
    let truncated = false;
    // `reserve` is the length of the closing `]}` of every open ancestor.
    function emit(node: InjectedReadPageNode, separator: string, reserve: number): boolean {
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
