import { describe, expect, it } from 'bun:test';
import {
    type InjectBrowserApi,
    type InjectFailure,
    wirePageWorldInjection
} from '@/extension/background/inject-page-world';

/**
 * Recorder for `chrome.scripting.executeScript` calls. Each call records its
 * arguments, and the test can dictate whether the resolved promise resolves
 * (default) or rejects per index via the `pending` resolver list.
 *
 * The `func:` form (live-probe-verified to bypass page CSP on GitHub) is now
 * what production uses, so the recorder captures the function reference
 * rather than a `files:` array.
 */
interface ExecuteScriptCall {
    target: { tabId: number, allFrames?: boolean }
    func:   () => void
    world:  'MAIN' | 'ISOLATED'
}

interface PendingResolver {
    resolve: () => void
    reject:  (err: unknown) => void
}

interface FakeBrowser {
    api:     InjectBrowserApi
    calls:   ExecuteScriptCall[]
    pending: PendingResolver[]
    emit:    (tabId: number, changeInfo: { status?: string, url?: string }, tab?: { url?: string }) => void
}

function makeFakeBrowser(): FakeBrowser {
    const calls: ExecuteScriptCall[] = [];
    const pending: PendingResolver[] = [];
    const listeners: ((tabId: number, ci: { status?: string, url?: string }, t?: { url?: string }) => void)[] = [];

    const api: InjectBrowserApi = {
        scripting: {
            executeScript(details): Promise<unknown> {
                calls.push({ target: details.target, func: details.func, world: details.world });
                return new Promise<unknown>((resolve, reject) => {
                    pending.push({
                        resolve: () => { resolve(undefined); },
                        reject,
                    });
                });
            },
        },
        tabs: {
            onUpdated: {
                addListener(cb) { listeners.push(cb); },
            },
        },
    };

    return {
        api,
        calls,
        pending,
        emit(tabId, changeInfo, tab) {
            for(const listener of listeners) {
                listener(tabId, changeInfo, tab);
            }
        },
    };
}

/**
 * Fake `installPageWorldShim` for tests. Production passes the
 * build-time-generated function whose body contains the entire
 * `page-world.js` IIFE; tests don't care about the body — only that the
 * exact reference is forwarded to `executeScript`.
 */
function makeFakeShimFn(): () => void {
    return function installPageWorldShim(): void {
        // No-op test fake.
    };
}

/** Wait two microtasks so caught `.catch` handlers run. */
async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

