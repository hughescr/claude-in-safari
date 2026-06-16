import { describe, expect, it } from 'bun:test';
import {
    type RegexMatchResponse,
    installRegexWorker
} from '@/extension/shims/regex-worker';

/**
 * Drives the regex-worker body without a real Worker: a fake scope captures the
 * `addEventListener('message')` handler and the `postMessage` reply, so we can
 * exercise `runMatch` (compile + match + compile-error) directly in Bun.
 */
interface FakeScope {
    addEventListener: (type: 'message', handler: (ev: { data?: unknown }) => void) => void
    postMessage:      (message: RegexMatchResponse) => void
    /** Deliver a synthetic message and return the single posted reply. */
    send:             (data: unknown) => RegexMatchResponse | undefined
}

function makeFakeScope(): FakeScope {
    let handler: ((ev: { data?: unknown }) => void) | undefined;
    let lastReply: RegexMatchResponse | undefined;
    return {
        addEventListener(_type, h) {
            handler = h;
        },
        postMessage(message) {
            lastReply = message;
        },
        send(data) {
            lastReply = undefined;
            handler?.({ data });
            return lastReply;
        },
    };
}

describe('regex-worker body', () => {
    it('returns the indices of matching candidates and echoes the request id', () => {
        const scope = makeFakeScope();
        installRegexWorker(scope);
        const reply = scope.send({ id: 7, pattern: 'b', candidates: ['abc', 'xyz', 'bbb'] });
        expect(reply).toEqual({ id: 7, ok: true, indices: [0, 2] });
    });

    it('reports a compile error distinctly from a non-match, with the id echoed', () => {
        const scope = makeFakeScope();
        installRegexWorker(scope);
        const reply = scope.send({ id: 3, pattern: '[', candidates: ['x'] });
        expect(reply?.ok).toBe(false);
        expect(reply?.id).toBe(3);
        if(reply !== undefined && !reply.ok) {
            expect(reply.error).toBeTypeOf('string');
            expect(reply.error.length).toBeGreaterThan(0);
        }
    });

    it('returns an empty index list when nothing matches', () => {
        const scope = makeFakeScope();
        installRegexWorker(scope);
        const reply = scope.send({ id: 1, pattern: 'zzz', candidates: ['abc', 'def'] });
        expect(reply).toEqual({ id: 1, ok: true, indices: [] });
    });

    it('rejects a malformed request shape (missing pattern/candidates), echoing its numeric id', () => {
        const scope = makeFakeScope();
        installRegexWorker(scope);
        const reply = scope.send({ id: 9, not: 'a request' });
        expect(reply?.ok).toBe(false);
        // A numeric id present on the malformed payload is still echoed so the
        // handler can route the error back to the right pending request.
        expect(reply?.id).toBe(9);
    });

    it('rejects a request missing the correlation id', () => {
        const scope = makeFakeScope();
        installRegexWorker(scope);
        // No `id` → treated as malformed (the handler always supplies one); the
        // worker replies with the -1 "unroutable" sentinel id.
        const reply = scope.send({ pattern: 'b', candidates: ['abc'] });
        expect(reply?.ok).toBe(false);
        expect(reply?.id).toBe(-1);
    });

    it('falls back to the -1 sentinel id for a wholly non-object request', () => {
        const scope = makeFakeScope();
        installRegexWorker(scope);
        const reply = scope.send('garbage');
        expect(reply?.ok).toBe(false);
        expect(reply?.id).toBe(-1);
    });
});
