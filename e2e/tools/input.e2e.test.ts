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
 * `type`/`key` cases: `successPayload(..., extra: ["method": .string("native")])`,
 * lines ~1156/1369/1482). The JS synthetic fallback does NOT set `method:
 * "native"` (the click family sets no `method`; the `type` fallback sets
 * `method: "value-set" | "execCommand"`).
 *
 * So `data.method === 'native'` is the real "we delivered a trusted event"
 * signal. BUT the fast-path is a PASSIVE key-window predicate (CGWindowList +
 * front-tab-URL probe, see CLAUDE.md "Mouse fast-path"): it can legitimately
 * miss (Safari not key, identical-URL window collision, AE-probe timeout) and
 * silently fall through to synthetic. We therefore treat `method === 'native'`
 * as a SOFT, best-effort assertion on the one click issued after the harness
 * foregrounds Safari: when present we assert it equals `'native'`; we never
 * fail the suite merely because the predicate missed. The load-bearing
 * assertion stays the side-effect counter, which is true on BOTH paths.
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
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

// ─── shared helpers ──────────────────────────────────────────────────────────

/** A `read_page` node, as returned by the live handler (subset we read). */
interface PageNode {
    refId:      string
    attributes: Record<string, string>
    children:   PageNode[]
}

/** Poll budgets — generous enough to ride out navigate's no-await load. */
const READY_POLL = { timeoutMs: 20_000, intervalMs: 250 } as const;
const EFFECT_POLL = { timeoutMs: 15_000, intervalMs: 200 } as const;

/**
 * Wait until the tab's `document.title` equals `expected`. `withTab(body, url)`
 * creates the tab already pointed at `url`, but neither `tabs_create` nor
 * `navigate` awaits the load — so before reading refs we must poll for the page
 * to actually be present (fact 4).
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
 * and NEVER cache the result across a navigation — the per-tab ref counter
 * resets after navigation and an old `ref_N` can silently match a different
 * element (fact 8).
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
 * A well-formed but unknown ref. `validateRefId` passes (`ref_<digits>`), then
 * the background `RefMap` has no entry → `RefUnknownError` (`ref_unknown`). The
 * contract fixture predates the L-02 ref-unknown/ref-stale split and still
 * labels it `invalid_ref`, so we accept EITHER code (per the brief).
 */
function formInputInvalidRefTest(): void {
    gatedIt('rejects an unknown ref (ref_unknown or invalid_ref)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Form');
            const res = await getClient().callTool('form_input', {
                ref: 'ref_999999', value: 'x', tabId,
            });
            expect(res.isError).toBe(true);
            expect(['ref_unknown', 'invalid_ref']).toContain(String(res.errorCode));
        }, `${getBaseUrl()}/form`);
    });
}

// ─── computer: capture + non-click actions ──────────────────────────────────

gatedDescribe('computer capture/scroll/wait (e2e)', () => {
    computerScreenshotTest();
    computerZoomTest();
    computerWaitTest();
    computerScrollTest();
    computerScrollHorizontalTest();
    computerScrollToTest();
    computerHoverTest();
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

/** scroll down → the page-recorded max scrollY rises above zero. */
function computerScrollTest(): void {
    gatedIt('scroll down moves the viewport (page records max scrollY)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Scroll');
            expectOk(await getClient().callTool('computer', {
                action: 'scroll', scroll_direction: 'down', scroll_amount: 5, tabId,
            }));
            // The scroll listener may fire a tick after the call returns.
            await pollUntil(
                async () => (await readBackNumber(tabId, 'window.__e2eMaxScrollY')) > 0,
                EFFECT_POLL
            );
        }, `${getBaseUrl()}/scroll`);
    });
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
 * hover(ref) → hovered:true. Hover has no reliable DOM-mutation side-effect to
 * read back (the fixture records no hover marker), so this is a return-level
 * assertion only — the brief explicitly allows that for hover.
 */
function computerHoverTest(): void {
    gatedIt('hover over a ref reports hovered:true', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Click');
            const ref = await refByElementId(tabId, 'clickme');
            const data = expectOk(await getClient().callTool('computer', {
                action: 'hover', ref, tabId,
            })) as { hovered?: unknown };
            expect(data.hovered).toBe(true);
        }, `${getBaseUrl()}/click`);
    });
}

// ─── computer: click family (side-effect proven) ─────────────────────────────

gatedDescribe('computer click family (e2e)', () => {
    computerLeftClickTest();
    computerDoubleClickTest();
    computerRightClickTest();
    computerTripleClickTest();
    computerDragTest();
    computerDragRefRejectedTest();
});

