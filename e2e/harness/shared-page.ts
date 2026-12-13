/**
 * One loaded fixture page shared by the tests of one `describe` block, so the
 * suite does not open a tab and load the same page for every test.
 *
 *   gatedDescribe('… on one /click page', () => {
 *       const page = sharedPage({ path: '/click?group=click', title: 'E2E Click', reset: true });
 *       gatedIt('…', () => page.run(async (tabId) => { … }));
 *   });
 *
 * How a test gets its tab ({@link SharedPage.run}):
 *   - The FIRST test of the group (whichever the seeded shuffle runs first)
 *     opens a tab, navigates it to the page and waits until the page is
 *     loaded ({@link pageCheck}); the time from `navigate` until then is
 *     logged and counted (`harness/timing.ts`).
 *   - Every later test checks, in one `javascript_tool` call, that the tab
 *     still shows that loaded page (`readyState` complete, the title, the
 *     path, and the group's own `ready` expression), and, for a page that
 *     records what tests do to it (`reset: true`), calls the page's own
 *     `window.__e2eReset()` (`harness/fixture-server.ts`), which puts the
 *     page back as it loaded and returns "reset" only once it is. Anything
 *     else FAILS the test, naming the page's state: a test that passed but
 *     left the page changed is a bug in that test or in the group, never
 *     something to reload silently.
 *   - A test that FAILED, or did not finish (a timeout leaves its body
 *     running), leaves the page dirty: the next test closes that tab and
 *     opens and loads a new one, so one failure never becomes the next
 *     test's starting state. Each run has a number and only the latest run
 *     may mark the page clean, so a body that finishes after the next test
 *     began cannot.
 *   - The group's `afterAll` closes the tab.
 *
 * Bun shuffles the tests inside a `describe` (the run uses `--seed 1`: a
 * fixed order, but not source order) and runs each `describe` contiguously,
 * so every test of a group must hold in any order: it either only reads, or
 * starts from the reset state, or asserts a change it measures itself.
 *
 * Rules for a group:
 *   - Call {@link sharedPage} in the body of the group's `describe`, so its
 *     `afterAll` is scoped to that block, and put only tests that use the
 *     page in that block: a test that opens its own tab would leave the
 *     shared tab in the background, and the native mouse path and the
 *     keyboard tests need it to be the selected tab of the front window.
 *   - `path` must be unique to the group (a `group=` query does it), so no
 *     other tab shows the same URL (the native mouse predicate identifies
 *     the window by its selected tab's URL).
 *   - Tests that navigate the tab, depend on how a load starts (console /
 *     network buffers, load state, refs of a new document), or open other
 *     tabs keep their own tab (`withTab`).
 *   - Tests that need a particular Safari placement (in front or hidden) go in a
 *     nested `describe` per placement inside the group's block (the nested
 *     blocks share the group's page). Bun runs each `describe` contiguously,
 *     so the placement changes about once per nested block instead of once
 *     per test; each test still proves its foreground first
 *     (`ensureForeground` in `harness/context.ts`).
 */

import { afterAll, expect } from 'bun:test';
import { pollUntil, readBackString } from './assertions';
import { closeTab, getBaseUrl, navigateTab, openTab, topLevelSkipReason } from './context';
import { READY_POLL } from './page';
import { breadcrumb, elapsedMs, recordPageLoad } from './timing';

/** What a group loads, and how it knows the page is ready. */
export interface SharedPageSpec {
    /** Fixture path and query (`/click?group=click`); unique to the group. */
    path:   string
    /** The page's `document.title`. */
    title:  string
    /** A further JS boolean expression the loaded page must satisfy (e.g. its load-time requests settled). */
    ready?: string
    /** Call the page's `window.__e2eReset()` before every test after the first on a load. */
    reset?: boolean
}

/** A page shared by the tests of one `describe` block; see the module comment. */
export interface SharedPage {
    /** The page's full URL (the fixture server's base URL plus `path`). */
    url(): string
    /**
     * Run `body` with the group's tab: loaded on first use or after a test
     * that did not pass, otherwise checked (and reset) first.
     */
    run<T>(body: (tabId: number) => Promise<T>): Promise<T>
}

/**
 * The JS boolean expression that holds when a tab shows the loaded page of
 * `spec`: `readyState` complete, the title, the path (a same-document URL
 * change keeps it) and `spec.ready`.
 */
function pageCheck(spec: SharedPageSpec): string {
    const [pathname = spec.path] = spec.path.split(/[?#]/);
    return [
        'document.readyState === "complete"',
        `document.title === ${JSON.stringify(spec.title)}`,
        `location.pathname === ${JSON.stringify(pathname)}`,
        ...(spec.ready === undefined ? [] : [`(${spec.ready})`]),
    ].join(' && ');
}

/** A JS string expression describing the page a tab shows, for a failure message. */
const PAGE_STATE = 'location.href + " (title " + JSON.stringify(document.title) + ", readyState " + document.readyState + ")"';

/**
 * Declare the page shared by the tests of the enclosing `describe` block.
 * Call it in that block's body (it registers the block's `afterAll`).
 */
export function sharedPage(spec: SharedPageSpec): SharedPage {
    const check = pageCheck(spec);
    const prepare = spec.reset === true ? 'window.__e2eReset()' : '"reset"';
    let tabId: number | undefined;
    /** True once the latest test on the current tab has finished and passed. */
    let clean = false;
    /**
     * The number of the latest run. A run that finishes after a later one
     * started (a test that timed out leaves its body running) is not the
     * latest and must not mark the page clean: the later run has already
     * reloaded or reset it.
     */
    let latestRun = 0;

    const url = (): string => `${getBaseUrl()}${spec.path}`;

    /** Close the current tab, if any (best-effort, like every close). */
    async function close(): Promise<void> {
        const open = tabId;
        tabId = undefined;
        if(open !== undefined) {
            await closeTab(open);
        }
    }

    /** Open a new tab on the page and wait until it is loaded; log the time from `navigate` until ready. */
    async function load(): Promise<number> {
        await close();
        const opened = await openTab();
        tabId = opened;
        const started = performance.now();
        await navigateTab(opened, url());
        await pollUntil(
            async () => (await readBackString(opened, `(${check}) ? "ready" : ""`)) === 'ready',
            READY_POLL
        );
        recordPageLoad(opened, spec.path, elapsedMs(started));
        return opened;
    }

    /** Check the tab still shows the loaded page, and reset it. */
    async function reuse(open: number): Promise<void> {
        breadcrumb(`tab ${open.toString()} reused (${spec.path})`);
        const state = await readBackString(open, `(${check}) ? ${prepare} : "not the loaded page: " + ${PAGE_STATE}`);
        expect(state, `shared page ${spec.path}: the earlier tests left it in this state`).toBe('reset');
    }

    // Not when the TTY gate skipped the run: the block is `describe.skip`
    // (nothing opens a tab), and Bun would list the hook as a skipped test.
    if(topLevelSkipReason() === undefined) {
        afterAll(close);
    }

    return {
        url,
        async run<T>(body: (tabId: number) => Promise<T>): Promise<T> {
            const current = tabId;
            const wasClean = clean;
            latestRun += 1;
            const thisRun = latestRun;
            // Dirty until this test passes: a failure or a timeout makes the
            // next test load the page in a new tab.
            clean = false;
            let open: number;
            if(wasClean && current !== undefined) {
                open = current;
                await reuse(open);
            } else {
                open = await load();
            }
            const result = await body(open);
            if(thisRun === latestRun) {
                clean = true;
            }
            return result;
        },
    };
}
