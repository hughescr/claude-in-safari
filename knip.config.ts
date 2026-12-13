import type { KnipConfig } from 'knip';

const config: KnipConfig = {
    $schema: 'https://unpkg.com/knip@6/schema.json',
    // Composition roots live under `src/extension/` — the extension has
    // separate background, content, and page-world entry points and no
    // top-level umbrella entry.
    entry:   [
        'src/extension/background/index.ts',
        'src/extension/content/index.ts',
        // The manifest is consumed at build time by tools/build-manifest.ts.
        // Mark as soft so knip tolerates the indirection.
        'src/extension/manifest.ts!',
        // P5 page-world entry: bundled separately by P7 and injected as a
        // <script> tag from the content script.
        'src/extension/shims/page-world/index.ts',
        // The gif_creator encoder's Worker, bundled on its own as gif-worker.js.
        'src/extension/capture/gif-worker.ts',
        // The gif_creator recording's capture pacer, bundled on its own as tick-worker.js.
        'src/extension/capture/tick-worker.ts',
        '*.config.mjs',
        'tools/**/*.ts!',
        'tests/**/*.test.ts',
        'tests/helpers/**/*.ts',
    ],
    project: [
        'src/**/*.ts',
        'tools/**/*.ts!',
    ],
    // The `validate:swift-fixtures` script shells out to `swift` and `swiftc`
    // (Apple's Swift toolchain), which are provided by Xcode/CommandLineTools,
    // not npm. Tell knip not to flag them as missing binaries.
    // The `test:scripts` script runs `shellcheck` (Homebrew), not an npm
    // package, for the same reason.
    ignoreBinaries: [
        'swift',
        'swiftc',
        'shellcheck',
    ],
    ignoreDependencies: [
        // Required by ESLint config plugins via peer relationships
        'eslint-plugin-package-json',
        // Consumed ONLY by the manual e2e suite (`e2e/harness/mcp-client.ts`),
        // which is intentionally outside knip's `project` scope (src/** + tools/**)
        // because it is opt-in, never in `bun test`/CI. Ignore so the dead-code
        // gate does not flag it as an unused devDependency.
        '@modelcontextprotocol/sdk',
        // P1 scaffolding: dependencies are added now and consumed in later phases
        // (P3 onward). knip would otherwise flag them as unused on the empty src/.
        '@types/lodash-es',
        '@types/webextension-polyfill',
        'lodash-es',
        'picomatch',
        'webextension-polyfill',
        // The TypeScript language server the editor tooling runs
        // (`node_modules/.bin/tsrs --lsp --stdio`). Nothing in the project calls
        // it, so knip would flag it as an unused devDependency.
        'tsrs',
    ],
    bun: true,
};

export default config;
