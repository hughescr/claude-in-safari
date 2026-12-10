/**
 * The inline-injected-helpers transform: ONE implementation, used by the
 * extension build (`tools/build-extension.ts`) and by the test runner (the
 * `bunfig.toml` `[test] preload`, `tests/setup.ts`), so the tests run the
 * same transformed code that ships.
 *
 * ## Why
 *
 * Functions passed to `executeScript({ func })` are serialized with
 * `Function.prototype.toString` and re-evaluated in the page, where the
 * extension's module scope does not exist: each must be self-contained at
 * runtime. Helpers are written once, as ordinary functions in ordinary
 * modules; this transform pastes the helpers an injected function uses into
 * that function's body.
 *
 * ## Rules
 *
 * - **Injected files** are the files matching {@link INJECTED_FILE_FILTER}
 *   (`src/extension/**\/injected-*.ts`, any depth, any stem; a test or
 *   declaration file there is an error).
 * - **Injected functions** are the exported top-level `function`
 *   declarations of an injected file, exported either with `export function`
 *   or by a local `export { name }`. In an injected file, an exported `const`
 *   initialized with a function, `export default`, `export =`, an aliased
 *   local export and a value re-export (`export … from`) are errors (each
 *   would let a function escape the transform). Every parameter of an
 *   injected function must be a plain identifier (no default, destructuring
 *   or rest): the build makes injected functions strict (below), and a
 *   default could not see the inlined helpers anyway.
 * - Only injected functions reach `executeScript`: `tools/injected-call-sites.ts`
 *   checks that every `func` handed to it is an injected function imported
 *   from an injected file (or the generated page-world bootstrap).
 * - **Helpers** are top-level `function` declarations and top-level
 *   single-binding `const` declarations, in the injected file itself or
 *   imported from another module by a relative, un-aliased named import
 *   (followed through `export { … } from` / `export * from` barrels).
 *   Transitively: a helper's own module-scope references are resolved in
 *   ITS module and inlined too.
 * - **A `const` helper is re-evaluated on every call**, so its initializer
 *   must be side-effect free and safe to re-evaluate: literals, template
 *   literals whose substitutions are themselves allowed, arrays and plain
 *   objects of allowed values, `new Set(…)` / `new Map(…)` of an array of
 *   allowed values, regular-expression literals WITHOUT the `g` or `y` flag
 *   (those carry `lastIndex` state), unary / binary arithmetic, bitwise and
 *   logical operators over allowed values, `undefined` / `NaN` / `Infinity`,
 *   and references to other `const` helpers. Anything else (a call, a
 *   function, a spread, a property access, a computed key) is an error.
 * - Function helpers go at the END of the injected function's body (they are
 *   hoisted, and the function's own lines keep their numbers); `const`
 *   helpers go at the START, each after every `const` it depends on,
 *   directly or through function helpers. Both are sorted by
 *   `<file>#<name>`, so identical input gives identical output.
 * - A name that resolves to two different bindings within one injected
 *   function (two helpers, or a helper and a global), a helper or a helper's
 *   global that collides with a parameter, a body-level declaration or a
 *   block-level `function` declaration anywhere in the injected function, an
 *   aliased import, or a module-scope reference that is not a function /
 *   `const` (a `let`, class, enum, default or namespace import,
 *   `import … =`, non-relative import) is an error.
 *
 * ## The closed-function check
 *
 * After the transform, {@link assertInjectedClosed} re-parses the result and
 * fails if any injected function still has a free reference to a module-scope
 * binding, or uses a global that is not in {@link ALLOWED_INJECTED_GLOBALS}:
 * everything it names must be its parameters, its own locals, or allowed
 * globals of the target world (never an extension API such as `chrome` or
 * `browser`, nor a build-time global). {@link assertBundleClosed} runs the
 * same checks on the built bundles (the bundler may rename module-scope
 * bindings), so a violation fails the build, and the tests that load
 * injected modules.
 *
 * ## Strict mode
 *
 * A serialized function is re-evaluated as a script, so in the page it would
 * run in sloppy mode while the tests run it (module code) strict. The build
 * therefore opens each injected function's body in the shipped bundles with
 * `"use strict";` ({@link markInjectedStrict}; Bun drops directives from
 * module code, so it cannot be written in the source), and
 * {@link assertBundleClosed} checks it is there. `javascript_tool` is
 * unaffected: it runs the user's code with indirect eval, which is global
 * code whatever the caller's mode.
 */

/* eslint-disable n/no-sync -- a Bun runtime plugin's onLoad also serves synchronous require(), so the transform reads files synchronously */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line import-x/no-extraneous-dependencies -- build/test-time tool: the TypeScript parser is a devDependency and never ships
import ts from 'typescript';

/** Files whose exported functions are injected functions: every `injected-*.ts` under `src/extension/`. */
export const INJECTED_FILE_FILTER = /\/src\/extension\/(?:[^/]+\/)*injected-[^/]+\.ts$/;

/** Injected-file names that are not source modules (rejected: they would hide an injected function). */
const NON_SOURCE_FILE = /\.(?:test|spec|d)\.ts$/;

/**
 * The globals an injected function (and the page-world bootstrap) may use.
 * The standard ECMAScript globals (less `Function`), plus the Web globals the
 * injected functions need today. NOT `chrome` / `browser` (extension APIs:
 * absent in MAIN, and not for page-world code in ISOLATED either), nor
 * `process` / `Bun` / `require` / `module` (build-time only). Add a Web
 * global here only when an injected function genuinely needs it.
 */
export const ALLOWED_INJECTED_GLOBALS: ReadonlySet<string> = new Set([
    // ECMAScript
    'AggregateError', 'Array', 'ArrayBuffer', 'BigInt', 'BigInt64Array', 'BigUint64Array', 'Boolean',
    'DataView', 'Date', 'Error', 'EvalError', 'Float32Array', 'Float64Array', 'Infinity', 'Int16Array',
    'Int32Array', 'Int8Array', 'Intl', 'JSON', 'Map', 'Math', 'NaN', 'Number', 'Object', 'Promise',
    'RangeError', 'ReferenceError', 'Reflect', 'RegExp', 'Set', 'String', 'Symbol', 'SyntaxError',
    'TypeError', 'URIError', 'Uint16Array', 'Uint32Array', 'Uint8Array', 'Uint8ClampedArray', 'WeakMap',
    'WeakRef', 'WeakSet', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent',
    // `javascript_tool` runs the user's code with indirect eval.
    'eval',
    'globalThis', 'isFinite', 'isNaN', 'parseFloat', 'parseInt', 'undefined',
    // Web
    'CSS', 'DataTransfer', 'Event', 'File', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement',
    'HTMLTextAreaElement', 'MouseEvent', 'TextDecoder', 'TextEncoder', 'URL', 'URLSearchParams', 'atob',
    'clearTimeout', 'document', 'queueMicrotask', 'setTimeout',
]);

const REPO_ROOT = path.resolve(import.meta.dir, '..');

