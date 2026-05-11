import { beforeAll, describe, expect, it } from 'bun:test';
import path from 'node:path';

/**
 * End-to-end smoke test for the P7 build pipeline.
 *
 * Why an actual build instead of unit tests of `runBuildExtension`?
 *   - The build's value is integration: the bundler must resolve every
 *     entry, the polyfill wrappers must compile, and the
 *     `__PAGE_WORLD_BUNDLE__` substitution must land in `content.js`.
 *   - Mocking Bun.build to verify those properties is more brittle than
 *     just running the build and checking artefacts.
 *   - The test runs the build via `bun run` so we exercise the actual
 *     CLI path users invoke.
 *
 * The test gets a generous timeout because the bundle step does real I/O
 * and can take several hundred milliseconds on cold caches; CI machines
 * are slower.
 */

const REPO_ROOT = path.resolve(import.meta.dir, '../..');
const RESOURCES_DIR = path.resolve(REPO_ROOT, 'app/Extension/Resources');

const REQUIRED_FILES = [
    'manifest.json',
    'background.js',
    'content.js',
    'page-world.js',
] as const;

interface ManifestIconMap {
    '16':  string
    '32':  string
    '48':  string
    '128': string
}

interface ManifestShape {
    manifest_version:         number
    name:                     string
    version:                  string
    icons:                    ManifestIconMap
    action:                   { default_icon: ManifestIconMap }
    background:               { scripts: readonly string[], service_worker?: string }
    content_scripts:          readonly { js: readonly string[] }[]
    web_accessible_resources: readonly { resources: readonly string[] }[]
}

/**
 * Per-size mapping for the toolbar/extensions-list icon set. The build
 * pipeline copies these from `src/extension/assets/icons/` into the
 * extension Resources directory; the manifest references them by the
 * paths below so Safari can locate them at runtime. A miss on any of
 * these (file or manifest field) means the toolbar artwork falls back
 * to Safari's generic placeholder, which is what we explicitly wired
 * away.
 */
const EXPECTED_ICONS: ManifestIconMap = {
    '16':  'icons/icon-16.png',
    '32':  'icons/icon-32.png',
    '48':  'icons/icon-48.png',
    '128': 'icons/icon-128.png',
};

