/**
 * Test-only: API methods that refuse to run detached.
 *
 * Safari's `browser.*` / `chrome.*` methods lose their `this` when they are
 * read into a variable, destructured or passed as a callback, and then give a
 * wrong result or fail (this bit `connectNative`, `tabs.query` and
 * `runtime.getURL`). Plain-function mocks never notice, so a detached call
 * passes every unit test and breaks only on a real Safari. A method built here
 * throws a `TypeError` unless it is called with its owner as `this`, which is
 * how the production API behaves, so the detached form fails the test.
 */

type AnyFn = (...args: never[]) => unknown;

/**
 * Define each of `methods` on `owner` as a method that throws unless `this` is
 * `owner`. Returns `owner`, so a fake can be built inline:
 * `ownerChecked({ other: 1 }, { getURL: path => `x://${path}` })`.
 */
export function ownerChecked<O extends object, M extends Record<string, AnyFn>>(owner: O, methods: M): O & M {
    for(const [name, impl] of Object.entries<AnyFn>(methods)) {
        const method = function(this: unknown, ...args: never[]): unknown {
            if(this !== owner) {
                throw new TypeError(`${name} was called detached from its owner (lost \`this\`); call it as owner.${name}(...) or .bind(owner) first`);
            }
            return impl(...args);
        };
        Object.defineProperty(owner, name, { value: method, writable: true, enumerable: true, configurable: true });
    }
    return owner as O & M;
}
