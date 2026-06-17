/**
 * `upload_image` end-to-end suite (ref-only arm).
 *
 * Drives the SHIPPED ref-only surface against REAL Safari through the installed
 * shim → worker → extension path:
 *   1. navigate to the `/upload` fixture (a page with `<input type="file">`),
 *   2. take a `computer` screenshot to mint a REAL in-session `imageId`,
 *   3. `read_page` the file input to mint a REAL `ref`,
 *   4. `upload_image{imageId, ref, tabId, filename}` → EXPECT OK with
 *      `applied:true`, and verify via read-back that the input now has
 *      `files.length === 1` and the file name matches the caller-supplied
 *      `filename` (a param-effect assertion — the documented `filename` param,
 *      default `image.png`, must propagate to the synthesized File).
 *
 * Plus the three error arms the contract promises:
 *   - unknown / evicted `imageId` → `invalid_params`,
 *   - `ref` + `coordinate` together → `invalid_params`,
 *   - `coordinate`-only → `not_supported` (requires `native_bridge`).
 *
 * Confirmed against:
 *   - `src/extension/capture/upload-image.ts` — params (`imageId` required,
 *     `ref` XOR `coordinate`), success result (`applied`, `ref`, `imageId`,
 *     `filename`), and the typed errors.
 *   - `src/extension/capture/injected-upload-image.ts` — sets `input.files` via
 *     a synthesized `DataTransfer` and dispatches `input`/`change`.
 *   - `app/ClaudeSafariConnector/ToolRegistry.swift` — the `upload_image`
 *     addendum (ref path supported; coordinate path not_supported).
 *
 * Imports ONLY from `../harness/context` and `../harness/assertions`, per the
 * frozen harness API.
 */

import { expect } from 'bun:test';
import {
    expectOk,
    expectToolError,
    pollUntil,
    readBackNumber,
    readBackString
} from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

/** A `read_page` node, as returned by the live handler (subset we read). */
interface PageNode {
    refId:      string
    attributes: Record<string, string>
    children:   PageNode[]
}

const READY_POLL = { timeoutMs: 20_000, intervalMs: 250 } as const;
const EFFECT_POLL = { timeoutMs: 15_000, intervalMs: 200 } as const;

/** Wait until the tab's document.title equals `expected` (navigate is async). */
async function waitForTitle(tabId: number, expected: string): Promise<void> {
    await pollUntil(
        async () => (await readBackString(tabId, 'document.title')) === expected,
        READY_POLL
    );
}

/** Depth-first search for the node whose `attributes.id` matches `id`. */
function findNodeById(node: PageNode, id: string): PageNode | undefined {
    if(node.attributes.id === id) {
        return node;
    }
    for(const child of node.children) {
        const hit = findNodeById(child, id);
        if(hit !== undefined) {
            return hit;
        }
    }
    return undefined;
}

/** Resolve a fresh `ref_<N>` for the element with the given DOM `id`. */
async function refByElementId(tabId: number, id: string): Promise<string> {
    const data = expectOk(
        await getClient().callTool('read_page', { tabId, filter: 'all' })
    ) as { root: PageNode | null };
    const root = data.root;
    if(root === null) {
        throw new Error(`read_page returned a null root for tab ${tabId}`);
    }
    const found = findNodeById(root, id);
    if(found === undefined) {
        throw new Error(`no read_page node with id="${id}" in tab ${tabId}`);
    }
    return found.refId;
}

/**
 * Take a `computer` screenshot and return its minted `imageId`. The screenshot
 * path can return `tab_activation_lost` under foreground contention (N-01) — it
 * is retryable, not a code bug. Retry a few times; throw if it never succeeds
 * (the upload happy path genuinely needs a real imageId).
 */
