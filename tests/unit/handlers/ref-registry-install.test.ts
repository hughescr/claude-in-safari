/**
 * Install-on-miss: `find` / `read_page` call their injected function; when
 * the page has no ref registry it returns `{ registryMissing: true }` and the
 * handler installs the registry (`installRefRegistry`) in the same tab and
 * ISOLATED world, then calls the function once more, all inside one
 * `RefHwm.allocate` turn.
 *
 * Pinned here:
 *   - the call sequence (sentinel, install, retry with the same args/hwm);
 *   - a second sentinel is an `InternalError`;
 *   - failures before the retry (the page provably numbered nothing) do not
 *     raise the mark by the call's reserve; a failed retry, or a failed first
 *     call, still does;
 *   - a ref lookup on a page with no registry is a plain miss: `ref_stale` at
 *     or below the mark, `ref_unknown` above it, and no registry is created.
 */
import { describe, expect, it } from 'bun:test';
import { createPageBrowserApi, type ExecuteScriptDetailsLike, missingTabError } from '../../helpers/mock-browser';
import { isolateRefState, REF_REGISTRY_KEY } from '../../helpers/ref-hwm';
import { ErrorCode, InternalError, RefStaleError, RefUnknownError, TabNotFoundError } from '@/errors';
import { buildComputerHandler } from '@/extension/capture';
import { buildFindHandler, buildReadPageHandler, refHwm } from '@/extension/dom';
import { findInjected } from '@/extension/dom/injected-find';
import { readPageInjected } from '@/extension/dom/injected-read-page';
import { installRefRegistry } from '@/extension/dom/injected-ref-registry';
import { buildFormInputHandler } from '@/extension/input';

isolateRefState();

const MISSING = { registryMissing: true };
const FIND_RESULT = { matches: [{ refId: 'ref_6', tagName: 'BUTTON', text: 'go', role: 'button', attributes: {}, score: 100 }], total: 1, counter: 6 };
/** `find`'s reserve: the most numbers one `find` can issue. */
const FIND_RESERVE = 20;

type Reply = (details: ExecuteScriptDetailsLike) => unknown;

/** A browser (one open tab, id 1) whose n-th `executeScript` call is answered by `replies[n]`. */
function scripted(replies: Reply[], pageForUnknownTabs = true): { browser: ReturnType<typeof createPageBrowserApi>, calls: ExecuteScriptDetailsLike[] } {
    let n = 0;
    const browser = createPageBrowserApi({
        pageForUnknownTabs,
        tabs:              [{ id: 1, windowId: 1, index: 0, url: 'https://x.test/', title: '', active: true }],
        executeScriptStub: (details) => {
            const reply = replies[n];
            n += 1;
            if(reply === undefined) {
                throw new Error(`unexpected executeScript call #${n.toString()}`);
            }
            return reply(details);
        },
    });
    return { browser, calls: browser.calls.executeScript };
}

const frame = (result: unknown): Reply => () => [{ result }];
const reject = (message: string): Reply => () => Promise.reject(new Error(message));

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    throw new Error('expected a rejection');
}

