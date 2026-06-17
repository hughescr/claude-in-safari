/**
 * Thin, typed wrapper around the official MCP TypeScript SDK client.
 *
 * The wrapper exists so the tool-test files speak a tiny, stable vocabulary
 * ({@link E2EClient} + {@link ToolResult}) instead of the SDK's raw result
 * union. The two load-bearing translations it performs:
 *
 *   1. **Tool-level errors do NOT throw.** The Swift `MCPServer` returns
 *      dispatcher/wire failures as a *successful* JSON-RPC result with
 *      `isError: true`, a single `[code] message` text block, and
 *      `_meta = { code, data }`. The SDK surfaces that as a normal resolved
 *      value (not an exception). {@link E2EClient.callTool} therefore never
 *      throws on a tool-level error — it folds the error into the
 *      {@link ToolResult} (`isError`, `errorCode`, `errorData`). Only JSON-RPC
 *      *protocol* faults (`-32xxx`: malformed params, method-not-found,
 *      internal) come back as SDK exceptions, which propagate.
 *      (`MCPServer.swift` `handleToolsCall`.)
 *
 *   2. **Success results are stringified JSON.** A successful result is a
 *      single text block whose text is `JSON.stringify(handlerResult)`. The
 *      wrapper `JSON.parse`s it into `data`. When the handler result carried a
 *      top-level `dataUrl` (`data:image/...`), the server splits it into a text
 *      block (dataUrl omitted) PLUS an image block
 *      `{ type:'image', data:<base64>, mimeType:'image/...' }`; the wrapper
 *      exposes that as {@link ToolResult.image}.
 *      (`MCPServer.swift` `buildContentBlocks`.)
 *
 * It also records every tool name passed to {@link E2EClient.callTool} so the
 * suite can assert all-20 coverage.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
    CALL_MS,
    CONNECT_MS,
    resolveBinaryPath
} from './config';

/**
 * The normalized result of a single `tools/call`.
 *
 * Frozen public shape — tool-test files bind to these field names verbatim.
 */
export interface ToolResult {
    /** True when the server returned `isError: true` (a tool-level failure). */
    isError:        boolean
    /**
     * The parsed handler result object on success (JSON.parse of the text
     * block). On a tool-level error this is the parsed `errorData` when
     * available, else `undefined`. Tests that want the structured success
     * payload should go through `expectOk(res)`.
     */
    data:           unknown
    /** The raw text of the first text content block (verbatim, unparsed). */
    text:           string
    /**
     * Tool-level error code (e.g. `not_supported`, `invalid_ref`) when
     * `isError` is true. Sourced from `result._meta.code`, falling back to the
     * leading `[code]` token parsed out of `text`.
     */
    errorCode?:     string
    /** Tool-level error `data` payload (`result._meta.data`) when present. */
    errorData?:     unknown
    /**
     * Tool-level `requires` capability token (`result._meta.requires`) when
     * present. This is a TOP-LEVEL `_meta` sibling of `code`/`data` (the Swift
     * MCP boundary promotes it out of `data`, mirroring the TS-side
     * `SafariConnectorError.toJSON()` lift), so it is read here directly rather
     * than from `errorData.requires`. Tokens: `native_bridge`,
     * `platform_specific_capability`, `gif_encoder_bundle`,
     * `accessibility_grant`, `apple_events_grant`.
     */
    errorRequires?: string
    /** The image content block, when the handler result carried a `dataUrl`. */
    image?:         { mimeType: string, base64: string }
    /** The raw SDK content-block array, for tests that need to inspect it. */
    raw:            unknown[]
}

/** Minimal shape of one MCP content block we care about. */
interface ContentBlock {
    type:      string
    text?:     string
    data?:     string
    mimeType?: string
}

/** Minimal shape of the SDK `callTool` result we read. */
interface RawCallResult {
    content?: ContentBlock[]
    isError?: boolean
    _meta?:   { code?: unknown, data?: unknown, requires?: unknown }
}

/** Pull the first text content block's text, or '' if there is none. */
function firstText(content: ContentBlock[]): string {
    const block = content.find(b => b.type === 'text');
    return block?.text ?? '';
}

/** Pull the first image content block as `{ mimeType, base64 }`, if present. */
function firstImage(content: ContentBlock[]): { mimeType: string, base64: string } | undefined {
    const block = content.find(b => b.type === 'image');
    if(block?.data === undefined || block.mimeType === undefined) {
        return undefined;
    }
    return { mimeType: block.mimeType, base64: block.data };
}

/**
 * Parse the leading `[code]` token out of an error text block of the form
 * `[some_code] human message`. Returns `undefined` when the text does not
 * start with a bracketed token. Used only as a fallback when `_meta.code` is
 * absent (e.g. an SDK build that strips `_meta`).
 */
function parseLeadingCode(text: string): string | undefined {
    const match = /^\[([^\]]+)\]/.exec(text);
    return match?.[1];
}

/** Safe JSON.parse that returns `undefined` instead of throwing. */
function tryParseJSON(text: string): unknown {
    if(text.length === 0) {
        return undefined;
    }
    try {
        return JSON.parse(text);
    } catch{
        return undefined;
    }
}

