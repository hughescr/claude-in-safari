/* eslint-disable no-bitwise -- LEB128 integers and limit flags of the WebAssembly binary format */
/**
 * A WebAssembly module rewritten so that its own memory cannot grow past a
 * maximum: the memory section's limits gain (or replace) a maximum, so
 * `memory.grow` past it fails as it does when the browser refuses more
 * memory, and the module's fallible allocations see the refusal. The encoder
 * module defines its memory (it imports none), so this is the one way to cap
 * it from a test.
 */

/** Bytes of a WebAssembly page. */
export const WASM_PAGE_BYTES = 65_536;

/** The memory section's id. */
const MEMORY_SECTION = 5;

/** The limits flag that says a maximum follows the minimum. */
const HAS_MAXIMUM = 0x01;

/** The unsigned LEB128 integer at `at` in `bytes`, and how many bytes it takes. */
function readLeb(bytes: Uint8Array, at: number): [number, number] {
    let value = 0;
    let shift = 0;
    for(let i = at; i < bytes.length; i++) {
        const byte = bytes[i] ?? 0;
        value += (byte & 0x7F) * 2 ** shift;
        shift += 7;
        if((byte & 0x80) === 0) {
            return [value, i - at + 1];
        }
    }
    throw new RangeError(`a LEB128 integer runs past the module's end at byte ${at.toString()}`);
}

/** `value` as unsigned LEB128. */
function leb(value: number): number[] {
    const out: number[] = [];
    let rest = value;
    do {
        const byte = rest % 128;
        rest = Math.floor(rest / 128);
        out.push(rest === 0 ? byte : byte | 0x80);
    } while(rest !== 0);
    return out;
}

/** The memory section's payload with its one memory's limits set to `minimum` … `maxPages`. */
function cappedPayload(payload: Uint8Array, maxPages: number): number[] {
    const [count, countBytes] = readLeb(payload, 0);
    if(count !== 1) {
        throw new RangeError(`the module defines ${count.toString()} memories, not one`);
    }
    const flags = payload[countBytes] ?? 0;
    const [minimum] = readLeb(payload, countBytes + 1);
    if((flags & ~HAS_MAXIMUM) !== 0) {
        throw new RangeError(`unexpected memory limit flags 0x${flags.toString(16)}`);
    }
    if(maxPages < minimum) {
        throw new RangeError(`a maximum of ${maxPages.toString()} pages is under the module's ${minimum.toString()}`);
    }
    return [...leb(1), HAS_MAXIMUM, ...leb(minimum), ...leb(maxPages)];
}

/** The pages the module's memory starts with. */
export function initialPages(wasm: Uint8Array): number {
    const { payload } = memorySection(wasm);
    const [, countBytes] = readLeb(payload, 0);
    return readLeb(payload, countBytes + 1)[0];
}

/** Where the memory section is in `wasm`: its whole extent and its payload. */
function memorySection(wasm: Uint8Array): { start: number, end: number, payload: Uint8Array } {
    let at = 8;
    while(at < wasm.length) {
        const id = wasm[at] ?? 0;
        const [size, sizeBytes] = readLeb(wasm, at + 1);
        const payloadStart = at + 1 + sizeBytes;
        if(id === MEMORY_SECTION) {
            return { start: at, end: payloadStart + size, payload: wasm.subarray(payloadStart, payloadStart + size) };
        }
        at = payloadStart + size;
    }
    throw new RangeError('the module has no memory section');
}

/** `wasm` with its memory capped at `maxPages` pages (at least the pages it starts with). */
export function withMemoryMaximum(wasm: Uint8Array, maxPages: number): Uint8Array<ArrayBuffer> {
    const section = memorySection(wasm);
    const payload = cappedPayload(section.payload, maxPages);
    return Uint8Array.from([
        ...wasm.subarray(0, section.start),
        MEMORY_SECTION,
        ...leb(payload.length),
        ...payload,
        ...wasm.subarray(section.end),
    ]);
}
