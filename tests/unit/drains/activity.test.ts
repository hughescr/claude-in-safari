/**
 * The activity log over the real capture buffers (`buildActivityLog` over a
 * `BufferStore`, wired as `background/index.ts` wires it): which console
 * entries and requests an acting call reports between its two hops, and how.
 */
import { describe, expect, it } from 'bun:test';
import { BufferStore } from '@/extension/background/buffers';
import { buildActivityLog, buildReadConsoleMessagesHandler, buildReadNetworkRequestsHandler } from '@/extension/drains';
import type { CapturedConsoleMessage, CapturedNetworkRequest } from '@/extension/shims';
import { ACTIVITY_MAX_ENTRIES, ACTIVITY_TEXT_MAX_CHARS, type ActivityLog, isActivityCursor } from '@/shared';

const TAB = 7;

function logOver(store: BufferStore): ActivityLog {
    return buildActivityLog({
        drainConsole: store.drainConsole.bind(store),
        drainNetwork: store.drainNetwork.bind(store),
        epoch:        store.epoch,
        position:     store.position.bind(store),
        arrivalOf:    store.arrivalOf.bind(store),
    });
}

function logged(store: BufferStore, level: CapturedConsoleMessage['level'], ...args: unknown[]): void {
    store.push(TAB, { kind: 'captured', channel: 'console', entry: { t: 1, level, args, url: 'https://page.test/' } });
}

function requested(store: BufferStore, entry: Partial<CapturedNetworkRequest>, tabId = TAB): void {
    store.push(tabId, { kind: 'captured', channel: 'network', entry: { t: 1, type: 'fetch', method: 'GET', url: 'https://page.test/api', ...entry } });
}

describe('activity log: the cursor', () => {
    it('is <epoch>:<entries received so far>, counting every tab and both channels', () => {
        const store = new BufferStore();
        const log = logOver(store);
        expect(log.cursor()).toBe(`${store.epoch}:0`);
        logged(store, 'log', 'a');
        requested(store, {}, 3);
        expect(log.cursor()).toBe(`${store.epoch}:2`);
        expect(isActivityCursor(log.cursor())).toBe(true);
    });

    it('is not lowered by eviction, clearing or a dropped tab', () => {
        const store = new BufferStore({ console: 2, network: 2 });
        const log = logOver(store);
        for(const text of ['a', 'b', 'c']) {
            logged(store, 'log', text);
        }
        store.drainConsole(TAB, { clear: true });
        store.dropTab(TAB);
        expect(log.cursor()).toBe(`${store.epoch}:3`);
    });
});

