/**
 * ISOLATED-world injected function for `form_input`.
 *
 * Locates the element by its ref number in the ISOLATED-world registry
 * `globalThis.__csc_ref_registry__v3` (numbered by `find` / `read_page`; see
 * `src/shared/refs.ts`; with no registry on the page no ref was ever issued
 * there, so the ref is not found), then sets its value:
 *   - HTMLInputElement type=checkbox/radio  → element.checked = !!value
 *   - HTMLSelectElement (single-select)     → match by option.value first,
 *                                             then by option text content
 *   - HTMLSelectElement (multi-select)      → REPLACE semantics: every option
 *                                             whose value (or trimmed
 *                                             textContent) matches one of the
 *                                             requested values is selected,
 *                                             every other option is
 *                                             deselected. Both single-string
 *                                             and string-array `value`
 *                                             payloads are accepted; a single
 *                                             string is treated as a
 *                                             one-element array. Replace
 *                                             semantics is the most useful
 *                                             default for the model — it
 *                                             matches the mental model of
 *                                             "set the selection to X" rather
 *                                             than "toggle X into the
 *                                             selection".
 *   - HTMLInputElement / HTMLTextAreaElement → element.value = String(value)
 *
 * Always dispatches `input` and `change` events afterwards so React/Vue/etc.
 * controlled-input listeners pick up the change.
 *
 * Wire-protocol note: the `form_input` handler at the background layer
 * accepts `string | number | boolean | string[]` payloads (see
 * `parseFormInputParams` in `handlers.ts`). The `string[]` branch is a
 * Safari-specific schema extension over upstream `claude-in-chrome`
 * (`docs/PROTOCOL.md` "Safari-specific schema differences") so the multi-
 * select REPLACE-semantics path is reachable from the wire — without it
 * the array path here would be dead code.
 */

import type { RefLookup, RefRegistryHost } from '../../shared';

/**
 * Hard ceiling on `form_input.value: string[]` length (review pass #14
 * Security review). {@link formInputInjected} builds `new Set(requested)`
 * and walks every `<option>` against it; without a cap, a hostile or
 * buggy producer that hands us `value: [...10_000_000 strings]` would
 * blow service-worker memory before the request ever reached the page.
 *
 * 64 is comfortably above any realistic `<select multiple>` (the
 * largest real-world cases — country / time-zone pickers — top out at
 * ~250 options, and selecting more than a few of them at once is rare).
 * Pinning the cap below the realistic upper bound on legitimate use is
 * deliberate: above this size the array form is almost certainly a
 * mistake or an attack, and the InvalidParamsError lets the caller
 * notice and fall back to per-option calls.
 *
 * One value for both checks: the handler rejects a longer array at the wire
 * boundary (`parseFormInputParams`), and {@link formInputInjected} re-checks
 * it in the page as defense in depth (review pass #15 fix #2) for callers
 * that bypass the handler.
 */
export const MAX_FORM_INPUT_ARRAY_LENGTH = 64;

export interface InjectedFormInputArgs {
    /**
     * Ref number of the element to update (`N` of `ref_N`). Looked up in the
     * registry's `idToRef` map — never via `document.querySelector`.
     */
    ref:   number
    value: string | number | boolean | string[]
}

export interface InjectedFormInputResult {
    applied: boolean
    /**
     * Concrete value after coercion for round-tripping back to the caller.
     * For a single-select or text input this is the scalar value that was set.
     * For a multi-select success this is a comma-separated string of the
     * selected option values in DOM order. The string shape (rather than an
     * array) is intentional — the wire-protocol `form_input` handler types
     * `value` as a scalar, and the model's mental model only requires
     * "what's selected now" round-tripped back.
     */
    value:   string | number | boolean
    /**
     * Why nothing was applied. `'element-not-found'` / `'disconnected'` mean
     * the ref did not resolve; the handler turns those into `ref_stale` or
     * `ref_unknown`.
     */
    reason?: string
    /** The registry's counter (highest number it has issued). */
    counter: number
}

/**
 * `v` as a wire-protocol scalar: arrays (only reachable when a future caller
 * passes one through) are flattened to a comma-separated string for the
 * round-trip echo.
 */
function echoValue(v: string | number | boolean | string[]): string | number | boolean {
    return Array.isArray(v) ? v.join(',') : v;
}

/** Dispatch `input` and `change` so React/Vue/etc. controlled inputs see the change. */
function fireInputAndChange(target: Element): void {
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
}

/** Set an `<input>`: `checked = Boolean(value)` for a checkbox / radio, else `value = String(value)`. */
function setInput(el: HTMLInputElement, value: InjectedFormInputArgs['value'], counter: number): InjectedFormInputResult {
    if(el.type === 'checkbox' || el.type === 'radio') {
        const checked = Boolean(value);
        el.checked = checked;
        fireInputAndChange(el);
        return { applied: true, value: checked, counter };
    }
    const next = String(value);
    el.value = next;
    fireInputAndChange(el);
    return { applied: true, value: next, counter };
}

