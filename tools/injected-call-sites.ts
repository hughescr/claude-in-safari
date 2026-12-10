/**
 * The injected-call-site check: every function handed to
 * `executeScript({ func })` is an injected function, so the
 * inline-injected-helpers transform (`tools/inline-injected-helpers.ts`) has
 * made it self-contained and checked it. Run over `src/` by
 * `tests/tools/injected-call-sites.test.ts` (part of `bun test`, hence of
 * `bun run test:full`).
 *
 * ## Rule
 *
 * - Every `func` property of an object literal (`{ func: X }` or `{ func }`)
 *   in the checked files must be an identifier that is either
 *   - imported from an injected file ({@link INJECTED_FILE_FILTER}) and one
 *     of that file's injected functions, or
 *   - `installPageWorldShim` imported from `background/page-world-fn.ts`
 *     (the stub the build swaps for the generated page-world bootstrap), or
 *   - a parameter of a wrapper: a top-level, unexported `function`
 *     declaration of the same file that is only ever called directly; the
 *     argument at that position of every call is checked by this same rule
 *     (so `callExecuteScript(deps, tabId, fooInjected, args)` chains are
 *     followed to their injected function), or
 *   - forwarded from a `func` property (`const { func } = deps`, or a
 *     destructured `{ func }` parameter): the literal that set that property
 *     is itself checked.
 * - The one exported wrapper, `callExecuteScript` in
 *   `src/shared/execute-script.ts` ({@link SHARED_WRAPPER}), is the single
 *   exception to "unexported": it is recognised by module and name, its own
 *   `func` is not checked, and instead the `func` argument of every call to it
 *   from another file is checked by this same rule. The binding must be
 *   imported by name from that module (or from `src/shared/index.ts`, which
 *   must re-export it from there under the same name), and may only be
 *   called directly: never aliased, passed around, re-exported or reached
 *   through a namespace import.
 * - Every `….executeScript(…)` call takes an object literal, so its `func`
 *   is checked.
 *
 * Inline arrows, function expressions, calls and property reads are errors.
 */

/* eslint-disable n/no-sync -- a test-time check over in-memory sources; resolution falls back to reading a module synchronously */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line import-x/no-extraneous-dependencies -- build/test-time tool: the TypeScript parser is a devDependency and never ships
import ts from 'typescript';
import { INJECTED_FILE_FILTER, injectedFunctionNames } from './inline-injected-helpers';

const REPO_ROOT = path.resolve(import.meta.dir, '..');

/** The generated page-world bootstrap's stub module and export. */
const PAGE_WORLD_FN = { file: /\/src\/extension\/background\/page-world-fn\.ts$/, name: 'installPageWorldShim' };

/**
 * The shared `executeScript` wrapper: the module that declares it, the barrel
 * that re-exports it (the boundaries config only lets other modules import
 * `src/shared` through its `index.ts`), its name, and the position of its
 * `func` parameter.
 */
const SHARED_WRAPPER = {
    file:      '/src/shared/execute-script.ts',
    barrel:    '/src/shared/index.ts',
    from:      './execute-script',
    name:      'callExecuteScript',
    funcIndex: 2,
};

/** One place an injected function is handed to `executeScript`. */
export interface InjectedCallSite {
    /** `<repo-relative file>:<line>` of the expression that names it. */
    at:     string
    /** `<repo-relative injected file>#<function>`. */
    target: string
}

export interface InjectedCallSiteReport {
    sites:      InjectedCallSite[]
    violations: string[]
}

interface ImportBinding {
    specifier: string
    /** The imported name; `default` for a default import, `*` for a namespace. */
    imported:  string
}

interface CheckedFile {
    file:       string
    sourceFile: ts.SourceFile
    imports:    Map<string, ImportBinding>
}

function repoRelative(file: string): string {
    return path.relative(REPO_ROOT, file);
}

