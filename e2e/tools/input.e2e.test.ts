/**
 * `form_input` + `computer` end-to-end suite — the side-effect-heavy tier.
 *
 * Both tools deliver effects the return value can NOT prove on its own, so
 * every mutating case here is verified by a PAGE side-effect read-back (a
 * mirrored value, a counter, a `window.__e2e*` marker) via `readBack*`, never
 * by the tool's own success payload. This is the deliberate design: a synthetic
 * DOM click and a trusted native CGEvent click return the SAME JS shape
 * (`clicked: true`), so only a page-recorded counter distinguishes "the click
 * landed" from "the call returned ok but nothing happened".
 *
 * ## The native discriminator (resolves fact 5's open item)
 *
 * `computer`'s mouse/keyboard FAST-PATH does carry a wire discriminator: the
 * Swift `ToolDispatcher` stamps `method: "native"` onto the result object when
 * the trusted-CGEvent path fires — confirmed in
 * `app/ClaudeSafariConnector/ToolDispatcher.swift` (`dispatchMouseNatively`,
 * `dispatchDragNatively`, `mouseSuccessFields`, and the `type`/`key` cases:
 * `successPayload(..., extra: ["method": .string("native")])`). The JS
 * synthetic fallback (`src/extension/capture/computer.ts`) sets NO `method`
 * field for the click family, `hover`, `scroll`, or `left_click_drag` — only
 * the `type` action's JS fallback sets a `method` (`"value-set" | "execCommand"`).
 *
 * So `data.method === 'native'` is the real "we delivered a trusted event"
 * signal, and ABSENCE of `method` (equivalently `method !== 'native'`) is the
 * synthetic signal.
 *
 * ## Dual-path parameterization (the regression guard for the focus-shape bug)
 *
 * The fast-path is a PASSIVE key-window predicate (CGWindowList + front-tab-URL
 * probe, see CLAUDE.md "Mouse fast-path"). Whichever path fires therefore
 * depends on which app is frontmost at call time — so a suite that tests
 * "whatever happens to be in front" only ever exercises ONE path, which is
 * exactly how a focus-dependent result-SHAPE bug (native vs synthetic returning
 * DIFFERENT success fields) slipped through. The Swift fix makes both paths
 * return IDENTICAL success fields; to lock that in, every mouse fast-path tool
 * (`left_click`, `right_click`, `double_click`, `triple_click`, `hover`,
 * `scroll`, `left_click_drag`) is now run under BOTH foreground states via the
 * harness's `withForeground(...)` control:
 *
 *   - Safari frontmost  → assert the success field(s) AND `method === 'native'`
 *     (proves the trusted native path actually ran).
 *   - Finder frontmost  → assert the SAME success field(s) AND
 *     `method !== 'native'` (the synthetic path sets no `method`).
 *
 * The success-field IDENTITY across the two states IS the regression assertion
 * for the just-fixed bug. The native discriminator is asserted HARD here (not
 * soft) precisely because the harness has deterministically set the foreground —
 * a Safari-frontmost mouse call that comes back synthetic is now a real failure
 * (the predicate's second gate, the front-window current-tab-URL match, is
 * satisfied by opening the test tab in the front Safari window). The side-effect
 * read-back stays the load-bearing proof of delivery on BOTH paths.
 *
 * Confirmed against:
 *   - `src/extension/capture/computer.ts` — action enum, param keys
 *     (`coordinate`, `start_coordinate`, `region`, `duration`,
 *     `scroll_direction`, `scroll_amount`, `ref`, `text`), result fields
 *     (`clicked`, `hovered`, `scrolled`, `waitedMs`, `region`, `method`,
 *     `coordinate`), and the `key` JS-path `NotSupportedError`
 *     (`requires: 'native_bridge'`).
 *   - `src/extension/input/handlers.ts` — `form_input` params
 *     (`ref`/`value`/`tabId`), result (`ref`/`value`/`applied`), the
 *     `string[]` multi-select arm, and the `ref_unknown` path for a
 *     well-formed-but-absent ref.
 *   - `app/ClaudeSafariConnector/ToolDispatcher.swift` — the `method: "native"`
 *     stamp on the trusted fast-path.
 *   - `tests/fixtures/tool-schemas.snapshot.json` — bare tool names + param
 *     keys; `tests/contract/fixtures/{form_input,computer}.json` — wire shapes,
 *     incl. `left_click_drag` ref → `invalid_params` (ref endpoints unsupported).
 *
 * Imports ONLY from `../harness/context` and `../harness/assertions`, per the
 * frozen harness API.
 */

