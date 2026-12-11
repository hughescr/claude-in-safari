/**
 * E2E tier: `pageDiff` — the line diff of the page an acting call returns.
 *
 * The published contract (`ToolRegistry.pageDiffNote` in
 * `app/ClaudeSafariConnector/ToolRegistry.swift`): a call that acts on a page
 * (`computer` click family, `hover`, `scroll`, `scroll_to`, `type`, `key`,
 * `wait`, `left_click_drag`; `form_input`, `file_upload`, `upload_image`,
 * `javascript_tool`, `resize_window`; a `browser_batch` with such a step)
 * returns `pageDiff`, the page read as `read_page` reads it, one node per line,
 * before the action and 400 ms after it:
 *   - `[diff — N% changed]` then hunks, lines prefixed `- `, `+ ` or two spaces;
 *   - `(no changes)`;
 *   - `[diff skipped: <reason>]`, e.g. when the action loaded a new page;
 *   - the `refId`s on added lines are valid refs.
 * Calls that do not act on a page (`navigate`, …) have no `pageDiff`.
 *
 * Every case opens its own tab on a CSP-free fixture route
 * (`e2e/harness/fixture-server.ts`) and waits for its title first.
 */

import { expect } from 'bun:test';
import { expectOk, readBackString } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';
import { refByElementId, waitForTitle } from '../harness/page';

/** A result carrying `pageDiff` (and, when it was saved, its file fields). */
interface DiffData {
    pageDiff?:     string
    pageDiffPath?: string
}

/** The node JSON of every changed line of a diff, with its `- ` / `+ ` sign. */
function changedLines(diff: string): { sign: '-' | '+', node: Record<string, unknown> }[] {
    return diff.split('\n').flatMap((line) => {
        const sign = line.slice(0, 2);
        if(sign !== '- ' && sign !== '+ ') {
            return [];
        }
        return [{ sign: sign === '- ' ? '-' : '+', node: JSON.parse(line.slice(2).trimStart()) as Record<string, unknown> }];
    });
}

gatedDescribe('pageDiff', () => {
    gatedIt('ticking a checkbox (form_input) shows its line removed and re-added with state.checked', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Form');
            const ref = await refByElementId(tabId, 'agree');
            const data = expectOk(await getClient().callTool('form_input', { ref, value: true, tabId })) as DiffData;
            expect(data.pageDiff).toBeDefined();
            const diff = data.pageDiff ?? '';
            expect(diff).toMatch(/^\[diff — \d+% changed\]\n/);
            const lines = changedLines(diff).filter(l => l.node.refId === ref);
            expect(lines.map(l => l.sign)).toEqual(['-', '+']);
            expect((lines[0]?.node.state as Record<string, unknown> | undefined)?.checked).toBeUndefined();
            expect((lines[1]?.node.state as Record<string, unknown> | undefined)?.checked).toBe(true);
            expect(await readBackString(tabId, 'String(document.getElementById("agree").checked)')).toBe('true');
        }, `${getBaseUrl()}/form`);
    });

    gatedIt('wait on a static page gives (no changes)', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            const data = expectOk(await getClient().callTool('computer', { action: 'wait', duration: 1, tabId })) as DiffData;
            expect(data.pageDiff).toBe('(no changes)');
        }, `${getBaseUrl()}/basic`);
    });

    gatedIt('a javascript_tool insertion is a + line whose ref then resolves', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            const insert = [
                'const b = document.createElement("button");',
                'b.id = "diffAdded";',
                'b.textContent = "Added by diff test";',
                'document.body.appendChild(b);',
                '"inserted"',
            ].join(' ');
            const data = expectOk(await getClient().callTool('javascript_tool', {
                action: 'javascript_exec',
                text:   insert,
                tabId,
            })) as DiffData;
            const added = changedLines(data.pageDiff ?? '').filter(l => l.sign === '+');
            const button = added.find(l => (l.node.attributes as Record<string, unknown> | undefined)?.id === 'diffAdded');
            expect(button?.node.tagName).toBe('BUTTON');
            expect(button?.node.name).toBe('Added by diff test');
            const ref = String(button?.node.refId);
            expect(ref).toMatch(/^ref_\d+$/);
            const sub = expectOk(await getClient().callTool('read_page', { tabId, ref_id: ref })) as { root: { refId: string, tagName: string } | null };
            expect(sub.root?.refId).toBe(ref);
            expect(sub.root?.tagName).toBe('BUTTON');
        }, `${getBaseUrl()}/basic`);
    });

    gatedIt('a click that loads a new page gives the skipped note naming it', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            const ref = await refByElementId(tabId, 'lnk');
            const data = expectOk(await getClient().callTool('computer', { action: 'left_click', ref, tabId })) as DiffData;
            expect(data.pageDiff).toStartWith('[diff skipped: the action loaded a new page: ');
            expect(data.pageDiff).toContain('/basic2');
            expect(data.pageDiff).toContain('E2E Basic Page 2');
        }, `${getBaseUrl()}/basic`);
    });

    gatedIt('navigate has no pageDiff', async () => {
        await withTab(async (tabId) => {
            const data = expectOk(await getClient().callTool('navigate', { url: `${getBaseUrl()}/basic2`, tabId })) as DiffData;
            expect(data.pageDiff).toBeUndefined();
            expect(data.pageDiffPath).toBeUndefined();
        }, `${getBaseUrl()}/basic`);
    });
});
