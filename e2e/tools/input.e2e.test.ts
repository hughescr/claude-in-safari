/**
 * `form_input` + `computer` end-to-end suite — the side-effect-heavy tier.
 *
 * Both tools deliver effects the return value can NOT prove on its own, so
 * every mutating case here is verified by a PAGE side-effect read-back (a
 * mirrored value, a counter, an event log the fixture records) via
 * `readBack*`, never by the tool's own success payload alone. A synthetic DOM
 * click and a trusted native CGEvent click return the SAME shape
 * (`clicked: true`), so only what the page saw distinguishes "the click landed
 * (as the contract says it should)" from "the call returned ok".
 *
 * ## The published contract these tests assert
 *
 * The `computer` tool as `docs/PROTOCOL.md` documents it:
 *   - mouse actions (the click family, `hover`, `scroll`, `left_click_drag`)
 *     are dual-path: trusted CGEvents (`isTrusted: true`, result
 *     `method: "native"`) when Safari is the key window and its front tab is
 *     the target, else synthetic DOM events (`isTrusted: false`, no `method`);
 *   - the click family and `left_click_drag` honour `modifiers`;
 *   - keyboard input (`type`, `key`) is real OS input with `isTrusted: true`;
 *     typing and plain keys reach Safari whether or not it is the active app,
 *     but a command-key chord takes effect only while Safari is the active app;
 *   - `zoom` crops the viewport capture to `region` (CSS pixels), at the
 *     capture's full resolution;
 *   - `screenshot` is exactly the viewport's size in CSS pixels, so a position
 *     read from it is a coordinate as it is; it raises the target tab before
 *     capturing; `tab_activation_lost`
 *     is transient and retried (exhausting the retries fails the test).
 *
 * ## Dual-path parameterization
 *
 * Which mouse path fires depends on whether Safari owns the topmost on-screen
 * window, so every mouse and keyboard case runs under BOTH Safari placements
 * via the harness's `ensureForeground(...)`, which proves the state before the
 * call (frontmost process AND the owner of the topmost window, the product's
 * predicate input: one probe, and a switch only when the probe does not
 * already show the state) and fails the test as a foreground-switch failure
 * when it cannot be established. The cases of each placement are registered
 * together, in a nested `describe` per placement (`perForeground`), so Safari
 * is brought to the front or hidden about once per block rather than once per
 * case:
 *
 *   - Safari frontmost → `method === 'native'`, page events `isTrusted: true`.
 *   - Safari hidden → mouse: no `method`, page events `isTrusted: false`;
 *     keyboard: typing and plain keys still land, trusted (command-key chords
 *     are not run in this state: the contract does not promise them). The
 *     keyboard cases first give #k1 the keyboard focus with a click under
 *     Safari in front, then hide Safari (see `prepareK1`), so each of them
 *     switches the placement twice.
 *
 * Fixtures: `e2e/harness/fixture-server.ts` (`/click` records mouse events with
 * coordinates and modifier flags; `/modkeys` records key events; `/swatch`
 * paints known colours for the capture tests; `/form` records input/change).
 *
 * ## Shared pages
 *
 * The cases on `/form`, `/scroll`, `/click` and `/modkeys` share one loaded
 * page per `describe` (`harness/shared-page.ts`), both foreground variants
 * included: before each case after the first, the page's `__e2eReset()` puts
 * it back as it loaded (counters, event logs, field values, scroll), so every
 * case starts from the state a new load gives and its assertions are the ones
 * it made on a tab of its own. A case that fails leaves the next one a newly
 * loaded tab.
 * Within each of those `describe`s, the cases that need a front app are in a
 * nested `describe` per foreground state; the rest (no foreground needed) are
 * beside them.
 * Kept on their own tab: the screenshot of two tabs and the refused click on a
 * background tab (they need two tabs), `hover` (the native hover must see the
 * pointer ENTER the element, but after a native click on the same page WebKit
 * can still place the pointer over #clickme: the cursor's return is a warp,
 * which sends the page no event; and a synthetic hover there could record a
 * trusted mousemove WebKit sends for that stale position), and the single
 * cases on `/swatch` and `/basic`.
 */

import { readFileSync } from 'node:fs';
import { afterAll, expect } from 'bun:test';
import {
    expectOk,
    expectToolError,
    pollUntil,
    readBackJson,
    readBackNumber,
    readBackString
} from '../harness/assertions';
import {
    describeForeground,
    ensureForeground,
    type SafariPlacement,
    type ForegroundState,
    foregroundState,
    gatedDescribe,
    gatedIt,
    getBaseUrl,
    getClient,
    showSafariIfHidden,
    withTab
} from '../harness/context';
import type { ToolResult } from '../harness/mcp-client';
import { EFFECT_POLL, NEVER_ISSUED_REF, refByElementId, waitForTitle } from '../harness/page';
import { classifySwatch, type DecodedPng, decodePng, hasPngSignature, type SwatchColour } from '../harness/png';
import { type SharedPage, sharedPage } from '../harness/shared-page';

// ─── shared helpers ──────────────────────────────────────────────────────────

/** Promise-based delay — only for the backoff between retries of a retryable error. */
function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

// ─── dual-path harness (native vs synthetic, deterministically) ──────────────

/** The foreground states to exercise, with the discriminator each must yield. */
interface PathCase {
    /** Human label for the test name + breadcrumb. */
    label:        string
    /** Where the harness puts Safari before the tool call. */
    placement:    SafariPlacement
    /** True iff this state is expected to take the trusted native mouse path. */
    expectNative: boolean
}

const PATH_CASES: readonly PathCase[] = [
    { label: 'Safari frontmost (native)',  placement: 'front',  expectNative: true },
    { label: 'Safari hidden (synthetic)',  placement: 'hidden', expectNative: false },
];

/**
 * Register, for each foreground case, the tests `register` declares for it in
 * a nested `describe` named after the case. Bun runs each `describe`
 * contiguously, so all of one foreground's tests run together and the front
 * app changes about once per block, not once per test (each test still proves
 * its foreground first, through `ensureForeground`). A block that hid Safari
 * makes it visible again when it ends, so the tests after it, which need no
 * particular placement, do not run against a hidden Safari.
 */
function perForeground<Case extends { label: string }>(cases: readonly Case[], register: (foregroundCase: Case) => void): void {
    for(const foregroundCase of cases) {
        gatedDescribe(foregroundCase.label, () => {
            register(foregroundCase);
            afterAll(showSafariIfHidden);
        });
    }
}

/** The foreground the harness verified before the last {@link computerUnder} call. */
let lastForeground: ForegroundState | undefined;

/**
 * Assert the mouse-path discriminator matches the foreground state: Safari
 * frontmost (with the test tab in the front window) MUST take the trusted path
 * (`method === 'native'`); Safari hidden MUST fall through to the
 * synthetic path, which sets no `method`. The message carries the foreground
 * the harness verified just before the call.
 */
function expectPathMethod(data: unknown, expectNative: boolean): void {
    const method = (data as { method?: unknown }).method;
    const seen = lastForeground === undefined ? 'not recorded' : describeForeground(lastForeground);
    const why = `path discriminator; the harness verified, just before the call: ${seen}; result ${JSON.stringify(data)}`;
    if(expectNative) {
        expect(method, why).toBe('native');
    } else {
        expect(method, why).toBeUndefined();
    }
}

