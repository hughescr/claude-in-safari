/**
 * E2E tier: DOM-read tools — `read_page`, `get_page_text`, `find`.
 *
 * These three tools all run an ISOLATED-world walker over the live page and
 * return a structured snapshot; none of them mutate the DOM or drive native
 * input, so they are the cheapest "real Safari" tier to assert. Every case here
 * opens its own tab via `withTab`, navigates to a CSP-free fixture route, and
 * polls a read-back tool until the expected content appears BEFORE asserting
 * (navigate does NOT await page load — see CLAUDE.md / navigate.ts).
 *
 * Field-shape facts confirmed against `src/extension/dom/handlers.ts` +
 * `injected-read-page.ts` + `injected-find.ts` and the tool-schema snapshot
 * before asserting:
 *   - read_page result: { root, truncated, chars, url, title }.
 *       root node: { refId, tagName, role, name, attributes, children, value? }.
 *   - get_page_text result: { text, url, title, truncated }.
 *   - find result: { matches, total, returned }.
 *       match: { refId, tagName, text, role, attributes }.
 *
 * tagName CASING NOTE: the real injected walkers emit `el.tagName.toLowerCase()`
 * (e.g. `body`, `a`, `button`), even though the BRIEF and the contract fixtures
 * spell them upper-case (`BODY`, `A`, `BUTTON`). The contract fixtures are
 * upper-case only because their `FakeElement` stub returns a canned value that
 * bypasses the `.toLowerCase()`. On REAL Safari the value is lower-case. To stay
 * correct under both spellings we compare tagName case-insensitively via
 * `.toUpperCase()`.
 *
 * REF discipline: `find` resets the per-tab ref scope and `read_page` is
 * monotonic; an old `ref_N` may silently match a different element after a
 * navigation. This file never caches a ref across a navigation — each case
 * re-runs its read in the same freshly-navigated tab and consumes nothing
 * downstream.
 *
 * Imports are restricted to the two frozen harness modules (`context`,
 * `assertions`) per the suite contract.
 */

import { expect } from 'bun:test';
import { expectOk, expectToolError, pollUntil } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

/** Per-call timeout budget — worker cold-launch + accept backoff headroom. */
const CALL_TIMEOUT_MS = 45_000;
/** Poll interval while waiting for navigate's (un-awaited) page load. */
const POLL_INTERVAL_MS = 300;

/** Shape of a read_page accessibility-tree node (handler-side projection). */
interface ReadPageNode {
    refId:      string
    tagName:    string
    role:       string
    name:       string
    value?:     string
    attributes: Record<string, string>
    children:   ReadPageNode[]
}

/** Shape of the read_page handler result envelope. */
interface ReadPageData {
    root:      ReadPageNode | null
    truncated: boolean
    chars:     number
    url:       string
    title:     string
}

/** Shape of the get_page_text handler result envelope. */
interface GetPageTextData {
    text:      string
    url:       string
    title:     string
    truncated: boolean
}

/** Shape of one find match. */
interface FindMatch {
    refId:      string
    tagName:    string
    text:       string
    role:       string
    attributes: Record<string, string>
}

/** Shape of the find handler result envelope. */
interface FindData {
    matches:  FindMatch[]
    total:    number
    returned: number
}

/**
 * Navigate `tabId` to `url`, then poll `get_page_text` until its extracted text
 * contains `marker`. Returns the settled `get_page_text` data so the caller can
 * reuse it. This is the load-barrier every case crosses before asserting page
 * content (navigate.ts returns before the page finishes loading).
 */
async function navigateAndAwait(
    tabId: number,
    url: string,
    marker: string
): Promise<GetPageTextData> {
    const nav = await getClient().callTool('navigate', { url, tabId });
    expectOk(nav);
    // pollUntil returns the first truthy value; the falsy sentinel is `false`,
    // so its inferred T is `GetPageTextData | false`. At a successful return the
    // value is always the data object (never `false`), so we narrow it back.
    const settled = await pollUntil<GetPageTextData | false>(
        async () => {
            const res = await getClient().callTool('get_page_text', { tabId });
            if(res.isError) {
                return false;
            }
            const data = res.data as GetPageTextData;
            return data.text.includes(marker) ? data : false;
        },
        { timeoutMs: CALL_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS }
    );
    return settled as GetPageTextData;
}

/** Recursively flatten a read_page tree into a depth-first node list. */
function flattenTree(node: ReadPageNode | null): ReadPageNode[] {
    if(node === null) {
        return [];
    }
    const out: ReadPageNode[] = [node];
    for(const child of node.children) {
        out.push(...flattenTree(child));
    }
    return out;
}

