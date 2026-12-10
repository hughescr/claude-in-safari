/**
 * Tool handlers for the `ext-dom` module: `read_page`, `get_page_text`,
 * `find`.
 *
 * Each handler is a function that:
 *   1. Validates the inbound params shape.
 *   2. Calls `browser.scripting.executeScript({ target: { tabId }, func, args, world: 'ISOLATED' })`
 *      with the corresponding injected function from `./injected-*.ts`.
 *   3. Maps the ISOLATED-world WeakMap registry keys (`inj_<N>`) into stable
 *      `ref_id`s via the per-tab ref-map.
 *   4. Returns the typed result envelope.
 *
 * The ISOLATED world is the extension content-script world: it shares the DOM
 * with the page but has a completely separate `globalThis`. Page-world JS cannot
 * read or write to ISOLATED-world globals, which means the WeakMap registry at
 * `globalThis.__csc_ref_registry__v1` is invisible to hostile pages. This
 * eliminates both the pre-plant attack (page writing `globalThis.__csc_ref_registry__v1`
 * before our `??=` runs) and post-tamper attacks (page writing to `idToRef`).
 */

import { InvalidParamsError, InvariantViolationError, RefStaleError, RefUnknownError, TabNotFoundError } from '../../errors';
import {
    FULL_OUTPUT_MAX,
    type FullOutput,
    exceedsInlineLimit,
    type RefMap,
    type ToolHandlerContext,
    validateRefId
} from '../../shared';
import { isObject } from '../../utils';
import { serializeTreeWithinBudget } from './full-output';
import {
    type InjectedFindArgs,
    type InjectedFindResult,
    findInjected
} from './injected-find';
import {
    type InjectedGetPageTextArgs,
    type InjectedGetPageTextResult,
    getPageTextInjected
} from './injected-get-page-text';
import {
    type InjectedReadPageArgs,
    type InjectedReadPageNode,
    type InjectedReadPageResult,
    readPageInjected
} from './injected-read-page';

/** Single-frame `executeScript` result entry. */
interface ExecuteScriptFrameResult<T> { result?: T, error?: unknown }

/**
 * Slice of `browser.scripting` we depend on. Generic over the result type so
 * callers don't have to widen.
 */
export interface DomBrowserApi {
    scripting: {
        executeScript: <T, A extends unknown[]>(
            details: {
                target: { tabId: number, allFrames?: boolean }
                func:   (...args: A) => T
                args:   A
                world?: 'MAIN' | 'ISOLATED'
            }
        ) => Promise<ExecuteScriptFrameResult<T>[]>
    }
}

/**
 * Limits on `read_page`'s full-output second pass (the plain walk). The
 * handler fills in production defaults; tests inject their own.
 */
export interface FullOutputPassLimits {
    /**
     * Page-world time budget for the plain walk, in ms. When it passes, the
     * walk stops and returns what it has, marked truncated.
     */
    walkDeadlineMs: number
    /**
     * Handler-side backstop, in ms: if pass 2 has not settled by then, the
     * handler returns pass 1's result with no full output.
     */
    backstopMs:     number
    /** Run `cb` after `ms`; returns a cancel function. */
    schedule:       (cb: () => void, ms: number) => () => void
}

const DEFAULT_FULL_OUTPUT_PASS_LIMITS: FullOutputPassLimits = {
    walkDeadlineMs: 3000,
    backstopMs:     5000,
    schedule:       (cb, ms) => {
        const handle = setTimeout(cb, ms);
        return () => {
            clearTimeout(handle);
        };
    },
};

interface DomHandlerDeps {
    browser:           DomBrowserApi
    refMap:            RefMap
    /** Test seam; production leaves this unset. */
    fullOutputLimits?: FullOutputPassLimits
}

// ─────────────────── read_page ───────────────────

interface ReadPageParams {
    tabId:     number
    depth?:    number
    filter?:   'interactive' | 'all'
    maxChars?: number
    refId?:    string
}

interface ReadPageNode {
    refId:      string
    tagName:    string
    role:       string
    name:       string
    value?:     string
    attributes: Record<string, string>
    children:   ReadPageNode[]
}

