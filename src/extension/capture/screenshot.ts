/**
 * Screenshot primitive — wraps `browser.tabs.captureVisibleTab`.
 *
 * Used by:
 *   - `computer { action: 'screenshot' }` — single capture, returned as a data
 *     URL with an opaque imageId for later reference.
 *   - `gif_creator` — periodic captures while recording.
 *
 * The capture is **viewport-only** (Safari's WebExtension API exposes no
 * "fullpage" mode), and the resulting PNG is the device-pixel snapshot of the
 * active tab in the given window. We deliberately don't crop or rescale at
 * this layer — callers do that.
 *
 * ## ImageId allocation
 *
 * `imageId` is an opaque token like `img_<base36 timestamp>_<seq>` that
 * identifies a captured image across calls. P11 will store the underlying
 * bytes on disk so that `upload_image` (which receives an `imageId`) can re-
 * read them. For v1 the id is purely informational — the caller already has
 * the data URL in hand.
 */

import { TabNotFoundError } from '../../errors';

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
        get: (tabId: number) => Promise<{ windowId?: number }>
    }
}

/** Runtime shape for `browser.tabs.update(tabId, {active: true})`. */
type TabsUpdateFn = (tabId: number, props: { active?: boolean }) => Promise<unknown>;

/** Runtime shape for `browser.windows.update(windowId, {focused: true})`. */
type WindowsUpdateFn = (windowId: number, props: { focused?: boolean }) => Promise<unknown>;

function findTabsUpdateForActivate(browser: CaptureBrowserApi): TabsUpdateFn | undefined {
    // boundary cast: CaptureBrowserApi only declares the minimum static shape; tabs.update exists at runtime in the Safari polyfill but is intentionally omitted from the static interface so test browsers with `{url}`-shaped updates (the contract browser) don't have to widen
    const t = (browser as unknown as { tabs?: { update?: unknown } }).tabs;
    if(t && typeof t.update === 'function') {
        return t.update as TabsUpdateFn;
    }
    return undefined;
}

function findWindowsUpdate(browser: CaptureBrowserApi): WindowsUpdateFn | undefined {
    // boundary cast: same reasoning as findTabsUpdateForActivate — minimum declared surface; runtime probe for the optional capability
    const w = (browser as unknown as { windows?: { update?: unknown } }).windows;
    if(w && typeof w.update === 'function') {
        return w.update as WindowsUpdateFn;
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
 * Capture the visible viewport of `tabId` as a PNG data URL.
 *
 * Resolves the tab's `windowId` first via `tabs.get` so the capture is scoped
 * to the right window even when the tab isn't currently focused.
 *
 * ## H-01: pre-capture tab activation (Chrome-parity)
 *
 * Before calling `captureVisibleTab` we:
 *   1. `browser.tabs.update(tabId, {active: true})` — raise the requested tab
 *      to the front of its window. Without this step, `captureVisibleTab`
 *      captures whichever tab happens to be active in the resolved window,
 *      which is rarely what the model intends when it passes a `tabId`.
 *   2. `browser.windows.update(windowId, {focused: true})` — raise the
 *      window itself so the captured tab is actually the visible one
 *      (when Safari has multiple windows, only the focused one's active
 *      tab is rendered).
 *
 * This **deliberately** differs from the mouse-path passive stance
 * documented in `CLAUDE.md` ("Mouse fast-path is passively gated — do not
 * add activation"). Activation here mirrors the upstream
 * `mcp__claude-in-chrome__*` connector, where every tool taking `tabId`
 * implicitly activates that tab (per Anthropic GitHub issue #39707). The
 * screenshot path is the ONLY place we activate; clicks / hovers / scrolls
 * stay passive.
 *
 * Activation failures are non-fatal — we log nothing (no logger in this
 * module) and proceed with capture. The worst case is the wrong tab gets
 * captured, which is no worse than the pre-fix behaviour.
 */
export async function captureTabScreenshot(
    browser: CaptureBrowserApi,
    tabId: number
): Promise<ScreenshotResult> {
    let windowId: number | undefined;
    try {
        const tab = await browser.tabs.get(tabId);
        windowId = tab.windowId;
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(`screenshot: tab ${tabId.toString()} not found`, { tabId });
        }
        throw err;
    }

    // H-01: pre-capture activation. See docstring above for the rationale.
    // Both calls are best-effort: a failure here doesn't block the capture.
    // The `tabs.update`/`windows.update` shapes are intentionally NOT declared
    // on the static `CaptureBrowserApi` interface (so the contract browser's
    // `{url}`-shaped tabs.update can coexist); we probe at runtime instead.
    const tabsUpdate = findTabsUpdateForActivate(browser);
    if(tabsUpdate !== undefined) {
        try {
            await tabsUpdate(tabId, { active: true });
        } catch (err) {
            // A `no tab with id` error here means the tab was closed between
            // the `tabs.get` probe above and this update — fall through to
            // the typed error path so the model sees a clean tab_not_found.
            if(err instanceof Error && /no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`screenshot: tab ${tabId.toString()} not found`, { tabId });
            }
            // Other failures (Safari not focused, sandbox quirks) are
            // non-fatal — capture continues with whatever tab is currently
            // active in the target window.
        }
    }
    if(windowId !== undefined) {
        const windowsUpdate = findWindowsUpdate(browser);
        if(windowsUpdate !== undefined) {
            try {
                await windowsUpdate(windowId, { focused: true });
            } catch {
                // Non-fatal — see comment above.
            }
        }
    }

    const dataUrl = await browser.tabs.captureVisibleTab(windowId, { format: 'png' });
    return {
        imageId: allocateImageId(),
        format:  'png',
        dataUrl,
    };
}
