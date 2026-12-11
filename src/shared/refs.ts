/**
 * Element refs: the wire format, the global high-water mark, and the
 * stale-or-unknown rule.
 *
 * `read_page` and `find` report elements as `ref_N`. The number `N` is the
 * element's permanent id in the page's ISOLATED-world registry
 * (`globalThis.__csc_ref_registry__v3`, a {@link RefRegistry} installed once
 * per document by `installRefRegistry` in
 * `src/extension/dom/injected-ref-registry.ts`, the one copy of its code):
 * an element gets its number the first time any tool
 * reports it and keeps it for as long as it exists. Consumer tools
 * (`form_input`, `computer` ref actions, `scroll_to`, `upload_image`,
 * `read_page(ref_id)`) pass `N` back into the page, which looks the element
 * up directly. There is no background translation table.
 *
 * Numbers are unique across all tabs and never reused. The background keeps
 * ONE number, the high-water mark ({@link RefHwm}): the highest `N` ever
 * handed out in any tab, across documents, tab closes, tab-id reuse, MCP
 * sessions and background-page restarts. Every injected function that can
 * allocate receives it and numbers above it; every injected function that
 * touches the registry returns the registry's counter, which the handler
 * folds back in (max wins). A ref still resolves only in the document that
 * issued it (the registry is per document), so a number at or below the mark
 * that does not resolve in the given tab is stale, whatever the reason
 * (element removed, navigation, closed tab, another tab's ref).
 *
 * Injected functions share the registry's code, not just its data: the
 * registry object carries its own methods. An allocating function (`find`,
 * `read_page`) that finds no registry does nothing and returns
 * {@link RefRegistryMissing}; its handler then installs the registry and
 * calls it once more. A looking-up function that finds no registry reports
 * the ref as not found: no ref was ever issued in that document.
 *
 * The types live in `shared` because `ext-dom`, `ext-input` and `ext-capture`
 * all consume them and may only share through `shared`.
 */

import { InvalidRefError, RefStaleError, RefUnknownError } from '../errors';

/**
 * Strict allowlist for `ref_id` strings.
 *
 * Every per-tool handler that accepts a model-supplied `ref` / `ref_id` MUST
 * validate against this regex before the value flows anywhere near the page:
 * the number is parsed out of it and used as a registry key, so only
 * `ref_<digits>` may pass.
 *
 * This is the single source of truth for the format; ext-dom and the per-tool
 * handlers in ext-input / ext-capture / ext-stubs all consume it via
 * {@link validateRefId}.
 */
export const REF_ID_PATTERN = /^ref_\d+$/;

/**
 * Asserts that `value` is a `ref_<digits>` string. Throws {@link InvalidRefError}
 * with a helpful `received` payload otherwise.
 *
 * `location` should be `tool.action` or `tool` so the wire-level error message
 * tells the caller which boundary rejected the ref.
 */
export function validateRefId(
    value: unknown,
    location: string
): asserts value is string {
    if(typeof value !== 'string' || !REF_ID_PATTERN.test(value)) {
        throw new InvalidRefError(
            `${location}: ref must match ${REF_ID_PATTERN.source}`,
            { received: value }
        );
    }
}

/**
 * The registry number of a validated `ref_<digits>` string (call
 * {@link validateRefId} first). A number too large to be exact can never have
 * been issued, so it simply misses in the page and is reported unknown.
 */
export function refNumber(refId: string): number {
    return Number(refId.slice('ref_'.length));
}

/**
 * The global high-water mark of issued ref numbers. One instance lives in the
 * background page (`src/extension/dom/ref-hwm.ts`), persisted in
 * `storage.local` across background-page restarts.
 */
export interface RefHwm {
    /** Highest ref number issued in any tab so far; 0 before the first. */
    get(): number
    /**
     * Fold a page registry's counter in: the mark becomes
     * `max(current, counter)`. Non-finite values are ignored. Consumer tools
     * call this; a rise is persisted without waiting.
     */
    observe(counter: number): void
    /**
     * Run one allocating call (`find`, `read_page`). Calls run one at a time
     * through a single global chain (a rejected or timed-out call releases
     * it), so two calls are never handed the same mark. `run` receives the
     * mark to pass as `hwm` and resolves with the injected result; its
     * `counter` is folded in, and when the mark rose, the new mark is written
     * to storage before this resolves. `reserve` bounds what `run` may
     * issue: it must never issue a new number above `hwm + reserve` (it
     * passes that as `ceiling` to {@link RefRegistry.refNumberFor}), even
     * when the page's counter is already above `hwm`. When `run` rejects or
     * times out, the mark is raised to `hwm + reserve` before the next call
     * runs, unless the rejection was marked by {@link nothingNumbered} (the
     * page provably numbered nothing). Rejects with `internal_error` when
     * the persisted mark cannot be loaded or the new mark cannot be written,
     * when `run` times out, or (without running `run`) when the call waited
     * so long for its turn that it could not finish within its time budget.
     * `location` names the tool in those errors. `limits` replaces the
     * default time limits (the page-diff snapshot hop's are shorter).
     */
    allocate<T extends { counter: number }>(
        location: string,
        reserve: number,
        run: (hwm: number) => Promise<T>,
        limits?: RefHwmCallLimits
    ): Promise<T>
}

