/**
 * Unit tests for `toolbar-action.ts`.
 *
 * The browser API is injected as a stub so the tests run without a real
 * extension environment. The `scheduleFn` (setTimeout) is also injectable,
 * allowing full control over the cleanup timer without real delays or fake
 * global timers.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import {
    TOOLBAR_ACTION_URL,
    type ToolbarActionBrowserApi,
    wireToolbarAction
} from '@/extension/background/toolbar-action';

// ─────────────────────────── stub factory ────────────────────────────────────

interface ClickListenerSet {
    addListener(callback: () => void): void
    /** Test-only: invoke every registered click listener. */
    _click(): void
}

interface FakeBrowserApi extends ToolbarActionBrowserApi {
    action: {
        onClicked: ClickListenerSet
    }
    /** Test introspection: recorded tabs.create call args, in order. */
    createCalls: { url: string, active: boolean }[]
    /** Test introspection: recorded tabs.remove call args, in order. */
    removeCalls: number[]
    /** Configure the id returned by the next tabs.create call. */
    nextTabId:   number
    /** Make the next tabs.create call reject. */
    _failNextCreate(): void
}

function makeFakeBrowser(): FakeBrowserApi {
    let nextTabId = 42;
    let failNextCreate = false;
    const createCalls: { url: string, active: boolean }[] = [];
    const removeCalls: number[] = [];
    const clickListeners: (() => void)[] = [];

    return {
        action: {
            onClicked: {
                addListener(cb) { clickListeners.push(cb); },
                _click() {
                    for(const handler of clickListeners) {
                        handler();
                    }
                },
            },
        },
        tabs: {
            create(props) {
                createCalls.push({ url: props.url, active: props.active });
                if(failNextCreate) {
                    failNextCreate = false;
                    return Promise.reject(new Error('tabs.create failed'));
                }
                return Promise.resolve({ id: nextTabId });
            },
            remove(tabId) {
                removeCalls.push(tabId);
                return Promise.resolve();
            },
        },
        get createCalls() { return createCalls; },
        get removeCalls() { return removeCalls; },
        get nextTabId() { return nextTabId; },
        set nextTabId(id: number) { nextTabId = id; },
        _failNextCreate() { failNextCreate = true; },
    };
}

// ─────────────────────────── fake schedule helper ────────────────────────────

interface ScheduleCall {
    callback: () => void
    ms:       number
}

interface FakeScheduler {
    fn:    (callback: () => void, ms: number) => unknown
    calls: ScheduleCall[]
    /** Flush all pending callbacks immediately (invoke each once). */
    flush(): void
}

function makeFakeScheduler(): FakeScheduler {
    const calls: ScheduleCall[] = [];
    return {
        fn(callback, ms) {
            calls.push({ callback, ms });
        },
        calls,
        flush() {
            for(const entry of calls) {
                entry.callback();
            }
        },
    };
}

// ─────────────────────────── tests ───────────────────────────────────────────

