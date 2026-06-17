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
 *
 * ## Why we deviate from the MV3 spec (`background.service_worker`)
 *
 * The MV3 spec requires `background.service_worker`. We deliberately omit it
 * and declare only `background.scripts` instead. Reason: Safari 26 has a
 * confirmed WebKit bug (FB20518740 / FB20897011) where it honours `service_worker`
 * in preference to `scripts` even when both keys are present — but the MV3
 * service-worker lifecycle on Safari 26 is broken and the worker never loads
 * (confirmed empirically: "not loaded" shown in Develop → Web Extension Background
 * Content, dispatchMessage silently succeeds yet the SW never receives it).
 *
 * `scripts` causes Safari to run `background.js` as a background page
 * (the MV2 model). We emit `persistent: false` explicitly because the bg page
 * must be non-persistent: per Apple's guidance, a bg page is woken by events it
 * has registered top-level listeners for, and idle-unloading is expected and
 * desirable. Fixing the message-dispatch wiring (not fighting the lifecycle) is
 * the correct approach.
 *
 * The bg page registers a top-level `runtime.onMessage` listener for the
 * content-script shim path (the shim forwards captured console / network
 * payloads via `runtime.sendMessage`). The host app's tool_requests do NOT
 * arrive on this listener — `SFSafariApplication.dispatchMessage` is
 * delivered to the .appex `beginRequest`, which forwards to the bridge port
 * (`port.onMessage`), not to `runtime.onMessage`. See
 * `src/extension/background/index.ts` for the listener wiring.
 *
 * Chrome ignores `scripts` in MV3 and requires `service_worker`, so this
 * manifest is Safari-only — that is fine because this project targets Safari
 * exclusively.
 *
 * Track Apple bugs FB20518740 / FB20897011. When those are resolved and a fixed
 * Safari ships, switch back to `service_worker` (or add it alongside `scripts`
 * and test which key Safari honours first).
 */

/** Minimal Manifest V3 shape we emit. Extend as new fields are needed. */
export interface Manifest {
    manifest_version:           3
    name:                       string
    description:                string
    version:                    string
    /**
     * Icon set used by the Extensions list (48px) and the install /
     * store-listing display (128px). The 16/32px entries provide
     * Safari with high-DPI options on toolbar scaling. Paths are
     * relative to the extension root (i.e. `app/Extension/Resources/`
     * at runtime); `tools/build-extension.ts` copies the source PNGs
     * from `src/extension/assets/icons/` to keep them next to the
     * generated bundle.
     */
    icons:                      ManifestIcons
    background:                 ManifestBackground
    /**
     * Toolbar action button. Mirrors `icons` so the toolbar entry
     * picks up the same artwork at 16/32/48/128px. Without
     * `default_icon` Safari falls back to a generic placeholder.
     */
    action:                     ManifestAction
    content_scripts:            readonly ManifestContentScript[]
    permissions:                readonly ManifestPermission[]
    host_permissions:           readonly string[]
    web_accessible_resources:   readonly ManifestWebAccessibleResource[]
    browser_specific_settings?: ManifestBrowserSpecificSettings
}

/**
 * Manifest V3 icon map. Browsers select the closest size for a given
 * DPI; we ship the standard set (16, 32, 48, 128) so Safari has a
 * dense source to scale from for both the toolbar button and the
 * Extensions list / install-time display.
 */
export interface ManifestIcons {
    '16':  string
    '32':  string
    '48':  string
    '128': string
}

export interface ManifestAction {
    default_icon: ManifestIcons
}

export interface ManifestBackground {
    /**
     * `scripts` runs `background.js` as a background page — the MV2-style
     * model. We use this exclusively because Safari 26's MV3 service-worker
     * lifecycle is broken (FB20518740 / FB20897011): Safari 26 honours
     * `service_worker` over `scripts` when both are present, but the service
     * worker never starts. Emitting only `scripts` forces Safari into the
     * background-page model, which loads reliably.
     *
     * `background.js` must be a classic non-module script (no ESM syntax,
     * no top-level `await`). The build (`tools/build-extension.ts`) emits
     * it in IIFE format to satisfy this constraint.
     */
    scripts:     readonly string[]
    /**
     * `persistent: false` makes the intent explicit: the bg page is
     * non-persistent and may be unloaded when idle. Per Apple guidance,
     * the correct fix for idle-unload is to wire top-level event listeners
     * so Safari wakes the page on demand — not to fight the lifecycle.
     *
     * The MV3 spec dropped `persistent` entirely (Chrome errors on it in
     * MV3). Safari still accepts it alongside `scripts`; we emit `false`
     * to document intent, not as a behaviour flag.
     */
    persistent?: boolean
}

