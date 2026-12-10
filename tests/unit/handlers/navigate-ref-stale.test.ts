/**
 * The published ref contract: once `navigate` has returned, a ref issued
 * before the navigation is `ref_stale`.
 *
 * Reproduces the e2e failure without Safari. `tabs.update` resolves when the
 * navigation is QUEUED; until the new document commits, every injected call
 * still runs in the OLD document, whose registry still resolves the old ref.
 * When `navigate` returned straight after `tabs.update`, the next ref call ran
 * there and succeeded. The tab below keeps running scripts in the old
 * document until the test reports the commit.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { flushMicrotasks } from '../../helpers/microtasks';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefState } from '../../helpers/ref-hwm';
import { ErrorCode, SafariConnectorError } from '@/errors';
import { buildComputerHandler } from '@/extension/capture';
import { refHwm } from '@/extension/dom';
import { buildNavigateHandler } from '@/extension/tabs';

isolateRefState();

const PAGE = 'https://a.example.org/basic';
const NEXT = 'https://a.example.org/basic?again=1';
const OLD_REF = 5;

/** A tab whose committed document is `A` (holding ref 5) until the test commits `B`. */
function twoDocumentTab() {
    const state = { doc: 'A' as 'A' | 'B' };
    const browser = createMockBrowserApi({
        tabs:              [{ id: 1, windowId: 1, index: 0, url: PAGE, title: 'a', active: true }],
        navigationEvents:  () => [],
        executeScriptStub: () => [{
            result: state.doc === 'A'
                ? { scrolled: true, counter: OLD_REF }
                : { scrolled: false, reason: 'element-not-found', counter: 0 },
        }],
    });
    const commitAndLoad = (): void => {
        state.doc = 'B';
        browser.tabs.onUpdated._emit(1, { status: 'loading', url: NEXT });
        browser.tabs.onUpdated._emit(1, { status: 'complete' });
    };
    return { browser, commitAndLoad };
}

describe('navigate then a ref from before it', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        refHwm.observe(OLD_REF);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('is ref_stale once navigate has returned, though the old document would still resolve it', async () => {
        const { browser, commitAndLoad } = twoDocumentTab();
        const navigate = buildNavigateHandler(browser);
        // `scroll_to` captures nothing; the capture slot only satisfies the type.
        const computer = buildComputerHandler({
            browser: { ...browser, tabs: { ...browser.tabs, captureVisibleTab: () => Promise.resolve('') } },
            refHwm,
        });
        const scrollOldRef = (): Promise<unknown> => computer({ action: 'scroll_to', ref: `ref_${OLD_REF.toString()}`, tabId: 1 });

        let returned = false;
        const nav = navigate({ url: NEXT, tabId: 1 }).finally(() => {
            returned = true;
        });
        await flushMicrotasks();

        // Queued, not committed: the old document still resolves the ref, so
        // navigate must not have returned yet.
        expect(browser.calls.update).toHaveLength(1);
        expect(returned).toBe(false);
        expect(await scrollOldRef()).toMatchObject({ action: 'scroll_to', scrolled: true });

        commitAndLoad();
        await nav;

        const err = await scrollOldRef().then((): unknown => undefined).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(SafariConnectorError);
        expect((err as SafariConnectorError).code).toBe(ErrorCode.RefStale);
    });
});
