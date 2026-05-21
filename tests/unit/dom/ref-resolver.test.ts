/**
 * Unit tests for `src/extension/dom/ref-resolver.ts`.
 *
 * The resolver is an ISOLATED-world injected helper used by background
 * handlers that need to translate an `inj_<N>` registry key into either a
 * connected-element confirmation (`ref_unknown` vs `ref_stale` distinction)
 * or a `{rect, role}` payload for Swift's HID click fast-path.
 *
 * These tests exercise the function directly under the same isolation
 * discipline used by the other injected-function suites: install a fake
 * `globalThis.__csc_ref_registry__v1` shape, call the function, assert.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { probeRefInjected } from '@/extension/dom/ref-resolver';

// ──────────────────────────────────────────────────────────────────────────
// Fake DOM scaffolding
// ──────────────────────────────────────────────────────────────────────────

class FakeElement {
    public isConnected = true;

    public scrollIntoViewCalls: { args: unknown }[] = [];

    public constructor(
        public readonly tagName: string,
        public readonly attributes: Record<string, string> = {},
        public readonly rect: { left: number, top: number, width: number, height: number } = {
            left: 10, top: 20, width: 100, height: 40,
        }
    ) {}

    public getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
    }

    public getBoundingClientRect(): DOMRectReadOnly {
        return {
            x:      this.rect.left,
            y:      this.rect.top,
            left:   this.rect.left,
            top:    this.rect.top,
            width:  this.rect.width,
            height: this.rect.height,
            right:  this.rect.left + this.rect.width,
            bottom: this.rect.top + this.rect.height,
            toJSON: (): unknown => this.rect,
        };
    }

    public scrollIntoView(args?: unknown): void {
        this.scrollIntoViewCalls.push({ args });
    }
}

interface FakeRegistryEntry {
    weakRef:    { deref: () => FakeElement | null }
    generation: number
}

interface FakeRegistry {
    elToId:     WeakMap<object, string>
    idToRef:    Map<string, FakeRegistryEntry>
    counter:    number
    generation: number
}

/**
 * Build a fake registry. By default every seeded entry is stamped at the
 * registry's current generation (so the generation staleness check passes).
 * `opts.generation` sets the registry's current generation; pass an
 * `entryGeneration` per-key map to deliberately stamp entries at an older
 * generation and exercise the `stale_generation` path.
 */
function installRegistry(
    entries: Record<string, FakeElement | null>,
    opts: { generation?: number, entryGeneration?: Record<string, number> } = {}
): FakeRegistry {
    const root = globalThis as Record<string, unknown>;
    const registryGeneration = opts.generation ?? 0;
    const idToRef = new Map<string, FakeRegistryEntry>();
    for(const [key, el] of Object.entries(entries)) {
        idToRef.set(key, {
            weakRef:    { deref: () => el },
            generation: opts.entryGeneration?.[key] ?? registryGeneration,
        });
    }
    const registry: FakeRegistry = {
        elToId:     new WeakMap(),
        idToRef,
        counter:    idToRef.size,
        generation: registryGeneration,
    };
    root.__csc_ref_registry__v1 = registry;
    return registry;
}

function clearRegistry(): void {
    const root = globalThis as Record<string, unknown>;
    delete root.__csc_ref_registry__v1;
}

