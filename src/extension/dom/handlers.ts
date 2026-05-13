/**
 * Tool handlers for the `ext-dom` module: `read_page`, `get_page_text`,
 * `find`.
 *
 * Each handler is a function that:
 *   1. Validates the inbound params shape.
 *   2. Calls `browser.scripting.executeScript({ target: { tabId }, func, args })`
 *      with the corresponding injected function from `./injected-*.ts`.
 *   3. Maps the page-world allocated `data-claude-ref` selectors into stable
 *      `ref_id`s via the per-tab ref-map.
 *   4. Returns the typed result envelope.
 */

import { InvalidParamsError, InvalidRefError, InvariantViolationError, TabNotFoundError } from '../../errors';
import { type RefMap, validateRefId } from '../../shared';
import { isObject } from '../../utils';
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
 * Mint a per-call page-world id prefix.
 *
 * The prefix flows into `injected-find` / `injected-read-page` which stamp
 * `data-claude-ref="${prefix}_${counter}"` onto walked elements. If the
 * prefix were predictable (e.g. `Date.now().toString(36)`), a hostile page
 * could pre-stamp its own elements with the predicted attribute *before* the
 * walker runs. The injected walker would still stamp legitimate refs, but
 * `document.querySelector('[data-claude-ref="…"]')` returns the **first**
 * match in DOM order — and the attacker's planted element would have been
 * inserted earlier. Subsequent `form_input` / `computer.left_click` calls
 * resolving `ref_<N>` through the ref-map would land on the attacker's node.
 *
 * Using `crypto.randomUUID()` (cryptographically random) means a page can no
 * longer predict the prefix; collisions are computationally infeasible
 * (≥122 bits of entropy from a v4 UUID — UUIDv4 fixes the version nibble at
 * position 13 and two variant bits at position 17, so 6 of the 128 bits are
 * non-random). We strip the dashes and slice the first 16 hex chars to keep
 * DOM attributes compact. That window straddles the fixed `4` at the 13th
 * char of the canonical (dashed) form (which becomes the 13th char of the
 * dashless form too — index 12), so the slice carries ≥60 bits of entropy
 * — well above any realistic guessing budget for a hostile page that has
 * to predict the prefix before our walker runs.
 *
 * `crypto.randomUUID()` is available in Bun (Node 19+) and Safari 15.4+;
 * `src/shared/envelope.ts` already relies on it for envelope ids.
 */
