/**
 * The activity part of the app's snapshot hops on `read_page`: the cursor
 * every hop returns, the report the "after" hop returns for
 * `_activitySince`, the cursor-only hop (`_activity: true`), and that all of
 * it survives a hop that fails or is refused because the tab reports no URL.
 */
import { describe, expect, it } from 'bun:test';
import { createPageBrowserApi, missingTabError } from '../../helpers/mock-browser';
import { isolateRefState } from '../../helpers/ref-hwm';
import { ErrorCode, InvalidParamsError, InvalidStateError, SafariConnectorError, TabNotFoundError } from '@/errors';
import { BufferStore } from '@/extension/background/buffers';
import { buildReadPageHandler, refHwm } from '@/extension/dom';
import { withActivity } from '@/extension/dom/snapshot-activity';
import { buildActivityLog } from '@/extension/drains';
import type { ActivityLog } from '@/shared';

isolateRefState();

const TAB = 1;
const DOCUMENT_ID = 1_700_000_000_123.25;
const ROOT = { refId: 'ref_1', tagName: 'BODY', role: 'body', name: '', attributes: {}, children: [] };

function logOver(store: BufferStore): ActivityLog {
    return buildActivityLog({
        drainConsole: store.drainConsole.bind(store),
        drainNetwork: store.drainNetwork.bind(store),
        epoch:        store.epoch,
        position:     store.position.bind(store),
        arrivalOf:    store.arrivalOf.bind(store),
    });
}

function logError(store: BufferStore, text: string): void {
    store.push(TAB, { kind: 'captured', channel: 'console', entry: { t: 1, level: 'error', args: [text] } });
}

type Browser = ReturnType<typeof createPageBrowserApi>;

/** A browser whose tab 1 is at `url` (`''`: a new tab) and whose walk runs `onWalk` first. */
function browserAt(url: string, onWalk: () => unknown = () => undefined): Browser {
    return createPageBrowserApi({
        tabs:              [{ id: TAB, windowId: 1, index: 0, url, title: '', active: true, status: 'complete' }],
        executeScriptStub: async () => {
            const failure = onWalk();
            if(failure instanceof Error) {
                throw failure;
            }
            return [{ result: { root: ROOT, truncated: false, url, title: 'T', counter: 1, documentId: DOCUMENT_ID } }];
        },
    });
}

describe('read_page snapshot hop: activity fields', () => {
    it('the "before" hop adds only the cursor; the page fields, lines and hash are as without a log', async () => {
        const store = new BufferStore();
        const withLog = await buildReadPageHandler({ browser: browserAt('https://page.test/'), refHwm, activity: logOver(store) })({ tabId: TAB, _snapshot: true });
        const without = await buildReadPageHandler({ browser: browserAt('https://page.test/'), refHwm })({ tabId: TAB, _snapshot: true });
        const { activityCursor, ...rest } = withLog;
        expect(activityCursor).toBe(`${store.epoch}:0`);
        expect(rest).toEqual(without);
    });

    it('the "after" hop reports what was recorded since the cursor, including during its own walk', async () => {
        const store = new BufferStore();
        const log = logOver(store);
        logError(store, 'before the action');
        const cursor = log.cursor();
        logError(store, 'during the action');
        const browser = browserAt('https://page.test/', () => {
            logError(store, 'during the walk');
        });
        const after = await buildReadPageHandler({ browser, refHwm, activity: log })({ tabId: TAB, _snapshot: true, _since: 'x', _activitySince: cursor });
        expect(after.consoleMessages).toEqual({ entries: [{ level: 'error', text: 'during the action' }, { level: 'error', text: 'during the walk' }] });
        expect(after.failedRequests).toBeUndefined();
        expect(after.activityCursor).toBe(`${store.epoch}:3`);
        expect(after.lines).toBeDefined();
    });

    it('a tab that reports no URL: the no_page refusal carries the cursor in its data, nothing injected or numbered', async () => {
        refHwm.observe(30);
        const store = new BufferStore();
        const browser = browserAt('');
        const err = await buildReadPageHandler({ browser, refHwm, activity: logOver(store) })({ tabId: TAB, _snapshot: true })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(SafariConnectorError);
        expect((err as SafariConnectorError).code).toBe(ErrorCode.InvalidState);
        expect((err as SafariConnectorError).data).toEqual({ reason: 'no_page', tabId: TAB, activityCursor: `${store.epoch}:0` });
        expect((err as SafariConnectorError).toJSON()).toMatchObject({ code: 'invalid_state', data: { reason: 'no_page' } });
        expect(browser.calls.executeScript).toHaveLength(0);
        expect(refHwm.get()).toBe(30);
    });

    it('a walk that fails still carries the cursor and, on the "after" hop, the report', async () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        logError(store, 'boom');
        const browser = browserAt('https://page.test/', () => new Error('Safari would not run the script'));
        const err = await buildReadPageHandler({ browser, refHwm, activity: log })({ tabId: TAB, _snapshot: true, _activitySince: cursor })
            .catch((e: unknown) => e);
        expect((err as SafariConnectorError).code).toBe(ErrorCode.InternalError);
        expect((err as SafariConnectorError).message).toStartWith('read_page: Safari would not run the extension\'s script in tab 1 (Safari would not run the script).');
        expect((err as SafariConnectorError).data).toEqual({
            tabId:           TAB,
            name:            'Error',
            activityCursor:  `${store.epoch}:1`,
            consoleMessages: { entries: [{ level: 'error', text: 'boom' }] },
        });
    });

    it('a tab that is gone is tab_not_found with no activity fields', async () => {
        const store = new BufferStore();
        const browser = createPageBrowserApi({ pageForUnknownTabs: false, executeScriptStub: () => Promise.reject(missingTabError(TAB)) });
        const err = await buildReadPageHandler({ browser, refHwm, activity: logOver(store) })({ tabId: TAB, _snapshot: true })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TabNotFoundError);
        expect((err as TabNotFoundError).data).toEqual({ tabId: TAB });
    });

    it('refuses an _activitySince that is not a cursor', async () => {
        const handler = buildReadPageHandler({ browser: browserAt('https://page.test/'), refHwm, activity: logOver(new BufferStore()) });
        await expect(handler({ tabId: TAB, _snapshot: true, _activitySince: 5 })).rejects.toBeInstanceOf(InvalidParamsError);
        await expect(handler({ tabId: TAB, _snapshot: true, _activitySince: 'no-colon' })).rejects.toBeInstanceOf(InvalidParamsError);
    });
});

