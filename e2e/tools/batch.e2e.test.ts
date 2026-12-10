/**
 * e2e tool suite: `browser_batch` + the one real-network case.
 *
 * `browser_batch` runs in the app: it sends each `{ name, input }` sub-action
 * through the same path as that tool called alone, in order, stops at the
 * first failing step, and returns
 * `{ results: Array<{ ok:true, name, result } | { ok:false, name, error }>,
 * stoppedAt? }`. Two error modes are top-level (NOT per-item) envelopes that
 * `callTool` surfaces as `isError` results, refused before any step runs:
 *   - an UNKNOWN sub-tool      → `unknown_tool`,  errorData `{ tool, actionIndex }`
 *   - a NESTED `browser_batch` → `invalid_params` (no nesting allowed)
 * (confirmed against `ToolDispatcher.runBatch` / `parseBatchActions` in
 * `app/ClaudeSafariConnector/ToolDispatcher.swift`).
 *
 * Wire-shape facts these tests rely on (re-confirmed against code):
 *   - tool names are BARE (`browser_batch`, `read_page`, `form_input`, ...).
 *   - tool-level errors do NOT throw — `callTool` returns `isError` with
 *     `errorCode`/`errorData`; we assert via `expectToolError`.
 *   - `navigate` returns once the page has loaded (or after 10 s with
 *     `waitedForLoad: false`); page-content reads still poll, for that case.
 *   - never cache a ref across a navigation — the ref is minted (via `read_page`)
 *     in the SAME post-navigation tab immediately before it is consumed.
 *   - the multi-step batch is proven by a PAGE side-effect read-back
 *     (`#bresult` mirror), never by the batch return value.
 */

import { readFileSync, statSync } from 'node:fs';
import { expect } from 'bun:test';
import {
    expectOk,
    expectToolError,
    pollUntil,
    readBackJson,
    readBackNumber,
    readBackString
} from '../harness/assertions';
import {
    gatedDescribe,
    gatedIt,
    gatedItUnless,
    getBaseUrl,
    getClient,
    topLevelSkipReason,
    withForeground,
    withTab
} from '../harness/context';
import { refByElementId, waitForTitle } from '../harness/page';

/** Per-call poll budget. navigate's 10 s load wait can expire, so reads must ride it out. */
const POLL = { timeoutMs: 20_000, intervalMs: 400 } as const;

/** Shape of a single `browser_batch` sub-result we assert on. */
interface BatchSubOk {
    ok:     true
    name:   string
    result: unknown
}
interface BatchSubErr {
    ok:    false
    name:  string
    error: { code: string, message: string, data?: unknown }
}
type BatchSub = BatchSubOk | BatchSubErr;

interface BatchData {
    results:    BatchSub[]
    stoppedAt?: number
}

/** Narrow the opaque `expectOk` payload to the batch result shape. */
function asBatch(data: unknown): BatchData {
    expect(data).toBeObject();
    const d = data as { results?: unknown, stoppedAt?: unknown };
    expect(Array.isArray(d.results)).toBe(true);
    return d as BatchData;
}

/** The `result` of an ok batch entry; fails the test on an error entry. */
function okResult(entry: BatchSub | undefined): unknown {
    if(entry?.ok !== true) {
        throw new Error(`expected an ok batch entry, got ${JSON.stringify(entry)}`);
    }
    return entry.result;
}

/** A batch step that sets #bi on the /batch fixture to `value`. */
function setBi(ref: string, value: string, tabId: number): { name: string, input: object } {
    return { name: 'form_input', input: { ref, value, tabId } };
}

/** The /batch fixture's #bi value and its #bresult mirror. */
async function biState(tabId: number): Promise<{ value: string, mirror: string }> {
    return {
        value:  await readBackString(tabId, "document.getElementById('bi').value"),
        mirror: await readBackString(tabId, "document.getElementById('bresult').textContent"),
    };
}

/** Every refId in a `read_page` tree. */
function allRefs(node: ReadPageNode): string[] {
    return [node.refId, ...node.children.flatMap(child => allRefs(child))];
}

const EXAMPLE_URL = 'https://example.com';

