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
 */
export async function captureTabScreenshot(
    browser: CaptureBrowserApi,
    tabId: number
): Promise<ScreenshotResult> {
    // eslint-disable-next-line no-console -- temporary screenshot-hang diagnostic
    console.log('[SCREENSHOT-TRACE]', Date.now(), 'captureTabScreenshot.enter', { tabId });
    let windowId: number | undefined;
    try {
        // eslint-disable-next-line no-console -- temporary screenshot-hang diagnostic
        console.log('[SCREENSHOT-TRACE]', Date.now(), 'captureTabScreenshot.before-tabs.get', { tabId });
        const tab = await browser.tabs.get(tabId);
        windowId = tab.windowId;
        // eslint-disable-next-line no-console -- temporary screenshot-hang diagnostic
        console.log('[SCREENSHOT-TRACE]', Date.now(), 'captureTabScreenshot.after-tabs.get', { tabId, windowId });
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(`screenshot: tab ${tabId.toString()} not found`, { tabId });
        }
        throw err;
    }
    // eslint-disable-next-line no-console -- temporary screenshot-hang diagnostic
    console.log('[SCREENSHOT-TRACE]', Date.now(), 'captureTabScreenshot.before-captureVisibleTab', { tabId, windowId });
    const dataUrl = await browser.tabs.captureVisibleTab(windowId, { format: 'png' });
    // eslint-disable-next-line no-console -- temporary screenshot-hang diagnostic
    console.log('[SCREENSHOT-TRACE]', Date.now(), 'captureTabScreenshot.after-captureVisibleTab', { tabId, dataUrlLen: dataUrl.length });
    return {
        imageId: allocateImageId(),
        format:  'png',
        dataUrl,
    };
}
