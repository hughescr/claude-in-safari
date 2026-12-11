/**
 * ISOLATED-world injected function for `read_page`.
 *
 * IMPORTANT: This function is converted to a string by the browser at
 * `scripting.executeScript({ func })` time and re-evaluated in the extension's
 * ISOLATED content-script world (NOT the page's main world). That means:
 *   - It must be self-contained: the helpers it calls (`isNonContentTag`,
 *     `elementState`, `stateContext`) are pasted into its body by the inline-injected-helpers transform
 *     (`tools/inline-injected-helpers.ts`), which fails the build if any
 *     other module-scope reference is left.
 *   - It must serialize cleanly: no `new Function`, no template strings that
 *     produce runtime-only constructs the bundler might not preserve.
 *   - The Bun bundler emits a regular `function` declaration; `func.toString()`
 *     in MV3 returns the source as written, which the browser then injects as
 *     a script.
 *
 * Output shape mirrors the upstream `read_page` accessibility tree:
 *   { refId, tagName, role, name, value?, attributes, state?, children: [...] }
 *
 * `state` is the element's live state (form, ARIA, focus, scroll); it is
 * present only when it has a key. See `./element-state.ts`.
 *
 * `refId` is the element's permanent ref (`ref_<N>`) from the ISOLATED-world
 * registry `globalThis.__csc_ref_registry__v3` (`installRefRegistry`; see
 * `src/shared/refs.ts`), shared with `find` and every ref-consuming tool: an
 * element keeps its number across reads, a new element gets the next number
 * above both the registry counter and the global high-water mark `args.hwm`,
 * never above `args.hwm + args.maxRefs`. The tree goes to the caller as is; the handler only decides whether it fits
 * inline. With no registry on the page the function returns
 * `{ registryMissing: true }` and does nothing else.
 *
 * DOM mutation policy: this function MUST NOT stamp any attributes onto
 * walked elements. Page-side `MutationObserver`s (analytics,
 * auto-instrumentation) must never fire due to a `read_page` call.
 *
 * Security note: the ISOLATED world's `globalThis` is completely separate from
 * the page's `window`. Page-world JS cannot read or write to this registry.
 * DOM walking is unaffected because both worlds share the live DOM tree.
 */

import type { RefRegistry, RefRegistryHost, RefRegistryMissing } from '../../shared';
import { type ElementState, elementState, stateContext } from './element-state';
import { ATTRIBUTE_KEYS } from './node-key-order';
import { isNonContentTag } from './non-content-tags';

/** Args passed to the injected function. */
export interface InjectedReadPageArgs {
    depth:      number
    filter:     'interactive' | 'all'
    /**
     * Approximate size budget for the walk, in characters of tree JSON. The
     * walk stops (marked truncated) once its running estimate passes it; the
     * handler passes `FULL_OUTPUT_MAX` and makes the exact cut when it
     * serialises the tree.
     */
    maxChars:   number
    /** Ref number of the element to re-root the walk at (`read_page(ref_id)`). */
    rootRef:    number | undefined
    /** The global ref high-water mark; new numbers start above it. */
    hwm:        number
    /**
     * Time budget in ms, measured on the page-world clock
     * (`performance.now()`) from the start of the call. When it passes, the
     * walk stops and returns what it has collected, marked truncated.
     */
    deadlineMs: number
    /**
     * This call's reserve: it never issues a new number above
     * `hwm + maxRefs`, even when the page's counter is already above `hwm`
     * (a late call after newer turns numbered in this tab). The walk stops
     * (marked truncated) before it could, so a call that is given up on
     * (timed out) can never number outside its reserve.
     */
    maxRefs:    number
}

/** A tree node: exactly the wire shape the model receives. */
export interface InjectedReadPageNode {
    refId:      string
    tagName:    string
    role:       string
    name:       string
    value?:     string
    attributes: Record<string, string>
    /** Live element state; absent when the element has none (see `ElementState`). */
    state?:     ElementState
    children:   InjectedReadPageNode[]
}

