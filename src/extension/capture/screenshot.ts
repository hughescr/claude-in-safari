/**
 * Screenshot primitive — wraps `browser.tabs.captureVisibleTab`.
 *
 * Used by `computer { action: 'screenshot' }` — single capture, returned as a
 * data URL with an `imageId`. Also home of {@link readTabViewportSize}, which
 * `computer` compares each capture against, and `gif_creator` (whose frames
 * take their own captures) reads for the first capture of a recording and
 * whenever a capture's pixel size changes.
 *
 * The capture is **viewport-only** (Safari's WebExtension API exposes no
 * "fullpage" mode), and the resulting PNG is the device-pixel snapshot of the
 * active tab in the given window. We deliberately don't crop or rescale at
 * this layer — callers do that.
 *
 * `imageId` is an opaque token like `img_<base36 timestamp>_<seq>`, unique per
 * capture; the app names a saved screenshot file after it
 * (`ToolDispatcher.saveScreenshotToDisk`).
 */

import { TabActivationLostError } from '../../errors';
import { type ExecuteScriptBrowserApi, callExecuteScript, requireTab } from '../../shared';
import { viewportSizeInjected } from './injected-coordinates';
import type { PixelSize } from './screenshot-scale';

/**
 * Slice of `browser.tabs` the screenshot primitive uses. Mirrors the
 * polyfill's `captureVisibleTab` shape: when `windowId` is omitted the
 * current focused window is captured.
 *
 * The interface stays minimal so the contract-test browser (which uses
 * `tabs.update({url})`-shaped overloads for navigation) doesn't have to widen
 * to a shared superset. The H-01 pre-capture activation (`tabs.update({active:
 * true})` + `windows.update({focused: true})`) probes those methods at runtime
 * via `findTabsUpdateForActivate` and `findWindowsUpdate`; either being absent
 * is a non-fatal fall-through to plain capture.
 */
export interface CaptureBrowserApi {
    tabs: {
        captureVisibleTab: (
            windowId: number | undefined,
            options: { format?: 'png' | 'jpeg', quality?: number }
        ) => Promise<string>
        /** `active`: whether the tab is the active tab of its window (`gif_creator` frame check). */
        get: (tabId: number) => Promise<{ windowId?: number, active?: boolean } | null | undefined>
    }
}

/**
 * The viewport size of `tabId` (`innerWidth` × `innerHeight`, CSS pixels),
 * the space every coordinate is in, to compare a capture against
 * (`screenshot-scale.ts`). `tool` names the caller in a script error.
 *
 * Read in the ISOLATED world: a page script cannot overwrite `innerWidth`
 * there, and it is available on pages whose own world is locked down.
 *
 * Best-effort: ANY failure (injection error, a reading that is not a size)
 * resolves to `undefined` rather than throwing; the caller then uses the
 * capture as it is.
 */
export async function readTabViewportSize(
    browser: ExecuteScriptBrowserApi,
    tabId: number,
    tool: string
): Promise<PixelSize | undefined> {
    try {
        const frames = await callExecuteScript({ browser }, tabId, viewportSizeInjected, [], 'ISOLATED', tool);
        return frames[0]?.result?.viewport;
    } catch{
        // Best-effort — no viewport size means the capture is used as it is.
        return undefined;
    }
}

/** Runtime shape for `browser.tabs.update(tabId, {active: true})`. */
type TabsUpdateFn = (tabId: number, props: { active?: boolean }) => Promise<unknown>;

/** Runtime shape for `browser.windows.update(windowId, {focused: true})`. */
type WindowsUpdateFn = (windowId: number, props: { focused?: boolean }) => Promise<unknown>;

/** Runtime shape for `browser.tabs.query({active:true, windowId})`. */
type TabsQueryFn = (
    info: { active?: boolean, windowId?: number }
) => Promise<{ id?: number }[]>;

function findTabsUpdateForActivate(browser: CaptureBrowserApi): TabsUpdateFn | undefined {
    // boundary cast: CaptureBrowserApi only declares the minimum static shape; tabs.update exists at runtime in the Safari polyfill but is intentionally omitted from the static interface so test browsers with `{url}`-shaped updates (the contract browser) don't have to widen
    const t = (browser as unknown as { tabs?: { update?: unknown } }).tabs;
    if(t && typeof t.update === 'function') {
        return t.update.bind(t) as TabsUpdateFn;
    }
    return undefined;
}

