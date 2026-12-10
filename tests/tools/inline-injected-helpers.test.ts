import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import {
    INJECTED_FILE_FILTER,
    type InjectedExpectation,
    InjectedHelperError,
    assertBundleClosed,
    assertInjectedClosed,
    injectedFunctionNames,
    inlineInjectedHelpers,
    markInjectedStrict
} from '../../tools/inline-injected-helpers';

/**
 * Tests of the inline-injected-helpers transform on small modules written to
 * a temporary directory: helpers live in ordinary modules there (one behind a
 * barrel), and each test passes an injected file's source in directly.
 */

let dir = '';

function file(name: string): string {
    return path.join(dir, name);
}

beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'csc-inline-helpers-'));
    mkdirSync(file('helpers'));
    writeFileSync(file('helpers/index.ts'), "export { outer, inner } from './impl';\nexport * from './more';\n");
    writeFileSync(file('helpers/impl.ts'), [
        'export const STEP = 2;',
        'export function inner(x: number): number {',
        '    return x * STEP;',
        '}',
        'export function outer(x: number): number {',
        '    return inner(x) + 1;',
        '}',
        '',
    ].join('\n'));
    writeFileSync(file('helpers/more.ts'), [
        'export function alpha(): string {',
        "    return 'a';",
        '}',
        'export function beta(): string {',
        "    return 'b';",
        '}',
        'let hits = 0;',
        'export function counted(): number {',
        '    hits += 1;',
        '    return hits;',
        '}',
        '',
    ].join('\n'));
    writeFileSync(file('other.ts'), 'export function inner(): number {\n    return 0;\n}\nexport function usesInner(): number {\n    return inner();\n}\n');
    // The const-order repro: `A`'s initializer calls `f`, which reads `B`;
    // sorted by name alone, `A` would be emitted before `B` (TDZ).
    writeFileSync(file('tdz.ts'), [
        'export const B = 2;',
        'export function f(): number {',
        '    return B;',
        '}',
        'export const A = f() + 1;',
        '',
    ].join('\n'));
    writeFileSync(file('uses-chrome.ts'), 'export function extensionId(): string {\n    return chrome.runtime.id;\n}\n');
    writeFileSync(file('consts.ts'), [
        "export const WORDS = new Set(['a', 'b']);",
        "export const PAIRS = new Map([['k', 1]]);",
        'export const CASELESS = /ab+c/iu;',
        'export const SHAPE = { list: [1, -2, 0x3], nested: { on: true, off: null }, none: undefined };',
        'export const MASK = (1 << 4) | 0b1;',
        // eslint-disable-next-line no-template-curly-in-string -- module source text containing a template literal
        'export const LABEL = `n=${MASK + 1}` as const;',
        "export const ALIAS = { WORDS, label: LABEL ?? '' };",
        '',
    ].join('\n'));
});

afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

const SAMPLE = [
    "import { outer } from './helpers';",
    '',
    'const LIMIT = 10;',
    '',
    'export function sampleInjected(args: { n: number }): number {',
    '    return Math.min(outer(args.n), LIMIT);',
    '}',
    '',
].join('\n');

/**
 * `name` from `code` (an injected file after the transform), evaluated from
 * its own source text in a fresh scope without its module — as
 * `executeScript` evaluates a serialized function in the page.
 */
function detached(code: string, name: string): (...args: unknown[]) => unknown {
    const sourceFile = ts.createSourceFile('x.ts', code, ts.ScriptTarget.ESNext, true);
    const fn = sourceFile.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);
    if(fn === undefined) {
        throw new Error(`${name} not found`);
    }
    const text = code.slice(fn.getStart(sourceFile), fn.end).replace(/^export\s+/, '');
    const js = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: evaluates the transformed function's own source with no access to its module, like executeScript
    return new Function(`${js}\nreturn ${name};`)() as (...args: unknown[]) => unknown;
}

