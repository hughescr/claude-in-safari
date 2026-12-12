/**
 * The {@link ActivityLog} over the per-tab capture buffers: the console
 * warnings and errors, and the failed requests, an acting call reports (see
 * `src/shared/activity.ts`).
 *
 * The cursor is `<epoch>:<count>`: the buffer store's {@link
 * ActivitySource.epoch} and how many entries it had received
 * ({@link ActivitySource.position}). An entry is after the cursor when its
 * arrival number ({@link ActivitySource.arrivalOf}) is above that count. A
 * cursor from another epoch was taken by an earlier background page, before
 * every entry this one received, so all of them count; entries restored from
 * storage have no arrival number and never count. Entries evicted from a full
 * buffer, or cleared by `read_*` with `clear: true`, between the two hops are
 * not reported. Nothing is removed or marked: reading is a copy.
 */

import {
    ACTIVITY_MAX_ENTRIES,
    ACTIVITY_TEXT_MAX_CHARS,
    type ActivityFields,
    type ActivityList,
    type ActivityLog,
    type ConsoleActivity,
    type RequestActivity,
    isPageAbortError
} from '../../shared';
import type { DrainConsoleEntry, DrainNetworkEntry, DrainSource } from './handlers';

/** The buffer store as the activity log reads it. */
export interface ActivitySource extends DrainSource {
    /** Identifies the store's background-page instance. */
    epoch:     string
    /** Entries received so far, in all tabs. */
    position:  () => number
    /** A buffered entry's arrival number; `undefined` for a restored one. */
    arrivalOf: (entry: object) => number | undefined
}

/** Marks a cut text, URL or error. */
const CUT_MARKER = '…';

/** The console levels reported. */
const REPORTED_LEVELS = new Set(['warn', 'error']);

/**
 * `text` cut to {@link ACTIVITY_TEXT_MAX_CHARS} characters (never inside a
 * surrogate pair), with {@link CUT_MARKER} when cut.
 */
function cutText(text: string): string {
    if(text.length <= ACTIVITY_TEXT_MAX_CHARS) {
        return text;
    }
    let end = ACTIVITY_TEXT_MAX_CHARS;
    // A code point above U+FFFF starting at the last kept unit is a pair the cut would split.
    if((text.codePointAt(end - 1) ?? 0) > 0xFF_FF) {
        end -= 1;
    }
    return text.slice(0, end) + CUT_MARKER;
}

/** One console argument as text: a string as it is, anything else as JSON. */
function argText(arg: unknown): string {
    if(typeof arg === 'string') {
        return arg;
    }
    try {
        // `undefined` for a value JSON cannot hold (undefined, a function).
        const json = JSON.stringify(arg) as string | undefined;
        return json ?? String(arg);
    } catch{
        return String(arg);
    }
}

/** A console entry's arguments joined by spaces, built only as far as the cut. */
function consoleText(args: readonly unknown[]): string {
    let text = '';
    for(const arg of args) {
        text = text === '' ? argText(arg) : `${text} ${argText(arg)}`;
        if(text.length > ACTIVITY_TEXT_MAX_CHARS) {
            break;
        }
    }
    return cutText(text);
}

function summarizeConsole(entry: DrainConsoleEntry): ConsoleActivity {
    return { level: entry.level, text: consoleText(entry.args) };
}

/**
 * A failed request: a response status of 400 or more, or no response with an
 * `error` other than a page abort ({@link isPageAbortError}).
 */
function isFailedRequest(entry: DrainNetworkEntry): boolean {
    if(entry.status !== undefined && entry.status >= 400) {
        return true;
    }
    return entry.error !== undefined && !isPageAbortError(entry.error);
}

function summarizeRequest(entry: DrainNetworkEntry): RequestActivity {
    const out: RequestActivity = { method: entry.method, url: cutText(entry.url) };
    if(entry.status !== undefined && entry.status >= 400) {
        out.status = entry.status;
    } else if(entry.error !== undefined) {
        out.error = cutText(entry.error);
    }
    return out;
}

/**
 * The entries of `buffer` received after arrival number `after`, oldest
 * first. The buffer is in arrival order with restored entries first, so the
 * scan runs from the newest back to the first entry at or below `after`.
 */
function receivedAfter<T extends object>(buffer: readonly T[], after: number, source: ActivitySource): T[] {
    let start = buffer.length;
    while(start > 0) {
        const entry = buffer[start - 1];
        const arrival = entry === undefined ? undefined : source.arrivalOf(entry);
        if(arrival === undefined || arrival <= after) {
            break;
        }
        start -= 1;
    }
    return buffer.slice(start);
}

/** The first {@link ACTIVITY_MAX_ENTRIES} of `entries`; `undefined` when there are none. */
function listOf<T, S>(entries: readonly T[], summarize: (entry: T) => S, tool: string): ActivityList<S> | undefined {
    if(entries.length === 0) {
        return undefined;
    }
    const list: ActivityList<S> = { entries: entries.slice(0, ACTIVITY_MAX_ENTRIES).map(entry => summarize(entry)) };
    if(entries.length > ACTIVITY_MAX_ENTRIES) {
        list.total = entries.length;
        list.note = `first ${ACTIVITY_MAX_ENTRIES.toString()} shown; use ${tool} for the rest`;
    }
    return list;
}

/** The arrival number a cursor names; 0 for a cursor of another epoch. */
function cursorCount(cursor: string, epoch: string): number {
    const colon = cursor.lastIndexOf(':');
    if(cursor.slice(0, colon) !== epoch) {
        return 0;
    }
    return Number(cursor.slice(colon + 1));
}

export function buildActivityLog(source: ActivitySource): ActivityLog {
    return {
        cursor: () => `${source.epoch}:${source.position().toString()}`,
        since:  (tabId, cursor) => {
            const after = cursorCount(cursor, source.epoch);
            const logged = receivedAfter(source.drainConsole(tabId, {}), after, source)
                .filter(entry => REPORTED_LEVELS.has(entry.level));
            const failed = receivedAfter(source.drainNetwork(tabId, {}), after, source).filter(entry => isFailedRequest(entry));
            const fields: ActivityFields = {};
            const consoleMessages = listOf(logged, summarizeConsole, 'read_console_messages');
            if(consoleMessages !== undefined) {
                fields.consoleMessages = consoleMessages;
            }
            const failedRequests = listOf(failed, summarizeRequest, 'read_network_requests');
            if(failedRequests !== undefined) {
                fields.failedRequests = failedRequests;
            }
            return fields;
        },
    };
}
