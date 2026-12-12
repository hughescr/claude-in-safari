/**
 * Build step: compile the `gif_creator` GIF encoder (the Rust crate in
 * `wasm/gif-encoder/`) to WebAssembly.
 *
 * `cargo build --release --locked --target wasm32-unknown-unknown`, run in the
 * crate's directory so `rust-toolchain.toml` picks the pinned toolchain (rustup
 * installs it, with the target, on first use). The output goes under
 * `node_modules/.cache/csc-build/cargo-target/` (untracked); the extension
 * build embeds the module in `gif-worker.js` (`tools/build-extension.ts`), and
 * the unit tests load it from here (`tests/helpers/gif-wasm.ts`). When nothing
 * changed, cargo does nothing.
 *
 * ## The compiler is the pinned one, or the build fails
 *
 * Only rustup's `cargo` reads `rust-toolchain.toml`; a `cargo` from another
 * source (a Homebrew `rust` formula, a distro package) builds with whatever
 * compiler it carries, and the module would differ from one machine to the
 * next. So before building, the `rustc` that will run (the one beside the
 * chosen `cargo`), asked `rustc -vV` in the crate's directory, must report the
 * release and the commit the pin names in `rust-toolchain.toml`
 * ({@link readToolchainPin}, {@link toolchainMismatch}); anything else fails
 * the build with a message saying what was found and what to install.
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
 * profile), so the usual install locations are searched as well as `PATH`
 * ({@link cargoCandidates}): rustup's own (`$CARGO_HOME/bin`, `~/.cargo/bin`,
 * Homebrew's rustup at `/opt/homebrew/opt/rustup/bin`) come first, so a rustup
 * `cargo` is chosen over a bare one when both exist; then the `cargo` on
 * `PATH`, then Homebrew's and `/usr/local`'s bin directories. The chosen
 * directory is put first on the build's `PATH`, so the rustup proxies find
 * each other.
 */

import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CRATE_DIR = path.resolve(REPO_ROOT, 'wasm/gif-encoder');
const TOOLCHAIN_FILE = path.resolve(CRATE_DIR, 'rust-toolchain.toml');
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

/** The compiler `rust-toolchain.toml` pins: an exact release and the commit it was built from. */
export interface ToolchainPin {
    release: string
    commit:  string
}

/** What `rustc -vV` reports of the compiler it is. */
export interface RustcVersion {
    release: string
    commit:  string
}

/**
 * The pin in the text of `rust-toolchain.toml`: its `channel`, which must be
 * an exact release (`1.99.1`), and the commit hash in its
 * `# rustc-commit-hash: <40 hex digits>` comment. Throws when either is
 * missing or the channel is not an exact release.
 */
export function readToolchainPin(toml: string): ToolchainPin {
    const channel = /^channel\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
    const commit = /^#\s*rustc-commit-hash:\s*([0-9a-f]{40})\s*$/m.exec(toml)?.[1];
    if(channel === undefined || !/^\d+\.\d+\.\d+$/.test(channel)) {
        throw new WasmBuildError(
            `wasm/gif-encoder/rust-toolchain.toml must pin an exact release as its channel (found: ${channel ?? 'no channel'}).`
        );
    }
    if(commit === undefined) {
        throw new WasmBuildError(
            'wasm/gif-encoder/rust-toolchain.toml must name the pinned compiler\'s commit in a line '
            + '`# rustc-commit-hash: <40 hex digits>` (`rustc -vV` prints it).'
        );
    }
    return { release: channel, commit };
}

/** The release and commit in the output of `rustc -vV`; `undefined` when it has neither. */
export function parseRustcVersion(output: string): RustcVersion | undefined {
    const release = /^release: (\S+)$/m.exec(output)?.[1];
    const commit = /^commit-hash: (\S+)$/m.exec(output)?.[1];
    return release === undefined || commit === undefined ? undefined : { release, commit };
}

/**
 * Why the compiler `rustc` (reporting `reported`) is not the pinned one, as an
 * error message; `undefined` when it is exactly the pin.
 */