/**
 * Probe, from this test process, whether https://example.com answers. The
 * real-network case is skipped (with the reason) only when it does not; when
 * it does, the case asserts unconditionally. Not probed when the TTY gate
 * skipped the run (the suite is registered skipped anyway).
 */
async function exampleComUnreachableReason(): Promise<string | undefined> {
    if(topLevelSkipReason() !== undefined) {
        return undefined;
    }
    try {
        const res = await fetch(EXAMPLE_URL, { signal: AbortSignal.timeout(10_000) });
        return res.ok ? undefined : `${EXAMPLE_URL} answered HTTP ${res.status.toString()} to this machine`;
    } catch (err) {
        return `${EXAMPLE_URL} is unreachable from this machine (${err instanceof Error ? err.message : String(err)})`;
    }
}

const exampleComUnreachable = await exampleComUnreachableReason();

/** The real-network case's body (see its registration below). */
async function driveExampleCom(): Promise<void> {
    await withTab(async (tabId) => {
        const client = getClient();
        // Kept for the failure message: a timeout must say whether Safari ever
        // loaded the page (navigate's `waitedForLoad`, the tab's url/title).
        const navigated = expectOk(await client.callTool('navigate', { url: EXAMPLE_URL, tabId }));

        // navigate returns after the load (or its 10 s wait) → poll the
        // page text for a load that outlasted the wait.
        let lastRead: unknown;
        let pageText: string;
        try {
            pageText = await pollUntil(
                async () => {
                    const read = expectOk(await client.callTool('get_page_text', { tabId })) as { text?: unknown, url?: unknown, title?: unknown };
                    lastRead = { url: read.url, title: read.title, text: typeof read.text === 'string' ? read.text.slice(0, 300) : read.text };
                    // Title is exact: example.com's body has no "Example Domain" heading, only the <title> does.
                    const onExample = typeof read.url === 'string' && read.url.startsWith(EXAMPLE_URL);
                    return read.title === 'Example Domain' && onExample && typeof read.text === 'string' ? read.text : '';
                },
                { timeoutMs: 30_000, intervalMs: 500 }
            );
        } catch (err) {
            throw new Error(
                `${err instanceof Error ? err.message : String(err)}; the test process reached ${EXAMPLE_URL}, but Safari's tab never showed it. `
                + `navigate returned ${JSON.stringify(navigated)}; the last get_page_text read ${JSON.stringify(lastRead)}`,
                { cause: err }
            );
        }
        expect(pageText).toContain('This domain is for use in documentation examples');
        expect(pageText).toContain('Learn more');
    });
}

/**
 * Minimal `read_page` node shape we recurse over to locate an element by its
 * `id` attribute. `read_page` returns every node's `id` in `attributes` (see
 * `collectAttrs` in `src/extension/dom/injected-read-page.ts`), so a DOM walk
 * by `attributes.id` is a deterministic way to obtain a fresh `refId` — unlike
 * `find`, whose scorer ignores the `id` attribute (it only scores text/
 * aria-label/title/placeholder/alt, so `find({ query: 'bi' })` would match
 * nothing on the marker-free `<input id="bi">`).
 */
interface ReadPageNode {
    refId:      string
    tagName:    string
    attributes: Record<string, string>
    children:   ReadPageNode[]
}

