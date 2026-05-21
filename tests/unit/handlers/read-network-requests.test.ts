import { describe, expect, it } from 'bun:test';
import { InvalidParamsError } from '@/errors';
import {
    type DrainNetworkEntry,
    type DrainSource,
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
        const result = await handler({ tabId: 10 }, {});
        expect(result.requests).toHaveLength(2);
        expect(result.cleared).toBe(false);
    });

    it('filters by urlPattern (substring match, NOT regex)', async () => {
        const store = makeStore({
            '1': [req('https://api.example.com/users'), req('https://cdn.example.com/img.png'), req('https://api.example.com/posts')],
        });
        const handler = buildReadNetworkRequestsHandler(store.source);
        const result = await handler({ tabId: 1, urlPattern: '/api/' }, {});
        // Note: substring match — the actual paths use "api.example.com" not "/api/".
        expect(result.requests).toHaveLength(0);
        const broader = await handler({ tabId: 1, urlPattern: 'api.' }, {});
        expect(broader.requests).toHaveLength(2);
    });

    it('respects the limit (L-06: default raised from 100 to 250)', async () => {
        // L-06: per-call default was bumped to 250 to outpace ad-heavy
        // sites where 100 saturated on tracker noise alone. Push 300 so the
        // default still truncates and we can prove the new default.
        const list = Array.from({ length: 300 }, (_, i) => req(`https://x.com/${i.toString()}`));
        const store = makeStore({ '2': list });
        const handler = buildReadNetworkRequestsHandler(store.source);
        const defaulted = await handler({ tabId: 2 }, {});
        expect(defaulted.requests).toHaveLength(250);
        const small = await handler({ tabId: 2, limit: 3 }, {});
        expect(small.requests).toHaveLength(3);
    });

    it('returns the NEWEST N requests when limit is applied (not the oldest)', async () => {
        // Push 110 entries with URLs 0..109 in insertion order (0 is oldest, 109 is newest).
        const list = Array.from({ length: 110 }, (_, i) => req(`https://x.com/${i.toString()}`));
        const store = makeStore({ '5': list });
        const handler = buildReadNetworkRequestsHandler(store.source);
        const result = await handler({ tabId: 5, limit: 10 }, {});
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
        const result = await handler({ tabId: 3, clear: true }, {});
        expect(result.cleared).toBe(true);
        expect(store.entries.has(3)).toBe(false);
    });

    it('returns empty array for an unknown tab', async () => {
        const store = makeStore();
        const handler = buildReadNetworkRequestsHandler(store.source);
        const result = await handler({ tabId: 99 }, {});
        expect(result.requests).toEqual([]);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const store = makeStore();
        const handler = buildReadNetworkRequestsHandler(store.source);
        await expect(handler({}, {})).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for non-string urlPattern', async () => {
        const store = makeStore();
        const handler = buildReadNetworkRequestsHandler(store.source);
        await expect(handler({ tabId: 1, urlPattern: 123 }, {}))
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
            const result = await handler({ tabId: 7, excludeHosts: ['criteo.com'] }, {});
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
            const result = await handler({ tabId: 7, excludeHosts: ['*.doubleclick.net'] }, {});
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
            }, {});
            expect(result.requests.map(r => r.url)).toEqual(['https://api.example.com/things']);
        });

        it('matches hostnames case-insensitively', async () => {
            const store = makeStore({
                '7': [req('https://CDN.Example.COM/img.png'), req('https://api.example.com/x')],
            });
            const handler = buildReadNetworkRequestsHandler(store.source);
            const result = await handler({ tabId: 7, excludeHosts: ['cdn.EXAMPLE.com'] }, {});
            expect(result.requests.map(r => r.url)).toEqual(['https://api.example.com/x']);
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
            }, {});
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
            const result = await handler({ tabId: 7, excludeHosts: ['example.com'] }, {});
            // Malformed entry survives; the matching valid entry was excluded
            // for exact-hostname match against `example.com`. Wait — the
            // api.example.com hostname does NOT exact-match `example.com`
            // (only `*.example.com` would). So both should survive.
            expect(result.requests).toHaveLength(2);
        });

        it('rejects non-array excludeHosts', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            await expect(handler({ tabId: 1, excludeHosts: 'foo.com' }, {}))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects empty-string entries in excludeHosts', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            await expect(handler({ tabId: 1, excludeHosts: ['foo.com', ''] }, {}))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects non-string entries in excludeHosts', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            await expect(handler({ tabId: 1, excludeHosts: ['foo.com', 42] }, {}))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects an excludeHosts list that exceeds MAX_EXCLUDE_HOSTS', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            const big = Array.from({ length: 65 }, (_, i) => `host-${i.toString()}.com`);
            await expect(handler({ tabId: 1, excludeHosts: big }, {}))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects an excludeHosts entry that exceeds MAX_EXCLUDE_HOST_LENGTH', async () => {
            const store = makeStore();
            const handler = buildReadNetworkRequestsHandler(store.source);
            const huge = 'a'.repeat(254);
            await expect(handler({ tabId: 1, excludeHosts: [huge] }, {}))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });
    });
});