export interface ManifestContentScript {
    matches:    readonly string[]
    js:         readonly string[]
    run_at:     'document_start' | 'document_end' | 'document_idle'
    all_frames: boolean
}

export type ManifestPermission
    = | 'activeTab'
      | 'alarms'
      | 'tabs'
      | 'scripting'
      | 'storage'
      | 'nativeMessaging'
      | 'downloads';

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
    const iconSet: ManifestIcons = {
        '16':  'icons/icon-16.png',
        '32':  'icons/icon-32.png',
        '48':  'icons/icon-48.png',
        '128': 'icons/icon-128.png',
    };
    return {
        manifest_version: 3,
        name:             'MCP Connector',
        description:
            'Browser automation for Safari over MCP. '
            + 'Same tool surface as the Claude in Chrome connector.',
        version,
        icons:      iconSet,
        background: {
            // `scripts` only — no `service_worker`. See file-level comment and
            // ManifestBackground for the full rationale (Safari 26 bug
            // FB20518740 / FB20897011). `background.js` is built as a classic
            // IIFE (no ESM, no top-level await).
            //
            // `persistent: false` is explicit: the bg page is non-persistent
            // and can be unloaded when idle. Per Apple guidance, the correct
            // fix is top-level event listeners so Safari wakes the page on
            // demand (see `src/extension/background/index.ts`).
            scripts:    ['background.js'],
            persistent: false,
        },
        // `action` is the Manifest V3 toolbar-button declaration.
        // We map every size to the same PNG set as the top-level
        // `icons` so the toolbar artwork matches the Extensions
        // list. Safari currently picks the 16/32 pair for toolbar
        // rendering; the larger sizes future-proof against pinned-
        // tab / popup / high-DPI changes.
        //
        // No `default_popup`: clicking the toolbar button fires
        // `chrome.action.onClicked`, which `toolbar-action.ts` handles
        // by opening `claude-safari-connector://settings` so LaunchServices
        // activates the companion app. A popup would suppress `onClicked`.
        action: {
            default_icon: iconSet,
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
            // `alarms` lets the background page schedule heartbeat and
            // reconnect callbacks that survive idle-unload cycles. The
            // Manifest V3 alarm API (`chrome.alarms`) is the recommended
            // replacement for `setTimeout` / `setInterval` in non-persistent
            // background pages because alarms are delivered by the browser
            // even after the page has been unloaded and reloaded.
            'alarms',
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
            // `downloads` is the delivery channel for `gif_creator` action
            // `export`: the background page encodes the captured frames into an
            // animated GIF (via the bundled `gif.js` worker) and hands the
            // resulting Blob to `chrome.downloads.download(...)` so the browser
            // writes it through the user's normal download manager. There is no
            // other WebExtension API that lets a non-persistent background page
            // surface a generated binary to the user. We keep the permission
            // surface otherwise minimal (Apple App Store reviewers favor the
            // minimum); `downloads` is a standard WebExtension permission, not a
            // TCC-gated macOS one.
            'downloads',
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
            // The dedicated `gif.worker.js` worker, used by the `gif_creator`
            // `export` action. The background page constructs
            // `new GIF({ workerScript: runtime.getURL('gif.worker.js') })`, so
            // the worker must be a standalone, packaged, web-accessible file
            // for `runtime.getURL('gif.worker.js')` to resolve. The worker is
            // loaded from the extension's own origin, which the default MV3
            // extension CSP (`worker-src 'self'`) permits. Listed against
            // `<all_urls>` to mirror `page-world.js`; the encoder itself only
            // runs in the privileged background page, never in a content
            // script, so exposing the URL does not widen the page-world attack
            // surface.
            //
            // `gif.js` itself is NOT listed here: it is BUNDLED into
            // `background.js` (its constructor pinned onto `globalThis.GIF` by
            // the build's background wrapper) and is never resolved via
            // `runtime.getURL`, so a WAR entry for it would point at a file
            // that does not ship — misleading config that risks Apple
            // Transporter validation rejection. See `tools/build-extension.ts`
            // judgment call #4.
            {
                resources: ['gif.worker.js'],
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
