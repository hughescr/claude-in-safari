/* eslint-disable no-console -- CLI build tool whose purpose is to report progress to stdout */
/**
 * Build step: bundle the TypeScript extension sources under `src/extension/`
 * into the Safari Web Extension layout under `app/Extension/Resources/`.
 *
 * Six entry points:
 *   - `src/extension/background/index.ts`      → `background.js` (persistent background page, IIFE)
 *   - `src/extension/content/index.ts`         → `content.js`    (content script, ESM)
 *   - `src/extension/shims/page-world/index.ts` → `page-world.js` (page-main-world IIFE)
 *   - `src/extension/shims/regex-worker/index.ts` → `regex-worker.js` (dedicated Worker, IIFE)
 *   - `src/extension/capture/gif-worker.ts`    → `gif-worker.js` (dedicated Worker, IIFE)
 *   - `src/extension/capture/tick-worker.ts`   → `tick-worker.js` (dedicated Worker, IIFE)
 *
 * `gif-worker.js` embeds the WebAssembly module built from `wasm/gif-encoder/`
 * (judgment call #4).
 *
 * ## Judgment calls
 *
 * 1. **`webextension-polyfill` is bundled in-tree, not vendored separately.**
 *    The polyfill is a UMD module that installs `globalThis.browser` as a side
 *    effect of evaluation. We import it (as a bare side-effect import injected
 *    by the build via a wrapper entry) into the background and content bundles,
 *    so the resulting files are self-contained. We deliberately do NOT include
 *    it in `page-world.js` because that bundle runs in the page's main world,
 *    where `chrome.runtime` is unavailable and the polyfill's init code throws.
 *
 *    A separate `webextension-polyfill.js` file would mean an extra `<script>`
 *    load and another moving piece in the manifest; bundling keeps the runtime
 *    surface flat. The cost (a few extra KB per bundle) is negligible.
 *
 * 2. **`background.js` is IIFE; `content.js` is ESM.** The manifest uses
 *    `background.scripts` (persistent background page) rather than
 *    `background.service_worker`, because Safari 26's MV3 SW is broken
 *    (FB20518740 / FB20897011). Classic background-page scripts cannot be ESM
 *    modules, so `background.js` is emitted as IIFE. Content scripts run as
 *    ESM on Safari 16+, so `content.js` stays ESM. The page-world bundle is
 *    also IIFE so it can be inlined inside a `<script>textContent</script>` tag.
 *
 * 3. **`__PAGE_WORLD_BUNDLE__` substitution.** P5 designed the shims module
 *    to read a build-time global containing the bundled page-world source as a
 *    string. We resolve that here:
 *      a. Bundle `page-world.js` first.
 *      b. Read the bundled source from disk.
 *      c. Pass it via Bun.build's `define` option as a string-literal
 *         replacement when bundling `content.js`.
 *    The shims fallback path (loading via `runtime.getURL('page-world.js')`)
 *    still works because we also write `page-world.js` to disk and the
 *    manifest declares it as a `web_accessible_resource`.
 *
 * 4. **The GIF encoder (gif_creator export) is Rust compiled to WebAssembly,
 *    embedded in its worker.** `tools/build-wasm.ts` builds the crate in
 *    `wasm/gif-encoder/` with cargo (a no-op when nothing changed). The
 *    worker that runs it, `src/extension/capture/gif-worker.ts`, is bundled
 *    on its own as `gif-worker.js` (IIFE, a classic dedicated Worker), with
 *    the module's bytes as a base64 string literal: the build writes a module
 *    exporting them under `node_modules/.cache/` and swaps it in for the
 *    tracked stub `capture/gif-wasm-bytes.ts` (the same swap the page-world
 *    bootstrap gets: nothing generated is written into `src/`), and fails if
 *    the bytes are not in the bundle. No
 *    `.wasm` file ships. The background page resolves `gif-worker.js` with
 *    `runtime.getURL`, so it is a `web_accessible_resource`, and the
 *    manifest's extension-page CSP adds `'wasm-unsafe-eval'` so the worker may
 *    compile the module (`manifest.ts`).
 *
 * 5. **Injected functions get their helpers pasted in.** Every bundle loads
 *    `src/extension/**\/injected-*.ts` through the inline-injected-helpers
 *    plugin (`tools/inline-injected-helpers.ts`, the same transform the test
 *    preload runs). {@link markInjectedFunctionsStrict} opens each injected
 *    function in the emitted bundles with `"use strict";` (Bun drops the
 *    directive from module code; the page would otherwise run it sloppy),
 *    and {@link assertInjectedFunctionsClosed} then checks each one: the
 *    build fails if one refers to the bundle's module scope, uses a global
 *    outside the allowlist, or is not strict.
 */

