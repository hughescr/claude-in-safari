/**
 * Direct unit tests for `readPageInjected`. Handler-level tests in
 * `tests/unit/handlers/read-page.test.ts` stub `executeScript` and never run
 * the injected body — these run the function directly against a small fake
 * DOM so the accessible-name / IDREFS-list parsing is observable.
 *
 * Pin points:
 *   1. `aria-labelledby` is a *space-separated list of IDREFS*. The older
 *      implementation treated the whole string as a single id and silently
 *      dropped multi-label cases. The fix splits on whitespace and concatenates
 *      each referenced element's text content with a space.
 *   2. DOM mutation policy: `readPageInjected` must never call `setAttribute`
 *      or write `dataset.*` on any walked element. Element identity is tracked
 *      by the page-world WeakMap registry.
 *   3. `rootRefKey` resolves through the WeakMap registry; detached/GC'd
 *      elements return `error: 'element-not-found'`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { buildReadPageHandler, refMap, resetRefMapForTesting } from '@/extension/dom';
import { type InjectedReadPageNode, readPageInjected } from '@/extension/dom/injected-read-page';
import { probeRefInjected } from '@/extension/dom/ref-resolver';

/**
 * Registry key used by the page-world WeakMap registry.
 * Must match the `REGISTRY_KEY` constant inside `findInjected` / `readPageInjected`.
 */
const REGISTRY_KEY = '__csc_ref_registry__v1';

/**
 * Minimal text-node fake. `textContentSkippingScripts` walks `Node.childNodes`
 * and inspects `nodeType` / `nodeValue` — text nodes are nodeType 3.
 */
class FakeTextNode {
    public readonly nodeType = 3;

    public constructor(public readonly nodeValue: string) {}
}

class FakeElement {
    public readonly nodeType = 1;

    public readonly tagName: string;

    /** Tracks every setAttribute call made on this element. */
    public readonly setAttributeCalls: [string, string][] = [];

    /** Children — must be set up by the test; mirrored to sibling/parent links by linkChildren(). */
    public children: FakeElement[] = [];

    public id: string;

    /** DOM navigation properties wired by linkChildren(). */
    public parentElement: FakeElement | null = null;

    /**
     * Whether this element is currently attached to the document. Tests can
     * set this to false to simulate a detached element (as if el.remove() was
     * called and the WeakRef survived GC long enough for the test to observe).
     */
    public isConnected = true;

    /**
     * Open shadow root (M-04 shadow DOM descent test surface). When set, the
     * walker should descend into `shadowRoot.children` exactly as it would
     * for `el.children`. Default null (no shadow tree).
     */
    public shadowRoot: { children: FakeElement[] } | null = null;

    /**
     * JS-property onclick handler (M-04 interactive detection — the property
     * form, not the HTML attribute). Default null; tests set this to a
     * function to simulate `el.onclick = fn` assigned imperatively at runtime.
     */
    public onclick: ((ev: unknown) => void) | null = null;

    private readonly attrs: Map<string, string>;

    private readonly inheritedTextContent: string;

    public constructor(tagName: string, init: { attrs?: Record<string, string>, textContent?: string, id?: string } = {}) {
        this.tagName = tagName.toUpperCase();
        this.attrs = new Map<string, string>(Object.entries(init.attrs ?? {}));
        this.inheritedTextContent = init.textContent ?? '';
        this.id = init.id ?? '';
        if(this.id !== '') {
            this.attrs.set('id', this.id);
        }
    }

    public getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    public hasAttribute(name: string): boolean {
        return this.attrs.has(name);
    }

    public setAttribute(name: string, value: string): void {
        this.setAttributeCalls.push([name, value]);
        this.attrs.set(name, value);
    }

    /** Used by `probeRefInjected` once a ref resolves. */
    public scrollIntoView(): void { /* no layout in the fake DOM */ }

    public getBoundingClientRect(): { left: number, top: number, width: number, height: number } {
        return { left: 0, top: 0, width: 10, height: 10 };
    }

    public get textContent(): string {
        if(this.children.length === 0) {
            return this.inheritedTextContent;
        }
        // Concat self text + children text in tree order, mirroring the DOM.
        // Critically: this aggregates EVERY descendant's text — including the
        // source of any `<script>` / `<style>` child. The fix under test is
        // that the walker no longer calls this directly; it uses
        // `textContentSkippingScripts` which respects skipTags.
        return this.inheritedTextContent + this.children.map(c => c.textContent).join('');
    }

    /**
     * Mirror of `Node.childNodes`: when this element has inheritedTextContent
     * we expose it as a leading text-node child (nodeType 3), followed by the
     * element children (nodeType 1). The walker's helper relies on this to
     * skip descendant script/style source without descending into them.
     */
    public get childNodes(): (FakeElement | FakeTextNode)[] {
        const out: (FakeElement | FakeTextNode)[] = [];
        if(this.inheritedTextContent !== '') {
            out.push(new FakeTextNode(this.inheritedTextContent));
        }
        for(const c of this.children) {
            out.push(c);
        }
        return out;
    }
}

interface FakeDocument {
    body:          FakeElement
    URL:           string
    title:         string
    querySelector: (selector: string) => FakeElement | null
}

