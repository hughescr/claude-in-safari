/* eslint-disable no-console -- CLI build tool whose purpose is to report progress to stdout */
/**
 * Build step: bundle the TypeScript extension sources under `src/extension/`
 * into the Safari Web Extension layout under `app/Extension/Resources/`.
 *
 * Four entry points:
 *   - `src/extension/background/index.ts`      → `background.js` (persistent background page, IIFE)
 *   - `src/extension/content/index.ts`         → `content.js`    (content script, ESM)
 *   - `src/extension/shims/page-world/index.ts` → `page-world.js` (page-main-world IIFE)
 *   - `src/extension/shims/regex-worker/index.ts` → `regex-worker.js` (dedicated Worker, IIFE)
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
 * 4. **No `gif.js` wiring.** The `gif_creator` handler (P6-B) currently throws
 *    `NotSupportedError`. P7 leaves `gif.js` unbundled; when the handler grows
 *    real implementation, that work can pull `gif.js` into the background
 *    bundle without re-architecting the build.
 */

import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';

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
 * other bundle and needs no `web_accessible_resources` entry — the background
 * page loads it from its own extension origin, which the default MV3 extension
 * CSP (`worker-src 'self'`) permits.
 */
const REGEX_WORKER_ENTRY = path.resolve(SRC_EXT, 'shims/regex-worker/index.ts');

/**
 * Auto-generated wrapper TS file. Its `installPageWorldShim` export is
 * passed as `func:` to `chrome.scripting.executeScript({world: 'MAIN'})`
 * in `background/index.ts`. The build step below pastes the entire
 * `page-world.js` IIFE source inside the function body so the runtime's
 * `.toString()` serialisation includes the bundle verbatim — no `files:`
 * load, no `<script src>` fetch, no page-CSP attack surface.
 *
 * The stub committed at this path makes typecheck / lint / unit tests
 * resolve the import on a clean checkout (before the first build). The
 * idempotent write below leaves the file untouched if the regenerated
 * source is byte-for-byte identical, so a clean build does NOT mark the
 * tree dirty.
 */
const PAGE_WORLD_FN_OUT = path.resolve(SRC_EXT, 'background/_generated/page-world-fn.ts');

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
/**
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
 * Write `contents` to `outPath` only if the existing file content differs.
 * Skipping the write when nothing changed keeps the working tree clean
 * (`git describe --tags --dirty` would otherwise stamp every Release build
 * with `-dirty` because the generated wrapper TS file is tracked in the
 * repository).
 */
async function writeIfChanged(outPath: string, contents: string): Promise<void> {
    const file = Bun.file(outPath);
    if(await file.exists()) {
        const existing = await file.text();
        if(existing === contents) {
            return;
        }
    }
    await Bun.write(outPath, contents);
}

async function bundleOne({ entrypoint, outFile, format, define }: BundleOneArgs): Promise<BuiltArtifact> {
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
    await ensureOutDir();

    // ── 1. page-world.js ────────────────────────────────────────────────────
    // IIFE format: this bundle is injected via `<script textContent="…">` into
    // the page's main world. ESM would be illegal in that context.
    const pageWorld = await bundleOne({
        entrypoint: PAGE_WORLD_ENTRY,
        outFile:    'page-world.js',
        format:     'iife',
    });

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
    // inlined into any other bundle, and not a web_accessible_resource (the
    // background page loads it from its own extension origin).
    const regexWorker = await bundleOne({
        entrypoint: REGEX_WORKER_ENTRY,
        outFile:    'regex-worker.js',
        format:     'iife',
    });

    // ── 1b. _generated/page-world-fn.ts ─────────────────────────────────────
    // Emit the `installPageWorldShim` wrapper TS file with the page-world
    // IIFE pasted verbatim into its body. The background bundle (built next)
    // imports this wrapper and passes the function as `func:` to
    // `chrome.scripting.executeScript({world: 'MAIN'})`, bypassing page CSP.
    //
    // `writeIfChanged` keeps the working tree clean on no-op rebuilds — the
    // generated file is tracked (so clean-checkout typecheck / lint / unit
    // tests resolve the import) and `git describe --tags --dirty` would
    // otherwise stamp every Release build with `-dirty`.
    const pageWorldFnSource = renderPageWorldFnModule(pageWorldSource);
    await mkdir(path.dirname(PAGE_WORLD_FN_OUT), { recursive: true });
    await writeIfChanged(PAGE_WORLD_FN_OUT, pageWorldFnSource);

    // Wrappers live under `node_modules/.cache/` so they (a) sit inside the
    // project root where Bun's resolver finds `webextension-polyfill`, and
    // (b) stay out of `src/` and out of git (the `node_modules/` ignore covers
    // it). `mkdir({ recursive: true })` is idempotent across runs.
    const wrapperDir = path.resolve(REPO_ROOT, 'node_modules/.cache/csc-build');
    await mkdir(wrapperDir, { recursive: true });

    // ── 2. background.js ────────────────────────────────────────────────────
    // IIFE format: the manifest declares `background.scripts`, so Safari runs
    // this as a classic (non-module) persistent background page. Classic scripts
    // cannot be ESM, hence IIFE rather than ESM. `webextension-polyfill` is
    // injected ahead of the real entry; it installs `globalThis.browser`, which
    // the bridge bootstrap reads at startup. No __PAGE_WORLD_BUNDLE__ needed.
    const bgWrapper = path.resolve(wrapperDir, 'background.bundle-entry.ts');
    await writePolyfillWrapper(BACKGROUND_ENTRY_REAL, bgWrapper);
    const background = await bundleOne({
        entrypoint: bgWrapper,
        outFile:    'background.js',
        format:     'iife',
    });

    // ── 3. content.js ───────────────────────────────────────────────────────
    // ESM with the polyfill prepended (Safari content scripts can run modules
    // and the polyfill keeps `browser.*` parity with background). The
    // __PAGE_WORLD_BUNDLE__ define substitutes the page-world source so the
    // shims layer can inject it inline with no extra fetch.
    const contentWrapper = path.resolve(wrapperDir, 'content.bundle-entry.ts');
    await writePolyfillWrapper(CONTENT_ENTRY_REAL, contentWrapper);
    const content = await bundleOne({
        entrypoint: contentWrapper,
        outFile:    'content.js',
        format:     'esm',
        define:     {
            __PAGE_WORLD_BUNDLE__: JSON.stringify(pageWorldSource),
        },
    });

    // ── 4. static assets ────────────────────────────────────────────────────
    // Mirror the `src/extension/assets/` tree into `Resources/`. The manifest
    // references these by relative path (e.g. `icons/icon-16.png`); they
    // aren't part of the bundler graph, so we copy them explicitly.
    const assets = await copyTree(ASSETS_DIR, OUT_DIR);

    const artifacts: readonly BuiltArtifact[] = [pageWorld, regexWorker, background, content, ...assets];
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