function findWindowsUpdate(browser: CaptureBrowserApi): WindowsUpdateFn | undefined {
    // boundary cast: same reasoning as findTabsUpdateForActivate — minimum declared surface; runtime probe for the optional capability
    const w = (browser as unknown as { windows?: { update?: unknown } }).windows;
    if(w && typeof w.update === 'function') {
        return w.update.bind(w) as WindowsUpdateFn;
    }
    return undefined;
}

function findTabsQuery(browser: CaptureBrowserApi): TabsQueryFn | undefined {
    // tabs.query is intentionally omitted from CaptureBrowserApi for the same
    // reasons tabs.update is — keep the contract-browser surface minimal. The
    // N-01 verify-and-retry loop probes for it at runtime; absence is a
    // non-fatal fall-through to "no verification" (back to H-01 behaviour).
    // boundary cast: tabs.query exists at runtime in the Safari polyfill but is not on the typed CaptureBrowserApi surface.
    const t = (browser as unknown as { tabs?: { query?: unknown } }).tabs;
    if(t && typeof t.query === 'function') {
        return t.query.bind(t) as TabsQueryFn;
    }
    return undefined;
}

let nextImageSeq = 1;

function allocateImageId(): string {
    const id = `img_${Date.now().toString(36)}_${nextImageSeq.toString(36)}`;
    nextImageSeq += 1;
    return id;
}

interface ScreenshotResult {
    imageId: string
    format:  'png'
    dataUrl: string
}

/**
 * Maximum number of activate+verify cycles before we give up and raise
 * `TabActivationLostError`. Tuned to balance recovery from a transient race
 * against not delaying a real "tab is gone" failure too long.
 */
const ACTIVATE_VERIFY_MAX_ATTEMPTS = 3;

/**
 * Backoff between activate+verify attempts (ms). Just enough to let a
 * sibling agent's `tabs.update` complete and (in many cases) for the user or
 * another tool to release foreground.
 */
const ACTIVATE_VERIFY_BACKOFF_MS = 50;

/**
 * One activate→verify→capture cycle.
 *
 * Returns a `ScreenshotResult` on success, or `null` when the verify found the
 * wrong tab active (caller should backoff and retry). Throws `TabActivationLostError`
 * when capture succeeds but the `captureVisibleTab` call itself reports the
 * activeTab permission was revoked (sibling agent stole foreground between
 * verify and capture).
 */
async function tryActivateVerifyCapture(
    tabsUpdate:    TabsUpdateFn | undefined,
    windowsUpdate: WindowsUpdateFn | undefined,
    tabsQuery:     TabsQueryFn,
    browser:       CaptureBrowserApi,
    tabId:         number,
    windowId:      number | undefined,
    lastActiveTabIdOut: { value?: number }
): Promise<ScreenshotResult | null> {
    await tryActivate(browser, tabsUpdate, windowsUpdate, tabId, windowId);
    const verified = await verifyActive(tabsQuery, windowId, tabId);
    lastActiveTabIdOut.value = verified.activeTabId;
    if(!verified.matches) {
        return null; // mismatch → caller retries
    }
    try {
        const dataUrl = await browser.tabs.captureVisibleTab(windowId, { format: 'png' });
        return {
            imageId: allocateImageId(),
            format:  'png',
            dataUrl,
        };
    } catch (err) {
        if(isActiveTabPermissionError(err)) {
            throw new TabActivationLostError(
                'Could not maintain target tab as active long enough to capture. '
                + 'A sibling agent or user may be contending for foreground. Retry.',
                { requestedTabId: tabId, actuallyActiveTabId: lastActiveTabIdOut.value }
            );
        }
        throw err;
    }
}

/**
 * Heuristic: detect Safari's `captureVisibleTab` activeTab-permission error.
 * Matches the verbatim error text reported in the N-01 E2E re-run:
 *
 *   "Invalid call to tabs.captureVisibleTab(). Either the 'activeTab'
 *    permission or granted host permissions for the current website are
 *    required."
 *
 * Used as a defense-in-depth signal: if our verify-and-retry loop just
 * reported success but `captureVisibleTab` then fails with this error, a
 * sibling agent stole foreground between the verify and the capture — same
 * root cause as the verify-mismatch path, surface it the same way.
 */