interface ReadPageResult {
    root:         ReadPageNode | null
    truncated:    boolean
    chars:        number
    url:          string
    title:        string
    /**
     * Reserved side channel; see `src/shared/full-output.ts`. Only when the
     * tree is truncated or the result is over the inline limit.
     */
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
 * Validate the max_chars field and throw on malformed or out-of-range values.
 *
 * The upper bound (review pass #14 fix #4) is `FULL_OUTPUT_MAX`
 * (5_000_000), shared with the full-output side channel. The injected walker
 * accumulates serialized JSON of every visited node up to `max_chars`, then
 * bails; without an upper bound, a buggy call with `max_chars: 100_000_000`
 * would let the page-world helper walk far past any reasonable budget — peak
 * memory in the background page scales with the result tree size.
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

function rewriteTree(
    node: InjectedReadPageNode | null,
    tabId: number,
    mcpUuid: string,
    refs: RefMap
): ReadPageNode | null {
    if(node === null) {
        return null;
    }
    if(node.selector === undefined) {
        // Only plain-mode walks omit selectors, and their trees never come here.
        throw new InvariantViolationError('read_page', 'walker node has no registry key', { tabId });
    }
    const entry = refs.allocate(tabId, mcpUuid, node.selector);
    const out: ReadPageNode = {
        refId:      entry.refId,
        tagName:    node.tagName,
        role:       node.role,
        name:       node.name,
        attributes: node.attributes,
        children:   node.children.map(c => rewriteTree(c, tabId, mcpUuid, refs)).filter((c): c is ReadPageNode => c !== null),
    };
    if(node.value !== undefined) {
        out.value = node.value;
    }
    return out;
}

/**
 * Handler-side hard-trim backstop for `read_page` (M-03).
 *
 * The page-world walker uses a pre-serialization estimate to bail early when
 * the projected size would exceed `maxChars`, but the estimate is coarse —
 * collected attributes, long names, and per-child overhead can still push the
 * final serialized envelope past the budget. This pass re-measures the *actual*
 * JSON serialization size of the rewritten tree and, if it still exceeds
 * `maxChars`, walks the tree truncating sub-trees breadth-first until the
 * envelope fits.
 *
 * The strategy: drop trailing children of the deepest nodes first (chop the
 * tail of the tree) rather than removing the root or shallowing depth-1
 * elements. This preserves the "shape" of the read while bounding total
 * output. The trimmed envelope's `truncated` flag is forced true.
 *
 * The cap is intentionally a soft envelope bound — `JSON.stringify` is cheap
 * (~ tens of µs for 30 KB), and only invoked when the walker reports
 * `truncated:false` but we want to verify the budget anyway. For trees that
 * fit comfortably (the common case) the function returns the input unchanged.
 */
function hardTrimToMaxChars(
    root: ReadPageNode | null,
    maxChars: number
): { root: ReadPageNode | null, truncated: boolean, chars: number } {
    if(root === null) {
        return { root: null, truncated: false, chars: 2 /* "[]"/"null" */ };
    }
    const initial = JSON.stringify(root).length;
    if(initial <= maxChars) {
        return { root, truncated: false, chars: initial };
    }
    // Tree exceeds budget. Walk in BFS order collecting node references, then
    // chop children from the deepest level upward until the serialized size
    // fits. This preserves shallow context (the model's mental model of the
    // page chrome) at the cost of deep detail.
    interface Frame { node: ReadPageNode, depth: number }
    const frames: Frame[] = [];
    function collect(node: ReadPageNode, depth: number): void {
        frames.push({ node, depth });
        for(const c of node.children) {
            collect(c, depth + 1);
        }
    }
    collect(root, 0);
    // Sort deepest-first; tie-break on insertion order via stable sort.
    frames.sort((a, b) => b.depth - a.depth);
    for(const f of frames) {
        if(f.node.children.length === 0) {
            continue;
        }
        f.node.children = [];
        const size = JSON.stringify(root).length;
        if(size <= maxChars) {
            return { root, truncated: true, chars: size };
        }
    }
    // Last-resort: even with all children removed, the root alone exceeds
    // the budget. Replace it with a placeholder node so the caller still gets
    // a parseable envelope (instead of returning a string > maxChars). The
    // truncation flag makes the partial state explicit.
    const stripped: ReadPageNode = {
        refId:      root.refId,
        tagName:    root.tagName,
        role:       root.role,
        name:       '',
        attributes: {},
        children:   [],
    };
    return { root: stripped, truncated: true, chars: JSON.stringify(stripped).length };
}

/**
 * Attempt to rehydrate a plain-object or primitive error value into a real
 * `Error` instance so that the existing `instanceof Error` branch checks in
 * `unwrapFrame` can catch it.
 *
 * When an injected page-world function throws, the error crosses the
 * extension/page structured-clone boundary. The structured-clone algorithm
 * preserves `Error` objects on Chrome, but Safari (and some Chrome edge
 * cases) may strip the prototype, delivering the value as a plain object
 * `{ message, name, stack }`. That object fails `instanceof Error`, falls
 * through all typed checks, and surfaces to the caller as the meaningless
 * "executeScript reported a non-Error error" invariant-violation — hiding
 * the actual error message.
 *
 * Rehydration rules:
 *   - Already an Error → return as-is.
 *   - String → `new Error(str)`.
 *   - Plain object with a `message: string` field → `new Error(message)`,
 *     with `name` copied when present and a string.
 *   - Anything else → `undefined` (fall through to invariant-violation with
 *     the raw value included so it's debuggable).
 */
function rehydrateError(raw: unknown): Error | undefined {
    if(raw instanceof Error) {
        return raw;
    }
    if(typeof raw === 'string') {
        return new Error(raw);
    }
    if(typeof raw === 'object' && raw !== null) {
        const obj = raw as { message?: unknown, name?: unknown };
        if(typeof obj.message === 'string') {
            const e = new Error(obj.message);
            if(typeof obj.name === 'string') {
                e.name = obj.name;
            }
            return e;
        }
    }
    return undefined;
}

function unwrapFrame<T>(frames: ExecuteScriptFrameResult<T>[], tool: string, tabId: number): T {
    if(frames.length === 0) {
        throw new InvariantViolationError(tool, 'executeScript returned no frame results', { tabId });
    }
    const first = frames[0];
    // boundary cast: first guaranteed non-null when frames.length > 0; TS doesn't know via length check
    if(first === undefined) {
        throw new InvariantViolationError(tool, 'first frame result undefined', { tabId });
    }
    if(first.error !== undefined) {
        const err = rehydrateError(first.error);
        if(err !== undefined) {
            if(/no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`${tool}: tab ${tabId.toString()} not found`, { tabId });
            }
            throw err;
        }
        throw new InvariantViolationError(tool, 'executeScript reported a non-Error error', { error: first.error });
    }
    if(first.result === undefined) {
        throw new InvariantViolationError(tool, 'executeScript returned no result', { tabId });
    }
    return first.result;
}

/**
 * Thin wrapper around `browser.scripting.executeScript`.
 *
 * Default world is `'ISOLATED'` (the extension content-script world). DOM
 * walking (`find`, `read_page`, `get_page_text`) runs there because the ISOLATED
 * world has full access to the shared DOM but is invisible to page-world JS —
 * a hostile page cannot read or tamper with the ISOLATED world's `globalThis`,
 * eliminating the pre-plant attack (`??=` override) and post-tamper attacks on
 * the WeakMap registry that would be possible if the registry lived in MAIN.
 *
 * Callers that genuinely need page globals (e.g. `javascript_tool`'s `eval`)
 * are in `src/extension/input/handlers.ts` and use their own `callExecuteScript`
 * with an explicit `world: 'MAIN'` — they do not go through this helper.
 */
function callExecuteScript<T, A extends unknown[]>(
    deps: DomHandlerDeps,
    tabId: number,
    func: (...args: A) => T,
    args: A,
    world: 'MAIN' | 'ISOLATED' = 'ISOLATED'
): Promise<ExecuteScriptFrameResult<T>[]> {
    return deps.browser.scripting.executeScript<T, A>({
        target: { tabId },
        func,
        args,
        world,
    });
}

export function buildReadPageHandler(deps: DomHandlerDeps): (params: unknown, ctx: ToolHandlerContext) => Promise<ReadPageResult> {
    return async (rawParams: unknown, ctx: ToolHandlerContext): Promise<ReadPageResult> => {
        const parsed = parseReadPageParams(rawParams);
        // The wire-level `ref_<digits>` namespace and the page-world WeakMap
        // registry key namespace (`inj_<N>`) are intentionally disjoint — a
        // wire id is allocated by `RefMapImpl.allocate` while the registry key
        // is minted by `registerElement` inside the page world. Resolving the
        // wire id through the ref-map yields the stored registry key, which is
        // what the injected helper uses to re-root the walk via
        // `registry.idToRef.get(rootRefKey)`. Without this lookup the page-side
        // registry lookup would always miss.
        let rootRefKey: string | undefined;
        if(parsed.refId !== undefined) {
            const entry = deps.refMap.resolve(parsed.tabId, ctx.mcpUuid, parsed.refId);
            if(entry === undefined) {
                // L-02: well-formed ref but no RefMap entry → ref_unknown.
                // The model invented the id, sent a cross-scope id, or
                // the scope was evicted. Distinct from ref_stale (entry
                // existed but DOM moved).
                throw new RefUnknownError(
                    `read_page: ref_id "${parsed.refId}" not found for tab ${parsed.tabId.toString()}`,
                    { ref: parsed.refId, tabId: parsed.tabId }
                );
            }
            rootRefKey = entry.selector;
        }
        const args: InjectedReadPageArgs = {
            depth:    parsed.depth ?? DEFAULT_DEPTH,
            filter:   parsed.filter ?? 'all',
            maxChars: parsed.maxChars ?? DEFAULT_MAX_CHARS,
            rootRefKey,
        };
        // N-05 / H-BC: bump the background-side generation counter for this
        // (tab, mcp) scope so every ref allocated by this `read_page` pass
        // (via `rewriteTree` → `refMap.allocate`) captures a generation
        // strictly greater than the prior pass's. This mirrors the
        // ISOLATED-world registry's own generation bump inside
        // `readPageInjected`; option (b) from the plan — the background
        // maintains its own per-scope counter rather than round-tripping
        // the ISOLATED generation back, because one walker pass deterministically
        // equals one generation on both sides.
        deps.refMap.bumpGeneration(parsed.tabId, ctx.mcpUuid);
        let frames: ExecuteScriptFrameResult<InjectedReadPageResult>[];
        try {
            frames = await callExecuteScript(deps, parsed.tabId, readPageInjected, [args]);
        } catch (err) {
            if(err instanceof Error && /no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`read_page: tab ${parsed.tabId.toString()} not found`, { tabId: parsed.tabId });
            }
            throw err;
        }
        const result = unwrapFrame(frames, 'read_page', parsed.tabId);
        if(result.error === 'element-not-found') {
            // L-02: the wire-level `ref_<N>` resolved through the ref-map
            // but the referenced element is no longer attached to the live
            // DOM (the page rerendered between the originating
            // `read_page`/`find` and this call). The injected function
            // deliberately refused to fall back to `document.body` — that
            // would silently widen the read scope. Surface the failure as
            // `RefStaleError` so callers get a clear signal to re-issue
            // `read_page`/`find`.
            throw new RefStaleError(
                `read_page: ref_id "${parsed.refId ?? '<unknown>'}" is stale — the DOM element is no longer attached`,
                { ref: parsed.refId, tabId: parsed.tabId, reason: 'element-not-found' }
            );
        }
        const rewritten = rewriteTree(result.root, parsed.tabId, ctx.mcpUuid, deps.refMap);
        // Handler-side hard-trim backstop (M-03). The page-world walker's
        // pre-serialization estimate is coarse — collected attributes, long
        // names, and per-child overhead can push the final envelope past the
        // budget. Re-measure and chop trailing-deep sub-trees until the
        // serialized size fits. The common case (tree fits) is one JSON.stringify
        // and no mutation.
        const maxChars = parsed.maxChars ?? DEFAULT_MAX_CHARS;
        const trimmed = hardTrimToMaxChars(rewritten, maxChars);
        const out: ReadPageResult = {
            root:      trimmed.root,
            truncated: result.truncated || trimmed.truncated,
            chars:     trimmed.chars,
            url:       result.url,
            title:     result.title,
        };
        const full = await fullTreeIfNeeded(deps, parsed.tabId, args, out);
        return full === undefined ? out : { ...out, _fullOutput: full };
    };
}

