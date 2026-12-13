import { beforeAll, describe, expect, it } from 'bun:test';
import path from 'node:path';
import { PAGE_WORLD_FN_STUB_SENTINEL } from '../../src/extension/background/page-world-fn';
import { assertBundleClosed } from '../../tools/inline-injected-helpers';
import { decodeGif } from '../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../helpers/gif-wasm';
import { encodePng } from '../helpers/png';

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

/** How long the real-Worker check of `tick-worker.js` waits for its ticks before it fails: under the runner's 5 s per-test timeout. */
const TICK_WORKER_BOUND_MS = 2000;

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
    content_security_policy:  { extension_pages: string }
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
        // The GIF worker compiles WebAssembly: nothing looser than that.
        expect(parsed.content_security_policy).toEqual({ extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" });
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
     * The GIF encoder is a WebAssembly module built from `wasm/gif-encoder/`
     * and embedded in `gif-worker.js` as base64 (`gif-wasm-bytes.ts`): the
     * bytes in the bundle are the module cargo built, they start with the
     * `\0asm` magic, and no `gif-encoder.wasm` file ships or is listed in the
     * manifest. The background page carries no encoder of its own.
     */
    it('embeds the GIF encoder module in gif-worker.js and ships no .wasm file', async () => {
        const worker = await Bun.file(path.resolve(RESOURCES_DIR, 'gif-worker.js')).text();
        const base64 = /GIF_ENCODER_WASM_BASE64 = "([A-Za-z0-9+/=]+)"/.exec(worker)?.[1];
        expect(base64, 'gif-worker.js should hold the module as a base64 string literal').toBeDefined();
        const embedded = Buffer.from(base64 ?? '', 'base64');
        expect([...embedded.subarray(0, 4)]).toEqual([0x00, 0x61, 0x73, 0x6D]);
        expect(embedded.equals(await gifEncoderWasm())).toBe(true);
        expect(await Bun.file(path.resolve(RESOURCES_DIR, 'gif-encoder.wasm')).exists()).toBe(false);
        const manifest = await Bun.file(path.resolve(RESOURCES_DIR, 'manifest.json')).text();
        expect(manifest).not.toContain('.wasm');
        const background = await Bun.file(path.resolve(RESOURCES_DIR, 'background.js')).text();
        expect(background).not.toContain('gif.worker.js');
    }, GIF_WASM_BUILD_TIMEOUT_MS);

    /**
     * Safari refuses a Worker script the background page starts from a
     * packaged file unless the file is in `web_accessible_resources`: the
     * regex worker shipped unlisted and fired `error` on every `pattern` call
     * on device. The page-world shim is listed for the same reason. Every
     * name passed as a literal to `getURL` / `getResourceUrl` anywhere in
     * `src/extension/` must ship and be listed.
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
        expect([...resolved].toSorted((a, b) => a.localeCompare(b))).toEqual(['gif-worker.js', 'page-world.js', 'regex-worker.js', 'tick-worker.js']);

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

    /**
     * The SHIPPED `tick-worker.js` as a real dedicated Worker, started the way
     * the background page starts a recording's pacer: `{ start }` in, one
     * `{ tick }` message per deadline out, the deadline numbers rising. A
     * worker that never ticks fails the test within its own bound (well inside
     * the runner's per-test timeout), and the worker is terminated either way.
     */
    it('runs the built tick-worker.js in a real Worker and gets its ticks', async () => {
        const worker = new Worker(path.resolve(RESOURCES_DIR, 'tick-worker.js'));
        let bound: ReturnType<typeof setTimeout> | undefined;
        try {
            const ticks = await new Promise<unknown[]>((resolve, reject) => {
                const got: unknown[] = [];
                // A hang guard only: three ticks at 5 ms come in a few tens of ms.
                // eslint-disable-next-line no-restricted-syntax -- a real Worker runs on real time, which no fake clock drives: this only bounds a worker that never ticks
                bound = setTimeout(() => {
                    reject(new Error(`tick-worker.js sent ${got.length.toString()} of 3 ticks within ${TICK_WORKER_BOUND_MS.toString()} ms`));
                }, TICK_WORKER_BOUND_MS);
                worker.addEventListener('message', (ev: MessageEvent) => {
                    got.push(ev.data);
                    if(got.length === 3) {
                        resolve(got);
                    }
                });
                worker.addEventListener('error', (ev: ErrorEvent) => {
                    reject(new Error(`tick-worker.js errored: ${ev.message}`));
                });
                worker.postMessage({ start: 5 });
            });
            const numbers = ticks.map(tick => (tick as { tick: number }).tick);
            expect(numbers.every(n => Number.isInteger(n) && n >= 1)).toBe(true);
            expect(numbers).toEqual(numbers.toSorted((a, b) => a - b));
            expect(new Set(numbers).size).toBe(3);
        } finally {
            clearTimeout(bound);
            worker.terminate();
        }
    });

    /**
     * The SHIPPED `gif-worker.js` as a real dedicated Worker, with the module
     * embedded in it, driven the way the background page drives a recording:
     * open, start, frames as they are captured (pixels, and a capture's PNG
     * for the capture pass), finish; the reply is a GIF of those frames.
     */
    it('runs the built gif-worker.js in a real Worker, with its embedded encoder module, and gets a GIF back', async () => {
        const worker = new Worker(path.resolve(RESOURCES_DIR, 'gif-worker.js'));
        try {
            const replies: unknown[] = [];
            const done = new Promise<ArrayBuffer>((resolve, reject) => {
                worker.addEventListener('message', (ev: MessageEvent) => {
                    replies.push(ev.data);
                    const reply = ev.data as { type: string, gif?: ArrayBuffer, message?: string };
                    if(reply.type === 'done' && reply.gif !== undefined) {
                        resolve(reply.gif);
                    } else if(reply.type === 'error') {
                        reject(new Error(`gif-worker.js replied error: ${reply.message ?? ''}`));
                    }
                });
                worker.addEventListener('error', (ev: ErrorEvent) => {
                    reject(new Error(`gif-worker.js errored: ${ev.message}`));
                });
            });
            worker.postMessage({ type: 'open', quality: 10, maxBytes: 50_000_000 });
            worker.postMessage({ type: 'start', width: 40, height: 30 });
            worker.postMessage({ type: 'frame', rgba: pageFrame(40, 30, 0).buffer, atCs: 0 });
            worker.postMessage({ type: 'frame', rgba: pageFrame(40, 30, 1).buffer, atCs: 20 });
            // A capture at twice the GIF's size, its PNG's buffer transferred: the module's capture pass takes it.
            const png = encodePng(pageFrame(80, 60, 2), 80, 60);
            const image = { png, size: { width: 80, height: 60 }, fit: { width: 40, height: 30 } };
            worker.postMessage({ type: 'frameImage', image, atCs: 40 }, [png.buffer]);
            worker.postMessage({ type: 'finish', endCs: 60 });
            const gif = decodeGif(new Uint8Array(await done));
            // Bun's Worker has no image APIs, so the worker says the page must decode.
            expect(replies.slice(0, 2)).toEqual([{ type: 'opened', decode: { available: false, missing: 'createImageBitmap' } }, { type: 'ok' }]);
            expect(replies.slice(2, 5)).toMatchObject([
                { type: 'added', fits: true, decodedBy: 'page' },
                { type: 'added', fits: true, decodedBy: 'page' },
                { type: 'added', fits: true, decodedBy: 'fused' },
            ]);
            expect([gif.width, gif.height]).toEqual([40, 30]);
            expect(gif.frames.map(f => f.delayCs)).toEqual([20, 20, 20]);
        } finally {
            worker.terminate();
        }
    });
});