function isActiveTabPermissionError(err: unknown): boolean {
    if(!(err instanceof Error)) {
        return false;
    }
    // ast-grep-ignore: no-error-message-matching -- Safari's captureVisibleTab rejects with a plain Error whose text is the only signal; a miss only costs the retry
    return /activeTab.*permission|tabs\.captureVisibleTab/i.test(err.message);
}

/**
 * Capture the visible viewport of `tabId` as a PNG data URL.
 *
 * Resolves the tab's `windowId` first via `tabs.get` so the capture is scoped
 * to the right window even when the tab isn't currently focused.
 *
 * ## H-01 + N-01: pre-capture tab activation with verify-and-retry
 *
 * Before calling `captureVisibleTab` we, in a loop of up to
 * {@link ACTIVATE_VERIFY_MAX_ATTEMPTS} attempts:
 *   1. `browser.tabs.update(tabId, {active: true})` — raise the requested tab
 *      to the front of its window.
 *   2. `browser.windows.update(windowId, {focused: true})` — raise the
 *      window itself so the captured tab is actually the visible one.
 *   3. `browser.tabs.query({active: true, windowId})` — **verify** the active
 *      tab in the resolved window is the one we asked for. If a sibling
 *      agent's `tabs.update` won the race between (1) and this check, the
 *      returned `id` will be different.
 *
 * On verify mismatch we sleep {@link ACTIVATE_VERIFY_BACKOFF_MS} ms and try
 * again. If we exhaust attempts we raise {@link TabActivationLostError} —
 * the canonical envelope shape `{code, message, data: {requestedTabId,
 * actuallyActiveTabId}}`.
 *
 * The original H-01 fix worked under single-agent conditions but races under
 * multi-agent contention: between the activation completing and the capture
 * firing, a sibling agent's own `tabs.update` could activate THEIR tab, so we
 * would `captureVisibleTab` the wrong tab. The E2E re-run (B1-BA) saw this
 * fail with the explicit:
 *   "Invalid call to tabs.captureVisibleTab(). Either the 'activeTab'
 *    permission or granted host permissions for the current website are
 *    required."
 * proving the activation didn't propagate before captureVisibleTab fired.
 *
 * This **deliberately** differs from the mouse-path passive stance
 * documented in `CLAUDE.md` ("Mouse fast-path is passively gated — do not
 * add activation"). Activation here mirrors the upstream
 * `mcp__claude-in-chrome__*` connector, where every tool taking `tabId`
 * implicitly activates that tab (per Anthropic GitHub issue #39707). The
 * screenshot path is the ONLY place we activate; clicks / hovers / scrolls
 * stay passive.
 *
 * Activation calls (the inner `tabs.update` / `windows.update`) are still
 * best-effort within each attempt — a sandbox-quirk failure on one of them
 * doesn't short-circuit the verify; we let the verify decide whether the
 * loop made progress. The ONLY hard failure is `tabs.get` (then mapped to
 * `TabNotFoundError`) and the post-retry verify-mismatch (raising
 * `TabActivationLostError`).
 *
 * If `tabs.query` is unavailable on the runtime (minimal test browser, older
 * polyfill), the verify step is skipped and we fall back to H-01 behaviour
 * — a best-effort single-shot activation.
 */