import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { PAGE_WORLD_FN_STUB_SENTINEL } from '../src/extension/background/page-world-fn';
import { buildGifEncoderWasm } from './build-wasm';
import {
    type InjectedExpectation,
    type InjectedFunctionInfo,
    InjectedHelperError,
    assertBundleClosed,
    injectedHelpersPlugin,
    markInjectedStrict
} from './inline-injected-helpers';

interface BuiltArtifact {
    /** Absolute path written. */
    path:  string
    /** Byte size of the artefact on disk. */
    bytes: number
}

interface BuildSummary {
    artifacts:  readonly BuiltArtifact[]
    totalBytes: number
}

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const SRC_EXT = path.resolve(REPO_ROOT, 'src/extension');
const OUT_DIR = path.resolve(REPO_ROOT, 'app/Extension/Resources');

const PAGE_WORLD_ENTRY = path.resolve(SRC_EXT, 'shims/page-world/index.ts');
const BACKGROUND_ENTRY_REAL = path.resolve(SRC_EXT, 'background/index.ts');
const CONTENT_ENTRY_REAL = path.resolve(SRC_EXT, 'content/index.ts');

/**
 * Dedicated Web Worker that runs the `read_console_messages` regex compile +
 * match off the background page's main thread (ReDoS watchdog — see
 * `src/extension/shims/regex-worker/`). Bundled as a standalone IIFE
 * (`regex-worker.js`) and spawned by the background page via
 * `new Worker(runtime.getURL('regex-worker.js'))`. It is NOT inlined into any
 * other bundle. Like `gif-worker.js` it is listed in the manifest's
 * `web_accessible_resources` (every `runtime.getURL` resource is).
 */
const REGEX_WORKER_ENTRY = path.resolve(SRC_EXT, 'shims/regex-worker/index.ts');

/**
 * Dedicated Web Worker that runs the `gif_creator` export's WebAssembly GIF
 * encoder (`gif-worker.js`; judgment call #4).
 */
const GIF_WORKER_ENTRY = path.resolve(SRC_EXT, 'capture/gif-worker.ts');

/**
 * Dedicated Web Worker that paces a `gif_creator` recording's captures: it
 * posts a tick message every interval (`tick-worker.js`). Standalone, and
 * listed in `web_accessible_resources` like the other Worker scripts.
 */
const TICK_WORKER_ENTRY = path.resolve(SRC_EXT, 'capture/tick-worker.ts');

/** The tracked stub of the module's embedded bytes; the build swaps in {@link GIF_WASM_BYTES_GENERATED} while bundling the worker. */
const GIF_WASM_BYTES_STUB = path.resolve(SRC_EXT, 'capture/gif-wasm-bytes.ts');

/**
 * Generated wrapper TS module. Its `installPageWorldShim` export is passed as
 * `func:` to `chrome.scripting.executeScript({world: 'MAIN'})` in
 * `background/index.ts`. The build step below pastes the entire
 * `page-world.js` IIFE source inside the function body so the runtime's
 * `.toString()` serialisation includes the bundle verbatim — no `files:`
 * load, no `<script src>` fetch, no page-CSP attack surface.
 *
 * It is written under `node_modules/.cache/` (untracked), NOT into `src/`.
 * Bun's output text (identifier renaming, path comments) varies with the Bun
 * version and the working directory; when this file was tracked in the repo,
 * a rebuild with a different Bun rewrote it and `git describe --dirty`
 * stamped the product `-dirty` although nothing had been edited. The tracked
 * stub `src/extension/background/page-world-fn.ts` is what typecheck / lint /
 * unit tests see; {@link pageWorldFnPlugin} swaps in this generated module
 * only while bundling `background.js`.
 */
const PAGE_WORLD_FN_STUB = path.resolve(SRC_EXT, 'background/page-world-fn.ts');

