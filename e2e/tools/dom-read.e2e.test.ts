/**
 * E2E tier: DOM-read tools — `read_page`, `get_page_text`, `find`.
 *
 * These three tools all run an ISOLATED-world walker over the live page and
 * return a structured snapshot; none of them mutate the DOM or drive native
 * input, so they are the cheapest "real Safari" tier to assert. Every case here
 * opens its own tab via `withTab`, navigates to a CSP-free fixture route, and
 * polls a read-back until the expected content appears BEFORE asserting
 * (`navigate` returns once the page has loaded; the poll covers a load that
 * outlasted its 10 s wait — see `src/extension/tabs/navigate.ts`).
 *
 * Field-shape facts confirmed against `src/extension/dom/handlers.ts` +
 * `injected-read-page.ts` + `injected-find.ts` and the tool-schema snapshot
 * before asserting:
 *   - read_page result: { root, truncated: false, chars, url, title } when the
 *       tree fits max_chars and the 50,000-byte inline result limit;
 *       otherwise { truncated: true, chars, url, title } (no root) plus
 *       fullOutputPath / fullOutputBytes / fullOutputTruncated / fullOutputNote
 *       for the whole tree, refs included, saved to a file.
 *       node: { refId, tagName, role, name, value?, attributes, state?, children }.
 *   - get_page_text result: { text, url, title, truncated }; over the inline
 *       result limit { url, title, truncated: true } plus the file fields.
 *   - find result: { matches, total, returned }.
 *       match: { refId, tagName, text, role, attributes }.
 *
 * tagName CASING CONTRACT: the injected walkers emit `el.tagName` verbatim —
 * UPPER-case for HTML elements (`BODY`, `A`, `BUTTON`), matching the BRIEF and
 * the contract fixtures. A chrome-trained client doing a case-sensitive
 * `tagName === 'BUTTON'` check must match on Safari, so this suite asserts the
 * casing SENSITIVELY (no `.toUpperCase()` softening). `role` stays lower-case
 * by design and is asserted separately where relevant.
 *
 * REF contract: an element keeps its `ref_N` for as long as it exists, shared
 * by `find` and `read_page`. Numbers come from one high-water mark shared by
 * ALL tabs and are never reused, and a ref resolves only in the tab that issued
 * it. A number at or below the mark that does not resolve in the given tab
 * (from before a navigation that back/forward did not restore, from another
 * tab, or from a closed tab) is
 * `ref_stale`; a number above the mark is `ref_unknown`. The ref tests below
 * assert exactly that.
 *
 * Imports are restricted to the two frozen harness modules (`context`,
 * `assertions`) per the suite contract, plus `node:fs` to check saved
 * full-output files on disk.
 */

import { readFileSync, statSync } from 'node:fs';
import { expect } from 'bun:test';
import { expectOk, expectToolError, pollUntil, readBackString } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

/** Per-call timeout budget — worker cold-launch + accept backoff headroom. */
const CALL_TIMEOUT_MS = 45_000;
/** Poll interval while waiting for a page that outlasted navigate's load wait. */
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
 * Navigate `tabId` to `url`, then poll until the page's text contains
 * `marker`. `navigate` returns once the new page has loaded, so the first
 * probe normally passes; the poll covers a load that outlasted navigate's
 * 10 s wait (`waitedForLoad: false`).
 *
 * The probe is a small `javascript_tool` read of `document.body.textContent`,
 * not `get_page_text`: a page whose text is over the 50,000-byte inline
 * result limit (e.g. /bigpage) gets a `get_page_text` result with no `text`
 * (the text is filed), so `get_page_text` cannot serve as a readiness probe
 * for every page.
 */
