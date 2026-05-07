/**
 * Manifest V3 generator for the Safari Web Extension.
 *
 * This module is the single source of truth for the manifest. The build step
 * (P7's `tools/build-manifest.ts`) calls {@link buildManifest} and writes the
 * resulting JSON into the extension bundle. Keeping the manifest in TS gets us:
 *   - typed permissions / fields with autocomplete,
 *   - a stable seam for tests that pin the wire-protocol-relevant fields,
 *   - the option of injecting build-time values (version, host name) without
 *     templating raw JSON.
 *
 * ## Why a hand-rolled `Manifest` interface?
 *
 * Pulling `@types/chrome` or the polyfill's heavyweight `WebExtensionManifest`
 * types just for this one file isn't worth the install footprint, and neither
 * type set captures Safari's `browser_specific_settings` cleanly. The shape
 * here is the precise V3 surface we actually emit; if we grow new fields we
 * extend the interface.
 *
 * The version is intentionally a parameter (defaulting to a hardcoded literal)
 * rather than read from `package.json` at module load time. The build script
 * resolves the real version and passes it in; this file stays runtime-free.
 */

/** Minimal Manifest V3 shape we emit. Extend as new fields are needed. */
export interface Manifest {
    manifest_version:           3
    name:                       string
    description:                string
    version:                    string
    background:                 ManifestBackground
    content_scripts:            readonly ManifestContentScript[]
    permissions:                readonly ManifestPermission[]
    host_permissions:           readonly string[]
    web_accessible_resources:   readonly ManifestWebAccessibleResource[]
    browser_specific_settings?: ManifestBrowserSpecificSettings
}

export interface ManifestBackground {
    service_worker: string
    type:           'module'
}

export interface ManifestContentScript {
    matches:    readonly string[]
    js:         readonly string[]
    run_at:     'document_start' | 'document_end' | 'document_idle'
    all_frames: boolean
}

export type ManifestPermission
    = | 'activeTab'
      | 'tabs'
      | 'scripting'
      | 'storage'
      | 'nativeMessaging';

export interface ManifestWebAccessibleResource {
    resources: readonly string[]
    matches:   readonly string[]
}

export interface ManifestBrowserSpecificSettings {
    safari?: {
        strict_min_version: string
    }
}

export interface BuildManifestOptions {
    /**
     * Extension version string (semver). The build script reads this from
     * `package.json` and forwards it; the default keeps the function callable
     * in tests and one-off scripts without plumbing.
     */
    version?: string
}

const DEFAULT_VERSION = '0.1.0';

/**
 * Build the manifest object the extension ships with.
 *
 * @param options Optional overrides; `version` is the most common one (the
 * build script injects the real package.json version here).
 */
export function buildManifest(options: BuildManifestOptions = {}): Manifest {
    const { version = DEFAULT_VERSION } = options;
    return {
        manifest_version: 3,
        name:             'Claude Safari Connector',
        description:
            'Bridges Safari to the Claude Code MCP-style tool dispatcher, '
            + 'mirroring the upstream Claude in Chrome connector surface.',
        version,
        background: {
            service_worker: 'background.js',
            type:           'module',
        },
        content_scripts: [
            {
                matches:    ['<all_urls>'],
                js:         ['content.js'],
                run_at:     'document_start',
                all_frames: false,
            },
        ],
        permissions: [
            'activeTab',
            // `tabs` covers both the explicit tab APIs we use AND
            // `tabs.onUpdated`, which fires with `changeInfo.url` set on every
            // top-frame URL change. `lifecycle.ts` listens to that event to
            // drop stale ref-map entries on same-tab navigation — without it,
            // a `ref_id` allocated against `https://bank.example` could resolve
            // against a different document after the user navigates away.
            // We deliberately keep the permission surface to this minimum
            // (Apple App Store reviewers favor minimum permissions); the
            // tabs-level event handles top-frame navigations and skips
            // subframe ones, which is exactly what we want since refs are
            // scoped to top-frame elements.
            'tabs',
            'scripting',
            'storage',
            'nativeMessaging',
        ],
        host_permissions:         ['<all_urls>'],
        web_accessible_resources: [
            // The page-world shim bundle. The content script injects it via
            // `runtime.getURL('page-world.js')` so the page main world can
            // override `console.*` / `fetch` / `XHR`. Restricted to all_urls
            // to match content_scripts; we don't expose anything else from
            // the extension package.
            {
                resources: ['page-world.js'],
                matches:   ['<all_urls>'],
            },
        ],
        browser_specific_settings: {
            safari: {
                strict_min_version: '16.0',
            },
        },
    };
}
