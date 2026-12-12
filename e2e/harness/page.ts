/**
 * Page helpers shared by the tool-test files: wait for a fixture page, and
 * resolve an element's ref from a fresh `read_page` tree.
 */

import { expectOk, pollUntil, readBackString } from './assertions';
import { getClient } from './context';

/** A `read_page` node, as returned by the live handler (the subset tests read). */
export interface PageNode {
    refId:      string
    tagName:    string
    role:       string
    name:       string
    value?:     string
    attributes: Record<string, string>
    children:   PageNode[]
}

/**
 * A well-formed ref no tab has ever been issued, so it is `ref_unknown`
 * (above the ref mark), never `ref_stale`: the mark is the highest number
 * issued in any tab, and it can never reach the largest exact integer. A
 * fixed number, not one derived from a page's own refs: on a page shared by
 * several tests the page's refs can be far below the mark (other tabs, and a
 * timed-out walk's whole reserve, raise it). For the same reason a live test
 * cannot name "mark + 1" without another allocation raising the mark in
 * between; that boundary is pinned in `tests/unit/shared/refs.test.ts`.
 */
export const NEVER_ISSUED_REF = `ref_${Number.MAX_SAFE_INTEGER.toString()}`;

/** Poll budget for a page that outlasted navigate's 10 s load wait. */
export const READY_POLL = { timeoutMs: 20_000, intervalMs: 250 } as const;
/** Poll budget for a page-side effect (listeners fire a tick after the call). */
export const EFFECT_POLL = { timeoutMs: 15_000, intervalMs: 200 } as const;

/**
 * Wait until the tab's `document.title` equals `expected`. `withTab(body, url)`
 * navigates the new tab, and `navigate` returns after the load or after its
 * 10 s wait (`waitedForLoad: false`), so callers poll for the page first.
 */
export async function waitForTitle(tabId: number, expected: string): Promise<void> {
    await pollUntil(
        async () => (await readBackString(tabId, 'document.title')) === expected,
        READY_POLL
    );
}

/** Depth-first search for the node whose `attributes.id` matches `id`. */
export function findNodeById(node: PageNode, id: string): PageNode | undefined {
    if(node.attributes.id === id) {
        return node;
    }
    for(const child of node.children) {
        const hit = findNodeById(child, id);
        if(hit !== undefined) {
            return hit;
        }
    }
    return undefined;
}

/**
 * Resolve a fresh `ref_<N>` for the element with the given DOM `id` by walking
 * a fresh `read_page` tree (filter `'all'`, so non-interactive nodes are
 * included). Call it right before the ref is used; never keep a ref across a
 * navigation (the old element's ref is then `ref_stale`).
 */
export async function refByElementId(tabId: number, id: string): Promise<string> {
    const data = expectOk(
        await getClient().callTool('read_page', { tabId, filter: 'all' })
    ) as { root: PageNode | null };
    if(data.root === null) {
        throw new Error(`read_page returned a null root for tab ${tabId.toString()}`);
    }
    const found = findNodeById(data.root, id);
    if(found === undefined) {
        throw new Error(`no read_page node with id="${id}" in tab ${tabId.toString()}`);
    }
    return found.refId;
}
