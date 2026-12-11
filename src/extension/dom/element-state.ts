/**
 * The live state of an element as `read_page` reports it: the `state` object
 * on a tree node. It is read from the element's properties, not from its
 * HTML attributes (a ticked checkbox whose `checked` attribute was never set
 * is `checked: true`), so two reads of one page can be compared to see what
 * an action changed.
 *
 * Every key is written only as stated here, so an ordinary element has no
 * `state` at all:
 *
 * - Form state: `checked` (always, for `<input>` checkbox and radio),
 *   `indeterminate`, `disabled` (the element matches `:disabled`, so a
 *   control inside `<fieldset disabled>` is included), `readonly`,
 *   `required`, `selectedText` and `multiple` (`<select>`), `invalid` with
 *   `validationMessage` (a form control that takes part in validation and
 *   fails it), and `contenteditable` (an editing host).
 * - ARIA state: the attributes in {@link ARIA_STATE_ATTRIBUTES}, under their
 *   full attribute names (`aria-expanded`, never `expanded`: the short names
 *   would collide with `disabled`, `checked` and `invalid` above), with the
 *   attribute's string value as it is, so `aria-expanded: "false"` is
 *   reported.
 * - Reachability: `focused` (the focused element, never `<body>` or
 *   `<html>`), `open` (always, for `<details>` and `<dialog>`), `inert` and
 *   `hidden` (the element is not rendered; a `display: contents` element only
 *   when its parent is: see {@link isNotRendered}).
 * - `scroll`: the position and size of the page on the tree's page root, and
 *   of every scrollable region.
 *
 * Every function here is a stateless top-level helper that the
 * inline-injected-helpers transform pastes into `readPageInjected`
 * (`tools/inline-injected-helpers.ts`); `cap` is the walk's text cap.
 */

/** The ARIA states `read_page` reports. */
const ARIA_STATE_ATTRIBUTES = [
    'aria-expanded', 'aria-selected', 'aria-checked', 'aria-pressed', 'aria-current',
    'aria-disabled', 'aria-invalid', 'aria-busy', 'aria-haspopup', 'aria-modal',
] as const;

type AriaStateAttribute = typeof ARIA_STATE_ATTRIBUTES[number];

/** A scroll position and the size of what it scrolls, in whole pixels. */
interface ScrollState {
    x:            number
    y:            number
    scrollWidth:  number
    scrollHeight: number
    clientWidth:  number
    clientHeight: number
}

/**
 * The key order of a `scroll` object, as {@link scrollMetrics} builds it. The
 * printers (`nodeFields`, `src/extension/dom/tree-lines.ts`) emit it in this
 * order whatever order the keys arrive in.
 */
export const SCROLL_KEY_ORDER = ['x', 'y', 'scrollWidth', 'scrollHeight', 'clientWidth', 'clientHeight'] as const satisfies readonly (keyof ScrollState)[];

/**
 * The key order of a `state` object, as {@link elementState} builds it: form
 * state, the ARIA states, reachability, then `scroll`. The printers emit it
 * in this order whatever order the keys arrive in (Safari returns nested
 * `executeScript` results with their keys in no fixed order).
 */
export const STATE_KEY_ORDER = [
    'checked', 'indeterminate', 'disabled', 'readonly', 'required', 'selectedText', 'multiple',
    'invalid', 'validationMessage', 'contenteditable',
    ...ARIA_STATE_ATTRIBUTES,
    'focused', 'open', 'inert', 'hidden', 'scroll',
] as const satisfies readonly (keyof ElementState)[];

/** `state` of a tree node; at least one key is present. */
export interface ElementState extends Partial<Record<AriaStateAttribute, string>> {
    checked?:           boolean
    indeterminate?:     true
    disabled?:          true
    readonly?:          true
    required?:          true
    selectedText?:      string | string[]
    multiple?:          true
    invalid?:           true
    validationMessage?: string
    contenteditable?:   true
    focused?:           true
    open?:              boolean
    inert?:             true
    hidden?:            true
    scroll?:            ScrollState
}

