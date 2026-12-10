import { beforeAll, describe, expect, it } from 'bun:test';
import path from 'node:path';
import vm from 'node:vm';
import { PAGE_WORLD_FN_STUB_SENTINEL } from '../../src/extension/background/page-world-fn';
import { assertBundleClosed } from '../../tools/inline-injected-helpers';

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

/**
 * Evaluate the built `background.js` bundle in a minimal sandbox and return
 * the value of `globalThis.GIF` it installs.
 *
 * Why this gate exists: `gif.js` is a UMD module, and Bun bundles it under
 * `__commonJS((exports, module) => …)`. That interop hands the UMD a real
 * `exports`/`module`, so the UMD takes its `module.exports = f()` branch and
 * NEVER reaches its own `g.GIF = f()` global-install branch. A bare
 * `import 'gif.js'` would therefore leave `globalThis.GIF` undefined and the
 * gif_creator export encoder (which reads `globalThis.GIF`) would always throw
 * NotSupported — a runtime break invisible to typecheck/lint and the byte-size
 * checks above. The build wrapper fixes this with an explicit
 * `globalThis.GIF = GIF` default-import assignment; this gate proves it landed
 * in the actual shipped bundle rather than deferring the catch to the manual
 * on-device e2e.
 *
 * The sandbox stubs the WebExtension/DOM globals the bundle touches at module
 * eval time. The `globalThis.GIF = GIF` assignment runs at the very top of the
 * bundle's IIFE body, so even if a later bootstrap statement throws on a
 * missing API, the GIF global is already set — we swallow such a throw and
 * inspect the global regardless.
 */
function evalBundleGifGlobal(source: string): unknown {
    const sandbox: Record<string, unknown> = {};
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    sandbox.window = undefined;
    // gif.js feature-detects via `navigator.userAgent` / `navigator.platform`
    // (`.toLowerCase()`), so both must be present strings or its module body
    // throws before the `globalThis.GIF = …` assignment we are probing.
    sandbox.navigator = { userAgent: 'node', platform: 'node' };
    const noop = (): void => {};
    // A self-returning proxy stands in for `chrome`/`browser` so any property
    // access or call during the polyfill/bridge bootstrap is inert.
    const apiStub: unknown = new Proxy(noop, {
        get:       () => apiStub,
        apply:     () => apiStub,
        construct: () => ({}),
    });
    sandbox.chrome = apiStub;
    sandbox.browser = apiStub;
    sandbox.addEventListener = noop;
    sandbox.removeEventListener = noop;
    sandbox.setTimeout = noop;
    sandbox.clearTimeout = noop;
    sandbox.setInterval = noop;
    sandbox.clearInterval = noop;
    sandbox.queueMicrotask = noop;
    sandbox.Worker = function Worker(): void {};
    sandbox.URL = URL;
    sandbox.console = console;
    sandbox.document = { createElement: () => ({ getContext: () => null }), addEventListener: noop };
    sandbox.location = { href: 'about:blank' };

    vm.createContext(sandbox);
    try {
        // eslint-disable-next-line sonarjs/code-eval -- intentional: this gate's whole purpose is to evaluate our OWN just-built bundle in an isolated vm sandbox and assert it installs globalThis.GIF; the input is a build artifact, not untrusted data
        vm.runInContext(source, sandbox, { filename: 'background.js' });
    } catch{
        // Bootstrap side effects may throw on a missing bg-page API AFTER the
        // top-of-IIFE `globalThis.GIF = GIF` assignment ran. We only care about
        // the GIF global, which is already set by then.
    }
    return sandbox.GIF;
}

interface CommandResult {
    exitCode: number
    stdout:   string
    stderr:   string
}

