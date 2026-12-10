/**
 * Preflight checks — decide whether the machine is set up to run the real
 * Safari-driving suite, and if not, WHY (so the preload can fail the run with
 * an actionable message).
 *
 * The preflight runs only after the human confirmed a real run at the TTY
 * gate, so a machine that hasn't been built/installed/granted FAILS the run
 * (every test red with the category and remediation below); it never passes
 * silently.
 *
 * Three gated stages, each mapping to a {@link PreflightStatus} on failure:
 *   1. binary present + executable           → `NOT_INSTALLED`
 *   2. MCP handshake + 20 bare tools + name  → `WORKER_UNREACHABLE` / `WRONG_BINARY`
 *   3. one cheap real Safari call (canary)   → `EXTENSION_NOT_CONNECTED` / `EXTENSION_ERROR`
 *
 * `PASS` means all three succeeded and the suite may drive Safari.
 */

import { accessSync, constants as fsConstants } from 'node:fs';
import {
    EXPECTED_SERVER_NAME,
    EXPECTED_TOOL_COUNT,
    EXPECTED_TOOL_NAMES,
    PREFLIGHT_CALL_MS,
    resolveBinaryPath
} from './config';
import { E2EClient } from './mcp-client';

/** Preflight outcome categories. `PASS` is the only one that runs the suite. */
export type PreflightStatus
    = | 'PASS'
      | 'NOT_INSTALLED'
      | 'WORKER_UNREACHABLE'
      | 'WRONG_BINARY'
      | 'EXTENSION_NOT_CONNECTED'
      | 'EXTENSION_ERROR';

/** A failed preflight, carrying the category and an actionable remediation. */
export class PreflightError extends Error {
    readonly status:      PreflightStatus;
    readonly remediation: string;

    constructor(status: PreflightStatus, message: string, remediation: string) {
        super(message);
        this.name = 'PreflightError';
        this.status = status;
        this.remediation = remediation;
    }
}

/** Result of a successful preflight — the live client the suite will use. */
export interface PreflightOk {
    status: 'PASS'
    client: E2EClient
}

/** Per-category remediation text, part of the preload's failure message. */
const REMEDIATION: Record<Exclude<PreflightStatus, 'PASS'>, string> = {
    NOT_INSTALLED:
        'Install the connector: run `app/scripts/build-and-install.sh`, which builds, '
        + 'signs, notarizes and installs to /Applications. Or set $CSC_E2E_BINARY to a '
        + 'built binary path.',
    WORKER_UNREACHABLE:
        'The binary launched but the MCP handshake / tools-list failed. Ensure the '
        + 'SMAppService worker is allowed: System Settings → General → Login Items & '
        + 'Extensions → toggle "Allow in Background" for MCP Connector. A fresh install '
        + 'can need one toggle to load the launchd job.',
    WRONG_BINARY:
        'The binary responded but is not this connector (server name / tool set '
        + 'mismatch). Check $CSC_E2E_BINARY points at the right `MCP Connector` binary, '
        + 'or reinstall via `app/scripts/build-and-install.sh`.',
    EXTENSION_NOT_CONNECTED:
        'The worker is up but Safari never answered. Enable the extension in Safari → '
        + 'Settings → Extensions; for a debug build also enable Develop → Allow '
        + 'Unsigned Extensions. Make sure Safari is running.',
    EXTENSION_ERROR:
        'Safari answered with an error. Grant Automation + Accessibility to MCP '
        + 'Connector (System Settings → Privacy & Security), restart Safari, and retry.',
};

/** Get the remediation string for a non-PASS status. */
export function remediationFor(status: Exclude<PreflightStatus, 'PASS'>): string {
    return REMEDIATION[status];
}

/** Stage 1: the binary exists and is executable at the resolved path. */
function checkBinaryExecutable(binaryPath: string): void {
    try {
        accessSync(binaryPath, fsConstants.X_OK);
    } catch{
        throw new PreflightError(
            'NOT_INSTALLED',
            `Connector binary not found or not executable at: ${binaryPath}`,
            REMEDIATION.NOT_INSTALLED
        );
    }
}