describe('withActivity: how a failed hop carries the fields', () => {
    const log: ActivityLog = { cursor: () => 'e:2', since: () => ({ consoleMessages: { entries: [{ level: 'warn', text: 'w' }] } }) };

    it('keeps the code, message and data of a typed error and adds the fields to its data', async () => {
        const err = await withActivity(log, TAB, 'e:1', () => Promise.reject(new InvalidStateError('m', { reason: 'r' }))).catch((e: unknown) => e);
        expect((err as SafariConnectorError).toJSON()).toEqual({
            code:    'invalid_state',
            message: 'm',
            data:    { reason: 'r', activityCursor: 'e:2', consoleMessages: { entries: [{ level: 'warn', text: 'w' }] } },
        });
    });

    it('makes a plain Error the internal_error the dispatcher would make of it, with the fields', async () => {
        const err = await withActivity(log, TAB, undefined, () => Promise.reject(new TypeError('t'))).catch((e: unknown) => e);
        expect((err as SafariConnectorError).toJSON()).toEqual({ code: 'internal_error', message: 't', data: { name: 'TypeError', activityCursor: 'e:2' } });
    });

    it('leaves an error whose data is not an object, and a thrown non-error, as they are', async () => {
        const odd = new InvalidStateError('m', 'text data');
        await expect(withActivity(log, TAB, undefined, () => Promise.reject(odd))).rejects.toBe(odd);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test: a rejection that is not an Error
        await expect(withActivity(log, TAB, undefined, () => Promise.reject('plain'))).rejects.toBe('plain');
    });
});

describe('read_page cursor-only hop (_activity)', () => {
    it('works on a tab with no URL: the cursor, nothing injected, the ref mark untouched', async () => {
        refHwm.observe(30);
        const store = new BufferStore();
        const browser = browserAt('');
        const result = await buildReadPageHandler({ browser, refHwm, activity: logOver(store) })({ tabId: TAB, _activity: true });
        expect(result).toEqual({ activityCursor: `${store.epoch}:0` });
        expect(browser.calls.executeScript).toHaveLength(0);
        expect(browser.calls.get).toEqual([TAB]);
        expect(refHwm.get()).toBe(30);
    });

    it('with _activitySince returns the report and a fresh cursor', async () => {
        const store = new BufferStore();
        const log = logOver(store);
        const cursor = log.cursor();
        logError(store, 'on load');
        const result = await buildReadPageHandler({ browser: browserAt(''), refHwm, activity: log })({ tabId: TAB, _activity: true, _activitySince: cursor });
        expect(result).toEqual({ consoleMessages: { entries: [{ level: 'error', text: 'on load' }] }, activityCursor: `${store.epoch}:1` });
    });

    it('a tab that is gone is tab_not_found', async () => {
        const browser = createPageBrowserApi({ pageForUnknownTabs: false });
        await expect(buildReadPageHandler({ browser, refHwm, activity: logOver(new BufferStore()) })({ tabId: TAB, _activity: true }))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('without a log is empty; a non-boolean _activity is refused', async () => {
        const handler = buildReadPageHandler({ browser: browserAt(''), refHwm });
        await expect(handler({ tabId: TAB, _activity: true })).resolves.toEqual({});
        await expect(handler({ tabId: TAB, _activity: 'yes' })).rejects.toBeInstanceOf(InvalidParamsError);
    });
});