/** What one walk knows about the page, read once at its start. */
interface StateContext {
    /** The focused element, descending into open shadow roots; never `<body>` / `<html>`. */
    focused:  Element | null
    /** The element that stands for the page in the tree: `document.body`. */
    pageRoot: Element | null
    /** `document.scrollingElement`: what actually scrolls the page. */
    scroller: Element | null
}

/**
 * The element that has focus: `document.activeElement`, or when that hosts an
 * open shadow root with a focused element, that element, down the tree.
 * `null` for none, `<body>` or `<html>`.
 */
function focusedElement(doc: Document): Element | null {
    let active: Element | null = doc.activeElement ?? null;
    let inner = active?.shadowRoot?.activeElement ?? null;
    while(inner !== null) {
        active = inner;
        inner = active.shadowRoot?.activeElement ?? null;
    }
    return active === doc.body || active === doc.documentElement ? null : active;
}

/** The page-wide facts {@link elementState} needs, read once per walk. */
export function stateContext(doc: Document): StateContext {
    return { focused: focusedElement(doc), pageRoot: doc.body, scroller: doc.scrollingElement ?? null };
}

/** `checked` and `indeterminate` of a checkbox or radio button. */
function checkedState(el: Element, out: ElementState): void {
    if(el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        out.checked = el.checked;
        if(el.indeterminate) {
            out.indeterminate = true;
        }
    }
}

/** `disabled`, `readonly` and `required`. */
function controlState(el: Element, out: ElementState): void {
    if(el.matches(':disabled')) {
        out.disabled = true;
    }
    const writable = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    if(writable && el.readOnly) {
        out.readonly = true;
    }
    if((writable || el instanceof HTMLSelectElement) && el.required) {
        out.required = true;
    }
}

/** `selectedText` and `multiple` of a `<select>`. */
function selectState(el: Element, cap: (text: string) => string, out: ElementState): void {
    if(!(el instanceof HTMLSelectElement)) {
        return;
    }
    const texts = Array.from(el.selectedOptions, option => cap(option.text));
    if(el.multiple) {
        out.selectedText = texts;
        out.multiple = true;
    } else if(texts[0] !== undefined) {
        out.selectedText = texts[0];
    }
}

/** `invalid` and `validationMessage` of a form control that fails its constraints. */
function validityState(el: Element, cap: (text: string) => string, out: ElementState): void {
    const control = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
    if(control && el.willValidate && !el.validity.valid) {
        out.invalid = true;
        out.validationMessage = cap(el.validationMessage);
    }
}

/** `contenteditable`: the element's own attribute makes it an editing host (`inherit` and `false` do not). */
function editableState(el: Element, out: ElementState): void {
    const attribute = el.getAttribute('contenteditable')?.toLowerCase();
    if(attribute !== undefined && attribute !== 'false' && attribute !== 'inherit') {
        out.contenteditable = true;
    }
}

/** The `aria-*` states present on the element, with their attribute values. */
function ariaState(el: Element, cap: (text: string) => string, out: ElementState): void {
    for(const attribute of ARIA_STATE_ATTRIBUTES) {
        const value = el.getAttribute(attribute);
        if(value !== null) {
            out[attribute] = cap(value);
        }
    }
}

/** `Element.checkVisibility`, which an older engine or a test fake may lack. */
type CheckVisibility = (options: { visibilityProperty: boolean }) => boolean;

/**
 * True when `el` is not rendered. One `checkVisibility` call with
 * `visibilityProperty: true` answers false for an element with no box
 * (`display: none`, own or inherited; the `hidden` attribute; a closed
 * `<dialog>`), for `visibility: hidden` / `collapse`, and for content skipped
 * by `content-visibility: hidden` (the contents of a closed `<details>`, but
 * not its `<summary>`). It does not look at opacity, position, size, `inert`,
 * `aria-hidden` or overlap. A `display: contents` element has no box either
 * though its children render, so on a false answer (and only then) its
 * computed `display` is read: a `contents` element is hidden only when its
 * parent is, by this same rule, up through consecutive `contents` wrappers.
 * At the top of a shadow tree the parent is the shadow host
 * ({@link composedParent}), so a `display: contents` element or a `<slot>`
 * there is hidden when its host is.
 * An element without `checkVisibility` (itself or an ancestor) is not hidden.
 */