gatedDescribe('dom-read tools (read_page, get_page_text, find)', () => {
    gatedIt('read_page returns the accessibility tree for /basic', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            // Cross the load barrier first: get_page_text must see the page text
            // before read_page's tree will reflect it.
            await navigateAndAwait(tabId, url, 'Hello E2E');

            const res = await getClient().callTool('read_page', {
                tabId,
                depth:     5,
                max_chars: 5000,
            });
            const data = expectOk(res) as ReadPageData;

            // Envelope fields.
            expect(data.title).toBe('E2E Basic Page');
            expect(data.url.endsWith('/basic')).toBe(true);
            expect(typeof data.chars).toBe('number');
            expect(data.root).not.toBeNull();

            // Root is the <body> (tagName lower-cased by the injected walker;
            // compared case-insensitively per the casing note above).
            // `expectOk` + the `not.toBeNull()` above guarantee root is present.
            const root = data.root!;
            expect(root.tagName.toUpperCase()).toBe('BODY');
            expect(typeof root.refId).toBe('string');
            expect(root.refId).toMatch(/^ref_\d+$/);

            // The fixture's <a id="lnk" href="/basic2">Next</a> must surface as
            // an anchor node whose accessible name is "Next" and whose refId is
            // a well-formed wire ref.
            const nodes = flattenTree(root);
            const anchor = nodes.find(
                n => n.tagName.toUpperCase() === 'A' && n.name === 'Next'
            );
            expect(anchor).toBeDefined();
            const link = anchor!;
            expect(link.refId).toMatch(/^ref_\d+$/);
        }, url);
    });

    gatedIt('read_page rejects a non-numeric tabId (SDK reject OR invalid_params)', async () => {
        // The wire-shape contract: a malformed params SHAPE may be rejected at
        // the JSON-RPC schema layer (SDK throws, -32602) OR by the dispatcher's
        // own validation (a tool-level isError with errorCode "invalid_params").
        // Either is an acceptable rejection of a string tabId; accept both, but
        // a SILENT SUCCESS is a real failure. `callTool`'s return type carries
        // through `Awaited<...>` so `res` is correctly typed without importing
        // ToolResult (the suite imports only from context/assertions).
        type CallResult = Awaited<ReturnType<ReturnType<typeof getClient>['callTool']>>;
        let res: CallResult | undefined;
        try {
            res = await getClient().callTool('read_page', { tabId: 'not-a-number' });
        } catch{
            // SchemaValidator rejected at the JSON-RPC layer before dispatch —
            // an acceptable rejection path; nothing further to assert.
            res = undefined;
        }
        if(res !== undefined) {
            // Did not throw at the SDK layer → must be a tool-level invalid_params
            // error; this also fails the test if the call silently succeeded.
            expectToolError(res, 'invalid_params');
        }
    });

    gatedIt('get_page_text extracts text + metadata for /basic', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            // pollUntil rides out navigate's un-awaited load until the marker
            // sentence is present.
            const data = await navigateAndAwait(tabId, url, 'Hello E2E');

            expect(data.text).toContain('Hello E2E');
            expect(data.title).toBe('E2E Basic Page');
            expect(data.url.endsWith('/basic')).toBe(true);
            expect(data.truncated).toBe(false);
        }, url);
    });

    gatedIt('find locates "Item 3" among the /refs buttons', async () => {
        const url = `${getBaseUrl()}/refs`;
        await withTab(async (tabId) => {
            // /refs renders five <button class="rb">Item N</button>; await the
            // marker text before searching so find walks a settled DOM.
            await navigateAndAwait(tabId, url, 'Item 3');

            const res = await getClient().callTool('find', { query: 'Item 3', tabId });
            const data = expectOk(res) as FindData;

            expect(typeof data.total).toBe('number');
            expect(typeof data.returned).toBe('number');
            expect(data.matches.length).toBeGreaterThan(0);
            expect(data.returned).toBe(data.matches.length);

            // At least one match is the "Item 3" button — a BUTTON whose text
            // contains "Item 3" and whose refId is a fresh wire ref.
            const hit = data.matches.find(
                m => m.tagName.toUpperCase() === 'BUTTON' && m.text.includes('Item 3')
            );
            expect(hit).toBeDefined();
            const match = hit!;
            expect(match.refId).toMatch(/^ref_\d+$/);
        }, url);
    });
});
