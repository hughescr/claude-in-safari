/**
 * Tool handlers for the `ext-dom` module: `read_page`, `get_page_text`,
 * `find`.
 *
 * Each handler is a function that:
 *   1. Validates the inbound params shape.
 *   2. Calls `browser.scripting.executeScript({ target: { tabId }, func, args, world: 'ISOLATED' })`
 *      with the corresponding injected function from `./injected-*.ts`.
 *   3. For `read_page` / `find`: runs the injected call as a
 *      `RefHwm.allocate` turn — one at a time, the global ref high-water mark
 *      passed in, the page registry's returned counter folded back (max
 *      wins) and persisted before the result goes back. A page without a
 *      ref registry gets one installed first (`runAllocating`).
 *      The `ref_<N>` strings come straight from the page registry.
 *   4. Returns the typed result envelope.
 *
 * The ISOLATED world is the extension content-script world: it shares the DOM
 * with the page but has a completely separate `globalThis`. Page-world JS cannot
 * read or write to ISOLATED-world globals, which means the ref registry at
 * `globalThis.__csc_ref_registry__v3` is invisible to hostile pages.
 */

import { InternalError, InvalidParamsError, InvalidStateError, TabNotFoundError } from '../../errors';
import {
    type ActivityLog,
    type ExecuteScriptBrowserApi,
    FULL_OUTPUT_MAX,
    type FullOutput,
    callExecuteScript,
    exceedsInlineLimit,
    isActivityCursor,
    nothingNumbered,
    type RefHwm,
    type RefHwmCallLimits,
    type RefRegistryMissing,
    refMissError,
    refNumber,
    requireTab,
    unwrapFrame,
    validateRefId
} from '../../shared';
import { isObject } from '../../utils';
import { serializeTreeWithinBudget } from './full-output';
import {
    type InjectedFindArgs,
    MAX_FIND_QUERY_LENGTH,
    findInjected
} from './injected-find';
import {
    type InjectedGetPageTextArgs,
    getPageTextInjected
} from './injected-get-page-text';
import {
    type InjectedReadPageArgs,
    type InjectedReadPageNode,
    type InjectedReadPageResult,
    readPageInjected
} from './injected-read-page';
import { installRefRegistry } from './injected-ref-registry';
import { type ActivityHopFields, readActivity, withActivity } from './snapshot-activity';
import { hashLines, printTreeLines } from './tree-lines';

/** Slice of `browser.scripting` we depend on. */
export type DomBrowserApi = ExecuteScriptBrowserApi;

/**
 * Page-world time budget for the `read_page` walk, in ms. When it passes, the
 * walk stops and returns what it has, marked truncated.
 */
const DEFAULT_WALK_DEADLINE_MS = 3000;

interface DomHandlerDeps {
    browser:         DomBrowserApi
    /** The global ref high-water mark (`refHwm` singleton in production). */
    refHwm:          RefHwm
    /** Test seam for {@link DEFAULT_WALK_DEADLINE_MS}; production leaves it unset. */
    walkDeadlineMs?: number
    /**
     * The capture buffers' activity log, read by the app's snapshot hops
     * (`snapshot-activity.ts`). Production always wires it; without it the
     * hops carry no activity fields.
     */
    activity?:       ActivityLog
}

// ─────────────────── read_page ───────────────────

interface ReadPageParams {
    tabId:     number
    depth?:    number
    filter?:   'interactive' | 'all'
    maxChars?: number
    refId?:    string
    /**
     * Set by the app's page-diff snapshot hop (`_snapshot: true`, with
     * `_since: <hash>` on the "after" hop); never by an MCP client, whose
     * `_`-prefixed arguments the app strips (`MCPServer.sanitizeMCPArguments`).
     * `_activitySince: <cursor>` on either hop asks for the activity report.
     */
    snapshot?: { since?: string, activitySince?: string }
    /**
     * The app's cursor-only hop (`_activity: true`, `_activitySince` on the
     * "after" hop): activity fields only, no walk.
     */
    activity?: { since?: string }
}