function findById(root: FakeElement, id: string): FakeElement | null {
    if(root.id === id) {
        return root;
    }
    for(const child of root.children) {
        const found = findById(child, id);
        if(found !== null) {
            return found;
        }
    }
    return null;
}

function makeDoc(body: FakeElement, url = 'https://example.com/', title = 'Test'): FakeDocument {
    return {
        body,
        URL: url,
        title,
        querySelector(selector: string): FakeElement | null {
            // Support `#id` selectors (for aria-labelledby IDREFS resolution).
            // The WeakMap registry approach no longer uses querySelector for
            // ref resolution — rootRefKey is looked up directly in the registry.
            if(selector.startsWith('#')) {
                const id = selector.slice(1);
                return findById(body, id);
            }
            return null;
        },
    };
}

function installDocument(doc: FakeDocument): () => void {
    const root = globalThis as Record<string, unknown>;
    const had = Object.hasOwn(root, 'document');
    const prev = root.document;
    const hadHtml = Object.hasOwn(root, 'HTMLElement');
    const prevHtml = root.HTMLElement;
    const hadInput = Object.hasOwn(root, 'HTMLInputElement');
    const prevInput = root.HTMLInputElement;
    const hadTextarea = Object.hasOwn(root, 'HTMLTextAreaElement');
    const prevTextarea = root.HTMLTextAreaElement;
    const hadSelect = Object.hasOwn(root, 'HTMLSelectElement');
    const prevSelect = root.HTMLSelectElement;
    const hadCss = Object.hasOwn(root, 'CSS');
    const prevCss = root.CSS;
    const hadRegistry = Object.hasOwn(root, REGISTRY_KEY);
    const prevRegistry = root[REGISTRY_KEY];
    root.document = doc;
    root.HTMLElement = FakeElement;
    // Form-element constructors used by `el instanceof HTMLInputElement` etc.
    // We don't need them to participate; just a noop class so instanceof
    // returns false for our FakeElement instances.
    class NeverMatch {}
    root.HTMLInputElement = NeverMatch;
    root.HTMLTextAreaElement = NeverMatch;
    root.HTMLSelectElement = NeverMatch;
    // CSS.escape is used by the IDREF resolution. Provide a minimal fallback.
    root.CSS = {
        escape(value: string): string {
            return value.replaceAll(/[^\w-]/g, c => `\\${c}`);
        },
    };
    // Always reset the registry between tests to ensure isolation.
    delete root[REGISTRY_KEY];
    return () => {
        if(had) {
            root.document = prev;
        } else {
            delete root.document;
        }
        if(hadHtml) {
            root.HTMLElement = prevHtml;
        } else {
            delete root.HTMLElement;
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
        if(hadSelect) {
            root.HTMLSelectElement = prevSelect;
        } else {
            delete root.HTMLSelectElement;
        }
        if(hadCss) {
            root.CSS = prevCss;
        } else {
            delete root.CSS;
        }
        if(hadRegistry) {
            root[REGISTRY_KEY] = prevRegistry;
        } else {
            delete root[REGISTRY_KEY];
        }
    };
}

/**
 * Manually seed an element into the page-world WeakMap registry, simulating
 * what `findInjected` or a prior `readPageInjected` call would do. Returns
 * the allocated `inj_<N>` key.
 *
 * This helper lets tests exercise `rootRefKey` resolution without needing to
 * run a full `find` or `read_page` call first.
 */
function seedRegistry(el: FakeElement): string {
    // Mirrors the post-N-05 registry shape: idToRef maps to
    // `{weakRef, generation}` entries and the registry carries a `generation`
    // counter. Seeded entries are stamped at generation 0; the subsequent
    // `readPageInjected` call bumps the registry generation AFTER resolving
    // its rootRefKey, so a seeded rootRefKey still re-roots correctly.
    interface RegistryEntry {
        weakRef:    WeakRef<object>
        generation: number
    }
    interface Registry {
        elToId:     WeakMap<object, string>
        idToRef:    Map<string, RegistryEntry>
        counter:    number
        generation: number
    }
    const gThis = globalThis as Record<string, unknown>;
    gThis[REGISTRY_KEY] ??= {
        elToId:     new WeakMap(),
        idToRef:    new Map(),
        counter:    0,
        generation: 0,
    };
    const registry = gThis[REGISTRY_KEY] as Registry;
    const existing = registry.elToId.get(el);
    if(existing !== undefined) {
        return existing;
    }
    const id = `inj_${registry.counter.toString()}`;
    registry.counter += 1;
    registry.elToId.set(el, id);
    registry.idToRef.set(id, { weakRef: new WeakRef(el), generation: registry.generation });
    return id;
}

describe('readPageInjected — aria-labelledby IDREFS', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('resolves a single-id aria-labelledby (existing behavior)', () => {
        const label = new FakeElement('span', { id: 'lbl1', textContent: 'Hello label' });
        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'lbl1' } });
        const body = new FakeElement('body');
        body.children = [label, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const root = result.root;
        // Find the target (the one with aria-labelledby) in the tree.
        // The target is the only `div` child; the `span#lbl1` is its sibling.
        const targetNode = root?.children.find(c => c.tagName === 'DIV');
        expect(targetNode?.name).toBe('Hello label');
    });

    it('resolves multi-id aria-labelledby and concatenates with spaces', () => {
        // Multi-id IDREFS: `aria-labelledby="first second"` → name is the
        // text of #first joined with text of #second by a space.
        const first = new FakeElement('span', { id: 'first', textContent: 'Hello' });
        const second = new FakeElement('span', { id: 'second', textContent: 'World' });
        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'first second' } });
        const body = new FakeElement('body');
        body.children = [first, second, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'DIV');
        expect(targetNode?.name).toBe('Hello World');
    });

    it('handles three-id aria-labelledby separated by whitespace', () => {
        const a = new FakeElement('span', { id: 'a', textContent: 'One' });
        const b = new FakeElement('span', { id: 'b', textContent: 'Two' });
        const c = new FakeElement('span', { id: 'c', textContent: 'Three' });
        // Mix multiple spaces and a tab to ensure ASCII-whitespace tokenization.
        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'a  b\tc' } });
        const body = new FakeElement('body');
        body.children = [a, b, c, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const root = result.root;
        const targetNode = root?.children.find(c2 => c2.tagName === 'DIV');
        expect(targetNode?.name).toBe('One Two Three');
    });

    it('falls through to next name source when none of the IDREFS resolve', () => {
        const target = new FakeElement('div', {
            attrs:       { 'aria-labelledby': 'missing1 missing2', title: 'fallback-title' },
            textContent: 'some content',
        });
        const body = new FakeElement('body');
        body.children = [target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'DIV');
        // No IDREFS resolve, so we fall through to the title attribute.
        expect(targetNode?.name).toBe('fallback-title');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// DOM mutation discipline
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — DOM mutation discipline', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('never calls setAttribute on any walked element', () => {
        const child1 = new FakeElement('button', { textContent: 'click' });
        const child2 = new FakeElement('a', { textContent: 'link' });
        const body = new FakeElement('body');
        body.children = [child1, child2];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        readPageInjected({ depth: 5, filter: 'all', maxChars: 10_000, rootRefKey: undefined });

        expect(child1.setAttributeCalls).toHaveLength(0);
        expect(child2.setAttributeCalls).toHaveLength(0);
    });

    it('returns registry keys shaped `inj_<N>` in the node tree', () => {
        const child = new FakeElement('button', { textContent: 'click' });
        const body = new FakeElement('body');
        body.children = [child];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({ depth: 5, filter: 'all', maxChars: 10_000, rootRefKey: undefined });

        const childNode = result.root?.children[0];
        expect(childNode?.refId).toMatch(/^inj_\d+$/);
        expect(childNode?.selector).toMatch(/^inj_\d+$/);
        // Must NOT look like a CSS selector.
        expect(childNode?.refId?.startsWith('[data-claude-ref=')).toBe(false);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// rootRefKey resolution via WeakMap registry
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — rootRefKey WeakMap resolution', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('re-roots the walk at the registered element when rootRefKey is provided', () => {
        const child = new FakeElement('button', { textContent: 'click' });
        const body = new FakeElement('body');
        body.children = [child];
        child.children = [];
        child.parentElement = body;

        const doc = makeDoc(body);
        restore = installDocument(doc);

        // Seed the registry with `child` so we have a rootRefKey to pass.
        const refKey = seedRegistry(child);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: refKey,
        });
        // Root of the walk is `child` — it's a button with no children.
        expect(result.root?.tagName).toBe('BUTTON');
        expect(result.error).toBeUndefined();
    });

    it('returns element-not-found when rootRefKey maps to an unknown key', () => {
        const body = new FakeElement('body');
        const doc = makeDoc(body);
        restore = installDocument(doc);

        // Don't seed the registry — `inj_999` will not resolve.
        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: 'inj_999',
        });
        expect(result.error).toBe('element-not-found');
        expect(result.root).toBeNull();
    });

    it('returns element-not-found when the registered element is detached (isConnected=false)', () => {
        const child = new FakeElement('button', { textContent: 'gone' });
        const body = new FakeElement('body');
        body.children = [child];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const refKey = seedRegistry(child);
        // Simulate detachment.
        child.isConnected = false;

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: refKey,
        });
        expect(result.error).toBe('element-not-found');
        expect(result.root).toBeNull();
    });

    it('does NOT fall back to document.body when the root ref is not found', () => {
        // This is the critical contract: the handler MUST NOT silently widen
        // the read scope. If rootRefKey doesn't resolve, surface an explicit
        // error — never return the whole-page body walk.
        const child = new FakeElement('div', { textContent: 'page content' });
        const body = new FakeElement('body');
        body.children = [child];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: 'inj_missing',
        });
        expect(result.error).toBe('element-not-found');
        // Root MUST be null — not the body.
        expect(result.root).toBeNull();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-04: interactive filter expansion