/**
 * Translate a raw SDK `callTool` result into a {@link ToolResult}.
 *
 * Exported for unit-level reasoning; tests should call through
 * {@link E2EClient.callTool}.
 */
export function normalizeCallResult(raw: RawCallResult): ToolResult {
    const content = raw.content ?? [];
    const text = firstText(content);
    const image = firstImage(content);

    if(raw.isError === true) {
        const metaCode = typeof raw._meta?.code === 'string' ? raw._meta.code : undefined;
        const errorCode = metaCode ?? parseLeadingCode(text);
        const errorData = raw._meta?.data ?? undefined;
        const errorRequires = typeof raw._meta?.requires === 'string' ? raw._meta.requires : undefined;
        return {
            isError: true,
            // On an error, `data` mirrors the structured errorData (if any) so
            // callers that only read `.data` still see something useful.
            data:    errorData,
            text,
            errorCode,
            errorData,
            ...(errorRequires === undefined ? {} : { errorRequires }),
            ...(image === undefined ? {} : { image }),
            raw:     content,
        };
    }

    return {
        isError: false,
        data:    tryParseJSON(text),
        text,
        ...(image === undefined ? {} : { image }),
        raw:     content,
    };
}

/**
 * Connected MCP client over the installed binary's SHIM path.
 *
 * Construct via the static {@link E2EClient.connect} (never `new`). Holds the
 * single SDK `Client` + `StdioClientTransport` for the whole suite; the preload
 * owns its lifecycle.
 */
export class E2EClient {
    private readonly client:    Client;
    private readonly transport: StdioClientTransport;
    private readonly exercised: Set<string>;

    private constructor(client: Client, transport: StdioClientTransport) {
        this.client = client;
        this.transport = transport;
        this.exercised = new Set<string>();
    }

    /**
     * Spawn the installed binary over the SHIM path (no args, piped stdio) and
     * complete the MCP handshake.
     *
     * No args + piped stdio is what makes `App.swift main()` select
     * `runShim()` — the shim XPC-wakes the SMAppService worker and relays
     * JSON-RPC over the App-Group socket. Do NOT pass `--mcp-stdio`; that is
     * the hermetic seam with no native bridges and cannot drive Safari.
     *
     * stderr is piped (not inherited) so the preflight can include the last
     * lines of the spawned process's stderr in a `WORKER_UNREACHABLE`
     * diagnostic.
     */
    static async connect(opts?: { binaryPath?: string }): Promise<E2EClient> {
        const command = opts?.binaryPath ?? resolveBinaryPath();
        const transport = new StdioClientTransport({
            command,
            args:   [],
            stderr: 'pipe',
        });
        const client = new Client(
            { name: 'claude-safari-e2e', version: '0.1.0' },
            { capabilities: {} }
        );
        await client.connect(transport, { timeout: CONNECT_MS });
        return new E2EClient(client, transport);
    }

    /**
     * The piped stderr stream of the spawned binary, if available. The
     * preflight buffers this so a `WORKER_UNREACHABLE` can quote the tail.
     */
    get stderr(): NodeJS.ReadableStream | null {
        return this.transport.stderr as NodeJS.ReadableStream | null;
    }

    /**
     * Call a tool by its BARE name (e.g. `navigate`, not the
     * `mcp__claude-in-safari__` prefix — that prefix is a client-host
     * convention, not part of the protocol). Records the name for coverage.
     *
     * NEVER throws on a tool-level error (those are folded into the returned
     * {@link ToolResult}). Throws only on transport / JSON-RPC protocol faults.
     */
    async callTool(name: string, args: object): Promise<ToolResult> {
        this.exercised.add(name);
        const raw = await this.client.callTool(
            { name, arguments: args as Record<string, unknown> },
            undefined,
            { timeout: CALL_MS }
        );
        return normalizeCallResult(raw as RawCallResult);
    }

    /**
     * Call a tool with an explicit per-call timeout override (used by the
     * preflight canary, which budgets longer than {@link CALL_MS} to ride out
     * a cold worker launch + self-heal).
     */
    async callToolWithTimeout(name: string, args: object, timeoutMs: number): Promise<ToolResult> {
        this.exercised.add(name);
        const raw = await this.client.callTool(
            { name, arguments: args as Record<string, unknown> },
            undefined,
            { timeout: timeoutMs }
        );
        return normalizeCallResult(raw as RawCallResult);
    }

    /** Return the bare tool names from `tools/list`. */
    async listToolNames(): Promise<string[]> {
        const res = await this.client.listTools(undefined, { timeout: CONNECT_MS });
        return res.tools.map(t => t.name);
    }

    /** The MCP `serverInfo.name` the server advertised at `initialize`. */
    serverName(): string | undefined {
        return this.client.getServerVersion()?.name;
    }

    /** The set of tool names exercised so far (for all-20 coverage). */
    exercisedToolNames(): Set<string> {
        return new Set(this.exercised);
    }

    /** Close the client and tear down the spawned process. */
    async close(): Promise<void> {
        await this.client.close();
    }
}
