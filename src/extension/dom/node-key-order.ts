/**
 * Key order of the objects nested in a `read_page` tree node. The page walker
 * builds them in a fixed order, but Safari hands an `executeScript` result
 * back to the background page with the keys of every nested object in no fixed
 * order (different per call), so the printers (`nodeFields`,
 * `src/extension/dom/tree-lines.ts`) re-establish one: the documented order
 * where there is one, else sorted. Two walks of an unchanged page then print
 * identical text.
 */

/**
 * The attributes a node carries, in the order the walker collects them
 * (`collectAttrs` in `injected-read-page.ts`, which iterates this list).
 */
export const ATTRIBUTE_KEYS = ['id', 'name', 'type', 'href', 'src', 'placeholder', 'value', 'aria-label', 'role', 'alt', 'title'];

/**
 * A copy of `object` with its keys in order: those of `known` first, in that
 * order (those it does not have are skipped), then any other key, sorted by
 * UTF-16 code units. Keys with an `undefined` value are left out, as
 * `JSON.stringify` leaves them out.
 */
export function inKeyOrder(object: object, known: readonly string[]): Record<string, unknown> {
    const present = Object.entries(object).filter(([, value]) => value !== undefined);
    const rank = new Map(known.map((key, index) => [key, index] as const));
    const byKnownOrder = present.filter(([key]) => rank.has(key)).toSorted(([a], [b]) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
    const rest = present.filter(([key]) => !rank.has(key)).toSorted(([a], [b]) => (a < b ? -1 : Number(a > b)));
    // `fromEntries` defines own properties, so a key such as `__proto__` stays a key.
    return Object.fromEntries([...byKnownOrder, ...rest]);
}
