/**
 * `navigate` tool handler.
 *
 * Maps to `browser.tabs.update(tabId, { url })`. Special URL values:
 *   - `"forward"` → `browser.tabs.goForward(tabId)`
 *   - `"back"`    → `browser.tabs.goBack(tabId)`
 *
 * URLs without a protocol get an `https://` prefix (e.g. `"example.com"` →
 * `"https://example.com"`). Relative paths starting with `/`, `./`, or `../`,
 * `#`, or `?` are passed through unchanged so the browser resolves them
 * against the tab's current document origin.
 */

import { InvalidParamsError, TabNotFoundError } from '../../errors';
import { isObject } from '../../utils';

/**
 * Slice of `browser.tabs` the navigate handler depends on.
 */
export interface NavigateBrowserApi {
    tabs: {
        update:    (tabId: number, props: { url: string }) => Promise<unknown>
        goForward: (tabId: number) => Promise<unknown>
        goBack:    (tabId: number) => Promise<unknown>
    }
}

interface NavigateParams {
    url:   string
    tabId: number
}

interface NavigateResult {
    tabId: number
    url:   string
}

const PROTOCOL_RE = /^[a-z][a-z0-9+.-]*:/i;
// Matches paths the browser will resolve relative to the tab's current document:
// absolute paths (`/foo`), relative paths (`./foo`, `../foo`), fragments (`#foo`),
// and query-only navigations (`?foo`).
const RELATIVE_PREFIX_RE = /^(?:[/#?]|\.\.?\/)/;

/**
 * Resolve a user-supplied URL string into the value `browser.tabs.update` will
 * accept. The special tokens `"forward"` and `"back"` are passed through
 * unchanged; the caller routes those to history APIs.
 */
export function resolveUrl(input: string): string {
    if(input === '') {
        return input;
    }
    if(PROTOCOL_RE.test(input)) {
        return input;
    }
    if(RELATIVE_PREFIX_RE.test(input)) {
        return input;
    }
    return `https://${input}`;
}

function parseParams(params: unknown): NavigateParams {
    if(!isObject(params)) {
        throw new InvalidParamsError('navigate: params must be an object');
    }
    const { url, tabId } = params;
    if(typeof url !== 'string' || url === '') {
        throw new InvalidParamsError('navigate: url must be a non-empty string', { received: url });
    }
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('navigate: tabId must be an integer', { received: tabId });
    }
    return { url, tabId };
}

function rethrowAsTyped(err: unknown, tabId: number): never {
    if(err instanceof Error && /no tab with id/i.test(err.message)) {
        throw new TabNotFoundError(`navigate: tab ${tabId.toString()} not found`, { tabId });
    }
    throw err;
}

export function buildNavigateHandler(browser: NavigateBrowserApi): (params: unknown, ctx: unknown) => Promise<NavigateResult> {
    return async (rawParams: unknown, _ctx: unknown): Promise<NavigateResult> => {
        const { url, tabId } = parseParams(rawParams);
        if(url === 'forward') {
            try {
                await browser.tabs.goForward(tabId);
            } catch (err) {
                rethrowAsTyped(err, tabId);
            }
            return { tabId, url: 'forward' };
        }
        if(url === 'back') {
            try {
                await browser.tabs.goBack(tabId);
            } catch (err) {
                rethrowAsTyped(err, tabId);
            }
            return { tabId, url: 'back' };
        }
        const resolved = resolveUrl(url);
        try {
            await browser.tabs.update(tabId, { url: resolved });
        } catch (err) {
            rethrowAsTyped(err, tabId);
        }
        return { tabId, url: resolved };
    };
}