function isNotRendered(start: Element): boolean {
    let el: Element | null = start;
    while(el !== null) {
        const check = (el as { checkVisibility?: CheckVisibility }).checkVisibility;
        // No method: nothing can be said, so the element counts as rendered.
        const rendered = typeof check !== 'function' || check.call(el, { visibilityProperty: true });
        if(rendered) {
            return false;
        }
        if(globalThis.getComputedStyle(el).display !== 'contents') {
            return true;
        }
        el = composedParent(el);
    }
    return false;
}

/**
 * `el`'s parent element, or, for a top-level element of a shadow tree (whose
 * `parentElement` is null), the shadow root's host. `null` at the top of the
 * document or of a detached subtree.
 */
function composedParent(el: Element): Element | null {
    if(el.parentElement !== null) {
        return el.parentElement;
    }
    // A test fake may lack `getRootNode`; a real element always has it.
    if(typeof (el as { getRootNode?: unknown }).getRootNode !== 'function') {
        return null;
    }
    const root = el.getRootNode() as Node & { host?: unknown };
    // A shadow root is a document fragment (node type 11) with an element `host`.
    if(root === el || root.nodeType !== 11 || typeof root.host !== 'object' || root.host === null) {
        return null;
    }
    return root.host as Element;
}

/** `hidden`: the element is not rendered (see {@link isNotRendered}). */
function hiddenState(el: Element, out: ElementState): void {
    if(isNotRendered(el)) {
        out.hidden = true;
    }
}

/** `focused`, `open`, `inert` and `hidden`. */
function reachState(el: Element, ctx: StateContext, out: ElementState): void {
    if(el === ctx.focused) {
        out.focused = true;
    }
    if(el.tagName === 'DETAILS' || el.tagName === 'DIALOG') {
        out.open = Boolean((el as HTMLDetailsElement | HTMLDialogElement).open);
    }
    if((el as HTMLElement).inert) {
        out.inert = true;
    }
    hiddenState(el, out);
}

/** An `overflow` value that makes content larger than the box scrollable. */
function scrollsOnOverflow(overflow: string): boolean {
    return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
}

/**
 * True when `el` is a scrollable region: its content is larger than its box
 * and its computed `overflow` in that axis scrolls. The sizes are compared
 * first, so the computed style is read only for elements that overflow.
 */
function isScrollRegion(el: Element): boolean {
    const overflowsY = el.scrollHeight > el.clientHeight;
    const overflowsX = el.scrollWidth > el.clientWidth;
    if(!overflowsY && !overflowsX) {
        return false;
    }
    const style = globalThis.getComputedStyle(el);
    return (overflowsY && scrollsOnOverflow(style.overflowY)) || (overflowsX && scrollsOnOverflow(style.overflowX));
}

/** The scroll position and sizes of `el`, in whole pixels. */
function scrollMetrics(el: Element): ScrollState {
    return {
        x:            Math.round(el.scrollLeft),
        y:            Math.round(el.scrollTop),
        scrollWidth:  Math.round(el.scrollWidth),
        scrollHeight: Math.round(el.scrollHeight),
        clientWidth:  Math.round(el.clientWidth),
        clientHeight: Math.round(el.clientHeight),
    };
}

/** The `scroll` of the page root (always) or of a scrollable region; `undefined` for any other element. */
function scrollOf(el: Element, ctx: StateContext): ScrollState | undefined {
    if(el === ctx.pageRoot && ctx.scroller !== null) {
        return scrollMetrics(ctx.scroller);
    }
    return isScrollRegion(el) ? scrollMetrics(el) : undefined;
}

/** The `state` of `el`; `undefined` when it has no key. */
export function elementState(el: Element, ctx: StateContext, cap: (text: string) => string): ElementState | undefined {
    const out: ElementState = {};
    checkedState(el, out);
    controlState(el, out);
    selectState(el, cap, out);
    validityState(el, cap, out);
    editableState(el, out);
    ariaState(el, cap, out);
    reachState(el, ctx, out);
    const scroll = scrollOf(el, ctx);
    if(scroll !== undefined) {
        out.scroll = scroll;
    }
    return Object.keys(out).length === 0 ? undefined : out;
}
