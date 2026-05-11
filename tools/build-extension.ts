/* eslint-disable no-console -- CLI build tool whose purpose is to report progress to stdout */
/**
 * Build step: bundle the TypeScript extension sources under `src/extension/`
 * into the Safari Web Extension layout under `app/Extension/Resources/`.
 *
 * Three entry points:
 *   - `src/extension/background/index.ts`      → `background.js` (persistent background page, IIFE)
 *   - `src/extension/content/index.ts`         → `content.js`    (content script, ESM)
 *   - `src/extension/shims/page-world/index.ts` → `page-world.js` (page-main-world IIFE)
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
 * The wrapper also emits lifecycle console.log calls so we can diagnose whether
 * the worker starts, whether the polyfill loads, and whether user code executes.
 * The polyfill import is wrapped in try/catch so a polyfill throw (e.g. if
 * chrome.runtime.id is not yet populated at module-evaluation time on Safari 26)
 * does not kill the service worker before any handler is wired.
 *
 * Safari 16+ supports ESM service workers with top-level await, so we use that
 * form for the background wrapper. Content scripts also run as ESM on Safari.
 */
/**
 * Write a polyfill wrapper for a given entry point.
 *
 * The manifest uses `background.scripts` (persistent background page). Safari
 * runs this as a classic non-module script, so top-level `await` is illegal in
 * `background.js`. We use a static `import` statement for the polyfill, which
 * Bun inlines into a synchronous CJS-interop call with no `await` or `Promise`
 * in the emitted IIFE output. Content scripts also follow the same constraint.
 */
async function writePolyfillWrapper(realEntry: string, wrapperPath: string): Promise<void> {
    const importPath = JSON.stringify(realEntry);
    // Static import — Bun inlines this as a synchronous CJS-interop call,
    // producing no top-level await in the bundle output. This keeps both
    // background.js and content.js valid as classic scripts (Safari `scripts`
    // mode and content-script injection respectively).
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
            const sub = await copyTree(srcPath, dstPath);
            artifacts.push(...sub);
        } else if(entry.isFile()) {
            const data = await Bun.file(srcPath).arrayBuffer();
            await Bun.write(dstPath, data);
            artifacts.push({ path: dstPath, bytes: data.byteLength });
        }
    }
    return artifacts;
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

    const artifacts: readonly BuiltArtifact[] = [pageWorld, background, content, ...assets];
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
