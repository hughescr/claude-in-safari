/**
 * Per-request context passed to every tool handler.
 *
 * `mcpUuid` identifies which MCP server instance sent this request. Required
 * as of Phase 2 (wire protocol v=2): the field is mandatory on every
 * `tool_request` envelope and validated by the Zod schema before dispatch.
 *
 * `fullOutputFrameShare` is set only by `browser_batch`, for a `read_page` /
 * `get_page_text` step: the worst-case wire bytes of the response frame this
 * step's result (inline part plus full output) may use, so that every batched
 * read gets a fair share of the one frame. Absent on a top-level call, where
 * the read may use the whole frame minus headroom.
 */
export interface ToolHandlerContext {
    mcpUuid:               string
    fullOutputFrameShare?: number
}