/**
 * Run one `computer` call with Safari placed as `pathCase.placement` says;
 * return its ok payload.
 * `ensureForeground` proves that foreground right before the call (switching
 * only when its probe does not already show it) and fails the test as a
 * foreground-switch failure when it cannot be established, so a wrong path
 * seen afterwards is the product's (or a change of foreground between the
 * check and the call, which {@link expectPathMethod}'s message shows the
 * verified state for).
 */
async function computerUnder(pathCase: PathCase, args: Record<string, unknown>): Promise<unknown> {
    lastForeground = ensureForeground(pathCase.placement);
    const res = await getClient().callTool('computer', args);
    return expectOk(res);
}

// ─── mouse event field read-back ─────────────────────────────────────────────
// The /click fixture records every mousedown / mouseup / click / dblclick /
// contextmenu / mouseover / mouseenter / mousemove on #clickme in
// `window.__e2eMouse`, and every mousedown / mousemove / mouseup anywhere in
// the page in `window.__e2eDrag`.

/** One mouse event as recorded by the /click fixture. */
interface MouseRecord {
    type:      string
    button:    number
    buttons:   number
    isTrusted: boolean
    clientX:   number
    clientY:   number
    ctrlKey:   boolean
    shiftKey:  boolean
    altKey:    boolean
    metaKey:   boolean
}

/** What a test expects of every recorded event of one `type`. */
interface MouseExpectation {
    type:     string
    button:   number
    /** Omitted when the value is not asserted (see the call site for why). */
    buttons?: number
}

/** The fixture's log names. */
type MouseLog = '__e2eMouse' | '__e2eDrag';

/** The fixture's recorded mouse events, in arrival order. */
function readMouseLog(tabId: number, log: MouseLog = '__e2eMouse'): Promise<MouseRecord[]> {
    return readBackJson<MouseRecord[]>(tabId, `window.${log}`);
}

/** Wait until the log holds at least one event of every type in `types`; return it. */
async function waitForMouseTypes(tabId: number, types: readonly string[], log: MouseLog = '__e2eMouse'): Promise<MouseRecord[]> {
    await pollUntil(async () => {
        const records = await readMouseLog(tabId, log);
        return types.every(type => records.some(rec => rec.type === type));
    }, EFFECT_POLL);
    return readMouseLog(tabId, log);
}

/**
 * Wait until the page has recorded at least one event of every expected type
 * (the listeners fire a tick after the call returns), then assert, for every
 * recorded event of each expected type, `button`, `buttons` (when given) and
 * `isTrusted === native`.
 */
async function expectMouseLog(
    tabId: number,
    native: boolean,
    expectations: readonly MouseExpectation[]
): Promise<void> {
    const log = await waitForMouseTypes(tabId, expectations.map(want => want.type));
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
    const page = sharedPage({ path: '/form?group=form-input', title: 'E2E Form', reset: true });
    formInputTextTest(page);
    formInputCheckboxTest(page);
    formInputSelectTest(page);
    formInputSelectMultipleTest(page);
    formInputInvalidRefTest(page);
});

/** The /form fixture's input/change log ("<id>:<type>", in arrival order). */
function readFormEvents(tabId: number): Promise<string[]> {
    return readBackJson<string[]>(tabId, 'window.__e2eFormEvents');
}

/** Wait until the /form fixture has recorded every event in `want`. */
async function expectFormEvents(tabId: number, want: readonly string[]): Promise<void> {
    await pollUntil(async () => {
        const events = await readFormEvents(tabId);
        return want.every(event => events.includes(event));
    }, EFFECT_POLL);
    expect(await readFormEvents(tabId)).toEqual(expect.arrayContaining([...want]));
}

/** Set a text input's value and read it back off the live element. */
function formInputTextTest(page: SharedPage): void {
    gatedIt('sets a text input value (read back from the element) and fires input + change', async () => {
        await page.run(async (tabId) => {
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
            await expectFormEvents(tabId, ['name:input', 'name:change']);
        });
    });
}

/** Toggle a checkbox via boolean value; read back `.checked` and the change event. */
function formInputCheckboxTest(page: SharedPage): void {
    gatedIt('checks a checkbox (boolean value → .checked) and fires change', async () => {
        await page.run(async (tabId) => {
            const ref = await refByElementId(tabId, 'agree');
            expectOk(await getClient().callTool('form_input', { ref, value: true, tabId }));
            const checked = await readBackString(tabId, 'String(document.getElementById("agree").checked)');
            expect(checked).toBe('true');
            await expectFormEvents(tabId, ['agree:change']);
        });
    });
}

/** Select a single-select option by value; read back `.value` and the change event. */
function formInputSelectTest(page: SharedPage): void {
    gatedIt('selects a <select> option (value → .value) and fires change', async () => {
        await page.run(async (tabId) => {
            const ref = await refByElementId(tabId, 'color');
            expectOk(await getClient().callTool('form_input', { ref, value: 'green', tabId }));
            const value = await readBackString(tabId, 'document.getElementById("color").value');
            expect(value).toBe('green');
            await expectFormEvents(tabId, ['color:change']);
        });
    });
}

/**
 * The Safari-only `string[]` arm: set TWO options on a `<select multiple>` in
 * one call (REPLACE semantics) and read back the selected option values. This
 * is a prime regression target — the array form is reachable only because
 * the served schema (`tests/fixtures/tool-schemas.snapshot.json`) declares it
 * and `handlers.ts` accepts `string[]` at the boundary.
 */
function formInputSelectMultipleTest(page: SharedPage): void {
    gatedIt('selects multiple options on <select multiple> (string[] arm) and fires change', async () => {
        await page.run(async (tabId) => {
            const ref = await refByElementId(tabId, 'colors');
            const res = await getClient().callTool('form_input', {
                ref, value: ['red', 'blue'], tabId,
            });
            expectOk(res);
            // Read the actually-selected option values, in document order.
            const selected = await readBackJson<string[]>(
                tabId,
                'Array.from(document.getElementById("colors").selectedOptions).map(o => o.value)'
            );
            expect(selected).toEqual(['red', 'blue']);
            await expectFormEvents(tabId, ['colors:change']);
        });
    });
}

/**
 * A well-formed ref that was never issued in any tab. `validateRefId` passes
 * (`ref_<digits>`); the number is above the global high-water mark →
 * `ref_unknown`.
 */
function formInputInvalidRefTest(page: SharedPage): void {
    gatedIt('rejects a never-issued ref with ref_unknown', async () => {
        await page.run(async (tabId) => {
            const res = await getClient().callTool('form_input', {
                ref: NEVER_ISSUED_REF, value: 'x', tabId,
            });
            expectToolError(res, 'ref_unknown');
        });
    });
}

// ─── computer: screenshot / zoom (decoded pixels) ────────────────────────────

/** Capture attempts before a persistent `tab_activation_lost` fails the test. */
const CAPTURE_ATTEMPTS = 4;
/** Backoff between capture retries (ms). */
const CAPTURE_BACKOFF_MS = 250;
/** Allowed difference, in image pixels, between a capture's size and the expected size. */
const SIZE_TOLERANCE_PX = 2;
/** Where each axis is sampled (fractions of the image), away from the edges. */
const SAMPLE_FRACTIONS = [0.1, 0.5, 0.9] as const;