/** Thrown for every transform or closed-function-check failure. */
export class InjectedHelperError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'InjectedHelperError';
    }
}

/** One injected function after the transform. */
export interface InjectedFunctionInfo {
    /** Repo-relative path of the file that declares it. */
    file:    string
    name:    string
    /** The free names left in the transformed function: target-world globals. Sorted. */
    globals: readonly string[]
}

export interface InlineResult {
    code:     string
    injected: readonly InjectedFunctionInfo[]
}

function repoRelative(file: string): string {
    return path.relative(REPO_ROOT, file);
}

/** Code-unit order: locale-independent, so the output is the same everywhere. */
function compareCodeUnits(a: string, b: string): number {
    if(a === b) {
        return 0;
    }
    return a < b ? -1 : 1;
}

function sorted(names: Iterable<string>): string[] {
    return [...names].toSorted(compareCodeUnits);
}

// ─── Scope analysis ─────────────────────────────────────────────────────────

interface Scope {
    readonly names:  Set<string>
    readonly parent: Scope | undefined
}

function childScope(parent: Scope | undefined): Scope {
    return { names: new Set(), parent };
}

function isBound(scope: Scope | undefined, name: string): boolean {
    for(let s = scope; s !== undefined; s = s.parent) {
        if(s.names.has(name)) {
            return true;
        }
    }
    return false;
}

function addBindingNames(name: ts.BindingName, out: Set<string>): void {
    if(ts.isIdentifier(name)) {
        out.add(name.text);
        return;
    }
    for(const element of name.elements) {
        if(ts.isBindingElement(element)) {
            addBindingNames(element.name, out);
        }
    }
}

function isLexicalList(list: ts.VariableDeclarationList): boolean {
    // eslint-disable-next-line no-bitwise -- NodeFlags is a bit set
    return (list.flags & ts.NodeFlags.BlockScoped) !== 0;
}

/** The let / const / class / function / enum names declared directly in `statements`. */
function declareLexical(statements: readonly ts.Statement[], out: Set<string>): void {
    for(const statement of statements) {
        if(ts.isVariableStatement(statement)) {
            if(isLexicalList(statement.declarationList)) {
                for(const declaration of statement.declarationList.declarations) {
                    addBindingNames(declaration.name, out);
                }
            }
        } else if((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name !== undefined) {
            out.add(statement.name.text);
        }
    }
}

/** The `var` names declared anywhere under `node`, not crossing nested functions or classes. */
function declareVars(node: ts.Node, out: Set<string>): void {
    ts.forEachChild(node, (child) => {
        if(ts.isFunctionLike(child) || ts.isClassLike(child)) {
            return undefined;
        }
        if(ts.isVariableDeclarationList(child) && !isLexicalList(child)) {
            for(const declaration of child.declarations) {
                addBindingNames(declaration.name, out);
            }
        }
        declareVars(child, out);
        return undefined;
    });
}

type FunctionWithBody = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };

const FUNCTION_KINDS = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.FunctionDeclaration,
    ts.SyntaxKind.FunctionExpression,
    ts.SyntaxKind.ArrowFunction,
    ts.SyntaxKind.MethodDeclaration,
    ts.SyntaxKind.GetAccessor,
    ts.SyntaxKind.SetAccessor,
    ts.SyntaxKind.Constructor,
]);

function isFunctionWithBody(node: ts.Node): node is FunctionWithBody {
    return FUNCTION_KINDS.has(node.kind) && (node as ts.FunctionLikeDeclaration).body !== undefined;
}

/** Declarations and statements with no value references below them (types, labels, module syntax). */
const NON_REFERENCE_KINDS = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.InterfaceDeclaration,
    ts.SyntaxKind.TypeAliasDeclaration,
    ts.SyntaxKind.TypeParameter,
    ts.SyntaxKind.BreakStatement,
    ts.SyntaxKind.ContinueStatement,
    ts.SyntaxKind.MetaProperty,
    ts.SyntaxKind.ImportDeclaration,
    ts.SyntaxKind.ExportDeclaration,
    ts.SyntaxKind.ImportEqualsDeclaration,
]);

/** Nodes with no value references below them, including type nodes and bodiless function declarations. */
function isNonReference(node: ts.Node): boolean {
    if(NON_REFERENCE_KINDS.has(node.kind)) {
        return true;
    }
    if(ts.isTypeNode(node)) {
        // `extends X<T>` / `f<T>` carry a value expression (handled by `visitTypeAdjacent`).
        return !ts.isExpressionWithTypeArguments(node);
    }
    return ts.isFunctionDeclaration(node) && node.body === undefined;
}

/**
 * Collects the free names of a piece of TS or JS: identifiers in value
 * positions that no enclosing scope inside the analysed node declares.
 */
class FreeNameCollector {
    public readonly free = new Set<string>();

    public visit(node: ts.Node, scope: Scope): void {
        if(ts.isIdentifier(node)) {
            if(!isBound(scope, node.text)) {
                this.free.add(node.text);
            }
            return;
        }
        if(isNonReference(node)) {
            return;
        }
        if(isFunctionWithBody(node)) {
            this.visitFunction(node, scope);
            return;
        }
        if(ts.isClassLike(node)) {
            this.visitClass(node, scope);
            return;
        }
        if(this.visitScoping(node, scope) || this.visitNamed(node, scope)) {
            return;
        }
        this.visitChildren(node, scope);
    }

    public visitFunction(node: FunctionWithBody, scope: Scope): void {
        if(node.name !== undefined && ts.isComputedPropertyName(node.name)) {
            this.visit(node.name.expression, scope);
        }
        const inner = childScope(scope);
        if(ts.isFunctionExpression(node) && node.name !== undefined) {
            inner.names.add(node.name.text);
        }
        if(!ts.isArrowFunction(node)) {
            inner.names.add('arguments');
        }
        for(const parameter of node.parameters) {
            addBindingNames(parameter.name, inner.names);
        }
        for(const parameter of node.parameters) {
            this.visitParameter(parameter, inner);
        }
        const body = node.body;
        if(!ts.isBlock(body)) {
            this.visit(body, inner);
            return;
        }
        declareVars(body, inner.names);
        declareLexical(body.statements, inner.names);
        for(const statement of body.statements) {
            this.visit(statement, inner);
        }
    }

    /** The references in one parameter: binding-pattern keys and defaults. */
    public visitParameter(parameter: ts.ParameterDeclaration, scope: Scope): void {
        this.visitBindingName(parameter.name, scope);
        if(parameter.initializer !== undefined) {
            this.visit(parameter.initializer, scope);
        }
    }

    private visitChildren(node: ts.Node, scope: Scope): void {
        ts.forEachChild(node, (child) => {
            this.visit(child, scope);
            return undefined;
        });
    }