/**
 * The ref-free full tree for `_fullOutput`, read when the inline tree was
 * cut, and whenever the inline result is over the inline limit: the app then
 * sends no tree, and the file it saves must be this ref-free tree, never the
 * ref-bearing inline one. `undefined` = attach nothing.
 */
function fullTreeIfNeeded(
    deps: DomHandlerDeps,
    tabId: number,
    args: InjectedReadPageArgs,
    inline: ReadPageResult
): Promise<FullOutput | undefined> {
    if(!inline.truncated && !exceedsInlineLimit(inline)) {
        return Promise.resolve(undefined);
    }
    return fullTreeWithinLimits(deps, tabId, args);
}

/**
 * Pass 2 for a truncated or over-limit `read_page`, bounded in size (`FULL_OUTPUT_MAX`
 * characters of JSON) and time (the page-world deadline plus the handler
 * backstop). `undefined` = attach nothing.
 */
function fullTreeWithinLimits(
    deps: DomHandlerDeps,
    tabId: number,
    firstPassArgs: InjectedReadPageArgs
): Promise<FullOutput | undefined> {
    const limits = deps.fullOutputLimits ?? DEFAULT_FULL_OUTPUT_PASS_LIMITS;
    return withBackstop(readFullTree(deps, tabId, firstPassArgs, limits), limits);
}

