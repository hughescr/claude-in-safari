/**
 * E2E tier: platform stubs (the not_supported contract for the 5 unimplemented
 * tools).
 *
 * Five of the 20 tools are intentionally UNIMPLEMENTED on Safari — they need a
 * native bridge or describe a Chrome-only concept with no Safari analogue. Each
 * is registered as a stub (`src/extension/stubs/handlers.ts`) that rejects with
 * `NotSupportedError`, so callers get a typed `not_supported` envelope rather
 * than `unknown_tool`. This file proves that contract end-to-end through the
 * real shim → worker → Safari path. The all-20 coverage check now lives in the ungated static scan
 * `e2e/tools/_coverage.e2e.test.ts` (source-scan, order-independent), not here.
 *
 * ERROR-ENVELOPE SHAPE (verified against src/errors/base.ts `promoteRequires`,
 * ToolDispatcher.swift, MCPServer.swift, and tests/contract/fixtures/*.json):
 *   - The stub handlers pass `requires` inside the `data` bag at the callsite
 *     (e.g. `{ tool: 'file_upload', requires: 'native_bridge' }`), but
 *     `SafariConnectorError.toJSON()` LIFTS a string `requires` to a top-level
 *     `error.requires` sibling and STRIPS it from `error.data`. The Swift side
 *     forwards only `err.data` into `_meta.data`, so `requires` NEVER reaches
 *     `ToolResult.errorData`. The capability token survives ONLY in the
 *     human-readable message → `ToolResult.text` (formatted `"[<code>] <msg>"`).
 *   - Therefore every stub error is asserted via `errorCode` (`not_supported`)
 *     PLUS a stable substring of `res.text` — NEVER via `errorData.requires`.
 *   - The NON-`requires` `data` fields survive: `errorData.tool` is retained and
 *     IS asserted as structured proof the right stub rejected.
 *
 * REF DISCIPLINE for `file_upload`: the stub validates `ref` at the boundary
 * BEFORE rejecting `not_supported` (`buildRefAwareNotSupportedHandler` →
 * `validateRefId`). That validation is FORMAT-ONLY (`/^ref_\d+$/`); it does NOT
 * resolve the ref through the per-tab `refMap`. So a well-formed-but-fictional
 * `ref_1` passes the format gate and falls through to `not_supported`, while a
 * malformed ref (`"nope"`) is rejected earlier with `invalid_ref`. We cover
 * BOTH: a minted REAL ref (via `find` on /refs) for the not_supported path, and
 * a malformed ref for the invalid_ref path. Refs are never cached across a
 * navigation — each case mints/uses its ref in one freshly-navigated tab.
 *
 * Imports are restricted to the two frozen harness modules (`context`,
 * `assertions`) plus the hardcoded name list in the harness `config` (which is
 * NOT under the `src/**` boundary graph) per the suite contract.
 */

import { expect } from 'bun:test';
import { expectToolError, pollUntil } from '../harness/assertions';
import {
    gatedDescribe,
    gatedIt,
    getBaseUrl,
    getClient,
    withTab
} from '../harness/context';

/** Per-call timeout budget — worker cold-launch + accept backoff headroom. */
const CALL_TIMEOUT_MS = 45_000;
/** Poll interval while waiting for navigate's (un-awaited) page load. */
const POLL_INTERVAL_MS = 300;

/** Shape of one `find` match (subset — only the refId is consumed here). */
interface FindMatch {
    refId: string
}

/** Shape of the `find` handler result envelope (subset). */
interface FindData {
    matches: FindMatch[]
}

/**
 * Navigate `tabId` to `url`, then poll `get_page_text` until its extracted text
 * contains `marker`. This is the load barrier — navigate does NOT await page
 * load (see CLAUDE.md / navigate.ts), so content reads before this returns can
 * race the empty initial document.
 */
async function navigateAndAwait(
    tabId: number,
    url: string,
    marker: string
): Promise<void> {
    const nav = await getClient().callTool('navigate', { url, tabId });
    if(nav.isError) {
        throw new Error(`navigate failed [${nav.errorCode ?? 'unknown'}]: ${nav.text}`);
    }
    await pollUntil(
        async () => {
            const res = await getClient().callTool('get_page_text', { tabId });
            if(res.isError) {
                return false;
            }
            const data = res.data as { text?: string } | undefined;
            return data?.text?.includes(marker) ?? false;
        },
        { timeoutMs: CALL_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS }
    );
}