    private visitClass(node: ts.ClassLikeDeclaration, scope: Scope): void {
        const inner = childScope(scope);
        if(ts.isClassExpression(node) && node.name !== undefined) {
            inner.names.add(node.name.text);
        }
        for(const clause of node.heritageClauses ?? []) {
            this.visit(clause, scope);
        }
        for(const member of node.members) {
            if(isFunctionWithBody(member)) {
                this.visitFunction(member, inner);
            } else if(ts.isPropertyDeclaration(member)) {
                this.visitPropertyName(member.name, inner);
                if(member.initializer !== undefined) {
                    this.visit(member.initializer, inner);
                }
            } else if(ts.isClassStaticBlockDeclaration(member)) {
                this.visit(member.body, inner);
            }
        }
    }

    /** Blocks, `switch` case blocks, `for` heads and `catch` clauses open a scope. */
    private visitScoping(node: ts.Node, scope: Scope): boolean {
        const inner = childScope(scope);
        if(ts.isBlock(node)) {
            declareLexical(node.statements, inner.names);
        } else if(ts.isCaseBlock(node)) {
            declareLexical(node.clauses.flatMap(clause => [...clause.statements]), inner.names);
        } else if(ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
            const init = node.initializer;
            if(init !== undefined && ts.isVariableDeclarationList(init) && isLexicalList(init)) {
                for(const declaration of init.declarations) {
                    addBindingNames(declaration.name, inner.names);
                }
            }
        } else if(ts.isCatchClause(node)) {
            if(node.variableDeclaration !== undefined) {
                addBindingNames(node.variableDeclaration.name, inner.names);
            }
        } else {
            return false;
        }
        this.visitChildren(node, inner);
        return true;
    }

    /** Nodes that carry identifiers which are not references (property names, labels, binding names). */
    private visitNamed(node: ts.Node, scope: Scope): boolean {
        if(ts.isPropertyAccessExpression(node)) {
            this.visit(node.expression, scope);
        } else if(ts.isPropertyAssignment(node)) {
            this.visitPropertyName(node.name, scope);
            this.visit(node.initializer, scope);
        } else if(ts.isShorthandPropertyAssignment(node)) {
            this.visit(node.name, scope);
            if(node.objectAssignmentInitializer !== undefined) {
                this.visit(node.objectAssignmentInitializer, scope);
            }
        } else if(ts.isVariableDeclaration(node)) {
            this.visitBindingName(node.name, scope);
            if(node.initializer !== undefined) {
                this.visit(node.initializer, scope);
            }
        } else {
            return this.visitLabelsAndEnums(node, scope) || this.visitTypeAdjacent(node, scope);
        }
        return true;
    }

    /** Statement labels and enum member names are not references. */
    private visitLabelsAndEnums(node: ts.Node, scope: Scope): boolean {
        if(ts.isLabeledStatement(node)) {
            this.visit(node.statement, scope);
        } else if(ts.isEnumMember(node)) {
            if(node.initializer !== undefined) {
                this.visit(node.initializer, scope);
            }
        } else if(ts.isEnumDeclaration(node)) {
            for(const member of node.members) {
                this.visit(member, scope);
            }
        } else {
            return false;
        }
        return true;
    }

    /** `extends X<T>` / `f<T>` (value + type arguments) and `implements` (types only). */
    private visitTypeAdjacent(node: ts.Node, scope: Scope): boolean {
        if(ts.isHeritageClause(node)) {
            if(node.token === ts.SyntaxKind.ExtendsKeyword) {
                for(const type of node.types) {
                    this.visit(type.expression, scope);
                }
            }
            return true;
        }
        if(ts.isExpressionWithTypeArguments(node)) {
            this.visit(node.expression, scope);
            return true;
        }
        return false;
    }

    private visitBindingName(name: ts.BindingName, scope: Scope): void {
        if(ts.isIdentifier(name)) {
            return;
        }
        for(const element of name.elements) {
            if(!ts.isBindingElement(element)) {
                continue;
            }
            if(element.propertyName !== undefined) {
                this.visitPropertyName(element.propertyName, scope);
            }
            this.visitBindingName(element.name, scope);
            if(element.initializer !== undefined) {
                this.visit(element.initializer, scope);
            }
        }
    }

    private visitPropertyName(name: ts.PropertyName, scope: Scope): void {
        if(ts.isComputedPropertyName(name)) {
            this.visit(name.expression, scope);
        }
    }
}

/** The free names of a function: its own name, parameters and locals are bound. */
export function freeNamesOfFunction(fn: FunctionWithBody): Set<string> {
    const scope = childScope(undefined);
    if(fn.name !== undefined && ts.isIdentifier(fn.name)) {
        scope.names.add(fn.name.text);
    }
    const collector = new FreeNameCollector();
    collector.visitFunction(fn, scope);
    return collector.free;
}

function freeNamesOfExpression(expression: ts.Expression): Set<string> {
    const collector = new FreeNameCollector();
    collector.visit(expression, childScope(undefined));
    return collector.free;
}

// ─── Modules ────────────────────────────────────────────────────────────────

interface FunctionBinding {
    kind: 'function'
    node: FunctionWithBody & ts.FunctionDeclaration
}

interface ConstBinding {
    kind:        'const'
    statement:   ts.VariableStatement
    initializer: ts.Expression
}

interface ImportBinding {
    kind:      'import'
    imported:  string
    specifier: string
}

interface OtherBinding {
    kind: 'other'
    /** What it is, for the error message. */
    what: string
}

type ModuleBinding = FunctionBinding | ConstBinding | ImportBinding | OtherBinding;

type ExportEntry = { local: string } | { from: string, imported: string };

interface ParsedModule {
    file:        string
    sourceFile:  ts.SourceFile
    /** Every module-scope VALUE binding (types excluded). */
    bindings:    Map<string, ModuleBinding>
    exports:     Map<string, ExportEntry>
    starExports: string[]
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
    return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some(m => m.kind === kind) ?? false);
}

function parseTs(file: string, text: string, kind = ts.ScriptKind.TS): ts.SourceFile {
    return ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, kind);
}

function addImportBindings(statement: ts.ImportDeclaration, bindings: Map<string, ModuleBinding>): void {
    const clause = statement.importClause;
    if(clause === undefined || clause.phaseModifier === ts.SyntaxKind.TypeKeyword || !ts.isStringLiteral(statement.moduleSpecifier)) {
        return;
    }
    const specifier = statement.moduleSpecifier.text;
    if(clause.name !== undefined) {
        bindings.set(clause.name.text, { kind: 'other', what: `default import from '${specifier}'` });
    }
    const named = clause.namedBindings;
    if(named === undefined) {
        return;
    }
    if(ts.isNamespaceImport(named)) {
        bindings.set(named.name.text, { kind: 'other', what: `namespace import of '${specifier}'` });
        return;
    }
    for(const element of named.elements) {
        if(!element.isTypeOnly) {
            bindings.set(element.name.text, { kind: 'import', imported: (element.propertyName ?? element.name).text, specifier });
        }
    }
}