//
// The pre-fix filter accepted `<button>`, `<a>`, etc. and any element with a
// role on the small allow-list. It missed common click patterns: div/span
// with explicit ARIA role, div/span with imperative onclick handlers (the
// React/Vue pattern where the handler is attached via `el.onclick = fn`
// rather than the inline `onclick="..."` attribute), and elements inside
// open shadow trees (Lit / Stencil / FAST / web components).
//
// Acceptance: each of the three new surfaces should be picked up by
// `filter:'interactive'` without false positives on truly inert elements.
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — M-04 interactive filter expansion', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    /**
     * Helper: collect every refId reachable from the tree (depth-first).
     * Used to assert that a specific div / span actually got walked under
     * `filter:'interactive'`.
     */
    function collectRefIds(node: InjectedReadPageNode | null): string[] {
        if(node === null) {
            return [];
        }
        const out = [node.refId ?? ''];
        for(const c of node.children) {
            out.push(...collectRefIds(c));
        }
        return out;
    }

    it('picks up a div with explicit role="button" under filter:"interactive"', () => {
        // Common pattern in design systems (Material UI, Chakra) — semantic
        // tag is div, accessibility role is button.
        const button = new FakeElement('div', {
            attrs:       { role: 'button' },
            textContent: 'Save',
        });
        const body = new FakeElement('body');
        body.children = [button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        // The body wrapper has no role, so it's the wrapper; the div-button
        // is its first interactive descendant. With our filter expansion,
        // it must appear in the tree.
        const button_node = result.root?.children.find(c => c.tagName === 'DIV');
        expect(button_node).toBeDefined();
        expect(button_node?.role).toBe('button');
    });

    it('picks up a div with role="link" / "menuitem" / "tab" / "switch"', () => {
        // Spot-check a few interactive roles from the expanded allow-list.
        const roles = ['link', 'menuitem', 'tab', 'switch', 'checkbox', 'radio'];
        for(const role of roles) {
            const el = new FakeElement('div', {
                attrs:       { role },
                textContent: `r-${role}`,
            });
            const body = new FakeElement('body');
            body.children = [el];

            const doc = makeDoc(body);
            restore?.();
            restore = installDocument(doc);

            const result = readPageInjected({
                depth:      5,
                filter:     'interactive',
                maxChars:   10_000,
                rootRefKey: undefined,
            });
            const refs = collectRefIds(result.root);
            // We expect the body wrapper plus the div (2 refs at minimum).
            // Most importantly: the div role must appear in the tree.
            const found = result.root?.children.find(c => c.role === role);
            expect(found, `role ${role} should be picked up by interactive filter`).toBeDefined();
            expect(refs.length).toBeGreaterThanOrEqual(2);
        }
    });

    it('picks up a div with imperative el.onclick handler (no HTML attribute)', () => {
        // React / Vue pattern: handler attached via property, not via
        // inline HTML attribute. The pre-fix filter only checked the
        // attribute (`hasAttribute('onclick')`); this catches the property
        // form too.
        const tile = new FakeElement('div', { textContent: 'Tile' });
        // No `onclick` attribute…
        expect(tile.hasAttribute('onclick')).toBe(false);
        // …but el.onclick is set imperatively. We deliberately use the
        // property form (not addEventListener) because the injected filter
        // checks `el.onclick !== null` as the React/Vue handler pattern.
        // eslint-disable-next-line unicorn/prefer-add-event-listener -- intentional: testing imperative `el.onclick = fn` detection in M-04
        tile.onclick = () => { /* no-op */ };

        const body = new FakeElement('body');
        body.children = [tile];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const tileNode = result.root?.children.find(c => c.tagName === 'DIV');
        expect(tileNode).toBeDefined();
    });

    it('does NOT pick up a plain div (no role, no handler) under filter:"interactive"', () => {
        // Negative control: a totally inert div should NOT appear in
        // the interactive tree.
        const inert = new FakeElement('div', { textContent: 'just text' });
        const body = new FakeElement('body');
        body.children = [inert];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        // No interactive descendants → the entire branch (including body
        // wrapper) drops out, leaving root null.
        expect(result.root).toBeNull();
    });

    it('keeps bare <a> without href as interactive (regression guard)', () => {
        // `<a>` without href is still interactive — JS-driven anchor links
        // (Bluesky, Vercel, etc.) attach click handlers to bare anchors.
        const anchor = new FakeElement('a', { textContent: 'Click' });
        const body = new FakeElement('body');
        body.children = [anchor];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const anchorNode = result.root?.children.find(c => c.tagName === 'A');
        expect(anchorNode).toBeDefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-04: shadow DOM descent
//
// Open shadow roots (Lit / Stencil / FAST / web components frameworks) host
// their internal tree on `el.shadowRoot.children`. The walker must descend
// into those children so refs into shadow trees are allocated and resolvable
// via the ISOLATED-world WeakMap registry (which keys by element identity).
//
// Closed shadow roots (where `shadowRoot` is null) are inaccessible by
// design — we don't fight that; we just respect it.
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — shadow DOM descent (M-04)', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('descends into open shadowRoot.children', () => {
        // Host element with a button inside its shadow root.
        const shadowButton = new FakeElement('button', { textContent: 'in-shadow' });
        const host = new FakeElement('my-widget');
        host.shadowRoot = { children: [shadowButton] };

        const body = new FakeElement('body');
        body.children = [host];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        // The host's children should include the shadow-tree button.
        const hostNode = result.root?.children.find(c => c.tagName === 'MY-WIDGET');
        expect(hostNode).toBeDefined();
        const shadowChild = hostNode?.children.find(c => c.tagName === 'BUTTON');
        expect(shadowChild).toBeDefined();
        expect(shadowChild?.name).toBe('in-shadow');
    });

    it('picks up interactive elements inside open shadow trees under filter:"interactive"', () => {
        const shadowButton = new FakeElement('button', { textContent: 'shadow-click' });
        const host = new FakeElement('my-widget');
        host.shadowRoot = { children: [shadowButton] };

        const body = new FakeElement('body');
        body.children = [host];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        // The host wrapper is non-interactive but contains an interactive
        // descendant, so it's surfaced as a wrapper with the shadow button
        // as its child.
        const hostNode = result.root?.children.find(c => c.tagName === 'MY-WIDGET');
        expect(hostNode).toBeDefined();
        const button = hostNode?.children.find(c => c.tagName === 'BUTTON');
        expect(button).toBeDefined();
    });

    it('allocates a ref for the shadow-tree element so cross-world bridge can resolve it', () => {
        // The ref namespace must be uniform — refs minted for shadow-tree
        // elements must look identical to refs for light-DOM elements
        // (`inj_<N>`). The Cluster 1 cross-world bridge resolves these via
        // element identity in the WeakMap, which doesn't care about
        // light-vs-shadow.
        const shadowEl = new FakeElement('button', { textContent: 'x' });
        const host = new FakeElement('my-widget');
        host.shadowRoot = { children: [shadowEl] };

        const body = new FakeElement('body');
        body.children = [host];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const hostNode = result.root?.children.find(c => c.tagName === 'MY-WIDGET');
        const button = hostNode?.children.find(c => c.tagName === 'BUTTON');
        expect(button?.refId).toMatch(/^inj_\d+$/);
    });

    it('does NOT descend when shadowRoot is null (closed shadow tree)', () => {
        // No shadowRoot → walk only the light-DOM children. (Closed shadow
        // trees appear this way in our test fakes.)
        const host = new FakeElement('my-widget');
        host.shadowRoot = null;
        // Light-DOM child only.
        host.children = [new FakeElement('span', { textContent: 'light' })];

        const body = new FakeElement('body');
        body.children = [host];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const hostNode = result.root?.children.find(c => c.tagName === 'MY-WIDGET');
        expect(hostNode?.children.find(c => c.tagName === 'SPAN')).toBeDefined();
        // No buttons / shadow elements should appear.
        expect(hostNode?.children.find(c => c.tagName === 'BUTTON')).toBeUndefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-03: hard cap pre-estimation
//
// The pre-fix walker checked `charsRef.value > maxChars` AFTER pushing each
// node — by the time it noticed the overage we'd already serialized far past
// the budget (E2E findings showed read_page returning 70k chars for a 30k
// budget). The fix adds a pre-serialization projection: before walking each
// element, estimate its subtree size and bail if it would exceed the budget.
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — M-03 hard cap', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('marks truncated and stops walking when maxChars projection is exceeded', () => {
        // Make a wide body with many siblings so the projection check fires.
        const body = new FakeElement('body');
        for(let i = 0; i < 200; i += 1) {
            body.children.push(new FakeElement('div', { textContent: `child-${i.toString()}` }));
        }

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   500,  // small enough to trigger truncation
            rootRefKey: undefined,
        });
        expect(result.truncated).toBe(true);
        // Even with 200 children the chars estimate must stay close to the budget.
        // Allow some slop for the per-node overhead but it should not be 10x over.
        expect(result.chars).toBeLessThan(2000);
    });

    it('does not mark truncated when the tree fits comfortably under maxChars', () => {
        const body = new FakeElement('body');
        body.children = [new FakeElement('span', { textContent: 'hi' })];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   50_000,
            rootRefKey: undefined,
        });
        expect(result.truncated).toBe(false);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// L-FA / M-BB: script/style text-content discipline