/** URL of the /swatch fixture with background `bg` and block `block` (hex, no `#`). */
function swatchUrl(bg: string, block: string): string {
    return `${getBaseUrl()}/swatch?bg=${bg}&block=${block}`;
}

/**
 * Run a `computer` screenshot / zoom, retrying the documented-transient
 * `tab_activation_lost` (docs/PROTOCOL.md N-01) with a short backoff. Any
 * other error fails at once; still `tab_activation_lost` after
 * {@link CAPTURE_ATTEMPTS} attempts FAILS the test.
 */
async function captureOk(args: Record<string, unknown>): Promise<ToolResult> {
    let last: ToolResult | undefined;
    for(let attempt = 1; attempt <= CAPTURE_ATTEMPTS; attempt += 1) {
        const res = await getClient().callTool('computer', args);
        if(!res.isError || res.errorCode !== 'tab_activation_lost') {
            expectOk(res);
            return res;
        }
        last = res;
        await delay(CAPTURE_BACKOFF_MS);
    }
    throw new Error(`computer ${String(args.action)} stayed tab_activation_lost after ${CAPTURE_ATTEMPTS.toString()} attempts: ${last?.text ?? ''}`);
}

/** The result's image block, decoded. Fails when there is no PNG image block. */
function decodeImageBlock(res: ToolResult): DecodedPng {
    if(res.image === undefined) {
        throw new Error(`expected an image block: ${res.text}`);
    }
    expect(res.image.mimeType).toBe('image/png');
    return decodePng(Buffer.from(res.image.base64, 'base64'));
}

/** Assert `png` is exactly `cssWidth` × `cssHeight` pixels: a screenshot has the viewport's size in CSS pixels. */
function expectImageSize(png: DecodedPng, cssWidth: number, cssHeight: number): void {
    expect({ width: png.width, height: png.height }).toEqual({ width: cssWidth, height: cssHeight });
}

/**
 * Assert a zoom crop of a `cssWidth` × `cssHeight` region is at the capture's
 * resolution: some whole-or-fractional scale between 1× and `dpr`× of the
 * region, the same on both axes (within tolerance).
 */
function expectZoomSize(png: DecodedPng, cssWidth: number, cssHeight: number, dpr: number): void {
    const scale = png.width / cssWidth;
    expect(scale, `zoom scale ${scale.toString()} of a ${png.width.toString()}px-wide crop of ${cssWidth.toString()} CSS px`).toBeGreaterThanOrEqual(1 - SIZE_TOLERANCE_PX / cssWidth);
    expect(scale).toBeLessThanOrEqual(dpr + SIZE_TOLERANCE_PX / cssWidth);
    expect(Math.abs(png.height - cssHeight * scale), `height ${png.height.toString()} vs ${(cssHeight * scale).toString()}`).toBeLessThanOrEqual(SIZE_TOLERANCE_PX);
}

/** Assert every sampled pixel of `png` is the /swatch colour `want`. */
function expectSwatchColour(png: DecodedPng, want: SwatchColour): void {
    const mismatches: { x: number, y: number, colour: string }[] = [];
    for(const fx of SAMPLE_FRACTIONS) {
        for(const fy of SAMPLE_FRACTIONS) {
            const x = Math.floor(png.width * fx);
            const y = Math.floor(png.height * fy);
            const colour = classifySwatch(png.pixel(x, y));
            if(colour !== want) {
                mismatches.push({ x, y, colour });
            }
        }
    }
    expect(mismatches).toEqual([]);
}

/** The tab's viewport size (CSS pixels) and devicePixelRatio. */
async function viewportOf(tabId: number): Promise<{ width: number, height: number, dpr: number }> {
    return {
        width:  await readBackNumber(tabId, 'window.innerWidth'),
        height: await readBackNumber(tabId, 'window.innerHeight'),
        dpr:    await readBackNumber(tabId, 'window.devicePixelRatio'),
    };
}

gatedDescribe('computer screenshot / zoom (e2e)', () => {
    computerScreenshotTest();
    computerScreenshotSaveToDiskTest();
    computerZoomTest();
});

/**
 * screenshot → a PNG of the viewport, exactly its size in CSS pixels, of the
 * TARGET tab: two tabs (red, then blue — the blue one, opened last, is the
 * active one) and a screenshot of each must show its own colour.
 */
function computerScreenshotTest(): void {
    gatedIt('screenshot captures the target tab, at the viewport size in CSS pixels', async () => {
        await withTab(async (redTab) => {
            await waitForTitle(redTab, 'E2E Swatch');
            await withTab(async (blueTab) => {
                await waitForTitle(blueTab, 'E2E Swatch');

                const redResult = await captureOk({ action: 'screenshot', tabId: redTab });
                const red = decodeImageBlock(redResult);
                const view = await viewportOf(redTab);
                expectImageSize(red, view.width, view.height);
                expectSwatchColour(red, 'red');
                // An image at the viewport's size carries no `imageScale`:
                // docs/PROTOCOL.md "Image size: `screenshot` and `zoom`".
                expect(expectOk(redResult)).not.toHaveProperty('imageScale');

                const blue = decodeImageBlock(await captureOk({ action: 'screenshot', tabId: blueTab }));
                expectSwatchColour(blue, 'blue');
            }, swatchUrl('0000ff', '0000ff'));
        }, swatchUrl('ff0000', 'ff0000'));
    });
}

/** screenshot with save_to_disk → `path` names an existing PNG of the same capture. */
function computerScreenshotSaveToDiskTest(): void {
    gatedIt('screenshot with save_to_disk returns the path of an existing PNG of the capture', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Swatch');
            const res = await captureOk({ action: 'screenshot', tabId, save_to_disk: true });
            const data = expectOk(res) as { path?: unknown, saveError?: unknown };
            expect(data.saveError).toBeUndefined();
            const path = String(data.path);
            expect(path).toMatch(/\/Caches\/screenshots\/[^/]+\.png$/);
            const bytes = new Uint8Array(readFileSync(path));
            expect(hasPngSignature(bytes)).toBe(true);
            const saved = decodePng(bytes);
            const inline = decodeImageBlock(res);
            expect({ width: saved.width, height: saved.height }).toEqual({ width: inline.width, height: inline.height });
            expectSwatchColour(saved, 'red');
        }, swatchUrl('ff0000', 'ff0000'));
    });
}

/**
 * A position computed from the page (`getBoundingClientRect`, CSS pixels) is
 * a valid coordinate: a screenshot of the page is exactly the viewport's size,
 * and a click at the button's centre lands on the button.
 */
function computerScreenshotCoordinatesTest(page: SharedPage): void {
    gatedIt('a coordinate read from the page in CSS pixels clicks the element, and the screenshot is that coordinate space', async () => {
        await page.run(async (tabId) => {
            const view = await viewportOf(tabId);
            expectImageSize(decodeImageBlock(await captureOk({ action: 'screenshot', tabId })), view.width, view.height);

            const centre = await readBackJson<{ x: number, y: number }>(
                tabId,
                '(() => { const r = document.getElementById("clickme").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()'
            );
            expectOk(await getClient().callTool('computer', { action: 'left_click', coordinate: [centre.x, centre.y], tabId }));
            await pollUntil(
                async () => (await readBackNumber(tabId, 'window.__e2eClicks')) === 1,
                EFFECT_POLL
            );
        });
    });
}

