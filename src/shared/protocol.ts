/**
 * Tool catalog & schema lookup.
 *
 * Reads the upstream snapshot pinned at
 * `tests/fixtures/tool-schemas.snapshot.json` to produce:
 *   - {@link TOOL_NAMES}      — the closed set of tools we accept on the wire
 *   - {@link ToolName}        — a literal-union TS type for static checks
 *   - {@link getInputSchema} — raw JSON-Schema fragment for runtime validation
 *   - {@link assertKnownTool}— assertion guard with typed throw
 *
 * ## Why a hard-coded literal union for `ToolName`?
 *
 * We want autocomplete on `ToolName` everywhere it's used (handler tables,
 * dispatcher routing, tests). Deriving it from the runtime snapshot via
 * `(typeof TOOL_NAMES)[number]` only works if `TOOL_NAMES` is `as const`, and
 * making the imported JSON `as const` requires either a generated `.d.ts`
 * helper file or a dynamic `as const` cast on the array — neither plays nicely
 * with the boundaries plugin and lint rules.
 *
 * Instead the literal-union is hand-maintained here with a runtime parity test
 * (`tests/unit/protocol.test.ts`) that fails CI if the snapshot grows or
 * shrinks. That makes the invariant explicit and the types pleasant to use.
 *
 * ## JSON import strategy
 *
 * Bun and TypeScript 6 both support `with { type: "json" }` import attributes,
 * so we use that statically. If a future bundler (or older runtime under
 * test) tripped on it, fall back to the runtime loader exposed by
 * {@link loadSnapshotAtRuntime}.
 */

import snapshot from '../../tests/fixtures/tool-schemas.snapshot.json' with { type: 'json' };
import { UnknownToolError } from '../errors';

/**
 * Minimal JSON-Schema shape we rely on at runtime. The snapshot pins
 * `inputSchema.type = "object"` for every tool, so this is what consumers see.
 *
 * We keep it permissive (`Record<string, unknown>` for `properties`) because
 * the dispatcher and tool handlers do their own focused validation.
 */
export interface JSONSchema {
    type?:                 string
    properties?:           Record<string, unknown>
    required?:             readonly string[]
    additionalProperties?: boolean | Record<string, unknown>
    [k: string]:           unknown
}

interface SnapshotTool {
    name:        string
    description: string
    inputSchema: JSONSchema
}

interface Snapshot {
    capturedAt: string
    namespace:  string
    tools:      readonly SnapshotTool[]
}

const typedSnapshot: Snapshot = snapshot;

/**
 * Closed set of tools accepted on the wire.
 *
 * Order matches the snapshot. Kept `readonly` and `as const`-friendly so
 * downstream code can iterate without worrying about mutation.
 */
export const TOOL_NAMES = [
    'navigate',
    'tabs_create_mcp',
    'tabs_close_mcp',
    'tabs_context_mcp',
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
] as const satisfies readonly string[];

/**
 * Hand-maintained literal union of tool names. See file header for the
 * rationale and the parity test that keeps it honest against the snapshot.
 */
export type ToolName = (typeof TOOL_NAMES)[number];

const TOOL_NAME_SET: ReadonlySet<string> = new Set(TOOL_NAMES);
const SCHEMA_BY_NAME: ReadonlyMap<string, JSONSchema> = new Map(
    typedSnapshot.tools.map(t => [t.name, t.inputSchema])
);

/**
 * Look up the JSON-Schema input contract for a tool by bare name.
 *
 * Returns `undefined` when the name isn't in the snapshot — callers that need
 * a hard guarantee should use {@link assertKnownTool} first.
 */
export function getInputSchema(tool: string): JSONSchema | undefined {
    return SCHEMA_BY_NAME.get(tool);
}

/**
 * Assertion guard: narrows `tool` to {@link ToolName} or throws
 * {@link UnknownToolError}. Use at the dispatcher boundary before routing.
 */
export function assertKnownTool(tool: string): asserts tool is ToolName {
    if(!TOOL_NAME_SET.has(tool)) {
        throw new UnknownToolError(`Unknown tool: ${tool}`, { tool });
    }
}

/**
 * Runtime fallback loader, kept available in case a bundler chokes on JSON
 * import attributes. Returns the same shape as the static import.
 */
export async function loadSnapshotAtRuntime(): Promise<Snapshot> {
    const url = new URL('../../tests/fixtures/tool-schemas.snapshot.json', import.meta.url);
    return await Bun.file(url).json() as Snapshot;
}