//
// `Element.textContent` includes ALL descendant text — including the source
// of inline `<script>` and `<style>` children. Without the fix the AT-tree's
// `name` strings carried entire CSS rules (MDN `:host{display:contents}`,
// NYT masthead `#masthead-section-label, ... { display: none }`) and JS
// bootstrap blobs (Reddit `window.hasTabBeenBackgrounded=...`, chatgpt.com
// `window.__oai_logHTML?window.__oai_logHTML():window.__oai_SSR_HTML=...`).
// The walker now uses `textContentSkippingScripts` for the text fallback in
// `getName` (and for `aria-labelledby` IDREFS), and additionally drops
// SCRIPT/STYLE/NOSCRIPT/TEMPLATE elements from being walked at all.
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — L-FA script/style text cleanliness', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('does not include <script> source in the name fallback', () => {
        // The chatgpt.com M-BB pattern: a div whose first visible text is
        // "Drop images to upload" followed by an inline <script> that
        // assigns `window.__oai_logHTML`. The pre-fix name was
        // "Drop images to uploadImageswindow.__oai_logHTML?...". Now only
        // the visible text survives.
        const script = new FakeElement('script', {
            textContent: 'window.__oai_logHTML?window.__oai_logHTML():window.__oai_SSR_HTML=Date.now();',
        });
        const target = new FakeElement('div', { textContent: 'Drop images to upload' });
        target.children = [script];

        const body = new FakeElement('body');
        body.children = [target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const targetNode = result.root?.children.find(c => c.tagName === 'DIV');
        expect(targetNode?.name).toBe('Drop images to upload');
        // Negative assertion: the script payload must not leak in.
        expect(targetNode?.name).not.toContain('__oai_logHTML');
        expect(targetNode?.name).not.toContain('window.');
    });

    it('does not include <style> CSS rules in the name fallback', () => {
        // MDN web-component pattern: a custom element with an inline style.
        // `<mdn-button><style>:host{display:contents}</style>Click me</mdn-button>`
        // Pre-fix name was ":host{display:contents}Click me". Now just
        // "Click me".
        const style = new FakeElement('style', {
            textContent: ':host{display:contents}',
        });
        const target = new FakeElement('mdn-button', { textContent: 'Click me' });
        // Order matters in the DOM — the inheritedTextContent comes first as
        // a leading text-node child, so the style is the second child element.
        target.children = [style];

        const body = new FakeElement('body');
        body.children = [target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const targetNode = result.root?.children.find(c => c.tagName === 'MDN-BUTTON');
        expect(targetNode?.name).toBe('Click me');
        expect(targetNode?.name).not.toContain(':host');
        expect(targetNode?.name).not.toContain('display:');
    });

    it('does not enumerate a top-level <style> element as a walked node', () => {
        // Element-level skipTags filter: SCRIPT/STYLE/NOSCRIPT/TEMPLATE
        // should never appear as walk candidates. Pre-fix, a <style> in
        // the body was walked and its CSS source became the `name`.
        const style = new FakeElement('style', {
            textContent: '#masthead-section-label, ... { display: none }',
        });
        const button = new FakeElement('button', { textContent: 'click me' });
        const body = new FakeElement('body');
        body.children = [style, button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        // Style must not be in the tree.
        expect(result.root?.children.find(c => c.tagName === 'STYLE')).toBeUndefined();
        // Button must still be there.
        expect(result.root?.children.find(c => c.tagName === 'BUTTON')).toBeDefined();
    });

    it('does not enumerate <script> / <noscript> / <template> as walked nodes', () => {
        const script = new FakeElement('script', { textContent: 'var x = 1;' });
        const noscript = new FakeElement('noscript', { textContent: 'fallback' });
        const tpl = new FakeElement('template', { textContent: '<div>x</div>' });
        const button = new FakeElement('button', { textContent: 'click' });
        const body = new FakeElement('body');
        body.children = [script, noscript, tpl, button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const tags = (result.root?.children ?? []).map(c => c.tagName);
        // tagName is emitted verbatim from the DOM (UPPER-case), so the
        // walker output is compared case-sensitively against UPPER-case names.
        expect(tags).not.toContain('SCRIPT');
        expect(tags).not.toContain('NOSCRIPT');
        expect(tags).not.toContain('TEMPLATE');
        expect(tags).toContain('BUTTON');
    });

    it('aria-labelledby resolution also skips descendant script/style text', () => {
        // A label element with `<style>` and `<script>` children plus visible
        // text. The accessible name must be the visible text only.
        const innerStyle = new FakeElement('style', { textContent: '.x { color: red; }' });
        const innerScript = new FakeElement('script', { textContent: 'alert(1);' });
        const label = new FakeElement('span', { id: 'lbl1', textContent: 'Save changes' });
        label.children = [innerStyle, innerScript];

        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'lbl1' } });
        const body = new FakeElement('body');
        body.children = [label, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const targetNode = result.root?.children.find(c => c.tagName === 'DIV');
        expect(targetNode?.name).toBe('Save changes');
        expect(targetNode?.name).not.toContain('color:');
        expect(targetNode?.name).not.toContain('alert');
    });

    it('preserves visible text from non-skipped descendants (regression guard)', () => {
        // An element with NO script/style children: behaviour must be
        // identical to the pre-fix baseline.
        const inner = new FakeElement('span', { textContent: 'inner ' });
        const outer = new FakeElement('div', { textContent: 'outer ' });
        outer.children = [inner];

        const body = new FakeElement('body');
        body.children = [outer];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });
        const outerNode = result.root?.children.find(c => c.tagName === 'DIV');
        expect(outerNode?.name).toBe('outer inner');
    });
});

