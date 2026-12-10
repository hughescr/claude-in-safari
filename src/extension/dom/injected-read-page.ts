/**
 * ISOLATED-world injected function for `read_page`.
 *
 * IMPORTANT: This function is converted to a string by the browser at
 * `scripting.executeScript({ func })` time and re-evaluated in the extension's
 * ISOLATED content-script world (NOT the page's main world). That means:
 *   - It must be self-contained: no closure references, no external imports.
 *   - It must serialize cleanly: no `new Function`, no template strings that
 *     produce runtime-only constructs the bundler might not preserve.
 *   - The Bun bundler emits a regular `function` declaration; `func.toString()`
 *     in MV3 returns the source as written, which the browser then injects as
 *     a script. We deliberately keep the body verbose and dependency-free.
 *
 * Output shape mirrors the upstream `read_page` accessibility tree:
 *   { tagName, role, name, ref_id, value?, attributes, children: [...] }
 *
 * `ref_id`s are allocated locally as `inj_<N>` via the ISOLATED-world WeakMap
 * registry. The handler in `dom/handlers.ts` rewrites these to globally-unique
 * `ref_M` values via the background-side ref-map before returning to the caller.
 *
 * DOM mutation policy: this function MUST NOT stamp any attributes onto
 * walked elements. Element identity is tracked by the WeakMap registry
 * (`globalThis.__csc_ref_registry__v1`). Page-side `MutationObserver`s
 * (analytics, auto-instrumentation) must never fire due to a `read_page` call.
 *
 * Registry: `globalThis.__csc_ref_registry__v1` is a lazily-initialised object
 * shared between all `executeScript({ world: 'ISOLATED' })` invocations on the
 * same page (see `injected-find.ts` for the canonical description). Both `find`
 * and `read_page` share the same registry so refs allocated by `find` are
 * resolvable by `read_page(ref_id=...)`.
 *
 * Security note: the ISOLATED world's `globalThis` is completely separate from
 * the page's `window`. Page-world JS cannot read or write to this registry —
 * eliminating both the pre-plant attack (`??=` override before our injection
 * runs) and post-tamper attacks (writing to `idToRef`, observing `counter`).
 * DOM walking is unaffected because both worlds share the live DOM tree.
 */

/** Args passed to the injected function. */
export interface InjectedReadPageArgs {
    depth:            number
    filter:           'interactive' | 'all'
    maxChars:         number
    /**
     * Optional registry key (`inj_<N>`) pointing at the element the walk
     * should be re-rooted at. The handler in `dom/handlers.ts` resolves the
     * model-supplied `ref_id` through the per-tab ref-map and forwards the
     * stored registry key here — we never receive the raw `ref_id`. This keeps
     * the wire-level `ref_<digits>` namespace decoupled from the page-world
     * registry key namespace (`inj_<N>`); without this indirection a raw
     * `ref_42` key lookup never matches.
     *
     * The handler guarantees the value is an `inj_<N>` key produced by this
     * function or by `find`'s counterpart — never user-controlled input.
     */
    rootRefKey:       string | undefined
    /**
     * Plain mode, used only for the full-output second pass after a truncated
     * read. The walk registers no elements, emits no `refId` / `selector`
     * keys, and leaves the registry untouched (no generation bump, no
     * stale-entry deletion), so the first pass's refs still resolve.
     *
     * Plain mode also bounds itself: its size estimate counts attributes and
     * `value`, every attribute value is cut to 2,000 characters (with a
     * visible marker), and the walk stops at `plainDeadlineMs`.
     */
    plain?:           boolean
    /**
     * Plain mode only: time budget in ms, measured on the page-world clock
     * (`performance.now()`) from the start of the call. When it passes, the
     * walk stops and returns what it has collected, marked truncated.
     */
    plainDeadlineMs?: number
}

/**
 * Output node shape produced inside the page. `refId` and `selector` are
 * absent only in plain mode (`args.plain`).
 */