/**
 * Set a `<select multiple>`: REPLACE semantics — every option whose value or
 * trimmed text matches the requested set is selected, every other option is
 * deselected. A single-string `value` collapses into a one-element array so
 * the matching loop is uniform.
 *
 * **Two-pass discipline (review pass #14 fix #1).** A single-pass loop that
 * mutates `opt.selected` while it scans has a correctness bug on a no-match:
 * by the time we discover no option matched, every option has already been
 * set to `false`, clearing any pre-existing selection. The model would then
 * see `applied: false, reason: 'no-matching-option'` but the DOM would have
 * been silently mutated. Two-pass fixes this:
 *   1. Pre-pass: collect the indices of matching options without touching
 *      `selected`.
 *   2. If zero matches, return early — DOM is untouched.
 *   3. Otherwise mutate (select matches, deselect non-matches), then dispatch
 *      `input` + `change` (parity with the single-select branch).
 */
function setMultiSelect(el: HTMLSelectElement, value: InjectedFormInputArgs['value'], counter: number): InjectedFormInputResult {
    const options = [...el.options];
    const requested: string[] = Array.isArray(value) ? value : [String(value)];
    const wantSet = new Set(requested);
    const matchIndices: number[] = [];
    for(const [i, opt] of options.entries()) {
        const matchesByValue = wantSet.has(opt.value);
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive guard: textContent declared non-optional by DOM lib but can be null in page-world contexts
        const matchesByText = wantSet.has((opt.textContent ?? '').trim());
        if(matchesByValue || matchesByText) {
            matchIndices.push(i);
        }
    }
    if(matchIndices.length === 0) {
        return { applied: false, value: echoValue(value), reason: 'no-matching-option', counter };
    }
    const matchSet = new Set(matchIndices);
    for(const [i, opt] of options.entries()) {
        opt.selected = matchSet.has(i);
    }
    fireInputAndChange(el);
    const selectedValues = options.filter(o => o.selected).map(o => o.value);
    return { applied: true, value: selectedValues.join(','), counter };
}

/** Set a single-select `<select>`: match by option.value first, then by trimmed textContent. */
function setSingleSelect(el: HTMLSelectElement, value: InjectedFormInputArgs['value'], counter: number): InjectedFormInputResult {
    const options = [...el.options];
    const target = String(value);
    const byValue = options.find(o => o.value === target);
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive guard: textContent declared non-optional by DOM lib but can be null in page-world contexts
    const match = byValue ?? options.find(o => (o.textContent ?? '').trim() === target);
    if(match === undefined) {
        return { applied: false, value: echoValue(value), reason: 'no-matching-option', counter };
    }
    el.value = match.value;
    fireInputAndChange(el);
    return { applied: true, value: match.value, counter };
}

export function formInputInjected(args: InjectedFormInputArgs): InjectedFormInputResult {
    // This function only looks refs up, so the counter cannot change below.
    const registry = (globalThis as RefRegistryHost).__csc_ref_registry__v3;
    const counter = registry?.counter ?? 0;

    // Defense-in-depth: bail before any DOM walk if the value array is past
    // the cap. Without it an unbounded array would flow into the matching
    // loop, which runs `wantSet.has(...)` per option — a 1M-entry array
    // against a 1K-option `<select multiple>` is multi-second wall time.
    // Returning `{ applied: false, reason: 'value-array-too-long' }` mirrors
    // the other reject-early paths in this function (no DOM mutation, no
    // event dispatch).
    if(Array.isArray(args.value) && args.value.length > MAX_FORM_INPUT_ARRAY_LENGTH) {
        return { applied: false, value: echoValue(args.value), reason: 'value-array-too-long', counter };
    }
    const hit: RefLookup = registry?.elementForRef(args.ref) ?? { reason: 'element-not-found' };
    if('reason' in hit) {
        return { applied: false, value: echoValue(args.value), reason: hit.reason, counter };
    }
    const el: Element = hit.el;

    if(el instanceof HTMLInputElement) {
        return setInput(el, args.value, counter);
    }
    if(el instanceof HTMLSelectElement) {
        return el.multiple ? setMultiSelect(el, args.value, counter) : setSingleSelect(el, args.value, counter);
    }
    if(el instanceof HTMLTextAreaElement) {
        const next = String(args.value);
        el.value = next;
        fireInputAndChange(el);
        return { applied: true, value: next, counter };
    }
    // contenteditable fallback
    if(el instanceof HTMLElement && el.isContentEditable) {
        el.textContent = String(args.value);
        fireInputAndChange(el);
        return { applied: true, value: String(args.value), counter };
    }
    return { applied: false, value: echoValue(args.value), reason: 'unsupported-element', counter };
}