/**
 * A page-diff snapshot (`_snapshot: true`): the whole page printed one node
 * per line (`printTreeLines`), cut at `FULL_OUTPUT_MAX` characters on a line
 * boundary. With `_since` equal to `hash`, `unchanged: true` replaces `lines`.
 */
interface ReadPageSnapshot {
    lines?:     string
    unchanged?: true
    lineCount:  number
    /** The walk or the printout stopped early. */
    truncated:  boolean
    url:        string
    title:      string
    /** The walked document's `performance.timeOrigin`. */
    documentId: number
    /** SHA-256 (hex) of `lines` (`hashLines`). */
    hash:       string
    /** The tab's `status` was `loading` when it was read, right after the walk. */
    loading:    boolean
    /** The tab's own URL from that read (`''` when the tab reports none). */
    tabUrl:     string
}

/**
 * A `read_page` result. Inline (the tree fits `max_chars` and the result fits
 * the inline result limit): `root` is the tree, `truncated` is false. Over
 * either limit: no `root`, `truncated` is true, and the tree travels only in
 * `_fullOutput` (the app saves it to a file; its refs are valid). No tree:
 * `root` is `null`, inline, and `truncated` says whether the walk stopped
 * (time or size limit) before its first node.
 */
interface ReadPageResult {
    root?:        InjectedReadPageNode | null
    truncated:    boolean
    /** JS string length of the tree's JSON (`root` inline, the file otherwise). */
    chars:        number
    url:          string
    title:        string
    /** Reserved side channel; see `src/shared/full-output.ts`. Only over a limit. */
    _fullOutput?: FullOutput
}

const DEFAULT_DEPTH = 15;
const DEFAULT_MAX_CHARS = 50_000;
const FIND_LIMIT = 20;
/**
 * Upper bound on the recursion depth `read_page` will inject into the page.
 *
 * The injected walker recurses without a try/catch around the recursion
 * frames; a `depth` value in the millions would blow the stack
 * (`RangeError: Maximum call stack size exceeded`) somewhere around 10K-30K
 * frames depending on engine. Legitimate use is well under 50 — even a
 * deeply-nested SPA rarely exceeds 20 levels of meaningful structure. Cap
 * here gives ~2× headroom for unusual but legitimate cases while still
 * bounding the worst case far below the engine stack limit.
 *
 * **Silent clamp, not rejection.** A model that passes `depth: 1_000_000`
 * (typo, buggy script, off-by-one) would otherwise get stuck on a hard
 * `InvalidParamsError`. Clamping silently lets the read still succeed at the
 * safe ceiling — the model gets a usable response and can recover. This is
 * NOT a model-restriction (the model is trusted); it's protection against
 * the model's *own* bugs.
 */
const MAX_DEPTH = 100;

/**
 * Fewest characters the walk's size estimate (`approxSize` in
 * `injected-read-page.ts`) adds for a numbered node: 40 for the keys and
 * brackets, plus `refId` (at least `ref_1`, 5), `tagName` (at least 1) and
 * `role` (at least 1).
 */
const MIN_NODE_CHARS = 47;

/**
 * Most new ref numbers one `read_page` walk can issue, and its reserve in the
 * allocation chain (see `RefHwm.allocate`). The walk numbers a node only
 * while its running estimate is within `FULL_OUTPUT_MAX` and each numbered
 * node adds at least `MIN_NODE_CHARS` to it, so at most
 * `FULL_OUTPUT_MAX / MIN_NODE_CHARS + 1` nodes are numbered before it stops;
 * after it stops, each of the at most `MAX_DEPTH + 1` frames on its stack can
 * still number one `interactive` wrapper. The injected walk also enforces
 * this number as a hard, absolute cap (`maxRefs`: no new number above
 * `hwm + maxRefs`, whatever the page's counter), so the reserve holds even
 * if that estimate changes.
 */
const READ_PAGE_REF_RESERVE = Math.floor(FULL_OUTPUT_MAX / MIN_NODE_CHARS) + 1 + (MAX_DEPTH + 1);

