/**
 * Exhaustiveness helper for discriminated-union switch statements.
 *
 * When all variants of a discriminated union are handled in a switch, TypeScript
 * narrows `x` to `never` in the default branch and `assertNever(x)` is provably
 * unreachable at compile time. Adding a new variant without updating the switch
 * surfaces as a compile error here.
 *
 * At runtime, if a value still slips through (e.g. an unvalidated boundary
 * delivered an unknown discriminator), this throws a typed
 * {@link InvariantViolationError} so the failure carries a clear `code` on the
 * wire.
 *
 * @param x       - The value that should have been narrowed to `never`.
 * @param message - Optional override for the default `Unexpected value: <json>`.
 */

import { InvariantViolationError } from '../errors';

export function assertNever(x: never, message?: string): never {
    const stringified = ((): string => {
        try {
            return JSON.stringify(x);
        } catch{
            return String(x);
        }
    })();
    const msg = message ?? `Unexpected value: ${stringified}`;
    throw new InvariantViolationError('assertNever', msg, { value: x });
}