describe('inlineInjectedHelpers', () => {
    it('pastes direct and transitive helpers (through a barrel) into the injected function', () => {
        const { code } = inlineInjectedHelpers(SAMPLE, file('injected-sample.ts'));
        const body = code.slice(code.indexOf('export function sampleInjected'));
        expect(body).toContain('const LIMIT = 10;');
        expect(body).toContain('const STEP = 2;');
        expect(body).toContain('function outer(x: number): number');
        expect(body).toContain('function inner(x: number): number');
        // `const` helpers come first (sorted by `<file>#<name>`), the injected
        // function's own code keeps its line, and function helpers follow it.
        expect(body.split('\n')[0]).toBe('export function sampleInjected(args: { n: number }): number { const STEP = 2; const LIMIT = 10;');
        expect(body.indexOf('return Math.min')).toBeLessThan(body.indexOf('function inner'));
    });

    it('reports the globals each injected function uses', () => {
        const { injected } = inlineInjectedHelpers(SAMPLE, file('injected-sample.ts'));
        expect(injected).toEqual([{ file: path.relative(path.resolve(import.meta.dir, '../..'), file('injected-sample.ts')), name: 'sampleInjected', globals: ['Math'] }]);
    });

    it('produces a function that runs from its own source without its module', () => {
        const { code } = inlineInjectedHelpers(SAMPLE, file('injected-sample.ts'));
        const fn = detached(code, 'sampleInjected');
        expect(fn({ n: 3 })).toBe(7);
        expect(fn({ n: 6 })).toBe(10);
    });

    it('leaves a function with no helpers unchanged', () => {
        const source = 'export function plainInjected(a: number): number {\n    return Math.abs(a);\n}\n';
        expect(inlineInjectedHelpers(source, file('injected-plain.ts')).code).toBe(source);
    });

    it('is deterministic, and orders helpers by name whatever order they are used in', () => {
        const source = [
            "import { alpha, beta } from './helpers';",
            'export function orderInjected(): string {',
            '    return beta() + alpha();',
            '}',
            '',
        ].join('\n');
        const first = inlineInjectedHelpers(source, file('injected-order.ts')).code;
        expect(inlineInjectedHelpers(source, file('injected-order.ts')).code).toBe(first);
        expect(first.indexOf('function alpha')).toBeLessThan(first.indexOf('function beta'));
        expect(detached(first, 'orderInjected')()).toBe('ba');
    });

    it('fails on a free reference to a module-scope binding it cannot inline', () => {
        const source = 'let count = 0;\nexport function badInjected(): number {\n    count += 1;\n    return count;\n}\n';
        expect(() => inlineInjectedHelpers(source, file('injected-bad.ts'))).toThrow(InjectedHelperError);
        expect(() => inlineInjectedHelpers(source, file('injected-bad.ts'))).toThrow(/'count'.*not a single-binding initialized `const`/);
    });

    it('fails when a helper refers to a mutable binding of its own module', () => {
        const source = "import { counted } from './helpers';\nexport function countInjected(): number {\n    return counted();\n}\n";
        expect(() => inlineInjectedHelpers(source, file('injected-count.ts'))).toThrow(/'hits'/);
    });

    it('fails when a parameter or local would capture an inlined helper', () => {
        const source = [
            "import { outer } from './helpers';",
            'export function shadowInjected(inner: number): number {',
            '    return outer(inner);',
            '}',
            '',
        ].join('\n');
        expect(() => inlineInjectedHelpers(source, file('injected-shadow.ts'))).toThrow(/'inner' would capture or clash/);
    });

    it('fails when one name would mean two different helpers', () => {
        const source = [
            "import { outer } from './helpers';",
            "import { usesInner } from './other';",
            'export function clashInjected(): number {',
            '    return outer(1) + usesInner();',
            '}',
            '',
        ].join('\n');
        expect(() => inlineInjectedHelpers(source, file('injected-clash.ts'))).toThrow(/'inner' would mean both/);
    });

    it('fails on an aliased import, a non-relative import and a function-valued const', () => {
        expect(() => inlineInjectedHelpers(
            "import { outer as o } from './helpers';\nexport function aliasInjected(): number {\n    return o(1);\n}\n",
            file('injected-alias.ts')
        )).toThrow(/aliased import/);
        expect(() => inlineInjectedHelpers(
            "import { join } from 'node:path';\nexport function pathInjected(): string {\n    return join('a', 'b');\n}\n",
            file('injected-path.ts')
        )).toThrow(/non-relative module/);
        expect(() => inlineInjectedHelpers(
            'export const arrowInjected = (): number => 1;\n',
            file('injected-arrow.ts')
        )).toThrow(/must be `function` declarations/);
    });

    it('does not count property names, labels, types or shadowed names as references', () => {
        const source = [
            'interface Shape { LIMIT: number }',
            'const LIMIT = 3;',
            'function helper(): number {',
            '    return 1;',
            '}',
            'export function scopeInjected(o: Shape): number {',
            '    const helperResult = { helper: o.LIMIT, LIMIT: 2 };',
            '    outer: for(const LIMIT of [1]) {',
            '        break outer;',
            '    }',
            '    const local = (helper: number): number => helper * 2;',
            '    return local(helperResult.helper) as number;',
            '}',
            '',
        ].join('\n');
        const { code, injected } = inlineInjectedHelpers(source, file('injected-scope.ts'));
        expect(code).toBe(source);
        expect(injected[0]?.globals).toEqual([]);
    });
});

