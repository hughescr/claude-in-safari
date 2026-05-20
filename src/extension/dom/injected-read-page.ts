/**
 * Page-world injected function for `read_page`.
 *
 * IMPORTANT: This function is converted to a string by the browser at
 * `scripting.executeScript({ func })` time and re-evaluated in the target
 * page's main world. That means:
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
 * `ref_id`s are allocated locally as `injected_N`. The handler in
 * `dom/handlers.ts` rewrites these to globally-unique `ref_M` values via the
 * background-side ref-map before returning to the caller.
 */

/** Args passed to the injected function. */
export interface InjectedReadPageArgs {
    depth:        number
    filter:       'interactive' | 'all'
    maxChars:     number
    /**
     * Optional resolved CSS selector pointing at the element the walk should
     * be re-rooted at. The handler in `dom/handlers.ts` resolves the
     * model-supplied `ref_id` through the per-tab ref-map and forwards the
     * stored selector here — we never receive the raw `ref_id`. This keeps
     * the wire-level `ref_<digits>` namespace decoupled from the page-world
     * `data-claude-ref` attribute namespace (`inj_<base36>_<N>`); without
     * this indirection a `[data-claude-ref="ref_42"]` lookup never matches.
     *
     * The handler guarantees the selector format (`[data-claude-ref="..."]`)
     * — the value is one we ourselves stamped, never user-controlled.
     */
    rootSelector: string | undefined
    /** Per-call seed so re-injection produces different ids if needed. */
    idPrefix:     string
}

/** Output node shape produced inside the page. */
export interface InjectedReadPageNode {
    refId:      string
    tagName:    string
    role:       string
    name:       string
    value?:     string
    selector:   string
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
     * Set by the page-world when the caller passed a `rootSelector` (i.e. the
     * handler resolved a `ref_id`) but the element is no longer attached to
     * the DOM. The handler maps this to a wire-level `InvalidRefError`.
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
    const interactiveRoles = new Set([
        'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox',
        'menuitem', 'option', 'switch', 'tab', 'searchbox',
    ]);

    const doc = globalThis.document;
    // The handler resolves the model-supplied `ref_id` through the per-tab
    // ref-map and passes us the stored selector. The selector was originally
    // produced by this very file's `makeSelector` (or by `find`'s
    // counterpart), so its shape is `[data-claude-ref="..."]` with a known
    // page-world id. Because we control the selector format end-to-end —
    // it's never user-controlled — we use it directly without re-escaping.
    //
    // When `rootSelector` is provided but the element is no longer attached
    // (page rerendered between the originating `read_page`/`find` and this
    // call), we MUST NOT silently fall back to `document.body`: that would
    // widen the read from "the resolved subtree" to "the entire page" and
    // the caller would have no way to tell they got the wrong document slice.
    // Surface an explicit `error: 'element-not-found'` instead; the handler
    // maps it to `InvalidRefError`.
    let seedRoot: Element;
    if(args.rootSelector === undefined) {
        seedRoot = doc.body;
    } else {
        const resolved = doc.querySelector(args.rootSelector);
        if(resolved === null) {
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

    const counterRef = { value: 0 };
    const charsRef = { value: 0 };
    const truncatedRef = { value: false };

    function getRole(el: Element): string {
        const explicit = el.getAttribute('role');
        if(explicit !== null && explicit !== '') {
            return explicit;
        }
        return el.tagName.toLowerCase();
    }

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
                    const text = (ref.textContent ?? '').trim();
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
        // Fall back to direct text content (first 80 chars).
        const text = (el.textContent ?? '').trim();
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
        if(el.hasAttribute('onclick') || el.hasAttribute('tabindex')) {
            return true;
        }
        return false;
    }

    function makeSelector(el: Element): string {
        const refId = `${args.idPrefix}_${counterRef.value.toString()}`;
        counterRef.value += 1;
        if(el instanceof HTMLElement) {
            el.dataset.claudeRef = refId;
        } else {
            // eslint-disable-next-line unicorn/prefer-dom-node-dataset -- non-HTMLElements (e.g. SVGElement) lack .dataset on older Safari; setAttribute is the portable fallback
            el.setAttribute('data-claude-ref', refId);
        }
        return `[data-claude-ref="${refId}"]`;
    }

    function collectAttrs(el: Element): Record<string, string> {
        const out: Record<string, string> = {};
        const interesting = ['id', 'name', 'type', 'href', 'src', 'placeholder', 'value', 'aria-label', 'role', 'alt', 'title'];
        for(const key of interesting) {
            const v = el.getAttribute(key);
            if(v !== null && v !== '') {
                out[key] = v;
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

    // eslint-disable-next-line unicorn/consistent-function-scoping -- see above; keep nested for executeScript serialization.
    function approxSize(node: InjectedReadPageNode): number {
        // 32 bytes accounts for the JSON envelope overhead per node.
        return node.tagName.length
          + node.role.length
          + node.name.length
          + node.selector.length
          + 32;
    }

    function walk(el: Element, depthLeft: number): InjectedReadPageNode | null {
        if(truncatedRef.value) {
            return null;
        }
        if(args.filter === 'interactive' && !isInteractive(el)) {
            // Skip non-interactive but still descend — interactive descendants
            // are still relevant.
            const children: InjectedReadPageNode[] = [];
            if(depthLeft > 0) {
                for(const child of el.children) {
                    const n = walk(child, depthLeft - 1);
                    if(n !== null) {
                        children.push(n);
                    }
                }
            }
            // If no interactive descendants, drop this branch entirely.
            if(children.length === 0) {
                return null;
            }
            // Otherwise, surface a thin wrapper so the tree stays connected.
            const selector = makeSelector(el);
            const node: InjectedReadPageNode = {
                refId:      selector,
                tagName:    el.tagName.toLowerCase(),
                role:       getRole(el),
                name:       '',
                selector,
                attributes: {},
                children,
            };
            charsRef.value += approxSize(node);
            if(charsRef.value > args.maxChars) {
                truncatedRef.value = true;
            }
            return node;
        }

        const selector = makeSelector(el);
        const node: InjectedReadPageNode = {
            refId:      selector,
            tagName:    el.tagName.toLowerCase(),
            role:       getRole(el),
            name:       getName(el),
            selector,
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
            for(const child of el.children) {
                const n = walk(child, depthLeft - 1);
                if(n !== null) {
                    node.children.push(n);
                }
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
