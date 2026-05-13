/**
 * `resize_window` tool handler.
 *
 * **Production routing:** `resize_window` is intercepted by the Swift
 * `ToolDispatcher` and served via `WindowControlBridge` (AppleScript)
 * before reaching the .appex. Safari's WebExtension
 * `browser.windows.update` does not reliably resize the actual window
 * from a Web Extension context, so the AppleScript path is the source of
 * truth. The code below therefore operates as a fallback (and is the
 * code under test for the contract / unit suites that run the .appex in
 * isolation).
 *
 * The schema is keyed on `tabId`, so we first resolve the tab's `windowId` via
 * `browser.tabs.get(tabId)` and then call `browser.windows.update(windowId, …)`.
 *
 * Lives in the `ext-tabs` module because the resize operation is fundamentally
 * a tab → window lookup followed by a window mutation; both APIs hang off
 * `browser.{tabs,windows}` and grouping them keeps the boundary surface
 * narrow.
 */

import { InvalidParamsError, TabNotFoundError } from '../../errors';
import { isObject } from '../../utils';

export interface ResizeBrowserApi {
    tabs: {
        get: (tabId: number) => Promise<{ windowId?: number }>
    }
    windows: {
        update: (windowId: number, props: { width: number, height: number }) => Promise<{ id?: number, width?: number, height?: number }>
    }
}

interface ResizeWindowParams {
    width:  number
    height: number
    tabId:  number
}

interface ResizeWindowResult {
    windowId: number
    width:    number
    height:   number
}

function parseParams(raw: unknown): ResizeWindowParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('resize_window: params must be an object');
    }
    const { width, height, tabId } = raw;
    if(typeof width !== 'number' || !Number.isFinite(width) || width <= 0) {
        throw new InvalidParamsError('resize_window: width must be a positive number', { received: width });
    }
    if(typeof height !== 'number' || !Number.isFinite(height) || height <= 0) {
        throw new InvalidParamsError('resize_window: height must be a positive number', { received: height });
    }
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('resize_window: tabId must be an integer', { received: tabId });
    }
    return { width, height, tabId };
}

export function buildResizeWindowHandler(browser: ResizeBrowserApi): (params: unknown, ctx: unknown) => Promise<ResizeWindowResult> {
    return async (rawParams: unknown, _ctx: unknown): Promise<ResizeWindowResult> => {
        const { width, height, tabId } = parseParams(rawParams);
        let tab: { windowId?: number };
        try {
            tab = await browser.tabs.get(tabId);
        } catch (err) {
            if(err instanceof Error && /no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`resize_window: tab ${tabId.toString()} not found`, { tabId });
            }
            throw err;
        }
        const windowId = tab.windowId;
        if(typeof windowId !== 'number') {
            throw new TabNotFoundError(`resize_window: tab ${tabId.toString()} has no windowId`, { tabId });
        }
        const updated = await browser.windows.update(windowId, { width, height });
        return {
            windowId: updated.id ?? windowId,
            width:    updated.width ?? width,
            height:   updated.height ?? height,
        };
    };
}