/** Untracked scratch dir for generated wrapper modules (inside the project root so Bun's resolver finds `node_modules`). */
const WRAPPER_DIR = path.resolve(REPO_ROOT, 'node_modules/.cache/csc-build');
const PAGE_WORLD_FN_GENERATED = path.resolve(WRAPPER_DIR, 'page-world-fn.ts');
const GIF_WASM_BYTES_GENERATED = path.resolve(WRAPPER_DIR, 'gif-wasm-bytes.ts');

/**
 * Source directory for static asset files (PNGs, SVGs, etc.) that
 * the manifest references but the bundler does not import. The tree
 * mirrors the layout the manifest expects: e.g. `assets/icons/icon-16.png`
 * lands as `Resources/icons/icon-16.png`. Adding a new asset family
 * (e.g. `assets/sounds/`) is a new top-level subdirectory under here
 * and the copy step below picks it up automatically — no changes to
 * the manifest type or this file required.
 */
const ASSETS_DIR = path.resolve(SRC_EXT, 'assets');

/**
 * Bun.build doesn't expose a "prepend a side-effect import" hook. We wrap the
 * real entry by writing a tiny synthetic file that imports the polyfill first
 * and then re-exports the entry's side effects. This keeps the polyfill out of
 * the source tree (no `import 'webextension-polyfill'` cluttering `index.ts`)
 * while still pulling it into the bundle graph deterministically.
 *
 * Write a polyfill wrapper for a given entry point.
 *
 * The manifest uses `background.scripts` (non-persistent background page).
 * Safari runs `background.js` as a classic non-module script, so top-level
 * `await` is illegal there — we emit IIFE output for that entry. Content
 * scripts (`content.js`) are emitted as ESM, which Safari supports natively.
 * In both cases the polyfill is pulled in via a static `import` statement
 * that Bun inlines deterministically.
 */
async function writePolyfillWrapper(realEntry: string, wrapperPath: string): Promise<void> {
    const importPath = JSON.stringify(realEntry);
    // Static import — Bun inlines this as a synchronous CJS-interop call,
    // producing no top-level await in the bundle output. Required for
    // `background.js` (emitted as IIFE so Safari can run it as a classic
    // non-module script under `background.scripts`). `content.js` is
    // emitted as ESM, but the same static-import wrapper works there too.
    const source = `import 'webextension-polyfill';\nimport ${importPath};\n`;
    await Bun.write(wrapperPath, source);
}

/**
 * Build the GIF encoder module ({@link buildGifEncoderWasm}) and write the
 * module that holds its bytes as base64 ({@link GIF_WASM_BYTES_GENERATED}, the
 * same export as the stub). Returns that base64 text.
 */
async function writeGifWasmBytesModule(): Promise<string> {
    const base64 = Buffer.from(await Bun.file(await buildGifEncoderWasm()).arrayBuffer()).toString('base64');
    await mkdir(WRAPPER_DIR, { recursive: true });
    await Bun.write(GIF_WASM_BYTES_GENERATED, renderGifWasmBytesModule(base64));
    return base64;
}

/** The generated stand-in for `capture/gif-wasm-bytes.ts`: the same export, holding the module's `base64` bytes. */
function renderGifWasmBytesModule(base64: string): string {
    return [
        '/* eslint-disable */',
        '// AUTO-GENERATED by `tools/build-extension.ts`. DO NOT EDIT BY HAND.',
        `export const GIF_ENCODER_WASM_BASE64 = ${JSON.stringify(base64)};`,
        '',
    ].join('\n');
}

async function statBytes(filePath: string): Promise<number> {
    const file = Bun.file(filePath);
    return file.size;
}

async function ensureOutDir(): Promise<void> {
    await mkdir(OUT_DIR, { recursive: true });
}

interface BundleOneArgs {
    entrypoint: string
    outFile:    string
    format:     'esm' | 'iife'
    define?:    Record<string, string>
    plugins?:   Bun.BunPlugin[]
}

/**
 * Recursively copy every regular file under `srcDir` to the matching
 * subpath under `dstDir`, preserving directory structure. Used to ship
 * manifest-referenced assets (PNG icons today, anything tomorrow)
 * that the bundler does not see because they are referenced only by
 * `manifest.json`, not by an `import` in the TS graph.
 *
 * Implementation notes:
 *   - `Bun.file().arrayBuffer()` + `Bun.write` is the simplest
 *     copy primitive that works portably here; `node:fs/promises#copyFile`
 *     would also work but we already use Bun.write everywhere else.
 *   - Symlinks are followed (Bun.file dereferences). The asset tree
 *     is hand-curated and shouldn't contain symlinks; if that changes
 *     we would need to switch to `lstat`-based traversal.
 *   - Nonexistent `srcDir` is a silent no-op so the build step stays
 *     usable on a clean checkout where no assets have been added yet.
 */
