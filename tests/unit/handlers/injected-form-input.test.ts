/**
 * Direct unit tests for the page-world injected function in
 * `src/extension/input/injected-form-input.ts`.
 *
 * The handler-level tests in `form-input.test.ts` stub `executeScript` and
 * never exercise the injected function body itself. These tests pin the
 * `<select multiple>` REPLACE semantics (single-string + array payloads)
 * along with the unchanged single-select behavior, so a regression in the
 * page-world helper surfaces here without needing to wire up a full browser.
 *
 * The DOM is faked via lightweight classes with `instanceof` plumbing — the
 * same approach the sibling `tests/unit/dom/injected-find.test.ts` uses to
 * avoid pulling jsdom for a single function under test.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { formInputInjected } from '@/extension/input/injected-form-input';

// ──────────────────────────────────────────────────────────────────────────
// Fake DOM scaffolding
// ──────────────────────────────────────────────────────────────────────────

interface DispatchedEvent { type: string, bubbles: boolean }

class FakeOption {
    public value: string;

    public selected = false;

    private readonly text: string;

    public constructor(value: string, text: string = value) {
        this.value = value;
        this.text = text;
    }

    public get textContent(): string {
        return this.text;
    }
}

class FakeSelect {
    public readonly multiple: boolean;

    public readonly options: FakeOption[];

    public readonly events: DispatchedEvent[] = [];

    /**
     * Mirrors `Node.isConnected`. The ISOLATED-world registry lookup in
     * `formInputInjected` rejects elements where `!candidate.isConnected`
     * (the WeakRef survived but the element is detached). Tests can
     * toggle this to `false` to drive the `ref-stale` branch.
     */
    public isConnected = true;

    private currentValue = '';

    public constructor(opts: { multiple: boolean, options: FakeOption[] }) {
        this.multiple = opts.multiple;
        this.options = opts.options;
    }

    public get value(): string {
        return this.currentValue;
    }

    public set value(next: string) {
        this.currentValue = next;
        // Mirror real <select>: assigning .value selects the matching option
        // and deselects others. Tests don't depend on this for multi-select.
        for(const o of this.options) {
            o.selected = o.value === next;
        }
    }

    public dispatchEvent(ev: { type: string, bubbles: boolean }): boolean {
        this.events.push({ type: ev.type, bubbles: ev.bubbles });
        return true;
    }
}

interface FakeDocument {
    querySelector: (selector: string) => FakeSelect | null
}

function makeDoc(target: FakeSelect | null): FakeDocument {
    return {
        querySelector: () => target,
    };
}

/**
 * Install the ISOLATED-world `__csc_ref_registry__v1` shape that
 * `formInputInjected` looks up `refKey` against. Mirrors the registry init
 * in `findInjected` / `readPageInjected` (the three sites are documented
 * as twins).
 *
 * Tests pass an `element` (the fake input/select) keyed under `inj_0` so
 * the injected helper resolves to it via `idToRef.get('inj_0').deref()`.
 * Pass `null` to simulate a stale entry (lookup returns no element).
 */
function installRegistry(elements: Record<string, unknown>): void {
    const root = globalThis as Record<string, unknown>;
    // Post-N-05 registry shape: idToRef maps to `{weakRef, generation}`
    // entries and the registry carries a `generation` counter. Seeded
    // entries are stamped at generation 0 (== the registry's generation),
    // so the generation staleness check is a pass-through here.
    const idToRef = new Map<string, { weakRef: { deref: () => unknown }, generation: number }>();
    for(const [refKey, el] of Object.entries(elements)) {
        // Inline a fake WeakRef — bun's WeakRef requires an object, and we
        // want the test to support `null` (stale GC'd element).
        idToRef.set(refKey, { weakRef: { deref: () => el ?? null }, generation: 0 });
    }
    root.__csc_ref_registry__v1 = {
        elToId:     new WeakMap(),
        idToRef,
        counter:    idToRef.size,
        generation: 0,
    };
}

function clearRegistry(): void {
    const root = globalThis as Record<string, unknown>;
    delete root.__csc_ref_registry__v1;
}