export async function captureTabScreenshot(
    browser: CaptureBrowserApi,
    tabId: number,
    options: CaptureOptions = {}
): Promise<ScreenshotResult> {
    const { windowId } = await requireTab(browser.tabs, 'screenshot', tabId);

    const tabsUpdate = findTabsUpdateForActivate(browser);
    const windowsUpdate = findWindowsUpdate(browser);
    const tabsQuery = findTabsQuery(browser);

    // Best-effort activation. When tabs.query (and therefore a real verify)
    // isn't available, this is the only chance we get; perform it once and
    // fall through to capture — that's the original H-01 behaviour.
    if(tabsQuery === undefined) {
        await tryActivate(browser, tabsUpdate, windowsUpdate, tabId, windowId);
        const dataUrl = await browser.tabs.captureVisibleTab(windowId, { format: 'png' });
        return {
            imageId: allocateImageId(),
            format:  'png',
            dataUrl,
        };
    }

    // N-01 verify-and-retry loop. Drives at least one activation attempt;
    // on each mismatch we backoff briefly (letting a contending agent's
    // tabs.update settle) and retry. After ACTIVATE_VERIFY_MAX_ATTEMPTS
    // mismatches we raise TabActivationLostError.
    const lastActiveTabIdOut: { value?: number } = {};
    const sleepFn = options.sleep ?? defaultSleep;
    for(let attempt = 1; attempt <= ACTIVATE_VERIFY_MAX_ATTEMPTS; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop -- activate→verify→capture cycle must be sequential; retry on mismatch
        const result = await tryActivateVerifyCapture(
            tabsUpdate, windowsUpdate, tabsQuery, browser, tabId, windowId, lastActiveTabIdOut
        );
        if(result !== null) {
            return result;
        }
        // Mismatch — backoff before the next activate+verify cycle, unless
        // this was the final attempt (no need to sleep on the way out).
        if(attempt < ACTIVATE_VERIFY_MAX_ATTEMPTS) {
            // eslint-disable-next-line no-await-in-loop -- backoff sleep between retry attempts is intentionally sequential
            await sleepFn(ACTIVATE_VERIFY_BACKOFF_MS);
        }
    }

    throw new TabActivationLostError(
        'Could not maintain target tab as active long enough to capture. '
        + 'A sibling agent or user may be contending for foreground. Retry.',
        { requestedTabId: tabId, actuallyActiveTabId: lastActiveTabIdOut.value }
    );
}

/**
 * Test seam — lets unit tests inject a deterministic sleep so the retry
 * backoff doesn't introduce real wall-clock delay. Not used in production
 * (we always fall through to `defaultSleep`).
 */
interface CaptureOptions {
    sleep?: (ms: number) => Promise<void>
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * One round of best-effort activation. Failures here don't short-circuit the
 * verify-and-retry loop — they're observable through the next verify (which
 * either sees the right tab active or doesn't). A `tabs.update` rejection is
 * the one exception when the tab is gone — it vanished between the first
 * `tabs.get` probe and this call, found by probing again — and we surface a
 * clean `TabNotFoundError`.
 */
async function tryActivate(
    browser: CaptureBrowserApi,
    tabsUpdate: TabsUpdateFn | undefined,
    windowsUpdate: WindowsUpdateFn | undefined,
    tabId: number,
    windowId: number | undefined
): Promise<void> {
    if(tabsUpdate !== undefined) {
        try {
            await tabsUpdate(tabId, { active: true });
        } catch{
            // A vanished tab is a TabNotFoundError; any other failure
            // (Safari not focused, sandbox quirks) is non-fatal — let the
            // verify step decide whether the activation propagated.
            await requireTab(browser.tabs, 'screenshot', tabId);
        }
    }
    if(windowId !== undefined && windowsUpdate !== undefined) {
        try {
            await windowsUpdate(windowId, { focused: true });
        } catch{
            // Non-fatal — see comment above.
        }
    }
}

interface VerifyResult {
    matches:      boolean
    activeTabId?: number
}

/**
 * Query the active tab in `windowId` and compare against `expectedTabId`.
 * Returns the queried `activeTabId` so the caller can carry it into the
 * `TabActivationLostError` envelope. A query failure is reported as
 * `{matches: false}` with `activeTabId: undefined` — same shape as a
 * mismatch — so the loop will keep retrying rather than silently capturing.
 */
async function verifyActive(
    tabsQuery: TabsQueryFn,
    windowId: number | undefined,
    expectedTabId: number
): Promise<VerifyResult> {
    if(windowId === undefined) {
        // Without a windowId we can't scope the query — fall through to
        // "matches" so the loop doesn't deadlock. This is rare: tabs.get
        // would have to have returned a tab without a windowId.
        return { matches: true };
    }
    try {
        const matches = await tabsQuery({ active: true, windowId });
        if(!Array.isArray(matches) || matches.length === 0) {
            return { matches: false };
        }
        const top = matches[0];
        if(top === undefined) {
            return { matches: false };
        }
        const activeTabId = typeof top.id === 'number' ? top.id : undefined;
        return {
            matches: activeTabId === expectedTabId,
            ...(activeTabId === undefined ? {} : { activeTabId }),
        };
    } catch{
        // Query failure → treat as a verify miss; the loop will retry.
        return { matches: false };
    }
}