describe('readPageInjected — tagName casing contract', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('emits the root and descendant tagName verbatim (UPPER-case), not lower-cased', () => {
        // Contract: the wire `tagName` is `el.tagName` as the DOM reports it —
        // UPPER-case for HTML elements (BODY, DIV, A, BUTTON) — so a
        // case-sensitive chrome-trained client matches. The walker MUST NOT
        // lower-case it. (Bug: lower-casing silently broke `tagName === 'BUTTON'`
        // style checks on Safari.)
        const anchor = new FakeElement('a', { attrs: { href: '/next' }, textContent: 'Next' });
        const button = new FakeElement('button', { textContent: 'Go' });
        const body = new FakeElement('body');
        body.children = [anchor, button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });

        // Root is the <body>: UPPER-case, matched case-sensitively.
        expect(result.root?.tagName).toBe('BODY');

        const tags = (result.root?.children ?? []).map(c => c.tagName);
        expect(tags).toContain('A');
        expect(tags).toContain('BUTTON');
        // Defensive: the lower-case spellings must NOT appear.
        expect(tags).not.toContain('a');
        expect(tags).not.toContain('button');
    });

    it('keeps role lower-case even though tagName is UPPER-case', () => {
        // role falls back to the lower-cased tag name when no explicit `role`
        // attribute is present. This is intentional and MUST stay lower-case
        // (only `tagName` was un-lower-cased). A <button> → tagName 'BUTTON',
        // role 'button'.
        const button = new FakeElement('button', { textContent: 'Go' });
        const body = new FakeElement('body');
        body.children = [button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: undefined,
        });

        const node = result.root?.children.find(c => c.tagName === 'BUTTON');
        expect(node).toBeDefined();
        expect(node?.tagName).toBe('BUTTON');
        expect(node?.role).toBe('button');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Plain mode (full-output second pass)
// ─────────────────────────────────────────────────────────────────────────────

interface RegistryView {
    idToRef:    Map<string, { generation: number }>
    counter:    number
    generation: number
}

function registryView(): RegistryView {
    return (globalThis as Record<string, unknown>)[REGISTRY_KEY] as RegistryView;
}

/** A body with `n` buttons, each with a long label, to overflow small budgets. */
function bigBody(n: number): FakeElement {
    const body = new FakeElement('body');
    body.children = Array.from({ length: n }, (_, i) => new FakeElement('button', { textContent: `Button number ${i.toString()} `.repeat(4) }));
    return body;
}

function hasRefKeys(node: InjectedReadPageNode): boolean {
    return 'refId' in node || 'selector' in node || node.children.some(c => hasRefKeys(c));
}

function countNodes(node: { children: unknown[] } | null): number {
    if(node === null) {
        return 0;
    }
    return 1 + node.children.reduce<number>((n, c) => n + countNodes(c as { children: unknown[] }), 0);
}

describe('readPageInjected — plain mode', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('emits no refId/selector keys and leaves the registry untouched', () => {
        restore = installDocument(makeDoc(bigBody(5)));
        readPageInjected({ depth: 5, filter: 'all', maxChars: 10_000, rootRefKey: undefined });
        const before = registryView();
        const snapshot = { counter: before.counter, generation: before.generation, size: before.idToRef.size };

        const result = readPageInjected({ depth: 5, filter: 'all', maxChars: 10_000, rootRefKey: undefined, plain: true });

        expect(result.root).not.toBeNull();
        expect(hasRefKeys(result.root!)).toBe(false);
        expect(result.root?.children).toHaveLength(5);
        const after = registryView();
        expect({ counter: after.counter, generation: after.generation, size: after.idToRef.size }).toEqual(snapshot);
    });

    it('does not delete a stale root entry (registry is read-only)', () => {
        const child = new FakeElement('button', { textContent: 'gone' });
        const body = new FakeElement('body');
        body.children = [child];
        restore = installDocument(makeDoc(body));
        const key = seedRegistry(child);
        child.isConnected = false;

        const result = readPageInjected({ depth: 5, filter: 'all', maxChars: 10_000, rootRefKey: key, plain: true });

        expect(result.error).toBe('element-not-found');
        expect(registryView().idToRef.has(key)).toBe(true);
    });

    it('walks past the inline budget when given the larger budget', () => {
        restore = installDocument(makeDoc(bigBody(50)));
        const inline = readPageInjected({ depth: 5, filter: 'all', maxChars: 1000, rootRefKey: undefined });
        const full = readPageInjected({ depth: 5, filter: 'all', maxChars: 5_000_000, rootRefKey: undefined, plain: true });

        expect(inline.truncated).toBe(true);
        expect(full.truncated).toBe(false);
        expect(countNodes(full.root)).toBe(51);
        expect(countNodes(full.root)).toBeGreaterThan(countNodes(inline.root));
    });

    /**
     * Replace the page-world clock with one that advances 1 ms per read, so
     * the deadline is hit after a known number of nodes with no real waiting.
     */
    function installTickingClock(): () => void {
        const perf = globalThis.performance as { now: () => number };
        const original = perf.now;
        let t = 1000;
        perf.now = () => {
            t += 1;
            return t;
        };
        return () => {
            perf.now = original;
        };
    }

    it('stops at the deadline and returns what it collected, marked truncated', () => {
        const restoreDoc = installDocument(makeDoc(bigBody(50)));
        const restoreClock = installTickingClock();
        restore = () => {
            restoreClock();
            restoreDoc();
        };
        // One clock read at the start, then one per node: ~10 nodes fit in 10 ms.
        const result = readPageInjected({ depth: 5, filter: 'all', maxChars: 5_000_000, rootRefKey: undefined, plain: true, plainDeadlineMs: 10 });

        expect(result.truncated).toBe(true);
        expect(result.root).not.toBeNull();
        expect(countNodes(result.root)).toBeGreaterThan(1);
        expect(countNodes(result.root)).toBeLessThan(51);
    });

    it('returns no tree when the deadline has already passed at the root', () => {
        restore = installDocument(makeDoc(bigBody(5)));
        const result = readPageInjected({ depth: 5, filter: 'all', maxChars: 5_000_000, rootRefKey: undefined, plain: true, plainDeadlineMs: 0 });
        expect(result.truncated).toBe(true);
        expect(result.root).toBeNull();
    });

    it('never applies the deadline to the normal (pass 1) walk', () => {
        const restoreDoc = installDocument(makeDoc(bigBody(50)));
        const restoreClock = installTickingClock();
        restore = () => {
            restoreClock();
            restoreDoc();
        };
        const result = readPageInjected({ depth: 5, filter: 'all', maxChars: 5_000_000, rootRefKey: undefined, plainDeadlineMs: 0 });
        expect(result.truncated).toBe(false);
        expect(countNodes(result.root)).toBe(51);
    });

    it('cuts long attribute values (data: URIs) to 2,000 chars with a visible marker', () => {
        const dataUri = `data:image/png;base64,${'A'.repeat(10_000)}`;
        const body = new FakeElement('body');
        body.children = [new FakeElement('img', { attrs: { src: dataUri, alt: 'pic' } })];
        restore = installDocument(makeDoc(body));

        const plain = readPageInjected({ depth: 5, filter: 'all', maxChars: 5_000_000, rootRefKey: undefined, plain: true });
        const src = plain.root?.children[0]?.attributes.src ?? '';
        expect(src).toBe(`${dataUri.slice(0, 2000)}…[cut: ${(dataUri.length - 2000).toString()} more chars]`);
        expect(plain.root?.children[0]?.attributes.alt).toBe('pic');

        // Pass 1 is unchanged: attributes come through whole.
        const normal = readPageInjected({ depth: 5, filter: 'all', maxChars: 5_000_000, rootRefKey: undefined });
        expect(normal.root?.children[0]?.attributes.src).toBe(dataUri);
    });

    it('counts attributes in its size estimate (pass 1 does not)', () => {
        const body = new FakeElement('body');
        body.children = Array.from({ length: 50 }, () => new FakeElement('a', { attrs: { href: `https://x.test/${'p'.repeat(1500)}` } }));
        restore = installDocument(makeDoc(body));

        const plain = readPageInjected({ depth: 5, filter: 'all', maxChars: 20_000, rootRefKey: undefined, plain: true });
        const normal = readPageInjected({ depth: 5, filter: 'all', maxChars: 20_000, rootRefKey: undefined });

        // 50 × ~1.5 KB of href is far past 20,000 chars; only the plain walk sees it.
        expect(plain.truncated).toBe(true);
        expect(plain.chars).toBeGreaterThan(normal.chars);
        expect(countNodes(plain.root)).toBeLessThan(51);
        expect(normal.truncated).toBe(false);
        expect(countNodes(normal.root)).toBe(51);
    });
});

