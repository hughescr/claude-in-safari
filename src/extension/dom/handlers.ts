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

import { InternalError, InvalidParamsError, TabNotFoundError } from '../../errors';
import {
    type ExecuteScriptBrowserApi,
    type ExecuteScriptFrameResult,
    FULL_OUTPUT_MAX,
    type FullOutput,
    callExecuteScript,
    exceedsInlineLimit,
    nothingNumbered,
    type RefHwm,
    type RefRegistryMissing,
    refMissError,
    refNumber,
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
}

// ─────────────────── read_page ───────────────────

interface ReadPageParams {
    tabId:     number
    depth?:    number
    filter?:   'interactive' | 'all'
    maxChars?: number
    refId?:    string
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

function parseReadPageParams(raw: unknown): ReadPageParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('read_page: params must be an object');
    }
    const { tabId, depth, filter, max_chars: maxChars, ref_id: refId } = raw;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('read_page: tabId must be an integer', { received: tabId });
    }
    validateReadPageFields(depth, filter, maxChars, refId);
    const out: ReadPageParams = { tabId };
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
 * {@link callExecuteScript} in ISOLATED, mapping "no tab with id" to `TabNotFoundError`.
 *
 * DOM walking (`find`, `read_page`, `get_page_text`) runs in ISOLATED (the
 * extension content-script world) because it has full access to the shared DOM
 * but is invisible to page-world JS — a hostile page cannot read or tamper with
 * the ISOLATED world's `globalThis`, eliminating the pre-plant attack (`??=`
 * override) and post-tamper attacks on the registry that would be possible if
 * it lived in MAIN.
 */
async function executeOrTabNotFound<T, A extends unknown[]>(
    deps: Pick<DomHandlerDeps, 'browser'>,
    tool: string,
    tabId: number,
    func: (...args: A) => T,
    args: A
): Promise<ExecuteScriptFrameResult<T>[]> {
    try {
        return await callExecuteScript(deps, tabId, func, args, 'ISOLATED');
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(`${tool}: tab ${tabId.toString()} not found`, { tabId });
        }
        throw err;
    }
}

/** `func` in the tab's ISOLATED world: its single frame's result. */
async function runInjected<T, A extends unknown[]>(
    deps: Pick<DomHandlerDeps, 'browser'>,
    tool: string,
    tabId: number,
    func: (...args: A) => T,
    args: A
): Promise<T> {
    return unwrapFrame(await executeOrTabNotFound(deps, tool, tabId, func, args), tool, tabId);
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

export function buildReadPageHandler(deps: DomHandlerDeps): (params: unknown) => Promise<ReadPageResult> {
    return async (rawParams: unknown): Promise<ReadPageResult> => {
        const parsed = parseReadPageParams(rawParams);
        const { tabId, refId } = parsed;
        // One walk, with refs, up to the full-output size; whether the tree
        // goes inline is decided afterwards from its measured JSON. The walk
        // can number elements, so it runs as an allocation: one at a time,
        // and the new mark is persisted before the result goes back.
        const result = await deps.refHwm.allocate('read_page', READ_PAGE_REF_RESERVE, async (hwm) => {
            const args: InjectedReadPageArgs = {
                depth:      parsed.depth ?? DEFAULT_DEPTH,
                filter:     parsed.filter ?? 'all',
                maxChars:   FULL_OUTPUT_MAX,
                rootRef:    refId === undefined ? undefined : refNumber(refId),
                hwm,
                deadlineMs: deps.walkDeadlineMs ?? DEFAULT_WALK_DEADLINE_MS,
                maxRefs:    READ_PAGE_REF_RESERVE,
            };
            return runAllocating(deps, 'read_page', tabId, readPageInjected, args);
        });
        if(result.error !== undefined && refId !== undefined) {
            // The root ref did not resolve; the walk did not fall back to
            // `document.body` (that would silently widen the read).
            throw refMissError('read_page', refId, tabId, deps.refHwm.get(), result.error);
        }
        return shapeReadPageResult(result, parsed.maxChars ?? DEFAULT_MAX_CHARS);
    };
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
