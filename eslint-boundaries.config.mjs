// eslint-disable-next-line import-x/no-extraneous-dependencies -- dev-only config file uses devDependencies
import boundariesPlugin from 'eslint-plugin-boundaries';

/**
 * Architectural Boundary Configuration
 *
 * Module Hierarchy (from independent to dependent):
 * 1. shared      - Shared protocol/types, depends only on errors
 * 2. utils       - Pure utilities, no domain knowledge
 * 3. errors      - Error types, may depend on utils
 * 4. config      - Configuration loading
 * 5. ext-bridge  - Extension <-> native messaging bridge
 *    ext-tabs    - Tab management
 *    ext-dom     - DOM manipulation primitives
 *    ext-input   - Input synthesis primitives
 *    ext-capture - Screenshot/GIF capture/computer
 *    ext-shims   - Console/network shim primitives
 *    ext-drains  - Console/network drain handlers
 *    ext-batch   - browser_batch handler (depends on lookup adapter only)
 *    ext-stubs   - NotSupportedError-throwing stubs (file_upload, switch_browser, ...)
 * 6. ext-content - Content-script orchestration
 * 7. ext-bg      - Background service worker (composition for the extension)
 * 8. app         - Build-time composition root (src/extension/manifest.ts).
 *                  The runtime composition lives in the ext-bg and ext-content
 *                  entry points (background/index.ts, content/index.ts,
 *                  shims/page-world/index.ts). There is no top-level umbrella
 *                  entry under src/.
 */

export const boundaryElements = [
    { type: 'shared',      pattern: 'src/shared/**' },
    { type: 'utils',       pattern: 'src/utils/**' },
    { type: 'errors',      pattern: 'src/errors/**' },
    { type: 'config',      pattern: 'src/config/**' },
    { type: 'ext-bridge',  pattern: 'src/extension/bridge/**' },
    { type: 'ext-tabs',    pattern: 'src/extension/tabs/**' },
    { type: 'ext-dom',     pattern: 'src/extension/dom/**' },
    { type: 'ext-input',   pattern: 'src/extension/input/**' },
    { type: 'ext-capture', pattern: 'src/extension/capture/**' },
    { type: 'ext-shims',   pattern: 'src/extension/shims/**' },
    { type: 'ext-drains',  pattern: 'src/extension/drains/**' },
    { type: 'ext-batch',   pattern: 'src/extension/batch/**' },
    { type: 'ext-stubs',   pattern: 'src/extension/stubs/**' },
    { type: 'ext-content', pattern: 'src/extension/content/**' },
    { type: 'ext-bg',      pattern: 'src/extension/background/**' },
    { type: 'app',         pattern: ['src/extension/manifest.ts'] },
];

export const boundariesConfig = {
    files:   ['src/**/*.ts', 'src/**/*.tsx'],
    plugins: {
        boundaries: boundariesPlugin
    },
    settings: {
        'import/resolver': {
            typescript: {
                alwaysTryTypes: true,
                project:        './tsconfig.json'
            }
        },
        'boundaries/elements': boundaryElements,
        'boundaries/ignore':   [
            'src/**/*.test.ts',
            'src/**/*.spec.ts'
        ]
    },
    rules: {
        'boundaries/dependencies': ['error', {
            'default': 'disallow',
            rules:     [
                { from: { type: 'shared' },      allow: { to: { type: ['errors'] } } },
                { from: { type: 'utils' },       allow: { to: { type: ['errors'] } } },
                { from: { type: 'errors' },      allow: { to: { type: ['utils'] } } },
                { from: { type: 'config' },      allow: { to: { type: ['utils', 'errors'] } } },
                { from: { type: 'ext-bridge' },  allow: { to: { type: ['shared', 'errors', 'utils'] } } },
                { from: { type: 'ext-tabs' },    allow: { to: { type: ['shared', 'errors', 'utils'] } } },
                { from: { type: 'ext-dom' },     allow: { to: { type: ['shared', 'errors', 'utils'] } } },
                { from: { type: 'ext-input' },   allow: { to: { type: ['shared', 'errors', 'utils'] } } },
                { from: { type: 'ext-capture' }, allow: { to: { type: ['shared', 'errors', 'utils'] } } },
                { from: { type: 'ext-shims' },   allow: { to: { type: ['shared', 'utils'] } } },
                { from: { type: 'ext-drains' },  allow: { to: { type: ['shared', 'errors', 'utils'] } } },
                { from: { type: 'ext-batch' },   allow: { to: { type: ['shared', 'errors', 'utils'] } } },
                { from: { type: 'ext-stubs' },   allow: { to: { type: ['shared', 'errors', 'utils'] } } },
                { from: { type: 'ext-content' }, allow: { to: { type: ['ext-shims', 'ext-dom', 'ext-input', 'shared', 'utils'] } } },
                { from: { type: 'ext-bg' },      allow: { to: { type: ['ext-bridge', 'ext-tabs', 'ext-dom', 'ext-input', 'ext-capture', 'ext-shims', 'ext-drains', 'ext-batch', 'ext-stubs', 'ext-content', 'shared', 'errors', 'utils', 'config'] } } },
                { from: { type: 'app' },         allow: { to: { type: ['shared', 'utils', 'errors', 'config', 'ext-bridge', 'ext-tabs', 'ext-dom', 'ext-input', 'ext-capture', 'ext-shims', 'ext-drains', 'ext-batch', 'ext-stubs', 'ext-content', 'ext-bg'] } } },
                // Entry-point enforcement: only `index.ts` files are public
                {
                    disallow: {
                        to: {
                            type:         ['shared', 'utils', 'errors', 'config', 'ext-bridge', 'ext-tabs', 'ext-dom', 'ext-input', 'ext-capture', 'ext-shims', 'ext-drains', 'ext-batch', 'ext-stubs', 'ext-content', 'ext-bg', 'app'],
                            internalPath: '!index.ts'
                        }
                    }
                },
            ]
        }],
    }
};
