import { afterEach, beforeEach } from 'bun:test';
import { resetRefHwmForTesting } from '@/extension/dom';
import { installRefRegistry, type RefRegistryState } from '@/extension/dom/injected-ref-registry';
import type { RefRegistryMissing } from '@/shared';

/** The ISOLATED-world global the page's ref registry lives on. */
export const REF_REGISTRY_KEY = '__csc_ref_registry__v3';

function reset(): void {
    resetRefHwmForTesting();
    // Unit tests run the injected functions directly, so the page registry
    // lands on this process's globalThis; drop it too.
    Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
}

/**
 * Isolate the `refHwm` singleton (mark, attached storage, queued work) and the
 * page ref registry at both boundaries of every test in this file. Bun
 * randomizes across files: afterEach alone cannot protect the first test from
 * another file's leftovers.
 */
export function isolateRefState(): void {
    beforeEach(reset);
    afterEach(reset);
}

/** The page registry on this process's globalThis, state included; `undefined` when none is installed. */
export function refRegistry(): RefRegistryState | undefined {
    return (globalThis as Record<string, unknown>)[REF_REGISTRY_KEY] as RefRegistryState | undefined;
}

/** Install the page registry (if missing) and return it. */
export function installedRefRegistry(): RefRegistryState {
    installRefRegistry();
    const registry = refRegistry();
    if(registry === undefined) {
        throw new Error('installRefRegistry left no registry');
    }
    return registry;
}

/** No ceiling: for tests that number elements directly, outside any allocating call's reserve. */
export const NO_CEILING = Number.POSITIVE_INFINITY;

/**
 * Number `el` in the page registry (installed if missing) with no ceiling,
 * as an allocating call would with room to spare; returns its number.
 */
export function numberElement(el: object, hwm = 0): number {
    // boundary cast: test fakes stand in for DOM elements; the registry only keys on identity
    const n = installedRefRegistry().refNumberFor(el as Element, hwm, NO_CEILING);
    if(n === undefined) {
        throw new Error('refNumberFor refused a number with no ceiling');
    }
    return n;
}

/**
 * An allocating injected function (`findInjected`, `readPageInjected`) called
 * the way its handler calls it: when it reports `registryMissing`, install the
 * registry and call it once more.
 */
export function installingRegistry<A, T extends object>(func: (args: A) => T | RefRegistryMissing): (args: A) => T {
    return (args: A): T => {
        let result = func(args);
        if('registryMissing' in result) {
            installRefRegistry();
            result = func(args);
        }
        if('registryMissing' in result) {
            throw new Error('the registry is still missing after installRefRegistry');
        }
        return result;
    };
}
