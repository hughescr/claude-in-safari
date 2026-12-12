/* eslint-disable no-console -- CLI build tool whose purpose is to report progress to stdout */
/**
 * Top-level build entry: runs the manifest writer and the bundler in order.
 *
 * Order matters only because the manifest is a tiny, fast step that fails
 * cleanly if `package.json` is malformed; running it first surfaces config
 * problems before paying the cost of a bundle. If either step throws, the
 * thrown error propagates out of this module — Bun's CLI prints the stack
 * and exits non-zero, which is what CI / pre-commit hooks expect.
 */

import path from 'node:path';
import { runBuildExtension } from './build-extension';
import { runBuildManifest } from './build-manifest';
import { pruneStaleOutputs } from './prune-outputs';

/** The generated extension tree the build writes and Xcode packages. */
const RESOURCES_DIR = path.resolve(import.meta.dir, '../app/Extension/Resources');

function formatKB(bytes: number): string {
    return `${(bytes / 1024).toFixed(1)} KB`;
}

async function main(): Promise<void> {
    console.log('[build] step 1/3: manifest');
    const manifest = await runBuildManifest();
    console.log(`[build]  wrote ${manifest.outputPath} (${manifest.bytes} bytes)`);

    console.log('[build] step 2/3: extension bundles');
    const ext = await runBuildExtension();
    for(const a of ext.artifacts) {
        console.log(`[build]  ${a.path}  ${formatKB(a.bytes)}`);
    }

    console.log('[build] step 3/3: remove outputs of earlier builds');
    const written = new Set([manifest.outputPath, ...ext.artifacts.map(a => a.path)]);
    for(const stale of await pruneStaleOutputs(RESOURCES_DIR, written)) {
        console.log(`[build]  removed ${stale}`);
    }
    console.log(`[build] done — ${ext.artifacts.length + 1} files, ${formatKB(ext.totalBytes + manifest.bytes)} total`);
}

await main();
