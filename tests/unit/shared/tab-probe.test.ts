/**
 * `requireTab` — the one tab-existence probe. A missing tab is found by asking
 * `tabs.get`, never by reading a rejection's message (Chrome's "No tab with
 * id" is not what Safari says), and `tabs.get` is called as a method so the
 * polyfill keeps its `this`.
 */
import { describe, expect, it } from 'bun:test';
import { missingTabError } from '../../helpers/mock-browser';
import { ErrorCode, TabNotFoundError } from '@/errors';
import { callExecuteScript, requireTab } from '@/shared';

describe('requireTab', () => {
    it('resolves the tab `tabs.get` found', async () => {
        const tab = { id: 3, windowId: 9 };
        expect(await requireTab({ get: () => Promise.resolve(tab) }, 'navigate', 3)).toBe(tab);
    });

    it.each([
        ['a Safari-worded rejection', () => Promise.reject(missingTabError(3))],
        ['a Chrome-worded rejection', () => Promise.reject(new Error('No tab with id: 3'))],
        ['an unrelated rejection', () => Promise.reject(new Error('boom'))],
        ['undefined', () => Promise.resolve(undefined)],
        ['null', () => Promise.resolve(null)],
    ])('is TabNotFoundError for %s', async (_name, get) => {
        const err = await requireTab({ get }, 'resize_window', 3).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TabNotFoundError);
        expect((err as TabNotFoundError).code).toBe(ErrorCode.TabNotFound);
        expect((err as TabNotFoundError).message).toBe('resize_window: tab 3 not found');
        expect((err as TabNotFoundError).data).toEqual({ tabId: 3 });
    });

    it('calls `get` as a method of the tabs object (the polyfill loses `this` when detached)', async () => {
        const tabs = {
            seen: false,
            get(this: { seen: boolean }, _tabId: number): Promise<object> {
                this.seen = true;
                return Promise.resolve({});
            },
        };
        await requireTab(tabs, 'x', 1);
        expect(tabs.seen).toBe(true);
    });
});

describe('callExecuteScript rejection mapping', () => {
    const noop = (): number => 1;
    const browser = (get: () => Promise<object | null | undefined>, reject: Error): Parameters<typeof callExecuteScript>[0] => ({
        browser: {
            tabs:      { get },
            scripting: { executeScript: () => Promise.reject(reject) },
        },
    });

    it('a rejection for a tab that is gone is TabNotFoundError for the named tool', async () => {
        const deps = browser(() => Promise.reject(missingTabError(5)), missingTabError(5));
        const err = await callExecuteScript(deps, 5, noop, [], 'MAIN', 'find').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TabNotFoundError);
        expect((err as TabNotFoundError).message).toBe('find: tab 5 not found');
    });

    it('a rejection for a tab that exists is rethrown as the very same error, even when its text is Chrome\'s', async () => {
        const rejection = new Error('No tab with id: 5');
        const deps = browser(() => Promise.resolve({ id: 5 }), rejection);
        expect(await callExecuteScript(deps, 5, noop, [], 'MAIN', 'find').catch((e: unknown) => e)).toBe(rejection);
    });
});