/**
 * Settle with `work`'s value, or with `undefined` if it has not settled after
 * `limits.backstopMs` (or rejects). The abandoned `work` is left to finish on
 * its own; its result is ignored.
 */
function withBackstop<T>(work: Promise<T | undefined>, limits: FullOutputPassLimits): Promise<T | undefined> {
    return new Promise((resolve) => {
        const cancel = limits.schedule(() => {
            resolve(undefined);
        }, limits.backstopMs);
        work
            .then((value) => {
                cancel();
                resolve(value);
                return undefined;
            })
            .catch(() => {
                cancel();
                resolve(undefined);
            });
    });
}

/**
 * Full-output second pass for a truncated or over-limit `read_page`.
 *
 * Walks the same scope (same root, depth, filter) again in plain mode within
 * `FULL_OUTPUT_MAX` characters and the page-world time limit. Plain mode
 * registers no elements and bumps no generation, and this pass never touches
 * the background ref-map, so the first pass's inline refs stay valid. The tree
 * is serialised without refs and never goes through `rewriteTree`.
 *
 * Best-effort: any failure returns `undefined` and the caller returns the
 * first pass's result unchanged. So does an empty plain tree. The page may
 * change between the passes. (An over-limit result without this tree is
 * saved by the app from the inline tree with every `refId` removed.)
 */
