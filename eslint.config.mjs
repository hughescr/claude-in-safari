// eslint-disable-next-line import-x/no-extraneous-dependencies -- dev-only config file uses devDependencies
import config from '@hughescr/eslint-config-default';
// eslint-disable-next-line import-x/no-extraneous-dependencies -- dev-only config file uses devDependencies
import moduleBoundariesPlugin from '@hughescr/eslint-plugin-module-boundaries';
// eslint-disable-next-line import-x/no-extraneous-dependencies -- dev-only config file uses devDependencies
import testHygienePlugin from '@hughescr/eslint-plugin-test-hygiene';
// eslint-disable-next-line import-x/no-extraneous-dependencies -- dev-only config file uses devDependencies
import jestPlugin from 'eslint-plugin-jest';
import { boundariesConfig, boundaryElements } from './eslint-boundaries.config.mjs';

/**
 * ESLint Configuration with Architectural Boundaries
 *
 * Boundary Philosophy:
 * - Enforce clean separation of concerns across the codebase
 * - Prevent circular dependencies and tight coupling
 * - Make architectural violations visible during development
 * - Rules represent the IDEAL architecture; violations are tracked with eslint-disable comments
 *   rather than weakening the rules to allow current coupling
 *
 * Module Hierarchy (from independent to dependent):
 * 1. shared      - Shared protocol/types
 * 2. utils       - Pure utilities, no domain knowledge
 * 3. errors      - Error types, minimal dependencies
 * 4. config      - Configuration loading, minimal dependencies
 * 5. ext-*       - Extension subsystems (bridge, tabs, dom, input, capture, shims)
 * 6. ext-content - Content-script orchestration
 * 7. ext-bg      - Background service worker
 * 8. app         - Composition root, wires everything together
 */