/**
 * Validate the max_chars field and throw on malformed or out-of-range values.
 *
 * The upper bound (review pass #14 fix #4) is `FULL_OUTPUT_MAX`
 * (5_000_000), the size of the saved tree: `max_chars` only decides whether
 * the tree is returned inline, so a larger value could never take effect.
 *
 * Unlike `MAX_DEPTH` (silent clamp), this bound rejects with
 * `InvalidParamsError`. The cap exists primarily to catch *programmatic* bugs
 * (an off-by-three-zeros typo); a hard rejection makes the bug obvious
 * immediately. The model retries with a sane budget.
 */
function validateMaxChars(maxChars: unknown): void {
    if(maxChars === undefined) {
        return;
    }
    if(typeof maxChars !== 'number' || maxChars <= 0) {
        throw new InvalidParamsError('read_page: max_chars must be a positive number', { received: maxChars });
    }
    // Upper-bound check (review pass #14 fix #4). Reject explicitly rather
    // than silently clamp — the cap is far above any realistic legitimate
    // request, and a `max_chars: 100_000_000` is almost certainly a typo
    // or buggy generator. Hard rejection makes the bug obvious; silent
    // clamp would produce a confusing partial tree at 5 MB without an
    // error to investigate.
    if(maxChars > FULL_OUTPUT_MAX) {
        throw new InvalidParamsError(
            `read_page: max_chars exceeds ${FULL_OUTPUT_MAX.toString()} (got ${maxChars.toString()})`,
            { received: maxChars, limit: FULL_OUTPUT_MAX }
        );
    }
}

/** Validate read_page optional fields; throw on invalid values. */
function validateReadPageFields(depth: unknown, filter: unknown, maxChars: unknown, refId: unknown): void {
    if(depth !== undefined && (typeof depth !== 'number' || !Number.isFinite(depth) || depth < 0)) {
        throw new InvalidParamsError('read_page: depth must be a non-negative number', { received: depth });
    }
    if(filter !== undefined && filter !== 'interactive' && filter !== 'all') {
        throw new InvalidParamsError('read_page: filter must be "interactive" or "all"', { received: filter });
    }
    validateMaxChars(maxChars);
    if(refId !== undefined) {
        // Allowlist enforcement at the boundary. `read_page` is the only entry
        // path that lets the model re-root the walk at a previously-allocated
        // ref; the validator rejects anything that isn't `ref_<digits>` so a
        // crafted payload cannot be used to supply an arbitrary registry key
        // to the page-world WeakMap registry lookup.
        validateRefId(refId, 'read_page');
    }
}

/** The app's snapshot sentinels (`_snapshot`, `_since`, `_activitySince`), validated. */
function parseSnapshotFields(raw: Record<string, unknown>): ReadPageParams['snapshot'] {
    const { _snapshot: snapshot, _since: since } = raw;
    if(snapshot !== undefined && typeof snapshot !== 'boolean') {
        throw new InvalidParamsError('read_page: _snapshot must be a boolean', { received: snapshot });
    }
    if(since !== undefined && typeof since !== 'string') {
        throw new InvalidParamsError('read_page: _since must be a string', { received: since });
    }
    if(snapshot !== true) {
        return undefined;
    }
    const activitySince = parseActivitySince(raw);
    return {
        ...(since === undefined ? {} : { since }),
        ...(activitySince === undefined ? {} : { activitySince }),
    };
}

/** `_activitySince`, validated: an activity cursor, or absent. */
function parseActivitySince(raw: Record<string, unknown>): string | undefined {
    const { _activitySince: since } = raw;
    if(since !== undefined && !isActivityCursor(since)) {
        throw new InvalidParamsError('read_page: _activitySince must be an activity cursor', { received: since });
    }
    return since;
}

/** The app's cursor-only hop sentinels (`_activity`, `_activitySince`), validated. */
function parseActivityHop(raw: Record<string, unknown>): ReadPageParams['activity'] {
    const { _activity: activity } = raw;
    if(activity !== undefined && typeof activity !== 'boolean') {
        throw new InvalidParamsError('read_page: _activity must be a boolean', { received: activity });
    }
    if(activity !== true) {
        return undefined;
    }
    const since = parseActivitySince(raw);
    return since === undefined ? {} : { since };
}

