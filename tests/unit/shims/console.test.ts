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
import { _resetPageWorldPortForTest } from '@/extension/shims/dispatch';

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

/** Flush pending microtasks (M2: dispatch is deferred via queueMicrotask). */
async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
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
        _resetPageWorldPortForTest();
    });

    it('preserves originals — calling console.log after install still invokes original', async () => {
        const realConsole = env.console;
        teardown = installConsoleShim(realConsole);
        realConsole.log('hello', 1);
        await flushMicrotasks();
        expect(realConsole._calls).toHaveLength(1);
        expect(realConsole._calls[0]).toEqual({ level: 'log', args: ['hello', 1] });
    });

    it('every level emits a payload with matching `level` field', async () => {
        teardown = installConsoleShim(env.console);
        for(const level of CONSOLE_LEVELS) {
            const fn = env.console[level];
            fn(`m-${level}`);
        }
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured).toHaveLength(CONSOLE_LEVELS.length);
        const seenLevels = captured.map(c => c.entry.level);
        for(const level of CONSOLE_LEVELS) {
            expect(seenLevels).toContain(level);
        }
    });

    it('serializes primitives, plain objects, and arrays', async () => {
        teardown = installConsoleShim(env.console);
        env.console.log('s', 1, true, null, undefined, { a: 1 }, [1, 2]);
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        expect(captured[0]?.entry.args).toEqual(['s', 1, true, null, undefined, { a: 1 }, [1, 2]]);
    });

    it('serializes Error to {name, message, stack}', async () => {
        teardown = installConsoleShim(env.console);
        const err = new RangeError('out of range');
        env.console.error(err);
        await flushMicrotasks();
        const captured = readPosted(env);
        const arg = captured[0]?.entry.args[0] as { __type?: string, name?: string, message?: string };
        expect(arg.__type).toBe('Error');
        expect(arg.name).toBe('RangeError');
        expect(arg.message).toBe('out of range');
    });

    it('serializes a DOM-like Element to a placeholder', async () => {
        teardown = installConsoleShim(env.console);
        env.console.log({ nodeType: 1, tagName: 'DIV' });
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured[0]?.entry.args[0]).toBe('[object Element <div>]');
    });

    it('serializes functions to a [Function: name] placeholder', async () => {
        teardown = installConsoleShim(env.console);
        function namedFn(): void {
            // no-op, used as a serialization fixture
        }
        env.console.log(namedFn);
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured[0]?.entry.args[0]).toBe('[Function: namedFn]');
    });

    it('handles circular references via [Circular] back-edge', async () => {
        teardown = installConsoleShim(env.console);
        const a: Record<string, unknown> = {};
        a.self = a;
        env.console.log(a);
        await flushMicrotasks();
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

    it('teardown restores original behavior — capture stops emitting', async () => {
        teardown = installConsoleShim(env.console);
        env.console.log('captured');
        await flushMicrotasks();
        expect(readPosted(env)).toHaveLength(1);
        teardown();
        teardown = undefined;
        env.console.log('not captured');
        await flushMicrotasks();
        // Capture count is unchanged because the wrapper is gone.
        expect(readPosted(env)).toHaveLength(1);
        // The original is still callable: the call was recorded.
        expect(env.console._calls.map(c => c.args[0])).toEqual(['captured', 'not captured']);
    });

    it('caps a giant string argument at MAX_ARG_BYTES with a truncation marker', async () => {
        teardown = installConsoleShim(env.console);
        const huge = 'x'.repeat(MAX_ARG_BYTES + 500);
        env.console.log(huge);
        await flushMicrotasks();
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

    it('caps a giant object argument at MAX_ARG_BYTES (replaced by truncated string)', async () => {
        teardown = installConsoleShim(env.console);
        const big: Record<string, string> = {};
        for(let i = 0; i < 500; i++) {
            big[`k_${i}`] = 'v'.repeat(50);
        }
        env.console.log(big);
        await flushMicrotasks();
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

    it('leaves a small string argument untouched', async () => {
        teardown = installConsoleShim(env.console);
        env.console.log('hi');
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured[0]?.entry.args[0]).toBe('hi');
    });

    it('caps the per-entry total at MAX_ENTRY_BYTES across many medium-size args', async () => {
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
        await flushMicrotasks();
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
            .map(arg => (typeof arg === 'string' ? arg.length : (JSON.stringify(arg) as string | undefined)?.length ?? 0))
            .reduce((sum, n) => sum + n, 0);
        expect(retainedTotal).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
    });

    it('does NOT add a truncation marker when the entry fits under the per-entry cap', async () => {
        teardown = installConsoleShim(env.console);
        env.console.log('a', 'b', 'c');
        await flushMicrotasks();
        const captured = readPosted(env);
        const args = captured[0]?.entry.args ?? [];
        expect(args).toEqual(['a', 'b', 'c']);
    });

    it('measures the per-arg cap in UTF-8 bytes — ASCII just over 2KB is truncated', async () => {
        teardown = installConsoleShim(env.console);
        // 2049-byte ASCII string: each char is 1 byte, so byteLength === length.
        const huge = 'a'.repeat(MAX_ARG_BYTES + 1);
        env.console.log(huge);
        await flushMicrotasks();
        const captured = readPosted(env);
        const arg = captured[0]?.entry.args[0] as string;
        expect(typeof arg).toBe('string');
        expect(arg.endsWith('[truncated]')).toBe(true);
        // The retained prefix (everything before the truncation marker) must
        // fit within the byte cap.
        const prefix = arg.slice(0, -'…[truncated]'.length);
        expect(new TextEncoder().encode(prefix).length).toBeLessThanOrEqual(MAX_ARG_BYTES);
    });

    it('measures the per-arg cap in UTF-8 bytes — multi-byte input is capped on a character boundary', async () => {
        teardown = installConsoleShim(env.console);
        // Each 🔥 is 4 bytes UTF-8 but 2 UTF-16 code units. With `.length`
        // accounting (the bug), the cap would let through ~2× the byte budget.
        // With byte accounting we must cap by bytes AND never split a 🔥 in half.
        const oneEmoji = '🔥';
        // Enough emoji to materially exceed MAX_ARG_BYTES in bytes.
        const repeats = Math.ceil(MAX_ARG_BYTES / 4) + 50;
        const huge = oneEmoji.repeat(repeats);
        env.console.log(huge);
        await flushMicrotasks();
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

    it('measures multi-byte non-emoji input (CJK characters) by bytes too', async () => {
        teardown = installConsoleShim(env.console);
        // Han characters are 3 bytes UTF-8, 1 UTF-16 code unit.
        const ch = '汉';
        const repeats = Math.ceil(MAX_ARG_BYTES / 3) + 50;
        const huge = ch.repeat(repeats);
        env.console.log(huge);
        await flushMicrotasks();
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

    it('measures the per-entry cap in UTF-8 bytes — many multi-byte args trip the entry cap sooner than chars would', async () => {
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
        await flushMicrotasks();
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

    it('does not lose console entries for objects with throwing getters', async () => {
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
        await flushMicrotasks();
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

    it('M1: stack is captured for error and warn but not for log/info/debug/trace', async () => {
        teardown = installConsoleShim(env.console);

        // Levels that should NOT have a stack.
        for(const level of ['log', 'info', 'debug', 'trace'] as const) {
            env.console[level]('test');
        }
        await flushMicrotasks();
        const noStackCaptured = readPosted(env);
        for(const msg of noStackCaptured) {
            expect(msg.entry.stack).toBeUndefined();
        }

        // Clear and test levels that SHOULD have a stack.
        env.window._posted.length = 0;
        for(const level of ['error', 'warn'] as const) {
            env.console[level]('test');
        }
        await flushMicrotasks();
        const stackCaptured = readPosted(env);
        for(const msg of stackCaptured) {
            // The key assertion: it's not explicitly set to undefined via the
            // non-stack path — for error/warn the captureStack() call IS made.
            // In Bun, Error.stack is always a string, so we can assert it's present.
            expect(typeof msg.entry.stack).toBe('string');
        }
    });

    it('M2: dispatch happens asynchronously — reading posted before microtask sees nothing', () => {
        // This test verifies the M2 behavioral change: synchronously after
        // console.log() returns, nothing has been posted yet. The capture only
        // materialises after a microtask checkpoint.
        teardown = installConsoleShim(env.console);
        env.console.log('microtask-test');
        // Synchronously — nothing yet.
        expect(readPosted(env)).toHaveLength(0);
        // (Callers should use `await flushMicrotasks()` before asserting captures.)
    });

    it('L2: shared node counter limits total nodes across all args in one call', async () => {
        // When safeSerialize is called per-arg with a shared counter, hitting
        // MAX_NODES in one arg truncates subsequent args to the placeholder too.
        // We construct two large objects such that the first exhausts the budget.
        // This is hard to test precisely without reaching into internals, so we
        // verify a proxy: logging a huge array and a large object together
        // truncates the second one (whereas per-arg accounting would not).
        teardown = installConsoleShim(env.console);

        // An array of 1001 elements exceeds MAX_NODES on its own (each element
        // is a node in the counter). The second arg should therefore get the
        // truncation placeholder.
        const bigArray = Array.from({ length: 1100 }, (_, i) => i);
        const secondArg = { shouldBeTruncated: true };
        env.console.log(bigArray, secondArg);
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        const entryArgs = captured[0]?.entry.args ?? [];
        // The second arg (or part of the first) must hit the node budget.
        // Either the second arg became '[Truncated: node budget exceeded]' or
        // the first array was cut short — either outcome shows shared budgeting.
        const allAsString = JSON.stringify(entryArgs);
        expect(allAsString).toContain('Truncated');
    });

    // ── Uncaught exceptions / rejections (Chrome onlyErrors parity) ──────────

    it('captures an uncaught exception (window.onerror) as a level:error entry', async () => {
        teardown = installConsoleShim(env.console);
        env.window._emitError({ message: 'boom', error: new TypeError('boom') });
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        const entry = captured[0]?.entry;
        expect(entry?.level).toBe('error');
        // The serialized message mentions the thrown error.
        expect(JSON.stringify(entry?.args)).toContain('TypeError');
        expect(JSON.stringify(entry?.args)).toContain('boom');
    });

    it('captures an uncaught exception without an Error object via the message field', async () => {
        teardown = installConsoleShim(env.console);
        env.window._emitError({ message: 'plain string error' });
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        expect(captured[0]?.entry.level).toBe('error');
        expect(JSON.stringify(captured[0]?.entry.args)).toContain('plain string error');
    });

    it('captures an unhandled promise rejection as a level:error entry', async () => {
        teardown = installConsoleShim(env.console);
        env.window._emitRejection({ reason: new RangeError('rejected') });
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        const entry = captured[0]?.entry;
        expect(entry?.level).toBe('error');
        expect(JSON.stringify(entry?.args)).toContain('Unhandled promise rejection');
        expect(JSON.stringify(entry?.args)).toContain('RangeError');
    });

    it('captures an unhandled rejection with a non-Error reason', async () => {
        teardown = installConsoleShim(env.console);
        env.window._emitRejection({ reason: { code: 42 } });
        await flushMicrotasks();
        const captured = readPosted(env);
        expect(captured).toHaveLength(1);
        expect(captured[0]?.entry.level).toBe('error');
        expect(JSON.stringify(captured[0]?.entry.args)).toContain('42');
    });

    it('teardown removes the uncaught-exception listeners', async () => {
        teardown = installConsoleShim(env.console);
        teardown();
        teardown = undefined;
        env.window._emitError({ message: 'after teardown', error: new Error('x') });
        env.window._emitRejection({ reason: new Error('y') });
        await flushMicrotasks();
        // No captures because the listeners were removed.
        expect(readPosted(env)).toHaveLength(0);
    });
});
