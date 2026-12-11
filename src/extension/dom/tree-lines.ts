/**
 * The line form of a `read_page` tree that the app diffs before and after an
 * acting tool call (`pageDiff`; see `docs/PROTOCOL.md` "Result data: page
 * diff"): one line per node, in document (pre-)order, each line two spaces per
 * level of depth followed by the node's JSON without `children`.
 */

import { type ElementState, SCROLL_KEY_ORDER, STATE_KEY_ORDER } from './element-state';
import type { InjectedReadPageNode } from './injected-read-page';
import { ATTRIBUTE_KEYS, inKeyOrder } from './node-key-order';

/** `state` with its keys, and those of its `scroll` and any other nested object, in canonical order. */
function orderedState(state: ElementState): Record<string, unknown> {
    return inKeyOrder(state, STATE_KEY_ORDER, { scroll: SCROLL_KEY_ORDER });
}

/**
 * A node's own fields, without `children`, in the tree's key order (`refId`,
 * `tagName`, `role`, `name`, `value`?, `attributes`, `state`?), and every
 * nested object (`attributes`, `state`, `state.scroll`) in its canonical key
 * order (`node-key-order.ts`; the documented order, unknown keys sorted after
 * it), whatever order the keys arrived in. The one definition of that order:
 * the size-bounded tree serialiser uses it too, so the saved file (and the
 * `chars` count, which is the length of that serialisation) and the diff lines
 * print each node alike, and two walks of an unchanged page print the same
 * text. The inline `root` is not covered: the app decodes it and encodes it
 * again for the client, in its own key order.
 */
export function nodeFields(node: InjectedReadPageNode): Record<string, unknown> {
    const own: Record<string, unknown> = { refId: node.refId, tagName: node.tagName, role: node.role, name: node.name };
    if(node.value !== undefined) {
        own.value = node.value;
    }
    own.attributes = inKeyOrder(node.attributes, ATTRIBUTE_KEYS);
    if(node.state !== undefined) {
        own.state = orderedState(node.state);
    }
    return own;
}

/** A tree printed by {@link printTreeLines}. */
export interface TreeLines {
    /** The lines, joined by `\n` (no trailing newline); `''` for no tree. */
    text:      string
    lineCount: number
    /** True when a node was left out to stay within the size limit. */
    truncated: boolean
}

/**
 * Print `root` one node per line: `'  '.repeat(depth)` then
 * `JSON.stringify` of the node without `children`. `JSON.stringify` escapes
 * every line break inside a value, so each node is exactly one line. The text
 * holds at most `maxChars` characters (JS string length, the joining newlines
 * included): it stops at the first node whose line does not fit, so it is
 * always cut on a line boundary, and `truncated` says whether it was.
 */
export function printTreeLines(root: InjectedReadPageNode | null, maxChars: number): TreeLines {
    const lines: string[] = [];
    let used = 0;
    let truncated = false;
    function emit(node: InjectedReadPageNode, depth: number): boolean {
        const line = '  '.repeat(depth) + JSON.stringify(nodeFields(node));
        const cost = line.length + (lines.length === 0 ? 0 : 1);
        if(used + cost > maxChars) {
            truncated = true;
            return false;
        }
        lines.push(line);
        used += cost;
        return node.children.every(child => emit(child, depth + 1));
    }
    if(root !== null) {
        emit(root, 0);
    }
    return { text: lines.join('\n'), lineCount: lines.length, truncated };
}

/** Lower-case hex SHA-256 of `text`'s UTF-8 bytes: a snapshot's `hash`. */
export async function hashLines(text: string): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