function parseReadPageParams(raw: unknown): ReadPageParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('read_page: params must be an object');
    }
    const { tabId, depth, filter, max_chars: maxChars, ref_id: refId } = raw;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('read_page: tabId must be an integer', { received: tabId });
    }
    validateReadPageFields(depth, filter, maxChars, refId);
    const snapshot = parseSnapshotFields(raw);
    const activity = parseActivityHop(raw);
    const out: ReadPageParams = {
        tabId,
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(activity === undefined ? {} : { activity }),
    };
    if(typeof depth === 'number') {
        // Clamp to MAX_DEPTH at the boundary. Documented as silent (not
        // rejected) so a buggy model that passes `depth: 1_000_000` doesn't
        // get stuck on InvalidParamsError — it just gets a deep-enough walk.
        // Also `Math.floor` (review pass #12 fix #6) so a fractional value
        // like `depth: 0.5` produces a deterministic integer instead of
        // letting `0.5 > 0` silently descend exactly once.
        out.depth = Math.min(Math.floor(depth), MAX_DEPTH);
    }
    if(filter === 'interactive' || filter === 'all') {
        out.filter = filter;
    }
    if(typeof maxChars === 'number') {
        out.maxChars = maxChars;
    }
    if(typeof refId === 'string') {
        out.refId = refId;
    }
    return out;
}

/**
 * `func` in the tab's ISOLATED world: its single frame's result.
 *
 * DOM walking (`find`, `read_page`, `get_page_text`) runs in ISOLATED (the
 * extension content-script world) because it has full access to the shared DOM
 * but is invisible to page-world JS — a hostile page cannot read or tamper with
 * the ISOLATED world's `globalThis`, eliminating the pre-plant attack (`??=`
 * override) and post-tamper attacks on the registry that would be possible if
 * it lived in MAIN.
 */
async function runInjected<T, A extends unknown[]>(
    deps: Pick<DomHandlerDeps, 'browser'>,
    tool: string,
    tabId: number,
    func: (...args: A) => T,
    args: A
): Promise<T> {
    return unwrapFrame(await callExecuteScript(deps, tabId, func, args, 'ISOLATED', tool), tool, tabId);
}

function isRegistryMissing(result: object): result is RefRegistryMissing {
    return 'registryMissing' in result;
}

/**
 * Run an allocating injected function (`find`, `read_page`) in the tab's
 * ISOLATED world; the caller runs this inside its `RefHwm.allocate` turn, so
 * everything here is one allocation and shares its time limit.
 *
 * When the page has no ref registry yet, `func` did nothing and returned
 * {@link RefRegistryMissing}: the registry is installed
 * ({@link installRefRegistry}, the one copy of its code) in the same tab and
 * world, and `func` runs once more with the same `args`. A second miss (the
 * tab navigated in between, say) is an `InternalError`. Up to the second run
 * the page has provably numbered nothing, so a failure there is marked
 * {@link nothingNumbered} and does not raise the mark by the call's reserve.
 */
async function runAllocating<T extends object, A>(
    deps: Pick<DomHandlerDeps, 'browser'>,
    tool: string,
    tabId: number,
    func: (args: A) => T | RefRegistryMissing,
    args: A
): Promise<T> {
    const first = await runInjected(deps, tool, tabId, func, [args]);
    if(!isRegistryMissing(first)) {
        return first;
    }
    try {
        await runInjected(deps, tool, tabId, installRefRegistry, []);
    } catch (err) {
        throw nothingNumbered(err);
    }
    const second = await runInjected(deps, tool, tabId, func, [args]);
    if(isRegistryMissing(second)) {
        throw nothingNumbered(new InternalError(
            `${tool}: the page's ref registry could not be installed; try again`,
            { reason: 'ref-registry-missing', tabId }
        ));
    }
    return second;
}