function addExportEntries(statement: ts.ExportDeclaration, module: ParsedModule): void {
    if(statement.isTypeOnly) {
        return;
    }
    const from = statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : undefined;
    const clause = statement.exportClause;
    if(clause === undefined) {
        if(from !== undefined) {
            module.starExports.push(from);
        }
        return;
    }
    if(!ts.isNamedExports(clause)) {
        return;
    }
    for(const element of clause.elements) {
        if(element.isTypeOnly) {
            continue;
        }
        const source = (element.propertyName ?? element.name).text;
        module.exports.set(element.name.text, from === undefined ? { local: source } : { from, imported: source });
    }
}

function variableBinding(statement: ts.VariableStatement, declaration: ts.VariableDeclaration): ModuleBinding {
    const list = statement.declarationList;
    // eslint-disable-next-line no-bitwise -- NodeFlags is a bit set
    const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
    const single = list.declarations.length === 1 && ts.isIdentifier(declaration.name);
    const initializer = declaration.initializer;
    if(isConst && single && initializer !== undefined && !hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) {
        return { kind: 'const', statement, initializer };
    }
    return { kind: 'other', what: 'a variable that is not a single-binding initialized `const`' };
}

/** The value bindings a non-import, non-export statement declares at module scope. */
function declarationBindings(statement: ts.Statement, bindings: ReadonlyMap<string, ModuleBinding>): Map<string, ModuleBinding> {
    const out = new Map<string, ModuleBinding>();
    if(ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
        const name = statement.name.text;
        if(isFunctionWithBody(statement)) {
            out.set(name, { kind: 'function', node: statement });
        } else if(!bindings.has(name)) {
            // An overload signature; the implementation that follows replaces it.
            out.set(name, { kind: 'other', what: 'a function without a body' });
        }
    } else if(ts.isVariableStatement(statement)) {
        for(const declaration of statement.declarationList.declarations) {
            const declared = new Set<string>();
            addBindingNames(declaration.name, declared);
            for(const name of declared) {
                out.set(name, variableBinding(statement, declaration));
            }
        }
    } else if(ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)) {
        const name = statement.name;
        if(name !== undefined && ts.isIdentifier(name) && !hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) {
            out.set(name.text, { kind: 'other', what: 'a class, enum or namespace' });
        }
    }
    return out;
}

function addDeclarationBindings(statement: ts.Statement, module: ParsedModule): void {
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
    for(const [name, binding] of declarationBindings(statement, module.bindings)) {
        module.bindings.set(name, binding);
        if(exported) {
            module.exports.set(name, { local: name });
        }
    }
}

function parseModule(file: string, text: string): ParsedModule {
    const module: ParsedModule = {
        file,
        sourceFile:  parseTs(file, text),
        bindings:    new Map(),
        exports:     new Map(),
        starExports: [],
    };
    for(const statement of module.sourceFile.statements) {
        if(ts.isImportDeclaration(statement)) {
            addImportBindings(statement, module.bindings);
        } else if(ts.isImportEqualsDeclaration(statement)) {
            if(!statement.isTypeOnly) {
                module.bindings.set(statement.name.text, { kind: 'other', what: 'an `import … =` binding' });
            }
        } else if(ts.isExportDeclaration(statement)) {
            addExportEntries(statement, module);
        } else {
            addDeclarationBindings(statement, module);
        }
    }
    return module;
}

// ─── Helper resolution ──────────────────────────────────────────────────────

interface Helper {
    /** `<repo-relative file>#<name>`: identity, and the sort key. */
    key:  string
    name: string
    kind: 'function' | 'const'
    /** The declaration's source text without `export`. */
    text: string
    /** Its free names, sorted, with what each resolves to in the helper's module. */
    refs: { name: string, target: Target }[]
}

type Target = { kind: 'global' } | { kind: 'helper', helper: Helper };

const GLOBAL: Target = { kind: 'global' };

/** Source text of a top-level declaration, without its `export` keyword. */
function declarationText(statement: ts.Statement, sourceFile: ts.SourceFile): string {
    const text = sourceFile.text;
    if(hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) {
        throw new InjectedHelperError(`${repoRelative(sourceFile.fileName)}: a default export cannot be an injected helper`);
    }
    const exportModifier = ts.getModifiers(statement as ts.HasModifiers)?.find(m => m.kind === ts.SyntaxKind.ExportKeyword);
    const start = exportModifier === undefined ? statement.getStart(sourceFile) : exportModifier.end;
    return text.slice(start, statement.end).trimStart();
}

function resolveSpecifier(fromFile: string, specifier: string, user: string): string {
    if(!specifier.startsWith('.')) {
        throw new InjectedHelperError(`${user}: cannot inline from non-relative module '${specifier}'`);
    }
    const base = path.resolve(path.dirname(fromFile), specifier);
    const found = [`${base}.ts`, path.join(base, 'index.ts'), base].find(candidate => candidate.endsWith('.ts') && existsSync(candidate));
    if(found !== undefined) {
        return found;
    }
    throw new InjectedHelperError(`${user}: cannot resolve '${specifier}' from ${repoRelative(fromFile)}`);
}

// ─── `const` helper initializers ────────────────────────────────────────────

/** Globals a `const` helper's initializer may name as values. */
const SAFE_GLOBAL_VALUES = new Set(['undefined', 'NaN', 'Infinity']);

/** Constructors a `const` helper's initializer may call with `new`. */
const SAFE_COLLECTIONS = new Set(['Set', 'Map']);

const SAFE_PREFIX_OPERATORS = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.MinusToken,
    ts.SyntaxKind.PlusToken,
    ts.SyntaxKind.ExclamationToken,
    ts.SyntaxKind.TildeToken,
]);

const SAFE_BINARY_OPERATORS = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.PlusToken,
    ts.SyntaxKind.MinusToken,
    ts.SyntaxKind.AsteriskToken,
    ts.SyntaxKind.SlashToken,
    ts.SyntaxKind.PercentToken,
    ts.SyntaxKind.AsteriskAsteriskToken,
    ts.SyntaxKind.LessThanLessThanToken,
    ts.SyntaxKind.GreaterThanGreaterThanToken,
    ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
    ts.SyntaxKind.AmpersandToken,
    ts.SyntaxKind.BarToken,
    ts.SyntaxKind.CaretToken,
    ts.SyntaxKind.AmpersandAmpersandToken,
    ts.SyntaxKind.BarBarToken,
    ts.SyntaxKind.QuestionQuestionToken,
]);

const LITERAL_KINDS = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.StringLiteral,
    ts.SyntaxKind.NumericLiteral,
    ts.SyntaxKind.BigIntLiteral,
    ts.SyntaxKind.NoSubstitutionTemplateLiteral,
    ts.SyntaxKind.TrueKeyword,
    ts.SyntaxKind.FalseKeyword,
    ts.SyntaxKind.NullKeyword,
]);

/** `expression` without parentheses and type-only wrappers (`as`, `satisfies`, `<T>`, `!`). */
function unwrapExpression(expression: ts.Expression): ts.Expression {
    let out = expression;
    while(ts.isParenthesizedExpression(out) || ts.isAsExpression(out) || ts.isSatisfiesExpression(out)
      || ts.isTypeAssertionExpression(out) || ts.isNonNullExpression(out)) {
        out = out.expression;
    }
    return out;
}

