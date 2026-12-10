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
 *      `files.length === 1`, the file name matches the caller-supplied
 *      `filename` (a param-effect assertion — the documented `filename` param,
 *      default `image.png`, must propagate to the synthesized File), and the
 *      file is a real PNG (type `image/png`, non-empty, PNG signature bytes).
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
import { EFFECT_POLL, refByElementId, waitForTitle } from '../harness/page';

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

/** The PNG signature as the fixture reports a file's first 8 bytes (comma-joined decimals). */
const PNG_MAGIC = '137,80,78,71,13,10,26,10';

/**
 * The file the page holds is the screenshot as a PNG: MIME type `image/png`,
 * non-empty, and its bytes (read in the page with `arrayBuffer()`) start with
 * the PNG signature.
 */
async function expectUploadedPng(tabId: number): Promise<void> {
    expect(await readBackString(tabId, 'window.__e2eUploadType')).toBe('image/png');
    expect(await readBackNumber(tabId, 'window.__e2eUploadSize')).toBeGreaterThan(0);
    const magic = await pollUntil(async () => {
        const read = await readBackString(tabId, 'window.__e2eUploadMagic');
        return read.length > 0 ? read : undefined;
    }, EFFECT_POLL);
    expect(magic).toBe(PNG_MAGIC);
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
            await expectUploadedPng(tabId);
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
            await expectUploadedPng(tabId);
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
