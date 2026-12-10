/**
 * Wire envelope and Zod validators for the native-messaging protocol.
 *
 * The Safari extension's background script connects to the Swift native handler
 * via `runtime.connectNative(...)` and exchanges JSON messages over the
 * resulting Port. We layer a small JSON-RPC-like envelope on top of that
 * transport. The native messaging port handles framing for us (one
 * `port.postMessage` corresponds to one `port.onMessage`), so this file is the
 * complete wire format: parse + validate on receive, validate + serialize on
 * send.
 *
 * The envelope is a discriminated union on `kind`:
 *   - `tool_request`        — dispatcher → extension; requires a response
 *   - `tool_response` (ok)  — extension → dispatcher; result of a request
 *   - `tool_response` (err) — extension → dispatcher; typed failure
 *   - `hello`               — extension → dispatcher; once at startup
 *   - `heartbeat`           — extension → dispatcher; periodic liveness
 *
 * `v` is the protocol-version literal `2`. Bumping it forces a coordinated
 * upgrade between the dispatcher and the extension.
 *
 * `id` is a UUID v4. For requests/responses it correlates the pair; for
 * lifecycle messages it's informational (heartbeat ids may repeat).
 */

import { z } from 'zod';
import { EnvelopeParseError, ErrorCode } from '../errors';

/** Current protocol version. Bumping forces a coordinated upgrade. */
export const PROTOCOL_VERSION = 2;

// ─── Type definitions ────────────────────────────────────────────────────────

export interface ToolRequest {
    v:       typeof PROTOCOL_VERSION
    id:      string
    kind:    'tool_request'
    mcpUuid: string
    tool:    string
    params:  unknown
}

export interface ToolResponseOk {
    v:       typeof PROTOCOL_VERSION
    id:      string
    kind:    'tool_response'
    mcpUuid: string
    ok:      true
    result:  unknown
}

export interface ToolResponseErr {
    v:       typeof PROTOCOL_VERSION
    id:      string
    kind:    'tool_response'
    mcpUuid: string
    ok:      false
    error: {
        code:      (typeof ErrorCode)[keyof typeof ErrorCode]
        message:   string
        /**
         * Promoted top-level token identifying *why* the tool is unavailable.
         * Mirrors the canonical envelope shape `{code, message, requires?, ...extras}`
         * documented in `docs/PROTOCOL.md`. Always one of the documented tokens
         * (`native_bridge`, `platform_specific_capability`, `gif_encoder_bundle`,
         * `accessibility_grant`, `apple_events_grant`).
         *
         * Historically callers read this from `error.data.requires`. The
         * dispatcher's `SafariConnectorError.toJSON()` now lifts any
         * `data.requires` (string) up to this field and strips it from `data`
         * so the top-level field is the single source of truth on the wire.
         */
        requires?: string
        data?:     unknown
    }
}

export type ToolResponse = ToolResponseOk | ToolResponseErr;

export interface Hello {
    v:                typeof PROTOCOL_VERSION
    id:               string
    kind:             'hello'
    extensionVersion: string
    userAgent:        string
    /**
     * Optional: set to the destination MCP server's UUID when the .appex
     * sends a "directed hello" on first contact with a new MCP server instance.
     * Absent on legacy / undirected hellos.
     */
    mcpUuid?:         string
}

export interface Heartbeat {
    v:        typeof PROTOCOL_VERSION
    id:       string
    kind:     'heartbeat'
    uptimeMs: number
}

export type Envelope = ToolRequest | ToolResponse | Hello | Heartbeat;

// ─── Zod schemas ─────────────────────────────────────────────────────────────

const zodVersion = z.literal(PROTOCOL_VERSION);
const zodId = z.string().min(1);

/**
 * Crockford base-32 MCP instance UUID. 12 characters from the explicit
 * alphabet `0-9A-HJKMNPQRSTVWXYZ` (no I, L, O, U). Matches the Swift
 * `McpInstanceId.generate()` output exactly.
 *
 * The character class is written as an explicit listing (not a range like
 * `N-T`) to avoid accidentally including `O` (which sits between N and T in
 * ASCII but is excluded by Crockford). Swift's `CrockfordId.isValid`
 * (`app/Shared/Fragment.swift`) checks the same alphabet over the whole
 * string; the two must stay in lockstep. JavaScript's `$` (no `m` flag)
 * matches only at the very end, so a trailing newline is refused here too.
 */
