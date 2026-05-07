/* eslint-disable no-console -- CLI build tool whose purpose is to report progress to stdout */
/**
 * Build step: generate `app/Extension/Resources/manifest.json` from the
 * canonical TS manifest module.
 *
 * Why a build step at all? `manifest.ts` is the single source of truth (typed,
 * commentable, importable). Safari packs the extension as a directory tree, so
 * the manifest must live on disk as JSON. This tool bridges the two: it reads
 * the package version, asks `buildManifest()` for the manifest object, and
 * writes the JSON with stable two-space indentation so diffs are reviewable.
 *
 * Idempotent: re-running with no changes produces byte-identical output.
 */

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { buildManifest } from '../src/extension/manifest';

interface PackageJsonShape {
    version: string
}

async function readPackageVersion(packageJsonPath: string): Promise<string> {
    const file = Bun.file(packageJsonPath);
    const pkg = await file.json() as PackageJsonShape;
    if(typeof pkg.version !== 'string' || pkg.version.length === 0) {
        throw new Error(`package.json at ${packageJsonPath} has no usable "version" field`);
    }
    return pkg.version;
}

export interface BuildManifestRunOptions {
    /** Repo root containing `package.json`. Defaults to the directory two levels above this file (i.e. the project root). */
    repoRoot?:   string
    /** Output path for `manifest.json`. Defaults to `<repoRoot>/app/Extension/Resources/manifest.json`. */
    outputPath?: string
    /** Override the version (skips reading `package.json`). */
    version?:    string
}

/**
 * Programmatic entry. The CLI wrapper at the bottom calls this with defaults;
 * tests can call it with overrides to point at a fixture tree.
 */
export async function runBuildManifest(options: BuildManifestRunOptions = {}): Promise<{ outputPath: string, bytes: number }> {
    const repoRoot = options.repoRoot ?? path.resolve(import.meta.dir, '..');
    const outputPath = options.outputPath ?? path.resolve(repoRoot, 'app/Extension/Resources/manifest.json');
    const version = options.version ?? await readPackageVersion(path.resolve(repoRoot, 'package.json'));

    const manifest = buildManifest({ version });
    const json = `${JSON.stringify(manifest, null, 2)}\n`;

    await mkdir(path.dirname(outputPath), { recursive: true });
    await Bun.write(outputPath, json);

    return { outputPath, bytes: Buffer.byteLength(json, 'utf8') };
}

const isMain = import.meta.path === Bun.main;
if(isMain) {
    const { outputPath, bytes } = await runBuildManifest();
    console.log(`[build-manifest] wrote ${outputPath} (${bytes} bytes)`);
}
