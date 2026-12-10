/**
 * Public barrel for generic, dependency-light utilities.
 *
 * Boundary policy: `utils` may import from `errors` (for typed throws like
 * {@link InvariantViolationError}) but nothing higher up the stack. Keep the
 * helpers tiny and reusable — anything domain-specific belongs in its
 * respective module.
 */

export { assertNever } from './assert-never';
export { findCleanCutPoint, truncateToUtf8Bytes, utf8ByteLength } from './utf8';

/**
 * Sleep for `ms` milliseconds. Resolves no earlier than `ms` from now.
 *
 * Pure wrapper around `setTimeout`; tests can fake-timer it.
 */
export function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * Narrow `x` to a non-null, non-array plain object.
 *
 * `typeof null === 'object'` and `typeof [] === 'object'`, so this
 * is the canonical safe predicate before keying into an `unknown`.
 */
export function isObject(x: unknown): x is Record<string, unknown> {
    return typeof x === 'object' && x !== null && !Array.isArray(x);
}
