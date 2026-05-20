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

    it('respects the limit (default 100)', async () => {
        const list = Array.from({ length: 150 }, (_, i) => req(`https://x.com/${i.toString()}`));
        const store = makeStore({ '2': list });
        const handler = buildReadNetworkRequestsHandler(store.source);
        const defaulted = await handler({ tabId: 2 }, {});
        expect(defaulted.requests).toHaveLength(100);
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
});