export interface InjectedReadPageNode {
    refId?:     string
    tagName:    string
    role:       string
    name:       string
    value?:     string
    selector?:  string
    attributes: Record<string, string>
    children:   InjectedReadPageNode[]
}

export interface InjectedReadPageResult {
    root:      InjectedReadPageNode | null
    truncated: boolean
    /** Total characters used (estimate). */
    chars:     number
    url:       string
    title:     string
    /**
     * Set by the page-world when the caller passed a `rootRefKey` (i.e. the
     * handler resolved a `ref_id`) but the element is no longer attached to
     * the DOM (GC'd or detached). The handler maps this to a wire-level
     * `InvalidRefError`.
     *
     * Critically: when this flag is set, the injected function MUST NOT walk
     * any other root. Falling back to `document.body` would silently widen
     * the read scope from "the resolved subtree" to "the entire page", which
     * the caller would not detect — they'd interpret the response as the
     * subtree they asked for. We surface the failure explicitly instead.
     */
    error?:    'element-not-found'
}

/**
 * The actual function injected into the page. Kept as a `function` declaration
 * (not arrow) so its `.toString()` is stable across engines.
 *
 * Note: ESLint's `consistent-function-scoping` complains when nested helpers
 * could be hoisted, but we deliberately keep them inside so the entire
 * payload remains a single self-contained function (the bundler emits one
 * top-level `function readPageInjected(args) { ... }` declaration that the
 * browser stringifies and re-evaluates in the target page).
 */
