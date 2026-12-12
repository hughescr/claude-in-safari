/**
 * The activity part of the app's snapshot hops (`read_page` with `_snapshot`
 * or `_activity`): the cursor every hop returns, and the report the "after"
 * hop returns for `_activitySince` (see `src/shared/activity.ts`).
 *
 * Neither depends on the page: they read only the background's capture
 * buffers, so a hop whose walk fails, or that is refused because the tab
 * reports no URL, still carries them, in its error's `data`. A hop on a tab
 * that is gone (`tab_not_found`) carries nothing: there is nothing to report
 * for a closed tab. Reading them numbers nothing and touches no ref.
 */

import { InternalError, SafariConnectorError, TabNotFoundError } from '../../errors';
import { type ActivityFields, type ActivityLog, type ExecuteScriptBrowserApi, requireTab } from '../../shared';
import { isObject } from '../../utils';

/** What a hop adds to its result (or its error's `data`). */
export interface ActivityHopFields extends ActivityFields {
    /** The cursor at the end of the hop, for the next hop's `_activitySince`. */
    activityCursor: string
}

/** The fields of a hop ending now: the cursor, and the report since `since` when given. */
function hopFields(log: ActivityLog, tabId: number, since: string | undefined): ActivityHopFields {
    const report = since === undefined ? {} : log.since(tabId, since);
    return { ...report, activityCursor: log.cursor() };
}

/**
 * `err` with `fields` added to its `data`, the code and message unchanged; a
 * plain `Error` becomes the `internal_error` the dispatcher would make of it.
 * A `TabNotFoundError`, or an error whose `data` is not an object, is
 * returned as it is.
 */
function withFields(err: unknown, fields: ActivityHopFields): unknown {
    if(err instanceof TabNotFoundError) {
        return err;
    }
    if(err instanceof SafariConnectorError) {
        if(err.data !== undefined && !isObject(err.data)) {
            return err;
        }
        return new SafariConnectorError(err.message, err.code, { ...err.data, ...fields });
    }
    if(err instanceof Error) {
        return new InternalError(err.message, { name: err.name, ...fields });
    }
    return err;
}

/**
 * Run a snapshot hop (`run`) and add the activity fields of `tabId` to its
 * result, or to its error's `data` when it fails (see {@link withFields}).
 * Without a log (`log` undefined) the hop is run as it is.
 */
export async function withActivity<T extends object>(
    log: ActivityLog | undefined,
    tabId: number,
    since: string | undefined,
    run: () => Promise<T>
): Promise<T | (T & ActivityHopFields)> {
    if(log === undefined) {
        return run();
    }
    let result: T;
    try {
        result = await run();
    } catch (err) {
        throw withFields(err, hopFields(log, tabId, since));
    }
    return { ...result, ...hopFields(log, tabId, since) };
}

/**
 * The cursor-only hop (`_activity: true`): no walk, nothing injected. The tab
 * must exist (`requireTab`: else `tab_not_found`); it need not report a URL.
 * Without a log the result is empty.
 */
export async function readActivity(
    browser: ExecuteScriptBrowserApi,
    log: ActivityLog | undefined,
    tabId: number,
    since: string | undefined
): Promise<ActivityHopFields | Record<string, never>> {
    await requireTab(browser.tabs, 'read_page', tabId);
    return log === undefined ? {} : hopFields(log, tabId, since);
}