async function mintImageId(tabId: number): Promise<string> {
    for(let attempt = 0; attempt < 4; attempt += 1) {
        const res = await getClient().callTool('computer', { action: 'screenshot', tabId });
        if(!res.isError) {
            const data = expectOk(res) as { imageId?: unknown };
            if(typeof data.imageId === 'string' && data.imageId.length > 0) {
                return data.imageId;
            }
            throw new Error(`screenshot ok but no imageId: ${res.text}`);
        }
        if(res.errorCode !== 'tab_activation_lost') {
            throw new Error(`screenshot failed [${res.errorCode ?? 'unknown'}]: ${res.text}`);
        }

        await new Promise<void>((resolve) => {
            setTimeout(resolve, 200);
        });
    }
    throw new Error('screenshot stayed tab_activation_lost across retries; cannot mint an imageId');
}

function uploadUrl(): string {
    return `${getBaseUrl()}/upload`;
}

gatedDescribe('upload_image (ref arm)', () => {
    gatedIt('populates the file input from a captured screenshot, honoring filename (applied:true)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Upload');
            const imageId = await mintImageId(tabId);
            const ref = await refByElementId(tabId, 'file');

            // Pass an explicit filename so the assertion proves the documented
            // `filename` param's EFFECT, not merely that the default matched.
            const wantFilename = 'mydoc.png';
            const res = await getClient().callTool('upload_image', { imageId, ref, tabId, filename: wantFilename });
            const data = expectOk(res) as {
                applied?:  unknown
                ref?:      unknown
                imageId?:  unknown
                filename?: unknown
            };
            expect(data.applied).toBe(true);
            expect(data.ref).toBe(ref);
            expect(data.imageId).toBe(imageId);
            expect(data.filename).toBe(wantFilename);

            // Param-effect assertion: the file input actually holds one file,
            // and its name matches the caller-supplied filename (proves the
            // param propagates all the way to the synthesized page-side File).
            await pollUntil(
                async () => (await readBackNumber(tabId, 'window.__e2eUploadCount')) === 1,
                EFFECT_POLL
            );
            const name = await readBackString(tabId, 'window.__e2eUploadName');
            expect(name).toBe(wantFilename);
        }, uploadUrl());
    });

    gatedIt('defaults the filename to image.png when none is supplied', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Upload');
            const imageId = await mintImageId(tabId);
            const ref = await refByElementId(tabId, 'file');

            const res = await getClient().callTool('upload_image', { imageId, ref, tabId });
            const data = expectOk(res) as { applied?: unknown, filename?: unknown };
            expect(data.applied).toBe(true);
            // Default matches the upstream schema's documented default.
            expect(data.filename).toBe('image.png');

            await pollUntil(
                async () => (await readBackNumber(tabId, 'window.__e2eUploadCount')) === 1,
                EFFECT_POLL
            );
            const name = await readBackString(tabId, 'window.__e2eUploadName');
            expect(name).toBe('image.png');
        }, uploadUrl());
    });

    gatedIt('rejects an unknown imageId with invalid_params', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Upload');
            const ref = await refByElementId(tabId, 'file');
            // Never minted in this session → no retained bytes.
            const res = await getClient().callTool('upload_image', {
                imageId: 'img_never_minted', ref, tabId,
            });
            expectToolError(res, 'invalid_params');
        }, uploadUrl());
    });

    gatedIt('rejects ref + coordinate together with invalid_params', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Upload');
            const imageId = await mintImageId(tabId);
            const ref = await refByElementId(tabId, 'file');
            const res = await getClient().callTool('upload_image', {
                imageId, ref, coordinate: [10, 20], tabId,
            });
            expectToolError(res, 'invalid_params');
        }, uploadUrl());
    });

    gatedIt('rejects the coordinate-only arm with not_supported (native bridge)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Upload');
            const imageId = await mintImageId(tabId);
            const res = await getClient().callTool('upload_image', {
                imageId, coordinate: [10, 20], tabId,
            });
            const errData = expectToolError(res, 'not_supported') as { tool?: unknown };
            expect(res.errorRequires).toBe('native_bridge');
            expect(errData.tool).toBe('upload_image');
        }, uploadUrl());
    });
});