describe('activity log: what is reported', () => {
    it('reports only the warnings and errors recorded after the cursor, oldest first', () => {
        const store = new BufferStore();
        const log = logOver(store);
        logged(store, 'error', 'before the action');
        const cursor = log.cursor();
        for(const level of ['log', 'info', 'debug', 'trace', 'warn', 'error'] as const) {
            logged(store, level, `${level} line`);
        }
        expect(log.since(TAB, cursor)).toEqual({
            consoleMessages: { entries: [{ level: 'warn', text: 'warn line' }, { level: 'error', text: 'error line' }] },
        });
    });

    it('joins the arguments: strings as they are, anything else as JSON', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        logged(store, 'error', 'failed:', { code: 7 }, 3, null, ['x']);
        expect(log.since(TAB, cursor).consoleMessages?.entries).toEqual([{ level: 'error', text: 'failed: {"code":7} 3 null ["x"]' }]);
    });

    it('reports failed requests: status 400 or more, or an error other than a page abort', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        requested(store, { url: 'https://page.test/ok', status: 200 });
        requested(store, { url: 'https://page.test/redirected', status: 304 });
        requested(store, { url: 'https://page.test/opaque', status: 0 });
        requested(store, { url: 'https://page.test/missing', status: 404 });
        requested(store, { method: 'POST', url: 'https://page.test/broken', status: 500 });
        requested(store, { url: 'https://page.test/offline', error: 'TypeError: Load failed' });
        requested(store, { url: 'https://page.test/slow', error: 'TimeoutError: The operation timed out.' });
        requested(store, { url: 'https://page.test/cancelled', error: 'AbortError: Fetch is aborted' });
        requested(store, { type: 'xhr', url: 'https://page.test/xhr-cancelled', status: 0, error: 'AbortError: the request was aborted' });
        requested(store, { type: 'xhr', url: 'https://page.test/xhr-down', status: 0, error: 'network error' });
        requested(store, { type: 'xhr', url: 'https://page.test/xhr-slow', status: 0, error: 'TimeoutError: the request timed out' });
        expect(log.since(TAB, cursor)).toEqual({
            failedRequests: {
                entries: [
                    { method: 'GET', url: 'https://page.test/missing', status: 404 },
                    { method: 'POST', url: 'https://page.test/broken', status: 500 },
                    { method: 'GET', url: 'https://page.test/offline', error: 'TypeError: Load failed' },
                    { method: 'GET', url: 'https://page.test/slow', error: 'TimeoutError: The operation timed out.' },
                    { method: 'GET', url: 'https://page.test/xhr-down', error: 'network error' },
                    { method: 'GET', url: 'https://page.test/xhr-slow', error: 'TimeoutError: the request timed out' },
                ],
            },
        });
    });

    it('has no field at all for a kind with nothing to report, and is empty when nothing is', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        expect(log.since(TAB, cursor)).toEqual({});
        logged(store, 'log', 'quiet');
        requested(store, { status: 200 });
        expect(log.since(TAB, cursor)).toEqual({});
        requested(store, { status: 404 });
        expect(Object.keys(log.since(TAB, cursor))).toEqual(['failedRequests']);
    });

    it('keeps tabs apart', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        requested(store, { status: 404 }, 9);
        expect(log.since(TAB, cursor)).toEqual({});
        expect(log.since(9, cursor).failedRequests?.entries).toHaveLength(1);
    });

    it('reports the first ten of more, with the total and a pointer to the reading tool', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        for(let i = 1; i <= 14; i++) {
            logged(store, 'error', `error ${i.toString()}`);
            requested(store, { url: `https://page.test/${i.toString()}`, status: 503 });
        }
        const report = log.since(TAB, cursor);
        expect(report.consoleMessages?.entries.map(e => e.text)).toEqual(
            Array.from({ length: ACTIVITY_MAX_ENTRIES }, (_, i) => `error ${(i + 1).toString()}`)
        );
        expect(report.consoleMessages?.total).toBe(14);
        expect(report.consoleMessages?.note).toBe('first 10 shown; use read_console_messages for the rest');
        expect(report.failedRequests?.entries).toHaveLength(10);
        expect(report.failedRequests?.total).toBe(14);
        expect(report.failedRequests?.note).toBe('first 10 shown; use read_network_requests for the rest');
    });

    it('has no total or note at exactly ten', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        for(let i = 0; i < ACTIVITY_MAX_ENTRIES; i++) {
            logged(store, 'warn', 'w');
        }
        expect(log.since(TAB, cursor).consoleMessages).toEqual({ entries: Array.from({ length: 10 }, () => ({ level: 'warn', text: 'w' })) });
    });

    it('cuts a long text, URL or error to 300 characters with a marker, never inside a surrogate pair', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        logged(store, 'error', 'x'.repeat(200), 'y'.repeat(200));
        logged(store, 'error', `${'z'.repeat(ACTIVITY_TEXT_MAX_CHARS - 1)}😀 tail`);
        logged(store, 'error', 'e'.repeat(ACTIVITY_TEXT_MAX_CHARS));
        requested(store, { url: `https://page.test/${'u'.repeat(400)}`, status: 404 });
        requested(store, { error: 'E'.repeat(400) });
        const report = log.since(TAB, cursor);
        const texts = report.consoleMessages?.entries.map(e => e.text);
        expect(texts?.[0]).toBe(`${'x'.repeat(200)} ${'y'.repeat(99)}…`);
        expect(texts?.[1]).toBe(`${'z'.repeat(ACTIVITY_TEXT_MAX_CHARS - 1)}…`);
        expect(texts?.[2]).toBe('e'.repeat(ACTIVITY_TEXT_MAX_CHARS));
        expect(report.failedRequests?.entries[0]?.url).toBe(`https://page.test/${'u'.repeat(ACTIVITY_TEXT_MAX_CHARS - 18)}…`);
        expect(report.failedRequests?.entries[1]?.error).toBe(`${'E'.repeat(ACTIVITY_TEXT_MAX_CHARS)}…`);
    });
});

