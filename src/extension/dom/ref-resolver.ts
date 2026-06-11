/**
 * Cross-world ref resolution bridge.
 *
 * Background: refs allocated by `read_page` / `find` live in the
 * ISOLATED-world `globalThis.__csc_ref_registry__v1` (a per-tab WeakMap
 * keyed by `inj_<N>` registry keys, see `injected-find.ts` and
 * `injected-read-page.ts`). Commits a9a3cf4 + b1929ec moved this registry
 * into the ISOLATED world for security: the page's `window` cannot read
 * or write to ISOLATED globals, which neutralises pre-plant and post-tamper
 * attacks on the registry.
 *
 * The consequence is that **any tool action that consumes a ref MUST execute
 * in the ISOLATED world**. The MAIN world has no visibility into the
 * registry, so a MAIN-world `document.querySelector("inj_<N>")` fails twice
 * over: `inj_<N>` is not valid CSS, and even if it were, the registry isn't
 * reachable from there.
 *
 * This module provides two things:
 *
 * 1. {@link probeRefInjected}: a tiny ISOLATED-world injected function that
 *    checks whether a `(refKey)` is currently resolvable to a connected
 *    element. The background-side ref handlers use it as a pre-flight to
 *    distinguish `ref_unknown` (no entry in the background `RefMap`) from
 *    `ref_stale` (entry exists, but the live DOM element is gone).
 *
 * 2. The {@link REGISTRY_INIT_INLINE_SNIPPET} source — the canonical
 *    initialisation block injected helpers inline (verbatim) so they all
 *    use the same `__csc_ref_registry__v1` shape. Kept as a const string
 *    in source comments for cross-file consistency; the actual inline
 *    blocks live inside each injected function because page-world
 *    serialisation cannot follow imports.
 *
 * ## Why probe is a separate, ref-only injection
 *
 * The action helpers ({@link clickInjected}, {@link formInputInjected},
 * etc.) each look up the registry themselves and report element-not-found
 * as a `ref_stale` reason. The dedicated probe exists for use sites that
 * need to make a routing decision BEFORE injecting the action (e.g. the
 * Swift HID fast-path wants the rect, not the synthetic-event result).
 *
 * Future ref-resolving entry points (e.g. a unified `resolveOnly` hop into
 * ISOLATED that returns `{tabId, x, y, rect, role}` for Swift) should land
 * here too.
 */

/**
 * Arguments passed to {@link probeRefInjected}. The handler guarantees
 * `refKey` is a registry key produced by `findInjected` /
 * `readPageInjected` (shape `inj_<N>`); it is never user-controlled input.
 */
interface ProbeRefArgs {
    refKey: string
}

/** Result of {@link probeRefInjected}. */
interface ProbeRefResult {
    /**
     * `true` if the registry has a live `Element` for `refKey`, the element
     * is currently connected to the document (`isConnected`), AND the
     * entry's generation matches the current registry generation. `false`
     * otherwise. A `false` result means the ref is stale — background
     * callers map it to `RefStaleError`.
     */
    found:   boolean
    /**
     * When `found` is false, identifies WHY the lookup failed (N-05 / H-BC):
     *   - `'disconnected'` — element is no longer attached to the document
     *     (or WeakRef GC'd). This is the original Cluster 1 staleness mode.
     *   - `'stale_generation'` — the entry exists and the element is still
     *     attached, but it was registered by a prior walker pass. The page
     *     survived a pushState transition without firing a navigation event,
     *     so the registry wasn't wiped. The ref must be re-issued by a fresh
     *     `read_page` / `find` to be valid again.
     *
     * Omitted when `found` is true. Travels through the wire envelope as
     * `data.reason` on `ref_stale` errors so callers can distinguish the
     * two failure modes; the top-level error `code` remains `ref_stale` for
     * backwards compatibility.
     */
    reason?: 'disconnected' | 'stale_generation'
    /**
     * Element role (the `role` attribute if present, else `tagName.toLowerCase()`).
     * Used by Swift's HID fast-path to log/diagnose what was being clicked.
     * Omitted when `found` is false.
     */
    role?:   string
    /**
     * Element bounding rect in viewport CSS pixels, computed AFTER calling
     * `element.scrollIntoView({block: 'center'})`. The center of this rect
     * is the click point Swift should target on the fast-path. Omitted
     * when `found` is false.
     */
    rect?: {
        x:      number
        y:      number
        width:  number
        height: number
    }
}