// eslint-disable-next-line regexp/prefer-range -- explicit listing per Crockford spec (excludes I/L/O/U); ranges would accidentally include those characters
export const zodMcpUuid = z.string().regex(/^[0-9A-HJKMNPQRSTVWXYZ]{12}$/);

/**
 * Reusable error-code schema. Built from the runtime ErrorCode object so that
 * adding a new code in `errors/codes.ts` automatically narrows the wire schema.
 */
const zodErrorCode = z.enum(
    Object.values(ErrorCode) as [
        (typeof ErrorCode)[keyof typeof ErrorCode],
        ...(typeof ErrorCode)[keyof typeof ErrorCode][]
    ]
);

export const zodToolRequest = z.object({
    v:       zodVersion,
    id:      zodId,
    kind:    z.literal('tool_request'),
    mcpUuid: zodMcpUuid,
    tool:    z.string().min(1),
    params:  z.unknown(),
});

export const zodToolResponseOk = z.object({
    v:       zodVersion,
    id:      zodId,
    kind:    z.literal('tool_response'),
    mcpUuid: zodMcpUuid,
    ok:      z.literal(true),
    result:  z.unknown(),
});

export const zodToolResponseErr = z.object({
    v:       zodVersion,
    id:      zodId,
    kind:    z.literal('tool_response'),
    mcpUuid: zodMcpUuid,
    ok:      z.literal(false),
    error:   z.object({
        code:     zodErrorCode,
        message:  z.string(),
        // Promoted top-level token; see {@link ToolResponseErr.error.requires}.
        requires: z.string().optional(),
        data:     z.unknown().optional(),
    }),
});

export const zodToolResponse = z.discriminatedUnion('ok', [
    zodToolResponseOk,
    zodToolResponseErr,
]);

export const zodHello = z.object({
    v:                zodVersion,
    id:               zodId,
    kind:             z.literal('hello'),
    extensionVersion: z.string().min(1),
    userAgent:        z.string().min(1),
    /** Optional directed-hello field: set to the destination MCP server's UUID. */
    mcpUuid:          zodMcpUuid.optional(),
});

export const zodHeartbeat = z.object({
    v:        zodVersion,
    id:       zodId,
    kind:     z.literal('heartbeat'),
    uptimeMs: z.number().int().nonnegative(),
});

/**
 * Top-level envelope schema.
 *
 * We can't naively put `zodToolResponseOk` and `zodToolResponseErr` into a
 * single discriminated-union on `kind` (Zod rightly objects to the duplicate
 * `tool_response` discriminator). Instead we hand-roll the discrimination:
 * route on `kind`, and for `tool_response` defer to {@link zodToolResponse}'s
 * inner discrimination on `ok`.
 */
export const zodEnvelope = z.union([
    zodToolRequest,
    zodToolResponse,
    zodHello,
    zodHeartbeat,
]);

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Parse and validate an inbound envelope.
 *
 * @throws {@link EnvelopeParseError} on any validation failure. The thrown
 * error's `data` field carries the Zod issue list (truncated to the first few
 * issues) for programmatic inspection.
 */
export function parseEnvelope(raw: unknown): Envelope {
    const parsed = zodEnvelope.safeParse(raw);
    if(!parsed.success) {
        throw new EnvelopeParseError(
            `Invalid envelope: ${parsed.error.issues.map(i => i.message).join('; ')}`,
            { issues: parsed.error.issues }
        );
    }
    return parsed.data;
}

/**
 * Serialize an envelope to a JSON string suitable for `port.postMessage`.
 *
 * Note: native messaging accepts plain objects too; this helper exists so the
 * wire boundary is one symmetric round-trip with `parseEnvelope`. Tests rely
 * on it for `serialize → parse → deepEqual`.
 */
export function serializeEnvelope(env: Envelope): string {
    return JSON.stringify(env);
}

/**
 * Generate a fresh UUID v4 for a new envelope id.
 *
 * `crypto.randomUUID()` is available in Bun (Node 19+) and Safari 15.4+.
 */
export function newId(): string {
    return crypto.randomUUID();
}
