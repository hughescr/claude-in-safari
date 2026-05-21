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
export interface ProbeRefArgs {
    refKey: string
}

/** Result of {@link probeRefInjected}. */
export interface ProbeRefResult {
    /**
     * `true` if the registry has a live `Element` for `refKey` and the
     * element is currently connected to the document (`isConnected`),
     * `false` otherwise. A `false` result means the ref is stale —
     * background callers map it to `RefStaleError`.
     */
    found: boolean
    /**
     * Element role (the `role` attribute if present, else `tagName.toLowerCase()`).
     * Used by Swift's HID fast-path to log/diagnose what was being clicked.
     * Omitted when `found` is false.
     */
    role?: string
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
 * no captured closures, and the registry-init block is inlined. The block
 * MUST stay in lockstep with the matching blocks in `injected-find.ts` and
 * `injected-read-page.ts` — if a future change alters the registry shape,
 * update ALL THREE sites together.
 *
 * Returns `{found:false}` for any of these cases (the handler maps them
 * uniformly to `RefStaleError`):
 *   - registry has never been initialised on this page (no prior `find`
 *     / `read_page` call), so the lookup is `undefined`
 *   - the WeakRef has been GC'd (element was removed from the DOM and
 *     no other reference held it)
 *   - the element is still in the WeakRef but `isConnected === false`
 *     (detached subtree)
 */
export function probeRefInjected(args: ProbeRefArgs): ProbeRefResult {
    interface Registry {
        elToId:  WeakMap<Element, string>
        idToRef: Map<string, WeakRef<Element>>
        counter: number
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
        return { found: false };
    }
    const weakRef = registry.idToRef.get(args.refKey);
    const el = weakRef?.deref() ?? null;
    if(el?.isConnected !== true) {
        // Drop the stale entry so the WeakMap can release the element and
        // free memory. (Re-allocations always overwrite, so dropping here
        // is safe even for legitimate races.)
        if(weakRef !== undefined) {
            registry.idToRef.delete(args.refKey);
        }
        return { found: false };
    }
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
