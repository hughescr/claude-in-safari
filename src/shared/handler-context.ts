/**
 * Per-request context passed to every tool handler.
 *
 * `mcpUuid` identifies which MCP server instance sent this request. Required
 * as of Phase 2 (wire protocol v=2): the field is mandatory on every
 * `tool_request` envelope and validated by the Zod schema before dispatch.
 */
export interface ToolHandlerContext {
    mcpUuid: string
}
