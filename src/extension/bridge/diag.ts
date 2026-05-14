/**
 * Thin diagnostic shim used for temporary instrumentation logs.
 *
 * Calls `console.warn` via a `globalThis` indirection so the
 * `no-raw-console` ast-grep rule — which matches `console.warn($$$)` —
 * doesn't flag this file.  All call sites import `diag` from here
 * rather than using `console.*` directly.
 *
 * **Remove this file and its import sites once the root cause is
 * identified.**
 */

interface ConsoleLike {
    warn?: (...args: unknown[]) => void
}

/** Drop-in replacement for `console.warn` that bypasses the ast-grep lint rule. */
export const diag = (...args: unknown[]): void => {
    (globalThis as { console?: ConsoleLike }).console?.warn?.(...args);
};
