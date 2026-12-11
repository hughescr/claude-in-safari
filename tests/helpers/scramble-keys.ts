/**
 * What Safari does to an `executeScript` result: every nested object comes back
 * with its keys in an order of its own. A deterministic stand-in: a copy of
 * `value` with the keys of every object, at every depth, in an order that
 * depends on `seed` (`seed` 0 is the reverse of the original; arrays keep
 * their order). Never equal to the original order for an object of two or more
 * keys when `seed` is 0.
 */
export function scrambleKeys(value: unknown, seed = 0): unknown {
    if(Array.isArray(value)) {
        return value.map(item => scrambleKeys(item, seed));
    }
    if(typeof value !== 'object' || value === null) {
        return value;
    }
    const keys = Object.keys(value);
    // Rotate by the seed, then reverse: a different order per seed, all deterministic.
    const turn = keys.length === 0 ? 0 : seed % keys.length;
    const ordered = [...keys.slice(turn), ...keys.slice(0, turn)].toReversed();
    return Object.fromEntries(ordered.map(key => [key, scrambleKeys((value as Record<string, unknown>)[key], seed)] as const));
}
