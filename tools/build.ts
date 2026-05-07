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

import { runBuildExtension } from './build-extension';
import { runBuildManifest } from './build-manifest';

function formatKB(bytes: number): string {
    return `${(bytes / 1024).toFixed(1)} KB`;
}

async function main(): Promise<void> {
    console.log('[build] step 1/2: manifest');
    const manifest = await runBuildManifest();
    console.log(`[build]  wrote ${manifest.outputPath} (${manifest.bytes} bytes)`);

    console.log('[build] step 2/2: extension bundles');
    const ext = await runBuildExtension();
    for(const a of ext.artifacts) {
        console.log(`[build]  ${a.path}  ${formatKB(a.bytes)}`);
    }
    console.log(`[build] done — ${ext.artifacts.length + 1} files, ${formatKB(ext.totalBytes + manifest.bytes)} total`);
}

await main();
