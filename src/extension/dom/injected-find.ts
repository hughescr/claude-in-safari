/**
 * ISOLATED-world injected function for `find`.
 *
 * Walks visible text nodes and interactive elements, scoring each by:
 *   - exact match on innerText/aria-label/title/placeholder/alt → 100
 *   - prefix match                                                → 50
 *   - substring match                                             → 25
 *
 * Returns up to 20 best-scoring matches. Each match carries a registry key
 * (`inj_<N>`) allocated by the ISOLATED-world WeakMap registry, which the caller
 * maps into a stable global `ref_id` via the background ref-map. The registry
 * never mutates the DOM — no attributes are stamped on walked elements.
 *
 * Registry: `globalThis.__csc_ref_registry__v1` is a lazily-initialised object
 * shared between all `executeScript({ world: 'ISOLATED' })` invocations on the same
 * page. It holds:
 *   - `elToId: WeakMap<Element, string>` — Element → `inj_<N>` (avoids re-minting)
 *   - `idToRef: Map<string, WeakRef<Element>>` — `inj_<N>` → element (resolution)
 *   - `counter: number` — monotone counter for minting new IDs
 *
 * Security note: `executeScript` is invoked with `world: 'ISOLATED'`, so the
 * registry lives in the extension content-script world's `globalThis` — NOT the
 * page's `window`. Page-world JS has zero visibility into the ISOLATED world's
 * globals. This eliminates:
 *   - Pre-plant attacks: the page cannot write `globalThis.__csc_ref_registry__v1`
 *     before our `??=` runs (different `globalThis` object).
 *   - Post-tamper attacks: the page cannot write to `idToRef` or increment
 *     `counter` to make registry keys predictable.
 *   - Read-back leaks: the page cannot enumerate registered `inj_<N>` keys.
 * DOM walking works identically in ISOLATED world because both worlds share
 * the same live DOM tree — only the JS global scope is separate.
 */

export interface InjectedFindArgs {
    query: string
    limit: number
}

interface InjectedFindMatch {
    /**
     * Registry key produced by the page-world WeakMap registry (`inj_<N>`).
     * Used by the handler to store in the background ref-map; never a
     * `data-claude-ref` attribute selector — the DOM is never mutated.
     */
    refId:      string
    selector:   string
    tagName:    string
    text:       string
    role:       string
    attributes: Record<string, string>
    score:      number
}

export interface InjectedFindResult {
    matches: InjectedFindMatch[]
    total:   number
}

