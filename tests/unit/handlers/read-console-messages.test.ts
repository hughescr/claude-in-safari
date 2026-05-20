import { describe, expect, it } from 'bun:test';
import { InvalidParamsError } from '@/errors';
import {
    type DrainConsoleEntry,
    type DrainSource,
    buildReadConsoleMessagesHandler
} from '@/extension/drains';

interface FakeBufferStore {
    entries: Map<number, DrainConsoleEntry[]>
    source:  DrainSource
}

function makeFakeStore(initial: Record<number, DrainConsoleEntry[]> = {}): FakeBufferStore {
    const entries = new Map<number, DrainConsoleEntry[]>();
    for(const [tab, list] of Object.entries(initial)) {
        entries.set(Number(tab), [...list]);
    }
    const source: DrainSource = {
        drainConsole: (tabId, options) => {
            const list = entries.get(tabId) ?? [];
            const out = [...list];
            if(options.clear === true) {
                entries.delete(tabId);
            }
            return out;
        },
        drainNetwork: () => [],
    };
    return { entries, source };
}

function entry(level: string, message: string, t = 1): DrainConsoleEntry {
    return { t, level, args: [message] };
}

describe('read_console_messages', () => {
    it('returns all entries for the tab when no filters are applied', async () => {
        const store = makeFakeStore({
            '7': [entry('log', 'a'), entry('warn', 'b')],
        });
        const handler = buildReadConsoleMessagesHandler(store.source);
        const result = await handler({ tabId: 7 }, {});
        expect(result.messages).toHaveLength(2);
        expect(result.cleared).toBe(false);
    });

    it('filters to errors only when onlyErrors=true', async () => {
        const store = makeFakeStore({
            '1': [entry('log', 'l'), entry('error', 'boom'), entry('warn', 'w')],
        });
        const handler = buildReadConsoleMessagesHandler(store.source);
        const result = await handler({ tabId: 1, onlyErrors: true }, {});
        expect(result.messages).toHaveLength(1);
        expect(result.messages[0]?.level).toBe('error');
    });

    it('filters by regex pattern against args.join(" ")', async () => {
        const store = makeFakeStore({
            '2': [entry('log', 'hello world'), entry('log', 'goodbye world'), entry('log', 'just hello')],
        });
        const handler = buildReadConsoleMessagesHandler(store.source);
        const result = await handler({ tabId: 2, pattern: '^hello' }, {});
        expect(result.messages).toHaveLength(1);
    });

    it('respects the limit (default 100, override accepted)', async () => {
        const list = Array.from({ length: 150 }, (_, i) => entry('log', `m${i.toString()}`));
        const store = makeFakeStore({ '3': list });
        const handler = buildReadConsoleMessagesHandler(store.source);
        const defaulted = await handler({ tabId: 3 }, {});
        expect(defaulted.messages).toHaveLength(100);
        const custom = await handler({ tabId: 3, limit: 5 }, {});
        expect(custom.messages).toHaveLength(5);
    });

    it('returns the NEWEST N messages when limit is applied (not the oldest)', async () => {
        // Push 110 entries labelled 0..109 in insertion order (0 is oldest, 109 is newest).
        const list = Array.from({ length: 110 }, (_, i) => entry('log', `msg-${i.toString()}`, i));
        const store = makeFakeStore({ '8': list });
        const handler = buildReadConsoleMessagesHandler(store.source);
        const result = await handler({ tabId: 8, limit: 10 }, {});
        expect(result.messages).toHaveLength(10);
        // The returned slice must be the last 10 (newest), not the first 10 (oldest).
        const args = result.messages.map(m => m.args[0]);
        expect(args).toEqual(
            Array.from({ length: 10 }, (_, i) => `msg-${(100 + i).toString()}`)
        );
    });

    it('clears the buffer when clear=true', async () => {
        const store = makeFakeStore({ '4': [entry('log', 'x')] });
        const handler = buildReadConsoleMessagesHandler(store.source);
        const result = await handler({ tabId: 4, clear: true }, {});
        expect(result.cleared).toBe(true);
        expect(store.entries.has(4)).toBe(false);
    });

    it('returns empty array for an unknown tab', async () => {
        const store = makeFakeStore();
        const handler = buildReadConsoleMessagesHandler(store.source);
        const result = await handler({ tabId: 99 }, {});
        expect(result.messages).toEqual([]);
        expect(result.cleared).toBe(false);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const store = makeFakeStore();
        const handler = buildReadConsoleMessagesHandler(store.source);
        await expect(handler({}, {})).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for an invalid regex pattern', async () => {
        const store = makeFakeStore({ '5': [entry('log', 'x')] });
        const handler = buildReadConsoleMessagesHandler(store.source);
        await expect(handler({ tabId: 5, pattern: '[' }, {}))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('rejects pattern strings that exceed the length cap (common-case bound)', async () => {
        // The 200-char cap is a common-case bound on `new RegExp(...)` compile
        // work in the single-threaded service worker — not a ReDoS defense.
        // Catastrophic-backtracking patterns are easy to express in <200 chars
        // (`(a+)+$` is 8 chars), so a real ReDoS mitigation would need a
        // non-backtracking engine (RE2-WASM) or a corpus-length cap. This
        // test just pins the boundary behavior of the cap itself.
        const store = makeFakeStore({ '6': [entry('log', 'x')] });
        const handler = buildReadConsoleMessagesHandler(store.source);
        const tooLong = `^${'a'.repeat(250)}$`;
        await expect(handler({ tabId: 6, pattern: tooLong }, {}))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('accepts a pattern at exactly the length cap (boundary)', async () => {
        const store = makeFakeStore({ '7': [entry('log', 'a'.repeat(200))] });
        const handler = buildReadConsoleMessagesHandler(store.source);
        // 200 chars: exactly at the cap, allowed.
        const exact = 'a'.repeat(200);
        const result = await handler({ tabId: 7, pattern: exact }, {});
        expect(result.messages).toHaveLength(1);
    });
});
