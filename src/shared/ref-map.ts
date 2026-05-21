/**
 * Cross-module ref-map types.
 *
 * `read_page` and `find` allocate `ref_id` strings (e.g. `ref_1`) that subsequent
 * tools (`form_input`, `computer.scroll_to`, …) use to point back at a specific
 * DOM element. The ref-map is a per-tab `Map<ref_id, CSS-selector>` that the
 * background service worker owns.
 *
 * The map types live in `shared` rather than in `ext-dom` because both
 * `ext-dom` (allocator) and `ext-input` (consumer) depend on them; per the
 * boundaries config these two modules can only share via `shared`.
 *
 * The actual storage instance lives in `src/extension/dom/ref-map.ts` (a
 * module-level singleton). This file is purely a contract.
 */

import { InvalidRefError } from '../errors';

/**
 * Strict allowlist for `ref_id` strings the per-tab ref-map allocates.
 *
 * The format is `ref_<digits>` (see `RefMapImpl.allocate`). Every per-tool
 * handler that accepts a model-supplied `ref` / `ref_id` MUST validate against
 * this regex before the value flows anywhere near a WeakMap registry key or
 * CSS-selector literal — without it, a payload like `'x"],*[id="'` could be
 * forwarded into a querySelector call or used to forge a registry key lookup,
 * re-rooting the handler (read_page, click, form_input, …) at any element on
 * the page. The risk is **injection** with the same blast radius as arbitrary
 * `querySelector(<attacker-controlled>)`.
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
 * A ref entry resolves a `ref_id` allocated by `read_page` / `find` back to a
 * CSS selector that can be re-resolved on the page's current DOM.
 *
 * We deliberately store a serializable selector rather than a live element
 * handle — the background worker can be terminated and reloaded by Safari at
 * any time, and a serializable string survives the round-trip (lossy: if the
 * page's DOM has changed the lookup may miss; that's acceptable).
 */
export interface RefEntry {
    /** Stable id, e.g. `ref_1`. */
    refId:       string
    /** CSS selector that locates this element on the current DOM. */
    selector:    string
    /** Allocation timestamp (Date.now()). Used for eviction and TTL policies. */
    allocatedAt: number
    /**
     * Generation counter at allocation time (N-05 / H-BC).
     *
     * Each fresh `read_page` / `find` walker pass bumps the scope's generation
     * before allocating any refs, so all refs from one pass share the same
     * generation. After a subsequent pass bumps the counter again, refs from
     * the prior pass become stale even if the DOM element they pointed at
     * survived a pushState transition (no navigation event fires to wipe the
     * registry, but the model's mental model of the page is out of date).
     *
     * The wire-level `ref_<digits>` string format is unchanged — generation
     * travels in entry metadata, not in the string. See `REF_ID_PATTERN`.
     */
    generation:  number
}

/**
 * Per-(tab, mcpUuid) ref-map API. Implementations live in
 * `src/extension/dom/ref-map.ts` and bind to a module-level singleton.
 */
export interface RefMap {
    /** Allocate the next `ref_N` id for this (tab, mcpUuid). */
    allocate(tabId: number, mcpUuid: string, selector: string): RefEntry
    /** Allocate multiple refs for a (tabId, mcpUuid) scope in one call. */
    allocateBatch(tabId: number, mcpUuid: string, selectors: string[]): RefEntry[]
    /** Resolve a ref_id to its selector for a given (tab, mcpUuid); returns undefined if unknown. */
    resolve(tabId: number, mcpUuid: string, refId: string): RefEntry | undefined
    /**
     * Bump the generation counter for a (tab, mcpUuid) scope (N-05 / H-BC).
     * Called by handlers at the start of every fresh `read_page` / `find`
     * walker pass, before any refs are allocated. All refs allocated after
     * the bump share the new generation; refs allocated prior to the bump
     * are now stale and the cross-world bridge MUST reject lookups against
     * them with `ref_stale` even if the underlying DOM element survived.
     */
    bumpGeneration(tabId: number, mcpUuid: string): number
    /** Drop all refs for a tab (e.g. on navigation, tabs.onRemoved). */
    clearTab(tabId: number): void
    /** Drop all refs for a specific (tab, mcpUuid) scope (e.g. on new find from same MCP). */
    clearScope(tabId: number, mcpUuid: string): void
    /** Test introspection: number of refs allocated for a tab (optionally scoped to one mcpUuid). */
    size(tabId: number, mcpUuid?: string): number
}
