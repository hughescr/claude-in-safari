import { describe, expect, it } from 'bun:test';
import {
    WasmBuildError,
    cargoCandidates,
    findCargo,
    parseRustcVersion,
    readToolchainPin,
    toolchainMismatch
} from '../../tools/build-wasm';

const COMMIT = '58cf8f9c35b355199727627d07ae34a4e2846d67';

const PIN_TOML = [
    '# A comment.',
    `# rustc-commit-hash: ${COMMIT}`,
    '[toolchain]',
    'channel = "1.99.1"',
    'profile = "minimal"',
    'targets = ["wasm32-unknown-unknown"]',
].join('\n');

const RUSTC_VV = [
    'rustc 1.99.1 (58cf8f9c3 2026-10-13)',
    'binary: rustc',
    `commit-hash: ${COMMIT}`,
    'commit-date: 2026-10-13',
    'host: aarch64-apple-darwin',
    'release: 1.99.1',
    'LLVM version: 23.1.1',
].join('\n');

describe('readToolchainPin', () => {
    it('reads the channel and the commit hash from rust-toolchain.toml', () => {
        expect(readToolchainPin(PIN_TOML)).toEqual({ release: '1.99.1', commit: COMMIT });
    });

    it('reads the checked-in rust-toolchain.toml', async () => {
        const toml = await Bun.file(new URL('../../wasm/gif-encoder/rust-toolchain.toml', import.meta.url)).text();
        const pin = readToolchainPin(toml);
        expect(pin.release).toMatch(/^\d+\.\d+\.\d+$/);
        expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
    });

    it('refuses a channel that is not an exact release', () => {
        for(const channel of ['stable', 'nightly', '1.99', 'beta-2026-01-01']) {
            expect(() => readToolchainPin(PIN_TOML.replace('1.99.1', channel))).toThrow(/pin an exact release/);
        }
    });

    it('refuses a file with no channel, and one with no commit hash or a malformed one', () => {
        expect(() => readToolchainPin('[toolchain]\nprofile = "minimal"')).toThrow(WasmBuildError);
        expect(() => readToolchainPin(PIN_TOML.replace(/^# rustc-commit-hash.*$/m, ''))).toThrow(/rustc-commit-hash/);
        expect(() => readToolchainPin(PIN_TOML.replace(COMMIT, '58cf8f9c3'))).toThrow(/rustc-commit-hash/);
    });
});

describe('parseRustcVersion', () => {
    it('reads the release and the commit from `rustc -vV`', () => {
        expect(parseRustcVersion(RUSTC_VV)).toEqual({ release: '1.99.1', commit: COMMIT });
    });

    it('is undefined for output that has no release or no commit', () => {
        expect(parseRustcVersion('')).toBeUndefined();
        expect(parseRustcVersion('release: 1.99.1')).toBeUndefined();
        expect(parseRustcVersion(`commit-hash: ${COMMIT}`)).toBeUndefined();
    });
});

describe('toolchainMismatch', () => {
    const pin = { release: '1.99.1', commit: COMMIT };

    it('accepts exactly the pinned release and commit', () => {
        expect(toolchainMismatch(pin, { release: '1.99.1', commit: COMMIT }, 'rustc')).toBeUndefined();
    });

    it('names both when the release differs (a Homebrew rust formula ignores rust-toolchain.toml)', () => {
        const message = toolchainMismatch(pin, { release: '1.95.0', commit: 'a'.repeat(40) }, '/opt/homebrew/bin/rustc');
        expect(message).toContain('/opt/homebrew/bin/rustc');
        expect(message).toContain('release 1.95.0');
        expect(message).toContain('pins release 1.99.1');
        expect(message).toContain('ignores rust-toolchain.toml');
        expect(message).toContain('rustup');
    });

    it('refuses the right release built from another commit', () => {
        expect(toolchainMismatch(pin, { release: '1.99.1', commit: 'b'.repeat(40) }, 'rustc')).toContain(`commit ${'b'.repeat(40)}`);
    });

    it('refuses a compiler that reports no version', () => {
        expect(toolchainMismatch(pin, undefined, 'rustc')).toContain('did not report a release and a commit');
    });
});

describe('cargoCandidates', () => {
    const env = { HOME: '/home/u', CARGO_HOME: '/opt/cargo' };

    it('puts rustup\'s locations before the cargo on PATH, and the package managers\' after it', () => {
        expect(cargoCandidates(env, '/usr/bin/cargo')).toEqual([
            '/opt/cargo/bin/cargo',
            '/home/u/.cargo/bin/cargo',
            '/opt/homebrew/opt/rustup/bin/cargo',
            '/usr/bin/cargo',
            '/opt/homebrew/bin/cargo',
            '/usr/local/bin/cargo',
        ]);
    });

    it('lists a place once, whichever way it is found', () => {
        expect(cargoCandidates({ HOME: '/home/u' }, '/home/u/.cargo/bin/cargo')).toEqual([
            '/home/u/.cargo/bin/cargo',
            '/opt/homebrew/opt/rustup/bin/cargo',
            '/opt/homebrew/bin/cargo',
            '/usr/local/bin/cargo',
        ]);
        expect(cargoCandidates({ HOME: '/home/u' }, null)).toHaveLength(4);
    });
});

describe('findCargo', () => {
    const env = { HOME: '/home/u', PATH: '/brew/bin' };

    /** Finding cargo where the executables are `existing`, and `which` answers `onPath`. */
    function find(existing: readonly string[], onPath: string | null): Promise<string | undefined> {
        return findCargo(env, {
            executable: file => Promise.resolve(existing.includes(file)),
            which:      () => onPath,
        });
    }

    it('prefers a rustup cargo over a bare one on PATH when both exist', async () => {
        expect(await find(['/brew/bin/cargo', '/home/u/.cargo/bin/cargo'], '/brew/bin/cargo')).toBe('/home/u/.cargo/bin/cargo');
        expect(await find(['/brew/bin/cargo', '/opt/homebrew/opt/rustup/bin/cargo'], '/brew/bin/cargo')).toBe('/opt/homebrew/opt/rustup/bin/cargo');
    });

    it('uses the cargo on PATH when there is no rustup one, and a package manager\'s when nothing else', async () => {
        expect(await find(['/brew/bin/cargo', '/usr/local/bin/cargo'], '/brew/bin/cargo')).toBe('/brew/bin/cargo');
        expect(await find(['/usr/local/bin/cargo'], null)).toBe('/usr/local/bin/cargo');
    });

    it('is undefined when there is no cargo anywhere', async () => {
        expect(await find([], null)).toBeUndefined();
    });
});