/**
 * Mint a REAL wire ref by running `find` against the loaded `/refs` fixture and
 * returning the first match's refId. The stub's format-only validator accepts
 * any `ref_<digits>`, but using a genuinely-allocated ref keeps the not_supported
 * path honest (it proves the rejection is about the missing capability, not the
 * ref). Throws if `find` errored or produced no match.
 */
async function mintRefId(tabId: number): Promise<string> {
    const res = await getClient().callTool('find', { query: 'Item 1', tabId });
    if(res.isError) {
        throw new Error(`find (to mint a ref) failed [${res.errorCode ?? 'unknown'}]: ${res.text}`);
    }
    const data = res.data as FindData;
    const first = data.matches[0];
    if(first === undefined) {
        throw new Error(`find returned no matches to mint a ref from: ${res.text}`);
    }
    expect(first.refId).toMatch(/^ref_\d+$/);
    return first.refId;
}

gatedDescribe('platform stubs (not_supported)', () => {
    gatedIt('file_upload with a VALID minted ref rejects not_supported (native bridge)', async () => {
        const url = `${getBaseUrl()}/refs`;
        await withTab(async (tabId) => {
            // file_upload validates `ref` FIRST; mint a real one so the only
            // remaining failure is the missing native-bridge capability.
            await navigateAndAwait(tabId, url, 'Item 1');
            const ref = await mintRefId(tabId);

            const res = await getClient().callTool('file_upload', {
                paths: ['/tmp/x.txt'],
                ref,
                tabId,
            });
            const errData = expectToolError(res, 'not_supported') as { tool?: unknown };
            // `requires` is stripped from errorData on the wire — assert the
            // capability via the human-readable message text instead.
            expect(res.text).toContain('native bridge');
            // The non-`requires` `data` field survives; assert it as structured proof.
            expect(errData.tool).toBe('file_upload');
        }, url);
    });

    gatedIt('file_upload with a MALFORMED ref is rejected invalid_ref before not_supported', async () => {
        const url = `${getBaseUrl()}/refs`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Item 1');

            // A ref that fails `/^ref_\d+$/` is rejected at the boundary by
            // `validateRefId` (InvalidRefError → `invalid_ref`) BEFORE the
            // not_supported rejection — proves the boundary order.
            const res = await getClient().callTool('file_upload', {
                paths: ['/tmp/x.txt'],
                ref:   'nope',
                tabId,
            });
            expectToolError(res, 'invalid_ref');
        }, url);
    });

    gatedIt('upload_image rejects not_supported (native bridge)', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwait(tabId, url, 'Hello E2E');

            // `ref` is OPTIONAL on upload_image (the coordinate path omits it);
            // omit it here so the call lands directly on not_supported.
            const res = await getClient().callTool('upload_image', {
                imageId: 'img_x',
                tabId,
            });
            const errData = expectToolError(res, 'not_supported') as { tool?: unknown };
            expect(res.text).toContain('native bridge');
            expect(errData.tool).toBe('upload_image');
        }, url);
    });

    gatedIt('switch_browser rejects not_supported (single Safari instance)', async () => {
        // switch_browser takes NO params and is not tab-scoped, but use a tab so
        // the call rides the same worker/session lifecycle as the rest.
        await withTab(async (_tabId) => {
            const res = await getClient().callTool('switch_browser', {});
            const errData = expectToolError(res, 'not_supported') as { tool?: unknown };
            expect(res.text).toContain('single Safari');
            expect(errData.tool).toBe('switch_browser');
        });
    });

    gatedIt('shortcuts_execute rejects not_supported (no Safari registry)', async () => {
        await withTab(async (tabId) => {
            const res = await getClient().callTool('shortcuts_execute', { tabId });
            const errData = expectToolError(res, 'not_supported') as { tool?: unknown };
            expect(res.text).toContain('shortcuts_execute is not supported');
            expect(errData.tool).toBe('shortcuts_execute');
        });
    });

    gatedIt('shortcuts_list rejects not_supported (no Safari registry)', async () => {
        await withTab(async (tabId) => {
            const res = await getClient().callTool('shortcuts_list', { tabId });
            const errData = expectToolError(res, 'not_supported') as { tool?: unknown };
            expect(res.text).toContain('shortcuts_list is not supported');
            expect(errData.tool).toBe('shortcuts_list');
        });
    });
});