describe('build pipeline smoke', () => {
    // Bun's test runner randomizes test order (see `bunfig.toml`), so we run
    // the build once in `beforeAll` and let each `it` block validate a
    // different property of the output. This keeps the slow step (the
    // actual bundle) from being repeated and avoids order-dependent setup.
    let buildExitCode = -1;
    let buildStdout = '';
    let buildStderr = '';

    beforeAll(async () => {
        const proc = Bun.spawn({
            cmd:    ['bun', 'run', 'tools/build.ts'],
            cwd:    REPO_ROOT,
            stdout: 'pipe',
            stderr: 'pipe',
        });
        buildExitCode = await proc.exited;
        buildStdout = await new Response(proc.stdout).text();
        buildStderr = await new Response(proc.stderr).text();
    }, 60_000);

    it('runs `bun run build` to a clean exit code', () => {
        expect(buildExitCode, `build failed:\n--- stdout ---\n${buildStdout}\n--- stderr ---\n${buildStderr}`).toBe(0);
    });

    it('produces all required artefacts under app/Extension/Resources', async () => {
        // Parallel `await` per file: each `Bun.file` op is independent and
        // doing them in series would burn ~4 round-trips for no benefit.
        const checks = await Promise.all(REQUIRED_FILES.map(async (name) => {
            const file = Bun.file(path.resolve(RESOURCES_DIR, name));
            const exists = await file.exists();
            return { name, exists, size: file.size };
        }));
        for(const c of checks) {
            expect(c.exists, `${c.name} should exist`).toBe(true);
            expect(c.size, `${c.name} should be non-empty`).toBeGreaterThan(0);
        }
    });

    it('writes a valid Manifest V3 JSON document', async () => {
        const manifestPath = path.resolve(RESOURCES_DIR, 'manifest.json');
        const text = await Bun.file(manifestPath).text();
        // JSON.parse rather than Bun.file().json() so we get a clean error if
        // the file isn't strict JSON (e.g. trailing commas).
        const parsed = JSON.parse(text) as ManifestShape;
        expect(parsed.manifest_version).toBe(3);
        expect(typeof parsed.version).toBe('string');
        // background.scripts (persistent page) — no service_worker: see manifest.ts file comment
        expect(parsed.background.scripts).toContain('background.js');
        expect(parsed.background.service_worker).toBeUndefined();
        expect(parsed.content_scripts[0]?.js).toContain('content.js');
        expect(parsed.web_accessible_resources[0]?.resources).toContain('page-world.js');
    });

    /**
     * The top-level `icons` map covers the Extensions list (48px) and the
     * install / store-listing display (128px); `action.default_icon`
     * mirrors it so the toolbar button picks up the same artwork. We
     * assert exact path equality (not just presence) because Safari uses
     * these strings directly as relative paths into the Resources tree —
     * a typo in the manifest would silently fall back to the generic
     * placeholder rather than failing the build.
     */
    it('declares the toolbar / extensions-list icon set', async () => {
        const manifestPath = path.resolve(RESOURCES_DIR, 'manifest.json');
        const parsed = JSON.parse(await Bun.file(manifestPath).text()) as ManifestShape;
        expect(parsed.icons).toEqual(EXPECTED_ICONS);
        expect(parsed.action.default_icon).toEqual(EXPECTED_ICONS);
    });

    /**
     * Manifest references are useless without the files they point at.
     * Walk the four declared paths and confirm each lands under
     * `Resources/` after the build. This catches a regression in the
     * `src/extension/assets/` → `Resources/` copy step in
     * `tools/build-extension.ts` that a manifest-only assertion would
     * miss.
     */
    it('emits each manifest-referenced icon PNG into Resources', async () => {
        const checks = await Promise.all(Object.values(EXPECTED_ICONS).map(async (rel) => {
            const file = Bun.file(path.resolve(RESOURCES_DIR, rel));
            return { rel, exists: await file.exists(), size: file.size };
        }));
        for(const c of checks) {
            expect(c.exists, `${c.rel} should exist after build`).toBe(true);
            expect(c.size, `${c.rel} should be non-empty`).toBeGreaterThan(0);
        }
    });

    it('inlines the page-world bundle into content.js (sentinel substitution)', async () => {
        const contentPath = path.resolve(RESOURCES_DIR, 'content.js');
        const source = await Bun.file(contentPath).text();
        // After substitution, the build-time identifier `__PAGE_WORLD_BUNDLE__`
        // is replaced with the IIFE source. The literal string still appears
        // once as the comparison sentinel; we verify the IIFE landed by
        // looking for the page-world entry's signature comment.
        expect(source).toContain('src/extension/shims/page-world/index.ts');
    });

    /**
     * Pass #10 review (Architect): without an explicit assertion that
     * `__PAGE_WORLD_BUNDLE__` is gone from `content.js`, a stale build (or a
     * misconfigured `define` block in `tools/build-extension.ts`) would
     * silently ship an unsubstituted identifier. The shims layer's runtime
     * `typeof __PAGE_WORLD_BUNDLE__ === 'string'` check would fall through to
     * the slower `runtime.getURL('page-world.js')` fetch path, which we'd
     * never notice in CI. This test fails loudly if the substitution didn't
     * happen.
     *
     * Note: the source contains `const PAGE_WORLD_BUNDLE_SENTINEL =
     * '__PAGE_WORLD_BUNDLE__'` (a comparison sentinel string used to detect
     * "build did not run" at runtime). That STRING literal is expected to
     * survive bundling. What MUST be gone after substitution are the
     * IDENTIFIER references — the `typeof __PAGE_WORLD_BUNDLE__ === 'string'`
     * check and the bare `__PAGE_WORLD_BUNDLE__` read. Bun's `define`
     * replaces those at parse time. If we see more than one occurrence of
     * the literal substring `__PAGE_WORLD_BUNDLE__` in `content.js`,
     * something didn't substitute (the sentinel gives us the +1).
     */
    it('substitutes __PAGE_WORLD_BUNDLE__ identifier at build time', async () => {
        const contentPath = path.resolve(RESOURCES_DIR, 'content.js');
        const source = await Bun.file(contentPath).text();
        // The `define` substitution replaces all REFERENCES to the
        // identifier with the bundled page-world source string. The only
        // surviving occurrence should be the sentinel string literal —
        // exactly ONE occurrence in `src/extension/shims/index.ts`. More
        // than one means substitution didn't happen for at least one
        // call site.
        const occurrences = source.split('__PAGE_WORLD_BUNDLE__').length - 1;
        expect(occurrences,
            'expected exactly one occurrence of "__PAGE_WORLD_BUNDLE__" '
            + '(the sentinel string literal); more than one means the build-time '
            + '`define` substitution did not run for at least one identifier reference'
        ).toBe(1);
        // Also verify the identifier-reference patterns are GONE: the
        // shims module emits both `typeof __PAGE_WORLD_BUNDLE__` and a
        // bare-read of the identifier. After substitution neither should
        // remain — both should have been collapsed to a string-typeof
        // and a string literal respectively.
        expect(source).not.toContain('typeof __PAGE_WORLD_BUNDLE__');
        // Belt-and-suspenders: verify a stable token from `page-world.js`
        // appears in `content.js` — proves the IIFE source body was inlined,
        // not that the identifier was just deleted. The page-world bundle
        // is emitted as IIFE (see `tools/build-extension.ts`); the entry
        // comment Bun emits at the top of the bundle is a stable signal.
        const pageWorldPath = path.resolve(RESOURCES_DIR, 'page-world.js');
        const pageWorldSource = await Bun.file(pageWorldPath).text();
        const pageWorldEntryComment = '// src/extension/shims/page-world/index.ts';
        if(pageWorldSource.includes(pageWorldEntryComment)) {
            expect(source).toContain(pageWorldEntryComment);
        }
    });
});