export function findInjected(args: InjectedFindArgs): InjectedFindResult {
    /**
     * Defense-in-depth query length cap (review pass #14 fix #3).
     *
     * The handler at `src/extension/dom/handlers.ts` already caps `find.query`
     * at 1024 chars at the wire boundary (`MAX_FIND_QUERY_LENGTH`). This
     * page-world cap is a redundant safety net for callers that bypass the
     * handler — direct `executeScript({ func: findInjected })` invocations
     * from a future test, the dispatch layer, or any code path that wires up
     * a custom registry without going through `parseFindParams`. Without it
     * an unbounded `args.query` would flow into `scoreString` which runs
     * once per visible element and computes `.toLowerCase().trim()` (linear
     * in the query length) plus `.startsWith` / `.includes` checks (also
     * linear). On a 10K-element page a 100 MB query is multi-second wall
     * time; the cap bounds peak per-element work to a few microseconds.
     *
     * Mirrors the wire-boundary value (1024 chars) so the two limits stay in
     * lockstep — if a future change loosens the wire cap, we want the
     * page-world to follow, and vice versa. They're documented as twins so
     * a mismatch is an obvious bug.
     *
     * Kept inside the function body (not module scope) so the entire function
     * is self-contained under `.toString()` page-world serialization — same
     * fix class as `PAGE_WORLD_VALUE_ARRAY_CAP` in `injected-form-input.ts`
     * (commit 9fb8951) and `javascriptInjected` helpers (commit b1e44e0).
     */
    // jscpd:ignore-start
    const PAGE_WORLD_QUERY_CAP = 1024;
    if(args.query.length > PAGE_WORLD_QUERY_CAP) {
        return { matches: [], total: 0 };
    }
    const interactiveTags = new Set([
        'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION',
        'LABEL', 'SUMMARY',
    ]);
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const doc = globalThis.document;
    const needle = args.query.toLowerCase().trim();
    if(needle === '') {
        return { matches: [], total: 0 };
    }

    /**
     * Get or lazily initialise the ISOLATED-world WeakMap registry.
     *
     * The registry key `__csc_ref_registry__v1` is stored on `globalThis`
     * (the extension content-script world's global — NOT the page's `window`).
     * Since all `executeScript({ world: 'ISOLATED' })` invocations run in the
     * same extension JS context, the registry persists between separate `find` /
     * `read_page` calls and survives until the page navigates or the extension
     * is reloaded.
     *
     * Page-world JS cannot see or write to this `globalThis` — the ISOLATED
     * world has a completely separate global scope from the page. The `??=`
     * pre-plant attack (page writing `__csc_ref_registry__v1` before this runs)
     * is impossible because the page's `window` and this `globalThis` are
     * different objects.
     *
     * Kept inside the function body so the entire payload is self-contained
     * under `.toString()` serialization (same discipline as PAGE_WORLD_QUERY_CAP
     * above).
     */
    interface RegistryEntry {
        weakRef:    WeakRef<Element>
        generation: number
    }
    interface Registry {
        elToId:     WeakMap<Element, string>
        idToRef:    Map<string, RegistryEntry>
        counter:    number
        /**
         * Per-page generation counter (N-05 / H-BC). Bumped at the start of
         * every fresh `find` / `read_page` invocation; resolvers reject refs
         * whose captured generation is less than the current value, even if
         * the underlying DOM element survived a pushState transition. See
         * the `injected-read-page.ts` registry comment for the full rationale.
         */
        generation: number
    }
    const REGISTRY_KEY = '__csc_ref_registry__v1';
    const gThis = globalThis as Record<string, unknown>;
    gThis[REGISTRY_KEY] ??= {
        elToId:     new WeakMap<Element, string>(),
        idToRef:    new Map<string, RegistryEntry>(),
        counter:    0,
        generation: 0,
    };
    const registry = gThis[REGISTRY_KEY] as Registry;
    // Bump the generation BEFORE allocating any refs in this pass. `find` has
    // no rootRefKey indirection (unlike `read_page`), so there's no
    // legitimate consumer of pre-bump refs in this function — we can bump
    // unconditionally at the start of the pass.
    registry.generation += 1;

    /**
     * Register `el` in the page-world WeakMap registry and return its `inj_<N>`
     * key. If the element has already been registered (from a previous `find` or
     * `read_page` call on this page), refresh its generation to the current
     * page generation and return the existing key — element identity is
     * preserved, but the entry now belongs to THIS walker pass.
     *
     * No DOM mutation — no `setAttribute`, no `dataset` writes, no
     * `data-claude-ref` attributes. Page-side `MutationObserver`s watching
     * attribute changes (Heap, Mixpanel auto-track, analytics that
     * auto-instrument) are never triggered.
     */
    function registerElement(el: Element): string {
        const existing = registry.elToId.get(el);
        if(existing !== undefined) {
            // Refresh the generation: the element is part of THIS pass's
            // discovered DOM, so it's valid for the current generation.
            const prior = registry.idToRef.get(existing);
            if(prior === undefined) {
                // elToId still had the mapping but idToRef's entry was
                // pruned (a prior staleness check dropped it). Re-create it.
                registry.idToRef.set(existing, { weakRef: new WeakRef(el), generation: registry.generation });
            } else {
                prior.generation = registry.generation;
            }
            return existing;
        }
        const id = `inj_${registry.counter.toString()}`;
        registry.counter += 1;
        registry.elToId.set(el, id);
        registry.idToRef.set(id, { weakRef: new WeakRef(el), generation: registry.generation });
        return id;
    }

    /**
     * Concatenate descendant text node values while skipping the contents of
     * `<script>`, `<style>`, `<noscript>`, and `<template>` elements (L-FA / M-BB fix).
     *
     * `Element.textContent` includes ALL descendant text — including the source
     * code of any `<script>` or `<style>` child. That's why `match.text` on
     * chatgpt.com began with the page's `__oai_logHTML` bootstrap blob: the
     * candidate `<div>` had a script-child whose source contained the needle.
     * This helper walks the descendants explicitly and stops at any element
     * whose tagName is in the skip-set, so only visible text-node values reach
     * the scoring function.
     *
     * The candidate filter at the call site (`if(skipTags.has(el.tagName))
     * continue;`) already prevents `<script>` / `<style>` elements from being
     * scored as candidates themselves; this helper closes the second leak —
     * an ancestor's text aggregation pulling in descendant script/style
     * source.
     *
     * Duplicated verbatim in `injected-read-page.ts` because both functions are
     * stringified via `func.toString()` and re-evaluated in the page world —
     * cross-function imports do not survive that round-trip.
     */
    function textContentSkippingScripts(el: Element): string {
        const parts: string[] = [];
        function walkText(node: Node): void {
            if(node.nodeType === 3 /* Node.TEXT_NODE */) {
                parts.push(node.nodeValue ?? '');
                return;
            }
            if(node.nodeType !== 1 /* Node.ELEMENT_NODE */) {
                return;
            }
            if(skipTags.has((node as Element).tagName)) {
                return;
            }
            for(const child of (node as Element).childNodes) {
                walkText(child);
            }
        }
        walkText(el);
        return parts.join('');
    }
    // jscpd:ignore-end

    function scoreString(haystack: string): number {
        const h = haystack.toLowerCase().trim();
        if(h === '') {
            return 0;
        }
        if(h === needle) {
            return 100;
        }
        if(h.startsWith(needle)) {
            return 50;
        }
        if(h.includes(needle)) {
            return 25;
        }
        return 0;
    }

    function scoreElement(el: Element): { score: number, text: string } {
        const candidates: string[] = [];
        // Use the script/style-skipping helper so an ancestor's text doesn't
        // pull in inline `<script>` or `<style>` source from descendants
        // (L-FA / M-BB fix). The candidate-filter at the call site already
        // prevents `<script>` / `<style>` from being scored as candidates
        // themselves; this guards the aggregation path.
        const text = textContentSkippingScripts(el).trim();
        candidates.push(text);
        const aria = el.getAttribute('aria-label');
        if(aria !== null) {
            candidates.push(aria);
        }
        const title = el.getAttribute('title');
        if(title !== null) {
            candidates.push(title);
        }
        const placeholder = el.getAttribute('placeholder');
        if(placeholder !== null) {
            candidates.push(placeholder);
        }
        const alt = el.getAttribute('alt');
        if(alt !== null) {
            candidates.push(alt);
        }

        let best = 0;
        let bestText = '';
        for(const c of candidates) {
            const s = scoreString(c);
            if(s > best) {
                best = s;
                bestText = c;
            }
        }
        const displayText = bestText === '' ? text : bestText;
        // Use code-point-aware slicing (spread → slice → join) so that a
        // surrogate pair straddling position 100 is never split into a lone
        // surrogate. The spread iterator yields Unicode scalar values, not
        // UTF-16 code units, so emoji and supplementary CJK are handled safely.
        // eslint-disable-next-line @typescript-eslint/no-misused-spread -- deliberate code-point-aware iteration via string iterator; surrogate-pair safety requires Unicode scalar values, not UTF-16 code units
        const codePoints = [...displayText];
        return { score: best, text: codePoints.length > 100 ? `${codePoints.slice(0, 100).join('')}…` : displayText };
    }

    const all = doc.body.querySelectorAll('*');

    function collectAttrs(el: Element): Record<string, string> {
        const out: Record<string, string> = {};
        for(const key of ['id', 'name', 'type', 'href', 'placeholder', 'aria-label']) {
            const v = el.getAttribute(key);
            if(v !== null && v !== '') {
                out[key] = v;
            }
        }
        return out;
    }

    /**
     * Scored candidate buffer: holds everything we'd consider returning,
     * but does NOT mutate the DOM. We materialize attributes / text up
     * front (cheap, read-only), then sort+slice, and only then register
     * survivors in the page-world WeakMap registry. The DOM is never
     * mutated — no attribute is ever set on any element.
     */
    interface ScoredCandidate {
        el:         Element
        tagName:    string
        text:       string
        role:       string
        attributes: Record<string, string>
        score:      number
    }
    const candidates: ScoredCandidate[] = [];

    for(const el of all) {
        if(skipTags.has(el.tagName)) {
            continue;
        }
        const result = scoreElement(el);
        if(result.score === 0) {
            continue;
        }
        // Prefer interactive elements: bump their score slightly.
        const isInteractive = interactiveTags.has(el.tagName) || el.getAttribute('role') !== null;
        const score = isInteractive ? result.score + 5 : result.score;
        candidates.push({
            el,
            // tagName is emitted verbatim (DOM `el.tagName` is already
            // UPPER-case for HTML elements) so the wire shape matches the
            // contract fixtures and a case-sensitive chrome-trained client.
            // `role` deliberately stays lower-case (the role fallback below).
            tagName:    el.tagName,
            text:       result.text,
            role:       el.getAttribute('role') ?? el.tagName.toLowerCase(),
            attributes: collectAttrs(el),
            score,
        });
    }

    candidates.sort((a, b) => b.score - a.score);
    const total = candidates.length;
    const survivors = candidates.slice(0, args.limit);
    // Register survivors in the page-world WeakMap registry. Pre-slice
    // candidates are read-only — the DOM is never mutated at any point.
    const matches: InjectedFindMatch[] = survivors.map((c) => {
        const refId = registerElement(c.el);
        return {
            refId,
            selector:   refId,
            tagName:    c.tagName,
            text:       c.text,
            role:       c.role,
            attributes: c.attributes,
            score:      c.score,
        };
    });
    return { matches, total };
}