function location(node: ts.Node, checked: CheckedFile): string {
    const { line } = checked.sourceFile.getLineAndCharacterOfPosition(node.getStart(checked.sourceFile));
    return `${repoRelative(checked.file)}:${(line + 1).toString()}`;
}

function unwrap(expression: ts.Expression): ts.Expression {
    let out = expression;
    while(ts.isParenthesizedExpression(out) || ts.isAsExpression(out) || ts.isSatisfiesExpression(out) || ts.isNonNullExpression(out)) {
        out = out.expression;
    }
    return out;
}

function importsOf(sourceFile: ts.SourceFile): Map<string, ImportBinding> {
    const imports = new Map<string, ImportBinding>();
    for(const statement of sourceFile.statements) {
        if(!ts.isImportDeclaration(statement) || statement.importClause === undefined || !ts.isStringLiteral(statement.moduleSpecifier)) {
            continue;
        }
        const clause = statement.importClause;
        const specifier = statement.moduleSpecifier.text;
        if(clause.name !== undefined) {
            imports.set(clause.name.text, { specifier, imported: 'default' });
        }
        const named = clause.namedBindings;
        if(named !== undefined && ts.isNamespaceImport(named)) {
            imports.set(named.name.text, { specifier, imported: '*' });
        } else if(named !== undefined) {
            for(const element of named.elements) {
                imports.set(element.name.text, { specifier, imported: (element.propertyName ?? element.name).text });
            }
        }
    }
    return imports;
}

function bindingDeclares(name: ts.BindingName, identifier: string): boolean {
    if(ts.isIdentifier(name)) {
        return name.text === identifier;
    }
    return name.elements.some(element => ts.isBindingElement(element) && bindingDeclares(element.name, identifier));
}

/** What a name used as `func` is bound to. */
type Declaration
    = | { kind: 'import', binding: ImportBinding }
      | { kind: 'parameter', fn: ts.SignatureDeclaration, index: number }
      | { kind: 'func-property' }
      | { kind: 'other', what: string };

/** `{ func }` / `{ func: name }` in a binding pattern: the binding named `name` that reads property `func`. */
function readsFuncProperty(pattern: ts.BindingName, name: string): boolean {
    if(!ts.isObjectBindingPattern(pattern)) {
        return false;
    }
    return pattern.elements.some((element) => {
        const key = element.propertyName ?? element.name;
        return ts.isIdentifier(element.name) && element.name.text === name && ts.isIdentifier(key) && key.text === 'func';
    });
}

function parameterDeclaration(fn: ts.SignatureDeclaration, name: string): Declaration | undefined {
    const index = fn.parameters.findIndex(p => bindingDeclares(p.name, name));
    const parameter = fn.parameters[index];
    if(parameter === undefined) {
        return undefined;
    }
    if(ts.isIdentifier(parameter.name)) {
        return { kind: 'parameter', fn, index };
    }
    return readsFuncProperty(parameter.name, name) ? { kind: 'func-property' } : { kind: 'other', what: 'a destructured parameter' };
}

function variableDeclaration(statements: readonly ts.Statement[], name: string): Declaration | undefined {
    for(const statement of statements) {
        if(ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
            return { kind: 'other', what: 'a local function' };
        }
        if(!ts.isVariableStatement(statement)) {
            continue;
        }
        const declaration = statement.declarationList.declarations.find(d => bindingDeclares(d.name, name));
        if(declaration !== undefined) {
            return readsFuncProperty(declaration.name, name) ? { kind: 'func-property' } : { kind: 'other', what: 'a variable' };
        }
    }
    return undefined;
}

/** A declaration of `name` made directly by `node` (a function's parameters, a block's statements). */
function declarationIn(node: ts.Node, name: string): Declaration | undefined {
    if(ts.isFunctionLike(node)) {
        return parameterDeclaration(node, name);
    }
    return ts.isBlock(node) || ts.isSourceFile(node) ? variableDeclaration(node.statements, name) : undefined;
}