/**
 * ISOLATED-world injected resolver: looks up `refKey` in the registry,
 * scrolls the element into view, and returns its rect + role.
 *
 * Self-contained for `executeScript({ func })` serialisation: no imports,
 * no captured closures, and the registry-init block is inlined. The
 * `{elToId, idToRef, counter, generation}` registry shape — and the
 * `RegistryEntry` (`{weakRef, generation}`) entry shape — MUST stay in
 * lockstep with the matching inline blocks in `injected-find.ts`,
 * `injected-read-page.ts`, `input/injected-form-input.ts`,
 * `capture/injected-scroll.ts` (three sites), and `capture/computer.ts`.
 * If a future change alters the registry shape, update ALL of those sites
 * together.
 *
 * Returns `{found:false, reason}` for any of these cases (the handler maps
 * them uniformly to `RefStaleError`, surfacing `reason` as error data):
 *   - `'disconnected'` — registry has never been initialised on this page
 *     (no prior `find` / `read_page`), the WeakRef has been GC'd, or the
 *     element is detached (`isConnected === false`).
 *   - `'stale_generation'` (N-05 / H-BC) — the entry exists and the element
 *     is still attached, but a newer walker pass has bumped the registry
 *     generation past the entry's captured value. The page survived a
 *     pushState transition without a navigation event, so the registry was
 *     never wiped; the old ref still resolves to a live node but represents
 *     a stale view of the page.
 */
export function probeRefInjected(args: ProbeRefArgs): ProbeRefResult {
    // jscpd:ignore-start
    interface RegistryEntry {
        weakRef:    WeakRef<Element>
        generation: number
    }
    interface Registry {
        elToId:     WeakMap<Element, string>
        idToRef:    Map<string, RegistryEntry>
        counter:    number
        generation: number
    }
    const REGISTRY_KEY = '__csc_ref_registry__v1';
    const gThis = globalThis as Record<string, unknown>;
    // Note: we deliberately do NOT `??=` here. If the registry hasn't been
    // initialised this page has never had `find` / `read_page` run on it,
    // so the ref is definitionally stale (no key could ever have been
    // minted). Returning `found:false` lets the handler emit `ref_stale`
    // with a precise reason.
    const registry = gThis[REGISTRY_KEY] as Registry | undefined;
    if(registry === undefined) {
        return { found: false, reason: 'disconnected' };
    }
    const entry = registry.idToRef.get(args.refKey);
    const el = entry?.weakRef.deref() ?? null;
    if(entry === undefined || el?.isConnected !== true) {
        // Drop the stale entry so the WeakMap can release the element and
        // free memory. (Re-allocations always overwrite, so dropping here
        // is safe even for legitimate races.)
        if(entry !== undefined) {
            registry.idToRef.delete(args.refKey);
        }
        return { found: false, reason: 'disconnected' };
    }
    // Generation check (N-05 / H-BC): the element is still attached, but a
    // later `read_page` / `find` walker pass has bumped the registry's
    // generation past this entry's captured value. The page survived a
    // pushState transition without a navigation event, so the registry was
    // never wiped and the old `inj_<N>` key still resolves to a live node —
    // but it belongs to a stale view of the page. Treat it as stale so the
    // model re-issues `read_page` / `find` rather than acting on an outdated
    // ref. We do NOT prune the entry: a concurrent walker pass may be about
    // to re-register the same element and refresh its generation.
    if(entry.generation < registry.generation) {
        return { found: false, reason: 'stale_generation' };
    }
    // jscpd:ignore-end
    // Bring the element on-screen so the rect Swift uses for HID
    // targeting reflects a visible click point, not a clipped one
    // somewhere off-viewport. `block: 'center'` matches the synthetic
    // click path's behavior (see clickInjected) so the two paths target
    // identical rects for the same ref.
    el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const role = el.getAttribute('role') ?? el.tagName.toLowerCase();
    return {
        found: true,
        role,
        rect:  {
            x:      rect.left,
            y:      rect.top,
            width:  rect.width,
            height: rect.height,
        },
    };
}