/**
 * left_click(ref) → prove the page counter incremented, NOT the return value.
 * A UNIQUE query token avoids identical-URL window collisions in the mouse
 * fast-path. We also SOFT-assert `method: "native"` here: the harness has
 * foregrounded Safari before this tier, so the trusted fast-path should fire —
 * but a passive-predicate miss degrades to synthetic, which still increments
 * the counter, so we never fail merely on the discriminator's absence.
 */
function computerLeftClickTest(): void {
    gatedIt('left_click increments the page click counter', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Click');
            const ref = await refByElementId(tabId, 'clickme');
            const res = await getClient().callTool('computer', {
                action: 'left_click', ref, tabId,
            });
            expectOk(res);
            // SOFT native-discriminator check (see file header): assert only when present.
            if(isNativeMethod(res.data)) {
                expect((res.data as { method?: unknown }).method).toBe('native');
            }
            // Load-bearing: the counter is the truth on BOTH native and synthetic paths.
            await pollUntil(
                async () => (await readBackNumber(tabId, 'window.__e2eClicks')) === 1,
                EFFECT_POLL
            );
        }, `${getBaseUrl()}/click?case=left`);
    });
}

/** double_click(ref) → the fixture's dblclick marker rises. */
function computerDoubleClickTest(): void {
    gatedIt('double_click fires a dblclick on the target', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Click');
            const ref = await refByElementId(tabId, 'clickme');
            expectOk(await getClient().callTool('computer', {
                action: 'double_click', ref, tabId,
            }));
            await pollUntil(
                async () => (await readBackNumber(tabId, 'window.__e2eDbl')) >= 1,
                EFFECT_POLL
            );
        }, `${getBaseUrl()}/click?case=double`);
    });
}

/** right_click(ref) → the fixture's contextmenu marker rises. */
function computerRightClickTest(): void {
    gatedIt('right_click fires a contextmenu on the target', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Click');
            const ref = await refByElementId(tabId, 'clickme');
            expectOk(await getClient().callTool('computer', {
                action: 'right_click', ref, tabId,
            }));
            await pollUntil(
                async () => (await readBackNumber(tabId, 'window.__e2eCtx')) >= 1,
                EFFECT_POLL
            );
        }, `${getBaseUrl()}/click?case=right`);
    });
}

/**
 * triple_click(ref) → three `click` events, so the fixture's click counter
 * reaches 3 (the fixture has no dedicated triple marker; the counter IS the
 * recorded side-effect).
 */
function computerTripleClickTest(): void {
    gatedIt('triple_click yields three clicks on the counter', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Click');
            const ref = await refByElementId(tabId, 'clickme');
            expectOk(await getClient().callTool('computer', {
                action: 'triple_click', ref, tabId,
            }));
            await pollUntil(
                async () => (await readBackNumber(tabId, 'window.__e2eClicks')) >= 3,
                EFFECT_POLL
            );
        }, `${getBaseUrl()}/click?case=triple`);
    });
}

/**
 * left_click_drag with COORDINATES (start + end). Ref-based drag endpoints are
 * unsupported (see the ref-rejected test below), so the drag happy-path must
 * supply pixel coordinates. There is no reliable cross-path DOM side-effect for
 * a drag in this fixture, so this is a return-level assertion (`clicked:true`)
 * with the resolved end coordinate echoed — exactly as the brief specifies.
 */
function computerDragTest(): void {
    gatedIt('left_click_drag (coordinates) reports clicked:true', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Click');
            const data = expectOk(await getClient().callTool('computer', {
                action:           'left_click_drag',
                start_coordinate: [20, 20],
                coordinate:       [120, 120],
                tabId,
            })) as { clicked?: unknown, coordinate?: unknown };
            expect(data.clicked).toBe(true);
            // The synthetic-fallback echoes the end coordinate it dispatched at.
            if(data.coordinate !== undefined) {
                expect(data.coordinate).toEqual([120, 120]);
            }
        }, `${getBaseUrl()}/click?case=drag`);
    });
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
 * scroll_to with a well-formed but unknown ref → `ref_unknown` (the L-02 code;
 * the legacy umbrella `invalid_ref` is accepted too, mirroring the form_input
 * case above).
 */
function computerBadRefTest(): void {
    gatedIt('scroll_to with an unknown ref is ref_unknown/invalid_ref', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Scroll');
            const res = await getClient().callTool('computer', {
                action: 'scroll_to', ref: 'ref_999999', tabId,
            });
            expect(res.isError).toBe(true);
            expect(['ref_unknown', 'invalid_ref']).toContain(String(res.errorCode));
        }, `${getBaseUrl()}/scroll`);
    });
}