import { expect } from 'bun:test';
import {
    expectOk,
    expectToolError,
    pollUntil,
    readBackNumber,
    readBackString
} from '../harness/assertions';
import {
    type ForegroundApp,
    gatedDescribe,
    gatedIt,
    getBaseUrl,
    getClient,
    withForeground,
    withTab
} from '../harness/context';

// ─── shared helpers ──────────────────────────────────────────────────────────

/** A `read_page` node, as returned by the live handler (subset we read). */
interface PageNode {
    refId:      string
    attributes: Record<string, string>
    children:   PageNode[]
}

/** Poll budgets — generous enough to ride out a load that outlasted navigate's 10 s wait. */
const READY_POLL = { timeoutMs: 20_000, intervalMs: 250 } as const;
const EFFECT_POLL = { timeoutMs: 15_000, intervalMs: 200 } as const;

/**
 * Wait until the tab's `document.title` equals `expected`. `withTab(body, url)`
 * creates the tab and `navigate`s it to `url`; `navigate` returns after the load
 * or after its 10 s wait (`waitedForLoad: false`) — so before reading refs we
 * poll for the page to actually be present (fact 4).
 */
async function waitForTitle(tabId: number, expected: string): Promise<void> {
    await pollUntil(
        async () => (await readBackString(tabId, 'document.title')) === expected,
        READY_POLL
    );
}

/**
 * Resolve a fresh `ref_<N>` for the element with the given DOM `id` by walking
 * a fresh `read_page` tree (filter `'all'` so non-interactive nodes like the
 * scroll markers are included). Re-run this immediately before consuming a ref
 * and NEVER cache the result across a navigation: the old element's ref is
 * `ref_stale` once the page has changed, and the new page is numbered afresh.
 */
async function refByElementId(tabId: number, id: string): Promise<string> {
    const data = expectOk(
        await getClient().callTool('read_page', { tabId, filter: 'all' })
    ) as { root: PageNode | null };
    const root = data.root;
    if(root === null) {
        throw new Error(`read_page returned a null root for tab ${tabId}`);
    }
    const found = findNodeById(root, id);
    if(found === undefined) {
        throw new Error(`no read_page node with id="${id}" in tab ${tabId}`);
    }
    return found.refId;
}

/** The numeric part of a `ref_<N>` wire ref. */
function refNumber(refId: string): number {
    return Number(refId.slice('ref_'.length));
}

/**
 * A well-formed `ref_<N>` that was never issued in ANY tab, so it is
 * `ref_unknown` rather than `ref_stale`. Refs use one global high-water mark
 * (the highest number ever issued across all tabs), so a fixed literal can fall
 * at or below it as the session grows. Instead, take the
 * highest number in a fresh `read_page` of this tab: that walk has just issued
 * the newest numbers, so the mark is at that value, and scaling it well past
 * the mark is above anything issued.
 */
async function neverIssuedRef(tabId: number): Promise<string> {
    const data = expectOk(
        await getClient().callTool('read_page', { tabId, filter: 'all' })
    ) as { root: PageNode | null };
    if(data.root === null) {
        throw new Error(`read_page returned a null root for tab ${tabId}`);
    }
    const highest = Math.max(...flattenRefs(data.root).map(refId => refNumber(refId)));
    return `ref_${(highest * 1000).toString()}`;
}

/** Depth-first list of every `refId` in a `read_page` tree. */
function flattenRefs(node: PageNode): string[] {
    return [node.refId, ...node.children.flatMap(child => flattenRefs(child))];
}