/** Is `name` (used in a `const` helper's initializer) another `const` helper? */
type IsConstHelper = (name: string) => boolean;

function firstUnsafe(expressions: readonly ts.Expression[], isConst: IsConstHelper): ts.Node | undefined {
    for(const expression of expressions) {
        const found = unsafePart(expression, isConst);
        if(found !== undefined) {
            return found;
        }
    }
    return undefined;
}

function unsafeProperty(property: ts.ObjectLiteralElementLike, isConst: IsConstHelper): ts.Node | undefined {
    if(ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name)) {
        return unsafePart(property.initializer, isConst);
    }
    if(ts.isShorthandPropertyAssignment(property) && property.objectAssignmentInitializer === undefined) {
        return unsafePart(property.name, isConst);
    }
    return property;
}

function unsafeNew(node: ts.NewExpression, isConst: IsConstHelper): ts.Node | undefined {
    const args = node.arguments ?? [];
    const [first] = args;
    const collection = ts.isIdentifier(node.expression) && SAFE_COLLECTIONS.has(node.expression.text) && !isConst(node.expression.text);
    if(!collection || args.length > 1 || (first !== undefined && !ts.isArrayLiteralExpression(unwrapExpression(first)))) {
        return node;
    }
    return first === undefined ? undefined : unsafePart(first, isConst);
}

function unsafeOperator(node: ts.Expression, isConst: IsConstHelper): ts.Node | undefined {
    if(ts.isPrefixUnaryExpression(node)) {
        return SAFE_PREFIX_OPERATORS.has(node.operator) ? unsafePart(node.operand, isConst) : node;
    }
    if(ts.isBinaryExpression(node) && SAFE_BINARY_OPERATORS.has(node.operatorToken.kind)) {
        return firstUnsafe([node.left, node.right], isConst);
    }
    return node;
}

/** A regex literal with the `g` or `y` flag carries `lastIndex` state between uses. */
function isStatefulRegex(node: ts.RegularExpressionLiteral): boolean {
    const flags = new Set(node.text.slice(node.text.lastIndexOf('/') + 1));
    return flags.has('g') || flags.has('y');
}

/** The first part of a `const` helper's initializer that is not safe to re-evaluate on every call. */
function unsafePart(expression: ts.Expression, isConst: IsConstHelper): ts.Node | undefined {
    const node = unwrapExpression(expression);
    if(LITERAL_KINDS.has(node.kind)) {
        return undefined;
    }
    if(ts.isRegularExpressionLiteral(node)) {
        return isStatefulRegex(node) ? node : undefined;
    }
    if(ts.isIdentifier(node)) {
        return isConst(node.text) || SAFE_GLOBAL_VALUES.has(node.text) ? undefined : node;
    }
    if(ts.isTemplateExpression(node)) {
        return firstUnsafe(node.templateSpans.map(span => span.expression), isConst);
    }
    if(ts.isArrayLiteralExpression(node)) {
        return firstUnsafe(node.elements, isConst);
    }
    if(ts.isObjectLiteralExpression(node)) {
        return node.properties.map(p => unsafeProperty(p, isConst)).find(found => found !== undefined);
    }
    if(ts.isNewExpression(node)) {
        return unsafeNew(node, isConst);
    }
    return unsafeOperator(node, isConst);
}

/** Options of {@link inlineInjectedHelpers}. */
export interface InlineOptions {
    /**
     * Check `const` helper initializers (default `true`). Only the transform's
     * own tests turn it off, to exercise the emission order of initializers
     * the rule rejects.
     */
    checkConstInitializers?: boolean
}

class HelperResolver {
    private readonly modules = new Map<string, ParsedModule>();
    private readonly helpers = new Map<string, Helper>();

    public constructor(private readonly options: InlineOptions = {}) {}

    public addModule(file: string, text: string): ParsedModule {
        const module = parseModule(file, text);
        this.modules.set(file, module);
        return module;
    }

    /** What `name`, used in `module`, refers to: a global or a helper. */
    public resolveName(module: ParsedModule, name: string, user: string): Target {
        const binding = module.bindings.get(name);
        if(binding === undefined) {
            return GLOBAL;
        }
        const where = `${user}: '${name}' (${repoRelative(module.file)})`;
        switch(binding.kind) {
            case 'function':
            case 'const': {
                return { kind: 'helper', helper: this.helper(module, name, binding) };
            }
            case 'import': {
                if(binding.imported !== name) {
                    throw new InjectedHelperError(`${where} is an aliased import of '${binding.imported}'; import it under its own name`);
                }
                const target = this.module(resolveSpecifier(module.file, binding.specifier, where));
                return this.resolveExport(target, name, where, new Set());
            }
            case 'other': {
                throw new InjectedHelperError(`${where} is ${binding.what}; only top-level functions and \`const\`s can be inlined into an injected function`);
            }
        }
    }

    private module(file: string): ParsedModule {
        return this.modules.get(file) ?? this.addModule(file, readFileSync(file, 'utf8'));
    }

    private resolveExport(module: ParsedModule, name: string, where: string, seen: Set<string>): Target {
        const found = this.findExport(module, name, where, seen);
        if(found === undefined) {
            throw new InjectedHelperError(`${where}: ${repoRelative(module.file)} does not export it`);
        }
        return found;
    }

    private findExport(module: ParsedModule, name: string, where: string, seen: Set<string>): Target | undefined {
        if(seen.has(module.file)) {
            return undefined;
        }
        seen.add(module.file);
        const entry = module.exports.get(name);
        if(entry !== undefined) {
            if('local' in entry) {
                if(entry.local !== name) {
                    throw new InjectedHelperError(`${where} is re-exported under an alias by ${repoRelative(module.file)}`);
                }
                return this.resolveName(module, name, where);
            }
            if(entry.imported !== name) {
                throw new InjectedHelperError(`${where} is re-exported under an alias by ${repoRelative(module.file)}`);
            }
            return this.resolveExport(this.module(resolveSpecifier(module.file, entry.from, where)), name, where, seen);
        }
        for(const from of module.starExports) {
            const found = this.findExport(this.module(resolveSpecifier(module.file, from, where)), name, where, seen);
            if(found !== undefined) {
                return found;
            }
        }
        return undefined;
    }

    private helper(module: ParsedModule, name: string, binding: ModuleBinding & { kind: 'function' | 'const' }): Helper {
        const key = `${repoRelative(module.file)}#${name}`;
        const known = this.helpers.get(key);
        if(known !== undefined) {
            return known;
        }
        const statement = binding.kind === 'function' ? binding.node : binding.statement;
        const helper: Helper = { key, name, kind: binding.kind, text: declarationText(statement, module.sourceFile), refs: [] };
        // Registered before its references are resolved, so mutual recursion terminates.
        this.helpers.set(key, helper);
        const free = binding.kind === 'function' ? freeNamesOfFunction(binding.node) : freeNamesOfExpression(binding.initializer);
        free.delete(name);
        for(const ref of sorted(free)) {
            helper.refs.push({ name: ref, target: this.resolveName(module, ref, key) });
        }
        if(binding.kind === 'const' && this.options.checkConstInitializers !== false) {
            checkConstInitializer(helper, binding.initializer, module.sourceFile);
        }
        return helper;
    }
}