describe('probeRefInjected (cluster-1 ref-resolver)', () => {
    afterEach(() => {
        clearRegistry();
    });

    it('returns found:true with rect+role when the registry resolves to a live element', () => {
        const el = new FakeElement('BUTTON', { role: 'menuitem' }, { left: 100, top: 50, width: 80, height: 40 });
        installRegistry({ inj_0: el });

        // boundary cast: probeRefInjected is typed against the production
        // DOM `Element`; FakeElement deliberately implements only the
        // subset of methods the helper uses.
        const result = probeRefInjected({ refKey: 'inj_0' });

        expect(result.found).toBe(true);
        expect(result.role).toBe('menuitem');
        expect(result.rect).toEqual({ x: 100, y: 50, width: 80, height: 40 });
    });

    it('falls back to tagName.toLowerCase() when no explicit role attribute', () => {
        // Mirrors the existing fallback in find/read_page's getRole.
        const el = new FakeElement('DIV', {});
        installRegistry({ inj_0: el });

        const result = probeRefInjected({ refKey: 'inj_0' });
        expect(result.found).toBe(true);
        expect(result.role).toBe('div');
    });

    it('scrolls the element into view with block:center before measuring the rect', () => {
        // Swift's HID fast-path clicks at the rect center returned here.
        // If the element is off-screen the click misses, so the resolver
        // is responsible for bringing it on-screen first. block:center
        // matches the synthetic-click path (`clickInjected`) so the two
        // paths land on identical rects for the same ref.
        const el = new FakeElement('BUTTON');
        installRegistry({ inj_0: el });

        probeRefInjected({ refKey: 'inj_0' });

        expect(el.scrollIntoViewCalls).toHaveLength(1);
        expect(el.scrollIntoViewCalls[0]?.args).toEqual({
            behavior: 'auto',
            block:    'center',
            inline:   'center',
        });
    });

    it('returns found:false with reason:disconnected when the registry has never been initialised', () => {
        // L-02 / cluster-1: the registry is created lazily by the first
        // `find` / `read_page` call. If `probeRefInjected` runs before
        // either has touched the page, there's nothing to look up. The
        // handler maps this to `RefStaleError` (semantically: "no
        // registry => no live element for this key").
        clearRegistry();
        const result = probeRefInjected({ refKey: 'inj_0' });
        expect(result.found).toBe(false);
        expect(result.reason).toBe('disconnected');
        expect(result.role).toBeUndefined();
        expect(result.rect).toBeUndefined();
    });

    it('returns found:false when the registry has no entry for the key', () => {
        // Distinct from the no-registry case but indistinguishable on the
        // wire — the handler still maps this to `RefStaleError`. The
        // *background* `RefMap` has already vouched that the wire-level
        // `ref_<N>` was at some point allocated against this `inj_<N>`,
        // so if the registry has no entry we're definitionally stale.
        installRegistry({ inj_other: new FakeElement('BUTTON') });
        const result = probeRefInjected({ refKey: 'inj_missing' });
        expect(result.found).toBe(false);
        expect(result.reason).toBe('disconnected');
    });

    it('returns found:false when the WeakRef no longer derefs to an element', () => {
        // Simulate the WeakMap-driven GC path: the registry kept the
        // `inj_<N>` key, but the element it pointed at has been collected.
        installRegistry({ inj_gc: null });
        const result = probeRefInjected({ refKey: 'inj_gc' });
        expect(result.found).toBe(false);
        expect(result.reason).toBe('disconnected');
    });

    it('returns found:false reason:disconnected and prunes the entry when isConnected is false', () => {
        // Element survived GC but is detached from the document tree
        // (the page replaced/removed it). Reporting it as live would
        // give the model coordinates that hit nothing.
        const el = new FakeElement('BUTTON');
        el.isConnected = false;
        const registry = installRegistry({ inj_detached: el });

        const result = probeRefInjected({ refKey: 'inj_detached' });
        expect(result.found).toBe(false);
        expect(result.reason).toBe('disconnected');
        // Self-healing: the dead entry is dropped so future probes don't
        // keep paying the WeakRef-deref-then-check tax.
        expect(registry.idToRef.has('inj_detached')).toBe(false);
    });

    it('leaves a live entry in place after a successful probe', () => {
        // Negative control for the prune behavior above.
        const el = new FakeElement('BUTTON');
        const registry = installRegistry({ inj_live: el });

        probeRefInjected({ refKey: 'inj_live' });
        expect(registry.idToRef.has('inj_live')).toBe(true);
    });
});