describe('const helper order', () => {
    const source = "import { A } from './tdz';\nexport function tdzInjected(): number {\n    return A;\n}\n";

    it('emits a const after the consts it depends on through a function helper', () => {
        // The initializer rule rejects this initializer (it calls a function),
        // so the order is exercised with the rule off.
        const { code } = inlineInjectedHelpers(source, file('injected-tdz.ts'), { checkConstInitializers: false });
        expect(code.indexOf('const B = 2;')).toBeLessThan(code.indexOf('const A = f() + 1;'));
        expect(detached(code, 'tdzInjected')()).toBe(3);
    });

    it('rejects the repro under the initializer rule, rather than emitting it', () => {
        expect(() => inlineInjectedHelpers(source, file('injected-tdz.ts'))).toThrow(/tdz\.ts#A: a `const` helper is re-evaluated on every call.*`f\(\)` is not allowed/);
    });
});

describe('const helper initializers', () => {
    const injectedUsing = (name: string): string => `import { ${name} } from './helpers-init';\nexport function initInjected(): unknown {\n    return ${name};\n}\n`;

    it('accepts literals, collections of literals, safe regexes, arithmetic and other such consts', () => {
        const source = "import { ALIAS, CASELESS, PAIRS, SHAPE } from './consts';\nexport function okInjected(): unknown {\n    return [ALIAS, CASELESS, PAIRS, SHAPE];\n}\n";
        const { code } = inlineInjectedHelpers(source, file('injected-ok.ts'));
        const [alias, caseless, pairs, shape] = detached(code, 'okInjected')() as [{ WORDS: Set<string>, label: string }, RegExp, Map<string, number>, unknown];
        expect([...alias.WORDS]).toEqual(['a', 'b']);
        expect(alias.label).toBe('n=18');
        expect(caseless.test('ABBC')).toBe(true);
        expect(pairs.get('k')).toBe(1);
        expect(shape).toEqual({ list: [1, -2, 3], nested: { on: true, off: null }, none: undefined });
    });

    it.each([
        ['a call', 'export const V = Date.now();', /`Date\.now\(\)` is not allowed/],
        ['a property access', 'export const V = Math.PI;', /`Math\.PI` is not allowed/],
        ['a stateful regex (g)', 'export const V = /a/g;', /`\/a\/g` is not allowed/],
        ['a stateful regex (y)', 'export const V = /a/y;', /`\/a\/y` is not allowed/],
        ['a spread', 'export const L = [1];\nexport const V = [...L];', /`\.\.\.L` is not allowed/],
        ['a function', 'export const V = { f: () => 1 };', /`\(\) => 1` is not allowed/],
        ['a computed key', "export const V = { ['k']: 1 };", /`\['k'\]: 1` is not allowed/],
        ['a non-collection constructor', 'export const V = new Date(0);', /`new Date\(0\)` is not allowed/],
        ['a collection of a non-array', "export const V = new Set('ab');", /`new Set\('ab'\)` is not allowed/],
        // eslint-disable-next-line no-template-curly-in-string -- module source text containing a template literal
        ['a call in a template', 'export const V = `${String(1)}`;', /`String\(1\)` is not allowed/],
        ['a reference to a function helper', 'export function g(): number {\n    return 1;\n}\nexport const V = [g];', /`g` is not allowed/],
        ['an assignment', 'let n = 0;\nexport const V = (n = 1);', /'n'.*not a single-binding/],
    ])('rejects %s', (_what, helperSource, message) => {
        writeFileSync(file('helpers-init.ts'), `${helperSource}\n`);
        expect(() => inlineInjectedHelpers(injectedUsing('V'), file('injected-init.ts'))).toThrow(message);
    });
});

describe('global allowlist', () => {
    it.each([
        ['chrome', 'return chrome.runtime.id;'],
        ['browser', 'return browser.runtime.id;'],
        ['process', 'return process.env.HOME;'],
        ['Bun', 'return Bun.version;'],
        ['require', "return require('x');"],
        ['documnet', 'return documnet.title;'],
    ])('rejects an injected function that uses %s', (name, body) => {
        const source = `export function globalInjected(): unknown {\n    ${body}\n}\n`;
        expect(() => inlineInjectedHelpers(source, file('injected-global.ts'))).toThrow(new RegExp(`injected function globalInjected uses '${name}', not in ALLOWED_INJECTED_GLOBALS`));
    });

    it('rejects a global that only a helper uses', () => {
        const source = "import { extensionId } from './uses-chrome';\nexport function idInjected(): string {\n    return extensionId();\n}\n";
        expect(() => inlineInjectedHelpers(source, file('injected-id.ts'))).toThrow(/idInjected uses 'chrome'/);
    });
});

describe('injected function forms', () => {
    it('treats a function exported by a local `export { … }` as injected', () => {
        const source = "import { outer } from './helpers';\nfunction listInjected(n: number): number {\n    return outer(n);\n}\nexport { listInjected };\n";
        const { code, injected } = inlineInjectedHelpers(source, file('injected-list.ts'));
        expect(injected.map(i => i.name)).toEqual(['listInjected']);
        expect(detached(code, 'listInjected')(2)).toBe(5);
        expect(injectedFunctionNames(source, file('injected-list.ts'))).toEqual(['listInjected']);
    });

    it.each([
        ['export default function', 'export default function defaultInjected(): number {\n    return 1;\n}\n', /cannot have a default export/],
        ['export default <expression>', 'function f(): number {\n    return 1;\n}\nexport default f;\n', /cannot have a default export/],
        ['an aliased local export', 'function f(): number {\n    return 1;\n}\nexport { f as aliasInjected };\n', /cannot export under an alias \(`f as aliasInjected`\)/],
        ['a value re-export', "export { outer } from './helpers';\n", /cannot re-export values/],
        ['a star re-export', "export * from './helpers';\n", /cannot re-export values/],
        ['a function-valued const exported by `export { … }`', 'const arrowInjected = (): number => 1;\nexport { arrowInjected };\n', /must be `function` declarations, not `const arrowInjected = …`/],
    ])('rejects %s', (_what, source, message) => {
        expect(() => inlineInjectedHelpers(source, file('injected-form.ts'))).toThrow(message);
    });

    it('allows a type-only re-export', () => {
        const source = "export type { Shape } from './helpers';\nexport function typeInjected(): number {\n    return 1;\n}\n";
        expect(inlineInjectedHelpers(source, file('injected-type.ts')).injected.map(i => i.name)).toEqual(['typeInjected']);
    });

    it('records `import … =` bindings, so using one is an error', () => {
        const required = "import helpers = require('./helpers');\nexport function requireInjected(): unknown {\n    return helpers;\n}\n";
        expect(() => inlineInjectedHelpers(required, file('injected-require.ts'))).toThrow(/'helpers'.*is an `import … =` binding/);
        const aliased = 'namespace NS {\n    export const B = 1;\n}\nimport B = NS.B;\nexport function nsInjected(): number {\n    return B;\n}\n';
        expect(() => inlineInjectedHelpers(aliased, file('injected-ns.ts'))).toThrow(/'B'.*is an `import … =` binding/);
    });
});

describe('injected function parameters and block functions', () => {
    it('says that parameter defaults cannot use helpers', () => {
        const source = 'const LIMIT = 3;\nexport function defaultInjected(n: number = LIMIT): number {\n    return n;\n}\n';
        expect(() => inlineInjectedHelpers(source, file('injected-default.ts'))).toThrow(/defaultInjected: parameter defaults cannot use helpers \('LIMIT'\)/);
        const pattern = 'const KEY = 3;\nexport function patternInjected({ [KEY]: n }: Record<number, number>): number {\n    return n;\n}\n';
        expect(() => inlineInjectedHelpers(pattern, file('injected-pattern.ts'))).toThrow(/parameter defaults cannot use helpers \('KEY'\)/);
    });

    it.each([
        ['a default', 'n = 1'],
        ['a destructuring pattern', '{ n }: { n: number }'],
        ['a rest parameter', '...n: number[]'],
    ])('rejects %s (a strict function needs a simple parameter list)', (_what, parameter) => {
        const source = `export function paramInjected(${parameter}): unknown {\n    return n;\n}\n`;
        expect(() => inlineInjectedHelpers(source, file('injected-param.ts'))).toThrow(/paramInjected: parameter .* must be a plain identifier/);
    });

    it('rejects a block-level function that shares a name with an inlined helper', () => {
        const source = [
            "import { outer } from './helpers';",
            'export function blockInjected(flag: boolean): number {',
            '    if(flag) {',
            '        function inner(): number {',
            '            return 0;',
            '        }',
            '        return inner();',
            '    }',
            '    return outer(1);',
            '}',
            '',
        ].join('\n');
        expect(() => inlineInjectedHelpers(source, file('injected-block.ts'))).toThrow(/blockInjected: its block-level function 'inner' would clash with an inlined helper/);
    });

    it('allows a block-level function with a name of its own', () => {
        const source = 'export function ownBlockInjected(flag: boolean): number {\n    if(flag) {\n        function local(): number {\n            return 2;\n        }\n        return local();\n    }\n    return 1;\n}\n';
        expect(detached(inlineInjectedHelpers(source, file('injected-own-block.ts')).code, 'ownBlockInjected')(true)).toBe(2);
    });
});

describe('assertInjectedClosed', () => {
    it('fails when an injected function still refers to a module-scope function', () => {
        const source = 'function helper(): number {\n    return 1;\n}\nexport function openInjected(): number {\n    return helper();\n}\n';
        expect(() => assertInjectedClosed(source, file('injected-open.ts'))).toThrow(/openInjected is not self-contained; it still refers to module-scope helper/);
    });

    it('passes an injected function whose only free names are globals', () => {
        const source = 'export function closedInjected(): number {\n    return Math.PI + globalThis.innerWidth;\n}\n';
        expect(assertInjectedClosed(source, file('injected-closed.ts'))).toEqual([
            expect.objectContaining({ name: 'closedInjected', globals: ['Math', 'globalThis'] }),
        ]);
    });
});

describe('assertBundleClosed', () => {
    const bundle = [
        '(() => {',
        '  var shared = 1;',
        '  function aInjected(x) {',
        '    return x + shared;',
        '  }',
        '  function bInjected2(x) {',
        '    return helper() + Math.max(x, 0);',
        '    function helper() {',
        '      return 2;',
        '    }',
        '  }',
        '  function cInjected() {',
        '    return setTimeout(() => undefined, 0);',
        '  }',
        '  function dInjected() {',
        '    return chrome.runtime.id;',
        '  }',
        '})();',
        '',
    ].join('\n');

    const loose = (globals: readonly string[] | undefined): InjectedExpectation => ({ globals, strict: false });

    it('accepts a closed function, under the bundler\'s numeric rename', () => {
        expect(assertBundleClosed(bundle, 'b.js', new Map([['bInjected', loose(['Math'])]]))).toEqual(new Set(['bInjected']));
    });

    it('fails on a reference to a binding of the bundle\'s module scope', () => {
        expect(() => assertBundleClosed(bundle, 'b.js', new Map([['aInjected', loose([])]]))).toThrow(/aInjected refers to shared/);
    });

    it('fails on a global the transformed source did not use', () => {
        expect(() => assertBundleClosed(bundle, 'b.js', new Map([['cInjected', loose([])]]))).toThrow(/cInjected refers to setTimeout/);
        expect(assertBundleClosed(bundle, 'b.js', new Map([['cInjected', loose(undefined)]]))).toEqual(new Set(['cInjected']));
    });

    it('fails on a global outside the allowlist, even with no expected globals (the page-world bootstrap)', () => {
        expect(() => assertBundleClosed(bundle, 'b.js', new Map([['dInjected', loose(undefined)]]))).toThrow(/dInjected uses 'chrome', not in ALLOWED_INJECTED_GLOBALS/);
    });

    it('fails on an injected function that should be strict but is not, until it is marked', () => {
        const strict = new Map([['bInjected', { globals: ['Math'], strict: true }]]);
        expect(() => assertBundleClosed(bundle, 'b.js', strict)).toThrow(/bInjected2 does not open with "use strict"/);
        const marked = markInjectedStrict(bundle, 'b.js', new Set(['bInjected']));
        expect(marked).toContain('function bInjected2(x) { "use strict";\n');
        expect(marked).not.toContain('function cInjected() { "use strict"');
        expect(assertBundleClosed(marked, 'b.js', strict)).toEqual(new Set(['bInjected']));
        // Idempotent.
        expect(markInjectedStrict(marked, 'b.js', new Set(['bInjected']))).toBe(marked);
    });
});

describe('strict injected functions and javascript_tool', () => {
    it('runs indirect eval as sloppy global code even from a strict function', () => {
        // `javascriptInjected` runs the user's code with `(0, eval)(text)`.
        // Indirect eval is global code: the caller's "use strict" (added by
        // the build) does not make it strict, so sloppy-only code still runs.
        // eslint-disable-next-line @typescript-eslint/no-implied-eval -- intentional: a strict function calling indirect eval, as javascriptInjected does
        const strictCaller = new Function('text', '"use strict"; const callerIsStrict = (function () { return this; })() === undefined; return [callerIsStrict, (0, eval)(text)];') as (text: string) => [boolean, unknown];
        expect(strictCaller('with ({ a: 41 }) { a + 1 }')).toEqual([true, 42]);
        expect(strictCaller('(function () { return this; })() === globalThis')).toEqual([true, true]);
    });
});

describe('INJECTED_FILE_FILTER', () => {
    it('matches every injected-*.ts under src/extension, at any depth and with any stem', () => {
        expect(INJECTED_FILE_FILTER.test('/r/src/extension/dom/injected-find.ts')).toBe(true);
        expect(INJECTED_FILE_FILTER.test('/r/src/extension/capture/injected-get-page-text.ts')).toBe(true);
        expect(INJECTED_FILE_FILTER.test('/r/src/extension/injected-top.ts')).toBe(true);
        expect(INJECTED_FILE_FILTER.test('/r/src/extension/dom/deep/injected-a.b.ts')).toBe(true);
        expect(INJECTED_FILE_FILTER.test('/r/tests/unit/dom/injected-find.test.ts')).toBe(false);
        expect(INJECTED_FILE_FILTER.test('/r/src/extension/dom/handlers.ts')).toBe(false);
    });

    it('rejects a test or declaration file among the injected files', () => {
        const source = 'export function testInjected(): number {\n    return 1;\n}\n';
        expect(() => inlineInjectedHelpers(source, file('injected-x.test.ts'))).toThrow(/must be a source module/);
        expect(() => inlineInjectedHelpers(source, file('injected-x.d.ts'))).toThrow(/must be a source module/);
    });
});