export interface InjectedReadPageResult {
    root:       InjectedReadPageNode | null
    /** The walk stopped early (size budget or deadline). */
    truncated:  boolean
    url:        string
    title:      string
    /** The registry's counter after this call (highest number it has issued). */
    counter:    number
    /**
     * Identifies the document walked: its `performance.timeOrigin`. A new
     * document (a navigation or reload) has a new one; a document restored by
     * back/forward keeps its own.
     */
    documentId: number
    /**
     * Set when `rootRef` did not resolve to a connected element. The function
     * then walks nothing: falling back to `document.body` would silently widen
     * the read from the requested subtree to the whole page.
     */
    error?:     'element-not-found' | 'disconnected'
}

/** `s` with every run of whitespace turned into one space, and trimmed. */
function collapseWs(s: string): string {
    return s.replaceAll(/\s+/g, ' ').trim();
}

/**
 * Estimated JSON characters of one node without its children. Reads the
 * node as built, so it sees the capped `name`, `value` and attributes and
 * is as large as what is serialised.
 */
function approxSize(node: InjectedReadPageNode): number {
    // 40 covers the keys, quotes and brackets of the node's JSON; 6 per
    // attribute covers its quotes, colon and comma.
    let size = node.refId.length + node.tagName.length + node.role.length + node.name.length + 40;
    size += node.value?.length ?? 0;
    for(const [key, v] of Object.entries(node.attributes)) {
        size += key.length + v.length + 6;
    }
    // The JSON of `state` is measured exactly; 9 is the `,"state":` it adds.
    if(node.state !== undefined) {
        size += JSON.stringify(node.state).length + 9;
    }
    return size;
}

/**
 * The actual function injected into the page. Kept as a `function` declaration
 * (not arrow) so its `.toString()` is stable across engines. Its nested
 * helpers share the walk's state (budgets, deadline, registry); the
 * stateless ones live at module scope and are pasted in by the
 * inline-injected-helpers transform.
 */
