import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    jest
} from 'bun:test';
import { InvariantViolationError } from '@/errors';
import { assertNever, isObject, sleep } from '@/utils';

describe('assertNever', () => {
    it('throws InvariantViolationError when reached', () => {
        // boundary cast: assertNever takes `never`; runtime branch reached only if a
        // discriminated union has slipped through validation. We simulate that here.
        expect(() => assertNever('unexpected' as unknown as never)).toThrow(InvariantViolationError);
    });

    it('uses the default message when none supplied', () => {
        try {
            // boundary cast: simulate runtime fall-through; the param's static type is `never`.
            assertNever(42 as unknown as never);
            expect.unreachable();
        } catch (err) {
            expect(err).toBeInstanceOf(InvariantViolationError);
            expect((err as Error).message).toContain('Unexpected value: 42');
        }
    });

    it('honors a custom message', () => {
        try {
            // boundary cast: simulate runtime fall-through; the param's static type is `never`.
            assertNever('x' as unknown as never, 'cant happen');
            expect.unreachable();
        } catch (err) {
            expect((err as Error).message).toContain('cant happen');
        }
    });

    it('falls back to String() when JSON.stringify throws', () => {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        try {
            // boundary cast: simulate runtime fall-through; the param's static type is `never`.
            assertNever(cyclic as unknown as never);
            expect.unreachable();
        } catch (err) {
            expect(err).toBeInstanceOf(InvariantViolationError);
            // The message contains String(cyclic) which is '[object Object]'.
            expect((err as Error).message).toContain('[object Object]');
        }
    });

    it('captures the offending value as data', () => {
        try {
            // boundary cast: simulate runtime fall-through; the param's static type is `never`.
            assertNever('rogue' as unknown as never);
            expect.unreachable();
        } catch (err) {
            expect(err).toBeInstanceOf(InvariantViolationError);
            const data = (err as InvariantViolationError).data;
            expect(data).toEqual({ value: 'rogue' });
        }
    });
});

describe('isObject', () => {
    it('returns true for plain objects', () => {
        expect(isObject({})).toBe(true);
        expect(isObject({ a: 1 })).toBe(true);
    });

    it('returns false for null', () => {
        expect(isObject(null)).toBe(false);
    });

    it('returns false for arrays', () => {
        expect(isObject([])).toBe(false);
        expect(isObject([1, 2])).toBe(false);
    });

    it('returns false for primitives', () => {
        expect(isObject('s')).toBe(false);
        expect(isObject(7)).toBe(false);
        expect(isObject(undefined)).toBe(false);
        expect(isObject(true)).toBe(false);
    });
});

describe('sleep', () => {
    beforeAll(() => {
        jest.useFakeTimers();
    });

    beforeEach(() => {
        jest.clearAllMocks();
    });

    afterEach(() => {
        jest.clearAllTimers();
    });

    afterAll(() => {
        jest.useRealTimers();
    });

    it('resolves after the requested delay', async () => {
        let resolved = false;
        const p = sleep(100).then(() => {
            resolved = true;
            return resolved;
        });
        expect(resolved).toBe(false);
        jest.advanceTimersByTime(100);
        await p;
        expect(resolved).toBe(true);
    });
});
