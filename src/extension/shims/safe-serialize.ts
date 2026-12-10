/**
 * Structured-clone-friendly serializer for shim-captured argument lists.
 *
 * The captured payloads cross two boundaries:
 *   1. `window.postMessage` (page-world → content-script-world). The browser's
 *      structured clone algorithm rejects functions, DOM nodes, and circular
 *      refs.
 *   2. `runtime.sendMessage` (content-script → background). Same restriction.
 *
 * Rather than hand the runtime a value that might silently throw at the
 * boundary, we shape every captured arg into a value the structured-clone
 * algorithm will happily accept:
 *
 *   - Primitives                     → as-is.
 *   - Plain `Date` / `RegExp`        → stringified to a stable form.
 *   - `Error` instances              → `{ name, message, stack }`.
 *   - DOM nodes (Element)            → `[object Element <tagName>]`.
 *   - Functions                      → `[Function: <name>]`.
 *   - Plain objects / arrays         → walked recursively, with cycle detection
 *                                      collapsing back-edges to `[Circular]`.
 *
 * Depth and node count are capped to keep a malicious or buggy page from
 * blowing the budget on `console.log({ huge })`.
 */

/** Maximum recursion depth before falling back to a placeholder. */
const MAX_DEPTH = 8;

/** Maximum total nodes visited across all args in a single console call. */
const MAX_NODES = 1000;

/**
 * Serialize one argument into a structured-clone-safe value. See module
 * docstring for the conversion table.
 *
 * @param input - The value to serialize.
 * @param sharedCounter - Optional node counter shared across multiple
 *   `safeSerialize` calls in the same console entry. When supplied, the
 *   `MAX_NODES` budget is consumed across all args rather than reset per arg.
 *   Pass `undefined` (or omit) for standalone calls.
 */
export function safeSerialize(input: unknown, sharedCounter?: { n: number }): unknown {
    const seen = new WeakMap<object, true>();
    const counter = sharedCounter ?? { n: 0 };
    return walk(input, 0, seen, counter);
}

/**
 * Top-level walker. Wraps the body in a `try/catch` so an unexpected throw —
 * from a Proxy trap, a getter we forgot to harden, or a host-object oddity —
 * is converted into a `[Serialization failed]` placeholder instead of
 * propagating up and dropping the whole captured entry. Each pathway below
 * adds its own narrower guard so the placeholder is the last line of defense
 * rather than the first.
 */
function walk(
    value: unknown,
    depth: number,
    seen: WeakMap<object, true>,
    counter: { n: number }
): unknown {
    try {
        return walkInner(value, depth, seen, counter);
    } catch{
        return '[Serialization failed]';
    }
}

/** What `walkInner`'s per-kind serializers return for a value they do not handle. */
const NOT_SERIALIZED: unique symbol = Symbol('not-serialized');

/** Shared walk state: the cycle-detection set and the node budget. */
interface WalkState {
    seen:    WeakMap<object, true>
    counter: { n: number }
}

function walkInner(
    value: unknown,
    depth: number,
    seen: WeakMap<object, true>,
    counter: { n: number }
): unknown {
    counter.n += 1;
    if(counter.n > MAX_NODES) {
        return '[Truncated: node budget exceeded]';
    }
    if(depth > MAX_DEPTH) {
        return '[Truncated: depth budget exceeded]';
    }

    const primitive = serializePrimitive(value);
    if(primitive !== NOT_SERIALIZED) {
        return primitive;
    }

    // From here, value is an object.
    const obj = value as object;
    const kind = classifyObject(obj);
    const leaf = serializeLeafObject(obj, kind);
    if(leaf !== NOT_SERIALIZED) {
        return leaf;
    }

    // Cycle detection for plain objects / arrays.
    if(seen.has(obj)) {
        return '[Circular]';
    }
    seen.set(obj, true);
    return serializeContainer(obj, kind, depth, { seen, counter });
}

/** `null`, `undefined`, primitives and functions; {@link NOT_SERIALIZED} for an object. */
function serializePrimitive(value: unknown): unknown {
    switch(typeof value) {
        // `document.all` is the one object whose `typeof` is 'undefined'.
        case 'undefined':
        case 'object': {
            return value === null || value === undefined ? value : NOT_SERIALIZED;
        }
        case 'string':
        case 'number':
        case 'boolean': {
            return value;
        }
        case 'bigint': {
            return `${value.toString()}n`;
        }
        case 'symbol': {
            return value.toString();
        }
        case 'function': {
            const name = readSafe(value, 'name');
            return `[Function: ${typeof name === 'string' && name !== '' ? name : 'anonymous'}]`;
        }
    }
}

