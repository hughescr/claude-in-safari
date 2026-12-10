import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { flushMicrotasks } from '../../helpers/microtasks';
import { createMockBrowserApi, makeListenerSet, type MockTabChangeInfo } from '../../helpers/mock-browser';
import { ErrorCode, InvalidParamsError, InvalidUrlError, TabNotFoundError } from '@/errors';
import {
    buildNavigateHandler,
    InvalidUrlReason,
    isSameDocumentNavigation,
    resolveUrl,
    validateNavigationUrl
} from '@/extension/tabs';
import { PROTOCOL_VERSION, parseEnvelope, type ToolResponseOk } from '@/shared';

/** Tab event sources for a hand-rolled browser stub. */
function tabEvents() {
    return {
        onUpdated: makeListenerSet<(tabId: number, changeInfo: MockTabChangeInfo) => void>(),
        onRemoved: makeListenerSet<(tabId: number) => void>(),
    };
}

describe('navigate', () => {
    describe('resolveUrl', () => {
        it('passes through fully-qualified URLs', () => {
            expect(resolveUrl('https://example.com')).toBe('https://example.com');
            expect(resolveUrl('http://example.com')).toBe('http://example.com');
            expect(resolveUrl('chrome://settings/')).toBe('chrome://settings/');
        });
        it('prepends https:// when no protocol is present', () => {
            expect(resolveUrl('example.com')).toBe('https://example.com');
            expect(resolveUrl('example.com/path')).toBe('https://example.com/path');
        });
        it('passes relative paths through unchanged', () => {
            expect(resolveUrl('/path')).toBe('/path');
            expect(resolveUrl('./local')).toBe('./local');
            expect(resolveUrl('../up')).toBe('../up');
            expect(resolveUrl('#anchor')).toBe('#anchor');
            expect(resolveUrl('?query=1')).toBe('?query=1');
        });
    });

    describe('handler', () => {
        const baseTab = { id: 1, windowId: 1, index: 0, url: 'about:blank', title: 'x', active: true };

        it('navigates to a fully-qualified URL', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'https://example.com', tabId: 1 });
            expect(result).toEqual({ tabId: 1, url: 'https://example.com' });
            expect(browser.calls.update).toEqual([{ tabId: 1, props: { url: 'https://example.com' } }]);
        });

        it('auto-prepends https:// for protocol-less URLs', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'example.com', tabId: 1 });
            expect(result.url).toBe('https://example.com');
        });

        it('routes "forward" to tabs.goForward', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'forward', tabId: 1 });
            expect(result).toEqual({ tabId: 1, url: 'forward' });
            expect(browser.calls.goForward).toEqual([1]);
            expect(browser.calls.update).toEqual([]);
        });

        it('routes "back" to tabs.goBack', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'back', tabId: 1 });
            expect(result.url).toBe('back');
            expect(browser.calls.goBack).toEqual([1]);
        });

        it('throws TabNotFoundError when tab does not exist (existence probe, not message-match)', async () => {
            const browser = createMockBrowserApi({ tabs: [] });
            const handler = buildNavigateHandler(browser);
            await expect(handler({ url: 'https://example.com', tabId: 99 }))
                .rejects.toBeInstanceOf(TabNotFoundError);
            // The probe runs BEFORE the mutating call, so an unknown tab must
            // never reach `tabs.update`.
            expect(browser.calls.get).toEqual([99]);
            expect(browser.calls.update).toEqual([]);
        });

        it('maps an unknown tab to tab_not_found even when the browser rejection is a NON-Chrome message', async () => {
            // Regression guard for the Safari divergence: the previous
            // implementation only mapped to TabNotFoundError when the
            // mutating-call rejection matched `/no tab with id/i`. Safari
            // rejects with a different string ("Extension does not have access
            // to this frame"), so message-matching surfaced internal_error.
            // The positive `tabs.get` probe is browser-message-agnostic.
            const browser = {
                tabs: {
                    get:       (_tabId: number) => Promise.reject(new Error('Extension does not have access to this frame')),
                    update:    () => Promise.resolve({ id: 0, url: '' }),
                    goForward: () => Promise.resolve(),
                    goBack:    () => Promise.resolve(),
                    ...tabEvents(),
                },
            };
            const handler = buildNavigateHandler(browser);
            const err = await handler({ url: 'https://example.com', tabId: 42 })
                .then((): unknown => { throw new Error('should have thrown'); })
                .catch((e: unknown) => e);
            expect(err).toBeInstanceOf(TabNotFoundError);
            expect((err as TabNotFoundError).code).toBe(ErrorCode.TabNotFound);
        });

        it('maps a `tabs.get` that RESOLVES to undefined (polyfill no-throw) to tab_not_found', async () => {
            // Some WebExtension polyfills resolve `tabs.get` to undefined for an
            // absent tab rather than rejecting. The probe treats that as
            // not-found too.
            let updateCalled = false;
            const browser = {
                tabs: {
                    get:    (_tabId: number) => Promise.resolve(undefined),
                    update: () => {
                        updateCalled = true;
                        return Promise.resolve({ id: 0, url: '' });
                    },
                    goForward: () => Promise.resolve(),
                    goBack:    () => Promise.resolve(),
                    ...tabEvents(),
                },
            };
            const handler = buildNavigateHandler(browser);
            await expect(handler({ url: 'https://example.com', tabId: 7 }))
                .rejects.toBeInstanceOf(TabNotFoundError);
            expect(updateCalled).toBe(false);
        });

        it('routes "forward"/"back" through the existence probe and rejects unknown tabs as tab_not_found', async () => {
            const browser = createMockBrowserApi({ tabs: [] });
            const handler = buildNavigateHandler(browser);
            await expect(handler({ url: 'forward', tabId: 99 }))
                .rejects.toBeInstanceOf(TabNotFoundError);
            await expect(handler({ url: 'back', tabId: 99 }))
                .rejects.toBeInstanceOf(TabNotFoundError);
            // History APIs must NOT be reached for a missing tab.
            expect(browser.calls.goForward).toEqual([]);
            expect(browser.calls.goBack).toEqual([]);
        });

        it('throws InvalidParamsError for missing url', async () => {
            const browser = createMockBrowserApi();
            const handler = buildNavigateHandler(browser);
            await expect(handler({ tabId: 1 })).rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('throws InvalidParamsError for missing tabId', async () => {
            const browser = createMockBrowserApi();
            const handler = buildNavigateHandler(browser);
            await expect(handler({ url: 'https://x.com' })).rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('throws InvalidParamsError for non-object params', async () => {
            const browser = createMockBrowserApi();
            const handler = buildNavigateHandler(browser);
            await expect(handler(null)).rejects.toBeInstanceOf(InvalidParamsError);
            await expect(handler('string')).rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('produces a result that round-trips through parseEnvelope as a tool_response_ok', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'https://example.com', tabId: 1 });
            const wire: ToolResponseOk = {
                v:       PROTOCOL_VERSION,
                id:      '00000000-0000-4000-8000-000000000000',
                kind:    'tool_response',
                mcpUuid: 'A1B2C3D4E5F6',
                ok:      true,
                result,
            };
            const round = parseEnvelope(structuredClone(wire));
            expect(round.kind).toBe('tool_response');
            const ok = round as ToolResponseOk;
            expect(ok.result).toEqual(result);
            expect(ErrorCode.TabNotFound).toBe('tab_not_found');
        });
    });

    // ── H-03: URL pre-validation ─────────────────────────────────────────────

    describe('validateNavigationUrl (H-03 pre-validation)', () => {
        // Direct exercises of the pre-validator. The handler-level "throws
        // InvalidUrlError" tests below assert the integration; these assert
        // the function-level contract per check.

        it('passes ordinary http/https URLs through unchanged', () => {
            expect(validateNavigationUrl('https://example.com')).toBe('https://example.com');
            expect(validateNavigationUrl('http://example.com/path?q=1#frag')).toBe('http://example.com/path?q=1#frag');
        });

        it('passes relative paths through unchanged (no parse)', () => {
            expect(validateNavigationUrl('/path')).toBe('/path');
            expect(validateNavigationUrl('./local')).toBe('./local');
            expect(validateNavigationUrl('../up')).toBe('../up');
            expect(validateNavigationUrl('#frag')).toBe('#frag');
            expect(validateNavigationUrl('?q=1')).toBe('?q=1');
        });

        it('accepts about:blank, data:, and file:', () => {
            expect(validateNavigationUrl('about:blank')).toBe('about:blank');
            expect(validateNavigationUrl('data:text/plain,hello')).toBe('data:text/plain,hello');
            expect(validateNavigationUrl('file:///tmp/foo.html')).toBe('file:///tmp/foo.html');
        });

        it('rejects malformed URLs', () => {
            try {
                validateNavigationUrl('https://[not-valid');
                throw new Error('should have thrown');
            } catch (err) {
                expect(err).toBeInstanceOf(InvalidUrlError);
                expect((err as InvalidUrlError).code).toBe(ErrorCode.InvalidUrl);
                expect(((err as InvalidUrlError).data as { reason: string }).reason).toBe(InvalidUrlReason.MalformedUrl);
            }
        });

        it('rejects disallowed schemes', () => {
            const cases = ['chrome://settings/', 'javascript:alert(1)', 'safari-web-extension://foo', 'custom-scheme://x'];
            for(const url of cases) {
                try {
                    validateNavigationUrl(url);
                    throw new Error(`should have thrown for ${url}`);
                } catch (err) {
                    expect(err).toBeInstanceOf(InvalidUrlError);
                    expect(((err as InvalidUrlError).data as { reason: string }).reason).toBe(InvalidUrlReason.DisallowedScheme);
                }
            }
        });

        it('rejects non-blank about: URLs', () => {
            try {
                validateNavigationUrl('about:config');
                throw new Error('should have thrown');
            } catch (err) {
                expect(err).toBeInstanceOf(InvalidUrlError);
                expect(((err as InvalidUrlError).data as { reason: string }).reason).toBe(InvalidUrlReason.DisallowedScheme);
            }
        });

        it('rejects names under the never-resolving RFC 6761 TLD .invalid (any case, any depth, optional trailing root dot)', () => {
            const cases = [
                'https://foo.invalid',
                'https://a.b.INVALID/',
                'https://foo.invalid./',
                'https://Foo.Invalid:8443/x',
            ];
            for(const url of cases) {
                try {
                    validateNavigationUrl(url);
                    throw new Error(`should have thrown for ${url}`);
                } catch (err) {
                    expect(err).toBeInstanceOf(InvalidUrlError);
                    expect(((err as InvalidUrlError).data as { reason: string }).reason).toBe(InvalidUrlReason.ReservedTld);
                    expect((err as InvalidUrlError).message).toContain('".invalid"');
                }
            }
        });

        it('accepts a bare single-label `invalid` (any case, with or without port): not a use of the TLD', () => {
            // Regression guard: the resolver appends the DNS search domain to a
            // single-label name, so `invalid` can resolve to `invalid.<search>`.
            // Rejecting it up front would block a navigation that can succeed.
            const cases = [
                'https://invalid/',
                'https://INVALID/',
                'https://Invalid:8443/path?q=1',
                'https://invalid:8443',
            ];
            for(const url of cases) {
                expect(validateNavigationUrl(url)).toBe(url);
            }
        });

        it('allows localhost, *.localhost, .test and .example: they resolve (loopback, hosts file, local DNS)', () => {
            const cases = [
                'http://localhost:8123/page?x=1',
                'http://LOCALHOST/',
                'http://e2e-sub.localhost:8123/echo',
                'http://a.b.e2e-sub.localhost/',
                'https://app.test/',
                'http://www.example/',
            ];
            for(const url of cases) {
                expect(validateNavigationUrl(url)).toBe(url);
            }
        });

        it('allows .local (mDNS / LAN — NOT in RFC 6761)', () => {
            // Regression guard: .local is for Bonjour / multicast DNS; if we
            // accidentally rejected it we'd break a lot of local dev.
            expect(validateNavigationUrl('https://server.local')).toBe('https://server.local');
        });

        it('rejects invalid IPv4 literals (octet > 255 via URL-parse failure)', () => {
            // Note: WHATWG URL already rejects `999.999.999.999` at the parse
            // step, so the failure mode is `MalformedUrl`, not
            // `InvalidIpLiteral`. The InvalidIpLiteral branch is a defense in
            // depth for hosts that DO parse but fail our stricter check —
            // see the "exercises InvalidIpLiteral branch" test below.
            try {
                // eslint-disable-next-line sonarjs/no-clear-text-protocols -- this test deliberately exercises an http:// URL to assert the validator's rejection path; the scheme is the point of the test
                validateNavigationUrl('http://999.999.999.999/');
                throw new Error('should have thrown');
            } catch (err) {
                expect(err).toBeInstanceOf(InvalidUrlError);
                const reason = ((err as InvalidUrlError).data as { reason: string }).reason;
                // `toContain` narrows its argument to the array's element type;
                // widen the literal array to `string[]` so `reason` (typed
                // `string` off the `data` cast above) is an assignable argument.
                const acceptable: string[] = [InvalidUrlReason.MalformedUrl, InvalidUrlReason.InvalidIpLiteral];
                expect(acceptable).toContain(reason);
            }
        });

        it('accepts valid IPv4 literals', () => {
            expect(validateNavigationUrl('http://127.0.0.1/')).toBe('http://127.0.0.1/');
            // eslint-disable-next-line sonarjs/no-clear-text-protocols -- this test deliberately exercises an http:// URL to assert the validator accepts IPv4 host:port literals on the http scheme; the scheme is the point of the test
            expect(validateNavigationUrl('http://192.168.1.1:8080/')).toBe('http://192.168.1.1:8080/');
        });

        it('accepts bracketed IPv6 literals', () => {
            // URL parser handles IPv6 validity; this just confirms we don't
            // reject the bracketed form via the hostname char check.
            // eslint-disable-next-line sonarjs/no-clear-text-protocols -- deliberate http:// URL exercising the bracketed IPv6 literal path
            expect(validateNavigationUrl('http://[::1]/')).toBe('http://[::1]/');
        });
    });

    describe('handler integration with validateNavigationUrl', () => {
        const baseTab = { id: 1, windowId: 1, index: 0, url: 'about:blank', title: 'x', active: true };

        it('throws InvalidUrlError for disallowed scheme (chrome://...)', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            await expect(handler({ url: 'chrome://bogus', tabId: 1 }))
                .rejects.toBeInstanceOf(InvalidUrlError);
            // Critical: we must NOT have called browser.tabs.update, otherwise
            // the whole point of the H-03 fix (avoid hanging the mailbox on a
            // bad URL) is defeated.
            expect(browser.calls.update).toEqual([]);
        });

        it('throws InvalidUrlError for malformed URLs', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            await expect(handler({ url: 'https://[not-valid', tabId: 1 }))
                .rejects.toBeInstanceOf(InvalidUrlError);
            expect(browser.calls.update).toEqual([]);
        });

        it('throws InvalidUrlError for reserved TLDs', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            await expect(handler({ url: 'https://foo.invalid', tabId: 1 }))
                .rejects.toBeInstanceOf(InvalidUrlError);
            expect(browser.calls.update).toEqual([]);
        });

        it('navigates to a localhost dev server', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const url = 'http://localhost:8123/network';
            expect(await handler({ url, tabId: 1 })).toEqual({ tabId: 1, url });
            expect(browser.calls.update).toEqual([{ tabId: 1, props: { url } }]);
        });

        it('navigates to a bare single-label `invalid` host, which resolves through the search domain', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const url = 'https://invalid/';
            expect(await handler({ url, tabId: 1 })).toEqual({ tabId: 1, url });
            expect(browser.calls.update).toEqual([{ tabId: 1, props: { url } }]);
        });
    });

    // ── returns only once the new document has loaded ────────────────────────

    describe('load wait', () => {
        const PAGE = 'https://a.example.org/basic';
        const NEXT = 'https://a.example.org/basic?again=1';
        const tab = (): { id: number, windowId: number, index: number, url: string, title: string, active: boolean } =>
            ({ id: 1, windowId: 1, index: 0, url: PAGE, title: 'a', active: true });

        /** The handler over a tab whose navigations report nothing until the test emits it. */
        function silentTab() {
            const browser = createMockBrowserApi({ tabs: [tab()], navigationEvents: () => [] });
            return { browser, handler: buildNavigateHandler(browser) };
        }

        /** Start `navigate`, recording when it settles. */
        function start(handler: ReturnType<typeof buildNavigateHandler>, url: string) {
            const state: { settled: boolean } = { settled: false };
            const promise = handler({ url, tabId: 1 }).finally(() => {
                state.settled = true;
            });
            return { state, promise };
        }

        beforeEach(() => {
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        it('does not return while the navigation is only queued; returns once the new document has loaded', async () => {
            // The e2e defect: `navigate` returned as soon as `tabs.update`
            // resolved, so the next call ran in the OLD document, where a ref
            // issued before the navigation still resolved.
            const { browser, handler } = silentTab();
            const nav = start(handler, NEXT);
            await flushMicrotasks();
            expect(browser.calls.update).toEqual([{ tabId: 1, props: { url: NEXT } }]);
            expect(nav.state.settled).toBe(false);

            browser.tabs.onUpdated._emit(1, { status: 'loading', url: NEXT });
            await flushMicrotasks();
            expect(nav.state.settled).toBe(false);

            browser.tabs.onUpdated._emit(1, { status: 'complete' });
            expect(await nav.promise).toEqual({ tabId: 1, url: NEXT });
            expect(browser.tabs.onUpdated._size()).toBe(0);
            expect(browser.tabs.onRemoved._size()).toBe(0);
        });

        it('ignores a `complete` with no sign the navigation started (the old document\'s)', async () => {
            const { browser, handler } = silentTab();
            const nav = start(handler, NEXT);
            await flushMicrotasks();
            browser.tabs.onUpdated._emit(1, { status: 'complete' });
            await flushMicrotasks();
            expect(nav.state.settled).toBe(false);

            browser.tabs.onUpdated._emit(1, { status: 'loading' });
            browser.tabs.onUpdated._emit(1, { status: 'complete' });
            expect(await nav.promise).toEqual({ tabId: 1, url: NEXT });
        });

        it('ignores events for other tabs', async () => {
            const { browser, handler } = silentTab();
            const nav = start(handler, NEXT);
            await flushMicrotasks();
            browser.tabs.onUpdated._emit(2, { status: 'loading', url: NEXT });
            browser.tabs.onUpdated._emit(2, { status: 'complete' });
            browser.tabs.onRemoved._emit(2);
            await flushMicrotasks();
            expect(nav.state.settled).toBe(false);
            jest.advanceTimersByTime(10_000);
            await expect(nav.promise).rejects.toBeInstanceOf(InvalidUrlError);
        });

        it('counts a load that finished inside the navigation call (events before the call resolved)', async () => {
            const browser = createMockBrowserApi({ tabs: [tab()] });
            const result = await buildNavigateHandler(browser)({ url: NEXT, tabId: 1 });
            expect(result).toEqual({ tabId: 1, url: NEXT });
        });

        it('throws invalid_url (no_load_event) when a URL navigation starts no load', async () => {
            const { handler } = silentTab();
            const nav = start(handler, NEXT);
            await flushMicrotasks();
            jest.advanceTimersByTime(1499);
            await flushMicrotasks();
            expect(nav.state.settled).toBe(false);
            jest.advanceTimersByTime(1);
            const err = await nav.promise.then((): unknown => undefined).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(InvalidUrlError);
            expect((err as InvalidUrlError).data).toEqual({ url: NEXT, reason: InvalidUrlReason.NoLoadEvent });
        });

        it('returns waitedForLoad: false when the load does not finish within 10 s', async () => {
            const { browser, handler } = silentTab();
            const nav = start(handler, NEXT);
            await flushMicrotasks();
            browser.tabs.onUpdated._emit(1, { status: 'loading', url: NEXT });
            jest.advanceTimersByTime(9999);
            await flushMicrotasks();
            expect(nav.state.settled).toBe(false);
            jest.advanceTimersByTime(1);
            expect(await nav.promise).toEqual({ tabId: 1, url: NEXT, waitedForLoad: false });
        });

        it('returns waitedForLoad: false when the tab closes mid-load', async () => {
            const { browser, handler } = silentTab();
            const nav = start(handler, NEXT);
            await flushMicrotasks();
            browser.tabs.onUpdated._emit(1, { status: 'loading', url: NEXT });
            browser.tabs.onRemoved._emit(1);
            expect(await nav.promise).toEqual({ tabId: 1, url: NEXT, waitedForLoad: false });
            expect(browser.tabs.onUpdated._size()).toBe(0);
        });

        it('returns a history step that loads nothing after the short window, without an error', async () => {
            const { handler } = silentTab();
            const nav = start(handler, 'back');
            await flushMicrotasks();
            jest.advanceTimersByTime(1500);
            expect(await nav.promise).toEqual({ tabId: 1, url: 'back' });
        });

        it('waits for the document a history step loads', async () => {
            const { browser, handler } = silentTab();
            const nav = start(handler, 'forward');
            await flushMicrotasks();
            expect(nav.state.settled).toBe(false);
            browser.tabs.onUpdated._emit(1, { status: 'loading' });
            browser.tabs.onUpdated._emit(1, { status: 'complete' });
            expect(await nav.promise).toEqual({ tabId: 1, url: 'forward' });
        });

        it('returns a same-document fragment navigation at once, with no wait', async () => {
            const { browser, handler } = silentTab();
            expect(await handler({ url: `${PAGE}#section`, tabId: 1 })).toEqual({ tabId: 1, url: `${PAGE}#section` });
            expect(await handler({ url: '#other', tabId: 1 })).toEqual({ tabId: 1, url: '#other' });
            expect(browser.calls.update).toHaveLength(2);
            expect(browser.tabs.onUpdated._size()).toBe(0);
        });

        it('removes its listeners when the navigation call rejects', async () => {
            const events = tabEvents();
            const browser = {
                tabs: {
                    get:       (tabId: number) => Promise.resolve({ id: tabId, url: PAGE }),
                    update:    () => Promise.reject(new Error('boom')),
                    goForward: () => Promise.resolve(),
                    goBack:    () => Promise.resolve(),
                    ...events,
                },
            };
            await expect(buildNavigateHandler(browser)({ url: NEXT, tabId: 1 })).rejects.toThrow('boom');
            expect(events.onUpdated._size()).toBe(0);
            expect(events.onRemoved._size()).toBe(0);
        });
    });

    describe('isSameDocumentNavigation', () => {
        it('is true for a fragment of the current URL', () => {
            expect(isSameDocumentNavigation('https://a.org/p?q=1#x', 'https://a.org/p?q=1')).toBe(true);
            expect(isSameDocumentNavigation('https://a.org/p#y', 'https://a.org/p#x')).toBe(true);
            expect(isSameDocumentNavigation('https://a.org/p#', 'https://a.org/p')).toBe(true);
            expect(isSameDocumentNavigation('#x', undefined)).toBe(true);
            expect(isSameDocumentNavigation('?q=1#x', 'https://a.org/p?q=1')).toBe(true);
        });

        it('is false for a navigation that loads a new document', () => {
            expect(isSameDocumentNavigation('https://a.org/p', 'https://a.org/p')).toBe(false);
            expect(isSameDocumentNavigation('https://a.org/p', 'https://a.org/p#x')).toBe(false);
            expect(isSameDocumentNavigation('https://a.org/p?again=1', 'https://a.org/p')).toBe(false);
            expect(isSameDocumentNavigation('https://a.org/q#x', 'https://a.org/p')).toBe(false);
            expect(isSameDocumentNavigation('/p#x', undefined)).toBe(false);
            expect(isSameDocumentNavigation('https://a.org/p#x', 'not a url')).toBe(false);
        });
    });
});