/** Fail unless `initializer` (of the `const` helper `helper`) is safe to re-evaluate on every call. */
function checkConstInitializer(helper: Helper, initializer: ts.Expression, sourceFile: ts.SourceFile): void {
    const isConst: IsConstHelper = name => helper.refs.some(ref => ref.name === name && ref.target.kind === 'helper' && ref.target.helper.kind === 'const');
    const unsafe = unsafePart(initializer, isConst);
    if(unsafe !== undefined) {
        throw new InjectedHelperError(
            `${helper.key}: a \`const\` helper is re-evaluated on every call, so its initializer may only contain `
            + 'literals, template literals, arrays and plain objects of those, `new Set`/`new Map` of an array of those, '
            + 'regex literals without the g or y flag, arithmetic, bitwise and logical operators, and other such `const`s; '
            + `\`${unsafe.getText(sourceFile)}\` is not allowed`
        );
    }
}

// ─── The transform ──────────────────────────────────────────────────────────

type InjectedFunction = FunctionWithBody & ts.FunctionDeclaration & { name: ts.Identifier };

/** Fail on the export forms an injected file may not use: `export default`, `export =`, value re-exports. */
function checkInjectedExportForm(statement: ts.Statement, where: string): void {
    if(ts.isExportAssignment(statement) || hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) {
        throw new InjectedHelperError(`${where}: an injected file cannot have a default export (\`export default\` / \`export =\`); export a named \`function\``);
    }
    if(!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined || statement.isTypeOnly) {
        return;
    }
    const clause = statement.exportClause;
    if(clause === undefined || !ts.isNamedExports(clause) || clause.elements.some(element => !element.isTypeOnly)) {
        throw new InjectedHelperError(`${where}: an injected file cannot re-export values (\`export … from\`); import from the defining module instead`);
    }
}

/** The names a local `export { … }` (no `from`) exports; an alias is an error. */
function locallyExportedNames(statement: ts.ExportDeclaration, where: string): string[] {
    const clause = statement.exportClause;
    if(statement.isTypeOnly || statement.moduleSpecifier !== undefined || clause === undefined || !ts.isNamedExports(clause)) {
        return [];
    }
    const names: string[] = [];
    for(const element of clause.elements) {
        if(element.isTypeOnly) {
            continue;
        }
        if(element.propertyName !== undefined && element.propertyName.text !== element.name.text) {
            throw new InjectedHelperError(`${where}: an injected file cannot export under an alias (\`${element.propertyName.text} as ${element.name.text}\`)`);
        }
        names.push(element.name.text);
    }
    return names;
}

/** The top-level declarations of an injected file: functions with a body, and `const`s initialized with a function. */
interface InjectedFileDeclarations {
    functions:      Map<string, InjectedFunction>
    functionConsts: Set<string>
    exported:       Set<string>
}

/** The names `statement` binds to a function expression or arrow (`const f = () => …`). */
function functionValuedNames(statement: ts.VariableStatement): string[] {
    return statement.declarationList.declarations
        .filter((d) => {
            const init = d.initializer;
            return init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
        })
        .flatMap(d => (ts.isIdentifier(d.name) ? [d.name.text] : []));
}

function addInjectedFileDeclarations(statement: ts.Statement, out: InjectedFileDeclarations, where: string): void {
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
    if(ts.isFunctionDeclaration(statement) && statement.name !== undefined && isFunctionWithBody(statement)) {
        out.functions.set(statement.name.text, statement as InjectedFunction);
        if(exported) {
            out.exported.add(statement.name.text);
        }
    } else if(ts.isVariableStatement(statement)) {
        for(const name of functionValuedNames(statement)) {
            out.functionConsts.add(name);
            if(exported) {
                out.exported.add(name);
            }
        }
    } else if(ts.isExportDeclaration(statement)) {
        for(const name of locallyExportedNames(statement, where)) {
            out.exported.add(name);
        }
    }
}

/**
 * The injected functions of an injected file, in source order: its exported
 * top-level `function` declarations (`export function` or `export { … }`).
 * The export forms that would let a function escape the transform are errors.
 */
function injectedFunctions(sourceFile: ts.SourceFile): InjectedFunction[] {
    const where = repoRelative(sourceFile.fileName);
    const declarations: InjectedFileDeclarations = { functions: new Map(), functionConsts: new Set(), exported: new Set() };
    for(const statement of sourceFile.statements) {
        checkInjectedExportForm(statement, where);
        addInjectedFileDeclarations(statement, declarations, where);
    }
    for(const name of sorted(declarations.exported)) {
        if(declarations.functionConsts.has(name)) {
            throw new InjectedHelperError(`${where}: injected functions must be \`function\` declarations, not \`const ${name} = …\``);
        }
    }
    return [...declarations.functions.values()].filter(fn => declarations.exported.has(fn.name.text));
}

/** The names of the injected functions `source` (the text of the injected file `file`) declares. */
export function injectedFunctionNames(source: string, file: string): string[] {
    return injectedFunctions(parseTs(file, source)).map(fn => fn.name.text);
}

/**
 * Fail unless every parameter of `fn` is a plain identifier. A default that
 * uses a helper gets its own message: defaults are evaluated before the body,
 * where the inlined helpers are, so they could never see one.
 */
function checkParameters(module: ParsedModule, fn: InjectedFunction): void {
    const fnName = fn.name.text;
    for(const parameter of fn.parameters) {
        const collector = new FreeNameCollector();
        collector.visitParameter(parameter, childScope(undefined));
        const helper = sorted(collector.free).find(name => module.bindings.has(name));
        if(helper !== undefined) {
            throw new InjectedHelperError(`${fnName}: parameter defaults cannot use helpers ('${helper}'); apply the default in the body instead`);
        }
        if(!ts.isIdentifier(parameter.name) || parameter.initializer !== undefined || parameter.dotDotDotToken !== undefined) {
            throw new InjectedHelperError(
                `${fnName}: parameter \`${parameter.getText()}\` must be a plain identifier (no default, destructuring or rest): `
                + 'the build makes injected functions strict, and a strict function needs a simple parameter list'
            );
        }
    }
}

/** Is `node` a `function` declaration in a block (not directly in a function body or at module scope)? */
function isBlockLevelFunction(node: ts.Node): node is ts.FunctionDeclaration & { name: ts.Identifier } {
    if(!ts.isFunctionDeclaration(node) || node.name === undefined) {
        return false;
    }
    const parent = node.parent;
    return !ts.isSourceFile(parent) && !(ts.isBlock(parent) && ts.isFunctionLike(parent.parent));
}

