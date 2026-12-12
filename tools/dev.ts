/* eslint-disable no-console -- CLI build tool whose purpose is to report progress to stdout */
/**
 * Watch-mode development build.
 *
 * Bun.build doesn't expose a first-class watch API today, so we shell-watch
 * the source tree using Node's `fs.watch` (Bun ships the same API). On any
 * change under `src/extension/**`, to the GIF encoder crate
 * (`wasm/gif-encoder/src/**`, `Cargo.toml`) or to `package.json` we re-run
 * the production build (`tools/build.ts`). The manifest step is cheap; the
 * bundle step is a few tens of milliseconds, and cargo does nothing when the
 * crate is unchanged — fast enough that a debounce of 50 ms keeps the UX
 * snappy while collapsing burst saves into a single rebuild.
 *
 * For interactive development this is sufficient: re-run, reload the
 * extension in Safari (Develop → Web Extension Background Pages, or Reload
 * in Safari's extension settings). A live-reload protocol would be a
 * future enhancement.
 */

import { watch } from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const WATCH_TARGETS = [
    path.resolve(REPO_ROOT, 'src/extension'),
    path.resolve(REPO_ROOT, 'wasm/gif-encoder/src'),
    path.resolve(REPO_ROOT, 'wasm/gif-encoder/Cargo.toml'),
    path.resolve(REPO_ROOT, 'package.json'),
];

const DEBOUNCE_MS = 50;

let pending: ReturnType<typeof setTimeout> | undefined;
let runningBuild: Promise<void> | undefined;

async function runBuild(): Promise<void> {
    const proc = Bun.spawn({
        cmd:    ['bun', 'run', path.resolve(REPO_ROOT, 'tools/build.ts')],
        stdout: 'inherit',
        stderr: 'inherit',
        cwd:    REPO_ROOT,
    });
    const code = await proc.exited;
    if(code !== 0) {
        console.error(`[dev] build exited with code ${code}`);
    }
}

function scheduleBuild(): void {
    if(pending !== undefined) {
        clearTimeout(pending);
    }
    pending = setTimeout(() => {
        pending = undefined;
        const previous = runningBuild ?? Promise.resolve();
        runningBuild = previous.then(runBuild).catch((err: unknown) => {
            console.error('[dev] build error:', err instanceof Error ? err.stack ?? err.message : err);
        });
    }, DEBOUNCE_MS);
}

console.log('[dev] initial build…');
await runBuild();

console.log(`[dev] watching ${WATCH_TARGETS.length} target(s); Ctrl+C to stop`);
for(const target of WATCH_TARGETS) {
    watch(target, { recursive: true }, (eventType, filename) => {
        if(typeof filename === 'string' && filename.endsWith('~')) {
            return;
        }
        console.log(`[dev] ${eventType}: ${filename ?? target}`);
        scheduleBuild();
    });
}
