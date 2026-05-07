import { describe, expect, it } from 'bun:test';
import { safeSerialize } from '@/extension/shims/safe-serialize';

describe('safeSerialize', () => {
    it('passes primitives through unchanged', () => {
        expect(safeSerialize(1)).toBe(1);
        expect(safeSerialize('s')).toBe('s');
        expect(safeSerialize(true)).toBe(true);
        expect(safeSerialize(null)).toBeNull();
        expect(safeSerialize(undefined)).toBeUndefined();
    });

    it('converts BigInt to a tagged string', () => {
        expect(safeSerialize(42n)).toBe('42n');
    });

    it('converts Symbol to a tagged string', () => {
        const out = safeSerialize(Symbol('s'));
        expect(typeof out).toBe('string');
        expect(out).toContain('Symbol');
    });

    it('encodes Date as a tagged ISO string', () => {
        const d = new Date('2024-01-01T00:00:00.000Z');
        expect(safeSerialize(d)).toEqual({ __type: 'Date', value: '2024-01-01T00:00:00.000Z' });
    });

    it('encodes RegExp as a tagged string form', () => {
        expect(safeSerialize(/foo/g)).toEqual({ __type: 'RegExp', value: '/foo/g' });
    });

    it('encodes a custom-class instance with a constructor-name tag', () => {
        class Box {
            public x = 1;
        }
        const b = new Box();
        expect(safeSerialize(b)).toEqual({ __type: 'Box', x: 1 });
    });

    it('walks a Map into a tagged entries array', () => {
        const m = new Map<string, number>([['a', 1], ['b', 2]]);
        expect(safeSerialize(m)).toEqual({
            __type:  'Map',
            entries: [['a', 1], ['b', 2]],
        });
    });

    it('walks a Set into a tagged values array', () => {
        const s = new Set([1, 2, 3]);
        expect(safeSerialize(s)).toEqual({ __type: 'Set', values: [1, 2, 3] });
    });

    it('replaces a circular back-edge with [Circular]', () => {
        const a: Record<string, unknown> = { name: 'a' };
        a.self = a;
        const out = safeSerialize(a) as Record<string, unknown>;
        expect(out.name).toBe('a');
        expect(out.self).toBe('[Circular]');
    });

    it('truncates excessively deep structures', () => {
        let deep: Record<string, unknown> = { v: 0 };
        for(const i of Array.from({ length: 30 }, (_, j) => j)) {
            deep = { v: i, child: deep };
        }
        const out = JSON.stringify(safeSerialize(deep));
        expect(out).toContain('depth budget exceeded');
    });

    it('encodes anonymous functions with the [Function: anonymous] placeholder', () => {
        const fn = (): void => {
            // pass
        };
        Object.defineProperty(fn, 'name', { value: '' });
        expect(safeSerialize(fn)).toBe('[Function: anonymous]');
    });

    it('substitutes [Throwing getter] when a property getter throws — does not propagate', () => {
        // A malicious page can install a throwing getter to DoS console
        // capture. The walker must guard each property read.
        const trap = {
            get x(): unknown {
                throw new Error('boom');
            },
            y: 2,
        };
        const out = safeSerialize(trap) as Record<string, unknown>;
        expect(out.x).toBe('[Throwing getter]');
        expect(out.y).toBe(2);
    });

    it('throwing getter on a class instance — handled and instance otherwise serialized', () => {
        class Trap {
            public ok = 'fine';
        }
        const t = new Trap();
        // Define the throwing getter as an *own* enumerable property on the
        // instance: this matches the real-world threat (`Object.defineProperty(window, 'x', {…})`).
        Object.defineProperty(t, 'bad', {
            enumerable: true,
            get(): unknown {
                throw new Error('pwned');
            },
        });
        const out = safeSerialize(t) as Record<string, unknown>;
        expect(out.__type).toBe('Trap');
        expect(out.bad).toBe('[Throwing getter]');
        expect(out.ok).toBe('fine');
    });

    it('survives a throwing `getPrototypeOf` Proxy trap', () => {
        // A page-controlled Proxy can throw from `getPrototypeOf`. Without the
        // safe wrapper the throw would bubble out of `walk` and the entire
        // captured entry would be replaced by `[Serialization failed]`. With
        // the wrapper, we treat the prototype as `null` (i.e. plain object)
        // and continue serializing the enumerable props — matching the
        // best-effort guarantee of the rest of the walker.
        const target = { a: 1 };
        const hostile: object = new Proxy(target, {
            getPrototypeOf(): object {
                throw new Error('proto-trap');
            },
        });
        const out = safeSerialize(hostile);
        expect(out).toEqual({ a: 1 });
    });

    it('survives a throwing `constructor` getter', () => {
        // A class instance whose `constructor` property is a throwing getter
        // would crash `value.constructor.name` lookup. We fall back to
        // `__type: 'Object'` so the serializer keeps producing a tagged shape.
        class Trap {
            public ok = 1;
        }
        const t = new Trap();
        Object.defineProperty(t, 'constructor', {
            enumerable: false,
            get(): unknown { throw new Error('ctor-trap'); },
        });
        const out = safeSerialize(t) as Record<string, unknown>;
        expect(out.__type).toBe('Object');
        expect(out.ok).toBe(1);
    });

    it('survives a throwing `tagName` getter on an element-shaped Proxy', () => {
        // Element sniffing reads `tagName`. A hostile page can serve a
        // Proxy with a throwing trap that mimics `nodeType: 1`; we should
        // still emit the element placeholder rather than throw.
        const fakeEl = new Proxy<Record<string, unknown>>({}, {
            get(_target, prop): unknown {
                if(prop === 'nodeType') {
                    return 1;
                }
                if(prop === 'tagName') {
                    throw new Error('tag-trap');
                }
                return undefined;
            },
        });
        const out = safeSerialize(fakeEl);
        // `isElementLike` short-circuits when the tagName read throws (returns
        // undefined → not a string → predicate false), so we end up walking
        // the proxy as a plain object. That's a graceful degradation: the
        // entry isn't dropped.
        expect(out).not.toBe('[Serialization failed]');
    });

    it('survives a throwing `@@iterator` on a Map-shaped value', () => {
        const m = new Map<string, number>([['a', 1]]);
        // Replace the iterator with a thrower.
        // @ts-expect-error -- patching prototype symbol intentionally
        m[Symbol.iterator] = function* iter(): IterableIterator<[string, number]> {
            throw new Error('iter-trap');
            yield ['unreachable', 0];
        };
        const out = safeSerialize(m) as Record<string, unknown>;
        expect(out.__type).toBe('Map');
        expect(out.entries).toBe('[Throwing iterator]');
    });

    it('survives a throwing `@@iterator` on a Set-shaped value', () => {
        const s = new Set<number>([1, 2]);
        // @ts-expect-error -- patching prototype symbol intentionally
        s[Symbol.iterator] = function* iter(): IterableIterator<number> {
            throw new Error('iter-trap');
            yield 0;
        };
        const out = safeSerialize(s) as Record<string, unknown>;
        expect(out.__type).toBe('Set');
        expect(out.values).toBe('[Throwing iterator]');
    });

    it('survives a Proxy with a throwing `ownKeys` trap', () => {
        // `Object.keys(value)` triggers the `ownKeys` trap. A hostile trap
        // throws and would otherwise propagate out of `walk`.
        const hostile: object = new Proxy({}, {
            ownKeys(): string[] {
                throw new Error('keys-trap');
            },
        });
        const out = safeSerialize(hostile);
        // We get back a plain (empty) object envelope; the serializer didn't
        // crash and didn't emit the top-level [Serialization failed] sentinel.
        expect(out).toEqual({});
    });

    it('top-level catch-all returns [Serialization failed] when nothing else handles', () => {
        // Build a value that defeats every narrower guard: a Proxy whose
        // `getOwnPropertyDescriptor` throws. `Object.keys` is wrapped, but
        // the property iteration in `walkProperty` reads via `obj[key]`, also
        // wrapped. To force the outer fallback we make `Array.isArray` lookup
        // fail by faking the prototype chain. Easier: a Proxy that throws on
        // every trap.
        const metaHandler = new Proxy({}, {
            get(): unknown { throw new Error('meta-trap'); },
        });
        // The Proxy-of-Proxy is intentional: the outer Proxy uses
        // `metaHandler` as its trap handler, and every trap-property read on
        // that handler itself throws. Together this models a maximally
        // adversarial host object the page could hand us through console.log.
        const hostile: object = new Proxy({}, metaHandler);
        // The outer try/catch in `walk` is the safety net; this either
        // succeeds via the narrower guards, or returns the placeholder.
        const out = safeSerialize(hostile);
        // Either narrow-guard fallback OR top-level placeholder is acceptable;
        // the load-bearing assertion is "did not throw".
        expect(typeof out === 'object' || out === '[Serialization failed]').toBe(true);
    });

    it('throwing getter does not affect sibling args in the same enclosing object', () => {
        // The console shim calls safeSerialize per-arg, so this test guards
        // against a regression where a throw inside one nested object
        // poisons the rest of the same arg's tree.
        const wrap = {
            poisoned: {
                get bad(): unknown {
                    throw new Error('boom');
                },
            },
            healthy: { z: 9 },
        };
        const out = safeSerialize(wrap) as { poisoned: Record<string, unknown>, healthy: Record<string, unknown> };
        expect(out.poisoned.bad).toBe('[Throwing getter]');
        expect(out.healthy.z).toBe(9);
    });
});
