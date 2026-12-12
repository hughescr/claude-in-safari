/**
 * E2E tier: `pageDiff` — the line diff of the page an acting call returns.
 *
 * The contract (`docs/PROTOCOL.md` "Result data: page diff"): a call that
 * acts on a page (`computer` click family, `hover`, `scroll`, `scroll_to`,
 * `type`, `key`, `wait`, `left_click_drag`; `form_input`,
 * `javascript_tool`, `resize_window`; a `browser_batch` with such a step)
 * returns `pageDiff`, the whole element tree at full depth, one node per line,
 * read right before the call and right after it returns (no wait):
 *   - `[diff — N% changed]` then hunks, lines prefixed `- `, `+ ` or two spaces;
 *   - `(no changes when the call returned)`;
 *   - `[diff skipped: <reason>]`, e.g. when the action loaded a new page, or
 *     the tab (a new one) reports no URL;
 *   - the `refId`s on added lines are valid refs.
 * An effect that lands after the call returned is not in its diff.
 * Calls that do not act on a page (`navigate`, …) have no `pageDiff`.
 *
 * The cases that only add to a /basic page (a `wait` on it, a `javascript_tool`
 * insertion, a same-document URL change) share one loaded page
 * (`harness/shared-page.ts`): each asserts only the diff of its own call, of
 * elements only it adds, and no case navigates it. Every other case opens its
 * own tab on a CSP-free fixture route (`e2e/harness/fixture-server.ts`) and
 * waits for its title first: the link click and the timer navigation load a
 * new page, `navigate` is the call under test, the new-tab case needs a new
 * tab, and the checkbox case is the only one on /form.
 */

import { expect } from 'bun:test';
import { expectOk, readBackString } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';
import { refByElementId, waitForTitle } from '../harness/page';
import { sharedPage } from '../harness/shared-page';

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

