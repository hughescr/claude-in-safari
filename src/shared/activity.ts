/**
 * What an acting call reports of a tab's capture buffers: the console
 * warnings and errors, and the failed page requests, recorded while it ran.
 *
 * The app reads every tab an acting call (or `navigate`) touches right before
 * the action and right after it (`runWithPageDiff` in
 * `app/ClaudeSafariConnector/PageDiffDispatch.swift`). The "before" hop
 * returns an opaque {@link ActivityLog.cursor}; the "after" hop passes it
 * back and returns {@link ActivityLog.since}: the entries the background page
 * recorded for the tab after the cursor was taken, filtered and summarised.
 * Reading changes nothing: the entries stay for `read_console_messages` /
 * `read_network_requests`.
 *
 * The cursor counts entries as the background page receives them
 * (`BufferStore.position`), so "recorded in the interval" means received by
 * the extension between the two hops: for a console entry, logged then; for a
 * request, completed then (the network shim records a request when it ends).
 * The extension implements it in `ext-drains` (`buildActivityLog`); `ext-dom`
 * serves it on the snapshot hops. See `docs/PROTOCOL.md` "Result data:
 * console and request activity".
 */

/** Most entries of each kind reported per tab: the first ones recorded. */
export const ACTIVITY_MAX_ENTRIES = 10;

/** Most characters of a console entry's text, a request URL or its error. */
export const ACTIVITY_TEXT_MAX_CHARS = 300;

/** One console warning or error: its level and its arguments as text. */
export interface ConsoleActivity {
    level: string
    text:  string
}

/** One failed request: its `status` (400 or more) or, with none, its `error`. */
export interface RequestActivity {
    method:  string
    url:     string
    status?: number
    error?:  string
}

/**
 * One kind of entry for one tab, first recorded first. `total` and `note`
 * appear only when more than {@link ACTIVITY_MAX_ENTRIES} were recorded.
 */
export interface ActivityList<T> {
    entries: T[]
    total?:  number
    note?:   string
}

/** The report of one tab; a field appears only when it has entries. */
export interface ActivityFields {
    consoleMessages?: ActivityList<ConsoleActivity>
    failedRequests?:  ActivityList<RequestActivity>
}

/** Reads the capture buffers for acting calls. */
export interface ActivityLog {
    /** An opaque cursor: how far every tab's buffers have been recorded. */
    cursor: () => string
    /** The report of `tabId`'s entries recorded after `cursor`. */
    since:  (tabId: number, cursor: string) => ActivityFields
}

/** Whether `value` has the shape of an {@link ActivityLog.cursor}: `<epoch>:<count>`. */
export function isActivityCursor(value: unknown): value is string {
    return typeof value === 'string' && /^[\w-]+:\d+$/.test(value);
}