/** Stage 2: complete the MCP handshake and validate the tool set + server name. */
async function checkHandshake(binaryPath: string): Promise<E2EClient> {
    let client: E2EClient;
    try {
        client = await E2EClient.connect({ binaryPath });
    } catch (err) {
        throw new PreflightError(
            'WORKER_UNREACHABLE',
            `MCP handshake failed: ${String(err)}`,
            REMEDIATION.WORKER_UNREACHABLE
        );
    }

    let names: string[];
    try {
        names = await client.listToolNames();
    } catch (err) {
        const tail = await readStderrTail(client);
        await client.close().catch(() => { /* best-effort teardown */ });
        throw new PreflightError(
            'WORKER_UNREACHABLE',
            `tools/list failed: ${String(err)}${tail}`,
            REMEDIATION.WORKER_UNREACHABLE
        );
    }

    const serverName = client.serverName();
    if(serverName !== EXPECTED_SERVER_NAME) {
        await client.close().catch(() => { /* best-effort teardown */ });
        throw new PreflightError(
            'WRONG_BINARY',
            `Unexpected serverInfo.name: got ${String(serverName)}, want ${EXPECTED_SERVER_NAME}`,
            REMEDIATION.WRONG_BINARY
        );
    }

    if(names.length !== EXPECTED_TOOL_COUNT || !sameNameSet(names, EXPECTED_TOOL_NAMES)) {
        await client.close().catch(() => { /* best-effort teardown */ });
        throw new PreflightError(
            'WRONG_BINARY',
            `Unexpected tool set: got ${names.length} tools [${names.join(', ')}]`,
            REMEDIATION.WRONG_BINARY
        );
    }

    return client;
}

/**
 * Stage 3: one cheap REAL Safari call (`tabs_context`) to prove the extension
 * is connected. Retries ONCE with a generous timeout to ride out the
 * enabled-but-unloaded worker self-heal after a fresh install.
 */
async function checkSafariCanary(client: E2EClient): Promise<void> {
    let res = await safeTabsContext(client);
    if(res === 'timeout') {
        // One self-heal retry: the first wake may have demand-launched the
        // worker but raced its idle-exit/enabled-but-unloaded state.
        res = await safeTabsContext(client);
    }

    if(res === 'timeout') {
        const tail = await readStderrTail(client);
        throw new PreflightError(
            'EXTENSION_NOT_CONNECTED',
            `tabs_context timed out twice (worker/extension unreachable)${tail}`,
            REMEDIATION.EXTENSION_NOT_CONNECTED
        );
    }
    if(res === 'error') {
        throw new PreflightError(
            'EXTENSION_ERROR',
            'tabs_context returned a tool-level error (Safari reachable but failing)',
            REMEDIATION.EXTENSION_ERROR
        );
    }
    // res === 'ok' → Safari answered with a tabs array. PASS.
}

type CanaryOutcome = 'ok' | 'error' | 'timeout';

/** Run the canary `tabs_context`, classifying timeout vs tool-error vs ok. */
async function safeTabsContext(client: E2EClient): Promise<CanaryOutcome> {
    try {
        const res = await client.callToolWithTimeout('tabs_context', {}, PREFLIGHT_CALL_MS);
        if(res.isError) {
            return 'error';
        }
        // A PASS requires an actual tabs array in the result payload.
        const data = res.data as { tabs?: unknown } | undefined;
        return Array.isArray(data?.tabs) ? 'ok' : 'error';
    } catch{
        // SDK threw — protocol fault or request timeout. Treat as timeout
        // (unreachable) for canary purposes.
        return 'timeout';
    }
}

/** A Node stream object that may expose a synchronous `read()`. */
interface SyncReadable {
    read?: (size?: number) => Buffer | string | null
}

/** Read whatever stderr chunks are already buffered, without blocking. */
function drainBufferedChunks(stream: SyncReadable): string[] {
    const chunks: string[] = [];
    const read = stream.read;
    if(typeof read !== 'function') {
        return chunks;
    }
    for(let chunk = read.call(stream); chunk !== null; chunk = read.call(stream)) {
        chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    }
    return chunks;
}

/** Read the tail of the spawned binary's buffered stderr, for diagnostics. */
async function readStderrTail(client: E2EClient): Promise<string> {
    // `await` keeps the signature uniform with the async preflight stages and
    // leaves room for a future blocking read; today it drains synchronously.
    await Promise.resolve();
    const stream: SyncReadable | null = client.stderr;
    if(stream === null) {
        return '';
    }
    const text = drainBufferedChunks(stream).join('').trim();
    if(text.length === 0) {
        return '';
    }
    const tail = text.split('\n').slice(-8).join('\n');
    return `\n--- spawned stderr (tail) ---\n${tail}`;
}

/** Order-insensitive set equality for the two name lists. */
function sameNameSet(got: readonly string[], want: readonly string[]): boolean {
    if(got.length !== want.length) {
        return false;
    }
    const wantSet = new Set(want);
    return got.every(n => wantSet.has(n));
}

/**
 * Run all three preflight stages.
 *
 * On success returns `{ status: 'PASS', client }` — the caller (the preload)
 * keeps the live client for the suite. On any failure throws a
 * {@link PreflightError} (with the failing stage's client already torn down).
 */
export async function runPreflight(): Promise<PreflightOk> {
    const binaryPath = resolveBinaryPath();
    checkBinaryExecutable(binaryPath);
    const client = await checkHandshake(binaryPath);
    try {
        await checkSafariCanary(client);
    } catch (err) {
        await client.close().catch(() => { /* best-effort teardown */ });
        throw err;
    }
    return { status: 'PASS', client };
}