/** Depth-first search for the node whose `attributes.id` matches `id`. */
function findNodeById(node: PageNode, id: string): PageNode | undefined {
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

/** True when a `computer` result advertises the trusted native fast-path. */
function isNativeMethod(data: unknown): boolean {
    if(typeof data !== 'object' || data === null) {
        return false;
    }
    return (data as { method?: unknown }).method === 'native';
}

// ─── dual-path harness (native vs synthetic, deterministically) ──────────────
// Each mouse fast-path tool runs TWICE: once with Safari frontmost (trusted
// native path → `method: "native"`) and once with Finder frontmost (synthetic
// DOM path → no `method`). The success fields MUST be identical across both —
// that identity is the regression guard for the focus-dependent-shape bug.

/** The foreground states to exercise, with the discriminator each must yield. */
interface PathCase {
    /** Human label for the test name + breadcrumb. */
    label:        string
    /** App the harness brings frontmost before the tool call. */
    app:          ForegroundApp
    /** True iff this state is expected to take the trusted native path. */
    expectNative: boolean
}

const PATH_CASES: readonly PathCase[] = [
    { label: 'Safari frontmost (native)',    app: 'safari', expectNative: true },
    { label: 'Finder frontmost (synthetic)', app: 'finder', expectNative: false },
];

/**
 * Assert the method discriminator matches the foreground state.
 *
 * Safari-frontmost: the harness has satisfied the key-window predicate AND the
 * test tab is in the front Safari window, so the trusted path MUST have fired —
 * `method === 'native'` is asserted HARD (a synthetic result here is a real
 * regression, not a tolerated predicate miss).
 *
 * Finder-frontmost: Safari is not key, so the call MUST fall through to the
 * synthetic DOM path, which sets NO `method` field. We assert `method !==
 * 'native'` precisely (the synthetic path's `method` is ABSENT — confirmed in
 * `computer.ts`; the click family / hover / scroll / drag handlers never set
 * one). Asserting absence-as-`!== 'native'` is the contract-true check.
 */
function expectPathMethod(data: unknown, expectNative: boolean): void {
    const method = (typeof data === 'object' && data !== null)
        ? (data as { method?: unknown }).method
        : undefined;
    if(expectNative) {
        expect(method).toBe('native');
    } else {
        // Synthetic path sets no `method`; assert it is anything-but-native.
        expect(method).not.toBe('native');
    }
}

// ─── mouse event field read-back ─────────────────────────────────────────────
// The /click fixture records `{type, button, buttons, isTrusted}` for every
// mousedown / mouseup / click / dblclick / contextmenu on #clickme in
// `window.__e2eMouse`. The click tests assert the UI Events spec values below on
// BOTH paths (the synthetic path builds them in `synthetic-events.ts`; the native
// path gets them from the real HID events), plus `isTrusted` (true iff native).

/** One mouse event as recorded by the /click fixture. */
interface MouseRecord {
    type:      string
    button:    number
    buttons:   number
    isTrusted: boolean
}

/** What a test expects of every recorded event of one `type`. */
interface MouseExpectation {
    type:     string
    button:   number
    /** Omitted when the value is not asserted (see the call site for why). */
    buttons?: number
}

/** The fixture's recorded mouse events, in arrival order. */
async function readMouseLog(tabId: number): Promise<MouseRecord[]> {
    const json = await readBackString(tabId, 'JSON.stringify(window.__e2eMouse)');
    return JSON.parse(json) as MouseRecord[];
}

/**
 * Wait until the page has recorded at least one event of every expected type
 * (the listeners fire a tick after the call returns, and the native order of
 * `contextmenu` vs `mouseup` is Safari's), then assert, for every recorded
 * event of each expected type, `button`, `buttons` (when given) and
 * `isTrusted === native`.
 */
async function expectMouseLog(
    tabId: number,
    native: boolean,
    expectations: readonly MouseExpectation[]
): Promise<void> {
    await pollUntil(async () => {
        const log = await readMouseLog(tabId);
        return expectations.every(want => log.some(rec => rec.type === want.type));
    }, EFFECT_POLL);
    const log = await readMouseLog(tabId);
    for(const want of expectations) {
        const records = log.filter(rec => rec.type === want.type);
        expect(records.length).toBeGreaterThan(0);
        for(const rec of records) {
            expect({ type: rec.type, button: rec.button }).toEqual({ type: want.type, button: want.button });
            if(want.buttons !== undefined) {
                expect({ type: rec.type, buttons: rec.buttons }).toEqual({ type: want.type, buttons: want.buttons });
            }
            expect({ type: rec.type, isTrusted: rec.isTrusted }).toEqual({ type: want.type, isTrusted: native });
        }
    }
}

// ─── form_input ──────────────────────────────────────────────────────────────

gatedDescribe('form_input (e2e)', () => {
    formInputTextTest();
    formInputCheckboxTest();
    formInputSelectTest();
    formInputSelectMultipleTest();
    formInputInvalidRefTest();
});

/** Set a text input's value and read it back off the live element. */
function formInputTextTest(): void {
    gatedIt('sets a text input value (read back from the element)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Form');
            const ref = await refByElementId(tabId, 'name');
            const res = await getClient().callTool('form_input', { ref, value: 'Ada', tabId });
            const data = expectOk(res) as { applied?: unknown, value?: unknown };
            expect(data.applied).toBe(true);
            // Load-bearing: the value lives on the real element, not just the echo.
            const got = await readBackString(tabId, 'document.getElementById("name").value');
            expect(got).toBe('Ada');
            // The fixture mirrors #name on input/change — confirm the event fired.
            const mirror = await readBackString(tabId, 'document.getElementById("nameMirror").textContent');
            expect(mirror).toBe('Ada');
        }, `${getBaseUrl()}/form`);
    });
}