/** The innermost declaration of `identifier` (parameters, block / file statements, imports). */
function declarationOf(identifier: ts.Identifier, checked: CheckedFile): Declaration {
    const name = identifier.text;
    let node: ts.Node = identifier;
    while(!ts.isSourceFile(node)) {
        node = node.parent;
        const found = declarationIn(node, name);
        if(found !== undefined) {
            return found;
        }
    }
    const binding = checked.imports.get(name);
    return binding === undefined ? { kind: 'other', what: 'not declared in this file' } : { kind: 'import', binding };
}

/** The identifier nodes in `sourceFile` that refer to the top-level function `name` (its own name excluded). */
function referencesTo(sourceFile: ts.SourceFile, fn: ts.FunctionDeclaration): ts.Identifier[] {
    const out: ts.Identifier[] = [];
    const name = fn.name?.text;
    const visit = (node: ts.Node): void => {
        if(ts.isIdentifier(node) && node.text === name && node !== fn.name && !isPropertyName(node)) {
            out.push(node);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return out;
}

function isPropertyName(node: ts.Identifier): boolean {
    const parent = node.parent;
    return (ts.isPropertyAccessExpression(parent) && parent.name === node)
      || ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isMethodDeclaration(parent)) && parent.name === node);
}

class CallSiteChecker {
    public readonly sites:      InjectedCallSite[] = [];
    public readonly violations: string[] = [];
    private readonly injectedNames = new Map<string, readonly string[]>();
    private readonly forwarding = new Set<ts.Node>();

    public constructor(private readonly sources: ReadonlyMap<string, string>) {}

    public checkFile(checked: CheckedFile): void {
        const visit = (node: ts.Node): void => {
            this.checkNode(node, checked);
            ts.forEachChild(node, visit);
        };
        visit(checked.sourceFile);
    }