export function readPageInjected(args: InjectedReadPageArgs): InjectedReadPageResult {
    const interactiveTags = new Set([
        'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION',
        'LABEL', 'SUMMARY', 'DETAILS',
    ]);
    // Element-level skip-tags: these never appear as accessibility-tree nodes
    // and their descendant text is never aggregated into an ancestor's name
    // (L-FA / M-BB fix). Mirror of `injected-find.ts`'s `skipTags` so both
    // walkers agree on which tag names carry no surface-relevant content.
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    // ARIA-role allow-list for the `interactive` filter (M-04 expansion).
    // Includes the WAI-ARIA roles that imply user interaction. `div`/`span`/etc.
    // that carry one of these roles are picked up as interactive even though
    // their tag name is not in `interactiveTags`. Kept in lockstep with the
    // upstream Chrome connector's interactive-element heuristic so models
    // trained on that connector see the same surface here.
    const interactiveRoles = new Set([
        'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox',
        'menuitem', 'menuitemcheckbox', 'menuitemradio',
        'option', 'switch', 'tab', 'searchbox',
        'slider', 'spinbutton', 'treeitem',
    ]);

    const doc = globalThis.document;

    /**
     * Get or lazily initialise the ISOLATED-world WeakMap registry.
     *
     * Shared with `findInjected` via the same `globalThis.__csc_ref_registry__v1`
     * key. Both functions must use identical registry initialisation so refs
     * minted by `find` are resolvable by `read_page(ref_id=...)`.
     *
     * This `globalThis` is the extension content-script world's global — NOT the
     * page's `window`. Page-world JS cannot see or write to this registry. The
     * `??=` pre-plant attack (page writing `__csc_ref_registry__v1` before this
     * injection runs) is impossible because the two `globalThis` objects are
     * completely independent.
     *
     * Kept inside the function body so the entire payload is self-contained
     * under `.toString()` serialization.
     */
    // jscpd:ignore-start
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
         * every fresh `read_page` / `find` invocation. Entries capture the
         * current generation at allocation; resolvers reject lookups whose
         * captured generation is less than the current generation, even if
         * the underlying DOM element is still attached (the SPA-pushState
         * case where the element survives but the model's mental map of
         * the page is stale).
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
    // jscpd:ignore-end

    // Resolve the rootRefKey through the page-world registry. The key was
    // originally produced by this function or `findInjected`'s registerElement,
    // so its shape is `inj_<N>`. Because we control the key format end-to-end
    // — it's never user-controlled — we use it directly.
    //
    // IMPORTANT (N-05 / H-BC): the rootRefKey was allocated by a PRIOR walker
    // pass, so its captured generation is necessarily less than the new
    // generation we're about to bump to. Re-rooting via a prior ref is a
    // legitimate use (the model says "drill into this subtree"), NOT staleness.
    // So we resolve the rootRefKey FIRST against the pre-bump generation, and
    // only then bump. This way:
    //   - `read_page(ref_id=X)` re-roots correctly (X belongs to the
    //     previous generation, which is still considered valid here).
    //   - Subsequent ref consumers (form_input, click, …) go through
    //     `probeRefInjected` which sees the post-bump generation and
    //     correctly rejects refs from passes older than the current one.
    //
    // When `rootRefKey` is provided but the element is no longer attached
    // (page rerendered between the originating `read_page`/`find` and this
    // call, or GC'd), we MUST NOT silently fall back to `document.body`:
    // that would widen the read from "the resolved subtree" to "the entire
    // page" and the caller would have no way to tell they got the wrong
    // document slice. Surface an explicit `error: 'element-not-found'` instead;
    // the handler maps it to `InvalidRefError`.
    let seedRoot: Element;
    if(args.rootRefKey === undefined) {
        seedRoot = doc.body;
    } else {
        const entry = registry.idToRef.get(args.rootRefKey);
        const resolved = entry?.weakRef.deref() ?? null;
        if(!resolved?.isConnected) {
            // Drop the stale entry from the id→ref map so the WeakMap can
            // release the element and free memory. args.rootRefKey is always
            // defined here (we're in the else branch of the undefined check).
            // Plain mode never mutates the registry.
            if(args.plain !== true) {
                registry.idToRef.delete(args.rootRefKey);
            }
            return {
                root:      null,
                truncated: false,
                chars:     0,
                url:       doc.URL,
                title:     doc.title,
                error:     'element-not-found',
            };
        }
        seedRoot = resolved;
    }

    // Bump generation AFTER the rootRefKey resolution but BEFORE any new
    // allocations. New entries minted by `registerElement` below capture the
    // bumped value; refs from prior passes retain their old generation and
    // become stale to downstream consumers (form_input, click, etc.) that
    // resolve via `probeRefInjected`. Plain mode (full-output second pass)
    // skips the bump so the first pass's refs stay current.
    if(args.plain !== true) {
        registry.generation += 1;
    }
    // jscpd:ignore-start

    /**
     * Register `el` in the page-world WeakMap registry and return its `inj_<N>`
     * key. If already registered, refresh its generation to the current page
     * generation and return the existing key (element identity preserved).
     * No DOM mutation of any kind.
     *
     * Refreshing the generation on a re-register is correct: this walker pass
     * just discovered the element in the DOM, so by definition it's part of
     * the current model-visible page. The element's prior generation is
     * superseded.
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
    // jscpd:ignore-end

    /**
     * The `refId` / `selector` pair for a node: a fresh registry key in the
     * normal walk, nothing at all in plain mode (no registration, no keys).
     */
    function idFields(el: Element): { refId?: string, selector?: string } {
        if(args.plain === true) {
            return {};
        }
        const refId = registerElement(el);
        return { refId, selector: refId };
    }

    const charsRef = { value: 0 };
    const truncatedRef = { value: false };
    // Plain mode's time limit; the normal walk has none.
    const plainDeadlineAt = args.plain === true && args.plainDeadlineMs !== undefined
        ? globalThis.performance.now() + args.plainDeadlineMs
        : Number.POSITIVE_INFINITY;
    // Plain mode's cap on one attribute value (a `data:` URI in `src`/`href`
    // can run to megabytes).
    const PLAIN_ATTR_MAX = 2000;

    /**
     * Concatenate descendant text node values while skipping the contents of
     * `<script>`, `<style>`, `<noscript>`, and `<template>` elements (L-FA / M-BB fix).
     *
     * `Element.textContent` includes ALL descendant text — including the source
     * code of any `<script>` or `<style>` child. On real pages this meant the
     * accessibility tree's `name` strings carried entire CSS rules (MDN, NYT
     * masthead) and JS bootstrap blobs (Reddit, chatgpt.com). On logged-in
     * accounts with bootstrap JSON in `<script type="application/json">` this
     * could leak account state. This helper walks the descendants explicitly and
     * stops at any element whose tagName is in the skip-set, so only visible
     * text-node values reach the caller.
     *
     * Duplicated verbatim in `injected-find.ts` because both functions are
     * stringified via `func.toString()` and re-evaluated in the page world —
     * cross-function imports do not survive that round-trip.
     */
    // jscpd:ignore-start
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

    function getRole(el: Element): string {
        const explicit = el.getAttribute('role');
        if(explicit !== null && explicit !== '') {
            return explicit;
        }
        return el.tagName.toLowerCase();
    }

    // eslint-disable-next-line complexity, sonarjs/cognitive-complexity -- serialized via toString into the page world; cannot extract helpers across executeScript boundary
    function getName(el: Element): string {
        const aria = el.getAttribute('aria-label');
        if(aria !== null && aria !== '') {
            return aria;
        }
        const labelledBy = el.getAttribute('aria-labelledby');
        if(labelledBy !== null && labelledBy !== '') {
            // `aria-labelledby` is a *space-separated list of IDREFS*, not a
            // single id. The accessible name is the concatenation of the
            // referenced elements' text content, separated by spaces.
            // (See https://www.w3.org/TR/wai-aria-1.2/#aria-labelledby.)
            // Splitting on the ASCII whitespace class and dropping empties
            // matches the WHATWG / ARIA tokenization rule closely enough for
            // an accessible-name approximation.
            const parts: string[] = [];
            for(const id of labelledBy.split(/\s+/)) {
                if(id === '') {
                    continue;
                }
                const ref = doc.querySelector(`#${CSS.escape(id)}`);
                if(ref !== null) {
                    const text = textContentSkippingScripts(ref).trim();
                    if(text !== '') {
                        parts.push(text);
                    }
                }
            }
            if(parts.length > 0) {
                return parts.join(' ');
            }
        }
        if(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            const placeholder = el.getAttribute('placeholder');
            if(placeholder !== null && placeholder !== '') {
                return placeholder;
            }
        }
        const alt = el.getAttribute('alt');
        if(alt !== null && alt !== '') {
            return alt;
        }
        const title = el.getAttribute('title');
        if(title !== null && title !== '') {
            return title;
        }
        // Fall back to direct text content (first 80 chars). Use the
        // script/style-skipping helper so we don't bake inline CSS or JS
        // source into the accessibility tree name (L-FA / M-BB fix).
        const text = textContentSkippingScripts(el).trim();
        return text.length > 80 ? `${text.slice(0, 80)}…` : text;
    }

    function isInteractive(el: Element): boolean {
        if(interactiveTags.has(el.tagName)) {
            return true;
        }
        const role = el.getAttribute('role');
        if(role !== null && interactiveRoles.has(role)) {
            return true;
        }
        // onclick handler — check BOTH the HTML attribute (`onclick="..."`) AND
        // the JS property (`element.onclick = fn` assigned imperatively at
        // runtime, common in React/Vue/etc.). The attribute-only check misses
        // SPAs that attach handlers via the property and never reflect them
        // back into HTML. (M-04 expansion: catches GitHub Issues tab, civitai
        // image tiles, and similar div-with-handler patterns.)
        if(el.hasAttribute('onclick') || el.hasAttribute('tabindex')) {
            return true;
        }
        // boundary cast: `Element` doesn't declare `onclick` in `lib.dom.d.ts` — only `HTMLElement` / `SVGElement` do. Widen via Record so the runtime property access works on any element whose constructor assigns the field.
        const onclickProp = (el as unknown as Record<string, unknown>).onclick;
        if(onclickProp !== null && onclickProp !== undefined) {
            return true;
        }
        return false;
    }

    function collectAttrs(el: Element): Record<string, string> {
        const out: Record<string, string> = {};
        const interesting = ['id', 'name', 'type', 'href', 'src', 'placeholder', 'value', 'aria-label', 'role', 'alt', 'title'];
        for(const key of interesting) {
            const v = el.getAttribute(key);
            if(v !== null && v !== '') {
                out[key] = args.plain === true && v.length > PLAIN_ATTR_MAX
                    ? `${v.slice(0, PLAIN_ATTR_MAX)}…[cut: ${(v.length - PLAIN_ATTR_MAX).toString()} more chars]`
                    : v;
            }
        }
        return out;
    }

    function getValue(el: Element): string | undefined {
        if(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
            return el.value;
        }
        return undefined;
    }

    function approxSize(node: InjectedReadPageNode): number {
        // 32 bytes accounts for the JSON envelope overhead per node.
        const base = node.tagName.length
          + node.role.length
          + node.name.length
          + (node.selector?.length ?? 0)
          + 32;
        if(args.plain !== true) {
            return base;
        }
        // Plain mode also counts attributes (6 = quotes, colon, comma) and
        // value, so the full-output walk stops near its real size.
        let extra = node.value?.length ?? 0;
        for(const [key, v] of Object.entries(node.attributes)) {
            extra += key.length + v.length + 6;
        }
        return base + extra;
    }

    /**
     * Cheap pre-serialization estimate of how many chars an element's subtree
     * would add to the envelope (M-03 backstop).
     *
     * `approxSize` only measures the node we already built; the walker needs a
     * forward-looking estimate before recursing so it can bail before pushing
     * a child that would blow past `maxChars`. The estimate is intentionally
     * coarse — tag/role identifier overhead + a per-child constant — because
     * the goal is a soft pressure valve, not a precise byte count. The
     * handler-side fit (`fitInlineReadPage` in `dom/inline-fit.ts`)
     * provides the final guarantee that the tree JSON never exceeds
     * `maxChars` and the result fits the inline result limit.
     */
    function projectedNodeSize(el: Element): number {
        const tagLen = el.tagName.length;
        const role = el.getAttribute('role');
        const roleLen = role === null ? tagLen : role.length;
        // Per-child constant approximates serialized {refId,tagName,role,name,
        // attributes:{},children:[…]} overhead. ~50 chars per node is a tight
        // lower bound that matches the empirical median for small leaves.
        const childCount = el.children.length;
        return tagLen + roleLen + 32 + (childCount * 50);
    }

    /**
     * Iterate the immediate DOM children PLUS the immediate shadowRoot children
     * when the element hosts an open shadow tree (M-04 shadow DOM descent).
     *
     * Browsers fall into two camps:
     *  - Open shadow roots: `element.shadowRoot` is non-null and we can
     *    traverse children directly. This covers the bulk of design-system
     *    components (Lit, Stencil, FAST, web components frameworks that don't
     *    intentionally hide their internals).
     *  - Closed shadow roots: `element.shadowRoot` is null even though the
     *    element has a shadow tree. We can't see in. That's intentional and
     *    we respect it — refs into closed trees aren't resolvable through any
     *    cross-world bridge anyway.
     *
     * Refs minted for elements inside an open shadow tree resolve correctly
     * via the ISOLATED-world WeakMap registry (which keys by element identity,
     * not document position) so the Cluster 1 cross-world bridge handles them
     * transparently.
     */
    function iterDescendants(el: Element): Element[] {
        const out: Element[] = [...el.children];
        // boundary cast: `Element.shadowRoot` is in lib.dom.d.ts but TS can't always see it through our test FakeElement type — widen so the runtime null check guards.
        const shadowRoot = (el as unknown as { shadowRoot?: { children: ArrayLike<Element> | Iterable<Element> } | null }).shadowRoot;
        if(shadowRoot !== null && shadowRoot !== undefined) {
            for(const child of shadowRoot.children as Iterable<Element>) {
                out.push(child);
            }
        }
        return out;
    }

    // eslint-disable-next-line complexity, sonarjs/cognitive-complexity -- serialized via toString into the page world; cannot extract helpers across executeScript boundary
    function walk(el: Element, depthLeft: number): InjectedReadPageNode | null {
        if(truncatedRef.value) {
            return null;
        }
        // Drop SCRIPT / STYLE / NOSCRIPT / TEMPLATE elements from the walk
        // entirely (L-FA fix): these are not part of the accessibility tree
        // surface and their text content is never user-visible. Mirrors the
        // candidate-filter in `injected-find.ts` (line 245).
        if(skipTags.has(el.tagName)) {
            return null;
        }
        // Plain mode's time limit: stop and keep what was collected.
        if(args.plain === true && globalThis.performance.now() >= plainDeadlineAt) {
            truncatedRef.value = true;
            return null;
        }
        // Pre-estimate: if even the most optimistic projection of this element
        // would push us past `maxChars`, mark truncated and bail before doing
        // any registry allocation or attribute collection (M-03). The walker
        // already checks `charsRef.value > args.maxChars` after pushing each
        // node, but that's reactive — by the time we notice we've already
        // serialized 70k chars for a 30k budget. The pre-check makes the
        // budget binding instead of advisory.
        if(charsRef.value + projectedNodeSize(el) > args.maxChars) {
            truncatedRef.value = true;
            return null;
        }
        if(args.filter === 'interactive' && !isInteractive(el)) {
            // Skip non-interactive but still descend — interactive descendants
            // are still relevant. Shadow-root descendants traverse the same way.
            const children: InjectedReadPageNode[] = [];
            if(depthLeft > 0) {
                for(const child of iterDescendants(el)) {
                    const n = walk(child, depthLeft - 1);
                    if(n !== null) {
                        children.push(n);
                    }
                    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive guard: truncatedRef.value is mutated by nested walk calls; type narrowing misses indirect mutation
                    if(truncatedRef.value) {
                        break;
                    }
                }
            }
            // If no interactive descendants, drop this branch entirely.
            if(children.length === 0) {
                return null;
            }
            // Otherwise, surface a thin wrapper so the tree stays connected.
            const node: InjectedReadPageNode = {
                ...idFields(el),
                // tagName is emitted verbatim (DOM `el.tagName` is already
                // UPPER-case for HTML elements) so the wire shape matches the
                // contract fixtures and a case-sensitive chrome-trained client.
                tagName:    el.tagName,
                role:       getRole(el),
                name:       '',
                attributes: {},
                children,
            };
            charsRef.value += approxSize(node);
            if(charsRef.value > args.maxChars) {
                truncatedRef.value = true;
            }
            return node;
        }

        const node: InjectedReadPageNode = {
            ...idFields(el),
            // tagName is emitted verbatim (DOM `el.tagName` is already
            // UPPER-case for HTML elements) so the wire shape matches the
            // contract fixtures and a case-sensitive chrome-trained client.
            tagName:    el.tagName,
            role:       getRole(el),
            name:       getName(el),
            attributes: collectAttrs(el),
            children:   [],
        };
        const value = getValue(el);
        if(value !== undefined) {
            node.value = value;
        }

        charsRef.value += approxSize(node);
        if(charsRef.value > args.maxChars) {
            truncatedRef.value = true;
            return node;
        }

        if(depthLeft > 0) {
            for(const child of iterDescendants(el)) {
                const n = walk(child, depthLeft - 1);
                if(n !== null) {
                    node.children.push(n);
                }
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive guard: truncatedRef.value is mutated by nested walk calls; type narrowing misses indirect mutation
                if(truncatedRef.value) {
                    break;
                }
            }
        }
        return node;
    }

    const tree = walk(seedRoot, args.depth);
    return {
        root:      tree,
        truncated: truncatedRef.value,
        chars:     charsRef.value,
        url:       doc.URL,
        title:     doc.title,
    };
}