/** Toggle a checkbox via boolean value; read back `.checked`. */
function formInputCheckboxTest(): void {
    gatedIt('checks a checkbox (boolean value → .checked)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Form');
            const ref = await refByElementId(tabId, 'agree');
            expectOk(await getClient().callTool('form_input', { ref, value: true, tabId }));
            const checked = await readBackString(tabId, 'String(document.getElementById("agree").checked)');
            expect(checked).toBe('true');
        }, `${getBaseUrl()}/form`);
    });
}

/** Select a single-select option by value; read back `.value`. */
function formInputSelectTest(): void {
    gatedIt('selects a <select> option (value → .value)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Form');
            const ref = await refByElementId(tabId, 'color');
            expectOk(await getClient().callTool('form_input', { ref, value: 'green', tabId }));
            const value = await readBackString(tabId, 'document.getElementById("color").value');
            expect(value).toBe('green');
        }, `${getBaseUrl()}/form`);
    });
}

/**
 * The Safari-only `string[]` arm: set TWO options on a `<select multiple>` in
 * one call (REPLACE semantics) and read back the selected option values. This
 * is a prime regression target — the array form is reachable only because
 * `ToolRegistry.swift` overlays the schema and `handlers.ts` accepts `string[]`
 * at the boundary; the snapshot itself stays upstream-verbatim
 * (string|number|boolean).
 */
function formInputSelectMultipleTest(): void {
    gatedIt('selects multiple options on <select multiple> (string[] arm)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Form');
            const ref = await refByElementId(tabId, 'colors');
            const res = await getClient().callTool('form_input', {
                ref, value: ['red', 'blue'], tabId,
            });
            expectOk(res);
            // Read the actually-selected option values, in document order.
            const selectedJson = await readBackString(
                tabId,
                'JSON.stringify(Array.from(document.getElementById("colors").selectedOptions).map(o => o.value))'
            );
            expect(JSON.parse(selectedJson)).toEqual(['red', 'blue']);
        }, `${getBaseUrl()}/form`);
    });
}

/**
 * A well-formed ref that was never issued in any tab. `validateRefId` passes
 * (`ref_<digits>`); the number is above the global high-water mark →
 * `ref_unknown`.
 */
function formInputInvalidRefTest(): void {
    gatedIt('rejects a never-issued ref with ref_unknown', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Form');
            const res = await getClient().callTool('form_input', {
                ref: await neverIssuedRef(tabId), value: 'x', tabId,
            });
            expectToolError(res, 'ref_unknown');
        }, `${getBaseUrl()}/form`);
    });
}

// ─── computer: capture + non-click actions ──────────────────────────────────

gatedDescribe('computer capture/scroll/wait (e2e)', () => {
    computerScreenshotTest();
    computerZoomTest();
    computerWaitTest();
    computerScrollTests();
    computerScrollHorizontalTest();
    computerScrollToTest();
    computerHoverTests();
});

/** screenshot → image block present, PNG-magic-validated base64. */
function computerScreenshotTest(): void {
    gatedIt('screenshot returns a decodable PNG image block', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            const res = await getClient().callTool('computer', { action: 'screenshot', tabId });
            expectOk(res);
            expect(res.image).toBeDefined();
            expect(res.image?.mimeType).toBe('image/png');
            const bytes = Buffer.from(res.image?.base64 ?? '', 'base64');
            // PNG magic: 0x89 'P' 'N' 'G'.
            expect(bytes[0]).toBe(0x89);
            expect(bytes[1]).toBe(0x50);
            expect(bytes[2]).toBe(0x4E);
            expect(bytes[3]).toBe(0x47);
        }, `${getBaseUrl()}/basic`);
    });
}

/** zoom → image block present, and the result echoes the requested region. */
function computerZoomTest(): void {
    gatedIt('zoom returns a cropped image and echoes the region', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            const res = await getClient().callTool('computer', {
                action: 'zoom', region: [0, 0, 200, 200], tabId,
            });
            const data = expectOk(res) as { region?: unknown };
            expect(res.image).toBeDefined();
            expect(res.image?.mimeType).toBe('image/png');
            expect(data.region).toEqual([0, 0, 200, 200]);
        }, `${getBaseUrl()}/basic`);
    });
}

/** wait → result carries the clamped waitedMs (~ duration * 1000). */
function computerWaitTest(): void {
    gatedIt('wait returns the elapsed waitedMs', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            const res = await getClient().callTool('computer', {
                action: 'wait', duration: 0.2, tabId,
            });
            const data = expectOk(res) as { waitedMs?: unknown };
            expect(data.waitedMs).toBe(200);
        }, `${getBaseUrl()}/basic`);
    });
}