/** Depth-first search for the node whose `attributes.id` equals `id`. */
function findNodeById(node: ReadPageNode | null, id: string): ReadPageNode | undefined {
    if(node === null) {
        return undefined;
    }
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
 * Resolve the `refId` of the element with DOM `id` `domId` via a `read_page`
 * walk of `tabId`. Throws (with a clear message) when the element is absent or
 * the node carries no string `refId`.
 */
function refIdForDomId(readPageData: unknown, domId: string): string {
    const root = (readPageData as { root?: ReadPageNode | null } | undefined)?.root ?? null;
    const node = findNodeById(root, domId);
    expect(node, `read_page did not surface #${domId}`).toBeDefined();
    const refId = node?.refId;
    if(typeof refId !== 'string') {
        throw new TypeError(`read_page node for #${domId} has no string refId`);
    }
    return refId;
}

gatedDescribe('browser_batch + real-network', () => {
    /**
     * Multi-READ batch on `/batch`: three independent read sub-actions execute
     * in order and all come back `ok:true`. Proves the batch shares the real
     * handler registry and returns one ordered `results` entry per action.
     */
    gatedIt('runs a multi-read batch (tabs_context, find, get_page_text) in order, each with its own result', async () => {
        await withTab(async (tabId) => {
            const client = getClient();
            const url = `${getBaseUrl()}/batch`;

            // Poll until the marker input exists (covers a load slower than navigate's wait).
            expectOk(await client.callTool('navigate', { url, tabId }));
            await pollUntil(
                () => readBackString(tabId, "document.getElementById('bi') ? 'ready' : ''"),
                POLL
            );

            const res = await client.callTool('browser_batch', {
                actions: [
                    { name: 'tabs_context', input: {} },
                    // `find` scores the placeholder: this matches the #bi input.
                    { name: 'find', input: { query: 'Batch input', tabId } },
                    { name: 'get_page_text', input: { tabId } },
                ],
            });
            const batch = asBatch(expectOk(res));

            expect(batch.results).toHaveLength(3);
            expect(batch.stoppedAt).toBeUndefined();
            // Every sub-result is ok, in the requested order.
            expect(batch.results.map(r => [r.name, r.ok])).toEqual([
                ['tabs_context', true],
                ['find', true],
                ['get_page_text', true],
            ]);
            const [contextStep, findStep, textStep] = batch.results.map(r => okResult(r));

            const tabs = (contextStep as { tabs?: { tabId: number, url: string }[] }).tabs ?? [];
            expect(tabs.find(tab => tab.tabId === tabId)?.url).toBe(url);

            const matches = (findStep as { matches?: { tagName: string, attributes: Record<string, string> }[] }).matches ?? [];
            expect(matches.some(m => m.tagName === 'INPUT' && m.attributes.id === 'bi')).toBe(true);

            const text = textStep as { text?: unknown, title?: unknown };
            expect(text.title).toBe('E2E Batch');
            expect(String(text.text)).toContain('BATCH_MARKER');
        });
    });

    /**
     * Multi-STEP side-effect batch: `read_page` the `#bi` input to mint a fresh
     * ref → `form_input` that ref with a value (inside the batch) → `read_page`.
     * Proven by reading back the page's `#bresult` mirror (the fixture mirrors
     * `#bi`'s value on every `input` event, and `form_input` dispatches `input`
     * + `change` on the text element — see `injected-form-input.ts`), NEVER by
     * the batch return value — the wire result can't distinguish real delivery.
     *
     * The ref is obtained via `read_page` (NOT `find`: `find`'s scorer ignores
     * the `id` attribute, so a marker-free `<input id="bi">` scores 0 and yields
     * no matches). It is minted and consumed on the SAME tab with NO navigation
     * between, so it is never cached across a navigation.
     */
    gatedIt('runs a multi-step batch whose form_input lands a page side-effect', async () => {
        await withTab(async (tabId) => {
            const client = getClient();
            const url = `${getBaseUrl()}/batch`;
            const typed = 'E2E_BATCH_VALUE';

            expectOk(await client.callTool('navigate', { url, tabId }));
            await pollUntil(
                () => readBackString(tabId, "document.getElementById('bi') ? 'ready' : ''"),
                POLL
            );

            // Mint the ref via read_page (its own step), then consume it in the
            // very next batch step — no navigation in between.
            const readRes = await client.callTool('read_page', { tabId });
            const ref = refIdForDomId(expectOk(readRes), 'bi');

            const res = await client.callTool('browser_batch', {
                actions: [
                    { name: 'form_input', input: { ref, value: typed, tabId } },
                    { name: 'read_page', input: { tabId } },
                ],
            });
            const batch = asBatch(expectOk(res));
            expect(batch.results).toHaveLength(2);
            expect(batch.results.every(r => r.ok)).toBe(true);

            // Authoritative proof: the fixture mirrors #bi → #bresult on input.
            const mirrored = await pollUntil(
                async () => {
                    const v = await readBackString(
                        tabId,
                        "document.getElementById('bresult').textContent"
                    );
                    return v.includes(typed) ? v : '';
                },
                POLL
            );
            expect(mirrored).toContain(typed);
        });
    });

    /**
     * Two multi-MB page reads plus a `save_to_disk` screenshot in ONE batch on
     * /bigpage (~4.5 MB of text). Asserts the published batch contract:
     * every read gets its saved file, the screenshot is saved with a `path`,
     * and its image comes back as an image block right after its step's text
     * block — no base64 left in any text block. Content shape: see
     * docs/PROTOCOL.md "MCP content blocks for a batch with images".
     */
    gatedIt('batches two large reads and a saved screenshot: files on disk, image as an image block', async () => {
        const url = `${getBaseUrl()}/bigpage`;
        await withTab(async (tabId) => {
            const client = getClient();
            expectOk(await client.callTool('navigate', { url, tabId }));
            await pollUntil(
                () => readBackString(tabId, "document.querySelectorAll('p').length >= 50000 ? 'ready' : ''"),
                POLL
            );

            const res = await client.callTool('browser_batch', {
                actions: [
                    { name: 'get_page_text', input: { tabId } },
                    { name: 'read_page', input: { tabId } },
                    { name: 'computer', input: { action: 'screenshot', tabId, save_to_disk: true } },
                ],
            });
            expectOk(res);

            const blocks = res.raw as { type: string, text?: string, data?: string, mimeType?: string }[];
            expect(blocks.map(b => b.type)).toEqual(['text', 'text', 'text', 'image']);
            for(const block of blocks.filter(b => b.type === 'text')) {
                expect(block.text).not.toContain('data:image');
                expect(block.text ?? '').not.toMatch(/[\d+/=a-z]{200,}/i);
            }
            const steps = blocks.slice(0, 3).map(b => JSON.parse(b.text ?? 'null') as {
                step:   number
                ok:     boolean
                name:   string
                result: Record<string, unknown>
            });
            expect(steps.map(s => [s.step, s.name, s.ok])).toEqual([
                [0, 'get_page_text', true],
                [1, 'read_page', true],
                [2, 'computer', true],
            ]);

            for(const read of steps.slice(0, 2)) {
                const path = String(read.result.fullOutputPath);
                const bytes = Number(read.result.fullOutputBytes);
                expect(read.result).not.toHaveProperty('_fullOutput');
                // Over the 50,000-byte inline result limit: no text, no tree.
                expect(read.result).not.toHaveProperty('text');
                expect(read.result).not.toHaveProperty('root');
                expect(bytes).toBeGreaterThan(1_000_000);
                expect(statSync(path).size).toBe(bytes);
            }
            const encoder = new TextEncoder();
            const replyText = blocks.filter(b => b.type === 'text').reduce((sum, b) => sum + encoder.encode(b.text ?? '').length, 0);
            expect(replyText).toBeLessThanOrEqual(50_000);

            const shot = steps[2]?.result ?? {};
            expect(shot).not.toHaveProperty('dataUrl');
            expect(shot).not.toHaveProperty('saveError');
            expect(String(shot.path)).toMatch(/\/Caches\/screenshots\/[^/]+\.png$/);
            expect(statSync(String(shot.path)).size).toBeGreaterThan(1000);
            expect(blocks[3]?.mimeType).toBe('image/png');
            expect((blocks[3]?.data ?? '').length).toBeGreaterThan(1000);
        });
    });

    /**
     * ONE batch whose response is far larger than 16 MiB: four `get_page_text`
     * files (3 × ~4.5 MB from /bigpage + one cut at the cap from /hugepage),
     * two `read_page` files, and three saved screenshots. However large the
     * response, every over-limit read keeps its own full file (and sends no
     * text or tree) and every screenshot is saved. The published caps
     * (docs/PROTOCOL.md "Result data: inline result limit"):
     *   - `get_page_text` file: at most 5,000,000 bytes of UTF-8
     *     (`fullOutputTruncated: true` only when the page text is longer);
     *   - `read_page` file: at most 5,000,000 characters of JSON, no refs
     *     (`fullOutputTruncated: true` only when the tree is longer).
     * /bigpage's text (~4.5 MB) fits its cap while its 50,000-node tree does
     * not; /hugepage's text (≥ 5.28 MB) does not fit.
     */
    gatedIt('a batch whose response exceeds 16 MiB keeps every read\'s full file and every screenshot', async () => {
        const bigUrl = `${getBaseUrl()}/bigpage`;
        const hugeUrl = `${getBaseUrl()}/hugepage`;
        await withTab(async (tabId) => {
            const client = getClient();
            expectOk(await client.callTool('navigate', { url: bigUrl, tabId }));
            await pollUntil(
                () => readBackString(tabId, "document.querySelectorAll('p').length >= 50000 ? 'ready' : ''"),
                POLL
            );

            const text = { name: 'get_page_text', input: { tabId } };
            const tree = { name: 'read_page', input: { tabId } };
            const shot = { name: 'computer', input: { action: 'screenshot', tabId, save_to_disk: true } };
            const res = await client.callTool('browser_batch', {
                actions: [
                    text,
                    tree,
                    shot,
                    text,
                    text,
                    shot,
                    { name: 'navigate', input: { url: hugeUrl, tabId } },
                    text,
                    tree,
                    shot,
                ],
            });
            expectOk(res);

            const blocks = res.raw as { type: string, text?: string, data?: string, mimeType?: string }[];
            // One text block per step; each screenshot's image block follows its step's text block.
            expect(blocks.map(b => b.type)).toEqual([
                'text', 'text', 'text', 'image', // steps 0-2 + screenshot
                'text', 'text', 'text', 'image', // steps 3-5 + screenshot
                'text', 'text', 'text', 'text', 'image', // steps 6-9 + screenshot
            ]);
            for(const block of blocks.filter(b => b.type === 'text')) {
                expect(block.text).not.toContain('data:image');
                expect(block.text ?? '').not.toMatch(/[\d+/=a-z]{200,}/i);
            }
            const steps = blocks.filter(b => b.type === 'text').map(b => JSON.parse(b.text ?? 'null') as {
                step:   number
                ok:     boolean
                name:   string
                result: Record<string, unknown>
            });
            expect(steps.map(s => [s.step, s.name, s.ok])).toEqual([
                [0, 'get_page_text', true],
                [1, 'read_page', true],
                [2, 'computer', true],
                [3, 'get_page_text', true],
                [4, 'get_page_text', true],
                [5, 'computer', true],
                [6, 'navigate', true],
                [7, 'get_page_text', true],
                [8, 'read_page', true],
                [9, 'computer', true],
            ]);

            let textFileBytes = 0;
            for(const index of [0, 3, 4, 7]) {
                const result = steps[index]?.result ?? {};
                const path = String(result.fullOutputPath);
                const bytes = Number(result.fullOutputBytes);
                expect(result).not.toHaveProperty('_fullOutput');
                expect(result).not.toHaveProperty('text');
                expect(path).toMatch(/\/Caches\/page-reads\/[^/]+-get_page_text-\d+(-\d+)?\.txt$/);
                expect(statSync(path).size).toBe(bytes);
                expect(bytes).toBeLessThanOrEqual(5_000_000);
                textFileBytes += bytes;
                if(index === 7) {
                    // /hugepage: the text is longer than the cap, so the file is cut at exactly it.
                    expect(bytes).toBe(5_000_000);
                    expect(result.fullOutputTruncated).toBe(true);
                } else {
                    // /bigpage: the whole text fits.
                    expect(bytes).toBeGreaterThan(4_000_000);
                    expect(result.fullOutputTruncated).toBe(false);
                }
            }
            // The four text files alone are bigger than 16 MiB.
            expect(textFileBytes).toBeGreaterThan(16 * 1024 * 1024);

            for(const index of [1, 8]) {
                const result = steps[index]?.result ?? {};
                const path = String(result.fullOutputPath);
                const bytes = Number(result.fullOutputBytes);
                expect(result).not.toHaveProperty('_fullOutput');
                expect(result).not.toHaveProperty('root');
                expect(path).toMatch(/\/Caches\/page-reads\/[^/]+-read_page-\d+(-\d+)?\.json$/);
                expect(statSync(path).size).toBe(bytes);
                expect(bytes).toBeGreaterThan(1_000_000);
                expect(result.fullOutputTruncated).toBe(true);
                const saved = readFileSync(path, 'utf8');
                // Both trees are over the cap, which is 5,000,000 characters
                // (JS string length), not bytes. The fixture text is ASCII,
                // but every <p> name is cut at 80 characters plus "…" (U+2026:
                // one character, three UTF-8 bytes), so the file's bytes exceed
                // its characters (5,059,472 bytes for 5,000,000 characters in
                // the first run: about 29,700 nodes, two extra bytes each).
                expect(saved.length).toBeLessThanOrEqual(5_000_000);
                // The saved tree carries the page's refs.
                expect((JSON.parse(saved) as { tagName: string, refId: string }).refId).toMatch(/^ref_\d+$/);
                expect((JSON.parse(saved) as { tagName: string }).tagName).toBe('BODY');
            }

            const images = blocks.filter(b => b.type === 'image');
            expect(images).toHaveLength(3);
            for(const image of images) {
                expect(image.mimeType).toBe('image/png');
                expect((image.data ?? '').length).toBeGreaterThan(1000);
            }
            for(const index of [2, 5, 9]) {
                const result = steps[index]?.result ?? {};
                expect(result).not.toHaveProperty('dataUrl');
                expect(result).not.toHaveProperty('saveError');
                expect(String(result.path)).toMatch(/\/Caches\/screenshots\/[^/]+\.png$/);
                expect(statSync(String(result.path)).size).toBeGreaterThan(1000);
            }
        });
    });

    /**
     * Unknown sub-tool fails the WHOLE batch at the top level, BEFORE any step
     * runs: a top-level `unknown_tool` error envelope (NOT a per-item
     * `results` entry), with `errorData = { tool, actionIndex }`, and the
     * valid step ahead of it never ran (the page is untouched).
     */
    gatedIt('refuses a batch naming an unknown sub-tool before any step runs (unknown_tool)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Batch');
            const ref = await refByElementId(tabId, 'bi');
            const res = await getClient().callTool('browser_batch', {
                actions: [
                    setBi(ref, 'SHOULD_NOT_APPEAR', tabId),
                    { name: 'definitely_not_a_tool', input: {} },
                ],
            });
            const errData = expectToolError(res, 'unknown_tool') as {
                tool?:        unknown
                actionIndex?: unknown
            };
            expect(errData.tool).toBe('definitely_not_a_tool');
            expect(errData.actionIndex).toBe(1);
            expect(await biState(tabId)).toEqual({ value: '', mirror: '' });
        }, `${getBaseUrl()}/batch?case=unknown-tool`);
    });

    /**
     * A step that fails stops the batch: its entry is `ok: false` with the
     * error's code, `stoppedAt` is its index, the earlier step's result is
     * kept (and its effect happened), and the later step never ran.
     */
    gatedIt('stops at a failing step: ok:false entry + stoppedAt, earlier results kept, later steps not run', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Batch');
            const tree = expectOk(await getClient().callTool('read_page', { tabId, filter: 'all' })) as { root: ReadPageNode | null };
            const ref = refIdForDomId(tree, 'bi');
            if(tree.root === null) {
                throw new Error('read_page returned a null root');
            }
            // Above every number issued so far: never issued → ref_unknown.
            const neverIssued = `ref_${(Math.max(...allRefs(tree.root).map(r => Number(r.slice('ref_'.length)))) * 1000).toString()}`;

            const res = await getClient().callTool('browser_batch', {
                actions: [
                    setBi(ref, 'FIRST', tabId),
                    { name: 'computer', input: { action: 'scroll_to', ref: neverIssued, tabId } },
                    setBi(ref, 'THIRD', tabId),
                ],
            });
            const batch = asBatch(expectOk(res));
            expect(batch.stoppedAt).toBe(1);
            expect(batch.results).toHaveLength(2);
            expect((okResult(batch.results[0]) as { applied?: unknown }).applied).toBe(true);
            const failed = batch.results[1];
            expect(failed?.ok).toBe(false);
            expect(failed?.name).toBe('computer');
            expect((failed as BatchSubErr).error.code).toBe('ref_unknown');
            expect(await biState(tabId)).toEqual({ value: 'FIRST', mirror: 'FIRST' });
        }, `${getBaseUrl()}/batch?case=stop`);
    });

    /**
     * Batch steps run through the same path as single calls, so a batched
     * `computer` click with Safari frontmost takes the trusted native path:
     * `method: "native"`, and the page's click is `isTrusted`.
     */
    gatedIt('a batched left_click with Safari frontmost is native and trusted', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Click');
            const ref = await refByElementId(tabId, 'clickme');
            const res = await withForeground('safari', () => getClient().callTool('browser_batch', {
                actions: [{ name: 'computer', input: { action: 'left_click', ref, tabId } }],
            }));
            const batch = asBatch(expectOk(res));
            expect(batch.stoppedAt).toBeUndefined();
            const click = okResult(batch.results[0]) as { clicked?: unknown, method?: unknown };
            expect(click).toMatchObject({ clicked: true, method: 'native' });
            await pollUntil(async () => (await readBackNumber(tabId, 'window.__e2eClicks')) === 1, POLL);
            const mouse = await readBackJson<{ type: string, isTrusted: boolean }[]>(tabId, 'window.__e2eMouse');
            const clicks = mouse.filter(rec => rec.type === 'click');
            expect(clicks).toEqual([expect.objectContaining({ type: 'click', isTrusted: true })]);
        }, `${getBaseUrl()}/click?case=batch-native`);
    });

    /** Batched `type` and `key` deliver real keystrokes to the focused field. */
    gatedIt('batched type + key edit the focused field with trusted keystrokes', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Mod Keys');
            expect(await readBackString(tabId, 'document.getElementById("k1").focus(), document.activeElement.id')).toBe('k1');
            const res = await withForeground('safari', () => getClient().callTool('browser_batch', {
                actions: [
                    { name: 'computer', input: { action: 'type', text: 'abc', tabId } },
                    { name: 'computer', input: { action: 'key', text: 'Backspace', tabId } },
                ],
            }));
            const batch = asBatch(expectOk(res));
            expect(batch.results.map(r => [r.name, r.ok])).toEqual([['computer', true], ['computer', true]]);
            await pollUntil(async () => (await readBackString(tabId, 'document.getElementById("k1").value')) === 'ab', POLL);
            const keys = await readBackJson<{ type: string, key: string, isTrusted: boolean }[]>(tabId, 'window.__e2eKeys');
            expect(keys.filter(rec => rec.type === 'keydown').map(rec => [rec.key, rec.isTrusted])).toEqual([
                ['a', true], ['b', true], ['c', true], ['Backspace', true],
            ]);
        }, `${getBaseUrl()}/modkeys?case=batch-keys`);
    });

    /**
     * Nesting is rejected: a batch action whose `name` is `browser_batch`
     * fails param validation up-front with a top-level `invalid_params` error
     * (the handler throws `InvalidParamsError` before dispatching anything).
     */
    gatedIt('rejects a nested browser_batch sub-action with invalid_params', async () => {
        const res = await getClient().callTool('browser_batch', {
            actions: [{ name: 'browser_batch', input: { actions: [] } }],
        });
        expectToolError(res, 'invalid_params');
    });

    /**
     * REAL-NETWORK: navigate to https://example.com, poll `get_page_text` until
     * its title is exactly "Example Domain" and its url starts with
     * https://example.com (example.com's body has no "Example Domain" heading;
     * only the <title> carries it). Then assert the SAME `get_page_text` body
     * also carries the opening of the documentation notice ("This domain is for
     * use in documentation examples") and the stable "Learn more" link text (the
     * current example.com renders `<a href="https://iana.org/domains/example">Learn more</a>`).
     * We read content via `get_page_text` (`document.body.innerText`) rather than
     * `find`, whose literal scorer is not the subject here.
     *
     * The fixture server cannot stand in for this case: its purpose is a page
     * from the public internet. So the test file probes example.com from this
     * process at load time and registers the case SKIPPED (with the reason)
     * only when this machine cannot reach it; otherwise every assertion is
     * unconditional.
     */
    gatedItUnless(exampleComUnreachable, 'drives the real example.com page', driveExampleCom);
});
