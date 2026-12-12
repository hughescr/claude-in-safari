/**
 * Build step: compile the `gif_creator` GIF encoder (the Rust crate in
 * `wasm/gif-encoder/`) to WebAssembly.
 *
 * `cargo build --release --locked --target wasm32-unknown-unknown`, run in the
 * crate's directory so `rust-toolchain.toml` picks the pinned toolchain (rustup
 * installs it, with the target, on first use). The output goes under
 * `node_modules/.cache/csc-build/cargo-target/` (untracked); the extension
 * build copies the module into `app/Extension/Resources/` as
 * `gif-encoder.wasm`, and the unit tests load it from here
 * (`tests/helpers/gif-wasm.ts`). When nothing changed, cargo does nothing.
 *
 * ## Same bytes on every machine
 *
 * rustc writes source paths into the module (panic locations). They are
 * remapped to fixed prefixes, so the module does not depend on where the
 * checkout, the cargo home or the toolchain lives:
 *
 *   - the repository → `/csc`;
 *   - the cargo home (crate sources) → `/cargo`;
 *   - the toolchain's `rust-src` copy of the standard library → the
 *     `/rustc/<commit>` prefix rustc uses when `rust-src` is not installed.
 *
 * The flags go in `CARGO_ENCODED_RUSTFLAGS`, which takes precedence over any
 * `RUSTFLAGS` or cargo config the environment sets.
 *
 * ## Flags live here only
 *
 * This file is the one place the build flags are set: `bun run build`, the
 * Xcode pre-build phase and the unit tests (`tests/helpers/gif-wasm.ts`) all
 * call {@link buildGifEncoderWasm}, so they produce the same module. A bare
 * `cargo build` skips them (no path remapping, no SIMD) and does not. The
 * module is built with WebAssembly SIMD (`+simd128`, Safari 16.4 and later; the
 * app targets Safari 27); `cargo test`, which runs on the host, is unaffected.
 *
 * ## Finding cargo
 *
 * Xcode runs the build from a Run Script phase with a minimal `PATH` (no shell
 * profile), so when `cargo` is not on `PATH` the usual install locations are
 * tried: `$CARGO_HOME/bin`, `~/.cargo/bin` (rustup.rs), and Homebrew's rustup
 * (`/opt/homebrew/opt/rustup/bin`) and bin directories. Its directory is put
 * first on the build's `PATH`, so the rustup proxies find each other.
 */

import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CRATE_DIR = path.resolve(REPO_ROOT, 'wasm/gif-encoder');
const CARGO_TARGET_DIR = path.resolve(REPO_ROOT, 'node_modules/.cache/csc-build/cargo-target');
const WASM_TARGET = 'wasm32-unknown-unknown';

/** Where cargo writes the module. */
const WASM_OUTPUT = path.resolve(CARGO_TARGET_DIR, WASM_TARGET, 'release/gif_encoder.wasm');

/** What to do when the Rust toolchain is missing or incomplete. */
const INSTALL_HINT = [
    'The gif_creator encoder (wasm/gif-encoder) is Rust compiled to WebAssembly.',
    'Install rustup (https://rustup.rs, or `brew install rustup`); the toolchain and the',
    'wasm32-unknown-unknown target that wasm/gif-encoder/rust-toolchain.toml names install on first use,',
    'or with `rustup toolchain install` run in wasm/gif-encoder.',
].join(' ');

/** A failed step of the wasm build. */
export class WasmBuildError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WasmBuildError';
    }
}

async function isExecutable(file: string): Promise<boolean> {
    try {
        await access(file, constants.X_OK);
        return true;
    } catch{
        return false;
    }
}

/** The cargo home: `$CARGO_HOME`, else `~/.cargo`. */
function cargoHome(env: NodeJS.ProcessEnv): string {
    return env.CARGO_HOME ?? path.join(env.HOME ?? homedir(), '.cargo');
}

/** The `cargo` to run: the one on `PATH`, else the first in the usual install locations. */
export async function findCargo(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
    const onPath = Bun.which('cargo', { PATH: env.PATH ?? '' });
    if(onPath !== null) {
        return onPath;
    }
    const candidates = [
        path.join(cargoHome(env), 'bin/cargo'),
        path.join(env.HOME ?? homedir(), '.cargo/bin/cargo'),
        '/opt/homebrew/opt/rustup/bin/cargo',
        '/opt/homebrew/bin/cargo',
        '/usr/local/bin/cargo',
    ];
    const found = await Promise.all(candidates.map(file => isExecutable(file)));
    return candidates.find((_, i) => found[i] === true);
}

interface RunResult {
    exitCode: number
    stdout:   string
    stderr:   string
}

async function run(cmd: readonly string[], env: Record<string, string | undefined>): Promise<RunResult> {
    const proc = Bun.spawn({ cmd: [...cmd], cwd: CRATE_DIR, env, stdout: 'pipe', stderr: 'pipe' });
    const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
}

/** The toolchain's sysroot and commit hash, asked of the `rustc` beside `cargo` (the pinned toolchain). */
async function toolchainInfo(rustc: string, env: Record<string, string | undefined>): Promise<{ sysroot: string, commit: string }> {
    const sysroot = await run([rustc, '--print', 'sysroot'], env);
    const version = await run([rustc, '-vV'], env);
    const commit = /^commit-hash: (\S+)$/m.exec(version.stdout)?.[1];
    if(sysroot.exitCode !== 0 || version.exitCode !== 0 || commit === undefined) {
        throw new WasmBuildError(`rustc did not report its toolchain:\n${sysroot.stderr}${version.stderr}\n${INSTALL_HINT}`);
    }
    return { sysroot: sysroot.stdout.trim(), commit };
}

/**
 * Build the encoder module (a no-op when nothing changed) and return its path.
 * Throws {@link WasmBuildError} naming what to install when there is no Rust
 * toolchain, and with cargo's output when the build fails.
 */
export async function buildGifEncoderWasm(env: NodeJS.ProcessEnv = process.env): Promise<string> {
    const cargo = await findCargo(env);
    if(cargo === undefined) {
        throw new WasmBuildError(
            'cargo was not found on PATH, in $CARGO_HOME/bin, ~/.cargo/bin, /opt/homebrew/opt/rustup/bin, '
            + `/opt/homebrew/bin or /usr/local/bin. ${INSTALL_HINT}`
        );
    }
    const binDir = path.dirname(cargo);
    const rustc = path.join(binDir, 'rustc');
    const childEnv = { ...env, PATH: [binDir, env.PATH].filter(Boolean).join(path.delimiter) };
    const { sysroot, commit } = await toolchainInfo(await isExecutable(rustc) ? rustc : 'rustc', childEnv);
    const rustflags = [
        '-Ctarget-feature=+simd128',
        `--remap-path-prefix=${REPO_ROOT}=/csc`,
        `--remap-path-prefix=${cargoHome(env)}=/cargo`,
        `--remap-path-prefix=${path.join(sysroot, 'lib/rustlib/src/rust')}=/rustc/${commit}`,
    ];
    const build = await run(
        [cargo, 'build', '--release', '--locked', '--target', WASM_TARGET],
        { ...childEnv, CARGO_TARGET_DIR, CARGO_ENCODED_RUSTFLAGS: rustflags.join('\u001F') }
    );
    if(build.exitCode !== 0) {
        throw new WasmBuildError(`cargo build of wasm/gif-encoder failed (exit ${build.exitCode.toString()}):\n${build.stderr}\n${INSTALL_HINT}`);
    }
    return WASM_OUTPUT;
}
