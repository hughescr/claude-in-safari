/**
 * Public barrel for the shared protocol layer.
 *
 * Per the boundaries config, only `index.ts` is publicly importable from
 * `src/shared`. Both the extension (TS) and the wire-protocol contract tests
 * key off the symbols exported here.
 */

export {
    PROTOCOL_VERSION,
    parseEnvelope,
    serializeEnvelope,
    newId,
    zodMcpUuid,
    zodToolRequest,
    zodToolResponseOk,
    zodToolResponseErr,
    zodToolResponse,
    zodHello,
    zodHeartbeat,
    zodEnvelope
} from './envelope';
export type {
    Envelope,
    ToolRequest,
    ToolResponse,
    ToolResponseOk,
    ToolResponseErr,
    Hello,
    Heartbeat
} from './envelope';
export {
    TOOL_NAMES,
    getInputSchema,
    assertKnownTool,
    loadSnapshotAtRuntime
} from './protocol';
export type { JSONSchema, ToolName } from './protocol';
export type { RefEntry, RefMap } from './ref-map';
export { REF_ID_PATTERN, validateRefId } from './ref-map';
export type { ToolHandlerContext } from './handler-context';
export {
    FRAME_HEADROOM_BYTES,
    FRAME_MAX_BYTES,
    FULL_OUTPUT_FIELD,
    jsonWireWeight,
    trimStringToWireBudget,
    wireWeight
} from './wire-budget';
