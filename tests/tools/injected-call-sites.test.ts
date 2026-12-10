import { describe, expect, it } from 'bun:test';
import path from 'node:path';
import { checkInjectedCallSites, readTsSources } from '../../tools/injected-call-sites';
import { injectedFunctionNames } from '../../tools/inline-injected-helpers';

/**
 * Every `func` handed to `executeScript` is an injected function (so the
 * inline-injected-helpers transform made it self-contained): over the real
 * `src/`, and on small in-memory modules for each way it can go wrong.
 */

const REPO_ROOT = path.resolve(import.meta.dir, '../..');
const SRC = path.join(REPO_ROOT, 'src');

describe('the executeScript call sites in src/', () => {
    const sources = readTsSources(SRC);
    const report = checkInjectedCallSites(sources);

    it('hand executeScript only injected functions', () => {
        expect(report.violations).toEqual([]);
    });

    it('cover every injected function and the page-world bootstrap', () => {
        const expected = new Set(['src/extension/background/page-world-fn.ts#installPageWorldShim']);
        for(const [file, text] of sources) {
            if(/\/injected-[^/]+\.ts$/.test(file)) {
                for(const name of injectedFunctionNames(text, file)) {
                    expected.add(`${path.relative(REPO_ROOT, file)}#${name}`);
                }
            }
        }
        expect(new Set(report.sites.map(site => site.target))).toEqual(expected);
    });
});

describe('checkInjectedCallSites', () => {
    const dir = '/virtual/src/extension/x';
    const injected = [
        'export const LIMIT = 1;',
        'export function aInjected(): number {',
        '    return 1;',
        '}',
        '',
    ].join('\n');
    const helpers = 'export function helper(): number {\n    return 2;\n}\n';

    function check(caller: string): { violations: string[], targets: string[] } {
        const report = checkInjectedCallSites(new Map([
            [`${dir}/injected-a.ts`, injected],
            [`${dir}/helpers.ts`, helpers],
            [`${dir}/caller.ts`, caller],
        ]));
        return { violations: report.violations, targets: report.sites.map(site => site.target) };
    }

    const preamble = "import { LIMIT, aInjected } from './injected-a';\nimport { helper } from './helpers';\ndeclare const b: { executeScript: (d: object) => void };\n";

    it('follows wrappers and `func` properties to the injected function', () => {
        const result = check(`${preamble}${[
            'function run(f: () => number): void {',
            '    b.executeScript({ func: f });',
            '}',
            'function outer(g: () => number): void {',
            '    run(g);',
            '}',
            'outer(aInjected);',
            'function wire(deps: { func: () => number }): void {',
            '    const { func } = deps;',
            '    b.executeScript({ func });',
            '}',
            'wire({ func: aInjected });',
        ].join('\n')}\n`);
        expect(result.violations).toEqual([]);
        expect(result.targets.every(target => target.endsWith('/src/extension/x/injected-a.ts#aInjected'))).toBe(true);
        expect(result.targets).toHaveLength(2);
    });

    it.each([
        ['an inline arrow', 'b.executeScript({ func: () => 1 });', /`func` must name an injected function .* not `\(\) => 1`/],
        ['an inline function expression', 'b.executeScript({ func: function () { return 1; } });', /not `function \(\) \{ return 1; \}`/],
        ['a function from a non-injected module', 'b.executeScript({ func: helper });', /'helper' is imported from '\.\/helpers', which is not an injected function/],
        ['a non-function export of an injected module', 'b.executeScript({ func: LIMIT });', /'LIMIT' is imported from '\.\/injected-a', which is not an injected function/],
        ['a local function', 'function local(): number {\n    return 1;\n}\nb.executeScript({ func: local });', /'local' is a local function/],
        ['a details object that is not a literal', 'const details = { func: aInjected };\nb.executeScript(details);', /executeScript must be called with an object literal/],
        ['an inline arrow through a wrapper', 'function run(f: () => number): void {\n    b.executeScript({ func: f });\n}\nrun(() => 1);', /not `\(\) => 1`/],
        ['a wrapper used as a value', 'function run(f: () => number): void {\n    b.executeScript({ func: f });\n}\nconst r = run;\nr(aInjected);', /'run' forwards `func` and may only be called directly/],
        ['an exported wrapper', 'export function run(f: () => number): void {\n    b.executeScript({ func: f });\n}', /parameter of a function that is not a top-level, unexported `function` declaration/],
        ['a wrapper called without func', 'function run(t: number, f?: () => number): void {\n    b.executeScript({ func: f });\n}\nrun(1);', /'run' is called without its `func` argument/],
        ['a property read', 'const o = { a: aInjected };\nb.executeScript({ func: o.a });', /not `o\.a`/],
    ])('rejects %s', (_what, code, message) => {
        const { violations } = check(`${preamble}${code}\n`);
        expect(violations).toHaveLength(1);
        expect(violations[0]).toMatch(message);
    });
});