export function toolchainMismatch(pin: ToolchainPin, reported: RustcVersion | undefined, rustc: string): string | undefined {
    if(reported === undefined) {
        return `\`${rustc} -vV\` did not report a release and a commit. ${INSTALL_HINT}`;
    }
    if(reported.release === pin.release && reported.commit === pin.commit) {
        return undefined;
    }
    return [
        `The Rust compiler the build would use (${rustc}, run in wasm/gif-encoder) is release ${reported.release}, commit ${reported.commit};`,
        `wasm/gif-encoder/rust-toolchain.toml pins release ${pin.release}, commit ${pin.commit}.`,
        'A cargo that is not rustup\'s (a Homebrew `rust` formula\'s, for one) ignores rust-toolchain.toml.',
        'Install rustup and put its bin directory (~/.cargo/bin, or /opt/homebrew/opt/rustup/bin for Homebrew\'s) first on PATH.',
        INSTALL_HINT,
    ].join(' ');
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

/**
 * Where a `cargo` may be, best first: rustup's own locations, then the one on
 * `PATH` (`onPath`, `null` when none), then the package managers' bin
 * directories (a `cargo` there may not read `rust-toolchain.toml`).
 */
export function cargoCandidates(env: NodeJS.ProcessEnv, onPath: string | null): string[] {
    const candidates = [
        path.join(cargoHome(env), 'bin/cargo'),
        path.join(env.HOME ?? homedir(), '.cargo/bin/cargo'),
        '/opt/homebrew/opt/rustup/bin/cargo',
        ...onPath === null ? [] : [onPath],
        '/opt/homebrew/bin/cargo',
        '/usr/local/bin/cargo',
    ];
    return [...new Set(candidates)];
}

/** The seams of {@link findCargo}; the defaults are the real file system and `PATH` lookup. */
export interface FindCargoDeps {
    executable: (file: string) => Promise<boolean>
    which:      (name: string, env: NodeJS.ProcessEnv) => string | null
}

const REAL_FIND_CARGO_DEPS: FindCargoDeps = {
    executable: isExecutable,
    which:      (name, env) => Bun.which(name, { PATH: env.PATH ?? '' }),
};

/** The `cargo` to run: the first of {@link cargoCandidates} that is executable. */
export async function findCargo(env: NodeJS.ProcessEnv = process.env, deps: FindCargoDeps = REAL_FIND_CARGO_DEPS): Promise<string | undefined> {
    const candidates = cargoCandidates(env, deps.which('cargo', env));
    const found = await Promise.all(candidates.map(file => deps.executable(file)));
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

/**
 * The toolchain's sysroot and commit hash, asked of `rustc` in the crate's
 * directory (the compiler the build will use), after checking it is the pinned
 * one ({@link toolchainMismatch}).
 */
async function pinnedToolchain(rustc: string, env: Record<string, string | undefined>): Promise<{ sysroot: string, commit: string }> {
    const pin = readToolchainPin(await Bun.file(TOOLCHAIN_FILE).text());
    const sysroot = await run([rustc, '--print', 'sysroot'], env);
    const version = await run([rustc, '-vV'], env);
    if(sysroot.exitCode !== 0 || version.exitCode !== 0) {
        throw new WasmBuildError(`rustc did not report its toolchain:\n${sysroot.stderr}${version.stderr}\n${INSTALL_HINT}`);
    }
    const mismatch = toolchainMismatch(pin, parseRustcVersion(version.stdout), rustc);
    if(mismatch !== undefined) {
        throw new WasmBuildError(mismatch);
    }
    // The compiler's commit is the pin's.
    return { sysroot: sysroot.stdout.trim(), commit: pin.commit };
}

/**
 * Build the encoder module (a no-op when nothing changed) and return its path.
 * Throws {@link WasmBuildError} naming what to install when there is no Rust
 * toolchain or the compiler is not the pinned one, and with cargo's output
 * when the build fails.
 */
export async function buildGifEncoderWasm(env: NodeJS.ProcessEnv = process.env): Promise<string> {
    const cargo = await findCargo(env);
    if(cargo === undefined) {
        throw new WasmBuildError(
            'cargo was not found in $CARGO_HOME/bin, ~/.cargo/bin, /opt/homebrew/opt/rustup/bin, on PATH, '
            + `/opt/homebrew/bin or /usr/local/bin. ${INSTALL_HINT}`
        );
    }
    const binDir = path.dirname(cargo);
    const rustc = path.join(binDir, 'rustc');
    const childEnv = { ...env, PATH: [binDir, env.PATH].filter(Boolean).join(path.delimiter) };
    const { sysroot, commit } = await pinnedToolchain(await isExecutable(rustc) ? rustc : 'rustc', childEnv);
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