describe('wireToolbarAction', () => {
    let browser: FakeBrowserApi;
    let scheduler: FakeScheduler;

    beforeEach(() => {
        browser = makeFakeBrowser();
        scheduler = makeFakeScheduler();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    // ── registration ─────────────────────────────────────────────────────────

    it('registers the action.onClicked listener synchronously (no async step)', async () => {
        wireToolbarAction(browser, scheduler.fn);
        // The listener must be registered during the call — no async step.
        // Simulate a click and verify tabs.create was invoked on the next tick.
        browser.action.onClicked._click();
        await Promise.resolve(); // drain the async click handler microtask
        // createCalls gets an entry as soon as the listener fires — confirms
        // registration happened synchronously during wireToolbarAction().
        expect(browser.createCalls).toHaveLength(1);
    });

    // ── tabs.create call ─────────────────────────────────────────────────────

    it('calls tabs.create with the custom URL scheme on click', async () => {
        wireToolbarAction(browser, scheduler.fn);
        browser.action.onClicked._click();
        await Promise.resolve(); // drain microtask for the async click handler

        expect(browser.createCalls).toHaveLength(1);
        expect(browser.createCalls[0]?.url).toBe(TOOLBAR_ACTION_URL);
    });

    it('opens the tab with active: false so the current tab stays focused', async () => {
        wireToolbarAction(browser, scheduler.fn);
        browser.action.onClicked._click();
        await Promise.resolve();

        expect(browser.createCalls[0]?.active).toBe(false);
    });

    // ── cleanup timer ─────────────────────────────────────────────────────────

    it('schedules a cleanup removal after ~400 ms', async () => {
        browser.nextTabId = 7;
        wireToolbarAction(browser, scheduler.fn);
        browser.action.onClicked._click();
        await Promise.resolve(); // let tabs.create resolve

        expect(scheduler.calls).toHaveLength(1);
        expect(scheduler.calls[0]?.ms).toBe(400);
    });

    it('removes the created tab when the cleanup timer fires', async () => {
        browser.nextTabId = 7;
        wireToolbarAction(browser, scheduler.fn);
        browser.action.onClicked._click();
        await Promise.resolve(); // tabs.create resolves

        scheduler.flush();
        // tabs.remove is itself async; drain one more microtask.
        await Promise.resolve();

        expect(browser.removeCalls).toEqual([7]);
    });

    it('passes the created tab id (not a hard-coded value) to tabs.remove', async () => {
        browser.nextTabId = 99;
        wireToolbarAction(browser, scheduler.fn);
        browser.action.onClicked._click();
        await Promise.resolve();

        scheduler.flush();
        await Promise.resolve();

        expect(browser.removeCalls).toEqual([99]);
    });

    // ── error handling ────────────────────────────────────────────────────────

    it('does not throw and does not schedule cleanup when tabs.create fails', async () => {
        browser._failNextCreate();
        wireToolbarAction(browser, scheduler.fn);

        // Click must not throw even when create rejects.
        const fireClick = (): void => {
            browser.action.onClicked._click();
        };
        expect(fireClick).not.toThrow();
        await Promise.resolve();
        await Promise.resolve(); // drain rejection handling

        // No cleanup timer scheduled.
        expect(scheduler.calls).toHaveLength(0);
        expect(browser.removeCalls).toHaveLength(0);
    });

    it('does not throw when tabs.remove fails (tab already gone)', async () => {
        browser.nextTabId = 5;
        // Override remove to reject.
        browser.tabs.remove = (_tabId: number): Promise<void> =>
            Promise.reject(new Error('No tab'));

        wireToolbarAction(browser, scheduler.fn);
        browser.action.onClicked._click();
        await Promise.resolve(); // tabs.create resolves

        // Flushing should NOT throw.
        const doFlush = (): void => {
            scheduler.flush();
        };
        expect(doFlush).not.toThrow();
        await Promise.resolve(); // drain remove rejection
    });

    // ── multiple clicks ───────────────────────────────────────────────────────

    it('handles multiple clicks independently — each gets its own tab and cleanup', async () => {
        // Wire with a fixed tab id; the important invariant is that each click
        // drives an independent tabs.create → scheduleTabCleanup lifecycle.
        browser.nextTabId = 7;
        wireToolbarAction(browser, scheduler.fn);

        // Both clicks are fired before draining the microtask queue so neither
        // awaits the other — they race concurrently to verify independence.
        browser.action.onClicked._click();
        browser.action.onClicked._click();

        // Drain all microtasks from both async IIFEs (two rounds of
        // Promise.resolve() cover the two pending tabs.create resolutions).
        await Promise.resolve();
        await Promise.resolve();

        expect(browser.createCalls).toHaveLength(2);
        expect(scheduler.calls).toHaveLength(2);

        scheduler.flush();
        await Promise.resolve();

        // Both cleanup calls should target the same tab id (7) since the mock
        // always returns 7. The key assertion is that there are two independent
        // remove calls — one per click.
        expect(browser.removeCalls).toHaveLength(2);
    });
});
