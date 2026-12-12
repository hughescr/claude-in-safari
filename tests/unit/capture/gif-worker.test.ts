import { beforeAll, describe, expect, it } from 'bun:test';
import { decodeGif } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { type GifWorkerReply, type GifWorkerRequest, installGifWorker } from '@/extension/capture/gif-worker';

/**
 * The GIF worker's body, through a fake scope, with the real WebAssembly
 * module: one reply per request, in order.
 */

const W = 64;
const H = 40;

let wasm: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
}, GIF_WASM_BUILD_TIMEOUT_MS);

interface Scope {
    send:      (data: unknown) => void
    replies:   GifWorkerReply[]
    transfers: (ArrayBuffer[] | undefined)[]
}

/** A scope with the worker installed; `moduleBytes` stands for the module embedded in the shipped bundle (none: the worker's own, which the source tree's stub leaves empty). */
function workerScope(moduleBytes?: () => Uint8Array<ArrayBuffer>): Scope {
    let handler: ((ev: { data?: unknown }) => void) | undefined;
    const scope: Scope = {
        replies:   [],
        transfers: [],
        send:      (data) => {
            handler?.({ data });
        },
    };
    const host = {
        addEventListener: (_type: 'message', h: (ev: { data?: unknown }) => void) => {
            handler = h;
        },
        postMessage: (reply: GifWorkerReply, transfer?: ArrayBuffer[]) => {
            scope.replies.push(reply);
            scope.transfers.push(transfer);
        },
    };
    if(moduleBytes === undefined) {
        installGifWorker(host);
    } else {
        installGifWorker(host, moduleBytes);
    }
    return scope;
}

function openRequest(sampleFrames = 0): GifWorkerRequest {
    return { type: 'open', width: W, height: H, quality: 10, sampleFrames };
}

describe('the GIF worker', () => {
    it('encodes a GIF: ok for open, each sample and each frame, then done with the GIF transferred', () => {
        const scope = workerScope(() => wasm);
        scope.send(openRequest(1));
        scope.send({ type: 'sample', rgba: pageFrame(W, H, 0).buffer });
        scope.send({ type: 'frame', rgba: pageFrame(W, H, 0).buffer, delayCs: 12 });
        scope.send({ type: 'frame', rgba: pageFrame(W, H, 1).buffer, delayCs: 34 });
        scope.send({ type: 'finish' });
        expect(scope.replies.slice(0, 4)).toEqual([{ type: 'ok' }, { type: 'ok' }, { type: 'ok' }, { type: 'ok' }]);
        const done = scope.replies[4];
        if(done?.type !== 'done') {
            throw new Error(`expected done, got ${JSON.stringify(done)}`);
        }
        expect(scope.transfers[4]).toEqual([done.gif]);
        const gif = decodeGif(new Uint8Array(done.gif));
        expect([gif.width, gif.height]).toEqual([W, H]);
        expect(gif.frames.map(f => f.delayCs)).toEqual([12, 34]);
    });

    it('replies error to a frame before open, and to a malformed request', () => {
        const scope = workerScope(() => wasm);
        scope.send({ type: 'frame', rgba: pageFrame(W, H).buffer, delayCs: 10 });
        scope.send({ type: 'bogus' });
        scope.send('not a request');
        expect(scope.replies).toEqual([
            { type: 'error', message: 'gif_creator: the GIF worker has no open GIF' },
            { type: 'error', message: 'malformed gif-worker request' },
            { type: 'error', message: 'malformed gif-worker request' },
        ]);
    });

    it('replies error to a failed call and drops the GIF', () => {
        const scope = workerScope(() => wasm);
        scope.send(openRequest());
        scope.send({ type: 'frame', rgba: new ArrayBuffer(8), delayCs: 10 });
        scope.send({ type: 'finish' });
        expect(scope.replies[0]).toEqual({ type: 'ok' });
        expect(scope.replies[1]).toMatchObject({ type: 'error', message: expect.stringContaining('8 bytes') });
        expect(scope.replies[2]).toEqual({ type: 'error', message: 'gif_creator: the GIF worker has no open GIF' });
    });

    it('replies error when the module cannot start the GIF', () => {
        const scope = workerScope(() => wasm);
        scope.send({ ...openRequest(), width: 0 });
        expect(scope.replies).toEqual([{ type: 'error', message: expect.stringContaining('could not start a GIF') }]);
    });

    it('replies error to open when its bundle holds no module (the source tree\'s stub), then to every frame', () => {
        const scope = workerScope();
        scope.send(openRequest());
        scope.send({ type: 'frame', rgba: pageFrame(W, H).buffer, delayCs: 10 });
        expect(scope.replies).toEqual([
            { type: 'error', message: 'gif_creator: the GIF encoder module is not in this build of the worker' },
            { type: 'error', message: 'gif_creator: the GIF worker has no open GIF' },
        ]);
    });
});
