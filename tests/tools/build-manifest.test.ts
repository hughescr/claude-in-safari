/* eslint-disable sonarjs/no-hardcoded-ip -- version strings like "1.2.3.4" are MV3 version numbers, not IP addresses */
import { describe, expect, it } from 'bun:test';
import { buildManifest } from '../../src/extension/manifest';
import { sanitizeGitDescribe } from '../../tools/build-manifest';

describe('sanitizeGitDescribe', () => {
    describe('clean tags (no commit distance)', () => {
        it('returns the tag as-is for a simple clean tag', () => {
            expect(sanitizeGitDescribe('2.1.0')).toBe('2.1.0');
        });

        it('strips a leading v from a clean tag', () => {
            expect(sanitizeGitDescribe('v2.1.0')).toBe('2.1.0');
        });

        it('handles a single-component version', () => {
            expect(sanitizeGitDescribe('3')).toBe('3');
        });

        it('handles a two-component version', () => {
            expect(sanitizeGitDescribe('1.0')).toBe('1.0');
        });

        it('handles a four-component version', () => {
            expect(sanitizeGitDescribe('1.2.3.4')).toBe('1.2.3.4');
        });
    });

    describe('dirty suffix (no commit distance)', () => {
        it('drops -dirty suffix from a clean tag', () => {
            expect(sanitizeGitDescribe('2.1.0-dirty')).toBe('2.1.0');
        });

        it('drops -dirty from a v-prefixed clean tag', () => {
            expect(sanitizeGitDescribe('v2.1.0-dirty')).toBe('2.1.0');
        });
    });

    describe('commit distance (N commits past tag)', () => {
        it('converts commits-since-tag to a 4th numeric component', () => {
            expect(sanitizeGitDescribe('2.1.0-3-g8267cae')).toBe('2.1.0.3');
        });

        it('handles a v-prefixed tag with commit distance', () => {
            expect(sanitizeGitDescribe('v2.1.0-3-g8267cae')).toBe('2.1.0.3');
        });

        it('uses the exact commit count as the 4th component', () => {
            expect(sanitizeGitDescribe('1.0.0-100-gabcdef0')).toBe('1.0.0.100');
        });

        it('uses commit distance 1 as the 4th component', () => {
            expect(sanitizeGitDescribe('0.0.1-1-g0000001')).toBe('0.0.1.1');
        });
    });

    describe('dirty suffix with commit distance', () => {
        it('drops -dirty from a tag with commit distance', () => {
            expect(sanitizeGitDescribe('2.1.0-3-g8267cae-dirty')).toBe('2.1.0.3');
        });

        it('drops -dirty from a v-prefixed tag with commit distance', () => {
            expect(sanitizeGitDescribe('v2.1.0-3-g8267cae-dirty')).toBe('2.1.0.3');
        });
    });

    describe('pre-release suffix', () => {
        it('reduces a pre-release tag to numeric components only', () => {
            expect(sanitizeGitDescribe('2.1.0-rc1')).toBe('2.1.0');
        });

        it('reduces a v-prefixed pre-release tag to numeric components only', () => {
            expect(sanitizeGitDescribe('v2.1.0-rc1')).toBe('2.1.0');
        });

        it('reduces a pre-release tag with dirty suffix', () => {
            expect(sanitizeGitDescribe('2.1.0-rc1-dirty')).toBe('2.1.0');
        });
    });

    describe('clamping', () => {
        it('clamps commits-since-tag to 65535', () => {
            expect(sanitizeGitDescribe('1.0.0-70000-gabcdef0')).toBe('1.0.0.65535');
        });

        it('passes through a component exactly at 65535', () => {
            expect(sanitizeGitDescribe('65535.65535.65535')).toBe('65535.65535.65535');
        });

        it('returns undefined when a base component exceeds 65535', () => {
            expect(sanitizeGitDescribe('65536.0.0')).toBeUndefined();
        });

        it('caps to 4 components even when tag already has 4 and there is commit distance', () => {
            // With 4 base components there is no room for the 5th; distance is dropped.
            expect(sanitizeGitDescribe('1.2.3.4-5-gabcdef0')).toBe('1.2.3.4');
        });
    });

    describe('unparseable input → undefined', () => {
        it('returns undefined for a non-numeric tag', () => {
            expect(sanitizeGitDescribe('nightly-build')).toBeUndefined();
        });

        it('returns undefined for an empty string', () => {
            expect(sanitizeGitDescribe('')).toBeUndefined();
        });

        it('returns undefined for a bare v with no numbers', () => {
            expect(sanitizeGitDescribe('v')).toBeUndefined();
        });

        it('returns undefined for a tag whose first component exceeds 65535', () => {
            expect(sanitizeGitDescribe('100000.0.0')).toBeUndefined();
        });
    });

    describe('boundary values', () => {
        it('accepts 0.0.0', () => {
            expect(sanitizeGitDescribe('0.0.0')).toBe('0.0.0');
        });

        it('accepts 65535.65535.65535.65535', () => {
            expect(sanitizeGitDescribe('65535.65535.65535.65535')).toBe('65535.65535.65535.65535');
        });

        it('returns undefined when second component exceeds 65535', () => {
            expect(sanitizeGitDescribe('1.65536.0')).toBeUndefined();
        });
    });
});

// ─────────────────────────── buildManifest ───────────────────────────────────

describe('buildManifest', () => {
    describe('action field', () => {
        it('has no default_popup — clicking the button triggers action.onClicked', () => {
            const manifest = buildManifest();
            // Cast through unknown to inspect the raw shape; the TypeScript
            // type already forbids `default_popup` after the interface update,
            // but we also want a runtime assertion in case of future drift.
            const action = manifest.action as unknown as Record<string, unknown>;
            expect(action.default_popup).toBeUndefined();
        });

        it('retains default_icon so the toolbar renders the correct artwork', () => {
            const manifest = buildManifest();
            expect(manifest.action.default_icon).toEqual({
                '16':  'icons/icon-16.png',
                '32':  'icons/icon-32.png',
                '48':  'icons/icon-48.png',
                '128': 'icons/icon-128.png',
            });
        });
    });

    describe('content_security_policy', () => {
        /**
         * The GIF encoder is WebAssembly; Safari compiles a module in an
         * extension page only with `'wasm-unsafe-eval'`. The policy is exactly
         * this, nothing looser: no `'unsafe-eval'`, no remote source.
         */
        it('lets the extension pages compile WebAssembly and nothing more', () => {
            expect(buildManifest().content_security_policy).toEqual({
                extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
            });
        });
    });

    describe('web_accessible_resources', () => {
        it('lists the page-world shim and the three Worker scripts, and no .wasm file (the encoder module is embedded in gif-worker.js)', () => {
            const listed = buildManifest().web_accessible_resources.flatMap(entry => entry.resources);
            expect(listed.toSorted((a, b) => a.localeCompare(b))).toEqual(['gif-worker.js', 'page-world.js', 'regex-worker.js', 'tick-worker.js']);
        });
    });
});