export function readPageInjected(args: InjectedReadPageArgs): InjectedReadPageResult | RefRegistryMissing {
    // The page's ref registry (`installRefRegistry`). Without one, do
    // nothing: the handler installs it and calls again.
    const installed = (globalThis as RefRegistryHost).__csc_ref_registry__v3;
    if(installed === undefined) {
        return { registryMissing: true };
    }
    // A narrowed alias: the nested function declarations below cannot see
    // the narrowing of `installed`.
    const registry: RefRegistry = installed;

    const interactiveTags = new Set([
        'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION',
        'LABEL', 'SUMMARY', 'DETAILS',
    ]);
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

    // Re-root at `rootRef` when given. When it does not resolve we MUST NOT
    // fall back to `document.body`: that would widen the read from "the
    // requested subtree" to "the entire page" and the caller could not tell.
    let seedRoot: Element = doc.body;
    if(args.rootRef !== undefined) {
        const hit = registry.elementForRef(args.rootRef);
        if('reason' in hit) {
            return {
                root:       null,
                truncated:  false,
                url:        doc.URL,
                title:      doc.title,
                counter:    registry.counter,
                documentId: globalThis.performance.timeOrigin,
                error:      hit.reason,
            };
        }
        seedRoot = hit.el;
    }

    // Page-wide facts for each node's `state` (focus, the page scroller).
    const stateCtx = stateContext(doc);
    const charsRef = { value: 0 };
    const truncatedRef = { value: false };
    const deadlineAt = globalThis.performance.now() + args.deadlineMs;
    // No new number above this, whatever the page's counter: the call's
    // reserve is `maxRefs` numbers above the `hwm` it was given, absolute.
    const ceiling = args.hwm + args.maxRefs;

    /**
     * True when the node `walk(el, depthLeft)` may still be numbered within
     * `ceiling`. New numbers are issued consecutively from
     * `max(counter, hwm) + 1`, and each ancestor on the stack may still need
     * one number of its own (an `interactive` wrapper is numbered after its
     * children), so room is left for them; nodes that already have a number
     * only make this stricter than needed.
     */
    function refRoomFor(depthLeft: number): boolean {
        const ancestors = args.depth - depthLeft;
        return Math.max(registry.counter, args.hwm) + ancestors + 1 <= ceiling;
    }

    /**
     * `el`'s `ref_<N>`, numbering it if it has no number yet. `undefined`,
     * with the read marked truncated, when it would need a number above
     * `ceiling` (which {@link refRoomFor} leaves room against).
     */
    function refIdFor(el: Element): string | undefined {
        const n = registry.refNumberFor(el, args.hwm, ceiling);
        if(n === undefined) {
            truncatedRef.value = true;
            return undefined;
        }
        return `ref_${n.toString()}`;
    }
    // Cap on one attribute value, on `value`, and on every `name` source (a
    // `data:` URI in `src`/`href`, or a megabyte `<textarea>`, would otherwise
    // dominate the tree); the cut is marked visibly.
    const ATTR_MAX = 2000;
    // Bounds on the text collected for a name (see `collectText`). A name needs
    // at most `ATTR_MAX` characters of text, so collection stops once it has
    // them, and also after reading this many DOM nodes (elements + text nodes)
    // or this many characters of text-node values, whichever comes first. 1,000
    // nodes is far more than any real DOM needs to yield 80 characters; the
    // limits only bite on pathological subtrees (millions of empty or
    // whitespace-only nodes, a 100 MB whitespace text node), which then yield
    // the text found so far. Per walked node the work is thus constant, so the
    // deadline (checked between nodes) still bounds the whole walk.
    const NAME_NODES_MAX = 1000;
    const NAME_SCAN_MAX = 10_000;
    // At most this many IDREFs of an `aria-labelledby` are looked up (each
    // `querySelector` is linear in the document), and an id token longer than
    // `ATTR_MAX` is skipped as not a real id.
    const NAME_IDREFS_MAX = 32;
    // Marker of a name cut where the full length is not known (see
    // `nameFromLabelledBy`); `capText` gives the exact count when it can.
    const NAME_CUT_MARKER = '…[cut: more chars]';

    /** `s`, or its first `ATTR_MAX` chars plus a marker giving the exact number cut. */
    function capText(s: string): string {
        return s.length > ATTR_MAX
            ? `${s.slice(0, ATTR_MAX)}…[cut: ${(s.length - ATTR_MAX).toString()} more chars]`
            : s;
    }

    /**
     * The first `max` characters of the whitespace-collapsed, trimmed text of
     * `el`: of its whole subtree, or, when `ownOnly`, of its own direct child
     * text nodes only (the text inside child elements belongs to those
     * children, which the walk emits as nodes; each child element is a word
     * break, so `foo<b>bar</b>baz` is "foo baz"). `<script>`, `<style>`,
     * `<noscript>` and `<template>` contents are skipped (L-FA / M-BB fix);
     * `more` is true when the text is certainly longer than `max`. The work is
     * bounded: collection stops once more than `max` characters are gathered,
     * and in any case after `NAME_NODES_MAX` nodes (an element child skipped
     * for `ownOnly` counts as one) or `NAME_SCAN_MAX` characters of text-node
     * values. Each text node is sliced to the characters still in budget,
     * never pushed whole.
     *
     * `Element.textContent` includes ALL descendant text — including the source
     * code of any `<script>` or `<style>` child. On real pages this meant the
     * accessibility tree's `name` strings carried entire CSS rules (MDN, NYT
     * masthead) and JS bootstrap blobs (Reddit, chatgpt.com). On logged-in
     * accounts with bootstrap JSON in `<script type="application/json">` this
     * could leak account state. This helper walks the descendants explicitly and
     * stops at any element whose tagName is in the skip-set, so only visible
     * text-node values reach the caller.
     */
    function collectText(el: Element, max: number, ownOnly: boolean): { text: string, more: boolean } {
        // Whitespace-collapsed, never starting with a space and ending in at
        // most one.
        let acc = '';
        let nodesLeft = NAME_NODES_MAX;
        let scanLeft = NAME_SCAN_MAX;
        let done = false;
        function walkText(node: Node): void {
            nodesLeft -= 1;
            if(nodesLeft < 0 || scanLeft <= 0) {
                done = true;
                return;
            }
            if(node.nodeType === 3 /* Node.TEXT_NODE */) {
                const piece = (node.nodeValue ?? '').slice(0, scanLeft);
                scanLeft -= piece.length;
                // A run of whitespace is one space, and never two in a row
                // across text nodes, so `acc` starts at the text.
                const collapsed = piece.replaceAll(/\s+/g, ' ');
                acc += acc === '' || acc.endsWith(' ') ? collapsed.trimStart() : collapsed;
                done = acc.trimEnd().length > max;
                return;
            }
            if(node.nodeType !== 1 /* Node.ELEMENT_NODE */ || isNonContentTag((node as Element).tagName)) {
                return;
            }
            // Own text only: an element below `el` is not entered, but it
            // still separates the words on either side of it
            // (`foo<b>bar</b>baz` is "foo baz", not "foobaz").
            if(ownOnly && node !== el) {
                acc += acc === '' || acc.endsWith(' ') ? '' : ' ';
                return;
            }
            for(const child of (node as Element).childNodes) {
                walkText(child);
                if(done) {
                    return;
                }
            }
        }
        walkText(el);
        const text = acc.trim();
        return text.length > max ? { text: text.slice(0, max), more: true } : { text, more: false };
    }

    function getRole(el: Element): string {
        const explicit = el.getAttribute('role');
        if(explicit !== null && explicit !== '') {
            return explicit;
        }
        return el.tagName.toLowerCase();
    }

    /**
     * The name an `aria-labelledby` list yields: the referenced elements' text,
     * separated by spaces, cut at `ATTR_MAX` characters. Returns `''` when no
     * reference yields text.
     *
     * The list is a *space-separated list of IDREFS*, not a single id. The
     * accessible name is the concatenation of the referenced elements' text
     * content, separated by spaces.
     * (See https://www.w3.org/TR/wai-aria-1.2/#aria-labelledby.)
     * Tokenising on the whitespace class and dropping empties matches the
     * WHATWG / ARIA rule closely enough for an accessible-name approximation.
     *
     * Marker choice: the name is built from several subtrees whose full length
     * cannot be known without reading all of them (unbounded work), so unlike
     * `capText` the marker carries no count: `…[cut: more chars]`. It is added
     * when the text was cut at `ATTR_MAX`, or when the list had more than
     * `NAME_IDREFS_MAX` ids / the next id found no room left (those ids are
     * then unread, so the name may be incomplete).
     */
    function nameFromLabelledBy(labelledBy: string): string {
        const parts: string[] = [];
        let used = 0;
        let seen = 0;
        let more = false;
        for(const match of labelledBy.matchAll(/\S+/g)) {
            seen += 1;
            // Room left for this label's text, after the space that joins it.
            const room = ATTR_MAX - used - Math.min(parts.length, 1);
            more = seen > NAME_IDREFS_MAX || room <= 0;
            if(more) {
                break;
            }
            const collected = labelText(match[0], room);
            if(collected.text !== '') {
                used += collected.text.length + Math.min(parts.length, 1);
                parts.push(collected.text);
            }
            more = collected.more;
            if(more) {
                break;
            }
        }
        return more && parts.length > 0 ? `${parts.join(' ')}${NAME_CUT_MARKER}` : parts.join(' ');
    }

    /** The first `room` chars of the text of the element with id `id`, if there is one. */
    function labelText(id: string, room: number): { text: string, more: boolean } {
        const ref = id.length > ATTR_MAX ? null : doc.querySelector(`#${CSS.escape(id)}`);
        return ref === null ? { text: '', more: false } : collectText(ref, room, false);
    }

    /** The whitespace-collapsed, capped value of attribute `attr`, or `''` when it has none. */
    function labelAttr(el: Element, attr: string): string {
        const value = el.getAttribute(attr);
        return value === null ? '' : capText(collapseWs(value));
    }

    /**
     * The explicit label of `el` (`aria-label`, `aria-labelledby`,
     * `placeholder`, `alt`, `title`, in that order), or `''` when it has none.
     */
    function explicitLabel(el: Element): string {
        const aria = labelAttr(el, 'aria-label');
        if(aria !== '') {
            return aria;
        }
        const labelledBy = el.getAttribute('aria-labelledby');
        if(labelledBy !== null && labelledBy !== '') {
            const fromRefs = nameFromLabelledBy(labelledBy);
            if(fromRefs !== '') {
                return fromRefs;
            }
        }
        const placeholder = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? labelAttr(el, 'placeholder') : '';
        for(const label of [placeholder, labelAttr(el, 'alt'), labelAttr(el, 'title')]) {
            if(label !== '') {
                return label;
            }
        }
        return '';
    }

    /**
     * The text name of `el`, used when it has no explicit label. A control or
     * other interactive element (`isInteractive`) is named by the text of its
     * whole subtree, since its label often sits in a child `<span>`; so is any
     * element whose children are not walked (`childrenWalked` false), since
     * nothing else carries the text below it. Any other element is named by
     * its own text alone (its direct child text nodes, a child element being a
     * word break), because its child elements are nodes of the tree that carry
     * their own text. Whitespace-collapsed, first 80 chars. The script/style
     * skipping, bounded helper keeps inline CSS or JS source out of the name
     * (L-FA / M-BB fix) and never reads a whole subtree for 80 characters.
     */
    function textName(el: Element, childrenWalked: boolean): string {
        const { text, more } = collectText(el, 80, childrenWalked && !isInteractive(el));
        return more ? `${text}…` : text;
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
        for(const key of ATTRIBUTE_KEYS) {
            const v = el.getAttribute(key);
            if(v !== null && v !== '') {
                out[key] = capText(v);
            }
        }
        return out;
    }

    function getValue(el: Element): string | undefined {
        if(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
            return capText(el.value);
        }
        return undefined;
    }

    /**
     * Cheap pre-serialization estimate of how many chars an element's subtree
     * would add (M-03 backstop), so the walker bails before numbering and
     * building a node that would blow past `maxChars`. Intentionally coarse;
     * the handler's serialisation makes the exact cut.
     */
    function projectedNodeSize(el: Element): number {
        const tagLen = el.tagName.length;
        const role = el.getAttribute('role');
        const roleLen = role === null ? tagLen : role.length;
        // Per-child constant approximates serialized {refId,tagName,role,name,
        // attributes:{},children:[…]} overhead. ~50 chars per node is a tight
        // lower bound that matches the empirical median for small leaves. It
        // leaves out `state`, which is unknown before the node is built:
        // `charge` counts it (`approxSize`) as soon as the node exists, and
        // the node's children are not walked once that passes the budget.
        // Shadow-tree children are walked like light-DOM ones, so they count:
        // that keeps the child list `iterDescendants` copies within the budget.
        const childCount = el.children.length + (shadowChildren(el)?.length ?? 0);
        return tagLen + roleLen + 32 + (childCount * 50);
    }

    /** The children of `el`'s open shadow root, if it hosts one. */
    function shadowChildren(el: Element): (ArrayLike<Element> & Iterable<Element>) | undefined {
        // boundary cast: `Element.shadowRoot` is in lib.dom.d.ts but TS can't always see it through our test FakeElement type — widen so the runtime null check guards.
        const shadowRoot = (el as unknown as { shadowRoot?: { children: ArrayLike<Element> & Iterable<Element> } | null }).shadowRoot;
        return shadowRoot?.children;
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
     *    we respect it.
     *
     * Elements inside an open shadow tree are numbered like any other: the
     * registry keys by element identity, not document position.
     */
    function iterDescendants(el: Element): Element[] {
        const out: Element[] = [...el.children];
        const shadow = shadowChildren(el);
        if(shadow !== undefined) {
            for(const child of shadow) {
                out.push(child);
            }
        }
        return out;
    }

    /**
     * True when {@link walk} must not visit `el`. Marks the read truncated
     * when a budget (time, `maxChars`, `maxRefs`) ran out.
     */
    function mustSkip(el: Element, depthLeft: number): boolean {
        if(truncatedRef.value) {
            return true;
        }
        // Drop SCRIPT / STYLE / NOSCRIPT / TEMPLATE elements from the walk
        // entirely (L-FA fix): these are not part of the accessibility tree
        // surface and their text content is never user-visible. Mirrors the
        // candidate-filter in `injected-find.ts`.
        if(isNonContentTag(el.tagName)) {
            return true;
        }
        // Time limit: stop and keep what was collected.
        if(globalThis.performance.now() >= deadlineAt) {
            truncatedRef.value = true;
            return true;
        }
        // Pre-estimate: if even the most optimistic projection of this element
        // would push us past `maxChars`, mark truncated and bail before doing
        // any registry allocation or attribute collection (M-03). Likewise
        // stop before this node could be numbered past `maxRefs`.
        if(charsRef.value + projectedNodeSize(el) > args.maxChars || !refRoomFor(depthLeft)) {
            truncatedRef.value = true;
            return true;
        }
        return false;
    }

    /** Count `node` against `maxChars`; true (and the read marked truncated) when it ran past. */
    function charge(node: InjectedReadPageNode): boolean {
        charsRef.value += approxSize(node);
        if(charsRef.value > args.maxChars) {
            truncatedRef.value = true;
            return true;
        }
        return false;
    }

    /**
     * The walked children of `el` (light DOM, then its open shadow root),
     * until the read is truncated; `complete` is false when a child was left
     * unwalked (the depth limit, or a budget ran out before the last one).
     */
    function walkChildren(el: Element, depthLeft: number): { children: InjectedReadPageNode[], complete: boolean } {
        const children: InjectedReadPageNode[] = [];
        if(depthLeft <= 0) {
            return { children, complete: false };
        }
        const candidates = iterDescendants(el);
        for(const [i, child] of candidates.entries()) {
            const n = walk(child, depthLeft - 1);
            if(n !== null) {
                children.push(n);
            }
            if(truncatedRef.value) {
                return { children, complete: n !== null && i === candidates.length - 1 };
            }
        }
        return { children, complete: true };
    }

    /**
     * Charges `node` (built for `el`, named by `label` or, with none, by text
     * that assumed its children would be walked) and walks its children. When
     * they are not all walked, the text below `el` would be lost, so an
     * unlabelled node is named by the text of its whole subtree instead.
     */
    function completeNode(el: Element, node: InjectedReadPageNode, label: string, depthLeft: number): void {
        const walked = charge(node) ? undefined : walkChildren(el, depthLeft);
        node.children = walked?.children ?? [];
        if(label === '' && depthLeft > 0 && walked?.complete !== true) {
            node.name = textName(el, false);
        }
    }

    function walk(el: Element, depthLeft: number): InjectedReadPageNode | null {
        if(mustSkip(el, depthLeft)) {
            return null;
        }
        if(args.filter === 'interactive' && !isInteractive(el)) {
            // Skip non-interactive but still descend — interactive descendants
            // are still relevant. Shadow-root descendants traverse the same way.
            const { children } = walkChildren(el, depthLeft);
            // If no interactive descendants, drop this branch entirely.
            if(children.length === 0) {
                return null;
            }
            // Otherwise, surface a thin wrapper so the tree stays connected.
            // A wrapper that cannot be numbered is dropped with its subtree.
            const refId = refIdFor(el);
            if(refId === undefined) {
                return null;
            }
            const state = elementState(el, stateCtx, capText);
            const node: InjectedReadPageNode = {
                refId,
                // tagName is emitted verbatim (DOM `el.tagName` is already
                // UPPER-case for HTML elements) so the wire shape matches the
                // contract fixtures and a case-sensitive chrome-trained client.
                tagName:    el.tagName,
                role:       getRole(el),
                name:       '',
                attributes: {},
                ...(state === undefined ? {} : { state }),
                children,
            };
            charge(node);
            return node;
        }

        const refId = refIdFor(el);
        if(refId === undefined) {
            return null;
        }
        const value = getValue(el);
        const state = elementState(el, stateCtx, capText);
        const label = explicitLabel(el);
        // Key order matches `serializeTreeWithinBudget` (value before
        // attributes, state after them), so the inline tree and the saved
        // file serialise identically.
        const node: InjectedReadPageNode = {
            refId,
            // tagName is emitted verbatim (DOM `el.tagName` is already
            // UPPER-case for HTML elements) so the wire shape matches the
            // contract fixtures and a case-sensitive chrome-trained client.
            tagName:    el.tagName,
            role:       getRole(el),
            name:       label === '' ? textName(el, depthLeft > 0) : label,
            ...(value === undefined ? {} : { value }),
            attributes: collectAttrs(el),
            ...(state === undefined ? {} : { state }),
            children:   [],
        };
        completeNode(el, node, label, depthLeft);
        return node;
    }

    const tree = walk(seedRoot, args.depth);
    return {
        root:       tree,
        truncated:  truncatedRef.value,
        url:        doc.URL,
        title:      doc.title,
        counter:    registry.counter,
        documentId: globalThis.performance.timeOrigin,
    };
}
