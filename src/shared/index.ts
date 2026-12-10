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
export { FULL_OUTPUT_MAX, INLINE_RESULT_MAX_BYTES, exceedsInlineLimit } from './full-output';
export type { FullOutput } from './full-output';
export {
    FRAGMENT_MAX_DATA_BYTES,
    FRAGMENT_MAX_ID_LENGTH,
    FRAGMENT_MAX_INCOMPLETE_SETS,
    FRAGMENT_MESSAGE_CEILING_BYTES,
    FRAGMENT_REASSEMBLY_TIMEOUT_MS,
    FRAGMENT_SLICE_BYTES,
    FragmentReassembler,
    FragmentSizeError,
    UNDIRECTED_MCP_UUID,
    decodeEnvelopeBytes,
    encodeEnvelopeBytes,
    envelopeRouteUuid,
    splitMessage,
    zodFragment
} from './fragment';
export type { Fragment, FragmentOutcome } from './fragment';