/**
 * zoom → the crop of the requested viewport region, at the capture's full
 * resolution (between 1× and devicePixelRatio× the region): over the
 * fixture's blue block (viewport 200,100 → 300,200) every sampled pixel is
 * blue; over the red background it is red. A crop whose region was not mapped
 * by the capture's real scale would land elsewhere (red) or have the wrong
 * size.
 */
function computerZoomTest(): void {
    gatedIt('zoom returns the crop of the requested region at the capture resolution', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Swatch');
            const view = await viewportOf(tabId);

            const blockRes = await captureOk({ action: 'zoom', region: [200, 100, 300, 200], tabId });
            expect((expectOk(blockRes) as { region?: unknown }).region).toEqual([200, 100, 300, 200]);
            const block = decodeImageBlock(blockRes);
            expectZoomSize(block, 100, 100, view.dpr);
            expectSwatchColour(block, 'blue');

            const background = decodeImageBlock(await captureOk({ action: 'zoom', region: [20, 20, 120, 70], tabId }));
            expectZoomSize(background, 100, 50, view.dpr);
            expectSwatchColour(background, 'red');
        }, swatchUrl('ff0000', '0000ff'));
    });
}

// ─── computer: wait / scroll / scroll_to / hover ─────────────────────────────

gatedDescribe('computer wait (e2e)', () => {
    computerWaitTest();
});

// Each case on tabs of its own (see "Shared pages" at the top of this file),
// grouped by foreground state only so one state's cases run together.
gatedDescribe('computer hover and the viewport guard, on tabs of their own (e2e)', () => {
    perForeground(PATH_CASES, (pathCase) => {
        computerHoverTest(pathCase);
        computerOutsideViewportRefusedTest(pathCase);
    });
});

gatedDescribe('computer scroll/scroll_to on one /scroll page (e2e)', () => {
    const page = sharedPage({ path: '/scroll?group=scroll', title: 'E2E Scroll', reset: true });
    perForeground(PATH_CASES, (pathCase) => {
        computerScrollVerticalTest(page, pathCase);
        computerScrollHorizontalTest(page, pathCase);
    });
    computerScrollToTest(page);
    computerBadRefTest(page);
});

/** Slack over the requested wait allowed for the round trip (ms). */
const WAIT_SLACK_MS = 5000;

/** wait → the call takes at least the requested time (measured here) and reports it. */
function computerWaitTest(): void {
    gatedIt('wait blocks for the requested duration', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            const started = performance.now();
            const res = await getClient().callTool('computer', { action: 'wait', duration: 1, tabId });
            const elapsed = performance.now() - started;
            const data = expectOk(res) as { waitedMs?: unknown };
            expect(data.waitedMs).toBe(1000);
            expect(elapsed).toBeGreaterThanOrEqual(1000);
            expect(elapsed).toBeLessThan(1000 + WAIT_SLACK_MS);
        }, `${getBaseUrl()}/basic`);
    });
}

/** A scroll axis and the page property holding its position. */
type Axis = 'x' | 'y';
const SCROLL_POSITION: Readonly<Record<Axis, string>> = { x: 'window.scrollX', y: 'window.scrollY' };
/** Poll for a settled scroll position (a native wheel scroll may animate). */
const SETTLE_POLL = { timeoutMs: 15_000, intervalMs: 300 } as const;

/**
 * The tab's scroll position on `axis` once it has stopped changing (two equal
 * reads one poll interval apart).
 */
async function settledScroll(tabId: number, axis: Axis): Promise<number> {
    let previous: number | undefined;
    const settled = await pollUntil(async () => {
        const now = await readBackNumber(tabId, SCROLL_POSITION[axis]);
        const stable = now === previous;
        previous = now;
        return stable ? { position: now } : undefined;
    }, SETTLE_POLL);
    if(settled === undefined) {
        throw new Error('settledScroll: unreachable — pollUntil resolves only on a truthy value');
    }
    return settled.position;
}

/** The scroll directions of one axis: forward (down/right) and back (up/left). */
interface AxisCase {
    axis:    Axis
    forward: 'down' | 'right'
    back:    'up' | 'left'
    /** The result field carrying this axis's delta. */
    field:   'scrolledY' | 'scrolledX'
    /** The other axis's delta field, which must be 0. */
    other:   'scrolledX' | 'scrolledY'
}

const VERTICAL: AxisCase = { axis: 'y', forward: 'down', back: 'up', field: 'scrolledY', other: 'scrolledX' };
const HORIZONTAL: AxisCase = { axis: 'x', forward: 'right', back: 'left', field: 'scrolledX', other: 'scrolledY' };

/**
 * One `scroll` call under `pathCase`, anchored at viewport (100, 100) over the
 * 5000×5000 spacer (the native wheel event needs a screen point; the
 * synthetic path uses the same point). Asserts the path discriminator and the
 * reported deltas: the synthetic path reports the offset it applied in the
 * direction asked (DOM convention: down/right positive), the native path
 * reports no distance at all (a wheel event's effect is asynchronous, so none
 * is observed). Returns the settled page position.
 */
async function scrollOnce(
    pathCase: PathCase,
    tabId: number,
    axisCase: AxisCase,
    direction: string,
    amount: number
): Promise<number> {
    const data = await computerUnder(pathCase, {
        action:           'scroll',
        coordinate:       [100, 100],
        scroll_direction: direction,
        scroll_amount:    amount,
        tabId,
    }) as Record<string, unknown>;
    expectPathMethod(data, pathCase.expectNative);
    if(pathCase.expectNative) {
        expect(data.scrolledX).toBeUndefined();
        expect(data.scrolledY).toBeUndefined();
    } else {
        const sign = direction === axisCase.forward ? 1 : -1;
        expect(Math.sign(Number(data[axisCase.field]))).toBe(sign);
        expect(data[axisCase.other]).toBe(0);
    }
    return settledScroll(tabId, axisCase.axis);
}

/**
 * The scroll contract on one axis, under one foreground state, from the
 * origin: scrolling forward moves the page forward, a larger `scroll_amount`
 * moves it farther (from the same start), and scrolling back moves it back.
 */
async function runScrollCase(pathCase: PathCase, axisCase: AxisCase, tabId: number): Promise<void> {
    // The shared page starts each case at the origin (a new load, or its reset).
    expect(await settledScroll(tabId, axisCase.axis)).toBe(0);
    const small = await scrollOnce(pathCase, tabId, axisCase, axisCase.forward, 1);
    expect(small).toBeGreaterThan(0);

    // Back to the origin, so the larger scroll starts where the small one did.
    expect(await readBackString(tabId, 'window.scrollTo(0, 0), "reset"')).toBe('reset');
    expect(await settledScroll(tabId, axisCase.axis)).toBe(0);

    const large = await scrollOnce(pathCase, tabId, axisCase, axisCase.forward, 5);
    expect(large).toBeGreaterThan(small);

    const back = await scrollOnce(pathCase, tabId, axisCase, axisCase.back, 2);
    expect(back).toBeLessThan(large);
}

function computerScrollVerticalTest(page: SharedPage, pathCase: PathCase): void {
    gatedIt(`scroll down/up moves the page vertically, farther for a larger scroll_amount — ${pathCase.label}`, async () => {
        await page.run(tabId => runScrollCase(pathCase, VERTICAL, tabId));
    });
}