async function runCommand(cmd: readonly string[], cwd: string = REPO_ROOT): Promise<CommandResult> {
    const proc = Bun.spawn({
        cmd:    [...cmd],
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
}

/**
 * Snapshot of every tracked-file modification (staged or not) relative to
 * HEAD, or `undefined` when git/HEAD is unavailable (tarball checkout). The
 * build must leave this string unchanged: any tracked file it rewrites would
 * make `git describe --dirty` stamp the shipped product `-dirty`.
 */
async function trackedChangesSnapshot(): Promise<string | undefined> {
    try {
        const result = await runCommand(['git', 'diff', 'HEAD']);
        return result.exitCode === 0 ? result.stdout : undefined;
    } catch{
        return undefined;
    }
}

/** SHA-256 of every file the build leaves under `app/Extension/Resources`, keyed by relative path. */
async function hashResources(): Promise<Record<string, string>> {
    const hashes: Record<string, string> = {};
    const glob = new Bun.Glob('**/*');
    for await (const rel of glob.scan({ cwd: RESOURCES_DIR, dot: false, onlyFiles: true })) {
        const bytes = await Bun.file(path.resolve(RESOURCES_DIR, rel)).arrayBuffer();
        hashes[rel] = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    }
    return hashes;
}

describe('build pipeline smoke', () => {
    // Bun's test runner randomizes test order (see `bunfig.toml`), so we run
    // the build once in `beforeAll` and let each `it` block validate a
    // different property of the output. This keeps the slow step (the
    // actual bundle) from being repeated and avoids order-dependent setup.
    // The build runs a second time so the reproducibility gates can compare
    // two consecutive builds of the same tree.
    const failedBuild: CommandResult = { exitCode: -1, stdout: '', stderr: 'build did not run' };
    let firstBuild = failedBuild;
    let secondBuild = failedBuild;
    let otherCwdBuild = failedBuild;
    let changesBefore: string | undefined;
    let changesAfter: string | undefined;
    let firstBuildHashes: Record<string, string> = {};
    let secondBuildHashes: Record<string, string> = {};
    let otherCwdBuildHashes: Record<string, string> = {};

    beforeAll(async () => {
        changesBefore = await trackedChangesSnapshot();
        firstBuild = await runCommand(['bun', 'run', 'tools/build.ts']);
        firstBuildHashes = await hashResources();
        secondBuild = await runCommand(['bun', 'run', 'tools/build.ts']);
        secondBuildHashes = await hashResources();
        // Launched from a different directory (as `cd app && bun ../tools/build.ts`
        // or an Xcode script might): Bun's bundle path comments are cwd-relative.
        otherCwdBuild = await runCommand(['bun', path.resolve(REPO_ROOT, 'tools/build.ts')], path.resolve(REPO_ROOT, 'app'));
        otherCwdBuildHashes = await hashResources();
        changesAfter = await trackedChangesSnapshot();
    }, 120_000);

    /** A failed build leaves partial or stale output, so comparing hashes proves nothing. */
    function buildFailure(label: string, build: CommandResult): string {
        return `${label} build failed:\n--- stdout ---\n${build.stdout}\n--- stderr ---\n${build.stderr}`;
    }

    it('runs `bun run build` to a clean exit code', () => {
        expect(firstBuild.exitCode, buildFailure('first', firstBuild)).toBe(0);
    });

    /**
     * Reproducibility gate: "check out a version, build, get the same
     * product". Two consecutive builds of one tree must be byte-identical
     * (the manifest `version` derives from git, not from the clock).
     */
    it('produces byte-identical output on consecutive builds', () => {
        expect(firstBuild.exitCode, buildFailure('first', firstBuild)).toBe(0);
        expect(secondBuild.exitCode, buildFailure('second', secondBuild)).toBe(0);
        expect(Object.keys(firstBuildHashes).length).toBeGreaterThan(0);
        expect(secondBuildHashes).toEqual(firstBuildHashes);
    });

    it('produces byte-identical output regardless of the launch directory', () => {
        expect(firstBuild.exitCode, buildFailure('first', firstBuild)).toBe(0);
        expect(otherCwdBuild.exitCode, buildFailure('other-directory', otherCwdBuild)).toBe(0);
        expect(otherCwdBuildHashes).toEqual(firstBuildHashes);
    });

    /** Bundles are emitted flat; only `icons/` may be a subdirectory (a `root`/`[dir]` regression would nest `src/...`). */
    it('emits a flat Resources tree (no nested bundle output)', () => {
        const nested = Object.keys(firstBuildHashes).filter(rel => rel.includes('/') && !rel.startsWith('icons/'));
        expect(nested).toEqual([]);
    });

    /**
     * Cleanliness gate: building must never rewrite a tracked file, or every
     * build would be stamped `-dirty` by `git describe --dirty`. (This is the
     * regression the page-world generated-file move fixed.)
     */
    it('does not modify any tracked file', () => {
        if(changesBefore === undefined) {
            return;
        }
        expect(changesAfter).toBe(changesBefore);
    });

    /**
     * The tracked `page-world-fn.ts` is a throwing stub; the build must
     * redirect the background bundle to the generated module that carries the
     * page-world IIFE. If the stub survived, `executeScript({func})` would
     * throw at runtime and CSP-strict sites would silently lose console and
     * network capture.
     */
    it('replaces the page-world stub in background.js with the generated bootstrap', async () => {
        const source = await Bun.file(path.resolve(RESOURCES_DIR, 'background.js')).text();
        expect(source).not.toContain(PAGE_WORLD_FN_STUB_SENTINEL);
        const fnStart = source.indexOf('function installPageWorldShim');
        expect(fnStart, 'installPageWorldShim must be present in background.js').toBeGreaterThan(-1);
        // The pasted page-world bundle opens with the shim port-setup marker
        // constants, so they must follow the function header closely (the
        // transpiler drops comments inside the wrapper, so match code).
        const body = source.slice(fnStart, fnStart + 2048);
        expect(body).toContain('__claude-safari-connector-port__');
        // Self-contained, and every global it uses is in the allowlist.
        const expected = new Map([['installPageWorldShim', { globals: undefined, strict: false }]]);
        expect(assertBundleClosed(source, 'background.js', expected)).toEqual(new Set(['installPageWorldShim']));
    });

    /**
     * The injected functions ship self-contained: the helpers they use are
     * pasted into their bodies (the inline-injected-helpers transform), and
     * nothing in them refers to the bundle's module scope or to a global
     * outside the allowlist, and each opens with "use strict". (The build
     * itself fails on a violation; this pins that the shipped bundle was
     * checked.)
     */
    it('ships the injected functions in background.js with their helpers inlined, strict', async () => {
        const source = await Bun.file(path.resolve(RESOURCES_DIR, 'background.js')).text();
        const names = ['clickInjected', 'getPageTextInjected', 'findInjected', 'readPageInjected', 'refCoordinateInjected', 'javascriptInjected'];
        const found = assertBundleClosed(source, 'background.js', new Map(names.map(name => [name, { globals: undefined, strict: true }])));
        expect(found).toEqual(new Set(names));
        const click = source.slice(source.indexOf('function clickInjected('));
        const clickEnd = click.indexOf('\n  }\n');
        expect(click.slice(0, clickEnd)).toContain('function parseModifiers(');
        expect(click.slice(0, clickEnd)).toContain('function dispatchClickSequence(');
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

    /**
     * gif_creator export gate. `gif.js` is bundled into `background.js` and its
     * constructor MUST reach `globalThis.GIF` for the export encoder to work.
     * Because gif.js is a UMD bundled under Bun's `__commonJS`, the UMD's own
     * global-install branch is unreachable; the build wrapper assigns
     * `globalThis.GIF = GIF` explicitly. This evaluates the actual built bundle
     * and asserts the constructor landed — catching the Bun CJS-interop break
     * that the byte-size check (`background.js` is non-empty) cannot.
     */
    it('installs the gif.js GIF constructor onto globalThis in background.js', async () => {
        const backgroundPath = path.resolve(RESOURCES_DIR, 'background.js');
        const source = await Bun.file(backgroundPath).text();
        const gif = evalBundleGifGlobal(source);
        expect(typeof gif,
            'globalThis.GIF must be a constructor function in the built background bundle '
            + '(gif_creator export reads globalThis.GIF; a bundler-interop regression here '
            + 'silently makes every export throw NotSupported)'
        ).toBe('function');
    });

    /**
     * gif.worker.js is the only gif.js artifact that ships standalone (the
     * encoder spawns it via `runtime.getURL`). gif.js itself is bundled into
     * background.js, NOT copied — so the WAR list must reference gif.worker.js
     * and MUST NOT reference gif.js (a WAR entry pointing at a non-existent
     * packaged file is misleading config and a plausible Transporter
     * validation rejection).
     */
    it('ships gif.worker.js and lists it as a web_accessible_resource, but not gif.js', async () => {
        const workerFile = Bun.file(path.resolve(RESOURCES_DIR, 'gif.worker.js'));
        expect(await workerFile.exists(), 'gif.worker.js should be copied into Resources').toBe(true);
        expect(workerFile.size, 'gif.worker.js should be non-empty').toBeGreaterThan(0);

        // gif.js must NOT ship as a standalone file (it is bundled).
        const standaloneGifJs = Bun.file(path.resolve(RESOURCES_DIR, 'gif.js'));
        expect(await standaloneGifJs.exists(), 'gif.js must NOT ship standalone (it is bundled into background.js)').toBe(false);

        const manifestPath = path.resolve(RESOURCES_DIR, 'manifest.json');
        const parsed = JSON.parse(await Bun.file(manifestPath).text()) as ManifestShape;
        const allWarResources = parsed.web_accessible_resources.flatMap(w => w.resources);
        expect(allWarResources).toContain('gif.worker.js');
        // A WAR entry for gif.js would point at a file that does not exist.
        expect(allWarResources).not.toContain('gif.js');
    });

    /**
     * Safari loads a packaged file the extension resolves with
     * `runtime.getURL` (a Worker script, the page-world shim) only when it is
     * in `web_accessible_resources`, even from the background page: the regex
     * worker shipped unlisted and fired `error` on every `pattern` call on
     * device, while the listed GIF worker ran. Every name passed as a literal
     * to `getURL` / `getResourceUrl` anywhere in `src/extension/` must ship and
     * be listed.
     */
    it('ships and lists as web_accessible every resource resolved by runtime.getURL', async () => {
        const resolved = new Set<string>();
        const callRe = /\b(?:getURL|getResourceUrl)\(\s*['"]([^'"]+)['"]\s*\)/g;
        const glob = new Bun.Glob('**/*.ts');
        for await (const rel of glob.scan({ cwd: path.resolve(REPO_ROOT, 'src/extension') })) {
            const text = await Bun.file(path.resolve(REPO_ROOT, 'src/extension', rel)).text();
            for(const match of text.matchAll(callRe)) {
                resolved.add(match[1]!);
            }
        }
        expect([...resolved].toSorted((a, b) => a.localeCompare(b))).toEqual(['gif.worker.js', 'page-world.js', 'regex-worker.js']);

        const parsed = JSON.parse(await Bun.file(path.resolve(RESOURCES_DIR, 'manifest.json')).text()) as ManifestShape;
        const allWarResources = new Set(parsed.web_accessible_resources.flatMap(w => w.resources));
        for(const name of resolved) {
            expect(allWarResources.has(name), `${name} is resolved via runtime.getURL, so it must be web_accessible`).toBe(true);
            const file = Bun.file(path.resolve(RESOURCES_DIR, name));
            expect(await file.exists(), `${name} should ship in Resources`).toBe(true);
        }
    });

    /**
     * The unit tests drive the regex worker's body through a fake scope; this
     * runs the SHIPPED `regex-worker.js` as a real dedicated Worker (as the
     * background page does: classic script, `new Worker(url)`) and
     * round-trips a pattern, so a bundling change that breaks the worker at
     * load fails here rather than on device.
     */
    it('runs the built regex-worker.js in a real Worker and round-trips a pattern', async () => {
        const worker = new Worker(path.resolve(RESOURCES_DIR, 'regex-worker.js'));
        try {
            const reply = await new Promise<unknown>((resolve, reject) => {
                worker.addEventListener('message', (ev: MessageEvent) => {
                    resolve(ev.data);
                });
                worker.addEventListener('error', (ev: ErrorEvent) => {
                    reject(new Error(`regex-worker.js errored: ${ev.message}`));
                });
                worker.postMessage({
                    id:         7,
                    pattern:    'E2E_(WARN|ERROR)',
                    candidates: ['E2E_LOG one', 'E2E_WARN two', 'E2E_ERROR three', 'E2E_INFO four'],
                });
            });
            expect(reply).toEqual({ id: 7, ok: true, indices: [1, 2] });
        } finally {
            worker.terminate();
        }
    });
});
