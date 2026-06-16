/**
 * E2E harness configuration — pure constants and path resolution, no behavior.
 *
 * This module is intentionally side-effect free so it can be imported from the
 * preload, the harness, and the tool-test files without booting anything.
 *
 * The e2e suite drives the REAL installed `.app` over the SHIM path (no args,
 * piped stdio) into REAL Safari. Nothing here touches the network, the
 * filesystem, or a subprocess — it only computes the values the rest of the
 * harness needs.
 */

/**
 * Default install location of the connector binary.
 *
 * Mirrors `FirstLaunch.swift` (`fallbackExecutablePath` /
 * `makeMcpServerEntry`): the product / executable name is `MCP Connector`, so
 * the canonical install path is
 * `/Applications/MCP Connector.app/Contents/MacOS/MCP Connector`.
 */
export const DEFAULT_BINARY_PATH
    = '/Applications/MCP Connector.app/Contents/MacOS/MCP Connector';

/**
 * Environment variable that overrides {@link DEFAULT_BINARY_PATH}. Lets a
 * developer point the suite at a debug build in a DerivedData path without
 * editing code.
 */
export const BINARY_PATH_ENV = 'CSC_E2E_BINARY';

/**
 * Resolve the path to the connector binary the suite should spawn.
 *
 * Resolution order:
 *   1. `$CSC_E2E_BINARY` if set and non-empty (trimmed).
 *   2. {@link DEFAULT_BINARY_PATH}.
 *
 * This does NOT check that the file exists or is executable — that is the
 * preflight's job (so it can categorize a missing binary as `NOT_INSTALLED`
 * and skip rather than throw at import time).
 */
export function resolveBinaryPath(): string {
    const override = process.env[BINARY_PATH_ENV]?.trim();
    if(override !== undefined && override.length > 0) {
        return override;
    }
    return DEFAULT_BINARY_PATH;
}

/**
 * MCP `serverInfo.name` the installed binary advertises
 * (`AppConstants.mcpServerName`). The preflight asserts this to catch a
 * wrong-binary misconfiguration. See `app/Shared/Constants.swift`.
 */
export const EXPECTED_SERVER_NAME = 'claude-in-safari';

/**
 * The closed set of 20 bare tool names the server exposes via `tools/list`.
 *
 * Hardcoded here (rather than imported from `src/shared/protocol.ts`) on
 * purpose: `src/**` is governed by the `eslint-boundaries` element graph and
 * importing it from `e2e/**` would either trip the boundary rule or force the
 * e2e tree into that graph. The parity is guarded two ways:
 *   - the preflight asserts `tools/list` returns exactly these 20 names; and
 *   - `src/shared/protocol.ts` carries its own snapshot-parity unit test.
 *
 * Order matches `TOOL_NAMES` in `src/shared/protocol.ts`.
 */
export const EXPECTED_TOOL_NAMES: readonly string[] = [
    'navigate',
    'tabs_create',
    'tabs_close',
    'tabs_context',
    'read_page',
    'get_page_text',
    'find',
    'javascript_tool',
    'form_input',
    'file_upload',
    'read_console_messages',
    'read_network_requests',
    'gif_creator',
    'computer',
    'resize_window',
    'shortcuts_execute',
    'shortcuts_list',
    'browser_batch',
    'upload_image',
    'switch_browser',
] as const;

/** Expected count of tools — `EXPECTED_TOOL_NAMES.length`, pinned for clarity. */
export const EXPECTED_TOOL_COUNT = 20;

/**
 * Timeout constants (milliseconds).
 *
 * The worker is MachServices demand-launched with a generous (~30 s) accept
 * backoff for cold launch, and a fresh install can land in an
 * "enabled-but-unloaded" state that self-heals on the second wake. So:
 *   - `CONNECT_MS`  — MCP handshake budget (process spawn + initialize).
 *   - `CALL_MS`     — per-tool-call budget (worker cold launch + accept backoff).
 *   - `PREFLIGHT_CALL_MS` — the canary `tabs_context`, longer than `CALL_MS`
 *     because it may pay the very first cold-launch + self-heal.
 */
export const CONNECT_MS = 60_000;
export const CALL_MS = 45_000;
export const PREFLIGHT_CALL_MS = 60_000;

/** Per-test wall-clock timeout, mirrored into `e2e/bunfig.toml`. */
export const TEST_TIMEOUT_MS = 60_000;

/** Host the fixture HTTP server binds to. Loopback only — never exposed. */
export const FIXTURE_BIND_HOST = '127.0.0.1';
