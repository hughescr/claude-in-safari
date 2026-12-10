import { describe, expect, it } from 'bun:test';
import { InvalidParamsError, PermissionDeniedError } from '@/errors';
import {
    type DrainNetworkEntry,
    type DrainSource,
    type TabUrlLookup,
    buildReadNetworkRequestsHandler
} from '@/extension/drains';

function makeStore(initial: Record<number, DrainNetworkEntry[]> = {}): { entries: Map<number, DrainNetworkEntry[]>, source: DrainSource } {
    const entries = new Map<number, DrainNetworkEntry[]>();
    for(const [tab, list] of Object.entries(initial)) {
        entries.set(Number(tab), [...list]);
    }
    const source: DrainSource = {
        drainConsole: () => [],
        drainNetwork: (tabId, options) => {
            const list = entries.get(tabId) ?? [];
            const out = [...list];
            if(options.clear === true) {
                entries.delete(tabId);
            }
            return out;
        },
    };
    return { entries, source };
}

function req(url: string, method = 'GET'): DrainNetworkEntry {
    return { t: 1, type: 'fetch', method, url };
}

describe('read_network_requests', () => {
    it('returns all requests for the tab', async () => {
        const store = makeStore({
            '10': [req('https://a.com/'), req('https://b.com/')],
        });
        const handler = buildReadNetworkRequestsHandler(store.source);
        const result = await handler({ tabId: 10 });
        expect(result.requests).toHaveLength(2);
        expect(result.cleared).toBe(false);
    });

    it('filters by urlPattern (substring match, NOT regex)', async () => {
        const store = makeStore({
            '1': [req('https://api.example.com/users'), req('https://cdn.example.com/img.png'), req('https://api.example.com/posts')],
        });
        const handler = buildReadNetworkRequestsHandler(store.source);
        const result = await handler({ tabId: 1, urlPattern: '/api/' });
        // Note: substring match — the actual paths use "api.example.com" not "/api/".
        expect(result.requests).toHaveLength(0);
        const broader = await handler({ tabId: 1, urlPattern: 'api.' });
        expect(broader.requests).toHaveLength(2);
    });

    it('respects the limit (L-06: default raised from 100 to 250)', async () => {
        // L-06: per-call default was bumped to 250 to outpace ad-heavy
        // sites where 100 saturated on tracker noise alone. Push 300 so the
        // default still truncates and we can prove the new default.
        const list = Array.from({ length: 300 }, (_, i) => req(`https://x.com/${i.toString()}`));
        const store = makeStore({ '2': list });
        const handler = buildReadNetworkRequestsHandler(store.source);
        const defaulted = await handler({ tabId: 2 });
        expect(defaulted.requests).toHaveLength(250);
        const small = await handler({ tabId: 2, limit: 3 });
        expect(small.requests).toHaveLength(3);
    });

    it('returns the NEWEST N requests when limit is applied (not the oldest)', async () => {
        // Push 110 entries with URLs 0..109 in insertion order (0 is oldest, 109 is newest).
        const list = Array.from({ length: 110 }, (_, i) => req(`https://x.com/${i.toString()}`));
        const store = makeStore({ '5': list });
        const handler = buildReadNetworkRequestsHandler(store.source);
        const result = await handler({ tabId: 5, limit: 10 });
        expect(result.requests).toHaveLength(10);
        // The returned slice must be the last 10 (newest), not the first 10 (oldest).
        const urls = result.requests.map(r => r.url);
        expect(urls).toEqual(
            Array.from({ length: 10 }, (_, i) => `https://x.com/${(100 + i).toString()}`)
        );
    });

    it('clears the buffer when clear=true', async () => {
        const store = makeStore({ '3': [req('https://x.com/')] });
        const handler = buildReadNetworkRequestsHandler(store.source);
        const result = await handler({ tabId: 3, clear: true });
        expect(result.cleared).toBe(true);
        expect(store.entries.has(3)).toBe(false);
    });

    it('returns empty array for an unknown tab', async () => {
        const store = makeStore();
        const handler = buildReadNetworkRequestsHandler(store.source);
        const result = await handler({ tabId: 99 });
        expect(result.requests).toEqual([]);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const store = makeStore();
        const handler = buildReadNetworkRequestsHandler(store.source);
        await expect(handler({})).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for non-string urlPattern', async () => {
        const store = makeStore();
        const handler = buildReadNetworkRequestsHandler(store.source);
        await expect(handler({ tabId: 1, urlPattern: 123 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    describe('L-06: excludeHosts filter', () => {
        it('drops requests whose hostname matches a literal entry', async () => {
            const store = makeStore({
                '7': [
                    req('https://api.example.com/things'),
                    req('https://criteo.com/bid'),
                    req('https://app.example.com/me'),
                ],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({ tabId: 7, excludeHosts: ['criteo.com'] });
            expect(result.requests.map(r => r.url)).toEqual([
                'https://api.example.com/things',
                'https://app.example.com/me',
            ]);
        });

        it('matches `*.foo.com` wildcards against subdomains but NOT the apex', async () => {
            const store = makeStore({
                '7': [
                    req('https://ads.doubleclick.net/pix'),
                    req('https://ad.eu.doubleclick.net/serve'),
                    req('https://doubleclick.net/'),
                    req('https://api.example.com/things'),
                ],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({ tabId: 7, excludeHosts: ['*.doubleclick.net'] });
            // Subdomains excluded; apex (no leading label) passes through.
            expect(result.requests.map(r => r.url)).toEqual([
                'https://doubleclick.net/',
                'https://api.example.com/things',
            ]);
        });

        it('composes with urlPattern (intersection: both must allow)', async () => {
            const store = makeStore({
                '7': [
                    req('https://api.example.com/things'),
                    req('https://ads.example.com/banner'),
                    req('https://criteo.com/api/things'),
                ],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({
                tabId:        7,
                urlPattern:   '/things',
                excludeHosts: ['criteo.com'],
            });
            expect(result.requests.map(r => r.url)).toEqual(['https://api.example.com/things']);
        });

        it('matches hostnames case-insensitively', async () => {
            const store = makeStore({
                '7': [req('https://CDN.Example.COM/img.png'), req('https://api.example.com/x')],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({ tabId: 7, excludeHosts: ['cdn.EXAMPLE.com'] });
            expect(result.requests.map(r => r.url)).toEqual(['https://api.example.com/x']);
        });

        it('matches a mixed-case `*.` wildcard against *.localhost subdomains with ports, keeping the apex', async () => {
            // The on-device e2e shape: two subdomains (one nested) and the apex
            // of `e2e-sub.localhost`, plus the page's own requests. Exact URL
            // lists, not substring checks: `tag=E2E_SUB_APEX` contains
            // `E2E_SUB_A`, so a `url.includes('E2E_SUB_A')` assertion reads the
            // kept apex as a kept subdomain.
            const sub = 'http://a.e2e-sub.localhost:8123/echo?tag=E2E_SUB_A';
            const nested = 'http://b.c.e2e-sub.localhost:8123/echo?tag=E2E_SUB_BC';
            const apex = 'http://e2e-sub.localhost:8123/echo?tag=E2E_SUB_APEX';
            const own = 'http://127.0.0.1:8123/echo?tag=E2E_FETCH';
            const store = makeStore({ '7': [req(own), req(sub), req(nested), req(apex)] });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({ tabId: 7, excludeHosts: ['*.E2E-SUB.localhost'] });
            expect(result.requests.map(r => r.url)).toEqual([own, apex]);
        });

        it('runs the filter BEFORE the limit slice (signal preserved over noise)', async () => {
            // 6 entries: 5 noisy trackers + 1 API call (oldest). With
            // limit=2 and no excludeHosts the tail-slice would return only
            // the last 2 trackers. excludeHosts kills the trackers first so
            // the limit's 2-slot budget is spent on what the caller wanted.
            const store = makeStore({
                '7': [
                    req('https://api.example.com/important'),
                    req('https://ads.criteo.com/1'),
                    req('https://ads.criteo.com/2'),
                    req('https://ads.criteo.com/3'),
                    req('https://ads.criteo.com/4'),
                    req('https://ads.criteo.com/5'),
                ],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({
                tabId:        7,
                limit:        2,
                excludeHosts: ['*.criteo.com'],
            });
            // After excludeHosts, only 1 entry remains; limit=2 doesn't truncate.
            expect(result.requests.map(r => r.url)).toEqual(['https://api.example.com/important']);
        });

        it('treats malformed URLs as "not excluded" rather than throwing', async () => {
            // Defense-in-depth: if the captured URL fails URL parsing for any
            // reason, the filter falls through ("don't exclude") rather than
            // dropping legitimate entries.
            const store = makeStore({
                '7': [
                    { t: 1, type: 'fetch', method: 'GET', url: 'not-a-valid-url' },
                    req('https://api.example.com/things'),
                ],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({ tabId: 7, excludeHosts: ['example.com'] });
            // Malformed entry survives; the matching valid entry was excluded
            // for exact-hostname match against `example.com`. Wait — the
            // api.example.com hostname does NOT exact-match `example.com`
            // (only `*.example.com` would). So both should survive.
            expect(result.requests).toHaveLength(2);
        });

        it('rejects non-array excludeHosts', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            await expect(handler({ tabId: 1, excludeHosts: 'foo.com' }))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects empty-string entries in excludeHosts', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            await expect(handler({ tabId: 1, excludeHosts: ['foo.com', ''] }))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects non-string entries in excludeHosts', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            await expect(handler({ tabId: 1, excludeHosts: ['foo.com', 42] }))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects an excludeHosts list that exceeds MAX_EXCLUDE_HOSTS', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            const big = Array.from({ length: 65 }, (_, i) => `host-${i.toString()}.com`);
            await expect(handler({ tabId: 1, excludeHosts: big }))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects an excludeHosts entry that exceeds MAX_EXCLUDE_HOST_LENGTH', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            const huge = 'a'.repeat(254);
            await expect(handler({ tabId: 1, excludeHosts: [huge] }))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        describe('M-EC: bare-`*` everything-wildcard', () => {
            it('drops every captured request when excludeHosts is ["*"]', async () => {
                const store = makeStore({
                    '7': [
                        req('https://api.example.com/things'),
                        req('https://cdn.example.com/img.png'),
                        req('https://anything.tld/blah'),
                        req('https://localhost:8080/foo'),
                    ],
                });
                const handler = buildReadNetworkRequestsHandler(store.source);
                const result = await handler({ tabId: 7, excludeHosts: ['*'] });
                expect(result.requests).toEqual([]);
            });

            it('composes ["*"] with urlPattern: filter intersection still empties the result', async () => {
                const store = makeStore({
                    '7': [
                        req('https://api.example.com/foo'),
                        req('https://api.example.com/bar'),
                    ],
                });
                const handler = buildReadNetworkRequestsHandler(store.source);
                const result = await handler({
                    tabId:        7,
                    urlPattern:   'foo',
                    excludeHosts: ['*'],
                });
                expect(result.requests).toEqual([]);
            });

            it('drops malformed-URL entries too (whole-buffer kill switch)', async () => {
                // L-06's malformed-URL path normally falls through to "not
                // excluded" so a single bad URL can't silently lose entries.
                // The bare-`*` everything-wildcard is the documented exception:
                // the caller's intent is "drop everything", so we honor it.
                const store = makeStore({
                    '7': [
                        { t: 1, type: 'fetch', method: 'GET', url: 'not-a-valid-url' },
                        req('https://api.example.com/things'),
                    ],
                });
                const handler = buildReadNetworkRequestsHandler(store.source);
                const result = await handler({ tabId: 7, excludeHosts: ['*'] });
                expect(result.requests).toEqual([]);
            });
        });

        describe('L-AB: details parameter', () => {
            function makeRich(url: string): DrainNetworkEntry {
                return {
                    t:                 1,
                    type:              'fetch',
                    method:            'GET',
                    url,
                    requestHeaders:    { 'x-req': 'r' },
                    requestBody:       null,
                    status:            200,
                    responseHeaders:   { 'content-type': 'application/json' },
                    responseBody:      JSON.stringify({ payload: 'x'.repeat(500) }),
                    responseTruncated: false,
                };
            }

            /** Pull the sole entry out of a result, failing loudly if absent. */
            function only(result: { requests: DrainNetworkEntry[] }): DrainNetworkEntry {
                expect(result.requests).toHaveLength(1);
                return result.requests[0]!; // toHaveLength(1) asserted above
            }

            it('captureError is passed through untouched under every details mode', async () => {
                const flagged: DrainNetworkEntry = { ...makeRich('https://api.example.com/c'), captureError: 'headers: boom' };
                const store = makeStore({ '8': [flagged] });
                const handler = buildReadNetworkRequestsHandler(store.source);
                for(const details of ['all', 'headers', 'none'] as const) {
                    const entry = only(await handler({ tabId: 8, details }));
                    expect(entry.captureError).toBe('headers: boom');
                }
            });

            it('defaults to "all" when details is omitted (backward compatibility)', async () => {
                const store = makeStore({ '8': [makeRich('https://api.example.com/x')] });
                const handler = buildReadNetworkRequestsHandler(store.source);
                const entry = only(await handler({ tabId: 8 }));
                expect(entry.responseHeaders).toEqual({ 'content-type': 'application/json' });
                expect(typeof entry.responseBody).toBe('string');
                // responseTruncated metadata still rides along on the default path.
                expect(entry.responseTruncated).toBe(false);
            });

            it('details: "all" matches the default (explicit opt-in to today\'s shape)', async () => {
                const store = makeStore({ '8': [makeRich('https://api.example.com/x')] });
                const handler = buildReadNetworkRequestsHandler(store.source);
                const entry = only(await handler({ tabId: 8, details: 'all' }));
                expect(entry.responseHeaders).toBeDefined();
                expect(entry.responseBody).toBeDefined();
            });

            it('details: "headers" keeps responseHeaders but drops responseBody', async () => {
                const store = makeStore({ '8': [makeRich('https://api.example.com/x')] });
                const handler = buildReadNetworkRequestsHandler(store.source);
                const entry = only(await handler({ tabId: 8, details: 'headers' }));
                expect(entry.responseHeaders).toEqual({ 'content-type': 'application/json' });
                expect('responseBody' in entry).toBe(false);
                // body metadata is meaningless without the body itself; drop it.
                expect('responseTruncated' in entry).toBe(false);
                // Request side is untouched.
                expect(entry.requestHeaders).toEqual({ 'x-req': 'r' });
            });

            it('details: "none" drops both responseHeaders AND responseBody', async () => {
                const store = makeStore({ '8': [makeRich('https://api.example.com/x')] });
                const handler = buildReadNetworkRequestsHandler(store.source);
                const entry = only(await handler({ tabId: 8, details: 'none' }));
                expect('responseHeaders' in entry).toBe(false);
                expect('responseBody' in entry).toBe(false);
                expect('responseTruncated' in entry).toBe(false);
                // Request side is still kept — small fields the caller usually
                // wants to correlate the entry with the call they made.
                expect(entry.requestHeaders).toEqual({ 'x-req': 'r' });
                expect(entry.url).toBe('https://api.example.com/x');
                expect(entry.method).toBe('GET');
                expect(entry.status).toBe(200);
            });

            it('does not mutate the underlying buffer entries (defensive copy)', async () => {
                // If we mutated buffer entries in-place, a subsequent
                // non-clear call with details:"all" would see a stripped
                // entry. Verify the buffer keeps the full record.
                const rich = makeRich('https://api.example.com/x');
                const store = makeStore({ '8': [rich] });
                const handler = buildReadNetworkRequestsHandler(store.source);
                const stripped = only(await handler({ tabId: 8, details: 'none' }));
                expect('responseBody' in stripped).toBe(false);
                const back = only(await handler({ tabId: 8 }));
                expect(back.responseHeaders).toEqual({ 'content-type': 'application/json' });
                expect(typeof back.responseBody).toBe('string');
            });

            it('reduces JSON envelope size by >=80% on details: "none" with bodies+headers', async () => {
                // Acceptance gate: synthetic test of payload reduction. Make
                // a batch of rich entries with sizeable bodies and confirm
                // the serialized "none" projection is at least 80% smaller
                // than the "all" projection of the same buffer.
                const list = Array.from({ length: 20 }, (_, i) =>
                    makeRich(`https://api.example.com/entry-${i.toString()}`)
                );
                const store = makeStore({ '9': list });
                const handler = buildReadNetworkRequestsHandler(store.source);
                const all = await handler({ tabId: 9, details: 'all' });
                const none = await handler({ tabId: 9, details: 'none' });
                const allBytes = JSON.stringify(all.requests).length;
                const noneBytes = JSON.stringify(none.requests).length;
                expect(noneBytes).toBeLessThan(allBytes * 0.2);
            });

            it('rejects an invalid details literal', async () => {
                const store = makeStore({ '8': [makeRich('https://api.example.com/x')] });
                const handler = buildReadNetworkRequestsHandler(store.source);
                await expect(handler({ tabId: 8, details: 'partial' }))
                    .rejects.toBeInstanceOf(InvalidParamsError);
            });

            it('rejects a non-string details value', async () => {
                const store = makeStore({ '8': [makeRich('https://api.example.com/x')] });
                const handler = buildReadNetworkRequestsHandler(store.source);
                await expect(handler({ tabId: 8, details: 0 }))
                    .rejects.toBeInstanceOf(InvalidParamsError);
            });
        });
    });

    describe('matchHost: bare-`*` wildcard (M-EC unit cases)', () => {
        // matchHost is module-private, but its observable behavior on
        // edge-case hosts can be smoke-tested through the public handler by
        // crafting URLs whose hostnames match the cases the task spec calls
        // out: `foo.com`, `any.host.tld`, and the empty host (defensive).
        // The empty-host case is reached via an opaque URL whose `URL`
        // constructor still yields an empty `hostname` (e.g. `file:///...`).
        it('matches "foo.com" via the everything-wildcard', async () => {
            const store = makeStore({
                '11': [req('https://foo.com/')],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({ tabId: 11, excludeHosts: ['*'] });
            expect(result.requests).toEqual([]);
        });

        it('matches "any.host.tld" via the everything-wildcard', async () => {
            const store = makeStore({
                '11': [req('https://any.host.tld/path')],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({ tabId: 11, excludeHosts: ['*'] });
            expect(result.requests).toEqual([]);
        });

        it('matches even when extractHost returns the empty string', async () => {
            // file:// URLs parse but expose an empty hostname; the bare-*
            // wildcard must still drop them (defensive: any well-formed URL
            // with a zero-length host should be excludable by "*").
            const store = makeStore({
                '11': [
                    { t: 1, type: 'fetch', method: 'GET', url: 'file:///local/path' },
                    req('https://api.example.com/x'),
                ],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({ tabId: 11, excludeHosts: ['*'] });
            expect(result.requests).toEqual([]);
        });
    });

    // Same privileged-URL gate as read_console_messages: the network shim is
    // page-world, so it cannot attach to these pages either.
    describe('privileged URL', () => {
        const lookupReturning = (url: string | undefined): TabUrlLookup => () => Promise.resolve(url);

        it('throws PermissionDeniedError (naming read_network_requests) when the raw buffer is empty AND the URL is privileged', async () => {
            const handler = buildReadNetworkRequestsHandler(makeStore().source, lookupReturning('safari-web-extension://internal'));
            const err = await handler({ tabId: 7 }).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(PermissionDeniedError);
            expect((err as PermissionDeniedError).message).toBe(
                'read_network_requests: tab 7 is on a privileged URL where content scripts cannot attach'
            );
            expect((err as PermissionDeniedError).data).toEqual({ tabId: 7, url: 'safari-web-extension://internal' });
        });

        it('returns buffered entries from a tab that has since moved to a privileged URL', async () => {
            const store = makeStore({ '7': [req('https://a.com/')] });
            const result = await buildReadNetworkRequestsHandler(store.source, lookupReturning('about:blank'))({ tabId: 7 });
            expect(result.requests).toHaveLength(1);
        });

        it('a filter that empties a non-empty raw buffer is a normal result, not permission_denied', async () => {
            const store = makeStore({ '7': [req('https://a.com/')] });
            const handler = buildReadNetworkRequestsHandler(store.source, lookupReturning('about:blank'));
            const result = await handler({ tabId: 7, urlPattern: 'nope' });
            expect(result.requests).toEqual([]);
        });

        it('an empty buffer on an ordinary page, an unknown URL, or a failing lookup is an empty result', async () => {
            const store = makeStore();
            for(const lookup of [
                lookupReturning('https://example.com/'),
                lookupReturning(undefined),
                (): Promise<string | undefined> => Promise.reject(new Error('Extension does not have access to tab 7')),
            ]) {
                const result = await buildReadNetworkRequestsHandler(store.source, lookup)({ tabId: 7 });
                expect(result.requests).toEqual([]);
            }
        });
    });
});