describe('wirePageWorldInjection', () => {
    it('triggers executeScript on tabs.onUpdated status=complete for an http URL', () => {
        const browser = makeFakeBrowser();
        const shimFn = makeFakeShimFn();
        wirePageWorldInjection({ browser: browser.api, func: shimFn });

        browser.emit(7, { status: 'complete', url: 'https://github.com/anthropics/anthropic-sdk-python' });

        expect(browser.calls).toHaveLength(1);
        expect(browser.calls[0]).toEqual({
            target: { tabId: 7 },
            func:   shimFn,
            world:  'MAIN',
        });
    });

    it('forwards the exact `func` reference passed in deps (no wrapping)', () => {
        // The runtime serialises `func` via `.toString()`. Wrapping it in a
        // bound function would change the serialised source and break the
        // page-world IIFE. This test pins the no-wrap contract.
        const browser = makeFakeBrowser();
        const shimFn = makeFakeShimFn();
        wirePageWorldInjection({ browser: browser.api, func: shimFn });

        browser.emit(7, { status: 'complete', url: 'https://example.com' });

        expect(browser.calls[0]?.func).toBe(shimFn);
    });

    it('uses tab.url when changeInfo.url is absent (same-URL refresh / bfcache restore)', () => {
        const browser = makeFakeBrowser();
        wirePageWorldInjection({ browser: browser.api, func: makeFakeShimFn() });

        browser.emit(11, { status: 'complete' }, { url: 'https://example.com/page' });

        expect(browser.calls).toHaveLength(1);
        expect(browser.calls[0]?.target.tabId).toBe(11);
    });

    it('ignores non-complete status events', () => {
        const browser = makeFakeBrowser();
        wirePageWorldInjection({ browser: browser.api, func: makeFakeShimFn() });

        browser.emit(7, { status: 'loading', url: 'https://example.com' });
        browser.emit(7, { status: undefined, url: 'https://example.com' });
        // ChangeInfos that carry only a url change (no status) should not trigger.
        browser.emit(7, { url: 'https://example.com' });

        expect(browser.calls).toHaveLength(0);
    });

    it('skips non-http(s) URLs (about:, safari-web-extension://, data:, blob:, chrome:)', () => {
        const browser = makeFakeBrowser();
        wirePageWorldInjection({ browser: browser.api, func: makeFakeShimFn() });

        for(const url of [
            'about:blank',
            'safari-web-extension://abc/page.html',
            'data:text/html,<p>hi',
            'blob:https://example.com/abc',
            'chrome://settings',
            'view-source:https://example.com',
            'file:///tmp/x.html',
        ]) {
            browser.emit(7, { status: 'complete', url });
        }

        expect(browser.calls).toHaveLength(0);
    });

    it('skips events with no resolvable URL', () => {
        const browser = makeFakeBrowser();
        wirePageWorldInjection({ browser: browser.api, func: makeFakeShimFn() });

        browser.emit(7, { status: 'complete' });
        browser.emit(7, { status: 'complete' }, {});

        expect(browser.calls).toHaveLength(0);
    });

    it('reports rejections to onError without throwing', async () => {
        const browser = makeFakeBrowser();
        const failures: InjectFailure[] = [];
        wirePageWorldInjection({
            browser: browser.api,
            func:    makeFakeShimFn(),
            onError: (failure) => { failures.push(failure); },
        });

        browser.emit(13, { status: 'complete', url: 'https://example.com' });
        expect(browser.pending).toHaveLength(1);
        browser.pending[0]?.reject(new Error('No tab with id 13'));

        await flushMicrotasks();

        expect(failures).toEqual([{
            code:    'execute_script_rejected',
            tabId:   13,
            message: 'No tab with id 13',
        }]);
    });

    it('stringifies non-Error rejections', async () => {
        const browser = makeFakeBrowser();
        const failures: InjectFailure[] = [];
        wirePageWorldInjection({
            browser: browser.api,
            func:    makeFakeShimFn(),
            onError: (failure) => { failures.push(failure); },
        });

        browser.emit(1, { status: 'complete', url: 'https://example.com' });
        browser.pending[0]?.reject('plain string error');

        await flushMicrotasks();

        expect(failures[0]?.message).toBe('plain string error');
    });

    it('does not throw or surface anything when onError is undefined', async () => {
        const browser = makeFakeBrowser();
        wirePageWorldInjection({ browser: browser.api, func: makeFakeShimFn() });

        browser.emit(1, { status: 'complete', url: 'https://example.com' });
        browser.pending[0]?.reject(new Error('boom'));

        // If we reach here without an unhandled rejection, the test passes.
        await flushMicrotasks();
        expect(browser.calls).toHaveLength(1);
    });

    it('re-fires on successive complete events (idempotency is enforced by the bundle, not here)', () => {
        // The bundle's Symbol.for markers guard re-execution; this wiring is
        // intentionally NOT debouncing or de-duplicating in the bg layer.
        // Verify both calls go through so the bundle gets a chance to short-
        // circuit on the second one.
        const browser = makeFakeBrowser();
        wirePageWorldInjection({ browser: browser.api, func: makeFakeShimFn() });

        browser.emit(7, { status: 'complete', url: 'https://example.com' });
        browser.emit(7, { status: 'complete', url: 'https://example.com/next' });

        expect(browser.calls).toHaveLength(2);
        expect(browser.calls[0]?.target.tabId).toBe(7);
        expect(browser.calls[1]?.target.tabId).toBe(7);
    });

    it('isolates failures on one tab from triggering on another', async () => {
        // Simulates a strict-CSP-blocked tab AND a permissive tab arriving
        // back-to-back. The rejection on tab A must not affect tab B's
        // injection, and onError must record only the failed tab.
        const browser = makeFakeBrowser();
        const failures: InjectFailure[] = [];
        wirePageWorldInjection({
            browser: browser.api,
            func:    makeFakeShimFn(),
            onError: (failure) => { failures.push(failure); },
        });

        // Tab A: strict-CSP site
        browser.emit(1, { status: 'complete', url: 'https://github.com/foo' });
        // Tab B: permissive site
        browser.emit(2, { status: 'complete', url: 'https://en.wikipedia.org/wiki/Main_Page' });

        expect(browser.calls).toHaveLength(2);
        browser.pending[0]?.reject(new Error('script-src violation simulated'));
        browser.pending[1]?.resolve();

        await flushMicrotasks();

        expect(failures).toHaveLength(1);
        expect(failures[0]?.tabId).toBe(1);
    });
});