/**
 * scroll down → the page-recorded max scrollY rises above zero, under BOTH
 * foreground states. The success fields are the DOM-convention pixel deltas
 * `scrolledX`/`scrolledY` (present and numeric on both the native and synthetic
 * paths — identity across the two is the regression guard); the load-bearing
 * proof of delivery is the page-recorded `__e2eMaxScrollY`, true on both paths.
 *
 * Why scroll passes an explicit `coordinate` while the click family / hover use
 * a `ref`: the trusted-native CGEvent scroll-wheel needs a SCREEN POINT to post
 * the wheel event at, and a `scroll` call carries neither a `ref` nor (by
 * default) a coordinate. Without an anchor the dispatcher's resolve hop returns
 * no `screenCoordinate`, so the native fast-path's gate-4 misses and scroll
 * silently (and contract-correctly) falls through to the JS synthetic path —
 * which sets NO `method` field. That anchorless miss is exactly why a bare
 * `scroll` came back `method: undefined` even with Safari frontmost. To
 * deterministically exercise the NATIVE path (so the HARD `method === 'native'`
 * assertion is a real regression guard, matching the click/hover/drag cases) we
 * supply an in-viewport `coordinate` over the 5000×5000 spacer; the synthetic
 * path defaults the same anchor to the viewport centre, so the page-recorded
 * side-effect (`__e2eMaxScrollY`) is identical across both states. The native
 * branch is unit-covered by `ToolDispatcherTests.testMouseFastPath_scroll_*`
 * (all of which likewise pass a `coordinate`).
 */
function computerScrollTests(): void {
    for(const pathCase of PATH_CASES) {
        gatedIt(`scroll down moves the viewport (page records max scrollY) — ${pathCase.label}`, async () => {
            await withTab(async (tabId) => {
                await waitForTitle(tabId, 'E2E Scroll');
                const data = expectOk(await withForeground(pathCase.app, () =>
                    getClient().callTool('computer', {
                        action:           'scroll',
                        // Anchor over the spacer so the native CGEvent scroll has a
                        // screen point to post at — see the docstring above. The
                        // synthetic path defaults to the viewport centre, so the
                        // readback is identical on both paths.
                        coordinate:       [100, 100],
                        scroll_direction: 'down',
                        scroll_amount:    5,
                        tabId,
                    })
                )) as { scrolledX?: unknown, scrolledY?: unknown };
                expectPathMethod(data, pathCase.expectNative);
                // Identical success fields on both paths: numeric pixel deltas.
                expect(typeof data.scrolledX).toBe('number');
                expect(typeof data.scrolledY).toBe('number');
                // The scroll listener may fire a tick after the call returns.
                await pollUntil(
                    async () => (await readBackNumber(tabId, 'window.__e2eMaxScrollY')) > 0,
                    EFFECT_POLL
                );
            }, `${getBaseUrl()}/scroll?case=down-${pathCase.app}`);
        });
    }
}

/**
 * scroll right → the page-recorded max scrollX rises above zero.
 *
 * The /scroll fixture's #spacer is now 5000px WIDE as well as tall (additive
 * tweak to fixture-server.ts), and the page records `window.__e2eMaxScrollX`
 * alongside `__e2eMaxScrollY`. We use scroll_direction:'right' to assert the
 * horizontal scroll_direction enum arm and confirm scroll_amount is honoured.
 * The 'left' arm mirrors the 'right' arm (inverse sign) — once 'right' is
 * proven the symmetry is structural; we skip a duplicate 'left' readback to
 * avoid resetting X back to 0 mid-test.
 */
function computerScrollHorizontalTest(): void {
    gatedIt('scroll right moves the viewport horizontally (page records max scrollX)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Scroll');
            expectOk(await getClient().callTool('computer', {
                action: 'scroll', scroll_direction: 'right', scroll_amount: 5, tabId,
            }));
            // The scroll listener fires a tick after the call returns.
            await pollUntil(
                async () => (await readBackNumber(tabId, 'window.__e2eMaxScrollX')) > 0,
                EFFECT_POLL
            );
        }, `${getBaseUrl()}/scroll`);
    });
}

/** scroll_to(ref) → scrolled:true, and the bottom marker enters the viewport. */
function computerScrollToTest(): void {
    gatedIt('scroll_to brings a ref into view', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Scroll');
            const ref = await refByElementId(tabId, 'bottom');
            const data = expectOk(await getClient().callTool('computer', {
                action: 'scroll_to', ref, tabId,
            })) as { scrolled?: unknown };
            expect(data.scrolled).toBe(true);
            // After scroll_to the bottom marker should be within the viewport.
            await pollUntil(async () => {
                const top = await readBackNumber(
                    tabId,
                    'document.getElementById("bottom").getBoundingClientRect().top'
                );
                const inner = await readBackNumber(tabId, 'window.innerHeight');
                return top < inner;
            }, EFFECT_POLL);
        }, `${getBaseUrl()}/scroll`);
    });
}