/**
 * `data.reason` of the refusal of a tab with no page (see
 * {@link requireScriptableTab}). Mirrored by `ToolDispatcher.noPageReason` in
 * the app, which reads it to say so in `pageDiff`.
 */
const NO_PAGE_REASON = 'no_page';

/**
 * The ONE pre-check of every call that allocates refs (`read_page`, `find`,
 * the page-diff snapshot hop), made before its `RefHwm.allocate` turn. The tab
 * is read through the shared probe (`requireTab`): a tab that is gone is
 * `tab_not_found`; a tab that reports no URL (a new tab or start page, or a
 * real page of a site the extension has no access to: Safari omits `tab.url`
 * without website access, and will not run a script in such a tab) is
 * `invalid_state` with `data.reason` {@link NO_PAGE_REASON}. Neither injects
 * anything or raises the ref mark: a rejected injection does raise it by the
 * call's whole reserve, because the rejection does not prove the page
 * numbered nothing.
 *
 * Only an empty or missing URL counts as no page: any URL, `about:blank`
 * included, takes the normal path.
 */
async function requireScriptableTab(deps: Pick<DomHandlerDeps, 'browser'>, tool: string, tabId: number): Promise<void> {
    const tab = await requireTab(deps.browser.tabs, tool, tabId);
    if(loadStateOf(tab).tabUrl === '') {
        throw new InvalidStateError(
            `${tool}: tab ${tabId.toString()} reports no URL (a new tab, or a site the extension has no access to); navigate it to a page, or grant the extension access to the site, and retry`,
            { reason: NO_PAGE_REASON, tabId }
        );
    }
}

/**
 * One `read_page` walk, with refs, up to the full-output size. The walk can
 * number elements, so it runs as an allocation: one at a time, and the new
 * mark is persisted before the result goes back. A tab with no page is
 * refused first ({@link requireScriptableTab}).
 */
async function walkPage(
    deps: DomHandlerDeps,
    tabId: number,
    walk: Pick<InjectedReadPageArgs, 'depth' | 'filter' | 'rootRef'>
): Promise<InjectedReadPageResult> {
    await requireScriptableTab(deps, 'read_page', tabId);
    return deps.refHwm.allocate('read_page', READ_PAGE_REF_RESERVE, hwm => walkInTurn(deps, tabId, walk, hwm));
}

/** The walk of a `read_page` allocation turn given the mark `hwm`. */
function walkInTurn(
    deps: DomHandlerDeps,
    tabId: number,
    walk: Pick<InjectedReadPageArgs, 'depth' | 'filter' | 'rootRef'>,
    hwm: number
): Promise<InjectedReadPageResult> {
    const args: InjectedReadPageArgs = {
        ...walk,
        maxChars:   FULL_OUTPUT_MAX,
        hwm,
        deadlineMs: deps.walkDeadlineMs ?? DEFAULT_WALK_DEADLINE_MS,
        maxRefs:    READ_PAGE_REF_RESERVE,
    };
    return runAllocating(deps, 'read_page', tabId, readPageInjected, args);
}

/**
 * How long the app waits for a snapshot hop's response, in ms. Mirrors
 * `ToolDispatcher.snapshotTimeout` (8 s).
 */
export const SNAPSHOT_TURN_BUDGET_MS = 8000;

/**
 * The time limits of a snapshot's allocation turn: it runs only if its walk
 * (bounded at 5 s: the walk's 3 s limit plus injection and transfer) can end
 * within {@link SNAPSHOT_TURN_BUDGET_MS} of the turn being queued, so a
 * snapshot that waited for earlier `find` / `read_page` turns never starts
 * after the app stopped waiting for it; it fails at once instead
 * (`internal_error`, numbering nothing). The write of the mark after the walk
 * (normally milliseconds, bounded by `REF_HWM_WRITE_WAIT_MS`) is not counted.
 */
const SNAPSHOT_LIMITS: RefHwmCallLimits = {
    budgetMs:  SNAPSHOT_TURN_BUDGET_MS,
    runWaitMs: 5000,
    turnMaxMs: 5000,
};