    private checkNode(node: ts.Node, checked: CheckedFile): void {
        if(ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'executeScript') {
            const [details] = node.arguments;
            if(details === undefined || !ts.isObjectLiteralExpression(unwrap(details))) {
                this.violations.push(`${location(node, checked)}: executeScript must be called with an object literal, so its \`func\` can be checked`);
            }
        } else if(ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent) && propertyKey(node.name) === 'func') {
            this.checkFunc(node.initializer, checked);
        } else if(ts.isShorthandPropertyAssignment(node) && node.name.text === 'func') {
            this.checkFunc(node.name, checked);
        } else if(ts.isIdentifier(node)) {
            this.checkSharedWrapperUse(node, checked);
        } else if(ts.isPropertyAccessExpression(node)) {
            this.checkNamespaceUse(node, checked);
        }
    }

    /** An identifier bound to the shared wrapper: it must be called directly, and the call's `func` argument is checked. */
    private checkSharedWrapperUse(node: ts.Identifier, checked: CheckedFile): void {
        if(ts.isImportSpecifier(node.parent)) {
            return;
        }
        const declaration = declarationOf(node, checked);
        if(declaration.kind !== 'import' || !this.isSharedWrapperBinding(checked.file, declaration.binding)) {
            return;
        }
        const call = node.parent;
        if(!ts.isCallExpression(call) || call.expression !== node) {
            this.violations.push(`${location(node, checked)}: '${node.text}' is the shared executeScript wrapper and may only be called directly`);
            return;
        }
        const argument = call.arguments[SHARED_WRAPPER.funcIndex];
        if(argument === undefined) {
            this.violations.push(`${location(call, checked)}: '${node.text}' is called without its \`func\` argument`);
        } else {
            this.checkFunc(argument, checked);
        }
    }

    /** `ns.callExecuteScript` through a namespace import of the shared module: its `func` argument could not be checked. */
    private checkNamespaceUse(node: ts.PropertyAccessExpression, checked: CheckedFile): void {
        if(node.name.text !== SHARED_WRAPPER.name || !ts.isIdentifier(node.expression)) {
            return;
        }
        const declaration = declarationOf(node.expression, checked);
        if(declaration.kind === 'import' && declaration.binding.imported === '*' && this.isSharedModule(checked.file, declaration.binding.specifier)) {
            this.violations.push(`${location(node, checked)}: the shared executeScript wrapper must be imported by name, not through a namespace import`);
        }
    }

    private isSharedWrapperBinding(fromFile: string, binding: ImportBinding): boolean {
        return binding.imported === SHARED_WRAPPER.name && this.isSharedModule(fromFile, binding.specifier);
    }

    /** `specifier` (imported by `fromFile`) is the shared wrapper's module, or the barrel that re-exports it from there. */
    private isSharedModule(fromFile: string, specifier: string): boolean {
        const resolved = this.resolve(fromFile, specifier);
        if(resolved === undefined) {
            return false;
        }
        if(resolved.endsWith(SHARED_WRAPPER.file)) {
            return true;
        }
        return resolved.endsWith(SHARED_WRAPPER.barrel) && reexportsSharedWrapper(this.sources.get(resolved) ?? readFileSync(resolved, 'utf8'), resolved);
    }

    /** Whether `fn` is the shared wrapper's own declaration (its `func` is checked at its callers instead). */
    private isSharedWrapperDeclaration(fn: ts.SignatureDeclaration, file: string): boolean {
        return file.endsWith(SHARED_WRAPPER.file) && ts.isFunctionDeclaration(fn) && fn.name?.text === SHARED_WRAPPER.name && ts.isSourceFile(fn.parent);
    }

    private checkFunc(expression: ts.Expression, checked: CheckedFile): void {
        const node = unwrap(expression);
        if(!ts.isIdentifier(node)) {
            this.violations.push(`${location(node, checked)}: \`func\` must name an injected function imported from an injected-*.ts module, not \`${node.getText(checked.sourceFile)}\``);
            return;
        }
        const declaration = declarationOf(node, checked);
        switch(declaration.kind) {
            case 'import': {
                this.checkImport(node, declaration.binding, checked);
                return;
            }
            case 'parameter': {
                this.checkForwarded(node, declaration.fn, declaration.index, checked);
                return;
            }
            case 'func-property': {
                return;
            }
            case 'other': {
                this.violations.push(`${location(node, checked)}: \`func\` '${node.text}' is ${declaration.what}; it must be an injected function imported from an injected-*.ts module`);
            }
        }
    }

    private checkImport(node: ts.Identifier, binding: ImportBinding, checked: CheckedFile): void {
        const resolved = this.resolve(checked.file, binding.specifier);
        const at = location(node, checked);
        if(resolved !== undefined && resolved.endsWith('/src/extension/background/page-world-fn.ts') && binding.imported === PAGE_WORLD_FN.name) {
            this.sites.push({ at, target: `${repoRelative(resolved)}#${PAGE_WORLD_FN.name}` });
        } else if(resolved !== undefined && INJECTED_FILE_FILTER.test(resolved) && this.injectedFunctionsOf(resolved).includes(binding.imported)) {
            this.sites.push({ at, target: `${repoRelative(resolved)}#${binding.imported}` });
        } else {
            this.violations.push(`${at}: \`func\` '${node.text}' is imported from '${binding.specifier}', which is not an injected function of an injected-*.ts module`);
        }
    }

    /** `node` is parameter `index` of `fn`: check the argument at `index` of every call of `fn`. */
    private checkForwarded(node: ts.Identifier, fn: ts.SignatureDeclaration, index: number, checked: CheckedFile): void {
        if(this.isSharedWrapperDeclaration(fn, checked.file)) {
            return;
        }
        const at = location(node, checked);
        const exported = ts.getModifiers(fn as ts.HasModifiers)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
        if(!ts.isFunctionDeclaration(fn) || fn.name === undefined || !ts.isSourceFile(fn.parent) || exported) {
            this.violations.push(`${at}: \`func\` '${node.text}' is a parameter of a function that is not a top-level, unexported \`function\` declaration, so its callers cannot be checked`);
            return;
        }
        if(this.forwarding.has(fn)) {
            return;
        }
        this.forwarding.add(fn);
        for(const reference of referencesTo(checked.sourceFile, fn)) {
            const call = reference.parent;
            if(!ts.isCallExpression(call) || call.expression !== reference) {
                this.violations.push(`${location(reference, checked)}: '${reference.text}' forwards \`func\` and may only be called directly`);
                continue;
            }
            const argument = call.arguments[index];
            if(argument === undefined) {
                this.violations.push(`${location(call, checked)}: '${reference.text}' is called without its \`func\` argument`);
            } else {
                this.checkFunc(argument, checked);
            }
        }
    }

    private injectedFunctionsOf(file: string): readonly string[] {
        const known = this.injectedNames.get(file);
        if(known !== undefined) {
            return known;
        }
        const names = injectedFunctionNames(this.sources.get(file) ?? readFileSync(file, 'utf8'), file);
        this.injectedNames.set(file, names);
        return names;
    }

    private resolve(fromFile: string, specifier: string): string | undefined {
        if(!specifier.startsWith('.')) {
            return undefined;
        }
        const base = path.resolve(path.dirname(fromFile), specifier);
        return [`${base}.ts`, path.join(base, 'index.ts')].find(candidate => this.sources.has(candidate) || existsSync(candidate));
    }
}