const eslintConfig = [
    ...config,
    {
        ignores: [
            'scratch/',
            'running/',

            'dist/',
            'node_modules/',

            '.stryker-tmp/',
            'reports/',

            '.serena/',

            '.claude/',

            // P7 build outputs: bundled JS lives here and shouldn't be linted —
            // it's machine-generated and the source it's built from is already
            // covered. Keep the .gitkeep so the directory survives `git clean`.
            'app/Extension/Resources/*.js',
            'app/Extension/Resources/*.json',
            // Static extension assets: plain JS files that ship verbatim into
            // the extension bundle (e.g. popup.js). They are not TypeScript
            // sources; linting them produces false positives (no-console, etc.).
            'src/extension/assets/**/*.js',
            // Codegen output: page-world-fn.ts is built by tools/build-extension.ts
            // wrapping bundled page-world JS verbatim. It carries // @ts-nocheck and
            // a blanket eslint-disable; lint the source it derives from, not this.
            'src/extension/background/_generated/**',
            // Xcode build products and derived data — machine-generated, not source
            'app/build/',
            'app/.derivedData/**',
            'app/.test-results/**',
        ]
    },
    {
        rules: {
            'n/no-missing-import':     'off',
            'n/no-unpublished-import': 'off',
        }
    },
    boundariesConfig,
    {
        files:           ['src/**/*.ts', 'src/**/*.tsx'],
        languageOptions: {
            parserOptions: {
                projectService:  false,
                project:         './tsconfig.src.json',
                tsconfigRootDir: import.meta.dirname,
            },
        },
        plugins: {
            '@hughescr/module-boundaries': moduleBoundariesPlugin,
        },
        rules: {
            '@hughescr/module-boundaries/no-cross-module-internal':       ['error', { modules: boundaryElements }],
            '@hughescr/module-boundaries/no-internal-in-barrel':          'error',
            '@hughescr/module-boundaries/no-star-export-from-non-barrel': 'error',

            // Prefer ?? over || when the left-hand side could be null/undefined
            // (|| swallows 0, '', false which are legitimate values).
            // Exception: use eslint-disable when '' should map to undefined (e.g. name || undefined).
            '@typescript-eslint/prefer-nullish-coalescing': 'error',

            // Bans throwing non-Error values (strings, numbers, plain objects).
            // throw new Error('...') is still allowed by this rule — requiring a typed error
            // specifically is a stricter convention enforced by code review, not lint.
            // Tests are exempt (see base config test overrides which keep this off for test files).
            '@typescript-eslint/only-throw-error': 'error',

            // Ban empty catch blocks in production code — every caught error must be logged
            // or explicitly re-thrown. Add eslint-disable-next-line with a reason when a
            // truly comment-only catch is legitimately intentional (e.g. best-effort shutdown).
            'no-empty': ['error', { allowEmptyCatch: false }],

            // Ban `.catch(() => undefined)` — silent promise error swallowing.
            // Use `.catch((err) => { logger.warn({ err }, '...'); })` instead.
            'no-restricted-syntax': [
                'error',
                {
                    selector: "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression > Identifier.body[name='undefined']",
                    message:  "Silent .catch(() => undefined) swallows errors. Use .catch((err) => { logger.warn({ err }, '...'); }) instead.",
                },
            ],
        }
    },
    {
        // ── Test-scope rule overrides ────────────────────────────────────────
        // These rules are intentionally relaxed for test files only.
        files: ['tests/**/*.ts'],
        rules: {
            // bun-types declares async .rejects matchers as void but they return
            // a promise that MUST be awaited; the rule's fix would drop the await
            // and silently break assertions. Turn off for tests to avoid false positives.
            '@typescript-eslint/no-confusing-void-expression': 'off',

            // Sequential awaits inside test loops are deliberate — they sequence
            // deterministic steps in fake-timer driven tests. Not a real perf concern.
            'no-await-in-loop': 'off',

            // Bun test runner has no Node fs-sync concern; `n/no-sync` false-positives
            // on any test helper whose name happens to end in 'Sync' (e.g. `expectSync`,
            // which asserts a result is synchronous — not an fs sync call).
            'n/no-sync': 'off',
        },
    },
    {
        files:   ['tests/**/*.ts'],
        plugins: {
            jest:                     jestPlugin,
            '@hughescr/test-hygiene': testHygienePlugin,
        },
        settings: {
            jest: {
                // Tell eslint-plugin-jest that bun:test is the test framework import source.
                // Without this, the plugin defaults to '@jest/globals' and silently ignores
                // all `it`/`test` calls imported from 'bun:test', making rules like
                // jest/expect-expect, jest/no-focused-tests etc. inert.
                globalPackage: 'bun:test',
            },
        },
        rules: {
            // Bun's expect().rejects is thenable at runtime but types don't declare PromiseLike
            '@typescript-eslint/await-thenable': 'off',
            // bun:* is a builtin under Bun but classified as external under Node; force it to builtin
            'import-x/order':                    ['warn', {
                groups:                        ['builtin', 'external', 'internal', 'parent', 'sibling', 'index'],
                pathGroups:                    [{ pattern: 'bun:*', group: 'builtin' }],
                pathGroupsExcludedImportTypes: [],
                'newlines-between':            'never',
                alphabetize:                   { order: 'asc', caseInsensitive: true },
            }],

            // ── Phase 1: ban real-timer primitives in tests ──────────────────────────
            // Real timers make tests slow (each macrotask ≥1ms). Use jest.useFakeTimers()
            // and jest.advanceTimersByTime() instead.
            'no-restricted-syntax': [
                'error',
                {
                    selector: "CallExpression[callee.name='setTimeout']",
                    message:  "Don't use real setTimeout in tests — use jest.useFakeTimers() + jest.advanceTimersByTime().",
                },
                {
                    selector: "CallExpression[callee.name='setInterval']",
                    message:  "Don't use real setInterval in tests — use jest.useFakeTimers() + jest.advanceTimersByTime().",
                },
                {
                    selector: "CallExpression[callee.name='setImmediate']",
                    message:  "Don't use real setImmediate in tests — use await Promise.resolve() for microtask flushing.",
                },
                {
                    selector: "CallExpression[callee.name='queueMicrotask']",
                    message:  "Don't use queueMicrotask in tests — use await Promise.resolve() for microtask flushing.",
                },
                {
                    selector: "MemberExpression[object.name='process'][property.name='nextTick']",
                    message:  "Don't use process.nextTick in tests — use await Promise.resolve() for microtask flushing.",
                },
                {
                    // Catches new Promise(r => setTimeout(r, N)) — the microtask-flush anti-pattern
                    selector: "NewExpression[callee.name='Promise'] CallExpression[callee.name='setTimeout']",
                    message:  "Don't wrap setTimeout in a Promise in tests — use await Promise.resolve() for microtask flushing or jest.useFakeTimers() + jest.advanceTimersByTime() for real delays.",
                },
                {
                    // Dynamic await import() inside test bodies — expensive (~50ms) per invocation
                    selector: 'AwaitExpression > ImportExpression',
                    message:  "Don't use dynamic await import() in tests — use static imports at file scope and spyOn() to override module exports.",
                },
            ],

            // ── Phase 2: eslint-plugin-jest rules ────────────────────────────────────
            'jest/prefer-hooks-on-top':   'error',
            'jest/prefer-hooks-in-order': 'error',
            'jest/no-duplicate-hooks':    'error',
            'jest/no-standalone-expect':  'error',
            'jest/expect-expect':         ['error', {
                assertFunctionNames: [
                    'expect',
                ],
            }],
            'jest/no-focused-tests':       'error',
            'jest/no-disabled-tests':      'error',
            'jest/no-commented-out-tests': 'error',
            'jest/no-done-callback':       'error',
            'jest/prefer-spy-on':          'warn',
            'jest/prefer-jest-mocked':     'warn',

            // ── Phase 3: custom hygiene rules ────────────────────────────────────────
            '@hughescr/test-hygiene/no-mock-module-in-test-body': 'error',
            '@hughescr/test-hygiene/require-fake-timers-cleanup': 'error',
            '@hughescr/test-hygiene/require-mock-cleanup':        'error',
        },
    },
    {
        // ── E2E harness overrides ────────────────────────────────────────────
        // The e2e/ suite is a MANUAL, opt-in regression harness that drives the
        // installed .app over the shim path into REAL Safari. It is excluded
        // from `bun test` and CI by the root bunfig's `root = "./tests"`. A few
        // rules tuned for the production extension are genuinely wrong here:
        //
        //  - It imports the @modelcontextprotocol/sdk DEV dependency (it is a
        //    test tool, not shipped in the extension), so devDependencies are
        //    allowed across the whole e2e tree, not just *.test.* files.
        //  - The TTY safety gate reads /dev/tty with sync fs (the only robust
        //    way to confirm before driving real input), so `n/no-sync` is off.
        //  - The preload's signal/exit handlers MUST `process.exit()` to reap
        //    the spawned binary, so the process-exit bans are off.
        //  - `pollUntil` deliberately awaits sequentially in a bounded loop
        //    (each poll depends on the previous attempt's outcome), so
        //    `no-await-in-loop` is off.
        //  - The single-process preload mutates module-locals across awaits by
        //    design (it owns the whole lifecycle), so `require-atomic-updates`
        //    is off.
        files: ['e2e/**/*.ts'],
        rules: {
            'import-x/no-extraneous-dependencies': ['error', {
                devDependencies: true,
            }],
            'n/no-sync':               'off',
            'n/no-process-exit':       'off',
            'unicorn/no-process-exit': 'off',
            'no-await-in-loop':        'off',
            'require-atomic-updates':  'off',
        },
    },
    {
        // ── App Store Connect metadata-as-code tooling ───────────────────────
        // `appstore/` is the typed source-of-truth for ASC listing metadata and
        // `scripts/asc-sync.mjs` is the dev-only CLI that pushes/pulls it via the
        // ASC REST API (@expo/apple-utils). Neither ships in the extension bundle
        // or the .app; both are build/maintenance tooling. Several rules tuned for
        // the production extension are genuinely wrong here:
        //
        //  - @expo/apple-utils is a devDependency (release tooling, not shipped),
        //    so devDependencies are allowed in this tree.
        //  - The CLI prints human-readable progress/diff output, so `no-console`
        //    is off.
        //  - Credential validation MUST `process.exit()` on missing env / over-limit
        //    metadata before any network write, so the process-exit bans are off.
        //  - It reads .env.local and the .p8 synchronously at startup (one-shot
        //    CLI, no event loop to block), so `n/no-sync` is off.
        //  - The per-locale sync awaits sequentially in bounded loops (each ASC
        //    call depends on the prior resource state and Apple rate-limits), so
        //    `no-await-in-loop` is off.
        //  - `__dir` mirrors Node's `__dirname` convention, so the no-underscore-
        //    dangle and id-match concerns don't apply.
        files: ['appstore/**/*.ts', 'scripts/asc-sync.mjs'],
        rules: {
            'import-x/no-extraneous-dependencies': ['error', {
                devDependencies: true,
            }],
            'no-console':              'off',
            'n/no-sync':               'off',
            'n/no-process-exit':       'off',
            'unicorn/no-process-exit': 'off',
            'no-await-in-loop':        'off',
        },
    },
    {
        // The e2e tool-test files use the bun:test runner like the unit tests,
        // so they get the same jest-plugin + hygiene rule surface (so the
        // downstream per-tool agents are held to the same standard).
        files:   ['e2e/**/*.e2e.test.ts'],
        plugins: {
            jest:                     jestPlugin,
            '@hughescr/test-hygiene': testHygienePlugin,
        },
        settings: {
            jest: {
                globalPackage: 'bun:test',
            },
        },
        rules: {
            '@typescript-eslint/no-confusing-void-expression': 'off',
            '@typescript-eslint/await-thenable':               'off',
            // The per-tool suites register through the harness wrappers
            // `gatedDescribe` / `gatedIt` (they branch describe.skip vs describe
            // and short-circuit when preflight skipped). Teach the jest plugin
            // and sonarjs that these ARE test blocks so `expect` inside a
            // `gatedIt` body is recognised and the files aren't seen as empty.
            'jest/no-standalone-expect':                       ['error', { additionalTestBlockFunctions: ['gatedIt'] }],
            'jest/no-focused-tests':                           'error',
            'jest/no-disabled-tests':                          'error',
            'jest/expect-expect':                              ['error', { assertFunctionNames: ['expect', 'expectOk', 'expectToolError'] }],
            // sonarjs can't see test blocks behind the gatedDescribe/gatedIt
            // wrappers, so it false-flags these files as empty.
            'sonarjs/no-empty-test-file':                      'off',
        },
    }
];

export default eslintConfig;