/** A tab's `status` and `url`, as a snapshot reports them. */
interface TabLoadState {
    loading: boolean
    tabUrl:  string
}

/**
 * The tab's `status` and `url`, read through the shared probe
 * (`requireTab`), or the probe's `TabNotFoundError` as a value when the tab
 * is gone. Returned rather than thrown so a walk that has finished still
 * ends its allocation turn normally (its counter folded in, nothing
 * reserved); the caller throws it once the turn is over.
 */
async function tabLoadState(deps: DomHandlerDeps, tabId: number): Promise<TabLoadState | TabNotFoundError> {
    let tab: object;
    try {
        tab = await requireTab(deps.browser.tabs, 'read_page', tabId);
    } catch (err) {
        if(err instanceof TabNotFoundError) {
            return err;
        }
        throw err;
    }
    return loadStateOf(tab);
}

/** The `status` and `url` of a probed tab; `tabUrl` is `''` when the tab reports none. */
function loadStateOf(tab: object): TabLoadState {
    const { status, url } = tab as { status?: unknown, url?: unknown };
    return { loading: status === 'loading', tabUrl: typeof url === 'string' ? url : '' };
}

/**
 * The app's page-diff snapshot hop: the whole page (`filter: 'all'`, the
 * deepest walk the handler allows, never re-rooted) printed one node per line,
 * with refs, and the tab's `status` and `url` read right after the walk.
 * When `since` equals the new hash the page has not changed since that
 * snapshot, and `unchanged: true` is returned instead of the lines.
 *
 * The tab is read twice through the one shared probe (`requireTab`): before
 * the allocation turn, by {@link requireScriptableTab} (a gone tab is
 * `tab_not_found`, a tab with no URL is `invalid_state` / `no_page`, both
 * without injecting anything or raising the ref mark); then inside the turn,
 * right after the walk, for its `status` and `url`, so the URL reported is
 * never older than the document walked. A tab that closes between the walk
 * and the second read is `tab_not_found` too, after the turn has folded in
 * the walk's counter.
 */
async function readSnapshot(deps: DomHandlerDeps, tabId: number, since: string | undefined): Promise<ReadPageSnapshot> {
    await requireScriptableTab(deps, 'read_page', tabId);
    const { walked, tab } = await deps.refHwm.allocate('read_page', READ_PAGE_REF_RESERVE, async (hwm) => {
        const result = await walkInTurn(deps, tabId, { depth: MAX_DEPTH, filter: 'all', rootRef: undefined }, hwm);
        return { walked: result, tab: await tabLoadState(deps, tabId), counter: result.counter };
    }, SNAPSHOT_LIMITS);
    if(tab instanceof TabNotFoundError) {
        throw tab;
    }
    const printed = printTreeLines(walked.root, FULL_OUTPUT_MAX);
    const hash = await hashLines(printed.text);
    const common = {
        lineCount:  printed.lineCount,
        truncated:  walked.truncated || printed.truncated,
        url:        walked.url,
        title:      walked.title,
        documentId: walked.documentId,
        hash,
        ...tab,
    };
    return since === hash ? { unchanged: true, ...common } : { lines: printed.text, ...common };
}

/**
 * The `read_page` handler. Params carrying `_snapshot: true` (the app's
 * page-diff hop) get a {@link ReadPageSnapshot} with the activity fields
 * (`snapshot-activity.ts`; they also go in the `data` of its error), params
 * carrying `_activity: true` (the app's cursor-only hop) only the activity
 * fields; any other params a {@link ReadPageResult}.
 */
export interface ReadPageHandler {
    (params: { _snapshot: true } & Record<string, unknown>): Promise<ReadPageSnapshot & Partial<ActivityHopFields>>
    (params: { _activity: true } & Record<string, unknown>): Promise<Partial<ActivityHopFields>>
    (params: unknown): Promise<ReadPageResult>
}

