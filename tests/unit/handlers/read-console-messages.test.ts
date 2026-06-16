import { describe, expect, it } from 'bun:test';
import { InvalidParamsError, NotSupportedError, PermissionDeniedError } from '@/errors';
import {
    type ConsoleMatcher,
    type DrainConsoleEntry,
    type DrainSource,
    type TabUrlLookup,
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
        // The default production matcher is worker-backed and rejects when no
        // Worker exists (Bun); inject a real-regex matcher to exercise the
        // handler's pattern-filtering wiring.
        const realMatcher: ConsoleMatcher = (pattern, candidates) => {
            const re = new RegExp(pattern);
            return Promise.resolve(candidates.flatMap((c, i) => (re.test(c) ? [i] : [])));
        };
        const handler = buildReadConsoleMessagesHandler(store.source, realMatcher);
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

    it('throws InvalidParamsError for an invalid regex pattern (via injected matcher)', async () => {
        // The production matcher is worker-backed and no real Worker spawns in
        // Bun, so we inject a matcher that emulates the worker's compile-error
        // reply path. (The handler no longer falls back to a same-thread match —
        // a missing worker now throws NotSupportedError, see below.)
        const store = makeFakeStore({ '5': [entry('log', 'x')] });
        const compileErrorMatcher: ConsoleMatcher = (pattern, candidates) => {
            let re: RegExp;
            try {
                re = new RegExp(pattern);
            } catch (err) {
                return Promise.reject(new InvalidParamsError(
                    `read_console_messages: pattern is not a valid regex: ${(err as Error).message}`,
                    { pattern }
                ));
            }
            return Promise.resolve(candidates.flatMap((c, i) => (re.test(c) ? [i] : [])));
        };
        const handler = buildReadConsoleMessagesHandler(store.source, compileErrorMatcher);
        await expect(handler({ tabId: 5, pattern: '[' }, {}))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('no longer rejects long patterns — the length cap is gone (via injected matcher)', async () => {
        // The old 200-char "common-case bound" cap was removed: it was never a
        // ReDoS defense (small patterns backtrack just as badly) and the real
        // defense is the worker-backed watchdog. A long-but-valid pattern that
        // matches must now simply match. Inject a real-regex matcher.
        const long = 'a'.repeat(300);
        const store = makeFakeStore({ '6': [entry('log', long)] });
        const realMatcher: ConsoleMatcher = (pattern, candidates) => {
            const re = new RegExp(pattern);
            return Promise.resolve(candidates.flatMap((c, i) => (re.test(c) ? [i] : [])));
        };
        const handler = buildReadConsoleMessagesHandler(store.source, realMatcher);
        const result = await handler({ tabId: 6, pattern: long }, {});
        expect(result.messages).toHaveLength(1);
    });
});

// ── Injectable matcher seam: timeout / invalid-regex / normal-match ──────────
//
// The production matcher is worker-backed; injecting a fake matcher lets us
// exercise the handler's timeout/error propagation without spawning a real
// extension Worker in Bun. The fake stands in for the ConsoleMatcher contract.

describe('read_console_messages — injected matcher', () => {
    it('matches via the injected matcher and returns only matching entries', async () => {
        const store = makeFakeStore({
            '1': [entry('log', 'alpha'), entry('log', 'beta'), entry('log', 'gamma')],
        });
        // Fake matcher: returns the indices of candidates containing the pattern.
        const matcher: ConsoleMatcher = (pattern, candidates) =>
            Promise.resolve(
                candidates.flatMap((c, i) => (c.includes(pattern) ? [i] : []))
            );
        const handler = buildReadConsoleMessagesHandler(store.source, matcher);
        const result = await handler({ tabId: 1, pattern: 'beta' }, {});
        expect(result.messages).toHaveLength(1);
        expect(result.messages[0]?.args[0]).toBe('beta');
    });

    it('propagates a catastrophic-pattern timeout as InvalidParamsError', async () => {
        const store = makeFakeStore({ '1': [entry('log', 'aaaa')] });
        // Fake matcher emulating the watchdog firing on a runaway match.
        const matcher: ConsoleMatcher = pattern =>
            Promise.reject(new InvalidParamsError(
                'read_console_messages: pattern match timed out — likely catastrophic '
                + 'backtracking; simplify the pattern',
                { pattern, timeoutMs: 250 }
            ));
        const handler = buildReadConsoleMessagesHandler(store.source, matcher);
        await expect(handler({ tabId: 1, pattern: '(a+)+$' }, {}))
            .rejects.toThrow(/timed out/);
        await expect(handler({ tabId: 1, pattern: '(a+)+$' }, {}))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('propagates a malformed-regex compile error as InvalidParamsError', async () => {
        const store = makeFakeStore({ '1': [entry('log', 'x')] });
        const matcher: ConsoleMatcher = pattern =>
            Promise.reject(new InvalidParamsError(
                `read_console_messages: pattern is not a valid regex: bad ${pattern}`,
                { pattern }
            ));
        const handler = buildReadConsoleMessagesHandler(store.source, matcher);
        await expect(handler({ tabId: 1, pattern: '[' }, {}))
            .rejects.toThrow(/not a valid regex/);
    });

    it('does not invoke the matcher when no pattern is supplied', async () => {
        const store = makeFakeStore({ '1': [entry('log', 'x'), entry('log', 'y')] });
        let called = false;
        const matcher: ConsoleMatcher = () => {
            called = true;
            return Promise.resolve([]);
        };
        const handler = buildReadConsoleMessagesHandler(store.source, matcher);
        const result = await handler({ tabId: 1 }, {});
        expect(called).toBe(false);
        expect(result.messages).toHaveLength(2);
    });

    it('propagates a VALID-pattern + worker-runtime-error as not_supported/regex_worker (NOT invalid_params)', async () => {
        // The description tells the model to ALWAYS pass `pattern` (it is the
        // filter), so a perfectly valid pattern whose off-thread match could not
        // RUN — the regex worker was constructed but errored at runtime — must
        // surface as the documented `regex_worker` DEGRADATION, never as a
        // bad-parameter error. This emulates `workerErroredError` (the production
        // worker `error`-event path) at the matcher seam.
        const store = makeFakeStore({ '1': [entry('log', 'E2E_ERROR boom'), entry('log', 'fine')] });
        const matcher: ConsoleMatcher = pattern =>
            Promise.reject(new NotSupportedError(
                'read_console_messages: regex pattern filtering is unavailable — the off-thread '
                + 'regex worker errored at runtime. Re-call without `pattern` '
                + '(then filter the returned messages yourself).',
                { requires: 'regex_worker', pattern }
            ));
        const handler = buildReadConsoleMessagesHandler(store.source, matcher);
        // 'E2E_ERROR' is a trivially-valid, non-pathological regex: this can only
        // be the worker-runtime-error path, and it must be not_supported.
        await expect(handler({ tabId: 1, pattern: 'E2E_ERROR' }, {}))
            .rejects.toBeInstanceOf(NotSupportedError);
        try {
            await handler({ tabId: 1, pattern: 'E2E_ERROR' }, {});
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(NotSupportedError);
            const wire = (err as NotSupportedError).toJSON();
            expect(wire.code).toBe('not_supported');
            expect(wire.requires).toBe('regex_worker');
            // The valid pattern is echoed in data, never reported as malformed.
            expect((err as NotSupportedError).data).toMatchObject({ pattern: 'E2E_ERROR' });
        }
    });
});

// ── Privileged-URL permission_denied (injected tab-URL lookup) ───────────────

describe('read_console_messages — privileged URL', () => {
    /** Lookup returning a fixed URL for a given tab. */
    function lookupReturning(url: string | undefined): TabUrlLookup {
        return () => Promise.resolve(url);
    }

    it('throws PermissionDeniedError ONLY when the raw buffer is empty AND the URL is privileged', async () => {
        // Empty raw buffer (no entries ever captured) + privileged URL → the URL
        // explains the emptiness, so permission_denied is the right answer.
        const store = makeFakeStore();
        const lookup = lookupReturning('safari-web-extension://internal');
        const handler = buildReadConsoleMessagesHandler(store.source, undefined, lookup);
        await expect(handler({ tabId: 7 }, {})).rejects.toBeInstanceOf(PermissionDeniedError);
        // Match the fixture's exact message + data payload.
        try {
            await handler({ tabId: 7 }, {});
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(PermissionDeniedError);
            const e = err as PermissionDeniedError;
            expect(e.message).toBe(
                'read_console_messages: tab 7 is on a privileged URL where content scripts cannot attach'
            );
            expect(e.data).toEqual({ tabId: 7, url: 'safari-web-extension://internal' });
        }
    });

    it('does NOT throw when a privileged tab still has BUFFERED entries — returns them instead', async () => {
        // Regression: a tab that logged on a normal page then navigated to a
        // privileged URL (about:blank / safari-web-extension://). Its console
        // buffer persists; permission_denied must NOT hide those captured logs.
        const store = makeFakeStore({
            '7': [entry('log', 'captured-before-nav'), entry('error', 'boom')],
        });
        const lookup = lookupReturning('safari-web-extension://internal');
        const handler = buildReadConsoleMessagesHandler(store.source, undefined, lookup);
        const result = await handler({ tabId: 7 }, {});
        expect(result.messages).toHaveLength(2);
        expect(result.messages[0]?.args[0]).toBe('captured-before-nav');
        expect(result.cleared).toBe(false);
    });

    it('a privileged tab with buffered entries that a filter empties is a normal result, NOT permission_denied', async () => {
        // Raw buffer is non-empty, but onlyErrors filters everything out. That is
        // a normal "no matching logs" result — still NOT permission_denied.
        const store = makeFakeStore({
            '7': [entry('log', 'only-a-log-line')],
        });
        const lookup = lookupReturning('about:blank');
        const handler = buildReadConsoleMessagesHandler(store.source, undefined, lookup);
        const result = await handler({ tabId: 7, onlyErrors: true }, {});
        expect(result.messages).toEqual([]);
        expect(result.cleared).toBe(false);
    });

    it('classifies the standard privileged schemes', async () => {
        const store = makeFakeStore();
        for(const url of [
            'about:blank',
            'chrome://settings',
            'devtools://devtools',
            'safari-extension://x',
            // Non-scriptable pseudo-schemes added in round 3 (mirrors the
            // inject-page-world isHttpUrl allowlist). These have no `//` so a
            // bare-prefix startsWith is the correct match.
            'data:text/html,<p>hi',
            'blob:https://example.com/uuid',
            'view-source:https://example.com',
        ]) {
            const handler = buildReadConsoleMessagesHandler(store.source, undefined, lookupReturning(url));
            await expect(handler({ tabId: 3 }, {})).rejects.toBeInstanceOf(PermissionDeniedError);
        }
    });

    it('throws PermissionDeniedError with the exact message + data for a data: URL with an empty buffer', async () => {
        // Dedicated exact-message/exact-data assertion for one of the round-3
        // schemes, matching the fixture template used for safari-web-extension://.
        const store = makeFakeStore();
        const url = 'data:text/html,<p>hi';
        const handler = buildReadConsoleMessagesHandler(store.source, undefined, lookupReturning(url));
        try {
            await handler({ tabId: 11 }, {});
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(PermissionDeniedError);
            const e = err as PermissionDeniedError;
            expect(e.message).toBe(
                'read_console_messages: tab 11 is on a privileged URL where content scripts cannot attach'
            );
            expect(e.data).toEqual({ tabId: 11, url });
        }
    });

    it('does NOT throw on a data: URL when the tab still has BUFFERED entries — returns them', async () => {
        // The round-2 empty-buffer gate must still hold for the new schemes:
        // permission_denied applies ONLY when the raw buffer is empty.
        const store = makeFakeStore({
            '12': [entry('log', 'captured-before-nav'), entry('error', 'boom')],
        });
        const handler = buildReadConsoleMessagesHandler(
            store.source, undefined, lookupReturning('data:text/html,<p>hi')
        );
        const result = await handler({ tabId: 12 }, {});
        expect(result.messages).toHaveLength(2);
        expect(result.messages[0]?.args[0]).toBe('captured-before-nav');
        expect(result.cleared).toBe(false);
    });

    it('does NOT throw for an ordinary https URL — falls through to the normal drain', async () => {
        const store = makeFakeStore({ '5': [entry('log', 'hi')] });
        const handler = buildReadConsoleMessagesHandler(
            store.source, undefined, lookupReturning('https://example.com/app')
        );
        const result = await handler({ tabId: 5 }, {});
        expect(result.messages).toHaveLength(1);
    });

    it('falls through (no throw) when the lookup returns undefined', async () => {
        const store = makeFakeStore({ '6': [entry('log', 'hi')] });
        const handler = buildReadConsoleMessagesHandler(store.source, undefined, lookupReturning(undefined));
        const result = await handler({ tabId: 6 }, {});
        expect(result.messages).toHaveLength(1);
    });

    it('falls through (no throw) when the lookup rejects — tab closed / unknown', async () => {
        const store = makeFakeStore({ '8': [entry('log', 'hi')] });
        const rejecting: TabUrlLookup = () => Promise.reject(new Error('No tab with id: 8'));
        const handler = buildReadConsoleMessagesHandler(store.source, undefined, rejecting);
        const result = await handler({ tabId: 8 }, {});
        expect(result.messages).toHaveLength(1);
    });
});
