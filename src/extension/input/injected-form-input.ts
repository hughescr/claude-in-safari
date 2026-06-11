/**
 * ISOLATED-world injected function for `form_input`.
 *
 * Locates the element by ISOLATED-world registry key (`inj_<N>`, allocated by
 * `find` / `read_page` and recorded in the per-tab `RefMap`), then sets
 * its value:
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

export interface InjectedFormInputArgs {
    /**
     * Registry key (`inj_<N>`) for the element to update. This is NOT a
     * CSS selector — it is an opaque ISOLATED-world WeakMap key allocated
     * by `find` / `read_page` and stored in the background `RefMap`'s
     * `selector` field (the field name is legacy from before commit b1929ec
     * moved the registry into ISOLATED). The handler at
     * `src/extension/input/handlers.ts` forwards the value verbatim and the
     * lookup happens through `globalThis.__csc_ref_registry__v1.idToRef`
     * below — never via `document.querySelector`.
     */
    refKey: string
    value:  string | number | boolean | string[]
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
    reason?: string
}

// eslint-disable-next-line complexity, sonarjs/cognitive-complexity -- serialized via toString into the page world; cannot extract helpers across executeScript boundary
export function formInputInjected(args: InjectedFormInputArgs): InjectedFormInputResult {
    /**
     * Defense-in-depth array length cap (review pass #15 fix #2).
     *
     * The handler at `src/extension/input/handlers.ts` already caps
     * `form_input.value`-as-array at 64 entries at the wire boundary
     * (`MAX_FORM_INPUT_ARRAY_LENGTH`). This page-world cap is a redundant
     * safety net for callers that bypass the handler — direct
     * `executeScript({ func: formInputInjected })` invocations from a future
     * test, the dispatch layer, or any code path that wires up a custom
     * registry without going through `parseFormInputParams`. Without it an
     * unbounded `args.value` array would flow into the matching loop which
     * runs `wantSet.has(...)` per option per request — a 1M-entry array
     * against a 1K-option `<select multiple>` is multi-second wall time.
     *
     * Mirrors the wire-boundary value (64 entries) so the two limits stay in
     * lockstep — if a future change loosens the wire cap, we want the
     * page-world to follow, and vice versa. Pattern mirrors
     * `PAGE_WORLD_QUERY_CAP` in `src/extension/dom/injected-find.ts`.
     *
     * Kept inside the function body (not module scope) so the entire function
     * is self-contained under `.toString()` page-world serialization — same
     * fix class as `javascriptInjected` (commit b1e44e0).
     */
    const PAGE_WORLD_VALUE_ARRAY_CAP = 64;

    function echoValue(v: string | number | boolean | string[]): string | number | boolean {
        // The result type is a wire-protocol scalar; arrays (only reachable
        // when a future caller passes one through) are flattened to a
        // comma-separated string for the round-trip echo.
        return Array.isArray(v) ? v.join(',') : v;
    }

    // Defense-in-depth: bail before any DOM walk if the value array is past
    // the cap. Returning `{ applied: false, reason: 'value-array-too-long' }`
    // mirrors the other reject-early paths in this function (no DOM
    // mutation, no event dispatch).
    // jscpd:ignore-start
    if(Array.isArray(args.value) && args.value.length > PAGE_WORLD_VALUE_ARRAY_CAP) {
        return { applied: false, value: echoValue(args.value), reason: 'value-array-too-long' };
    }

    /**
     * Inline ISOLATED-world registry lookup.
     *
     * This block intentionally duplicates the shape used in `findInjected`
     * and `readPageInjected` (see those files for the canonical doc-comment
     * on threat model). It MUST stay in lockstep with them — if the
     * registry shape ever changes, update all three sites together.
     *
     * Why inline (not imported / shared helper): `executeScript({func})`
     * serialises the function body and re-evaluates it in the target
     * tab's ISOLATED world. Closures over module-scope helpers do not
     * survive that round-trip — only the function's own source text
     * does.
     *
     * Why NO `??=` here: the registry MUST already exist by the time we
     * see a `refKey` — `find` / `read_page` allocated the id. If the
     * registry is undefined (top-frame navigation cleared the ISOLATED
     * world, the page was reloaded, etc.) the ref is definitionally
     * stale. Returning `applied:false, reason:'ref-stale'` lets the
     * handler emit a precise wire code.
     */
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
    const registry = gThis[REGISTRY_KEY] as Registry | undefined;
    if(registry === undefined) {
        return { applied: false, value: echoValue(args.value), reason: 'ref-stale' };
    }
    const entry = registry.idToRef.get(args.refKey);
    const candidate = entry?.weakRef.deref() ?? null;
    if(entry === undefined || candidate?.isConnected !== true) {
        if(entry !== undefined) {
            // Drop the dead entry so the WeakMap can release any
            // remaining references and free memory.
            registry.idToRef.delete(args.refKey);
        }
        return { applied: false, value: echoValue(args.value), reason: 'ref-stale' };
    }
    // Generation check (N-05 / H-BC): the element is still attached but a
    // newer `read_page` / `find` pass superseded this entry. The page
    // survived a pushState transition without firing a navigation event so
    // the registry was never wiped — but acting on a stale ref is wrong.
    // `reason: 'stale_generation'` distinguishes this from the
    // physically-detached `'ref-stale'` case; the handler maps both to the
    // wire `ref_stale` code but surfaces the reason in `data.reason`.
    if(entry.generation < registry.generation) {
        return { applied: false, value: echoValue(args.value), reason: 'stale_generation' };
    }
    // jscpd:ignore-end
    const el: Element = candidate;

    function fire(target: Element): void {
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
    }

    if(el instanceof HTMLInputElement) {
        if(el.type === 'checkbox' || el.type === 'radio') {
            const checked = Boolean(args.value);
            el.checked = checked;
            fire(el);
            return { applied: true, value: checked };
        }
        const next = String(args.value);
        el.value = next;
        fire(el);
        return { applied: true, value: next };
    }
    if(el instanceof HTMLSelectElement) {
        const options = [...el.options];
        if(el.multiple) {
            // Replace semantics: every option whose value or trimmed text
            // matches the requested set is selected, every other option is
            // deselected. Single-string `value` collapses into a one-element
            // array so the matching loop below is uniform.
            //
            // **Two-pass discipline (review pass #14 fix #1).** A single-pass
            // loop that mutates `opt.selected` while it scans has a
            // correctness bug on a no-match: by the time we discover no
            // option matched, every option has already been set to `false`,
            // clearing any pre-existing selection. The model would then see
            // `applied: false, reason: 'no-matching-option'` but the DOM
            // would have been silently mutated. Two-pass fixes this:
            //   1. Pre-pass: collect the indices of matching options without
            //      touching `selected`.
            //   2. If zero matches, return early — DOM is untouched.
            //   3. Otherwise mutate (select matches, deselect non-matches),
            //      then dispatch `input` + `change` so React/Vue/etc.
            //      controlled-input listeners observe the change (parity
            //      with the single-select branch below).
            const requested: string[] = Array.isArray(args.value)
                ? args.value
                : [String(args.value)];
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
                return { applied: false, value: echoValue(args.value), reason: 'no-matching-option' };
            }
            const matchSet = new Set(matchIndices);
            for(const [i, opt] of options.entries()) {
                opt.selected = matchSet.has(i);
            }
            fire(el);
            const selectedValues = options.filter(o => o.selected).map(o => o.value);
            return { applied: true, value: selectedValues.join(',') };
        }
        // Single-select fallback: same lookup discipline as before — match by
        // option.value first, then by trimmed textContent.
        const target = String(args.value);
        const byValue = options.find(o => o.value === target);
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive guard: textContent declared non-optional by DOM lib but can be null in page-world contexts
        const match = byValue ?? options.find(o => (o.textContent ?? '').trim() === target);
        if(match === undefined) {
            return { applied: false, value: echoValue(args.value), reason: 'no-matching-option' };
        }
        el.value = match.value;
        fire(el);
        return { applied: true, value: match.value };
    }
    if(el instanceof HTMLTextAreaElement) {
        const next = String(args.value);
        el.value = next;
        fire(el);
        return { applied: true, value: next };
    }
    // contenteditable fallback
    if(el instanceof HTMLElement && el.isContentEditable) {
        el.textContent = String(args.value);
        fire(el);
        return { applied: true, value: String(args.value) };
    }
    return { applied: false, value: echoValue(args.value), reason: 'unsupported-element' };
}