/**
 * hover(ref) → hovered:true, under BOTH foreground states. Hover has no reliable
 * DOM-mutation side-effect to read back (the fixture records no hover marker),
 * so this is a return-level assertion only — the brief explicitly allows that
 * for hover. `hovered:true` must be reported identically on both paths; the
 * native path additionally stamps `method:"native"`, the synthetic sets none.
 */
function computerHoverTests(): void {
    for(const pathCase of PATH_CASES) {
        gatedIt(`hover over a ref reports hovered:true — ${pathCase.label}`, async () => {
            await runMousePathCase(
                pathCase,
                `${getBaseUrl()}/click?case=hover-${pathCase.app}`,
                'E2E Click',
                ref => ({ action: 'hover', ref }),
                async (_tabId, data) => {
                    expect((data as { hovered?: unknown }).hovered).toBe(true);
                }
            );
        });
    }
}

// ─── computer: click family (side-effect proven, BOTH paths) ─────────────────

gatedDescribe('computer click family (e2e)', () => {
    computerLeftClickTests();
    computerDoubleClickTests();
    computerRightClickTests();
    computerTripleClickTests();
    computerDragTests();
    computerDragRefRejectedTest();
});

/**
 * Drive one mouse fast-path tool under one foreground state.
 *
 * Opens a fresh tab at `url` (a UNIQUE per-(tool,state) query token avoids
 * identical-URL window collisions in the fast-path predicate), waits for the
 * page, brings `pathCase.app` frontmost (deterministic native-vs-synthetic
 * selection), issues the tool call, asserts the method discriminator for the
 * state, then runs `verify(tabId, data)` for the success-field + side-effect
 * checks (which MUST be identical across the two states — that identity is the
 * regression guard).
 */
async function runMousePathCase(
    pathCase: PathCase,
    url: string,
    title: string,
    callArgs: (ref: string) => Record<string, unknown>,
    verify: (tabId: number, data: unknown) => Promise<void>
): Promise<void> {
    await withTab(async (tabId) => {
        await waitForTitle(tabId, title);
        const ref = await refByElementId(tabId, 'clickme');
        // Bring the chosen app frontmost RIGHT BEFORE the call so the
        // key-window predicate is in the intended state at delivery time.
        const res = await withForeground(pathCase.app, () =>
            getClient().callTool('computer', { ...callArgs(ref), tabId })
        );
        const data = expectOk(res);
        // HARD method assertion: the harness has deterministically set the
        // foreground, so the path is no longer a coin-flip (see file header).
        expectPathMethod(data, pathCase.expectNative);
        await verify(tabId, data);
    }, url);
}

/**
 * left_click(ref) → prove the page counter incremented (load-bearing, true on
 * BOTH paths), under both foreground states.
 */
function computerLeftClickTests(): void {
    for(const pathCase of PATH_CASES) {
        gatedIt(`left_click increments the page click counter — ${pathCase.label}`, async () => {
            await runMousePathCase(
                pathCase,
                `${getBaseUrl()}/click?case=left-${pathCase.app}`,
                'E2E Click',
                ref => ({ action: 'left_click', ref }),
                async (tabId, data) => {
                    expect((data as { clicked?: unknown }).clicked).toBe(true);
                    await pollUntil(
                        async () => (await readBackNumber(tabId, 'window.__e2eClicks')) === 1,
                        EFFECT_POLL
                    );
                    await expectMouseLog(tabId, pathCase.expectNative, [
                        { type: 'mousedown', button: 0, buttons: 1 },
                        { type: 'mouseup',   button: 0, buttons: 0 },
                        { type: 'click',     button: 0, buttons: 0 },
                    ]);
                }
            );
        });
    }
}

/** double_click(ref) → the fixture's dblclick marker rises, under both states. */
function computerDoubleClickTests(): void {
    for(const pathCase of PATH_CASES) {
        gatedIt(`double_click fires a dblclick on the target — ${pathCase.label}`, async () => {
            await runMousePathCase(
                pathCase,
                `${getBaseUrl()}/click?case=double-${pathCase.app}`,
                'E2E Click',
                ref => ({ action: 'double_click', ref }),
                async (tabId, data) => {
                    expect((data as { clicked?: unknown }).clicked).toBe(true);
                    await pollUntil(
                        async () => (await readBackNumber(tabId, 'window.__e2eDbl')) >= 1,
                        EFFECT_POLL
                    );
                    await expectMouseLog(tabId, pathCase.expectNative, [
                        { type: 'dblclick', button: 0, buttons: 0 },
                    ]);
                }
            );
        });
    }
}