function computerScrollHorizontalTest(page: SharedPage, pathCase: PathCase): void {
    gatedIt(`scroll right/left moves the page horizontally, farther for a larger scroll_amount — ${pathCase.label}`, async () => {
        await page.run(tabId => runScrollCase(pathCase, HORIZONTAL, tabId));
    });
}

/** scroll_to(ref) → scrolled:true, and the bottom marker enters the viewport. */
function computerScrollToTest(page: SharedPage): void {
    gatedIt('scroll_to brings a ref into view', async () => {
        await page.run(async (tabId) => {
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
                return top >= 0 && top < inner;
            }, EFFECT_POLL);
        });
    });
}

/** Runs a body with a tab showing the /click page: a shared page's `run`, or {@link newClickTab}. */
type ClickTab = (body: (tabId: number) => Promise<void>) => Promise<void>;

/**
 * A {@link ClickTab} that opens a new tab on /click at `url` (a UNIQUE
 * per-(tool,state) query token avoids identical-URL window collisions in the
 * fast-path predicate) and waits for the page.
 */
function newClickTab(url: string): ClickTab {
    return body => withTab(async (tabId) => {
        await waitForTitle(tabId, 'E2E Click');
        await body(tabId);
    }, url);
}

/** The {@link ClickTab} of a shared /click page. */
function sharedClickTab(page: SharedPage): ClickTab {
    return body => page.run(body);
}

/**
 * Drive one mouse fast-path tool under one foreground state.
 *
 * Gets a tab showing /click from `clickTab`, places Safari as `pathCase.placement` says,
 * issues the tool call, asserts the method discriminator for the state, then
 * runs `verify(tabId, data)` for the success-field + side-effect checks.
 */
async function runMousePathCase(
    clickTab: ClickTab,
    pathCase: PathCase,
    callArgs: (ref: string) => Record<string, unknown>,
    verify: (tabId: number, data: unknown) => Promise<void>
): Promise<void> {
    await clickTab(async (tabId) => {
        const ref = await refByElementId(tabId, 'clickme');
        const data = await computerUnder(pathCase, { ...callArgs(ref), tabId });
        expectPathMethod(data, pathCase.expectNative);
        await verify(tabId, data);
    });
}

/**
 * hover(ref) → hovered:true, and the target saw mouseover / mouseenter /
 * mousemove. Each on a new tab: see "Shared pages" at the top of this file.
 */
function computerHoverTest(pathCase: PathCase): void {
    gatedIt(`hover over a ref fires mouseover/mouseenter/mousemove on it — ${pathCase.label}`, async () => {
        await runMousePathCase(
            newClickTab(`${getBaseUrl()}/click?case=hover-${pathCase.placement}`),
            pathCase,
            ref => ({ action: 'hover', ref }),
            async (tabId, data) => {
                expect((data as { hovered?: unknown }).hovered).toBe(true);
                await expectMouseLog(tabId, pathCase.expectNative, [
                    { type: 'mouseover',  button: 0, buttons: 0 },
                    { type: 'mouseenter', button: 0, buttons: 0 },
                    { type: 'mousemove',  button: 0, buttons: 0 },
                ]);
            }
        );
    });
}

// ─── computer: click family (side-effect proven, BOTH paths) ─────────────────

gatedDescribe('computer click family on one /click page (e2e)', () => {
    const page = sharedPage({ path: '/click?group=click', title: 'E2E Click', reset: true });
    const clickTab = sharedClickTab(page);
    perForeground(PATH_CASES, (pathCase) => {
        computerLeftClickTest(clickTab, pathCase);
        computerDoubleClickTest(clickTab, pathCase);
        computerRightClickTest(clickTab, pathCase);
        computerTripleClickTest(clickTab, pathCase);
        computerModifierTests(clickTab, pathCase);
        computerDragTest(page, pathCase);
    });
    computerDragRefRejectedTest(page);
    computerScreenshotCoordinatesTest(page);
    computerMissingPositionalTest(page);
});

/**
 * left_click(ref) → prove the page counter incremented (load-bearing, true on
 * BOTH paths). Registered once per foreground state.
 */
