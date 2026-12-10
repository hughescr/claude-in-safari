/**
 * Full-output side channel for `read_page` and `get_page_text`.
 *
 * When a read's inline result is truncated, the handler also attaches the
 * complete output (up to a hard cap) in the reserved `_fullOutput` field.
 * The Swift dispatcher always strips that field before the result reaches
 * the MCP client, writes the content to a file in the app's sandbox Caches
 * directory, and adds `fullOutputPath` / `fullOutputBytes` /
 * `fullOutputTruncated` / `fullOutputNote` instead. See `docs/PROTOCOL.md`
 * "Result data: full output of truncated reads".
 *
 * ## Size budget
 *
 * The extension → app response travels as one JSON frame capped at 16 MiB.
 * Every budget here is in worst-case wire bytes (`wireWeight` in
 * `src/shared/wire-budget.ts`). A read's result (inline part plus full
 * output) may use its *frame share*: the whole frame minus headroom for a
 * top-level call, or the share `browser_batch` hands each batched read
 * (`ToolHandlerContext.fullOutputFrameShare`). The full output gets what the
 * share leaves after the inline result, capped at {@link FULL_OUTPUT_MAX}
 * ({@link fullOutputBudget}); content longer than that is cut and flagged
 * `truncated`. `browser_batch` also re-checks the assembled response and
 * drops `_fullOutput` fields if later steps pushed it over the frame.
 */

import { FRAME_HEADROOM_BYTES, FRAME_MAX_BYTES, jsonWireWeight, wireWeight } from '../../shared';

/**
 * Hard cap shared by `read_page.max_chars` (upper bound) and the full-output
 * side channel (worst-case wire bytes).
 */
export const FULL_OUTPUT_MAX = 5_000_000;

/** Reserved result field carrying the full output to the Swift side. */
export interface FullOutput {
    content:   string
    ext:       'json' | 'txt'
    /** True when the content itself had to be cut to fit the budget. */
    truncated: boolean
}

/**
 * Worst-case-byte budget for the full output: what `frameShare` leaves after
 * the inline result, capped at {@link FULL_OUTPUT_MAX}. `frameShare` defaults
 * to the whole frame minus headroom (a top-level call). Returns 0 or less
 * when there is no room (the caller then skips the side channel).
 */
export function fullOutputBudget(inlineResult: object, frameShare = FRAME_MAX_BYTES - FRAME_HEADROOM_BYTES): number {
    return Math.min(FULL_OUTPUT_MAX, frameShare - jsonWireWeight(inlineResult));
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
 * Serialise a plain tree as JSON within `budget` worst-case wire bytes.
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
    // `reserve` is the weight of the closing `]}` of every open ancestor.
    function emit(node: PlainReadPageNode, separator: string, reserve: number): boolean {
        const head = separator + nodeHead(node);
        const cost = wireWeight(head);
        if(used + cost + 2 + reserve > budget) {
            truncated = true;
            return false;
        }
        parts.push(head);
        used += cost;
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