describe('read_page handler — inline refs survive the full-output pass (end to end)', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
        resetRefMapForTesting();
    });

    it('acts on an inline ref after a truncated read', async () => {
        resetRefMapForTesting();
        // body > 60 × (div > button): nested so the inline hard-trim keeps
        // the divs (and their refs) while chopping the deeper buttons.
        const body = new FakeElement('body');
        body.children = Array.from({ length: 60 }, (_, i) => {
            const div = new FakeElement('div');
            div.children = [new FakeElement('button', { textContent: `Button ${i.toString()}` })];
            return div;
        });
        restore = installDocument(makeDoc(body));
        // Run the injected functions for real against the fake DOM.
        const browser = createMockBrowserApi({
            executeScriptStub: details => [{ result: (details.func as (...a: unknown[]) => unknown)(...details.args) }],
        });
        const handler = buildReadPageHandler({ browser, refMap });

        // Big enough for <body> plus some of the divs, far too small for all 60.
        const result = await handler({ tabId: 7, max_chars: 4000 }, { mcpUuid: 'MCP' });

        expect(result.truncated).toBe(true);
        expect(browser.calls.executeScript).toHaveLength(2);
        expect(result._fullOutput?.ext).toBe('json');
        const fullTree = JSON.parse(result._fullOutput?.content ?? 'null') as { children: unknown[] };
        expect(countNodes(fullTree)).toBe(121);
        expect(result._fullOutput?.content).not.toContain('refId');
        expect(result._fullOutput?.content).not.toContain('inj_');

        // Every inline ref still resolves in the background ref-map AND its
        // registry key still probes as current in the page world.
        const inlineRefs: string[] = [];
        const collect = (n: { refId: string, children: unknown[] } | null): void => {
            if(n !== null) {
                inlineRefs.push(n.refId);
                for(const c of n.children) {
                    collect(c as { refId: string, children: unknown[] });
                }
            }
        };
        collect(result.root);
        expect(inlineRefs.length).toBeGreaterThan(1);
        for(const ref of inlineRefs) {
            const entry = refMap.resolve(7, 'MCP', ref);
            expect(entry).toBeDefined();
            expect(probeRefInjected({ refKey: entry!.selector }).found).toBe(true);
        }
    });
});