describe('install-on-miss for allocating tools', () => {
    it('find: sentinel, install, then the retry succeeds with the same args in the same tab and world', async () => {
        refHwm.observe(5);
        const { browser, calls } = scripted([frame(MISSING), frame({ installed: true }), frame(FIND_RESULT)]);
        const result = await buildFindHandler({ browser, refHwm })({ query: 'go', tabId: 4 });

        expect(result.matches.map(m => m.refId)).toEqual(['ref_6']);
        expect(calls.map(c => c.func as unknown)).toEqual([findInjected, installRefRegistry, findInjected]);
        expect(calls.map(c => c.target)).toEqual([{ tabId: 4 }, { tabId: 4 }, { tabId: 4 }]);
        expect(calls.map(c => c.world)).toEqual(['ISOLATED', 'ISOLATED', 'ISOLATED']);
        expect(calls[1]?.args).toEqual([]);
        expect(calls[0]?.args).toEqual([{ query: 'go', limit: 20, hwm: 5 }]);
        expect(calls[2]?.args).toEqual(calls[0]?.args);
        expect(refHwm.get()).toBe(6);
    });

    it('read_page: sentinel, install, then the retry succeeds', async () => {
        const tree = { root: null, truncated: false, url: 'https://x.test/', title: 'x', counter: 0 };
        const { browser, calls } = scripted([frame(MISSING), frame({ installed: true }), frame(tree)]);
        const result = await buildReadPageHandler({ browser, refHwm })({ tabId: 2 });

        expect(result.root).toBeNull();
        expect(calls.map(c => c.func as unknown)).toEqual([readPageInjected, installRefRegistry, readPageInjected]);
        expect(calls[2]?.args).toEqual(calls[0]?.args);
    });

    it('a page that already has a registry costs one call', async () => {
        const { browser, calls } = scripted([frame(FIND_RESULT)]);
        await buildFindHandler({ browser, refHwm })({ query: 'go', tabId: 1 });
        expect(calls).toHaveLength(1);
    });

    it('a second sentinel is an internal_error and does not raise the mark', async () => {
        refHwm.observe(5);
        const { browser, calls } = scripted([frame(MISSING), frame({ installed: true }), frame(MISSING), frame(FIND_RESULT)]);
        const find = buildFindHandler({ browser, refHwm });

        const error = await failureOf(find({ query: 'go', tabId: 1 }));
        expect(error).toBeInstanceOf(InternalError);
        expect((error as InternalError).code).toBe(ErrorCode.InternalError);
        expect((error as InternalError).data).toMatchObject({ reason: 'ref-registry-missing', tabId: 1 });
        expect(refHwm.get()).toBe(5);

        // The next allocation numbers from the same mark: nothing was reserved.
        await find({ query: 'go', tabId: 1 });
        expect((calls[3]?.args[0] as { hwm: number }).hwm).toBe(5);
    });

    it('a failed install does not raise the mark (the page numbered nothing)', async () => {
        refHwm.observe(5);
        const { browser } = scripted([frame(MISSING), reject('install failed')]);
        const error = await failureOf(buildFindHandler({ browser, refHwm })({ query: 'go', tabId: 1 }));
        expect((error as Error).message).toContain('(install failed)');
        expect(refHwm.get()).toBe(5);
    });

    it('a failed retry still raises the mark by the reserve (it may have numbered)', async () => {
        refHwm.observe(5);
        const { browser } = scripted([frame(MISSING), frame({ installed: true }), reject('retry failed')]);
        const error = await failureOf(buildFindHandler({ browser, refHwm })({ query: 'go', tabId: 1 }));
        expect((error as Error).message).toContain('(retry failed)');
        expect(refHwm.get()).toBe(5 + FIND_RESERVE);
    });

    it('a failed first call still raises the mark by the reserve, tab-not-found (the tab closed after the probe) included', async () => {
        refHwm.observe(5);
        const { browser } = scripted([() => {
            browser._setTabs([]);
            return Promise.reject(missingTabError(1));
        }], false);
        expect(await failureOf(buildFindHandler({ browser, refHwm })({ query: 'go', tabId: 1 }))).toBeInstanceOf(TabNotFoundError);
        expect(refHwm.get()).toBe(5 + FIND_RESERVE);
    });
});

describe('ref lookups on a page with no registry', () => {
    /** A browser that runs the injected function the handler names; the page has no registry. */
    function pageBrowser(): { browser: never, calls: unknown[] } {
        const calls: unknown[] = [];
        const browser = {
            tabs: {
                get:               (tabId: number) => Promise.resolve({ id: tabId, windowId: 1, url: 'https://x.test/' }),
                captureVisibleTab: () => Promise.resolve('data:image/png;base64,AAAA'),
            },
            scripting: {
                executeScript: (details: { func: (...a: unknown[]) => unknown, args: unknown[] }) => {
                    calls.push(details.func);
                    return Promise.resolve([{ result: details.func(...details.args) }]);
                },
            },
        };
        return { browser: browser as never, calls };
    }

    it('computer.scroll_to: stale at or below the mark, unknown above it, and no registry is created', async () => {
        refHwm.observe(5);
        const { browser, calls } = pageBrowser();
        const computer = buildComputerHandler({ browser, refHwm });

        expect(await failureOf(computer({ action: 'scroll_to', tabId: 1, ref: 'ref_3' }))).toBeInstanceOf(RefStaleError);
        expect(await failureOf(computer({ action: 'scroll_to', tabId: 1, ref: 'ref_9' }))).toBeInstanceOf(RefUnknownError);
        // One call each: a lookup never installs the registry.
        expect(calls).toHaveLength(2);
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
        expect(refHwm.get()).toBe(5);
    });

    it('form_input: the same rule', async () => {
        refHwm.observe(5);
        const { browser } = pageBrowser();
        const formInput = buildFormInputHandler({ browser, refHwm });

        expect(await failureOf(formInput({ tabId: 1, ref: 'ref_5', value: 'x' }))).toBeInstanceOf(RefStaleError);
        expect(await failureOf(formInput({ tabId: 1, ref: 'ref_6', value: 'x' }))).toBeInstanceOf(RefUnknownError);
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
    });
});
