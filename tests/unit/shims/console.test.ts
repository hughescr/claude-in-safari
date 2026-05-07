import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { type PageEnv, setupPageEnv } from '../../helpers/page-env';
import {
    type CapturedConsoleMessage,
    type CapturedPayload,
    CONSOLE_LEVELS,
    installConsoleShim,
    MAX_ARG_BYTES,
    MAX_ENTRY_BYTES
} from '@/extension/shims';

interface ReceivedConsole {
    payload: CapturedPayload
    entry:   CapturedConsoleMessage
}

function readPosted(env: PageEnv): ReceivedConsole[] {
    const out: ReceivedConsole[] = [];
    for(const post of env.window._posted) {
        const data = post.data as { payload?: unknown };
        const payload = data.payload;
        if(typeof payload !== 'object' || payload === null) {
            continue;
        }
        const p = payload as CapturedPayload;
        if(p.channel === 'console') {
            out.push({ payload: p, entry: p.entry as CapturedConsoleMessage });
        }
    }
    return out;
}

describe('installConsoleShim', () => {
    let env: PageEnv;
    let teardown: (() => void) | undefined;

    beforeEach(() => {
        env = setupPageEnv();
    });

    afterEach(() => {
        teardown?.();
        teardown = undefined;
        env.restore();
    });

    it('preserves originals — calling console.log after install still invokes original', () => {
        const realConsole = env.console;
        teardown = installConsoleShim(realConsole);
        realConsole.log('hello', 1);
        expect(realConsole._calls).toHaveLength(1);
        expect(realConsole._calls[0]).toEqual({ level: 'log', args: ['hello', 1] });
    });

    it('every level emits a payload with matching `level` field', () => {
        teardown = installConsoleShim(env.console);
        for(const level of CONSOLE_LEVELS) {
            const fn = env.console[level];
            fn(`m-${level}`);
        }
        const captured = readPosted(env);
        expect(captured).toHaveLength(CONSOLE_LEVELS.length);
        const seenLevels = captured.map(c => c.entry.level);
        for(const level of CONSOLE_LEVELS) {
            expect(seenLevels).toContain(level);
        }
    });

    it('serializes primitives, plain objects, and arrays', () => {
        teardown = installConsoleShim(env.console);
        env.console.log('s', 1, true, null, undefined, { a: 1 }, [1, 2]);
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        expect(captured[0]?.entry.args).toEqual(['s', 1, true, null, undefined, { a: 1 }, [1, 2]]);
    });

    it('serializes Error to {name, message, stack}', () => {
        teardown = installConsoleShim(env.console);
        const err = new RangeError('out of range');
        env.console.error(err);
        const captured = readPosted(env);
        const arg = captured[0]?.entry.args[0] as { __type?: string, name?: string, message?: string };
        expect(arg.__type).toBe('Error');
        expect(arg.name).toBe('RangeError');
        expect(arg.message).toBe('out of range');
    });

    it('serializes a DOM-like Element to a placeholder', () => {
        teardown = installConsoleShim(env.console);
        env.console.log({ nodeType: 1, tagName: 'DIV' });
        const captured = readPosted(env);
        expect(captured[0]?.entry.args[0]).toBe('[object Element <div>]');
    });

    it('serializes functions to a [Function: name] placeholder', () => {
        teardown = installConsoleShim(env.console);
        function namedFn(): void {
            // no-op, used as a serialization fixture
        }
        env.console.log(namedFn);
        const captured = readPosted(env);
        expect(captured[0]?.entry.args[0]).toBe('[Function: namedFn]');
    });

    it('handles circular references via [Circular] back-edge', () => {
        teardown = installConsoleShim(env.console);
        const a: Record<string, unknown> = {};
        a.self = a;
        env.console.log(a);
        const captured = readPosted(env);
        const root = captured[0]?.entry.args[0] as { self?: unknown };
        expect(root.self).toBe('[Circular]');
    });

    it('idempotent: a second install on the same console is a no-op', () => {
        const first = installConsoleShim(env.console);
        const before = env.console.log;
        const second = installConsoleShim(env.console);
        expect(env.console.log).toBe(before);
        first();
        second();
    });

    it('teardown restores original behavior — capture stops emitting', () => {
        teardown = installConsoleShim(env.console);
        env.console.log('captured');
        expect(readPosted(env)).toHaveLength(1);
        teardown();
        teardown = undefined;
        env.console.log('not captured');
        // Capture count is unchanged because the wrapper is gone.
        expect(readPosted(env)).toHaveLength(1);
        // The original is still callable: the call was recorded.
        expect(env.console._calls.map(c => c.args[0])).toEqual(['captured', 'not captured']);
    });

    it('caps a giant string argument at MAX_ARG_BYTES with a truncation marker', () => {
        teardown = installConsoleShim(env.console);
        const huge = 'x'.repeat(MAX_ARG_BYTES + 500);
        env.console.log(huge);
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        const arg = captured[0]?.entry.args[0] as string;
        expect(typeof arg).toBe('string');
        expect(arg.length).toBeGreaterThan(MAX_ARG_BYTES);
        // Must NOT contain the full original payload.
        expect(arg.length).toBeLessThan(huge.length);
        expect(arg.startsWith('xxxxx')).toBe(true);
        expect(arg.endsWith('[truncated]')).toBe(true);
    });

    it('caps a giant object argument at MAX_ARG_BYTES (replaced by truncated string)', () => {
        teardown = installConsoleShim(env.console);
        const big: Record<string, string> = {};
        for(let i = 0; i < 500; i++) {
            big[`k_${i}`] = 'v'.repeat(50);
        }
        env.console.log(big);
        const captured = readPosted(env);
        const arg = captured[0]?.entry.args[0];
        // Either the object stayed (small enough — shouldn't happen here) or it
        // was replaced by a truncation string.
        if(typeof arg === 'string') {
            expect(arg.endsWith('[truncated]')).toBe(true);
            expect(arg.length).toBeLessThanOrEqual(MAX_ARG_BYTES + '…[truncated]'.length);
        } else {
            // If somehow we kept the object, its serialization must fit.
            expect(JSON.stringify(arg).length).toBeLessThanOrEqual(MAX_ARG_BYTES);
        }
    });

    it('leaves a small string argument untouched', () => {
        teardown = installConsoleShim(env.console);
        env.console.log('hi');
        const captured = readPosted(env);
        expect(captured[0]?.entry.args[0]).toBe('hi');
    });

    it('caps the per-entry total at MAX_ENTRY_BYTES across many medium-size args', () => {
        teardown = installConsoleShim(env.console);
        // Each arg is just under the per-arg cap (MAX_ARG_BYTES = 2KB).
        // Many of them together blow past MAX_ENTRY_BYTES (16KB).
        const argSize = MAX_ARG_BYTES - 100;
        const argCount = Math.ceil(MAX_ENTRY_BYTES / argSize) + 4;
        const args: string[] = [];
        for(let i = 0; i < argCount; i++) {
            args.push('a'.repeat(argSize));
        }
        env.console.log(...args);
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        const entryArgs = captured[0]?.entry.args ?? [];
        // Last element is the truncation marker; preceding args fit under
        // the cap.
        const last = entryArgs[entryArgs.length - 1];
        expect(typeof last).toBe('string');
        expect(last as string).toContain('entry truncated');
        expect(entryArgs.length).toBeLessThan(args.length);
        // Sanity: total length of retained args (excluding marker) is at
        // most MAX_ENTRY_BYTES.
        const retainedTotal = entryArgs
            .slice(0, -1)
            .map(arg => (typeof arg === 'string' ? arg.length : JSON.stringify(arg)?.length ?? 0))
            .reduce((sum, n) => sum + n, 0);
        expect(retainedTotal).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
    });

    it('does NOT add a truncation marker when the entry fits under the per-entry cap', () => {
        teardown = installConsoleShim(env.console);
        env.console.log('a', 'b', 'c');
        const captured = readPosted(env);
        const args = captured[0]?.entry.args ?? [];
        expect(args).toEqual(['a', 'b', 'c']);
    });

    it('measures the per-arg cap in UTF-8 bytes — ASCII just over 2KB is truncated', () => {
        teardown = installConsoleShim(env.console);
        // 2049-byte ASCII string: each char is 1 byte, so byteLength === length.
        const huge = 'a'.repeat(MAX_ARG_BYTES + 1);
        env.console.log(huge);
        const captured = readPosted(env);
        const arg = captured[0]?.entry.args[0] as string;
        expect(typeof arg).toBe('string');
        expect(arg.endsWith('[truncated]')).toBe(true);
        // The retained prefix (everything before the truncation marker) must
        // fit within the byte cap.
        const prefix = arg.slice(0, -'…[truncated]'.length);
        expect(new TextEncoder().encode(prefix).length).toBeLessThanOrEqual(MAX_ARG_BYTES);
    });

    it('measures the per-arg cap in UTF-8 bytes — multi-byte input is capped on a character boundary', () => {
        teardown = installConsoleShim(env.console);
        // Each 🔥 is 4 bytes UTF-8 but 2 UTF-16 code units. With `.length`
        // accounting (the bug), the cap would let through ~2× the byte budget.
        // With byte accounting we must cap by bytes AND never split a 🔥 in half.
        const oneEmoji = '🔥';
        // Enough emoji to materially exceed MAX_ARG_BYTES in bytes.
        const repeats = Math.ceil(MAX_ARG_BYTES / 4) + 50;
        const huge = oneEmoji.repeat(repeats);
        env.console.log(huge);
        const captured = readPosted(env);
        const arg = captured[0]?.entry.args[0] as string;
        expect(typeof arg).toBe('string');
        expect(arg.endsWith('[truncated]')).toBe(true);
        const prefix = arg.slice(0, -'…[truncated]'.length);
        const prefixBytes = new TextEncoder().encode(prefix);
        // Within the byte budget.
        expect(prefixBytes.length).toBeLessThanOrEqual(MAX_ARG_BYTES);
        // No mid-character split: the prefix is composed of intact emoji only.
        // (If we'd split mid-emoji, the character count of `prefix` wouldn't
        // be a whole multiple of 1 emoji's length; equivalently, every code
        // point in `prefix` should be U+1F525.)
        for(const cp of prefix) {
            expect(cp).toBe(oneEmoji);
        }
    });

    it('measures multi-byte non-emoji input (CJK characters) by bytes too', () => {
        teardown = installConsoleShim(env.console);
        // Han characters are 3 bytes UTF-8, 1 UTF-16 code unit.
        const ch = '汉';
        const repeats = Math.ceil(MAX_ARG_BYTES / 3) + 50;
        const huge = ch.repeat(repeats);
        env.console.log(huge);
        const captured = readPosted(env);
        const arg = captured[0]?.entry.args[0] as string;
        expect(typeof arg).toBe('string');
        expect(arg.endsWith('[truncated]')).toBe(true);
        const prefix = arg.slice(0, -'…[truncated]'.length);
        expect(new TextEncoder().encode(prefix).length).toBeLessThanOrEqual(MAX_ARG_BYTES);
        for(const cp of prefix) {
            expect(cp).toBe(ch);
        }
    });

    it('measures the per-entry cap in UTF-8 bytes — many multi-byte args trip the entry cap sooner than chars would', () => {
        teardown = installConsoleShim(env.console);
        // Each arg: 1500 bytes worth of 3-byte CJK characters (= 500 chars
        // each). By chars they'd fit ~32 of them under 16KB; by bytes only
        // ~10 fit. Send 15 to be sure we trip the byte cap before exhausting
        // the args list.
        const argByteSize = 1500;
        const ch = '汉';
        const charsPerArg = argByteSize / 3;
        const arg = ch.repeat(charsPerArg);
        const args = Array.from({ length: 15 }, () => arg);
        env.console.log(...args);
        const captured = readPosted(env);
        const entryArgs = captured[0]?.entry.args ?? [];
        // The entry must have been truncated (last element is the marker).
        const last = entryArgs[entryArgs.length - 1];
        expect(typeof last).toBe('string');
        expect(last as string).toContain('entry truncated');
        // Sum the BYTES of the retained args (excluding the marker).
        const encoder = new TextEncoder();
        let retainedByteTotal = 0;
        for(const retained of entryArgs.slice(0, -1)) {
            if(typeof retained === 'string') {
                retainedByteTotal += encoder.encode(retained).length;
            } else {
                // JSON.stringify is declared `=> string` but actually returns
                // undefined for `undefined` / functions; cast through unknown
                // to expose the real possibly-undefined return so the empty-
                // string fallback isn't flagged as dead code.
                const raw = JSON.stringify(retained) as unknown as string | undefined;
                retainedByteTotal += encoder.encode(raw ?? '').length;
            }
        }
        expect(retainedByteTotal).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
        // And we must have stopped well short of all 15 args (the bug would
        // let through far more by counting code units).
        expect(entryArgs.length).toBeLessThan(args.length);
    });

    it('does not lose console entries for objects with throwing getters', () => {
        teardown = installConsoleShim(env.console);
        const trap = {
            get bad(): unknown {
                throw new Error('pwned');
            },
            ok: 1,
        };
        // The bug: this would silently drop the entry. The fix: we still
        // capture, with the throwing property collapsed to a placeholder.
        env.console.log(trap, 'after');
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        const entryArgs = captured[0]?.entry.args ?? [];
        // Both args present.
        expect(entryArgs).toHaveLength(2);
        const first = entryArgs[0] as Record<string, unknown>;
        expect(first.bad).toBe('[Throwing getter]');
        expect(first.ok).toBe(1);
        expect(entryArgs[1]).toBe('after');
    });
});
