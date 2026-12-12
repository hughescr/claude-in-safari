/**
 * E2E tier: the console and request activity an acting call (and `navigate`)
 * reports beside `pageDiff`.
 *
 * The contract (`docs/PROTOCOL.md` "Result data: console and request
 * activity"): the result carries `consoleMessages` (console warnings and
 * errors) and `failedRequests` (page requests answered 400 or more, or failed
 * outright; not ones the page aborted, nor ones cancelled by the page
 * unloading) recorded for the tab between the
 * "before" and "after" reads of the call, and neither field when there is
 * nothing to report. A single call (and `navigate`) gives each kind as one
 * object, `{ entries, total?, note? }`; a `browser_batch` always gives each
 * kind as a list of those objects with `tabId`, one per tab, however many tabs
 * it read. Reading them clears nothing: `read_console_messages` still returns
 * the entry.
 *
 * The "after" read is taken as soon as the action returns, with no wait, and
 * a request is recorded when it completes. So the click that logs an error and
 * starts a 404 request runs as a `browser_batch` of the click and a one-second
 * `wait`: the batch's one report covers both steps, and the request has
 * completed within it. Every case opens its own tab: each depends on the
 * console and network buffers of its tab, and the `navigate` case loads a
 * page into a new tab.
 */

import { expect } from 'bun:test';
import { expectOk } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';
import { refByElementId, waitForTitle } from '../harness/page';

/** One kind of activity of one tab. */
interface ActivityList<T> {
    entries: T[]
    total?:  number
    note?:   string
}

interface ConsoleEntry {
    level: string
    text:  string
}

interface RequestEntry {
    method:  string
    url:     string
    status?: number
    error?:  string
}

/** The activity fields of a single call's result. */
interface ActivityData {
    consoleMessages?: ActivityList<ConsoleEntry>
    failedRequests?:  ActivityList<RequestEntry>
    pageDiff?:        string
}

/** The fields of a `browser_batch` result: each kind listed per tab. */
interface BatchActivityData {
    results:          { ok: boolean, name: string }[]
    stoppedAt?:       number
    consoleMessages?: (ActivityList<ConsoleEntry> & { tabId: number })[]
    failedRequests?:  (ActivityList<RequestEntry> & { tabId: number })[]
    pageDiff?:        string
}

/** Assert that every one of the batch's `steps` steps ran and succeeded. */
function expectEveryStepCompleted(data: BatchActivityData, steps: number): void {
    expect(data.stoppedAt).toBeUndefined();
    expect(data.results).toHaveLength(steps);
    expect(data.results.every(r => r.ok)).toBe(true);
}

gatedDescribe('console and request activity', () => {
    gatedIt('a click that logs an error and fetches a missing path reports both, and read_console_messages still has the entry', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Activity');
            const ref = await refByElementId(tabId, 'fail');
            const data = expectOk(await getClient().callTool('browser_batch', {
                actions: [
                    { name: 'computer', input: { action: 'left_click', ref, tabId } },
                    { name: 'computer', input: { action: 'wait', duration: 1, tabId } },
                ],
            })) as BatchActivityData;
            expectEveryStepCompleted(data, 2);
            expect(data.consoleMessages).toEqual([{ tabId, entries: [{ level: 'error', text: 'E2E_ACTIVITY_ERROR' }] }]);
            expect(data.failedRequests).toEqual([{
                tabId,
                entries: [{ method: 'GET', url: `${getBaseUrl()}/e2e-activity-missing`, status: 404 }],
            }]);
            const drained = expectOk(await getClient().callTool('read_console_messages', { tabId, onlyErrors: true })) as {
                messages: { level: string, args: unknown[] }[]
            };
            expect(drained.messages.filter(m => m.args.includes('E2E_ACTIVITY_ERROR'))).toHaveLength(1);
        }, `${getBaseUrl()}/activity?case=fail`);
    });

    gatedIt('a click that logs nothing and requests nothing has neither field', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Activity');
            const ref = await refByElementId(tabId, 'quiet');
            const data = expectOk(await getClient().callTool('computer', { action: 'left_click', ref, tabId })) as ActivityData;
            expect(data.pageDiff).toBeDefined();
            expect(data.consoleMessages).toBeUndefined();
            expect(data.failedRequests).toBeUndefined();
        }, `${getBaseUrl()}/activity?case=quiet`);
    });

    gatedIt('a click that follows a link while a request of the page is still pending reports a request that really failed, but not the cancelled one', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Activity Unload');
            const ref = await refByElementId(tabId, 'away');
            const data = expectOk(await getClient().callTool('browser_batch', {
                actions: [
                    // Positive control: a request that really fails (404) before the page goes away.
                    {
                        name:  'javascript_tool',
                        input: { action: 'javascript_exec', text: `fetch(location.origin + '/e2e-activity-missing'); 'sent'`, tabId },
                    },
                    { name: 'computer', input: { action: 'wait', duration: 1, tabId } },
                    { name: 'computer', input: { action: 'left_click', ref, tabId } },
                    { name: 'computer', input: { action: 'wait', duration: 1, tabId } },
                ],
            })) as BatchActivityData;
            expectEveryStepCompleted(data, 4);
            // The 404 is reported; the navigation cancelled the old page's pending fetch, which the page did: not a failure.
            expect(data.failedRequests).toEqual([{
                tabId,
                entries: [{ method: 'GET', url: `${getBaseUrl()}/e2e-activity-missing`, status: 404 }],
            }]);
            expect(data.consoleMessages).toBeUndefined();
            await waitForTitle(tabId, 'E2E Basic Page 2');
        }, `${getBaseUrl()}/activity-unload`);
    });

    gatedIt('navigate of a new tab to a page that logs an error while it loads reports it, with no pageDiff', async () => {
        await withTab(async (tabId) => {
            const data = expectOk(await getClient().callTool('navigate', { url: `${getBaseUrl()}/activity-load`, tabId })) as ActivityData;
            expect(data.consoleMessages).toEqual({ entries: [{ level: 'error', text: 'E2E_LOAD_ERROR' }] });
            expect(data.failedRequests).toBeUndefined();
            expect(data.pageDiff).toBeUndefined();
        });
    });
});
