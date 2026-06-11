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
 *
 * Version resolution priority (first non-undefined wins):
 *   1. `options.version` — explicit override (used by tests)
 *   2. Git-derived version via `git describe --tags --dirty` — sanitized to a
 *      valid MV3 version string (1–4 dot-separated integers ≤ 65535 each).
 *   3. `package.json` `version` field — fallback for tarball checkouts that
 *      have no `.git` directory.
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

/** Returns `true` when every element of `components` is a valid MV3 version component (0–65535). */
function allValidMv3Components(components: number[]): boolean {
    for(const c of components) {
        if(!Number.isFinite(c) || c < 0 || c > 65_535) {
            return false;
        }
    }
    return true;
}

/**
 * Convert raw `git describe --tags --dirty` output to a valid Manifest V3
 * version string (1–4 dot-separated non-negative integers, each ≤ 65535).
 *
 * Rules:
 * - Strip a leading `v` if present.
 * - `2.1.0`                  → `2.1.0`     (clean tag)
 * - `2.1.0-3-g8267cae`       → `2.1.0.3`   (N commits past tag; N becomes 4th component)
 * - `2.1.0-3-g8267cae-dirty` → `2.1.0.3`   (dirty suffix has no MV3 numeric representation)
 * - `2.1.0-dirty`            → `2.1.0`      (dirty with no commit distance)
 * - `2.1.0-rc1`              → `2.1.0`      (pre-release suffix → drop; keep base numbers)
 * - Clamp commits-since-tag to 65535.
 * - If the base tag cannot be parsed as numeric X.Y.Z(.W) → return `undefined`.
 *
 * @param raw - Raw string from `git describe --tags --dirty`.
 * @returns A valid MV3 version string, or `undefined` if `raw` is unparseable.
 */
export function sanitizeGitDescribe(raw: string): string | undefined {
    // Strip optional leading 'v'
    const stripped = raw.startsWith('v') ? raw.slice(1) : raw;

    // git describe --dirty appends '-dirty' at the very end; strip it first.
    const withoutDirty = stripped.endsWith('-dirty') ? stripped.slice(0, -'-dirty'.length) : stripped;

    // After removing '-dirty', check for the '<tag>-<N>-g<sha>' suffix.
    // Pattern: optional trailing '-<number>-g<hex>' (commits-since-tag block).
    const commitDistanceMatch = /^([\d.]+(?:-[^-]+)*)-(\d+)-g[0-9a-f]+$/i.exec(withoutDirty);

    let baseStr: string;
    let commitDistance: number | undefined;

    if(commitDistanceMatch === null) {
        // No commit-distance block; everything is the tag (possibly with a
        // pre-release suffix like '-rc1').
        baseStr = withoutDirty;
    } else {
        // e.g. '2.1.0-3-g8267cae' → base='2.1.0', distance=3
        baseStr = commitDistanceMatch[1] ?? '';
        commitDistance = Number.parseInt(commitDistanceMatch[2] ?? '0', 10);
    }

    // Extract only leading numeric dot-separated components from the base.
    // This handles pre-release suffixes like '2.1.0-rc1' → keep '2.1.0'.
    const numericMatch = /^(\d+(?:\.\d+)*)/.exec(baseStr);
    if(numericMatch === null) {
        return undefined;
    }
    const numericPart = numericMatch[1] ?? '';

    const components = numericPart.split('.').map(s => Number.parseInt(s, 10));

    // Validate each base component is a non-negative integer ≤ 65535.
    if(!allValidMv3Components(components)) {
        return undefined;
    }

    // Cap to 4 components before appending the commit distance.
    const baseComponents = components.slice(0, 4);

    if(commitDistance !== undefined && commitDistance > 0 && baseComponents.length < 4) {
        // Append commit distance as the next component.
        baseComponents.push(Math.min(commitDistance, 65_535));
    }
    // If already 4 components, the distance has nowhere to go — drop it
    // (the 4-component base already distinguishes the build).

    if(baseComponents.length === 0) {
        return undefined;
    }

    return baseComponents.join('.');
}

/**
 * Run `git describe --tags --dirty` in `cwd` and return the sanitized MV3
 * version string, or `undefined` if git is unavailable / not a git repo /
 * the output can't be parsed.
 */
async function deriveVersionFromGit(cwd: string): Promise<string | undefined> {
    try {
        const proc = Bun.spawn({
            cmd:    ['git', 'describe', '--tags', '--dirty'],
            cwd,
            stdout: 'pipe',
            stderr: 'pipe',
        });
        const exitCode = await proc.exited;
        if(exitCode !== 0) {
            return undefined;
        }
        const stdout = await new Response(proc.stdout).text();
        const raw = stdout.trim();
        if(raw.length === 0) {
            return undefined;
        }
        return sanitizeGitDescribe(raw);
    } catch{
        // git binary missing, or spawn failed for any other reason.
        return undefined;
    }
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

    let version: string;
    let versionSource: string;

    if(options.version === undefined) {
        const gitVersion = await deriveVersionFromGit(repoRoot);
        if(gitVersion === undefined) {
            version = await readPackageVersion(path.resolve(repoRoot, 'package.json'));
            versionSource = 'package.json (fallback)';
        } else {
            version = gitVersion;
            versionSource = 'git';
        }
    } else {
        version = options.version;
        versionSource = 'explicit override';
    }

    console.log(`[build-manifest] version: ${version} (source: ${versionSource})`);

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