/** Which built-in an object is (checks after a throwing Proxy trap stay `false`). */
interface ObjectKind {
    isDate:   boolean
    isRegExp: boolean
    isError:  boolean
    isMap:    boolean
    isSet:    boolean
    isArray:  boolean
}

/**
 * Each `instanceof` check below performs a `Symbol.hasInstance` lookup
 * that, for a Proxy, can invoke the `getPrototypeOf` trap. A hostile
 * page can install a throwing trap; rather than relying on the outer
 * try/catch (which would replace the whole entry with the
 * `[Serialization failed]` placeholder), we wrap the suite in a single
 * try/catch and fall back to "treat as plain object". `readPrototypeSafe`
 * is *also* used down below for the custom-prototype branch — we have
 * belt and suspenders so the page can't escape via either path.
 */
function classifyObject(value: object): ObjectKind {
    const kind: ObjectKind = { isDate: false, isRegExp: false, isError: false, isMap: false, isSet: false, isArray: false };
    try {
        kind.isDate = value instanceof Date;
        kind.isRegExp = value instanceof RegExp;
        kind.isError = value instanceof Error;
        kind.isMap = value instanceof Map;
        kind.isSet = value instanceof Set;
        kind.isArray = Array.isArray(value);
    } catch{
        // Proxy with throwing trap. Fall through; the plain-object branch
        // below uses safe accessors only.
    }
    return kind;
}

/** `Date`, `RegExp`, `Error` and DOM nodes; {@link NOT_SERIALIZED} for anything else. */
function serializeLeafObject(value: object, kind: ObjectKind): unknown {
    if(kind.isDate) {
        return { __type: 'Date', value: (value as Date).toISOString() };
    }
    if(kind.isRegExp) {
        return { __type: 'RegExp', value: (value as RegExp).toString() };
    }
    if(kind.isError) {
        const e = value as Error;
        return {
            __type:  'Error',
            name:    e.name,
            message: e.message,
            stack:   e.stack,
        };
    }
    if(isElementLike(value)) {
        // `tagName` could be a throwing getter installed by the page; fall back
        // to `unknown` so the captured entry isn't lost.
        const tag = readSafe(value, 'tagName');
        const tagStr = typeof tag === 'string' ? tag.toLowerCase() : 'unknown';
        return `[object Element <${tagStr}>]`;
    }
    if(isNodeLike(value)) {
        return '[object Node]';
    }
    return NOT_SERIALIZED;
}

/** Arrays, `Map`s, `Set`s and other objects, their contents walked (already marked seen). */
function serializeContainer(value: object, kind: ObjectKind, depth: number, state: WalkState): unknown {
    const { seen, counter } = state;
    if(kind.isArray) {
        const out: unknown[] = [];
        for(const item of value as unknown[]) {
            out.push(walk(item, depth + 1, seen, counter));
        }
        return out;
    }
    // Map / Set get a tagged shape; their entries get walked. The
    // `instanceof` was hoisted into the prototype-safe `classifyObject`.
    if(kind.isMap) {
        return serializeMap(value as Map<unknown, unknown>, depth, state);
    }
    if(kind.isSet) {
        return serializeSet(value as Set<unknown>, depth, state);
    }
    return serializeObject(value, depth, state);
}

function serializeMap(value: Map<unknown, unknown>, depth: number, { seen, counter }: WalkState): unknown {
    const out: { __type: 'Map', entries: [unknown, unknown][] } = { __type: 'Map', entries: [] };
    // Iteration may throw if `@@iterator` is patched to throw (or if the
    // value is a `Map`-shaped Proxy with a hostile trap). Fall back to a
    // placeholder rather than dropping the entire capture.
    try {
        for(const [k, v] of value) {
            out.entries.push([
                walk(k, depth + 1, seen, counter),
                walk(v, depth + 1, seen, counter),
            ]);
        }
    } catch{
        return { __type: 'Map', entries: '[Throwing iterator]' };
    }
    return out;
}