function installDoc(doc: FakeDocument, selectCtor: typeof FakeSelect): () => void {
    const root = globalThis as Record<string, unknown>;
    const hadDoc = Object.hasOwn(root, 'document');
    const prevDoc = root.document;
    const hadSel = Object.hasOwn(root, 'HTMLSelectElement');
    const prevSel = root.HTMLSelectElement;
    const hadInput = Object.hasOwn(root, 'HTMLInputElement');
    const prevInput = root.HTMLInputElement;
    const hadTextarea = Object.hasOwn(root, 'HTMLTextAreaElement');
    const prevTextarea = root.HTMLTextAreaElement;
    const hadHtml = Object.hasOwn(root, 'HTMLElement');
    const prevHtml = root.HTMLElement;
    const hadEvent = Object.hasOwn(root, 'Event');
    const prevEvent = root.Event;

    root.document = doc;
    root.HTMLSelectElement = selectCtor;
    // Install never-match constructors for the other instanceof checks so
    // the FakeSelect doesn't accidentally hit one of those branches first.
    class NeverMatch {}
    root.HTMLInputElement = NeverMatch;
    root.HTMLTextAreaElement = NeverMatch;
    root.HTMLElement = NeverMatch;
    // Minimal Event constructor — `dispatchEvent` is overridden on FakeSelect
    // so the constructor only needs to record `type` + `bubbles`.
    root.Event = class FakeEvent {
        public type: string;

        public bubbles: boolean;

        public constructor(type: string, init: { bubbles?: boolean } = {}) {
            this.type = type;
            this.bubbles = init.bubbles ?? false;
        }
    };

    return (): void => {
        if(hadDoc) {
            root.document = prevDoc;
        } else {
            delete root.document;
        }
        if(hadSel) {
            root.HTMLSelectElement = prevSel;
        } else {
            delete root.HTMLSelectElement;
        }
        if(hadInput) {
            root.HTMLInputElement = prevInput;
        } else {
            delete root.HTMLInputElement;
        }
        if(hadTextarea) {
            root.HTMLTextAreaElement = prevTextarea;
        } else {
            delete root.HTMLTextAreaElement;
        }
        if(hadHtml) {
            root.HTMLElement = prevHtml;
        } else {
            delete root.HTMLElement;
        }
        if(hadEvent) {
            root.Event = prevEvent;
        } else {
            delete root.Event;
        }
    };
}

// ──────────────────────────────────────────────────────────────────────────
// Tests
// ──────────────────────────────────────────────────────────────────────────

