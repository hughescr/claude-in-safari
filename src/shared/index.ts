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
export type { RefHwm, RefHwmCallLimits, RefLookup, RefRegistry, RefRegistryHost, RefRegistryMissing } from './refs';
export { REF_ID_PATTERN, isNothingNumbered, nothingNumbered, refMissError, refNumber, validateRefId } from './refs';
export { callExecuteScript, unwrapFrame } from './execute-script';
export type { ExecuteScriptBrowserApi, ExecuteScriptFrameResult } from './execute-script';
export { requireTab } from './tab-probe';
export type { NetworkEntry } from './network-entry';
export { endedLikeUnloadCancel, isPageAbortError, unloadCancelledError } from './network-entry';
export { ACTIVITY_MAX_ENTRIES, ACTIVITY_TEXT_MAX_CHARS, isActivityCursor } from './activity';
export type { ActivityFields, ActivityList, ActivityLog, ConsoleActivity, RequestActivity } from './activity';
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
    encodeBase64,
    encodeEnvelopeBytes,
    envelopeRouteUuid,
    splitMessage,
    zodFragment
} from './fragment';
export type { Fragment, FragmentOutcome } from './fragment';