/** Whether the barrel's text has `export { callExecuteScript } from './execute-script'` (same name, no alias). */
function reexportsSharedWrapper(text: string, file: string): boolean {
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    return sourceFile.statements.some(statement => ts.isExportDeclaration(statement)
      && statement.moduleSpecifier !== undefined
      && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.moduleSpecifier.text === SHARED_WRAPPER.from
      && statement.exportClause !== undefined
      && ts.isNamedExports(statement.exportClause)
      && statement.exportClause.elements.some(element => element.name.text === SHARED_WRAPPER.name && element.propertyName === undefined));
}

function propertyKey(name: ts.PropertyName): string | undefined {
    return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

/**
 * Check every `func` handed to `executeScript` in `sources` (absolute path →
 * text): see the rule in this module's header. Returns the call sites found
 * and the violations.
 */
export function checkInjectedCallSites(sources: ReadonlyMap<string, string>): InjectedCallSiteReport {
    const checker = new CallSiteChecker(sources);
    for(const file of sources.keys()) {
        const sourceFile = ts.createSourceFile(file, sources.get(file) ?? '', ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
        checker.checkFile({ file, sourceFile, imports: importsOf(sourceFile) });
    }
    return { sites: checker.sites, violations: [...checker.violations, ...barrelViolations(sources)] };
}

/** The shared wrapper's module exists, so the barrel must re-export it by its own name (else its callers could not be recognised). */
function barrelViolations(sources: ReadonlyMap<string, string>): string[] {
    const files = [...sources.keys()];
    if(!files.some(file => file.endsWith(SHARED_WRAPPER.file))) {
        return [];
    }
    return files
      .filter(file => file.endsWith(SHARED_WRAPPER.barrel) && !reexportsSharedWrapper(sources.get(file) ?? '', file))
      .map(file => `${repoRelative(file)}: must re-export \`${SHARED_WRAPPER.name}\` from '${SHARED_WRAPPER.from}' under that name, so its callers can be checked`);
}

/** Every `.ts` source file under `dir` (absolute path → text), declaration files excluded. */
export function readTsSources(dir: string): Map<string, string> {
    const out = new Map<string, string>();
    for(const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if(entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
            const file = path.join(entry.parentPath, entry.name);
            out.set(file, readFileSync(file, 'utf8'));
        }
    }
    return out;
}
