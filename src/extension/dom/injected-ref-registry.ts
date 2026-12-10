/**
 * ISOLATED-world injected function that installs the page's element-ref
 * registry: the ONE copy of the code that numbers and looks up elements (see
 * `src/shared/refs.ts`).
 *
 * The registry is an object with methods on the ISOLATED world's
 * `globalThis.__csc_ref_registry__v3`, one per document. Every injected
 * function that uses refs reads that global and calls its methods; none
 * carries registry code of its own. When `find` / `read_page` find no
 * registry they return `{ registryMissing: true }` without doing anything
 * else, and their handler runs this function in the same tab and ISOLATED
 * world, then calls them once more. Functions that only look refs up treat a
 * missing registry as a miss (no ref was ever issued in that document).
 *
 * Like every injected function this is serialized with
 * `Function.prototype.toString` and must be self-contained. It is idempotent:
 * an existing registry is kept as it is.
 *
 * Security note: ISOLATED world, so page-world JS cannot see, pre-plant or
 * tamper with the registry or its methods. The registry never mutates the
 * DOM: no attributes are stamped on numbered elements.
 */

import type { RefLookup, RefRegistry, RefRegistryHost } from '../../shared';

/** The registry with its state, as {@link installRefRegistry} builds it. */
export interface RefRegistryState extends RefRegistry {
    counter:        number
    /** Element → its number. Weak: a collected element drops out on its own. */
    elToId:         WeakMap<Element, number>
    /** Number → its element. Dead entries are swept by `refNumberFor`. */
    idToRef:        Map<number, WeakRef<Element>>
    /** `idToRef.size` right after the last sweep (0 before the first). */
    sizeAfterSweep: number
}

export interface InstallRefRegistryResult {
    /** `false` when the page already had a registry (it was kept). */
    installed: boolean
}

export function installRefRegistry(): InstallRefRegistryResult {
    const host = globalThis as RefRegistryHost;
    if(host.__csc_ref_registry__v3 !== undefined) {
        return { installed: false };
    }
    // An older build's data-only registry in this document may have issued
    // numbers: start above its counter, so they are never issued again here
    // (the counter is folded into the global mark like any other).
    const oldCounter = host.__csc_ref_registry__v2?.counter;
    const registry: RefRegistryState = {
        elToId:         new WeakMap(),
        idToRef:        new Map(),
        counter:        typeof oldCounter === 'number' && Number.isFinite(oldCounter) && oldCounter > 0 ? Math.ceil(oldCounter) : 0,
        sizeAfterSweep: 0,
        /**
         * The permanent ref number of `el`: the one it already has, or the
         * next number above both the registry counter and the global
         * high-water mark, provided that number is at most `ceiling`;
         * `undefined` (nothing numbered) when it would be above it. Before a
         * new number, dead entries are swept once the table has doubled
         * since the last sweep (and holds at least 1,024), so sweeping costs
         * O(1) amortized per allocation. Alive-but-disconnected entries
         * stay: the element may be re-attached. Never touches the DOM.
         */
        refNumberFor:   (el: Element, hwm: number, ceiling: number): number | undefined => {
            const known = registry.elToId.get(el);
            if(known !== undefined) {
                return known;
            }
            const next = Math.max(registry.counter, hwm) + 1;
            if(next > ceiling) {
                return undefined;
            }
            if(registry.idToRef.size >= Math.max(1024, 2 * registry.sizeAfterSweep)) {
                for(const [n, ref] of registry.idToRef) {
                    if(ref.deref() === undefined) {
                        registry.idToRef.delete(n);
                    }
                }
                registry.sizeAfterSweep = registry.idToRef.size;
            }
            registry.counter = next;
            registry.elToId.set(el, registry.counter);
            registry.idToRef.set(registry.counter, new WeakRef(el));
            return registry.counter;
        },
        /** The live, connected element numbered `n`, or why there is none. */
        elementForRef: (n: number): RefLookup => {
            const live = registry.idToRef.get(n)?.deref();
            if(live === undefined) {
                return { reason: 'element-not-found' };
            }
            return live.isConnected ? { el: live } : { reason: 'disconnected' };
        },
    };
    host.__csc_ref_registry__v3 = registry;
    return { installed: true };
}