async function copyTree(srcDir: string, dstDir: string): Promise<readonly BuiltArtifact[]> {
    const artifacts: BuiltArtifact[] = [];
    let entries: readonly { name: string, isDirectory: () => boolean, isFile: () => boolean }[];
    try {
        entries = await readdir(srcDir, { withFileTypes: true });
    } catch (err) {
        if(err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
            return artifacts;
        }
        throw err;
    }
    await mkdir(dstDir, { recursive: true });
    for(const entry of entries) {
        if(entry.name === '.DS_Store') {
            // Finder's folder metadata is not an asset (it would be packaged into the .appex).
            continue;
        }
        const srcPath = path.resolve(srcDir, entry.name);
        const dstPath = path.resolve(dstDir, entry.name);
        if(entry.isDirectory()) {
            // eslint-disable-next-line no-await-in-loop -- build-time tree copy; sequential ordering is fine, perf-irrelevant
            const sub = await copyTree(srcPath, dstPath);
            artifacts.push(...sub);
        } else if(entry.isFile()) {
            // eslint-disable-next-line no-await-in-loop -- build-time file copy; sequential is intentional
            const data = await Bun.file(srcPath).arrayBuffer();
            // eslint-disable-next-line no-await-in-loop -- build-time file write; must follow read above
            await Bun.write(dstPath, data);
            artifacts.push({ path: dstPath, bytes: data.byteLength });
        }
    }
    return artifacts;
}

/**
 * Render the auto-generated `installPageWorldShim` wrapper TS source. The
 * body contains the entire `page-world.js` IIFE pasted verbatim — when the
 * background bundle calls `chrome.scripting.executeScript({func: installPageWorldShim})`,
 * the runtime serialises the function via `.toString()` and the bundle source
 * goes along for the ride.
 *
 * The page-world bundle is shaped `(() => { ... })();` (Bun IIFE format).
 * Pasting that inside another function body keeps it self-contained — the
 * inner IIFE has no free variables and runs exactly once per call.
 *
 * Banner notes:
 *   - `/* eslint-disable *‍/` because the pasted source may not satisfy
 *     project lint rules (no-var, prefer-const, etc.); the upstream
 *     production code is what runs in the tab, not this wrapper.
 *   - `// @ts-nocheck` because the pasted source is bundler-emitted JS and
 *     may not satisfy `strict` TypeScript (implicit any, etc.).
 *   - `/* AUTO-GENERATED ... *‍/` warning at the top so a hand-editor
 *     understands the file is overwritten.
 */
function renderPageWorldFnModule(pageWorldSource: string): string {
    return [
        '/* eslint-disable */',
        '// @ts-nocheck',
        '/**',
        ' * AUTO-GENERATED by `tools/build-extension.ts`. DO NOT EDIT BY HAND.',
        ' *',
        ' * The body of `installPageWorldShim` contains the entire bundled',
        ' * `page-world.js` IIFE verbatim. The background bundle passes this',
        ' * function as `func:` to `chrome.scripting.executeScript`; the runtime',
        ' * calls `.toString()` on the function and ships the source string to',
        ' * the renderer, which re-parses it in MAIN world with extension',
        ' * authority — bypassing page CSP.',
        ' *',
        ' * Re-execution is safe: the page-world bundle guards each shim install',
        ' * with a `Symbol.for(...)` marker. Second-call short-circuits.',
        ' */',
        'export function installPageWorldShim(): void {',
        pageWorldSource.trimEnd(),
        '}',
        '',
    ].join('\n');
}

/**
 * Bun plugin that redirects an import of a tracked stub module to a generated
 * module of the same exports, so the shipped bundle carries the generated one
 * while the source tree stays untouched. Matches the resolved import
 * specifier (`<module name>` under any directory) and only redirects when it
 * lands on `stub`.
 */
function stubSwapPlugin(name: string, moduleName: string, stub: string, generated: string): Bun.BunPlugin {
    const filter = new RegExp(`(^|/)${moduleName}$`);
    return {
        name,
        setup: (build) => {
            build.onResolve({ filter }, (args) => {
                const resolved = path.resolve(args.resolveDir, args.path);
                return `${resolved}.ts` === stub ? { path: generated } : undefined;
            });
        },
    };
}

