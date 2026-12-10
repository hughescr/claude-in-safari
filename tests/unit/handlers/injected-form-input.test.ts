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
import { installedRefRegistry, isolateRefState, numberElement, refRegistry } from '../../helpers/ref-hwm';
import { formInputInjected } from '@/extension/input/injected-form-input';

isolateRefState();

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
     * toggle this to `false` to drive the `disconnected` branch.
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

/**
 * The function never reads the document (elements are resolved through the
 * registry, not `querySelector`), so a `querySelector` that throws proves it.
 */
interface FakeDocument {
    querySelector: (selector: string) => never
}

function makeDoc(): FakeDocument {
    return {
        querySelector: (selector: string): never => {
            throw new Error(`formInputInjected must not call document.querySelector (${selector})`);
        },
    };
}

/** The page-world registry (`globalThis.__csc_ref_registry__v3`), keyed by fake elements. */
interface TestRegistry {
    elToId:  WeakMap<object, number>
    idToRef: Map<number, WeakRef<object>>
}

function registryView(): TestRegistry | undefined {
    return refRegistry();
}

/**
 * Number `el` in the ISOLATED-world registry exactly as an allocating tool
 * (`find` / `read_page`) would, installing the registry on first use, and
 * return its ref number.
 */
function seedRef(el: object): number {
    return numberElement(el);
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
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        const result = formInputInjected({ ref, value: 'b' });

        expect(result.applied).toBe(true);
        expect(opts[0]?.selected).toBe(false); // pre-selected option got cleared
        expect(opts[1]?.selected).toBe(true);  // requested value selected
        expect(opts[2]?.selected).toBe(false);
        expect(result.value).toBe('b'); // selectedValues.join(',')
        expect(result.counter).toBe(1); // the registry counter rides on every result
        // input + change events fired in that order
        expect(sel.events.map(e => e.type)).toEqual(['input', 'change']);
    });

    it('single-string value matches by textContent when option.value mismatches', () => {
        const opts = [
            new FakeOption('a', 'Apple'),
            new FakeOption('b', 'Banana'),
        ];
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        const result = formInputInjected({ ref, value: 'Banana' });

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
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        const result = formInputInjected({ ref, value: ['a', 'c'] });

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
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        // 'a' matches by value, 'Cherry' matches by text.
        const result = formInputInjected({ ref, value: ['a', 'Cherry'] });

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
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        const result = formInputInjected({ ref, value: ['nope', 'still-no'] });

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
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        const result = formInputInjected({ ref, value: ['a', 'c'] });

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
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        const result = formInputInjected({ ref, value: 'Banana' });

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
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        const result = formInputInjected({ ref, value: 'zzz' });

        expect(result.applied).toBe(false);
        expect(result.reason).toBe('no-matching-option');
        expect(result.value).toBe('zzz');
        expect(sel.events).toEqual([]);
    });

    it('value-array length > 64 entries: returns early with value-array-too-long, no DOM mutation (review pass #15 fix #2)', () => {
        // Defense-in-depth twin of the wire-boundary cap
        // (`MAX_FORM_INPUT_ARRAY_LENGTH = 64`, shared with the handler). The
        // handler validates and rejects oversized arrays at the wire
        // boundary, but a caller that goes around the handler (direct
        // executeScript invocation from a future test/registry) needs the
        // page-world function itself to refuse the call. Same pattern as
        // `MAX_FIND_QUERY_LENGTH` in `injected-find.ts`.
        const opts = [
            new FakeOption('a', 'Apple'),
            new FakeOption('b', 'Banana'),
        ];
        // Pre-stage one option as already selected to prove the early
        // return leaves the DOM untouched.
        opts[0]!.selected = true; // opts is freshly built with 2 elements above
        const sel = new FakeSelect({ multiple: true, options: opts });
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        // 65-entry array — one past the page-world cap of 64.
        const value: string[] = Array.from({ length: 65 }, (_, i) => `v${i.toString()}`);
        const result = formInputInjected({ ref, value });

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
        restore = installDoc(makeDoc(), FakeSelect);
        const ref = seedRef(sel);

        // 64-entry array — exactly at the cap.
        const value: string[] = Array.from({ length: 64 }, (_, i) => (i === 0 ? 'match' : `v${i.toString()}`));
        const result = formInputInjected({ ref, value });

        expect(result.applied).toBe(true);
        expect(result.reason).toBeUndefined();
        expect(opts[0]?.selected).toBe(true);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Ref lookup: numbers resolve through the registry; misses report why
// ─────────────────────────────────────────────────────────────────────────────

describe('formInputInjected — ref lookup', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = installDoc(makeDoc(), FakeSelect);
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    function selectOf(...values: string[]): FakeSelect {
        return new FakeSelect({ multiple: false, options: values.map(v => new FakeOption(v)) });
    }

    it('resolves the element numbered `ref`, not another, and returns the registry counter', () => {
        const first = selectOf('a', 'b');
        const second = selectOf('a', 'b');
        seedRef(first);
        const ref = seedRef(second);

        const result = formInputInjected({ ref, value: 'b' });

        expect(result).toEqual({ applied: true, value: 'b', counter: 2 });
        expect(second.value).toBe('b');
        expect(first.value).toBe('');
    });

    it('element-not-found for a number the registry never issued: nothing applied, counter returned', () => {
        const sel = selectOf('a');
        seedRef(sel);

        const result = formInputInjected({ ref: 40, value: 'a' });

        expect(result).toEqual({ applied: false, value: 'a', reason: 'element-not-found', counter: 1 });
        expect(sel.events).toEqual([]);
    });

    it('element-not-found, counter 0, on a page with no registry, and does not create one', () => {
        expect(registryView()).toBeUndefined();

        const result = formInputInjected({ ref: 1, value: 'a' });

        expect(result).toEqual({ applied: false, value: 'a', reason: 'element-not-found', counter: 0 });
        expect(registryView()).toBeUndefined();
    });

    it('element-not-found on an installed, empty registry', () => {
        installedRefRegistry();

        const result = formInputInjected({ ref: 1, value: 'a' });

        expect(result).toEqual({ applied: false, value: 'a', reason: 'element-not-found', counter: 0 });
        expect(registryView()?.idToRef.size).toBe(0);
    });

    it('element-not-found when the element was garbage-collected (WeakRef dead)', () => {
        const sel = selectOf('a');
        const ref = seedRef(sel);
        registryView()?.idToRef.set(ref, { deref: () => undefined } as WeakRef<object>);

        const result = formInputInjected({ ref, value: 'a' });

        expect(result.applied).toBe(false);
        expect(result.reason).toBe('element-not-found');
    });

    it('disconnected for a detached element: nothing applied, entry kept, re-attach resolves again', () => {
        const sel = selectOf('a', 'b');
        const ref = seedRef(sel);
        sel.isConnected = false;

        const miss = formInputInjected({ ref, value: 'b' });

        expect(miss).toEqual({ applied: false, value: 'b', reason: 'disconnected', counter: 1 });
        expect(sel.events).toEqual([]);
        expect(sel.value).toBe('');
        // The miss deleted nothing.
        expect(registryView()?.idToRef.has(ref)).toBe(true);
        expect(registryView()?.elToId.get(sel)).toBe(ref);

        sel.isConnected = true;
        expect(formInputInjected({ ref, value: 'b' })).toEqual({ applied: true, value: 'b', counter: 1 });
    });

    it('never reports stale_generation', () => {
        const sel = selectOf('a');
        const ref = seedRef(sel);
        sel.isConnected = false;
        expect(JSON.stringify(formInputInjected({ ref, value: 'a' }))).not.toContain('stale_generation');
        expect(JSON.stringify(formInputInjected({ ref: 9, value: 'a' }))).not.toContain('stale_generation');
    });

    it('the value-array cap is checked before the lookup, and still carries the counter', () => {
        const sel = selectOf('a');
        seedRef(sel);

        const result = formInputInjected({ ref: 1, value: Array.from({ length: 65 }, (_, i) => `v${i.toString()}`) });

        expect(result.reason).toBe('value-array-too-long');
        expect(result.counter).toBe(1);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Page-world self-containment regression tests
//
// `executeScript({ world: 'MAIN' })` serializes the function via `.toString()`
// and evaluates the source text in the page's main world, which has NO access
// to the extension's module scope. Any identifier that lives outside the
// function body — such as the module-scope `MAX_FORM_INPUT_ARRAY_LENGTH` and
// the `set*` helpers — would be a `ReferenceError` at runtime in the page
// world; the inline-injected-helpers transform pastes them into the body.
//
// These tests faithfully reproduce that isolation via `new Function(src)()`:
// the function is evaluated in a fresh top-level scope where module-private
// identifiers are genuinely unreachable — exactly as Safari's page-world
// sandbox behaves.
// ─────────────────────────────────────────────────────────────────────────────

describe('formInputInjected page-world self-containment', () => {
    it('returns value-array-too-long (not ReferenceError) for a 65-entry array in isolated scope', () => {
        // Reproduce executeScript({ world: 'ISOLATED' }) serialization
        // semantics: stringify the function and evaluate in a context with
        // no access to the module's private identifiers: the array cap
        // `MAX_FORM_INPUT_ARRAY_LENGTH` must be in the serialized body.
        //
        // Post-cluster-1: the function runs in the ISOLATED extension world
        // (not MAIN) but the serialization discipline is identical — the
        // function body must remain self-contained.
        const src = formInputInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        const detached = new Function(`return (${src})`)() as typeof formInputInjected;

        const value: string[] = Array.from({ length: 65 }, (_, i) => `v${i.toString()}`);
        const result = detached({ ref: 1, value });

        expect(result.applied).toBe(false);
        expect(result.reason).toBe('value-array-too-long');
        expect(result.counter).toBe(0);
    });

    it('returns element-not-found (not ReferenceError) when the registry is missing in isolated scope', () => {
        // Positive case: the detached function must get past the cap guard
        // without ReferenceError, see no `__csc_ref_registry__v3` on the
        // global, and return `element-not-found` rather than throwing,
        // without creating the registry. Proves the registry guard compiles
        // and runs cleanly under page-world serialization (same fix class as
        // the value-cap test above).
        const src = formInputInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof formInputInjected;

        expect(registryView()).toBeUndefined();
        const result = detached({ ref: 1, value: ['a', 'b'] });

        expect(result.applied).toBe(false);
        expect(result.reason).toBe('element-not-found');
        expect(result.counter).toBe(0);
        expect(registryView()).toBeUndefined();
    });

    it('applies a value to a registry-numbered element from its serialized source', () => {
        const src = formInputInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof formInputInjected;

        const sel = new FakeSelect({ multiple: false, options: [new FakeOption('a'), new FakeOption('b')] });
        const restoreDoc = installDoc(makeDoc(), FakeSelect);
        try {
            const ref = seedRef(sel);
            expect(detached({ ref, value: 'b' })).toEqual({ applied: true, value: 'b', counter: 1 });
            sel.isConnected = false;
            expect(detached({ ref, value: 'a' })).toEqual({ applied: false, value: 'a', reason: 'disconnected', counter: 1 });
        } finally {
            restoreDoc();
        }
    });
});