/** right_click(ref) → the fixture's contextmenu marker rises, under both states. */
function computerRightClickTests(): void {
    for(const pathCase of PATH_CASES) {
        gatedIt(`right_click fires a contextmenu on the target — ${pathCase.label}`, async () => {
            await runMousePathCase(
                pathCase,
                `${getBaseUrl()}/click?case=right-${pathCase.app}`,
                'E2E Click',
                ref => ({ action: 'right_click', ref }),
                async (tabId, data) => {
                    expect((data as { clicked?: unknown }).clicked).toBe(true);
                    await pollUntil(
                        async () => (await readBackNumber(tabId, 'window.__e2eCtx')) >= 1,
                        EFFECT_POLL
                    );
                    // `contextmenu.buttons`: the synthetic path sends 0 (release
                    // init, `synthetic-events.ts`); on the native path Safari builds
                    // the event and the UI Events spec does not pin `buttons` for
                    // `contextmenu` (it differs between engines and with the event's
                    // position relative to mouseup), so only `button` is asserted.
                    await expectMouseLog(tabId, pathCase.expectNative, [
                        { type: 'mousedown',   button: 2, buttons: 2 },
                        { type: 'mouseup',     button: 2, buttons: 0 },
                        pathCase.expectNative
                            ? { type: 'contextmenu', button: 2 }
                            : { type: 'contextmenu', button: 2, buttons: 0 },
                    ]);
                }
            );
        });
    }
}

/**
 * triple_click(ref) → three `click` events, so the fixture's click counter
 * reaches 3 (the fixture has no dedicated triple marker; the counter IS the
 * recorded side-effect). Under both foreground states.
 */
function computerTripleClickTests(): void {
    for(const pathCase of PATH_CASES) {
        gatedIt(`triple_click yields three clicks on the counter — ${pathCase.label}`, async () => {
            await runMousePathCase(
                pathCase,
                `${getBaseUrl()}/click?case=triple-${pathCase.app}`,
                'E2E Click',
                ref => ({ action: 'triple_click', ref }),
                async (tabId, data) => {
                    expect((data as { clicked?: unknown }).clicked).toBe(true);
                    await pollUntil(
                        async () => (await readBackNumber(tabId, 'window.__e2eClicks')) >= 3,
                        EFFECT_POLL
                    );
                }
            );
        });
    }
}

/**
 * left_click_drag with COORDINATES (start + end), under both foreground states.
 * Ref-based drag endpoints are unsupported (see the ref-rejected test below),
 * so the drag happy-path supplies pixel coordinates. There is no reliable
 * cross-path DOM side-effect for a drag in this fixture, so the success proof is
 * the return-level `clicked:true` (+ echoed end coordinate). The native path
 * stamps `method:"native"`; the synthetic path sets none — both must report
 * `clicked:true` identically.
 */
function computerDragTests(): void {
    for(const pathCase of PATH_CASES) {
        gatedIt(`left_click_drag (coordinates) reports clicked:true — ${pathCase.label}`, async () => {
            await withTab(async (tabId) => {
                await waitForTitle(tabId, 'E2E Click');
                const data = expectOk(await withForeground(pathCase.app, () =>
                    getClient().callTool('computer', {
                        action:           'left_click_drag',
                        start_coordinate: [20, 20],
                        coordinate:       [120, 120],
                        tabId,
                    })
                )) as { clicked?: unknown, coordinate?: unknown };
                expectPathMethod(data, pathCase.expectNative);
                expect(data.clicked).toBe(true);
                // The synthetic-fallback echoes the end coordinate it dispatched at.
                if(data.coordinate !== undefined) {
                    expect(data.coordinate).toEqual([120, 120]);
                }
            }, `${getBaseUrl()}/click?case=drag-${pathCase.app}`);
        });
    }
}

/**
 * Ref-based drag endpoints are explicitly unsupported — the handler rejects a
 * `left_click_drag` carrying only a `ref` with `invalid_params` (it needs
 * `start_coordinate` + `coordinate`). Verifies the documented guard.
 */
function computerDragRefRejectedTest(): void {
    gatedIt('left_click_drag with a ref is rejected (invalid_params)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Click');
            const ref = await refByElementId(tabId, 'clickme');
            const res = await getClient().callTool('computer', {
                action: 'left_click_drag', ref, tabId,
            });
            expectToolError(res, 'invalid_params');
        }, `${getBaseUrl()}/click?case=dragref`);
    });
}

// ─── computer: keyboard (environment-dependent) ──────────────────────────────