function computerLeftClickTest(clickTab: ClickTab, pathCase: PathCase): void {
    gatedIt(`left_click increments the page click counter — ${pathCase.label}`, async () => {
        await runMousePathCase(
            clickTab,
            pathCase,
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

/** double_click(ref) → the fixture's dblclick marker rises. Registered once per foreground state. */
function computerDoubleClickTest(clickTab: ClickTab, pathCase: PathCase): void {
    gatedIt(`double_click fires a dblclick on the target — ${pathCase.label}`, async () => {
        await runMousePathCase(
            clickTab,
            pathCase,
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

/** right_click(ref) → the fixture's contextmenu marker rises. Registered once per foreground state. */
function computerRightClickTest(clickTab: ClickTab, pathCase: PathCase): void {
    gatedIt(`right_click fires a contextmenu on the target — ${pathCase.label}`, async () => {
        await runMousePathCase(
            clickTab,
            pathCase,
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

/**
 * triple_click(ref) → three `click` events, so the fixture's click counter
 * reaches 3. Registered once per foreground state.
 */
function computerTripleClickTest(clickTab: ClickTab, pathCase: PathCase): void {
    gatedIt(`triple_click yields three clicks on the counter — ${pathCase.label}`, async () => {
        await runMousePathCase(
            clickTab,
            pathCase,
            ref => ({ action: 'triple_click', ref }),
            async (tabId, data) => {
                expect((data as { clicked?: unknown }).clicked).toBe(true);
                await pollUntil(
                    async () => (await readBackNumber(tabId, 'window.__e2eClicks')) === 3,
                    EFFECT_POLL
                );
                await expectMouseLog(tabId, pathCase.expectNative, [
                    { type: 'click', button: 0, buttons: 0 },
                ]);
            }
        );
    });
}

/** The four modifier flags a MouseEvent carries. */
interface ModifierFlags {
    ctrlKey:  boolean
    shiftKey: boolean
    altKey:   boolean
    metaKey:  boolean
}

/** One `modifiers` case: the call, the log and event types it records, and the flags they must carry. */
interface ModifierCase {
    action:    string
    modifiers: string
    args:      (ref: string) => Record<string, unknown>
    log:       MouseLog
    types:     readonly string[]
    flags:     ModifierFlags
}

/** The drag path the drag tests use, inside the /click fixture's empty #dragpad. */
const DRAG_START = [40, 160] as const;
const DRAG_END = [240, 360] as const;

/**
 * Each mouse action that honours `modifiers` (the click family and
 * `left_click_drag`), with a modifier set that has no side effect on a plain
 * button (no ctrl on a left click: on macOS that is a context-menu click).
 */
const MODIFIER_CASES: readonly ModifierCase[] = [
    {
        action:    'left_click',
        modifiers: 'shift+alt+cmd',
        args:      ref => ({ action: 'left_click', ref, modifiers: 'shift+alt+cmd' }),
        log:       '__e2eMouse',
        types:     ['mousedown', 'mouseup', 'click'],
        flags:     { ctrlKey: false, shiftKey: true, altKey: true, metaKey: true },
    },
    {
        action:    'right_click',
        modifiers: 'ctrl+shift',
        args:      ref => ({ action: 'right_click', ref, modifiers: 'ctrl+shift' }),
        log:       '__e2eMouse',
        types:     ['mousedown', 'mouseup', 'contextmenu'],
        flags:     { ctrlKey: true, shiftKey: true, altKey: false, metaKey: false },
    },
    {
        action:    'double_click',
        modifiers: 'shift',
        args:      ref => ({ action: 'double_click', ref, modifiers: 'shift' }),
        log:       '__e2eMouse',
        types:     ['mousedown', 'mouseup', 'click', 'dblclick'],
        flags:     { ctrlKey: false, shiftKey: true, altKey: false, metaKey: false },
    },
    {
        action:    'triple_click',
        modifiers: 'alt',
        args:      ref => ({ action: 'triple_click', ref, modifiers: 'alt' }),
        log:       '__e2eMouse',
        types:     ['mousedown', 'mouseup', 'click'],
        flags:     { ctrlKey: false, shiftKey: false, altKey: true, metaKey: false },
    },
    {
        action:    'left_click_drag',
        modifiers: 'cmd',
        args:      () => ({ action: 'left_click_drag', start_coordinate: DRAG_START, coordinate: DRAG_END, modifiers: 'cmd' }),
        log:       '__e2eDrag',
        types:     ['mousedown', 'mousemove', 'mouseup'],
        flags:     { ctrlKey: false, shiftKey: false, altKey: false, metaKey: true },
    },
];

/**
 * The part of a drag log from the first mousedown through the last mouseup.
 * The native path warps the cursor to the start point before pressing and
 * restores it after releasing, which records unpressed, unmodified moves
 * outside the drag itself.
 */
function dragSpan(log: readonly MouseRecord[]): MouseRecord[] {
    const firstDown = log.findIndex(rec => rec.type === 'mousedown');
    const lastUp = log.findLastIndex(rec => rec.type === 'mouseup');
    return log.slice(firstDown, lastUp + 1);
}

/**
 * Assert every recorded event of each of `types` carries exactly `flags` and
 * `isTrusted === native` (for the drag, within {@link dragSpan}).
 */
async function expectModifierFlags(
    tabId: number,
    modifierCase: ModifierCase,
    native: boolean
): Promise<void> {
    const all = await waitForMouseTypes(tabId, modifierCase.types, modifierCase.log);
    const log = modifierCase.log === '__e2eDrag' ? dragSpan(all) : all;
    for(const type of modifierCase.types) {
        const records = log.filter(rec => rec.type === type);
        expect(records.length).toBeGreaterThan(0);
        for(const rec of records) {
            const got = { ctrlKey: rec.ctrlKey, shiftKey: rec.shiftKey, altKey: rec.altKey, metaKey: rec.metaKey };
            expect({ type, flags: got, isTrusted: rec.isTrusted }).toEqual({ type, flags: modifierCase.flags, isTrusted: native });
        }
    }
}

/** `modifiers` reach the page on every event of the click family and drag. Registered once per foreground state. */
function computerModifierTests(clickTab: ClickTab, pathCase: PathCase): void {
    for(const modifierCase of MODIFIER_CASES) {
        gatedIt(`${modifierCase.action} with modifiers "${modifierCase.modifiers}" sets the event flags — ${pathCase.label}`, async () => {
            await runMousePathCase(
                clickTab,
                pathCase,
                modifierCase.args,
                async (tabId, data) => {
                    expect((data as { clicked?: unknown }).clicked).toBe(true);
                    await expectModifierFlags(tabId, modifierCase, pathCase.expectNative);
                }
            );
        });
    }
}

/** Max distance, in CSS pixels, between a requested drag point and the recorded event. */
const DRAG_TOLERANCE_PX = 3;

/** Assert a recorded event is at viewport point `at` (within tolerance). */
function expectAt(rec: MouseRecord, at: readonly [number, number]): void {
    expect(Math.abs(rec.clientX - at[0]), `${rec.type} clientX ${rec.clientX.toString()} vs ${at[0].toString()}`).toBeLessThanOrEqual(DRAG_TOLERANCE_PX);
    expect(Math.abs(rec.clientY - at[1]), `${rec.type} clientY ${rec.clientY.toString()} vs ${at[1].toString()}`).toBeLessThanOrEqual(DRAG_TOLERANCE_PX);
}

/**
 * The page saw ONE drag from {@link DRAG_START} to {@link DRAG_END}: one
 * mousedown at the start (button 0, buttons 1), at least one mousemove after
 * it with the button held (buttons 1), and one mouseup at the end (button 0,
 * buttons 0) — every one with `isTrusted === native`.
 */
async function expectDragLog(tabId: number, native: boolean): Promise<void> {
    const log = await waitForMouseTypes(tabId, ['mousedown', 'mouseup'], '__e2eDrag');
    const downs = log.filter(rec => rec.type === 'mousedown');
    const ups = log.filter(rec => rec.type === 'mouseup');
    expect(downs).toHaveLength(1);
    expect(ups).toHaveLength(1);
    const [down] = downs;
    const [up] = ups;
    if(down === undefined || up === undefined) {
        throw new Error('drag log lost its mousedown/mouseup after the length check');
    }
    expectAt(down, DRAG_START);
    expect({ button: down.button, buttons: down.buttons, isTrusted: down.isTrusted }).toEqual({ button: 0, buttons: 1, isTrusted: native });
    expectAt(up, DRAG_END);
    expect({ button: up.button, buttons: up.buttons, isTrusted: up.isTrusted }).toEqual({ button: 0, buttons: 0, isTrusted: native });

    const moves = dragSpan(log).filter(rec => rec.type === 'mousemove');
    expect(moves.length).toBeGreaterThan(0);
    for(const move of moves) {
        expect({ type: move.type, buttons: move.buttons, isTrusted: move.isTrusted }).toEqual({ type: 'mousemove', buttons: 1, isTrusted: native });
    }
}

/**
 * left_click_drag with COORDINATES (start + end): the page records the drag's
 * start, intermediate moves and end. Registered once per foreground state.
 */
function computerDragTest(page: SharedPage, pathCase: PathCase): void {
    gatedIt(`left_click_drag (coordinates) drags from start to end — ${pathCase.label}`, async () => {
        await page.run(async (tabId) => {
            const data = await computerUnder(pathCase, {
                action:           'left_click_drag',
                start_coordinate: DRAG_START,
                coordinate:       DRAG_END,
                tabId,
            }) as { clicked?: unknown };
            expectPathMethod(data, pathCase.expectNative);
            expect(data.clicked).toBe(true);
            await expectDragLog(tabId, pathCase.expectNative);
        });
    });
}

/**
 * Ref-based drag endpoints are explicitly unsupported — the handler rejects a
 * `left_click_drag` carrying only a `ref` with `invalid_params` (it needs
 * `start_coordinate` + `coordinate`). Verifies the documented guard.
 */
function computerDragRefRejectedTest(page: SharedPage): void {
    gatedIt('left_click_drag with a ref is rejected (invalid_params)', async () => {
        await page.run(async (tabId) => {
            const ref = await refByElementId(tabId, 'clickme');
            const res = await getClient().callTool('computer', {
                action: 'left_click_drag', ref, tabId,
            });
            expectToolError(res, 'invalid_params');
        });
    });
}

// ─── computer: keyboard (always trusted OS input) ────────────────────────────

/** One key event as recorded by the /modkeys fixture. */
interface KeyRecord {
    type:      string
    key:       string
    isTrusted: boolean
    target:    string
    ctrlKey:   boolean
    shiftKey:  boolean
    altKey:    boolean
    metaKey:   boolean
}

/**
 * The foreground states the keyboard cases run under. Keyboard has ONE path
 * (trusted OS input, `method: "native"`), so unlike the mouse cases there is no
 * native/synthetic split: the contract says typing and plain keys are trusted
 * and land whether or not Safari is the active app, so both states must
 * deliver them (command-key chords are the exception: Safari frontmost only).
 */
interface KeyboardCase {
    label:     string
    placement: SafariPlacement
}

const KEYBOARD_CASES: readonly KeyboardCase[] = [
    { label: 'Safari frontmost', placement: 'front' },
    { label: 'Safari hidden',    placement: 'hidden' },
];

gatedDescribe('computer keyboard on one /modkeys page (e2e)', () => {
    const page = sharedPage({ path: '/modkeys?group=keyboard', title: 'E2E Mod Keys', reset: true });
    perForeground(KEYBOARD_CASES, (keyCase) => {
        computerTypeTest(page, keyCase);
        computerKeyTabTest(page, keyCase);
        // Safari frontmost only: the contract promises a command-key chord takes effect only while Safari is the active app.
        if(keyCase.placement === 'front') {
            computerKeyChordTest(page, keyCase);
        }
        computerKeyRepeatTest(page, keyCase);
    });
});

/** What the /modkeys page says about keyboard focus, its fields and its key log. */
interface KeyPageState {
    /** `document.activeElement`'s id (its tag name when it has none). */
    activeElement: string
    /** `document.hasFocus()`: false while the page does not have the OS keyboard focus. */
    hasFocus:      boolean
    visibility:    string
    k1:            string
    k2:            string
    /** #k1's [selectionStart, selectionEnd]. */
    selection:     [number | null, number | null]
    keys:          KeyRecord[]
}

const KEY_PAGE_STATE_EXPR = [
    '({',
    'activeElement: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : "",',
    'hasFocus: document.hasFocus(),',
    'visibility: document.visibilityState,',
    'k1: document.getElementById("k1").value,',
    'k2: document.getElementById("k2").value,',
    'selection: [document.getElementById("k1").selectionStart, document.getElementById("k1").selectionEnd],',
    'keys: window.__e2eKeys',
    '})',
].join(' ');

function readKeyPageState(tabId: number): Promise<KeyPageState> {
    return readBackJson<KeyPageState>(tabId, KEY_PAGE_STATE_EXPR);
}

/**
 * What a keyboard case saw before its key call, for its failure message: the
 * page right after a script `focus()` alone, the page after the real click on
 * #k1, the foreground just before the call, and the tool's result.
 */
type KeyDiagnostics = Record<string, unknown>;

/**
 * Put the OS keyboard focus in #k1, holding `value` with the caret at its
 * end, then place Safari as `keyCase.placement` says.
 *
 * A script `focus()` sets `document.activeElement` but need not move the OS
 * keyboard focus into the page (for example when Safari's own UI, such as a
 * new tab's address field, holds it): the page can report #k1 focused while
 * keystrokes go elsewhere. So, as a caller would, the field is CLICKED with
 * Safari frontmost (the trusted native click, which makes the page the
 * window's keyboard target), and the page must then report
 * `document.hasFocus()` and #k1 active, a precondition this asserts with the
 * states in the message. Only then does the hidden case hide Safari: Safari
 * keeps its focused field while hidden.
 *
 * The page state after the script `focus()` alone is recorded (and printed) so
 * a run shows whether it would have given the page the keyboard focus.
 */
async function prepareK1(tabId: number, value: string, keyCase: KeyboardCase): Promise<KeyDiagnostics> {
    await readBackString(tabId, `(document.getElementById("k1").value = ${JSON.stringify(value)}, document.getElementById("k1").focus(), "ok")`);
    const afterScriptFocus = await readKeyPageState(tabId);
    // eslint-disable-next-line no-console -- e2e diagnosis breadcrumb: does a script focus() alone give the page the keyboard?
    console.error(`  ↳ keyboard precondition: after a script focus() of #k1 the page has hasFocus=${String(afterScriptFocus.hasFocus)}, active=${afterScriptFocus.activeElement}`);

    ensureForeground('front');
    const ref = await refByElementId(tabId, 'k1');
    const click = expectOk(await getClient().callTool('computer', { action: 'left_click', ref, tabId })) as { method?: unknown };
    await readBackString(tabId, '(document.getElementById("k1").setSelectionRange(document.getElementById("k1").value.length, document.getElementById("k1").value.length), "ok")');
    const afterClick = await readKeyPageState(tabId);
    const diag: KeyDiagnostics = { afterScriptFocus, click, afterClick };
    expect(
        { clickMethod: click.method, activeElement: afterClick.activeElement, hasFocus: afterClick.hasFocus, k1: afterClick.k1, keys: afterClick.keys },
        `precondition: a native click on #k1 with Safari frontmost gives #k1 the keyboard focus; ${JSON.stringify(diag)}`
    ).toEqual({ clickMethod: 'native', activeElement: 'k1', hasFocus: true, k1: value, keys: [] });

    diag.foregroundBeforeCall = describeForeground(ensureForeground(keyCase.placement));
    return diag;
}

/**
 * Poll until `effect` holds for the page state; return that state. On a
 * timeout, fail with everything needed to tell where the keys went: the
 * diagnostics so far, the page state now (an empty key log means no key event
 * reached the page at all) and the foreground now.
 */
async function awaitKeyEffect(
    tabId: number,
    what: string,
    effect: (state: KeyPageState) => boolean,
    diag: KeyDiagnostics
): Promise<KeyPageState> {
    let last: KeyPageState | undefined;
    try {
        await pollUntil(async () => {
            last = await readKeyPageState(tabId);
            return effect(last);
        }, EFFECT_POLL);
    } catch (err) {
        const keysNote = last?.keys.length === 0
            ? 'NO key event reached the page (the keystrokes went elsewhere or were dropped). '
            : '';
        const details = JSON.stringify({ ...diag, pageAfter: last, foregroundAfter: describeForeground(foregroundState()) });
        throw new Error(
            `${what} did not happen (${err instanceof Error ? err.message : String(err)}). ${keysNote}${details}`,
            { cause: err }
        );
    }
    if(last === undefined) {
        throw new Error('awaitKeyEffect: the poll succeeded without reading the page');
    }
    return last;
}

/** Run one keyboard `computer` call (the foreground is already set); return its ok payload, recorded in `diag`. */
async function keyCall(diag: KeyDiagnostics, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await getClient().callTool('computer', args);
    diag[`result:${String(args.action)}:${String(args.text)}`] = res.isError ? { error: res.errorCode, text: res.text } : res.data;
    return expectOk(res) as Record<string, unknown>;
}

/** Every recorded key event is trusted (real OS input, per the contract). */
function expectAllTrusted(log: readonly KeyRecord[]): void {
    expect(log.length).toBeGreaterThan(0);
    expect(log.filter(rec => !rec.isTrusted)).toEqual([]);
}

/** The keydown keys the page recorded, in order. */
function keydownKeys(log: readonly KeyRecord[]): string[] {
    return log.filter(rec => rec.type === 'keydown').map(rec => rec.key);
}

/** type → the text lands in the focused field, one trusted keydown/keypress per character. */
function computerTypeTest(keysPage: SharedPage, keyCase: KeyboardCase): void {
    gatedIt(`type enters text into the focused field as trusted keystrokes — ${keyCase.label}`, async () => {
        await keysPage.run(async (tabId) => {
            const diag = await prepareK1(tabId, '', keyCase);
            const data = await keyCall(diag, { action: 'type', text: 'hello', tabId });
            expect({ typed: data.typed, method: data.method }).toEqual({ typed: true, method: 'native' });
            const page = await awaitKeyEffect(tabId, '#k1 reading "hello"', state => state.k1 === 'hello', diag);
            expectAllTrusted(page.keys);
            expect(keydownKeys(page.keys)).toEqual(['h', 'e', 'l', 'l', 'o']);
            expect(page.keys.filter(rec => rec.type === 'keypress').map(rec => rec.key)).toEqual(['h', 'e', 'l', 'l', 'o']);
            expect(page.keys.filter(rec => rec.target !== 'k1')).toEqual([]);
        });
    });
}

/** key "Tab" → a trusted Tab keydown in #k1 and focus moves to #k2. */
function computerKeyTabTest(keysPage: SharedPage, keyCase: KeyboardCase): void {
    gatedIt(`key Tab moves focus to the next field — ${keyCase.label}`, async () => {
        await keysPage.run(async (tabId) => {
            const diag = await prepareK1(tabId, '', keyCase);
            const data = await keyCall(diag, { action: 'key', text: 'Tab', tabId });
            expect({ pressed: data.pressed, repeat: data.repeat }).toEqual({ pressed: 'Tab', repeat: 1 });
            const page = await awaitKeyEffect(tabId, 'focus moving to #k2', state => state.activeElement === 'k2', diag);
            expectAllTrusted(page.keys);
            expect(page.keys.filter(rec => rec.type === 'keydown').map(rec => [rec.key, rec.target])).toEqual([['Tab', 'k1']]);
        });
    });
}

/**
 * key "cmd+a" → a trusted keydown of "a" with `metaKey: true`, which selects
 * the field's text: typing then REPLACES it. Registered for Safari frontmost
 * only (see the registration).
 */
function computerKeyChordTest(keysPage: SharedPage, keyCase: KeyboardCase): void {
    gatedIt(`key cmd+a sends a meta chord that selects all — ${keyCase.label}`, async () => {
        await keysPage.run(async (tabId) => {
            const diag = await prepareK1(tabId, 'abcdef', keyCase);
            const data = await keyCall(diag, { action: 'key', text: 'cmd+a', tabId });
            expect(data.pressed).toBe('cmd+a');
            const page = await awaitKeyEffect(
                tabId,
                'all 6 characters of #k1 selected',
                state => state.selection[0] === 0 && state.selection[1] === 6,
                diag
            );
            expectAllTrusted(page.keys);
            const chord = page.keys.filter(rec => rec.type === 'keydown' && rec.key.toLowerCase() === 'a');
            expect(chord.map(rec => ({ metaKey: rec.metaKey, ctrlKey: rec.ctrlKey, altKey: rec.altKey, shiftKey: rec.shiftKey }))).toEqual([
                { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
            ]);

            await keyCall(diag, { action: 'type', text: 'Z', tabId });
            await awaitKeyEffect(tabId, 'the selection replaced by "Z"', state => state.k1 === 'Z', diag);
        });
    });
}

/** key with `repeat: 3` → the key is pressed three times (three Backspaces delete three characters). */
function computerKeyRepeatTest(keysPage: SharedPage, keyCase: KeyboardCase): void {
    gatedIt(`key with repeat presses the key that many times — ${keyCase.label}`, async () => {
        await keysPage.run(async (tabId) => {
            const diag = await prepareK1(tabId, 'abcdef', keyCase);
            const data = await keyCall(diag, { action: 'key', text: 'Backspace', repeat: 3, tabId });
            expect({ pressed: data.pressed, repeat: data.repeat }).toEqual({ pressed: 'Backspace', repeat: 3 });
            const page = await awaitKeyEffect(tabId, '#k1 reading "abc"', state => state.k1 === 'abc', diag);
            expectAllTrusted(page.keys);
            expect(keydownKeys(page.keys)).toEqual(['Backspace', 'Backspace', 'Backspace']);
        });
    });
}

// ─── computer: parameter-validation negatives ────────────────────────────────

/**
 * left_click at a coordinate above the viewport of a BACKGROUND tab →
 * `invalid_params` naming the viewport, and the refused call changes nothing
 * (`docs/PROTOCOL.md` "`computer` coordinates and the viewport guard"): the
 * window's selected tab stays the one opened last, and the page saw no click.
 * Registered once per foreground state, so the native path's resolve hop is
 * covered.
 */
function computerOutsideViewportRefusedTest(pathCase: PathCase): void {
    gatedIt(`a left_click outside the viewport is refused and switches no tab — ${pathCase.label}`, async () => {
        await withTab(
            async backTab => withTab(async frontTab => expectOutsideViewportRefused(pathCase, backTab, frontTab), `${getBaseUrl()}/basic`),
            `${getBaseUrl()}/click?case=outside-${pathCase.placement}`
        );
    });
}

/** Under `pathCase`, a left_click above the viewport of `backTab` is refused and leaves `frontTab` selected. */
async function expectOutsideViewportRefused(pathCase: PathCase, backTab: number, frontTab: number): Promise<void> {
    await waitForTitle(backTab, 'E2E Click');
    await waitForTitle(frontTab, 'E2E Basic Page');
    lastForeground = ensureForeground(pathCase.placement);
    const res = await getClient().callTool('computer', { action: 'left_click', coordinate: [10, -5], tabId: backTab });
    const data = expectToolError(res, 'invalid_params') as { coordinate?: unknown, viewport?: unknown };
    expect(res.text).toContain('computer.left_click: coordinate (10, -5) is outside the viewport');
    expect(data.coordinate).toEqual([10, -5]);
    expect(data.viewport).toBeDefined();

    const context = expectOk(await getClient().callTool('tabs_context', {})) as { tabs: { tabId: number, active: boolean }[] };
    expect(context.tabs.find(t => t.tabId === backTab)?.active).toBe(false);
    expect(context.tabs.find(t => t.tabId === frontTab)?.active).toBe(true);
    expect(await readBackNumber(backTab, 'window.__e2eClicks')).toBe(0);
}

/**
 * left_click with neither ref nor coordinate → `invalid_params`. This is a
 * dispatcher/handler param fault returned as a tool-level error envelope (NOT a
 * thrown SDK exception), so we assert via `errorCode`.
 */
function computerMissingPositionalTest(page: SharedPage): void {
    gatedIt('left_click without ref or coordinate is invalid_params', async () => {
        await page.run(async (tabId) => {
            const res = await getClient().callTool('computer', { action: 'left_click', tabId });
            expectToolError(res, 'invalid_params');
        });
    });
}

/**
 * scroll_to with a well-formed ref never issued in any tab → `ref_unknown`.
 */
function computerBadRefTest(page: SharedPage): void {
    gatedIt('scroll_to with a never-issued ref is ref_unknown', async () => {
        await page.run(async (tabId) => {
            const res = await getClient().callTool('computer', {
                action: 'scroll_to', ref: NEVER_ISSUED_REF, tabId,
            });
            expectToolError(res, 'ref_unknown');
        });
    });
}