/** The time limits of one allocating call (see {@link RefHwm.allocate}). */
export interface RefHwmCallLimits {
    /** Most milliseconds from when the call is queued to its reply. */
    budgetMs:  number
    /** How long the injected call is waited for. */
    runWaitMs: number
    /**
     * The longest the call's turn is counted as taking from the start of its
     * injected call: a call whose wait for its turn leaves less than this of
     * `budgetMs` fails at once without running.
     */
    turnMaxMs: number
}

/** Why a ref did not resolve in the page. */
export type RefMissReason = 'element-not-found' | 'disconnected';

/** A ref looked up in the page: its live, connected element, or why there is none. */
export type RefLookup = { el: Element } | { reason: RefMissReason };

/**
 * The page's ref registry, as injected functions use it. One per document,
 * in the ISOLATED world's `globalThis` (see {@link RefRegistryHost}); its
 * methods are the only code that numbers or looks up elements.
 */
export interface RefRegistry {
    /** The highest number this registry has issued; 0 before the first. */
    readonly counter:       number
    /**
     * The permanent number of `el`: the one it already has, or the next
     * number above both {@link RefRegistry.counter} and `hwm` (the global
     * mark) when that number is at most `ceiling`. `undefined` (nothing
     * numbered) when `el` has no number and the next one would be above
     * `ceiling`. An allocating call given `hwm` and a reserve `R` passes
     * `hwm + R`, so it never issues a number outside its reserve, whatever
     * the page's counter (see {@link RefHwm.allocate}). Never touches the DOM.
     */
    readonly refNumberFor:  (el: Element, hwm: number, ceiling: number) => number | undefined
    /** The live, connected element numbered `n`, or why there is none. Never deletes entries. */
    readonly elementForRef: (n: number) => RefLookup
}

/**
 * The ISOLATED world's `globalThis` as injected functions see it. A page
 * open since before an update may also hold an older build's data-only
 * `__csc_ref_registry__v2`; only its `counter` is read (by
 * `installRefRegistry`).
 */
export type RefRegistryHost = typeof globalThis & {
    __csc_ref_registry__v3?: RefRegistry
    __csc_ref_registry__v2?: { counter?: unknown }
};

/**
 * What an allocating injected function (`find`, `read_page`) returns when
 * the page has no registry yet. It has numbered nothing and touched nothing.
 */
export interface RefRegistryMissing { registryMissing: true }

const nothingNumberedErrors = new WeakSet<object>();

/**
 * Mark `err`, thrown by an allocating call's `run` (see
 * {@link RefHwm.allocate}), as thrown when the page provably numbered
 * nothing, so the mark is not raised by the call's reserve. Returns `err`
 * (a thrown non-object cannot be marked).
 */
export function nothingNumbered<E>(err: E): E {
    if(isObject(err)) {
        nothingNumberedErrors.add(err);
    }
    return err;
}

/** Whether `err` was marked by {@link nothingNumbered}. */
export function isNothingNumbered(err: unknown): boolean {
    return isObject(err) && nothingNumberedErrors.has(err);
}

function isObject(value: unknown): value is object {
    return typeof value === 'object' && value !== null;
}

/**
 * The error for a well-formed ref whose element the page could not return:
 * `ref_stale` when the number was issued in some tab (`N <= issuedUpTo`),
 * `ref_unknown` when it never was.
 *
 * `issuedUpTo` is {@link RefHwm.get} after the page's returned counter has
 * been folded in (see {@link RefHwm.observe}).
 */
export function refMissError(
    location: string,
    refId: string,
    tabId: number,
    issuedUpTo: number,
    reason: RefMissReason
): RefStaleError | RefUnknownError {
    if(refNumber(refId) <= issuedUpTo) {
        return new RefStaleError(
            `${location}: ref "${refId}" is stale — it does not name an element on this tab's current page (removed, navigated away, or issued in another tab); use read_page or find to get a current ref`,
            { ref: refId, tabId, reason }
        );
    }
    return new RefUnknownError(
        `${location}: ref "${refId}" was never issued`,
        { ref: refId, tabId }
    );
}