function makeIdPrefix(kind: 'inj' | 'find'): string {
    return `${kind}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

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

interface DomHandlerDeps {
    browser: DomBrowserApi
    refMap:  RefMap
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
    root:      ReadPageNode | null
    truncated: boolean
    chars:     number
    url:       string
    title:     string
}

const DEFAULT_DEPTH = 15;
const DEFAULT_MAX_CHARS = 50_000;
const FIND_LIMIT = 20;
const GET_PAGE_TEXT_MAX = 100_000;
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
 * Upper bound on `read_page.max_chars` (review pass #14 fix #4).
 *
 * The injected walker accumulates serialized JSON of every visited node
 * up to `max_chars`, then bails. Without an upper bound, a buggy or
 * hostile call with `max_chars: 100_000_000` would let the page-world
 * helper walk far past any reasonable budget — peak memory in the
 * service worker side scales with the result tree size.
 *
 * 5_000_000 chars is generous: a typical page-text snapshot fits in
 * ~50 KB, and even a heavily-instrumented SPA's full ARIA tree
 * comfortably fits in 1 MB. Pages whose interactive structure is
 * larger than 5 MB of JSON should use `find` (targeted) or chunked
 * `read_page(ref_id)` calls instead of one huge top-level walk.
 *
 * Unlike `MAX_DEPTH` (silent clamp), this bound rejects with
 * `InvalidParamsError`. The cap exists primarily to catch
 * *programmatic* bugs (an off-by-three-zeros typo turning 5000 into
 * 5_000_000); a hard rejection makes the bug obvious immediately
 * rather than silently truncating to 5 MB and producing a confusing
 * partial tree. The model retries with a sane budget.
 */
const MAX_READ_PAGE_CHARS = 5_000_000;

function parseReadPageParams(raw: unknown): ReadPageParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('read_page: params must be an object');
    }
    const { tabId, depth, filter, max_chars: maxChars, ref_id: refId } = raw;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('read_page: tabId must be an integer', { received: tabId });
    }
    if(depth !== undefined && (typeof depth !== 'number' || !Number.isFinite(depth) || depth < 0)) {
        throw new InvalidParamsError('read_page: depth must be a non-negative number', { received: depth });
    }
    if(filter !== undefined && filter !== 'interactive' && filter !== 'all') {
        throw new InvalidParamsError('read_page: filter must be "interactive" or "all"', { received: filter });
    }
    if(maxChars !== undefined && (typeof maxChars !== 'number' || maxChars <= 0)) {
        throw new InvalidParamsError('read_page: max_chars must be a positive number', { received: maxChars });
    }
    // Upper-bound check (review pass #14 fix #4). Reject explicitly rather
    // than silently clamp — the cap is far above any realistic legitimate
    // request, and a `max_chars: 100_000_000` is almost certainly a typo
    // or buggy generator. Hard rejection makes the bug obvious; silent
    // clamp would produce a confusing partial tree at 5 MB without an
    // error to investigate.
    if(typeof maxChars === 'number' && maxChars > MAX_READ_PAGE_CHARS) {
        throw new InvalidParamsError(
            `read_page: max_chars exceeds ${MAX_READ_PAGE_CHARS.toString()} (got ${maxChars.toString()})`,
            { received: maxChars, limit: MAX_READ_PAGE_CHARS }
        );
    }
    if(refId !== undefined) {
        // Allowlist enforcement at the boundary. `read_page` is the only entry
        // path that lets the model re-root the walk at a previously-allocated
        // ref; the validator rejects anything that isn't `ref_<digits>` so a
        // crafted payload like `'x"],*[id="'` can't escape the
        // `[data-claude-ref="..."]` attribute selector built page-side.
        validateRefId(refId, 'read_page');
    }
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

function callExecuteScript<T, A extends unknown[]>(
    deps: DomHandlerDeps,
    tabId: number,
    func: (...args: A) => T,
    args: A
): Promise<ExecuteScriptFrameResult<T>[]> {
    return deps.browser.scripting.executeScript<T, A>({
        target: { tabId },
        func,
        args,
        world:  'MAIN',
    });
}

export function buildReadPageHandler(deps: DomHandlerDeps): (params: unknown, ctx: { mcpUuid: string }) => Promise<ReadPageResult> {
    return async (rawParams: unknown, ctx: { mcpUuid: string }): Promise<ReadPageResult> => {
        const parsed = parseReadPageParams(rawParams);
        // The wire-level `ref_<digits>` namespace and the page-world
        // `data-claude-ref="inj_<random>_<N>"` namespace are intentionally
        // disjoint — a wire id is allocated by `RefMapImpl.allocate` while
        // the attribute id is stamped in `makeSelector` inside the page.
        // Resolving the wire id through the ref-map yields the stored
        // selector (`[data-claude-ref="inj_<...>"]`), which is what the
        // injected helper uses to re-root the walk. Without this lookup
        // the page-side `querySelector` would always miss.
        let rootSelector: string | undefined;
        if(parsed.refId !== undefined) {
            const entry = deps.refMap.resolve(parsed.tabId, ctx.mcpUuid, parsed.refId);
            if(entry === undefined) {
                throw new InvalidRefError(
                    `read_page: ref_id "${parsed.refId}" not found for tab ${parsed.tabId.toString()}`,
                    { ref: parsed.refId, tabId: parsed.tabId }
                );
            }
            rootSelector = entry.selector;
        }
        const args: InjectedReadPageArgs = {
            depth:    parsed.depth ?? DEFAULT_DEPTH,
            filter:   parsed.filter ?? 'all',
            maxChars: parsed.maxChars ?? DEFAULT_MAX_CHARS,
            rootSelector,
            idPrefix: makeIdPrefix('inj'),
        };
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
            // The wire-level `ref_<N>` resolved through the ref-map but the
            // referenced element is no longer attached to the live DOM (the
            // page rerendered between the originating `read_page`/`find` and
            // this call). The injected function deliberately refused to fall
            // back to `document.body` — that would silently widen the read
            // scope. Surface the failure as an `InvalidRefError` so callers
            // get a clear signal to re-issue `read_page`/`find`.
            throw new InvalidRefError(
                `read_page: ref_id "${parsed.refId ?? '<unknown>'}" resolved but element no longer in DOM — page may have rerendered`,
                { ref: parsed.refId, tabId: parsed.tabId, reason: 'element-not-found' }
            );
        }
        return {
            root:      rewriteTree(result.root, parsed.tabId, ctx.mcpUuid, deps.refMap),
            truncated: result.truncated,
            chars:     result.chars,
            url:       result.url,
            title:     result.title,
        };
    };
}

// ─────────────────── get_page_text ───────────────────

interface GetPageTextParams { tabId: number }

interface GetPageTextResult {
    text:      string
    url:       string
    title:     string
    truncated: boolean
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

export function buildGetPageTextHandler(deps: DomHandlerDeps): (params: unknown, ctx: { mcpUuid: string }) => Promise<GetPageTextResult> {
    return async (rawParams: unknown, _ctx: { mcpUuid: string }): Promise<GetPageTextResult> => {
        const { tabId } = parseGetPageTextParams(rawParams);
        const args: InjectedGetPageTextArgs = { maxChars: GET_PAGE_TEXT_MAX };
        let frames: ExecuteScriptFrameResult<InjectedGetPageTextResult>[];
        try {
            frames = await callExecuteScript(deps, tabId, getPageTextInjected, [args]);
        } catch (err) {
            if(err instanceof Error && /no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`get_page_text: tab ${tabId.toString()} not found`, { tabId });
            }
            throw err;
        }
        return unwrapFrame(frames, 'get_page_text', tabId);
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
            idPrefix: makeIdPrefix('find'),
            limit:    FIND_LIMIT,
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
