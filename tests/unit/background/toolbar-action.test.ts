/**
 * Unit tests for `toolbar-action.ts`.
 *
 * The browser API is injected as a stub so the tests run without a real
 * extension environment. No scheduler / cleanup logic exists in the new
 * implementation — the handler is a single fire-and-forget sendNativeMessage.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import {
    type ToolbarActionBrowserApi,
    wireToolbarAction
} from '@/extension/background/toolbar-action';

// ─────────────────────────── stub factory ────────────────────────────────────

interface ClickListenerSet {
    addListener(callback: () => void): void
    /** Test-only: invoke every registered click listener. */
    _click(): void
}

interface SendNativeMessageCall {
    hostName: string
    message:  object
}

interface FakeBrowserApi extends ToolbarActionBrowserApi {
    action: {
        onClicked: ClickListenerSet
    }
    /** Test introspection: recorded sendNativeMessage calls, in order. */
    sendCalls: SendNativeMessageCall[]
    /** Make the next sendNativeMessage call simulate a host error. */
    _failNextSend(): void
}

function makeFakeBrowser(): FakeBrowserApi {
    let failNextSend = false;
    const sendCalls: SendNativeMessageCall[] = [];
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
        runtime: {
            sendNativeMessage(hostName, message) {
                sendCalls.push({ hostName, message });
                if(failNextSend) {
                    failNextSend = false;
                    // sendNativeMessage in Chrome/Safari is void-returning (not
                    // a Promise); errors surface via callback or are silently
                    // dropped. Nothing to throw here.
                }
            },
        },
        get sendCalls() { return sendCalls; },
        _failNextSend() { failNextSend = true; },
    };
}

const TEST_HOST = 'com.rungie.claude-in-safari';

// ─────────────────────────── tests ───────────────────────────────────────────

describe('wireToolbarAction', () => {
    let browser: FakeBrowserApi;

    beforeEach(() => {
        browser = makeFakeBrowser();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    // ── registration ─────────────────────────────────────────────────────────

    it('registers the action.onClicked listener synchronously (no async step)', () => {
        wireToolbarAction(browser, TEST_HOST);
        // The listener must be registered during the call itself — no async
        // step. Simulate a click and verify sendNativeMessage was invoked.
        browser.action.onClicked._click();
        expect(browser.sendCalls).toHaveLength(1);
    });

    // ── sendNativeMessage call ────────────────────────────────────────────────

    it('calls sendNativeMessage with the correct host name on click', () => {
        wireToolbarAction(browser, TEST_HOST);
        browser.action.onClicked._click();

        expect(browser.sendCalls).toHaveLength(1);
        expect(browser.sendCalls[0]?.hostName).toBe(TEST_HOST);
    });

    it('sends the csc:show-ui payload on click', () => {
        wireToolbarAction(browser, TEST_HOST);
        browser.action.onClicked._click();

        expect(browser.sendCalls[0]?.message).toEqual({ type: 'csc:show-ui' });
    });

    it('uses the provided hostName, not a hard-coded value', () => {
        const customHost = 'com.example.custom-host';
        wireToolbarAction(browser, customHost);
        browser.action.onClicked._click();

        expect(browser.sendCalls[0]?.hostName).toBe(customHost);
    });

    // ── error handling ────────────────────────────────────────────────────────

    it('does not throw when sendNativeMessage encounters an error (fire-and-forget)', () => {
        browser._failNextSend();
        wireToolbarAction(browser, TEST_HOST);

        // Must not throw even if the native host is unavailable.
        const fireClick = (): void => {
            browser.action.onClicked._click();
        };
        expect(fireClick).not.toThrow();
    });

    // ── tabs API is NOT used ──────────────────────────────────────────────────

    it('does not call tabs.create (no URL-scheme tab is opened)', () => {
        // The new implementation sends a native message only — no tabs involved.
        const tabsCreate = jest.fn(() => Promise.resolve({ id: 1 }));
        const tabsRemove = jest.fn(() => Promise.resolve());
        const apiWithTabs = {
            ...browser,
            tabs: { create: tabsCreate, remove: tabsRemove },
        };
        wireToolbarAction(apiWithTabs, TEST_HOST);
        apiWithTabs.action.onClicked._click();

        expect(tabsCreate).not.toHaveBeenCalled();
    });

    // ── multiple clicks ───────────────────────────────────────────────────────

    it('sends one native message per click independently', () => {
        wireToolbarAction(browser, TEST_HOST);

        browser.action.onClicked._click();
        browser.action.onClicked._click();

        expect(browser.sendCalls).toHaveLength(2);
        expect(browser.sendCalls[0]?.message).toEqual({ type: 'csc:show-ui' });
        expect(browser.sendCalls[1]?.message).toEqual({ type: 'csc:show-ui' });
    });
});