export function buildReadPageHandler(deps: DomHandlerDeps): ReadPageHandler {
    // boundary cast: one implementation serves every overload of `ReadPageHandler`; which result it returns is decided by the `_snapshot` / `_activity` sentinels at run time, as the overloads state.
    return (async (rawParams: unknown): Promise<ReadPageResult | ReadPageSnapshot | Partial<ActivityHopFields>> => {
        const parsed = parseReadPageParams(rawParams);
        const { tabId, refId, snapshot, activity } = parsed;
        if(activity !== undefined) {
            return readActivity(deps.browser, deps.activity, tabId, activity.since);
        }
        if(snapshot !== undefined) {
            return withActivity(deps.activity, tabId, snapshot.activitySince, () => readSnapshot(deps, tabId, snapshot.since));
        }
        // Whether the tree goes inline is decided afterwards from its
        // measured JSON.
        const result = await walkPage(deps, tabId, {
            depth:   parsed.depth ?? DEFAULT_DEPTH,
            filter:  parsed.filter ?? 'all',
            rootRef: refId === undefined ? undefined : refNumber(refId),
        });
        if(result.error !== undefined && refId !== undefined) {
            // The root ref did not resolve; the walk did not fall back to
            // `document.body` (that would silently widen the read).
            throw refMissError('read_page', refId, tabId, deps.refHwm.get(), result.error);
        }
        return shapeReadPageResult(result, parsed.maxChars ?? DEFAULT_MAX_CHARS);
    }) as ReadPageHandler;
}

/**
 * Shape a walked `read_page` tree into its result.
 *
 * The tree is serialised once, cut at node boundaries to `FULL_OUTPUT_MAX`
 * characters. If nothing was cut, its JSON is at most `maxChars` characters
 * and the whole result is within the inline result limit, the tree is
 * returned inline. Otherwise the result has no `root`: the complete tree (with
 * its refs) goes in `_fullOutput` for the app to save, flagged `truncated`
 * when the walk or the serialisation had to stop early.
 *
 * A walk with no tree (`root: null`: nothing to report, or a walk stopped
 * before its first node) is always inline, with the walk's `truncated`; there
 * is no file to save.
 */
function shapeReadPageResult(walked: InjectedReadPageResult, maxChars: number): ReadPageResult {
    const tree = serializeTreeWithinBudget(walked.root, FULL_OUTPUT_MAX);
    if(walked.root === null) {
        return { root: null, truncated: walked.truncated, chars: tree.json.length, url: walked.url, title: walked.title };
    }
    const cut = walked.truncated || tree.truncated;
    if(!cut && tree.json.length <= maxChars) {
        const inline: ReadPageResult = {
            root:      walked.root,
            truncated: false,
            chars:     tree.json.length,
            url:       walked.url,
            title:     walked.title,
        };
        if(!exceedsInlineLimit(inline)) {
            return inline;
        }
    }
    return {
        truncated:   true,
        chars:       tree.json.length,
        url:         walked.url,
        title:       walked.title,
        _fullOutput: { content: tree.json, ext: 'json', truncated: cut },
    };
}

// ─────────────────── get_page_text ───────────────────

interface GetPageTextParams { tabId: number }

/**
 * A `get_page_text` result. Over the inline result limit it has no `text`:
 * the text travels in `_fullOutput` only (the app saves it to a file and
 * would not send it inline anyway), and `truncated` is `true`.
 */
interface GetPageTextResult {
    text?:        string
    url:          string
    title:        string
    truncated:    boolean
    /** Reserved side channel; see `src/shared/full-output.ts`. Only over the inline limit. */
    _fullOutput?: FullOutput
}

function parseGetPageTextParams(raw: unknown): GetPageTextParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('get_page_text: params must be an object');
    }
    const { tabId } = raw;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('get_page_text: tabId must be an integer', { received: tabId });
    }
    return { tabId };
}