async function navigateAndAwait(
    tabId: number,
    url: string,
    marker: string
): Promise<void> {
    const nav = await getClient().callTool('navigate', { url, tabId });
    expectOk(nav);
    const probe = `document.body !== null && document.body.textContent.includes(${JSON.stringify(marker)}) ? 'ready' : ''`;
    await pollUntil(
        async () => (await readBackString(tabId, probe)) === 'ready',
        { timeoutMs: CALL_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS }
    );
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

/**
 * FIND_LIMIT (from `src/extension/dom/handlers.ts`) is 20.
 * The /manyrefs fixture renders 25 buttons so total > FIND_LIMIT and the
 * handler sets cappedTotal = FIND_LIMIT + 1 = 21. We assert counts, not the
 * specific refs returned, to stay deterministic under scorer tie-breaking.
 */
const FIND_LIMIT = 20;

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
            expect(data.chars).toBeGreaterThan(0);
            expect(data.root).not.toBeNull();

            // Root is the <body>: tagName is emitted verbatim (UPPER-case) per
            // the casing contract above, so it is asserted case-SENSITIVELY.
            // `expectOk` + the `not.toBeNull()` above guarantee root is present.
            const root = data.root!;
            expect(root.tagName).toBe('BODY');
            expect(typeof root.refId).toBe('string');
            expect(root.refId).toMatch(/^ref_\d+$/);

            // The fixture's <a id="lnk" href="/basic2">Next</a> must surface as
            // an anchor node whose accessible name is "Next" and whose refId is
            // a well-formed wire ref.
            const nodes = flattenTree(root);
            const anchor = nodes.find(
                n => n.tagName === 'A' && n.name === 'Next'
            );
            expect(anchor).toBeDefined();
            const link = anchor!;
            expect(link.refId).toMatch(/^ref_\d+$/);
        }, url);
    });

    gatedIt('read_page rejects a non-numeric tabId with JSON-RPC invalid params (-32602)', async () => {
        // The MCP server checks `arguments` against the tool's declared
        // inputSchema before dispatching (`MCPServer` → `ToolRegistry.
        // argumentProblem`) and answers a mismatch with the JSON-RPC error
        // -32602, which the SDK client surfaces as a thrown McpError.
        const call = getClient().callTool('read_page', { tabId: 'not-a-number' });
        await expect(call).rejects.toMatchObject({ code: -32_602 });
        await expect(call).rejects.toThrow('tabId');
    });

    gatedIt('get_page_text extracts text + metadata for /basic', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Hello E2E');

            const data = expectOk(await getClient().callTool('get_page_text', { tabId })) as GetPageTextData;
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

            expect(data.matches.length).toBeGreaterThan(0);
            expect(data.returned).toBe(data.matches.length);
            expect(data.total).toBeGreaterThanOrEqual(data.returned);

            // At least one match is the "Item 3" button — a BUTTON whose text
            // contains "Item 3" and whose refId is a fresh wire ref.
            const hit = data.matches.find(
                m => m.tagName === 'BUTTON' && m.text.includes('Item 3')
            );
            expect(hit).toBeDefined();
            const match = hit!;
            expect(match.refId).toMatch(/^ref_\d+$/);
        }, url);
    });

    gatedIt('find truncation: >20 matches yields returned===20 and total===21 (FIND_LIMIT+1 cap)', async () => {
        // The /manyrefs fixture renders 25 <button>Pick me</button> elements.
        // The handler's literal scorer matches all 25, but caps:
        //   returned = min(matches, FIND_LIMIT)       = 20
        //   total    = min(rawTotal, FIND_LIMIT + 1)  = 21  ("more than 20 exist")
        // This asserts the "up to 20 elements" contract of the tool
        // description and the `total` / `truncated` fields documented in
        // `docs/PROTOCOL.md`.
        // We assert COUNTS, not which specific refs came back, to stay
        // deterministic under scorer tie-breaking across 25 identical buttons.
        const url = `${getBaseUrl()}/manyrefs`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'MANYREFS_MARKER');

            const res = await getClient().callTool('find', { query: 'Pick me', tabId });
            const data = expectOk(res) as FindData;

            expect(data.returned).toBe(FIND_LIMIT);
            expect(data.matches.length).toBe(FIND_LIMIT);
            // cappedTotal === FIND_LIMIT + 1 signals ">20 matches exist".
            expect(data.total).toBe(FIND_LIMIT + 1);
        }, url);
    });

    gatedIt('read_page filter:interactive returns a strict subset of filter:all nodes', async () => {
        // read_page.filter is a documented param with two values:
        //   'all'         — emit every node in the accessibility tree (default).
        //   'interactive' — prune to actionable nodes (buttons, inputs, links, …).
        // We assert this on /basic, whose body is an <h1>, a <p>, and an <a>:
        //   <h1 id="hdr">Hello E2E</h1>
        //   <p id="sentence">The quick brown fox jumps over the lazy dog.</p>
        //   <a id="lnk" href="/basic2">Next</a>
        // The H1 and P are non-interactive LEAVES with no interactive descendants,
        // so filter:interactive drops them entirely; only the <a> (interactive) and
        // its BODY ancestor wrapper survive. That makes interactive a STRICT subset
        // of all, and lets us point at a specific known non-interactive node (the
        // <p>) that is present under 'all' but absent under 'interactive' — the
        // assertion that proves the filter genuinely excludes non-interactive content.
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Hello E2E');

            const allRes = await getClient().callTool('read_page', { tabId, filter: 'all' });
            const allData = expectOk(allRes) as ReadPageData;

            const interactiveRes = await getClient().callTool('read_page', { tabId, filter: 'interactive' });
            const interactiveData = expectOk(interactiveRes) as ReadPageData;

            const allNodes         = flattenTree(allData.root);
            const interactiveNodes = flattenTree(interactiveData.root);

            // Interactive is a STRICT subset.
            expect(interactiveNodes.length).toBeLessThan(allNodes.length);

            // The interactive <a> ("Next") must appear under interactive.
            expect(interactiveNodes.some(n => n.tagName === 'A')).toBe(true);

            // The <p> paragraph is non-interactive: present under 'all'
            // but absent under 'interactive'.
            expect(allNodes.some(n => n.tagName === 'P')).toBe(true);
            expect(interactiveNodes.some(n => n.tagName === 'P')).toBe(false);
        }, url);
    });

    gatedIt('read_page depth limits the walk: depth:1 has no grandchildren, depth:3 reaches the buttons', async () => {
        // read_page.depth limits the recursion depth of the tree walk: depth:1
        // is the root and its direct children only. /refs nests
        // <body> → <ul> → <li> → <button>, so depth:1 must stop at the <ul>
        // (which does have children in the page), and depth:3 must reach
        // the buttons three levels down.
        const url = `${getBaseUrl()}/refs`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Item 3');

            const shallow = expectOk(await getClient().callTool('read_page', { tabId, depth: 1, filter: 'all' })) as ReadPageData;
            const root = shallow.root!;
            expect(root.tagName).toBe('BODY');
            expect(root.children.map(child => child.tagName)).toEqual(['UL']);
            for(const child of root.children) {
                expect(child.children).toEqual([]);
            }

            const deep = expectOk(await getClient().callTool('read_page', { tabId, depth: 3, filter: 'all' })) as ReadPageData;
            const levelThree = deep.root!.children.flatMap(ul => ul.children).flatMap(li => li.children);
            expect(levelThree.map(node => node.name)).toEqual(['Item 1', 'Item 2', 'Item 3', 'Item 4', 'Item 5']);
            expect(levelThree.every(node => node.tagName === 'BUTTON')).toBe(true);
        }, url);
    });

    gatedIt('read_page names a container by its own text only, a control by its whole subtree, and collapses whitespace', async () => {
        // docs/PROTOCOL.md `read_page`: an explicit label wins; a control
        // (button, link, field, ARIA widget) is named by the text of its whole
        // subtree; any other element by its own direct text alone, because
        // its child elements are nodes that carry their own text. Runs of
        // whitespace (the /names markup spreads the text over lines) are one
        // space. The <h2>'s aria-label wins over its text.
        const url = `${getBaseUrl()}/names`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Own text');

            const data = expectOk(await getClient().callTool('read_page', { tabId, depth: 5, filter: 'all' })) as ReadPageData;
            const nodes = flattenTree(data.root);

            expect(nodes.map(node => [node.tagName, node.name])).toEqual([
                ['BODY', ''],
                ['DIV', ''],
                ['P', 'Hello again'],
                ['B', 'world'],
                // A child element between two pieces of own text is a word break.
                ['P', '$ .00'],
                ['SPAN', '10'],
                ['UL', ''],
                ['LI', 'One'],
                ['LI', 'Two'],
                ['BUTTON', 'Save now'],
                ['SPAN', 'Save'],
                ['H2', 'Labelled heading'],
            ]);
        }, url);
    });

    gatedIt('read_page names an element at the depth limit by the text of its whole subtree, so no text is lost', async () => {
        // docs/PROTOCOL.md `read_page`: an element whose children are not
        // walked (here, the `depth` limit) is named by the text of its whole
        // subtree, since nothing else in the tree carries the text below it.
        const url = `${getBaseUrl()}/names`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Own text');

            const data = expectOk(await getClient().callTool('read_page', { tabId, depth: 2, filter: 'all' })) as ReadPageData;
            const nodes = flattenTree(data.root);

            expect(nodes.map(node => [node.tagName, node.name])).toEqual([
                ['BODY', ''],
                ['DIV', ''],
                ['P', 'Hello world again'],
                ['P', '$10.00'],
                ['UL', 'OneTwo'],
                ['BUTTON', 'Save now'],
                ['H2', 'Labelled heading'],
            ]);
        }, url);
    });

    gatedIt('read_page over max_chars sends no tree and saves the whole tree, with usable refs, to a file', async () => {
        // docs/PROTOCOL.md: output over the limit is NOT an error — the
        // result has no `root`, `truncated: true`, and fullOutputPath /
        // fullOutputBytes / fullOutputTruncated / fullOutputNote for the
        // complete tree saved to a file. The reserved `_fullOutput` side
        // channel must never reach the client. The saved tree carries refs,
        // and they work. /manyrefs (25 buttons) is far over 1500 chars.
        const url = `${getBaseUrl()}/manyrefs`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'MANYREFS_MARKER');

            const res = await getClient().callTool('read_page', { tabId, max_chars: 1500 });
            const data = expectOk(res) as Partial<ReadPageData> & Record<string, unknown>;

            expect(data.truncated).toBe(true);
            expect(data).not.toHaveProperty('root');
            expect(data).not.toHaveProperty('_fullOutput');
            const path = String(data.fullOutputPath);
            expect(path).toMatch(/\/Caches\/page-reads\/[^/]+-read_page-\d+(-\d+)?\.json$/);
            expect(data.fullOutputTruncated).toBe(false);
            expect(String(data.fullOutputNote).length).toBeGreaterThan(0);
            const saved = readFileSync(path, 'utf8');
            expect(data.chars).toBe(saved.length);
            expect(data.fullOutputBytes).toBe(statSync(path).size);
            const tree = JSON.parse(saved) as ReadPageNode;
            const button = flattenTree(tree).find(n => n.tagName === 'BUTTON');
            expect(button?.refId).toMatch(/^ref_\d+$/);

            const scroll = await getClient().callTool('computer', { action: 'scroll_to', ref: button?.refId, tabId });
            expectOk(scroll);
        }, url);
    });

    gatedIt('an element keeps its ref across read_page and find calls; find resets nothing', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Hello E2E');

            const first = expectOk(await getClient().callTool('read_page', { tabId, filter: 'all' })) as ReadPageData;
            const anchor = flattenTree(first.root).find(n => n.tagName === 'A' && n.name === 'Next');
            expect(anchor?.refId).toMatch(/^ref_\d+$/);

            const found = expectOk(await getClient().callTool('find', { query: 'Next', tabId })) as FindData;
            expect(found.matches.map(m => m.refId)).toContain(String(anchor?.refId));

            const second = expectOk(await getClient().callTool('read_page', { tabId, filter: 'all' })) as ReadPageData;
            expect(flattenTree(second.root).map(n => n.refId)).toEqual(flattenTree(first.root).map(n => n.refId));
        }, url);
    });

    gatedIt('after a navigation an old ref is ref_stale, its number is not reused, and an unissued one is ref_unknown', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Hello E2E');
            const before = expectOk(await getClient().callTool('read_page', { tabId, filter: 'all' })) as ReadPageData;
            const oldRefs = flattenTree(before.root).map(n => n.refId);
            const highest = Math.max(...oldRefs.map(ref => Number(ref.slice('ref_'.length))));

            // Same page again: a new document with the same elements. The old
            // ref is used the moment navigate returns, with no readiness poll
            // in between: navigate returns once the new document has loaded,
            // so the old document's registry is already gone. (The old poll
            // matched "Hello E2E", which the OLD page also has, so it passed
            // before the navigation had committed and the ref still resolved.)
            const nav = expectOk(await getClient().callTool('navigate', { url: `${url}?again=1`, tabId })) as Record<string, unknown>;
            expect(nav).not.toHaveProperty('waitedForLoad');
            const stale = await getClient().callTool('computer', { action: 'scroll_to', ref: oldRefs[0], tabId });
            expectToolError(stale, 'ref_stale');

            const after = expectOk(await getClient().callTool('read_page', { tabId, filter: 'all' })) as ReadPageData;
            const afterNumbers = flattenTree(after.root).map(n => Number(n.refId.slice('ref_'.length)));
            expect(afterNumbers.length).toBeGreaterThan(0);
            for(const refNum of afterNumbers) {
                expect(refNum).toBeGreaterThan(highest);
            }

            // Above the global high-water mark. The fresh read above has just
            // issued the newest numbers, so its highest is the mark; scaling it
            // well past the mark gives a number that was never issued. Derived
            // from the current read rather than a fixed literal, because the mark
            // only grows over the session and a fixed number can fall below it.
            const unknownRef = `ref_${(Math.max(...afterNumbers) * 1000).toString()}`;
            const unknown = await getClient().callTool('computer', { action: 'scroll_to', ref: unknownRef, tabId });
            expectToolError(unknown, 'ref_unknown');
        }, url);
    });

    /**
     * Multi-MB full outputs over the REAL native-messaging path. /bigpage has
     * ~4.5 MB of visible text (50,000 paragraphs), so the full output crosses
     * Safari native messaging and the appex → worker transport as a multi-MB
     * response. The saved file is checked on disk (stat of the absolute path
     * the result names, in the app's sandbox Caches).
     */
    gatedIt('get_page_text on a ~5 MB page sends no text and saves the whole text to a multi-MB file', async () => {
        const url = `${getBaseUrl()}/bigpage`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'BIGPAGE_MARKER');

            const res = await getClient().callTool('get_page_text', { tabId });
            const data = expectOk(res) as Partial<GetPageTextData> & Record<string, unknown>;

            expect(data.truncated).toBe(true);
            expect(data).not.toHaveProperty('text');
            expect(data).not.toHaveProperty('_fullOutput');
            expect(String(data.fullOutputNote)).toContain('exceeded the inline size limit');
            expect(String(data.fullOutputPath)).toMatch(/\/Caches\/page-reads\/[^/]+-get_page_text-\d+(-\d+)?\.txt$/);
            const bytes = Number(data.fullOutputBytes);
            expect(bytes).toBeGreaterThan(3_000_000);
            expect(bytes).toBeLessThanOrEqual(5_000_000);
            expect(data.fullOutputTruncated).toBe(false);
            expect(statSync(String(data.fullOutputPath)).size).toBe(bytes);
        }, url);
    });

    gatedIt('read_page on a ~5 MB page sends no tree and saves a multi-MB tree file whose refs work', async () => {
        const url = `${getBaseUrl()}/bigpage`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'BIGPAGE_MARKER');

            const res = await getClient().callTool('read_page', { tabId });
            const data = expectOk(res) as Partial<ReadPageData> & Record<string, unknown>;

            expect(data.truncated).toBe(true);
            expect(data).not.toHaveProperty('root');
            expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThanOrEqual(50_000);
            expect(data).not.toHaveProperty('_fullOutput');
            expect(typeof data.fullOutputNote).toBe('string');
            const path = String(data.fullOutputPath);
            expect(path).toMatch(/\/Caches\/page-reads\/[^/]+-read_page-\d+(-\d+)?\.json$/);
            const bytes = Number(data.fullOutputBytes);
            expect(bytes).toBeGreaterThan(1_000_000);
            expect(statSync(path).size).toBe(bytes);
            const saved = readFileSync(path, 'utf8');
            // The cap is 5,000,000 characters (JS string length), not bytes:
            // every <p> name is cut at 80 characters plus "…" (U+2026: one
            // character, three UTF-8 bytes), so the file's bytes exceed its
            // characters.
            expect(saved.length).toBeLessThanOrEqual(5_000_000);
            const tree = JSON.parse(saved) as ReadPageNode;
            expect(tree.tagName).toBe('BODY');
            expect(tree.children.length).toBeGreaterThan(1000);
            const last = tree.children.at(-1);
            expect(last?.refId).toMatch(/^ref_\d+$/);
            expectOk(await getClient().callTool('computer', { action: 'scroll_to', ref: last?.refId, tabId }));
        }, url);
    });

    gatedIt('read_page ref_id scopes the walk to the rooted sub-tree', async () => {
        // read_page.ref_id scopes the walk to the subtree rooted at the
        // referenced element. We mint a ref for the <a id="lnk"> anchor on
        // /basic, then call read_page with that ref_id. The result root must
        // be the anchor itself (tagName === 'A'), confirming the sub-tree scope.
        // REF DISCIPLINE: mint and consume in the SAME freshly-navigated tab,
        // no navigation between mint and use.
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Hello E2E');

            // Step 1: mint a ref for the anchor via a full read_page walk.
            const fullRes = await getClient().callTool('read_page', { tabId, filter: 'all' });
            const fullData = expectOk(fullRes) as ReadPageData;
            const allNodes = flattenTree(fullData.root);
            const anchor = allNodes.find(n => n.tagName === 'A' && n.name === 'Next');
            expect(anchor).toBeDefined();
            const lnkRef = anchor!.refId;
            expect(lnkRef).toMatch(/^ref_\d+$/);

            // Step 2: call read_page with ref_id (NO navigation between mint and use).
            const scopedRes = await getClient().callTool('read_page', {
                tabId, ref_id: lnkRef, filter: 'all',
            });
            const scopedData = expectOk(scopedRes) as ReadPageData;

            // The scoped root must be the anchor element, not the full <body>.
            expect(scopedData.root).not.toBeNull();
            const scopedRoot = scopedData.root!;
            expect(scopedRoot.tagName).toBe('A');
            expect(scopedRoot.name).toBe('Next');
        }, url);
    });
});