describe('checkInjectedCallSites: the shared executeScript wrapper', () => {
    const dir = '/virtual/src/extension/x';
    const injected = 'export function aInjected(): number {\n    return 1;\n}\n';
    const helpers = 'export function helper(): number {\n    return 2;\n}\n';
    const sharedModule = [
        'export function callExecuteScript<T, A extends unknown[]>(',
        '    deps: { browser: { scripting: { executeScript: (d: object) => Promise<T[]> } } },',
        '    tabId: number,',
        '    func: (...args: A) => T,',
        '    args: A,',
        "    world: 'MAIN' | 'ISOLATED'",
        '): Promise<T[]> {',
        '    return deps.browser.scripting.executeScript({ target: { tabId }, func, args, world });',
        '}',
        '',
    ].join('\n');
    const barrel = "export { callExecuteScript } from './execute-script';\n";
    const preamble = "import { aInjected } from './injected-a';\nimport { helper } from './helpers';\nimport { callExecuteScript } from '../../shared';\ndeclare const deps: { browser: { scripting: { executeScript: (d: object) => Promise<number[]> } } };\n";

    function check(caller: string, overrides: { shared?: string, barrel?: string, preamble?: string } = {}): { violations: string[], targets: string[] } {
        const report = checkInjectedCallSites(new Map([
            [`${dir}/injected-a.ts`, injected],
            [`${dir}/helpers.ts`, helpers],
            ['/virtual/src/shared/execute-script.ts', overrides.shared ?? sharedModule],
            ['/virtual/src/shared/index.ts', overrides.barrel ?? barrel],
            [`${dir}/caller.ts`, `${overrides.preamble ?? preamble}${caller}\n`],
        ]));
        return { violations: report.violations, targets: report.sites.map(site => site.target) };
    }

    it('accepts the wrapper, and follows the func argument of its callers to the injected function', () => {
        const result = check([
            'function run(f: () => number): Promise<number[]> {',
            "    return callExecuteScript(deps, 1, f, [], 'ISOLATED');",
            '}',
            'void run(aInjected);',
            "void callExecuteScript(deps, 1, aInjected, [], 'MAIN');",
        ].join('\n'));
        expect(result.violations).toEqual([]);
        expect(result.targets).toHaveLength(2);
        expect(result.targets.every(target => target.endsWith('/src/extension/x/injected-a.ts#aInjected'))).toBe(true);
    });

    it('accepts an import straight from the declaring module', () => {
        const result = check("void callExecuteScript(deps, 1, aInjected, [], 'MAIN');", { preamble: preamble.replace("'../../shared'", "'../../shared/execute-script'") });
        expect(result.violations).toEqual([]);
        expect(result.targets).toHaveLength(1);
    });

    it.each([
        ['an inline arrow', "void callExecuteScript(deps, 1, () => 1, [], 'MAIN');", /`func` must name an injected function .* not `\(\) => 1`/],
        ['a function from a non-injected module', "void callExecuteScript(deps, 1, helper, [], 'MAIN');", /'helper' is imported from '\.\/helpers', which is not an injected function/],
        ['an inline arrow through a wrapper', "function run(f: () => number): void {\n    void callExecuteScript(deps, 1, f, [], 'MAIN');\n}\nrun(() => 1);", /not `\(\) => 1`/],
        ['a missing func argument', 'void callExecuteScript(deps, 1);', /'callExecuteScript' is called without its `func` argument/],
        ['the wrapper used as a value', "const r = callExecuteScript;\nvoid r(deps, 1, aInjected, [], 'MAIN');", /'callExecuteScript' is the shared executeScript wrapper and may only be called directly/],
        ['the wrapper re-exported', 'export { callExecuteScript };', /'callExecuteScript' is the shared executeScript wrapper and may only be called directly/],
    ])('rejects %s', (_what, code, message) => {
        const { violations } = check(code);
        expect(violations).toHaveLength(1);
        expect(violations[0]).toMatch(message);
    });

    it('rejects the wrapper through a namespace import', () => {
        const { violations } = check("void shared.callExecuteScript(deps, 1, () => 1, [], 'MAIN');", { preamble: preamble.replace('{ callExecuteScript }', '* as shared') });
        expect(violations).toHaveLength(1);
        expect(violations[0]).toMatch(/must be imported by name, not through a namespace import/);
    });

    it('does not treat a same-named function from another module as the wrapper', () => {
        const { violations } = check("void callExecuteScript(deps, 1, () => 1, [], 'MAIN');", { preamble: preamble.replace("'../../shared'", "'./helpers'") });
        expect(violations).toEqual([]);
    });

    it.each([
        ['an alias', "export { callExecuteScript as other } from './execute-script';\n"],
        ['another module', "export { callExecuteScript } from './elsewhere';\n"],
        ['nothing', 'export const x = 1;\n'],
    ])('rejects a barrel that re-exports the wrapper as %s', (_what, badBarrel) => {
        const { violations } = check("void callExecuteScript(deps, 1, aInjected, [], 'MAIN');", { barrel: badBarrel });
        expect(violations).toHaveLength(1);
        expect(violations[0]).toMatch(/must re-export `callExecuteScript` from '\.\/execute-script' under that name/);
    });

    it('does not exempt an exported wrapper declared anywhere but the shared module', () => {
        const { violations } = check('export function callExecuteScript(f: () => number): void {\n    deps.browser.scripting.executeScript({ func: f });\n}', { preamble: 'declare const deps: { browser: { scripting: { executeScript: (d: object) => void } } };\n' });
        expect(violations).toHaveLength(1);
        expect(violations[0]).toMatch(/parameter of a function that is not a top-level, unexported `function` declaration/);
    });

    it('checks the wrapper module itself: its func must still be a parameter of the wrapper', () => {
        const { violations } = check("void callExecuteScript(deps, 1, aInjected, [], 'MAIN');", { shared: sharedModule.replace('{ target: { tabId }, func, args, world }', '{ target: { tabId }, func: () => 1, args, world }') });
        expect(violations).toHaveLength(1);
        expect(violations[0]).toMatch(/not `\(\) => 1`/);
    });
});