/** The names of the block-level `function` declarations anywhere under `node`, nested functions included. */
function blockFunctionNames(node: ts.Node, out = new Set<string>()): Set<string> {
    ts.forEachChild(node, (child) => {
        if(isBlockLevelFunction(child)) {
            out.add(child.name.text);
        }
        blockFunctionNames(child, out);
        return undefined;
    });
    return out;
}

/** Names declared at the top of `fn`'s body: parameters and body-level declarations. */
function topLevelNames(fn: FunctionWithBody): Set<string> {
    const names = new Set<string>(['arguments']);
    for(const parameter of fn.parameters) {
        addBindingNames(parameter.name, names);
    }
    if(ts.isBlock(fn.body)) {
        declareVars(fn.body, names);
        declareLexical(fn.body.statements, names);
    }
    return names;
}

/** Every helper `fn` needs (transitively), keyed by `Helper.key`, after the collision checks. */
function collectHelpers(resolver: HelperResolver, module: ParsedModule, fn: InjectedFunction): Map<string, Helper> {
    checkParameters(module, fn);
    const fnName = fn.name.text;
    const resolved = new Map<string, string>();
    const helpers = new Map<string, Helper>();
    const globalsOfHelpers = new Set<string>();
    const use = (name: string, target: Target, inHelper: boolean): void => {
        const key = target.kind === 'global' ? '<global>' : target.helper.key;
        const previous = resolved.get(name);
        if(previous !== undefined && previous !== key) {
            throw new InjectedHelperError(`${fnName}: '${name}' would mean both ${previous} and ${key} after inlining; rename one`);
        }
        resolved.set(name, key);
        if(target.kind === 'global') {
            if(inHelper) {
                globalsOfHelpers.add(name);
            }
            return;
        }
        if(helpers.has(key)) {
            return;
        }
        helpers.set(key, target.helper);
        for(const ref of target.helper.refs) {
            use(ref.name, ref.target, true);
        }
    };
    for(const name of sorted(freeNamesOfFunction(fn))) {
        use(name, resolver.resolveName(module, name, fnName), false);
    }
    const ownNames = topLevelNames(fn);
    const blockFunctions = blockFunctionNames(fn.body);
    for(const name of sorted([...[...helpers.values()].map(h => h.name), ...globalsOfHelpers])) {
        if(ownNames.has(name)) {
            throw new InjectedHelperError(`${fnName}: its parameter or local '${name}' would capture or clash with an inlined helper; rename it`);
        }
        if(blockFunctions.has(name)) {
            throw new InjectedHelperError(`${fnName}: its block-level function '${name}' would clash with an inlined helper (in sloppy mode it replaces it in the whole function); rename it`);
        }
    }
    return helpers;
}

/**
 * The `const` helpers whose values `helper` needs when it is evaluated: the
 * ones it names, and (transitively) the ones the function helpers it names
 * use — a function helper called from an initializer runs right there.
 */
function constDependencies(helper: Helper): Helper[] {
    const consts = new Map<string, Helper>();
    const seen = new Set<string>([helper.key]);
    const walk = (from: Helper): void => {
        for(const ref of from.refs) {
            if(ref.target.kind !== 'helper' || seen.has(ref.target.helper.key)) {
                continue;
            }
            const dependency = ref.target.helper;
            seen.add(dependency.key);
            if(dependency.kind === 'const') {
                consts.set(dependency.key, dependency);
            } else {
                walk(dependency);
            }
        }
    };
    walk(helper);
    return sorted(consts.keys()).map(key => consts.get(key)).filter((h): h is Helper => h !== undefined);
}

/** `const` helpers in dependency order (dependencies first, through function helpers too), ties by key. */
function orderConsts(helpers: Map<string, Helper>): Helper[] {
    const out: Helper[] = [];
    const done = new Set<string>();
    const visit = (helper: Helper): void => {
        if(done.has(helper.key)) {
            return;
        }
        done.add(helper.key);
        for(const dependency of constDependencies(helper)) {
            visit(dependency);
        }
        out.push(helper);
    };
    for(const key of sorted(helpers.keys())) {
        const helper = helpers.get(key);
        if(helper?.kind === 'const') {
            visit(helper);
        }
    }
    return out;
}

interface TextEdit {
    pos:  number
    text: string
}

function inliningEdits(resolver: HelperResolver, module: ParsedModule, fn: InjectedFunction): TextEdit[] {
    const helpers = collectHelpers(resolver, module, fn);
    if(helpers.size === 0) {
        return [];
    }
    const body = fn.body;
    const open = body.getStart(module.sourceFile) + 1;
    const close = body.end - 1;
    const consts = orderConsts(helpers).map(h => h.text);
    const functions = sorted(helpers.keys())
        .map(key => helpers.get(key))
        .filter((h): h is Helper => h?.kind === 'function')
        .map(h => h.text);
    const edits: TextEdit[] = [];
    if(consts.length > 0) {
        edits.push({ pos: open, text: ` ${consts.join(' ')}` });
    }
    if(functions.length > 0) {
        edits.push({ pos: close, text: `${functions.join('\n')}\n` });
    }
    return edits;
}

function applyEdits(text: string, edits: readonly TextEdit[]): string {
    let out = text;
    for(const edit of edits.toSorted((a, b) => b.pos - a.pos)) {
        out = out.slice(0, edit.pos) + edit.text + out.slice(edit.pos);
    }
    return out;
}

/**
 * Fail if any injected function of `code` (an injected file, after the
 * transform) has a free reference to a module-scope binding. Returns each
 * injected function with the globals it uses.
 */
export function assertInjectedClosed(code: string, file: string): InjectedFunctionInfo[] {
    const module = parseModule(file, code);
    const infos: InjectedFunctionInfo[] = [];
    for(const fn of injectedFunctions(module.sourceFile)) {
        const free = sorted(freeNamesOfFunction(fn));
        const leaked = free.filter(name => module.bindings.has(name));
        if(leaked.length > 0) {
            throw new InjectedHelperError(
                `${repoRelative(file)}: injected function ${fn.name.text} is not self-contained; `
                + `it still refers to module-scope ${leaked.join(', ')}`
            );
        }
        assertAllowedGlobals(free, `${repoRelative(file)}: injected function ${fn.name.text}`);
        infos.push({ file: repoRelative(file), name: fn.name.text, globals: free });
    }
    return infos;
}

/** Fail unless every one of `globals` (used by `user`) is in {@link ALLOWED_INJECTED_GLOBALS}. */
function assertAllowedGlobals(globals: readonly string[], user: string): void {
    const unknown = globals.filter(name => !ALLOWED_INJECTED_GLOBALS.has(name));
    if(unknown.length > 0) {
        const quoted = unknown.map(name => `'${name}'`).join(', ');
        throw new InjectedHelperError(
            `${user} uses ${quoted}, not in ALLOWED_INJECTED_GLOBALS `
            + '(tools/inline-injected-helpers.ts): the page world has no extension or build-time globals'
        );
    }
}