export function buildGetPageTextHandler(deps: Pick<DomHandlerDeps, 'browser'>): (params: unknown) => Promise<GetPageTextResult> {
    return async (rawParams: unknown): Promise<GetPageTextResult> => {
        const { tabId } = parseGetPageTextParams(rawParams);
        const args: InjectedGetPageTextArgs = { maxChars: FULL_OUTPUT_MAX };
        const result = await runInjected(deps, 'get_page_text', tabId, getPageTextInjected, [args]);
        if(!exceedsInlineLimit(result)) {
            return result;
        }
        // The page-world function already cut the text at FULL_OUTPUT_MAX
        // UTF-8 bytes on a code-point boundary (`truncated` says whether it
        // did). Over the inline limit the text goes only to the file.
        return {
            url:         result.url,
            title:       result.title,
            truncated:   true,
            _fullOutput: { content: result.text, ext: 'txt', truncated: result.truncated },
        };
    };
}

// ─────────────────── find ───────────────────

interface FindParams {
    query: string
    tabId: number
}

interface FindMatch {
    refId:      string
    tagName:    string
    text:       string
    role:       string
    attributes: Record<string, string>
}

/**
 * A `find` result. `truncated` and `note` appear only when some of the best
 * matches were left out because this call could not give them a ref (the
 * page's counter was above the ref mark, which happens only after the mark
 * was lost; see `InjectedFindResult.unnumbered`). The next `find` can number
 * them.
 */
interface FindResult {
    matches:    FindMatch[]
    total:      number
    returned:   number
    truncated?: true
    note?:      string
}

function parseFindParams(raw: unknown): FindParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('find: params must be an object');
    }
    const { query, tabId } = raw;
    if(typeof query !== 'string' || query === '') {
        throw new InvalidParamsError('find: query must be a non-empty string', { received: query });
    }
    if(query.length > MAX_FIND_QUERY_LENGTH) {
        throw new InvalidParamsError(
            `find: query exceeds ${MAX_FIND_QUERY_LENGTH.toString()} chars (got ${query.length.toString()})`,
            { length: query.length, limit: MAX_FIND_QUERY_LENGTH }
        );
    }
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('find: tabId must be an integer', { received: tabId });
    }
    return { query, tabId };
}

export function buildFindHandler(deps: DomHandlerDeps): (params: unknown) => Promise<FindResult> {
    return async (rawParams: unknown): Promise<FindResult> => {
        const { query, tabId } = parseFindParams(rawParams);
        await requireScriptableTab(deps, 'find', tabId);
        // An allocation: one at a time, the new mark persisted before the
        // result goes back. The page issues no new number above
        // `hwm + FIND_LIMIT`, its reserve.
        const result = await deps.refHwm.allocate('find', FIND_LIMIT, async (hwm) => {
            const args: InjectedFindArgs = { query, limit: FIND_LIMIT, hwm };
            return runAllocating(deps, 'find', tabId, findInjected, args);
        });
        // The refs are the page registry's permanent numbers; `find` resets
        // and invalidates nothing. The page-internal `score` is dropped.
        const rewritten: FindMatch[] = result.matches.map(m => ({
            refId:      m.refId,
            tagName:    m.tagName,
            text:       m.text,
            role:       m.role,
            attributes: m.attributes,
        }));
        // Cap `total` at `FIND_LIMIT + 1` (review pass #12 fix #7).
        //
        // The page-world walker counts every element that scored > 0 against
        // the needle. Exposing the raw count to the model is a (minor) DOM
        // info-leak: a hostile page could craft a needle and read back the
        // count to disclose more about the page's structure than the limited
        // returned matches do. The schema description only promises that the
        // model will be "notified to use a more specific query" when there
        // are more than the limit — a boolean-ish indicator. We preserve
        // that contract by exposing the exact count when it's <= limit and
        // `limit + 1` otherwise (boolean-ish "more than 20").
        const cappedTotal = result.total > FIND_LIMIT ? FIND_LIMIT + 1 : result.total;
        const found: FindResult = {
            matches:  rewritten,
            total:    cappedTotal,
            returned: rewritten.length,
        };
        const unnumbered = result.unnumbered ?? 0;
        if(unnumbered > 0) {
            found.truncated = true;
            found.note = `find: ${unnumbered.toString()} of the best matches could not be given a ref in this call and were left out; call find again`;
        }
        return found;
    };
}