gatedDescribe('pageDiff on one /basic page', () => {
    const page = sharedPage({ path: '/basic?group=page-diff', title: 'E2E Basic Page' });

    gatedIt('wait on a static page gives (no changes when the call returned)', async () => {
        await page.run(async (tabId) => {
            const data = expectOk(await getClient().callTool('computer', { action: 'wait', duration: 1, tabId })) as DiffData;
            expect(data.pageDiff).toBe('(no changes when the call returned)');
        });
    });

    gatedIt('a javascript_tool insertion is a + line whose ref then resolves', async () => {
        await page.run(async (tabId) => {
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
        });
    });

    // A same-document URL change keeps the document, so the call is diffed
    // as usual: the tab's URL and the document's agree again by the time the
    // "after" read is taken, and the added element shows as a `+` line.
    for(const [label, change, id] of [
        ['history.pushState', 'history.pushState({}, "", "/basic?route=2");', 'diffPushState'],
        ['a location.hash change', 'location.hash = "section2";', 'diffHash'],
    ] as const) {
        gatedIt(`${label} during the call is diffed normally, not reported as a new page`, async () => {
            await page.run(async (tabId) => {
                const data = expectOk(await getClient().callTool('javascript_tool', {
                    action: 'javascript_exec',
                    text:   [
                        change,
                        'const b = document.createElement("button");',
                        `b.id = "${id}";`,
                        'b.textContent = "Added after a route change";',
                        'document.body.appendChild(b);',
                        '"changed"',
                    ].join(' '),
                    tabId,
                })) as DiffData;
                expect(data.pageDiff).toMatch(/^\[diff — (?:<1|\d+)% changed\]\n/);
                const added = changedLines(data.pageDiff ?? '').filter(l => l.sign === '+');
                const button = added.find(l => (l.node.attributes as Record<string, unknown> | undefined)?.id === id);
                expect(button?.node.tagName).toBe('BUTTON');
            });
        });
    }
});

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
            // `checked` is always written for a checkbox: false before, true after.
            expect((lines[0]?.node.state as Record<string, unknown> | undefined)?.checked).toBe(false);
            expect((lines[1]?.node.state as Record<string, unknown> | undefined)?.checked).toBe(true);
            expect(await readBackString(tabId, 'String(document.getElementById("agree").checked)')).toBe('true');
        }, `${getBaseUrl()}/form`);
    });

    // A click on a link returns as soon as the click is delivered, and the
    // "after" read is taken right then: whether the navigation has started,
    // or already replaced the page, by that moment is not fixed. So the click
    // case asserts only that its `pageDiff` is one of the forms the contract
    // allows, then that the new page loads; the new-page note is asserted
    // where it is certain, on a `wait` during which the navigation happens.
    gatedIt('a link click returns a pageDiff in one of its forms, and the new page then loads', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            const ref = await refByElementId(tabId, 'lnk');
            const data = expectOk(await getClient().callTool('computer', { action: 'left_click', ref, tabId })) as DiffData;
            expect(data.pageDiff).toMatch(/^(?:\[diff — (?:<1|\d+)% changed[\];]|\(no changes when the call returned|\[diff skipped: )/);
            await waitForTitle(tabId, 'E2E Basic Page 2');
        }, `${getBaseUrl()}/basic`);
    });

    gatedIt('a wait during which the page navigates gives the skipped note naming the new page', async () => {
        await withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            // The navigation starts 2 s after this call; the `wait` below
            // reads the page well before that and again after 5 s, when the
            // loopback fixture has long finished loading.
            expectOk(await getClient().callTool('javascript_tool', {
                action: 'javascript_exec',
                text:   'setTimeout(() => { location.href = "/basic2"; }, 2000); "scheduled"',
                tabId,
            }));
            const data = expectOk(await getClient().callTool('computer', { action: 'wait', duration: 5, tabId })) as DiffData;
            expect(data.pageDiff).toStartWith('[diff skipped: the action loaded a new page: ');
            expect(data.pageDiff).toContain('/basic2');
            expect(data.pageDiff).toContain('E2E Basic Page 2');
        }, `${getBaseUrl()}/basic`);
    });

    // A new tab (`tabs_create`) reports no URL and Safari will not script it,
    // so a batch that starts on one (navigate first) has nothing to read
    // "before". The note says so, and the failed read burns no ref numbers:
    // the number a `find` issues after is within a small bound of the one it
    // issued before (a rejected walk would have raised the mark by 106,484).
    gatedIt('a batch that starts on a new tab says the tab reports no URL, and burns no ref numbers', async () => {
        const basic = `${getBaseUrl()}/basic`;
        const issued = async (): Promise<number> => withTab(async (tabId) => {
            await waitForTitle(tabId, 'E2E Basic Page');
            const found = expectOk(await getClient().callTool('find', { query: 'Next', tabId })) as { matches: { refId: string }[] };
            const refId = found.matches[0]?.refId ?? '';
            expect(refId).toMatch(/^ref_\d+$/);
            return Number(refId.slice('ref_'.length));
        }, basic);
        const before = await issued();
        const data = await withTab(async blank => expectOk(await getClient().callTool('browser_batch', {
            actions: [
                { name: 'navigate', input: { url: basic, tabId: blank } },
                { name: 'find', input: { query: 'Next', tabId: blank } },
                { name: 'computer', input: { action: 'wait', duration: 1, tabId: blank } },
            ],
        })) as DiffData);
        expect(data.pageDiff).toBe('[diff skipped: the tab reports no URL (a new tab, or a site the extension has no access to)]');
        const after = await issued();
        expect(after).toBeGreaterThan(before);
        expect(after - before).toBeLessThan(1000);
    });

    gatedIt('navigate has no pageDiff', async () => {
        await withTab(async (tabId) => {
            const data = expectOk(await getClient().callTool('navigate', { url: `${getBaseUrl()}/basic2`, tabId })) as DiffData;
            expect(data.pageDiff).toBeUndefined();
            expect(data.pageDiffPath).toBeUndefined();
        }, `${getBaseUrl()}/basic`);
    });
});