describe('formInputInjected — <select multiple> REPLACE semantics', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
        clearRegistry();
    });

    it('single-string value on <select multiple>: selects matching option, deselects all others', () => {
        // Pre-stage one option as already selected to prove the REPLACE
        // semantics deselects it on the way through.
        const preSelected = new FakeOption('a', 'Apple');
        preSelected.selected = true;
        const opts = [
            preSelected,
            new FakeOption('b', 'Banana'),
            new FakeOption('c', 'Cherry'),
        ];
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        const result = formInputInjected({ refKey: 'inj_0', value: 'b' });

        expect(result.applied).toBe(true);
        expect(opts[0]?.selected).toBe(false); // pre-selected option got cleared
        expect(opts[1]?.selected).toBe(true);  // requested value selected
        expect(opts[2]?.selected).toBe(false);
        expect(result.value).toBe('b'); // selectedValues.join(',')
        // input + change events fired in that order
        expect(sel.events.map(e => e.type)).toEqual(['input', 'change']);
    });

    it('single-string value matches by textContent when option.value mismatches', () => {
        const opts = [
            new FakeOption('a', 'Apple'),
            new FakeOption('b', 'Banana'),
        ];
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        const result = formInputInjected({ refKey: 'inj_0', value: 'Banana' });

        expect(result.applied).toBe(true);
        expect(opts[0]?.selected).toBe(false);
        expect(opts[1]?.selected).toBe(true);
        expect(result.value).toBe('b');
    });

    it('array value on <select multiple>: selects every listed option, deselects rest', () => {
        // Pre-stage some pre-existing selection that shouldn't survive.
        const preSelected = new FakeOption('d', 'Date');
        preSelected.selected = true;
        const opts = [
            new FakeOption('a', 'Apple'),
            new FakeOption('b', 'Banana'),
            new FakeOption('c', 'Cherry'),
            preSelected,
        ];
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        const result = formInputInjected({ refKey: 'inj_0', value: ['a', 'c'] });

        expect(result.applied).toBe(true);
        expect(opts[0]?.selected).toBe(true);
        expect(opts[1]?.selected).toBe(false);
        expect(opts[2]?.selected).toBe(true);
        expect(opts[3]?.selected).toBe(false); // pre-selected, but not in request → deselected
        expect(result.value).toBe('a,c'); // DOM-order join
        expect(sel.events.map(e => e.type)).toEqual(['input', 'change']);
    });

    it('array value matches a mix of value and textContent matches', () => {
        const opts = [
            new FakeOption('a', 'Apple'),
            new FakeOption('b', 'Banana'),
            new FakeOption('c', 'Cherry'),
        ];
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        const result = formInputInjected({
            refKey: 'inj_0',
            // 'a' matches by value, 'Cherry' matches by text.
            value:  ['a', 'Cherry'],
        });

        expect(result.applied).toBe(true);
        expect(opts[0]?.selected).toBe(true);
        expect(opts[1]?.selected).toBe(false);
        expect(opts[2]?.selected).toBe(true);
        expect(result.value).toBe('a,c');
    });

    it('no matches on <select multiple>: applied=false, no events fired, no DOM mutation (fix-up #14 fix #1)', () => {
        // Review pass #14 fix #1: when caller's value(s) match NO option, the
        // pre-fix loop iterated all options and set `selected = false` on
        // each, clearing any previously-selected option. The response said
        // `applied: false, reason: 'no-matching-option'` but the DOM was
        // silently mutated.
        //
        // The fix is a two-pass discipline: collect matching indices first,
        // then ONLY mutate when at least one match exists. This test pins
        // that no DOM mutation happens on a no-match — the pre-existing
        // selection survives untouched, mirroring the response payload.
        const preSelected = new FakeOption('a', 'Apple');
        preSelected.selected = true;
        const opts = [
            preSelected,
            new FakeOption('b', 'Banana'),
        ];
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        const result = formInputInjected({ refKey: 'inj_0', value: ['nope', 'still-no'] });

        expect(result.applied).toBe(false);
        expect(result.reason).toBe('no-matching-option');
        // No events on the no-match path — nothing meaningful happened.
        expect(sel.events).toEqual([]);
        // Critical post-fix assertion: the pre-existing selection is
        // PRESERVED. Pre-fix this was `false` (silent DOM mutation bug);
        // post-fix it remains `true` because we returned before any write.
        expect(opts[0]?.selected).toBe(true);
        expect(opts[1]?.selected).toBe(false);
        // Echo the inbound value (joined for arrays) so the caller can see
        // what they asked for vs. what landed.
        expect(result.value).toBe('nope,still-no');
    });

    it('matching: dispatches input + change events on <select multiple> after the mutation pass', () => {
        // Review pass #14 fix #1: parity with the single-select branch.
        // When at least one match exists we must dispatch BOTH `input` and
        // `change` events so React/Vue/etc. controlled-input listeners pick
        // up the change. Pre-fix the multi-select branch already fired
        // events on success, but this test pins that contract explicitly so
        // a future regression that drops one of the events is caught here.
        const opts = [
            new FakeOption('a', 'Apple'),
            new FakeOption('b', 'Banana'),
            new FakeOption('c', 'Cherry'),
        ];
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        const result = formInputInjected({ refKey: 'inj_0', value: ['a', 'c'] });

        expect(result.applied).toBe(true);
        // Both events fired in the canonical order (input before change).
        // The Set-vs-Array shape doesn't matter to listeners; ORDER does
        // (some frameworks read input first to capture intermediate values).
        expect(sel.events.map(e => e.type)).toEqual(['input', 'change']);
        // Both bubble: the framework's event delegation requires it.
        expect(sel.events.every(e => e.bubbles)).toBe(true);
    });

    it('single-select <select> path: unchanged behavior — sets value, returns matched option.value', () => {
        const opts = [
            new FakeOption('a', 'Apple'),
            new FakeOption('b', 'Banana'),
            new FakeOption('c', 'Cherry'),
        ];
        const sel = new FakeSelect({ multiple: false, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        const result = formInputInjected({ refKey: 'inj_0', value: 'Banana' });

        expect(result.applied).toBe(true);
        expect(sel.value).toBe('b');
        expect(opts[1]?.selected).toBe(true);
        // Single-select returns the scalar match.value, NOT a comma string.
        expect(result.value).toBe('b');
        expect(sel.events.map(e => e.type)).toEqual(['input', 'change']);
    });

    it('single-select no-match: applied=false, value echoes the request', () => {
        const opts = [new FakeOption('a', 'Apple')];
        const sel = new FakeSelect({ multiple: false, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        const result = formInputInjected({ refKey: 'inj_0', value: 'zzz' });

        expect(result.applied).toBe(false);
        expect(result.reason).toBe('no-matching-option');
        expect(result.value).toBe('zzz');
        expect(sel.events).toEqual([]);
    });

    it('value-array length > 64 entries: returns early with value-array-too-long, no DOM mutation (review pass #15 fix #2)', () => {
        // Defense-in-depth twin of the wire-boundary cap
        // (`MAX_FORM_INPUT_ARRAY_LENGTH = 64` in `handlers.ts`). The
        // handler validates and rejects oversized arrays at the wire
        // boundary, but a caller that goes around the handler (direct
        // executeScript invocation from a future test/registry) needs the
        // page-world function itself to refuse the call. Mirrors the
        // `PAGE_WORLD_QUERY_CAP` pattern in `injected-find.ts`.
        const opts = [
            new FakeOption('a', 'Apple'),
            new FakeOption('b', 'Banana'),
        ];
        // Pre-stage one option as already selected to prove the early
        // return leaves the DOM untouched.
        opts[0]!.selected = true; // opts is freshly built with 2 elements above
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        // 65-entry array — one past the page-world cap of 64.
        const value: string[] = Array.from({ length: 65 }, (_, i) => `v${i.toString()}`);
        const result = formInputInjected({ refKey: 'inj_0', value });

        expect(result.applied).toBe(false);
        expect(result.reason).toBe('value-array-too-long');
        // Pre-existing selection survives — no DOM mutation on rejection.
        expect(opts[0]?.selected).toBe(true);
        expect(opts[1]?.selected).toBe(false);
        // No events fired on the cap-rejection path.
        expect(sel.events).toEqual([]);
    });

    it('value-array length === 64 entries: cap is inclusive (boundary case)', () => {
        // The cap is `> 64` (strict-greater), so exactly 64 entries must
        // pass the gate and reach the matching loop. Picking an array
        // where the first entry matches keeps the test focused on the
        // gate without depending on a 64-option select.
        const opts = [new FakeOption('match', 'Match'), new FakeOption('other', 'Other')];
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(sel), FakeSelect);
        installRegistry({ inj_0: sel });

        // 64-entry array — exactly at the cap.
        const value: string[] = Array.from({ length: 64 }, (_, i) => (i === 0 ? 'match' : `v${i.toString()}`));
        const result = formInputInjected({ refKey: 'inj_0', value });

        expect(result.applied).toBe(true);
        expect(result.reason).toBeUndefined();
        expect(opts[0]?.selected).toBe(true);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Page-world self-containment regression tests
//
// `executeScript({ world: 'MAIN' })` serializes the function via `.toString()`
// and evaluates the source text in the page's main world, which has NO access
// to the extension's module scope. Any identifier that lives outside the
// function body — such as a module-scope `const PAGE_WORLD_VALUE_ARRAY_CAP`
// — becomes a `ReferenceError` at runtime in the page world.
//
// These tests faithfully reproduce that isolation via `new Function(src)()`:
// the function is evaluated in a fresh top-level scope where module-private
// identifiers are genuinely unreachable — exactly as Safari's page-world
// sandbox behaves.
//
// Same fix class as `javascriptInjected` (commit b1e44e0). Prior to the fix,
// `PAGE_WORLD_VALUE_ARRAY_CAP` was at module scope and would have caused a
// `ReferenceError` when the function ran in the page world with a >64-entry
// array — even though the wire handler normally prevented that path.
// ─────────────────────────────────────────────────────────────────────────────

describe('formInputInjected page-world self-containment', () => {
    it('returns value-array-too-long (not ReferenceError) for a 65-entry array in isolated scope', () => {
        // Reproduce executeScript({ world: 'ISOLATED' }) serialization
        // semantics: stringify the function and evaluate in a context with
        // no access to the module's private identifiers. Pre-fix,
        // `PAGE_WORLD_VALUE_ARRAY_CAP` at module scope was unreachable in
        // the page-world and caused a ReferenceError.
        //
        // Post-cluster-1: the function runs in the ISOLATED extension world
        // (not MAIN) but the serialization discipline is identical — the
        // function body must remain self-contained.
        const src = formInputInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        const detached = new Function(`return (${src})`)() as typeof formInputInjected;

        const value: string[] = Array.from({ length: 65 }, (_, i) => `v${i.toString()}`);
        const result = detached({ refKey: 'inj_0', value });

        expect(result.applied).toBe(false);
        expect(result.reason).toBe('value-array-too-long');
    });

    it('returns ref-stale (not ReferenceError) when the registry is missing in isolated scope', () => {
        // Positive case: the detached function must get past the cap guard
        // without ReferenceError, see no `__csc_ref_registry__v1` on the
        // global, and return `ref-stale` rather than throwing. Proves the
        // registry-init block compiles and runs cleanly under page-world
        // serialization (same fix class as the value-cap test above).
        const src = formInputInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof formInputInjected;

        const root = globalThis as Record<string, unknown>;
        const had = Object.hasOwn(root, '__csc_ref_registry__v1');
        const prev = root.__csc_ref_registry__v1;
        delete root.__csc_ref_registry__v1;
        try {
            const result = detached({ refKey: 'inj_0', value: ['a', 'b'] });
            expect(result.applied).toBe(false);
            expect(result.reason).toBe('ref-stale');
        } finally {
            if(had) {
                root.__csc_ref_registry__v1 = prev;
            }
        }
    });
});