async function readFullTree(
    deps: DomHandlerDeps,
    tabId: number,
    firstPassArgs: InjectedReadPageArgs,
    limits: FullOutputPassLimits
): Promise<FullOutput | undefined> {
    const args: InjectedReadPageArgs = {
        ...firstPassArgs,
        maxChars:        FULL_OUTPUT_MAX,
        plain:           true,
        plainDeadlineMs: limits.walkDeadlineMs,
    };
    try {
        const frames = await callExecuteScript(deps, tabId, readPageInjected, [args]);
        const full = unwrapFrame(frames, 'read_page', tabId);
        if(full.error !== undefined) {
            return undefined;
        }
        const serialised = serializeTreeWithinBudget(full.root, FULL_OUTPUT_MAX);
        if(serialised.json === 'null') {
            // No tree (the time limit hit before the root) or not even the
            // root node fits the cap: nothing worth a file.
            return undefined;
        }
        return { content: serialised.json, ext: 'json', truncated: full.truncated || serialised.truncated };
    } catch{
        return undefined;
    }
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

export function buildGetPageTextHandler(deps: DomHandlerDeps): (params: unknown, ctx: unknown) => Promise<GetPageTextResult> {
    return async (rawParams: unknown, _ctx: unknown): Promise<GetPageTextResult> => {
        const { tabId } = parseGetPageTextParams(rawParams);
        const args: InjectedGetPageTextArgs = { maxChars: FULL_OUTPUT_MAX };
        let frames: ExecuteScriptFrameResult<InjectedGetPageTextResult>[];
        try {
            frames = await callExecuteScript(deps, tabId, getPageTextInjected, [args]);
        } catch (err) {
            if(err instanceof Error && /no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`get_page_text: tab ${tabId.toString()} not found`, { tabId });
            }
            throw err;
        }
        const result = unwrapFrame(frames, 'get_page_text', tabId);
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

interface FindResult {
    matches:  FindMatch[]
    total:    number
    returned: number
}

/**
 * Maximum query string length in UTF-16 code units (review pass #12 fix #5).
 *
 * `find.query` is a natural-language description; the upstream connector
 * descriptions are typically a few words. 1024 chars is comfortably above
 * any realistic phrase ("organic mango product container with arrows")
 * yet small enough to bound the per-element string-comparison work the
 * page-world walker does (it scores every visible element against the
 * needle).
 */
const MAX_FIND_QUERY_LENGTH = 1024;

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

export function buildFindHandler(deps: DomHandlerDeps): (params: unknown, ctx: { mcpUuid: string }) => Promise<FindResult> {
    return async (rawParams: unknown, ctx: { mcpUuid: string }): Promise<FindResult> => {
        const { query, tabId } = parseFindParams(rawParams);
        const args: InjectedFindArgs = {
            query,
            limit: FIND_LIMIT,
        };
        let frames: ExecuteScriptFrameResult<InjectedFindResult>[];
        try {
            frames = await callExecuteScript(deps, tabId, findInjected, [args]);
        } catch (err) {
            if(err instanceof Error && /no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`find: tab ${tabId.toString()} not found`, { tabId });
            }
            throw err;
        }
        const result = unwrapFrame(frames, 'find', tabId);
        // Clear the previous scope for this (tab, mcp) pair before allocating
        // new refs, so the counter resets to 1 and stale refs are purged.
        deps.refMap.clearScope(tabId, ctx.mcpUuid);
        // N-05 / H-BC: bump the generation for this scope before allocating.
        // `clearScope` above dropped the scope entirely, so the background
        // counter starts fresh at generation 1. The ISOLATED-world registry
        // is NOT wiped by `clearScope` (it survives until navigation), so its
        // generation keeps climbing independently — that asymmetry is fine,
        // each side compares only against its own generation. The bump on the
        // background side keeps `RefEntry.generation` populated for any
        // future server-side staleness logic.
        deps.refMap.bumpGeneration(tabId, ctx.mcpUuid);
        // Allocate all refs in a single batch call so onMutate fires exactly
        // once for the entire find result, rather than once per match.
        const selectors = result.matches.map(m => m.selector);
        const entries = deps.refMap.allocateBatch(tabId, ctx.mcpUuid, selectors);
        const rewritten: FindMatch[] = result.matches.map((m, i) => {
            const entry = entries[i];
            if(entry === undefined) {
                throw new InvariantViolationError('find', 'allocateBatch returned fewer entries than matches', { index: i });
            }
            return {
                refId:      entry.refId,
                tagName:    m.tagName,
                text:       m.text,
                role:       m.role,
                attributes: m.attributes,
            };
        });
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
        return {
            matches:  rewritten,
            total:    cappedTotal,
            returned: rewritten.length,
        };
    };
}