// ──────────────────────────────────────────────────────────────────────────
// N-05 / H-BC: generation-id staleness discriminator
//
// On pushState-driven SPAs (nextjs.org/docs, x.com) a `read_page` ref from
// pass N can still resolve to a still-mounted DOM node after the SPA
// navigates — no `popstate`/nav event fires, so the ISOLATED registry is
// never wiped. Pre-N-05 the old ref silently dispatched a click to a stale
// element. The generation counter discriminates: each fresh walker pass
// bumps `registry.generation`, and refs minted by an earlier pass carry a
// lower per-entry generation. The probe rejects them with
// `reason: 'stale_generation'`.
// ──────────────────────────────────────────────────────────────────────────
describe('probeRefInjected — generation staleness (N-05 / H-BC)', () => {
    afterEach(() => {
        clearRegistry();
    });

    it('resolves a ref whose generation matches the current registry generation', () => {
        // Register at gen 0, resolve at gen 0 → succeeds (the baseline).
        const el = new FakeElement('BUTTON');
        installRegistry({ inj_0: el }, { generation: 0 });
        const result = probeRefInjected({ refKey: 'inj_0' });
        expect(result.found).toBe(true);
    });

    it('rejects a ref minted at an earlier generation after a later walker pass bumps the counter', () => {
        // Register element at gen 0, then a subsequent `read_page` / `find`
        // pass bumped the registry to gen 1. The element is STILL connected
        // (the H-BC pushState-survival case) but the ref belongs to a stale
        // view of the page.
        const el = new FakeElement('BUTTON');
        installRegistry(
            { inj_0: el },
            { generation: 1, entryGeneration: { inj_0: 0 } }
        );
        const result = probeRefInjected({ refKey: 'inj_0' });
        expect(result.found).toBe(false);
        expect(result.reason).toBe('stale_generation');
        // Distinct from the disconnected path — the element is still live.
        expect(el.isConnected).toBe(true);
    });

    it('does NOT prune the stale-generation entry (a concurrent walker may re-register it)', () => {
        // Unlike the disconnected path, a stale-generation entry is left in
        // place: a concurrent `read_page` / `find` pass on the same page may
        // be about to re-discover the same element and refresh its
        // generation. Pruning here would race with that.
        const el = new FakeElement('BUTTON');
        const registry = installRegistry(
            { inj_0: el },
            { generation: 1, entryGeneration: { inj_0: 0 } }
        );
        probeRefInjected({ refKey: 'inj_0' });
        expect(registry.idToRef.has('inj_0')).toBe(true);
    });

    it('two consecutive walker passes: pass-1 refs go stale once pass-2 starts', () => {
        // Pass 1 mints inj_0 at generation 1; pass 2 bumps to generation 2
        // and mints inj_1. After pass 2 starts, inj_0 (gen 1 < current 2) is
        // stale while inj_1 (gen 2 == current) still resolves.
        const elPass1 = new FakeElement('BUTTON');
        const elPass2 = new FakeElement('A');
        installRegistry(
            { inj_0: elPass1, inj_1: elPass2 },
            { generation: 2, entryGeneration: { inj_0: 1, inj_1: 2 } }
        );
        const stale = probeRefInjected({ refKey: 'inj_0' });
        expect(stale.found).toBe(false);
        expect(stale.reason).toBe('stale_generation');

        const fresh = probeRefInjected({ refKey: 'inj_1' });
        expect(fresh.found).toBe(true);
    });

    it('simulates the H-BC scenario: pushState survives the node, bumpGeneration makes the old ref stale', () => {
        // 1. Walker pass mints inj_0 at generation 1 against a live element.
        const node = new FakeElement('BUTTON', { role: 'link' });
        const registry = installRegistry({ inj_0: node }, { generation: 1 });

        // Pre-pushState: the ref resolves normally.
        const before = probeRefInjected({ refKey: 'inj_0' });
        expect(before.found).toBe(true);

        // 2. The SPA does a pushState navigation. The DOM node SURVIVES the
        //    transition (still `isConnected`) and the registry is NOT wiped
        //    (no nav event fired). A fresh `read_page` walker pass then runs
        //    and bumps the generation — we simulate that bump explicitly.
        registry.generation += 1; // now generation 2

        // 3. The model re-uses the OLD inj_0 ref. Pre-N-05 this silently
        //    dispatched a click to the (still-mounted) stale node. Post-N-05
        //    the generation mismatch is caught.
        const after = probeRefInjected({ refKey: 'inj_0' });
        expect(after.found).toBe(false);
        expect(after.reason).toBe('stale_generation');
        // The node itself is still attached — proving the failure is the
        // generation check, not the `isConnected` check.
        expect(node.isConnected).toBe(true);
    });
});

describe('probeRefInjected page-world self-containment', () => {
    it('survives `Function`-string round-trip (executeScript serialization parity)', () => {
        // The injected function is converted to source text by
        // `executeScript({func})` and re-evaluated in the target page's
        // ISOLATED world. We mirror that via `new Function(src)()` so a
        // regression that introduces a closure capture would surface here
        // — same fix class as `injected-form-input` / `injected-find`.
        const src = probeRefInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: simulating page-world isolation
        const detached = new Function(`return (${src})`)() as typeof probeRefInjected;

        const el = new FakeElement('A');
        installRegistry({ inj_0: el });
        try {
            const result = detached({ refKey: 'inj_0' });
            expect(result.found).toBe(true);
            expect(result.role).toBe('a');
        } finally {
            clearRegistry();
        }
    });
});