/**
 * Paste into each injected function of `source` (the text of `file`) the
 * helpers it uses, then run {@link assertInjectedClosed} on the result.
 */
export function inlineInjectedHelpers(source: string, file: string, options: InlineOptions = {}): InlineResult {
    if(NON_SOURCE_FILE.test(file)) {
        throw new InjectedHelperError(`${repoRelative(file)}: an injected-*.ts file under src/extension must be a source module, not a test or declaration file`);
    }
    const resolver = new HelperResolver(options);
    const module = resolver.addModule(file, source);
    const edits = injectedFunctions(module.sourceFile).flatMap(fn => inliningEdits(resolver, module, fn));
    const code = applyEdits(source, edits);
    return { code, injected: assertInjectedClosed(code, file) };
}

// ─── Built bundles ──────────────────────────────────────────────────────────

function skipParentheses(expression: ts.Expression): ts.Expression {
    let out = expression;
    while(ts.isParenthesizedExpression(out)) {
        out = out.expression;
    }
    return out;
}

/** The statements of a bundle's module scope: the file, plus the body of a top-level IIFE. */
function bundleScopes(sourceFile: ts.SourceFile): ts.NodeArray<ts.Statement>[] {
    const scopes = [sourceFile.statements];
    for(const statement of sourceFile.statements) {
        if(!ts.isExpressionStatement(statement)) {
            continue;
        }
        const call = skipParentheses(statement.expression);
        if(!ts.isCallExpression(call)) {
            continue;
        }
        const callee = skipParentheses(call.expression);
        if((ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) && ts.isBlock(callee.body)) {
            scopes.push(callee.body.statements);
        }
    }
    return scopes;
}

/** The name an injected function is expected under, allowing the bundler's numeric rename suffix. */
function expectedName(name: string, expected: { has: (name: string) => boolean }): string | undefined {
    if(expected.has(name)) {
        return name;
    }
    let end = name.length;
    while(end > 0 && name.charAt(end - 1) >= '0' && name.charAt(end - 1) <= '9') {
        end -= 1;
    }
    const base = name.slice(0, end);
    return base !== name && expected.has(base) ? base : undefined;
}

type BundleFunction = ts.FunctionDeclaration & FunctionWithBody & { name: ts.Identifier };

/** The module-scope function declarations of a bundle whose names (bar a rename suffix) `expected` has, with that name. */
function bundleFunctions(sourceFile: ts.SourceFile, expected: { has: (name: string) => boolean }): { name: string, node: BundleFunction }[] {
    const out: { name: string, node: BundleFunction }[] = [];
    for(const statement of bundleScopes(sourceFile).flat()) {
        if(!ts.isFunctionDeclaration(statement) || statement.name === undefined || !isFunctionWithBody(statement)) {
            continue;
        }
        const name = expectedName(statement.name.text, expected);
        if(name !== undefined) {
            out.push({ name, node: statement as BundleFunction });
        }
    }
    return out;
}

/** Does `fn`'s body open with the `"use strict"` directive? */
function isStrictFunction(fn: FunctionWithBody): boolean {
    const first = ts.isBlock(fn.body) ? fn.body.statements[0] : undefined;
    return first !== undefined && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === 'use strict';
}

/** What {@link assertBundleClosed} checks for one injected function. */
export interface InjectedExpectation {
    /** The globals its transformed source used; `undefined` checks against {@link ALLOWED_INJECTED_GLOBALS} only. */
    globals: readonly string[] | undefined
    /** Must its body open with `"use strict";` ({@link markInjectedStrict})? */
    strict:  boolean
}

/**
 * Fail if an injected function in a built bundle refers to a binding of the
 * bundle's module scope, to a global outside {@link ALLOWED_INJECTED_GLOBALS}
 * or (when `expected` lists them) one its transformed source did not use, or
 * is not strict when it should be. Returns the injected functions found.
 */
export function assertBundleClosed(bundle: string, bundleName: string, expected: ReadonlyMap<string, InjectedExpectation>): Set<string> {
    const sourceFile = parseTs(bundleName, bundle, ts.ScriptKind.JS);
    const moduleNames = new Set<string>();
    for(const statements of bundleScopes(sourceFile)) {
        declareLexical(statements, moduleNames);
        for(const statement of statements) {
            declareVars(statement, moduleNames);
        }
    }
    const found = new Set<string>();
    for(const { name, node } of bundleFunctions(sourceFile, expected)) {
        found.add(name);
        const free = sorted(freeNamesOfFunction(node));
        const expectation = expected.get(name);
        const globals = expectation?.globals;
        const leaked = free.filter(n => moduleNames.has(n) || (globals !== undefined && !globals.includes(n)));
        if(leaked.length > 0) {
            throw new InjectedHelperError(`${bundleName}: injected function ${node.name.text} refers to ${leaked.join(', ')}, which the page world will not have`);
        }
        assertAllowedGlobals(free, `${bundleName}: injected function ${node.name.text}`);
        if(expectation?.strict === true && !isStrictFunction(node)) {
            throw new InjectedHelperError(`${bundleName}: injected function ${node.name.text} does not open with "use strict"`);
        }
    }
    return found;
}

/**
 * `bundle` with `"use strict";` opening the body of each injected function
 * in `names` (bar the bundler's rename suffix) that does not have it yet. Bun
 * drops directives from module code, so the build adds this to the bundles
 * it ships: a serialized function runs as a script in the page, and without
 * the directive would run in sloppy mode, unlike in the tests.
 */
export function markInjectedStrict(bundle: string, bundleName: string, names: ReadonlySet<string>): string {
    const sourceFile = parseTs(bundleName, bundle, ts.ScriptKind.JS);
    const edits = bundleFunctions(sourceFile, names)
        .filter(({ node }) => !isStrictFunction(node))
        .map(({ node }) => ({ pos: node.body.getStart(sourceFile) + 1, text: ' "use strict";' }));
    return applyEdits(bundle, edits);
}

// ─── Bun plugin ─────────────────────────────────────────────────────────────

/**
 * Bun plugin running the transform on every injected file it loads. The
 * build registers it with `Bun.build`; `tests/setup.ts` registers it with
 * `Bun.plugin` for the test runner. `registry`, when given, collects every
 * injected function loaded (for {@link assertBundleClosed}).
 */
export function injectedHelpersPlugin(registry?: Map<string, InjectedFunctionInfo>): Bun.BunPlugin {
    return {
        name:  'csc-inline-injected-helpers',
        setup: (build) => {
            build.onLoad({ filter: INJECTED_FILE_FILTER }, (args) => {
                const result = inlineInjectedHelpers(readFileSync(args.path, 'utf8'), args.path);
                for(const info of result.injected) {
                    const known = registry?.get(info.name);
                    if(known !== undefined && known.file !== info.file) {
                        throw new InjectedHelperError(`injected function ${info.name} is declared in both ${known.file} and ${info.file}`);
                    }
                    registry?.set(info.name, info);
                }
                return { contents: result.code, loader: 'ts' };
            });
        },
    };
}