function serializeSet(value: Set<unknown>, depth: number, { seen, counter }: WalkState): unknown {
    const out: { __type: 'Set', values: unknown[] } = { __type: 'Set', values: [] };
    try {
        for(const v of value) {
            out.values.push(walk(v, depth + 1, seen, counter));
        }
    } catch{
        return { __type: 'Set', values: '[Throwing iterator]' };
    }
    return out;
}

/** Any other object — walk its own enumerable properties. */
function serializeObject(value: object, depth: number, { seen, counter }: WalkState): Record<string, unknown> {
    const proto = readPrototypeSafe(value);
    // Class instance with custom prototype. Best-effort: keep the
    // constructor name as a hint and walk its enumerable props.
    // `constructor` and `constructor.name` can both throw on hostile
    // Proxies; default to 'Object' if so.
    const out: Record<string, unknown> = proto !== null && proto !== Object.prototype
        ? { __type: readConstructorNameSafe(value) }
        : {};
    for(const key of ownKeysSafe(value)) {
        out[key] = walkProperty(value as Record<string, unknown>, key, depth, seen, counter);
    }
    return out;
}

/**
 * Read a single property without invoking a throwing getter. Returns
 * `undefined` (not the placeholder string) on throw — the caller decides what
 * the missing-value sentinel should be.
 */
function readSafe(obj: object, key: string): unknown {
    try {
        return (obj as Record<string, unknown>)[key];
    } catch{
        return undefined;
    }
}

/**
 * Wrap `Object.getPrototypeOf` so a hostile `getPrototypeOf` Proxy trap is
 * neutralized; we treat a throwing trap as `null` (i.e. "behave like a plain
 * object without a custom prototype").
 */
function readPrototypeSafe(value: object): unknown {
    try {
        return Object.getPrototypeOf(value) as unknown;
    } catch{
        return null;
    }
}

/**
 * Read `value.constructor.name`, defending against:
 *   - a throwing `constructor` getter
 *   - a `constructor` whose `name` getter throws
 *   - missing or non-string `name`
 *
 * Falls back to `'Object'` so the produced `__type` tag is always a string.
 */
function readConstructorNameSafe(value: unknown): string {
    let ctor: unknown;
    try {
        ctor = (value as { constructor?: unknown }).constructor;
    } catch{
        return 'Object';
    }
    if(ctor === null || typeof ctor !== 'function') {
        return 'Object';
    }
    let name: unknown;
    try {
        name = (ctor as { name?: unknown }).name;
    } catch{
        return 'Object';
    }
    return typeof name === 'string' && name !== '' ? name : 'Object';
}

/**
 * `Object.keys(value)` triggers the `ownKeys` Proxy trap, which can throw.
 * Fall back to an empty key list so the surrounding walk still emits the
 * tagged `__type` envelope without crashing.
 */
function ownKeysSafe(value: object): string[] {
    try {
        return Object.keys(value);
    } catch{
        return [];
    }
}

/**
 * Read `obj[key]` and recurse into it. Wraps the property access in
 * `try/catch` because a malicious page can install a throwing getter
 * (`Object.defineProperty(window, 'x', { get(){ throw 'pwned' } })`); without
 * this guard, the exception would bubble out of `walk`, get swallowed by the
 * outer `try/catch` in the console shim, and silently drop the entire entry —
 * a per-domain DoS on log capture.
 */
function walkProperty(
    obj: Record<string, unknown>,
    key: string,
    depth: number,
    seen: WeakMap<object, true>,
    counter: { n: number }
): unknown {
    let propertyValue: unknown;
    try {
        propertyValue = obj[key];
    } catch{
        return '[Throwing getter]';
    }
    return walk(propertyValue, depth + 1, seen, counter);
}

/**
 * Heuristic `Element` detection that doesn't reference the global `Element`
 * constructor — keeps the shim usable in non-DOM environments (Bun unit tests)
 * where `Element` may be undefined.
 *
 * Both `nodeType` and `tagName` reads are wrapped in {@link readSafe} so a page
 * that installs throwing getters on a sniffed-element-like Proxy can't escape
 * the serializer into the outer try/catch.
 */
function isElementLike(value: unknown): boolean {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const v = value as Record<string, unknown>;
    const nodeType = readSafe(v, 'nodeType');
    if(typeof nodeType !== 'number' || nodeType !== 1) {
        return false;
    }
    const tagName = readSafe(v, 'tagName');
    return typeof tagName === 'string';
}

function isNodeLike(value: unknown): boolean {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const nodeType = readSafe(value, 'nodeType');
    return typeof nodeType === 'number';
}