/**
 * The page-world bootstrap swap: the background bundle's import of the
 * tracked stub (`background/page-world-fn.ts`) goes to the generated wrapper
 * module, so the shipped `background.js` carries the real page-world
 * bootstrap.
 */
function pageWorldFnPlugin(): Bun.BunPlugin {
    return stubSwapPlugin('csc-page-world-fn', 'page-world-fn', PAGE_WORLD_FN_STUB, PAGE_WORLD_FN_GENERATED);
}

/**
 * The GIF module swap: the worker bundle's import of the tracked stub
 * (`capture/gif-wasm-bytes.ts`) goes to the generated module holding the
 * encoder module's bytes.
 */
function gifWasmBytesPlugin(): Bun.BunPlugin {
    return stubSwapPlugin('csc-gif-wasm-bytes', 'gif-wasm-bytes', GIF_WASM_BYTES_STUB, GIF_WASM_BYTES_GENERATED);
}

/**
 * Fail the build unless the encoder module's bytes (`base64`) are in the
 * worker bundle: a worker that kept the stub would answer every export with
 * "the module is not in this build" on device.
 */
async function assertGifWasmEmbedded(workerPath: string, base64: string): Promise<void> {
    const source = await Bun.file(workerPath).text();
    if(!source.includes(JSON.stringify(base64))) {
        throw new Error(
            `${workerPath} does not contain the GIF encoder module; `
            + 'the gifWasmBytesPlugin redirect did not apply'
        );
    }
}

/**
 * Fail the build if the tracked stub leaked into `background.js` — that would
 * ship an extension whose page-world bootstrap throws instead of installing
 * the shim (silently losing console/network capture on strict-CSP sites).
 */
async function assertStubReplaced(backgroundPath: string): Promise<void> {
    const source = await Bun.file(backgroundPath).text();
    if(source.includes(PAGE_WORLD_FN_STUB_SENTINEL)) {
        throw new Error(
            `${backgroundPath} still contains the page-world stub (${PAGE_WORLD_FN_STUB_SENTINEL}); `
            + 'the pageWorldFnPlugin redirect did not apply'
        );
    }
}

/**
 * Fail the build unless every injected function (`src/extension/**\/injected-*.ts`,
 * recorded in `registry` by the inline-injected-helpers plugin) and the
 * page-world bootstrap `installPageWorldShim` is self-contained in the bundles
 * that ship it: no reference to a binding of the bundle's module scope (the
 * bundler may have renamed one), and no global the transformed source did
 * not use. See `tools/inline-injected-helpers.ts`.
 */
async function assertInjectedFunctionsClosed(
    bundles: readonly BuiltArtifact[],
    registry: ReadonlyMap<string, InjectedFunctionInfo>
): Promise<void> {
    // The page-world bootstrap is generated, not transformed: it is checked
    // against the global allowlist only, and is not made strict.
    const expected = new Map<string, InjectedExpectation>([['installPageWorldShim', { globals: undefined, strict: false }]]);
    for(const [name, info] of registry) {
        expected.set(name, { globals: info.globals, strict: true });
    }
    const found = new Set<string>();
    for(const bundle of bundles) {
        // eslint-disable-next-line no-await-in-loop -- build-time check over three bundles; order is irrelevant
        const source = await Bun.file(bundle.path).text();
        for(const name of assertBundleClosed(source, path.basename(bundle.path), expected)) {
            found.add(name);
        }
    }
    const missing = [...expected.keys()].filter(name => !found.has(name));
    if(missing.length > 0) {
        throw new InjectedHelperError(`injected functions not found in any bundle: ${missing.join(', ')}`);
    }
}

/**
 * Open the body of every injected function (recorded in `registry` so far)
 * in `artifact` with `"use strict";` ({@link markInjectedStrict}), so it runs
 * strict in the page as it does in the tests. Deterministic; a bundle with no
 * injected function is left as it is.
 */
async function markInjectedFunctionsStrict(
    artifact: BuiltArtifact,
    registry: ReadonlyMap<string, InjectedFunctionInfo>
): Promise<BuiltArtifact> {
    const source = await Bun.file(artifact.path).text();
    const marked = markInjectedStrict(source, path.basename(artifact.path), new Set(registry.keys()));
    if(marked === source) {
        return artifact;
    }
    await Bun.write(artifact.path, marked);
    return { path: artifact.path, bytes: await statBytes(artifact.path) };
}