describe('activity log: the interval', () => {
    it('reports what is still buffered when a full buffer evicted entries between the hops', () => {
        const store = new BufferStore({ console: 3, network: 3 });
        const log = logOver(store);
        logged(store, 'error', 'old 1');
        logged(store, 'error', 'old 2');
        const cursor = log.cursor();
        logged(store, 'error', 'new 1');
        expect(log.since(TAB, cursor).consoleMessages?.entries.map(e => e.text)).toEqual(['new 1']);
        // The buffer wraps: the old entries and the first new one are evicted.
        for(const text of ['new 2', 'new 3', 'new 4']) {
            logged(store, 'error', text);
        }
        expect(log.since(TAB, cursor).consoleMessages?.entries.map(e => e.text)).toEqual(['new 2', 'new 3', 'new 4']);
    });

    it('reports nothing that a read with clear: true removed, and what came after it', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        logged(store, 'error', 'cleared');
        store.drainConsole(TAB, { clear: true });
        logged(store, 'error', 'kept');
        expect(log.since(TAB, cursor).consoleMessages?.entries.map(e => e.text)).toEqual(['kept']);
    });

    it('never reports entries restored from storage; a cursor of an earlier background page counts every entry received since', () => {
        const earlier = new BufferStore();
        const earlierCursor = logOver(earlier).cursor();
        logged(earlier, 'error', 'logged before the restart');
        const store = new BufferStore();
        store.restoreSnapshot(earlier.persistedSnapshot());
        const log = logOver(store);
        expect(store.epoch).not.toBe(earlier.epoch);
        expect(log.since(TAB, earlierCursor)).toEqual({});
        logged(store, 'error', 'logged after the restart');
        expect(log.since(TAB, earlierCursor).consoleMessages?.entries.map(e => e.text)).toEqual(['logged after the restart']);
        expect(log.since(TAB, log.cursor())).toEqual({});
    });

    it('reports entries of the page a navigation loaded: the buffers outlive the page', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        logged(store, 'warn', 'leaving');
        store.push(TAB, { kind: 'captured', channel: 'console', entry: { t: 2, level: 'error', args: ['on load'], url: 'https://page.test/next' } });
        requested(store, { url: 'https://page.test/next/data', status: 404 });
        expect(log.since(TAB, cursor)).toEqual({
            consoleMessages: { entries: [{ level: 'warn', text: 'leaving' }, { level: 'error', text: 'on load' }] },
            failedRequests:  { entries: [{ method: 'GET', url: 'https://page.test/next/data', status: 404 }] },
        });
    });

    it('reports nothing for a closed tab: its buffers are dropped', () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        logged(store, 'error', 'gone');
        store.dropTab(TAB);
        expect(log.since(TAB, cursor)).toEqual({});
    });
});

describe('activity log: reading changes nothing', () => {
    it('leaves every entry for read_console_messages and read_network_requests, which return the same as without it', async () => {
        const store = new BufferStore();
        const log = logOver(store);
        const source = { drainConsole: store.drainConsole.bind(store), drainNetwork: store.drainNetwork.bind(store) };
        const readConsole = buildReadConsoleMessagesHandler(source, () => Promise.resolve([]));
        const readNetwork = buildReadNetworkRequestsHandler(source);
        const cursor = log.cursor();
        logged(store, 'error', 'boom');
        requested(store, { status: 404 });
        const consoleBefore = await readConsole({ tabId: TAB });
        const networkBefore = await readNetwork({ tabId: TAB });
        expect(log.since(TAB, cursor).consoleMessages?.entries).toHaveLength(1);
        expect(log.since(TAB, cursor).consoleMessages?.entries).toHaveLength(1);
        expect(await readConsole({ tabId: TAB })).toEqual(consoleBefore);
        expect(await readNetwork({ tabId: TAB })).toEqual(networkBefore);
        expect(consoleBefore.messages.map(m => m.args)).toEqual([['boom']]);
        expect(store.sizes(TAB)).toEqual({ console: 1, network: 1 });
    });
});