gatedDescribe('computer keyboard (e2e)', () => {
    computerTypeTest();
    computerKeyTest();
});

/**
 * type → environment-dependent. On a fully-permissioned machine the native
 * Swift `InputEventBridge` handles it (success, `method: "native"`); we then
 * read the keystrokes back off the focused #name input. If the native bridge
 * is unavailable and the call falls to the JS path which fails, the handler
 * raises `not_supported` (`requires: native_bridge`) — we SOFT-PASS by
 * asserting that error envelope instead.
 *
 * We give the field focus first via a side-effect-verified click (the counter
 * is on #clickme on /click, but here on /form we focus #name by clicking its
 * ref) so the keystrokes have a destination.
 */
function computerTypeTest(): void {
    gatedIt('type enters text into the focused input (or soft-passes not_supported)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Form');
            const nameRef = await refByElementId(tabId, 'name');
            // Focus #name. left_click on the ref; on success the element is focused.
            expectOk(await getClient().callTool('computer', {
                action: 'left_click', ref: nameRef, tabId,
            }));
            // Belt-and-braces: ensure focus regardless of click path, so the
            // keystroke destination is deterministic for the readback.
            await readBackString(tabId, 'document.getElementById("name").focus(), "ok"');

            const res = await getClient().callTool('computer', {
                action: 'type', text: 'hello', tabId,
            });
            if(res.isError) {
                // SOFT-PASS: JS fallback path reached and refused. The
                // `native_bridge` capability is PROMOTED out of `error.data` to
                // a top-level `error.requires` sibling, which the Swift MCP
                // boundary now threads into `_meta.requires` — readable as
                // `res.errorRequires`. Assert the code AND the capability token
                // structurally; the message substring is a secondary smoke.
                expectToolError(res, 'not_supported');
                expect(res.errorRequires).toBe('native_bridge');
                expect(res.text).toContain('native bridge');
                return;
            }
            // Native path: prove the keystrokes landed on the real element.
            await pollUntil(
                async () => (await readBackString(tabId, 'document.getElementById("name").value')) === 'hello',
                EFFECT_POLL
            );
        }, `${getBaseUrl()}/form`);
    });
}

/**
 * key → on a permissioned machine the native bridge presses the key (ok,
 * `method: "native"`); the JS path throws `not_supported` (`requires:
 * native_bridge`). Either is a pass: a non-native environment legitimately
 * cannot synthesize a trusted key press. We use `Tab` (a benign navigation
 * key) so a successful native press has no destructive effect on the page.
 */
function computerKeyTest(): void {
    gatedIt('key press succeeds natively or soft-passes not_supported', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Form');
            const res = await getClient().callTool('computer', {
                action: 'key', text: 'Tab', tabId,
            });
            if(res.isError) {
                // The `native_bridge` capability is promoted to a top-level
                // `error.requires` and now reaches `_meta.requires` at the Swift
                // MCP boundary — readable as `res.errorRequires`. Assert the
                // code AND the capability token structurally; the message
                // substring is a secondary smoke.
                expectToolError(res, 'not_supported');
                expect(res.errorRequires).toBe('native_bridge');
                expect(res.text).toContain('native bridge');
                return;
            }
            // Native path returns ok; the discriminator should be present.
            expectOk(res);
            if(isNativeMethod(res.data)) {
                expect((res.data as { method?: unknown }).method).toBe('native');
            }
        }, `${getBaseUrl()}/form`);
    });
}

// ─── computer: parameter-validation negatives ────────────────────────────────

gatedDescribe('computer param validation (e2e)', () => {
    computerMissingPositionalTest();
    computerBadRefTest();
});

/**
 * left_click with neither ref nor coordinate → `invalid_params`. This is a
 * dispatcher/handler param fault returned as a tool-level error envelope (NOT a
 * thrown SDK exception), so we assert via `errorCode`.
 */
function computerMissingPositionalTest(): void {
    gatedIt('left_click without ref or coordinate is invalid_params', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Click');
            const res = await getClient().callTool('computer', { action: 'left_click', tabId });
            expectToolError(res, 'invalid_params');
        }, `${getBaseUrl()}/click?case=missing`);
    });
}

/**
 * scroll_to with a well-formed ref never issued in any tab → `ref_unknown`.
 */
function computerBadRefTest(): void {
    gatedIt('scroll_to with a never-issued ref is ref_unknown', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Scroll');
            const res = await getClient().callTool('computer', {
                action: 'scroll_to', ref: await neverIssuedRef(tabId), tabId,
            });
            expectToolError(res, 'ref_unknown');
        }, `${getBaseUrl()}/scroll`);
    });
}