async function bundleOne({ entrypoint, outFile, format, define, plugins }: BundleOneArgs): Promise<BuiltArtifact> {
    const result = await Bun.build({
        entrypoints: [entrypoint],
        outdir:      OUT_DIR,
        target:      'browser',
        format,
        splitting:   false,
        sourcemap:   'none',
        minify:      false,
        // Bun emits `<basename>.js` next to outdir; we rename below if needed.
        naming:      `[dir]/${outFile}`,
        define,
        plugins,
    });
    if(!result.success) {
        const messages = result.logs.map(log => log.message).join('\n');
        throw new Error(`Bun.build failed for ${entrypoint}:\n${messages}`);
    }
    const outputPath = path.resolve(OUT_DIR, outFile);
    const bytes = await statBytes(outputPath);
    return { path: outputPath, bytes };
}

export async function runBuildExtension(): Promise<BuildSummary> {
    // Bun prints each bundled module's path as a `// <path>` comment RELATIVE
    // TO THE PROCESS CWD (e.g. `// ../src/...` when launched from `app/`), and
    // `Bun.build`'s `root` option does not change that. Pin the cwd so the
    // bundles are byte-identical whichever directory the build starts from
    // (Xcode scripts, `cd app && bun ../tools/...`, CI).
    process.chdir(REPO_ROOT);
    await ensureOutDir();

    // Every bundle loads `src/extension/**/injected-*.ts` through the
    // inline-injected-helpers transform, which pastes the helpers each
    // injected function uses into its body and records the function here for
    // the bundle check below.
    const injected = new Map<string, InjectedFunctionInfo>();
    const inlineHelpers = injectedHelpersPlugin(injected);

    // ── 1. page-world.js ────────────────────────────────────────────────────
    // IIFE format: this bundle is injected via `<script textContent="…">` into
    // the page's main world. ESM would be illegal in that context.
    const pageWorld = await markInjectedFunctionsStrict(await bundleOne({
        entrypoint: PAGE_WORLD_ENTRY,
        outFile:    'page-world.js',
        format:     'iife',
        plugins:    [inlineHelpers],
    }), injected);

    // Read the page-world bundle so we can inline it into the content bundle
    // via the __PAGE_WORLD_BUNDLE__ define. The shims module checks
    // `typeof __PAGE_WORLD_BUNDLE__ === 'string'` first, so the substituted
    // value must be a valid JS string-literal expression.
    const pageWorldSource = await Bun.file(pageWorld.path).text();

    // ── 1a. regex-worker.js ─────────────────────────────────────────────────
    // IIFE format: this bundle is loaded as a classic dedicated Worker via
    // `new Worker(runtime.getURL('regex-worker.js'))` from the background page.
    // It runs the read_console_messages regex match off-thread so a catastrophic
    // pattern can be terminated by the handler's watchdog. Standalone — not
    // inlined into any other bundle; listed in web_accessible_resources like
    // every other `runtime.getURL` resource.
    const regexWorker = await bundleOne({
        entrypoint: REGEX_WORKER_ENTRY,
        outFile:    'regex-worker.js',
        format:     'iife',
    });

    // ── 1b. gif-worker.js ───────────────────────────────────────────────────
    // The gif_creator export's encoder: the worker bundle (IIFE, a classic
    // dedicated Worker the background page starts with
    // `new Worker(runtime.getURL('gif-worker.js'))`) with the WebAssembly
    // module it runs, built from `wasm/gif-encoder/` by cargo, embedded as
    // base64. See judgment call #4.
    const gifWasmBase64 = await writeGifWasmBytesModule();
    const gifWorker = await bundleOne({
        entrypoint: GIF_WORKER_ENTRY,
        outFile:    'gif-worker.js',
        format:     'iife',
        plugins:    [gifWasmBytesPlugin()],
    });
    await assertGifWasmEmbedded(gifWorker.path, gifWasmBase64);

    // ── 1b'. tick-worker.js ─────────────────────────────────────────────────
    // The gif_creator recording's capture pacer: a tiny IIFE classic dedicated
    // Worker the background page starts with
    // `new Worker(runtime.getURL('tick-worker.js'))`. It posts a message every
    // interval, which wakes the page on time (a timer on the page itself fires
    // late in Safari). Standalone, no plugins.
    const tickWorker = await bundleOne({
        entrypoint: TICK_WORKER_ENTRY,
        outFile:    'tick-worker.js',
        format:     'iife',
    });

    // ── 1c. generated page-world-fn.ts ──────────────────────────────────────
    // Emit the `installPageWorldShim` wrapper TS module with the page-world
    // IIFE pasted verbatim into its body. The background bundle (built next)
    // gets it in place of the tracked stub (see {@link pageWorldFnPlugin}) and
    // passes the function as `func:` to
    // `chrome.scripting.executeScript({world: 'MAIN'})`, bypassing page CSP.
    //
    // Wrappers live under `node_modules/.cache/` so they (a) sit inside the
    // project root where Bun's resolver finds `webextension-polyfill`, and
    // (b) stay out of `src/` and out of git (the `node_modules/` ignore covers
    // it). `mkdir({ recursive: true })` is idempotent across runs.
    const wrapperDir = WRAPPER_DIR;
    await mkdir(wrapperDir, { recursive: true });
    await Bun.write(PAGE_WORLD_FN_GENERATED, renderPageWorldFnModule(pageWorldSource));

    // ── 2. background.js ────────────────────────────────────────────────────
    // IIFE format: the manifest declares `background.scripts`, so Safari runs
    // this as a classic (non-module) persistent background page. Classic scripts
    // cannot be ESM, hence IIFE rather than ESM. `webextension-polyfill` is
    // injected ahead of the real entry; it installs `globalThis.browser`, which
    // the bridge bootstrap reads at startup. No __PAGE_WORLD_BUNDLE__ needed.
    const bgWrapper = path.resolve(wrapperDir, 'background.bundle-entry.ts');
    await writePolyfillWrapper(BACKGROUND_ENTRY_REAL, bgWrapper);
    const background = await markInjectedFunctionsStrict(await bundleOne({
        entrypoint: bgWrapper,
        outFile:    'background.js',
        format:     'iife',
        plugins:    [pageWorldFnPlugin(), inlineHelpers],
    }), injected);
    await assertStubReplaced(background.path);

    // ── 3. content.js ───────────────────────────────────────────────────────
    // ESM with the polyfill prepended (Safari content scripts can run modules
    // and the polyfill keeps `browser.*` parity with background). The
    // __PAGE_WORLD_BUNDLE__ define substitutes the page-world source so the
    // shims layer can inject it inline with no extra fetch.
    const contentWrapper = path.resolve(wrapperDir, 'content.bundle-entry.ts');
    await writePolyfillWrapper(CONTENT_ENTRY_REAL, contentWrapper);
    const content = await markInjectedFunctionsStrict(await bundleOne({
        entrypoint: contentWrapper,
        outFile:    'content.js',
        format:     'esm',
        define:     {
            __PAGE_WORLD_BUNDLE__: JSON.stringify(pageWorldSource),
        },
        plugins: [inlineHelpers],
    }), injected);

    // ── 3a. injected functions self-contained in what ships ─────────────────
    await assertInjectedFunctionsClosed([pageWorld, background, content], injected);

    // ── 4. static assets ────────────────────────────────────────────────────
    // Mirror the `src/extension/assets/` tree into `Resources/`. The manifest
    // references these by relative path (e.g. `icons/icon-16.png`); they
    // aren't part of the bundler graph, so we copy them explicitly.
    const assets = await copyTree(ASSETS_DIR, OUT_DIR);

    const artifacts: readonly BuiltArtifact[] = [pageWorld, regexWorker, gifWorker, tickWorker, background, content, ...assets];
    const totalBytes = artifacts.reduce((sum, a) => sum + a.bytes, 0);
    return { artifacts, totalBytes };
}

function formatKB(bytes: number): string {
    return `${(bytes / 1024).toFixed(1)} KB`;
}

const isMain = import.meta.path === Bun.main;
if(isMain) {
    const summary = await runBuildExtension();
    console.log('[build-extension] artifacts:');
    for(const a of summary.artifacts) {
        console.log(`  ${a.path}  ${formatKB(a.bytes)}`);
    }
    console.log(`[build-extension] total: ${summary.artifacts.length} files, ${formatKB(summary.totalBytes)}`);
}
