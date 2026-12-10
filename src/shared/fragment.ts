/**
 * Fragment transport layer: the one send path and the one receive path for
 * every message on every hop between the extension and the app.
 *
 * A message (the exact UTF-8 JSON bytes of an {@link Envelope} on hops 1-3, a
 * JSON-RPC line on the Swift-only hop 4) is never sent whole. It is cut into
 * one or more {@link Fragment}s, each carrying a base64 slice of those bytes,
 * and put back together by a {@link FragmentReassembler} on arrival. Even a
 * tiny message travels as a single fragment (`total: 1`), so this code path
 * runs on every message. The layer sits BELOW the envelope: a `fragment` is
 * not an envelope kind, and the envelope definitions are unchanged.
 *
 * The Swift mirror is `app/Shared/Fragment.swift`. The two must stay in
 * lockstep; the golden fixtures under `tests/contract/fragments/` are the
 * executable spec both languages are checked against. See `docs/PROTOCOL.md`
 * "Fragment layer".
 *
 * ## Limits
 *
 * - Senders cut {@link FRAGMENT_SLICE_BYTES} raw bytes per fragment.
 * - Receivers never assume the sender's slice size; they only refuse a
 *   fragment whose decoded `data` exceeds {@link FRAGMENT_MAX_DATA_BYTES}.
 * - {@link FRAGMENT_MESSAGE_CEILING_BYTES} is a runaway guard on one message's
 *   size (a bug or a hostile peer), not a protocol limit.
 * - A reassembler holds at most {@link FRAGMENT_MAX_INCOMPLETE_SETS}
 *   incomplete messages, whose declared sizes total at most
 *   {@link FRAGMENT_MAX_PENDING_BYTES}, and drops one after
 *   {@link FRAGMENT_REASSEMBLY_TIMEOUT_MS} without a new fragment.
 * - A reassembler remembers each completed message's (`mcpUuid`, `id`) for
 *   {@link FRAGMENT_COMPLETED_MEMORY_MS} (at most
 *   {@link FRAGMENT_MAX_COMPLETED_IDS} keys) and ignores any later fragment
 *   for it, so a re-sent sequence is never delivered twice.
 */

import { z } from 'zod';
import { EnvelopeParseError } from '../errors';
import { type Envelope, parseEnvelope, zodMcpUuid } from './envelope';

// ─── Constants ───────────────────────────────────────────────────────────────

/** Raw bytes per fragment a sender cuts. Receivers must not rely on it. */
export const FRAGMENT_SLICE_BYTES = 512 * 1024;

/** Largest decoded `data` a receiver accepts in one fragment. */
export const FRAGMENT_MAX_DATA_BYTES = 1024 * 1024;

/** Runaway guard on one message's total size (`bytes`). Not a protocol limit. */
export const FRAGMENT_MESSAGE_CEILING_BYTES = 256 * 1024 * 1024;

/** Most incomplete messages one reassembler holds at a time. */
export const FRAGMENT_MAX_INCOMPLETE_SETS = 64;

/** An incomplete message is dropped after this long without a new fragment. */
export const FRAGMENT_REASSEMBLY_TIMEOUT_MS = 30_000;

/** Longest fragment `id` accepted (ids are UUIDs in practice). */
export const FRAGMENT_MAX_ID_LENGTH = 128;

/** Most declared bytes of incomplete messages one reassembler holds. */
const FRAGMENT_MAX_PENDING_BYTES = 512 * 1024 * 1024;

/** How long a completed message's (`mcpUuid`, `id`) is remembered. */
const FRAGMENT_COMPLETED_MEMORY_MS = 60_000;

/** Most completed (`mcpUuid`, `id`) keys remembered at once. */
const FRAGMENT_MAX_COMPLETED_IDS = 4096;

/**
 * The `mcpUuid` of a message addressed to no particular MCP session (the
 * extension's startup `hello` and its `heartbeat`). The appex broadcasts
 * fragments carrying it to every listening session.
 */
export const UNDIRECTED_MCP_UUID = '000000000000';

/**
 * The `mcpUuid` every fragment on the Swift-only shim↔worker hop 4 carries,
 * and the only one a `'local'` reassembler accepts. Deliberately not a
 * Crockford id, so a pre-fragment worker refuses it as a session request.
 * Mirrors `FragmentLimits.localChannelMcpUuid`.
 */
const LOCAL_CHANNEL_MCP_UUID = 'local';

/**
 * Which `mcpUuid` values a reassembler accepts: `'routed'` (hops 1-3) a
 * Crockford session id (the undirected sentinel is one); `'local'` (hop 4)
 * only {@link LOCAL_CHANNEL_MCP_UUID}. Mirrors Swift `FragmentChannel`.
 */
export type FragmentChannel = 'local' | 'routed';

// ─── Type + schema ───────────────────────────────────────────────────────────

export interface Fragment {
    kind:    'fragment'
    /** Unique per split message; shared by all its fragments. */
    id:      string
    /** Routing key: the session the message is for, or {@link UNDIRECTED_MCP_UUID}. */
    mcpUuid: string
    /** 0-based position of this slice. */
    seq:     number
    /** Number of fragments in the message (same on every fragment). */
    total:   number
    /** Byte length of the whole message (same on every fragment). */
    bytes:   number
    /** Base64 of this slice of the message's UTF-8 bytes. */
    data:    string
}

export const zodFragment = z.object({
    kind:    z.literal('fragment'),
    id:      z.string().min(1).max(FRAGMENT_MAX_ID_LENGTH),
    mcpUuid: z.union([zodMcpUuid, z.literal(LOCAL_CHANNEL_MCP_UUID)]),
    seq:     z.number().int().nonnegative(),
    total:   z.number().int().min(1),
    bytes:   z.number().int().min(1),
    data:    z.string(),
});

// ─── Base64 (strict; Swift `StrictBase64` applies the same rule) ─────────────
//
// Standard alphabet, padded to a multiple of 4, `=` only as trailing padding,
// no whitespace, and canonical (zero) unused bits before the padding. `atob`
// alone is more lenient (it accepts `QR==` for `QQ==`), and so is Foundation's
// `Data(base64Encoded:)` (`QUJD====`, `AB=C`), so both languages check the
// text first.

const BASE64_PATTERN = /^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/][AQgw]==|[A-Za-z\d+/]{2}[AEIMQUYcgkosw048]=)?$/;

/** Chunk size for `String.fromCharCode` so the argument list stays small. */
const BASE64_ENCODE_CHUNK = 0x80_00;

/** Standard padded base64 of `bytes` (also the `gif_creator` export's `_gifData`). */
export function encodeBase64(bytes: Uint8Array): string {
    let binary = '';
    for(let i = 0; i < bytes.length; i += BASE64_ENCODE_CHUNK) {
        // eslint-disable-next-line unicorn/prefer-code-point -- builds a binary string of byte values (0-255) for btoa; code points are not involved
        binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_ENCODE_CHUNK));
    }
    return btoa(binary);
}

/** Strict decode: padded, no whitespace, standard alphabet. `undefined` if invalid. */
function decodeBase64(text: string): Uint8Array | undefined {
    if(text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) {
        return undefined;
    }
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for(let i = 0; i < binary.length; i++) {
        // eslint-disable-next-line unicorn/prefer-code-point -- atob yields one byte (0-255) per code unit; codePointAt adds nothing
        out[i] = binary.charCodeAt(i);
    }
    return out;
}

/** Longest base64 text whose decoded size can be within `maxBytes`. */
function maxBase64Length(maxBytes: number): number {
    return Math.ceil(maxBytes / 3) * 4;
}

// ─── Splitter ────────────────────────────────────────────────────────────────

/** Thrown when a message cannot be split (empty, or over the ceiling). */
export class FragmentSizeError extends RangeError {
    public readonly bytes: number;

    public constructor(message: string, bytes: number) {
        super(message);
        this.name = 'FragmentSizeError';
        this.bytes = bytes;
    }
}

export interface SplitOptions {
    /** Unique id for this message's fragments. */
    id:          string
    /** Routing key; {@link UNDIRECTED_MCP_UUID} for undirected messages. */
    mcpUuid:     string
    /** Raw bytes per fragment. Defaults to {@link FRAGMENT_SLICE_BYTES}. */
    sliceBytes?: number
    /** Size guard. Defaults to {@link FRAGMENT_MESSAGE_CEILING_BYTES}. */
    ceiling?:    number
}

/**
 * Cut `message` (exact UTF-8 bytes) into fragments of `sliceBytes` raw bytes
 * each (the last may be shorter). Slices are byte-exact: a multi-byte UTF-8
 * character may straddle two fragments; reassembly restores it.
 *
 * @throws {@link FragmentSizeError} for an empty message or one over the ceiling.
 */
export function splitMessage(message: Uint8Array, options: SplitOptions): Fragment[] {
    const sliceBytes = options.sliceBytes ?? FRAGMENT_SLICE_BYTES;
    const ceiling = options.ceiling ?? FRAGMENT_MESSAGE_CEILING_BYTES;
    if(message.length === 0) {
        throw new FragmentSizeError('Cannot fragment an empty message', 0);
    }
    if(message.length > ceiling) {
        throw new FragmentSizeError(
            `Message is ${message.length.toString()} bytes, over the ${ceiling.toString()}-byte safety ceiling`,
            message.length
        );
    }
    if(!Number.isInteger(sliceBytes) || sliceBytes < 1) {
        throw new RangeError('sliceBytes must be a positive integer');
    }
    const total = Math.ceil(message.length / sliceBytes);
    const fragments: Fragment[] = [];
    for(let seq = 0; seq < total; seq++) {
        fragments.push({
            kind:    'fragment',
            id:      options.id,
            mcpUuid: options.mcpUuid,
            seq,
            total,
            bytes:   message.length,
            data:    encodeBase64(message.subarray(seq * sliceBytes, (seq + 1) * sliceBytes)),
        });
    }
    return fragments;
}

// ─── Envelope helpers ────────────────────────────────────────────────────────

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** The exact UTF-8 JSON bytes of an envelope, as sent on the wire. */
export function encodeEnvelopeBytes(env: Envelope): Uint8Array {
    return utf8Encoder.encode(JSON.stringify(env));
}

/**
 * Decode a reassembled message into an envelope.
 *
 * @throws {@link EnvelopeParseError} on invalid UTF-8, invalid JSON, or an
 * invalid envelope.
 */
export function decodeEnvelopeBytes(bytes: Uint8Array): Envelope {
    let raw: unknown;
    try {
        raw = JSON.parse(utf8Decoder.decode(bytes));
    } catch (err) {
        throw new EnvelopeParseError(
            'Reassembled message is not UTF-8 JSON',
            { reason: err instanceof Error ? err.name : 'unknown' }
        );
    }
    return parseEnvelope(raw);
}

/**
 * The routing key the appex uses for an envelope's fragments: the session
 * for a request, a response or a directed hello; {@link UNDIRECTED_MCP_UUID}
 * for the startup hello and heartbeats (broadcast to every session).
 */
export function envelopeRouteUuid(env: Envelope): string {
    switch(env.kind) {
        case 'tool_request':
        case 'tool_response': {
            return env.mcpUuid;
        }
        case 'hello': {
            return env.mcpUuid ?? UNDIRECTED_MCP_UUID;
        }
        case 'heartbeat': {
            return UNDIRECTED_MCP_UUID;
        }
    }
}

// ─── Reassembler ─────────────────────────────────────────────────────────────

/** Why a fragment was refused. Never carries payload content. */
export type FragmentRejectReason
    = | 'malformed'
      | 'over_ceiling'
      | 'impossible_total'
      | 'seq_out_of_range'
      | 'oversize_data'
      | 'invalid_base64'
      | 'inconsistent_set'
      | 'conflicting_duplicate'
      | 'size_mismatch'
      | 'too_many_incomplete'
      | 'over_budget';

export type FragmentOutcome
    = | { status: 'pending', id: string, mcpUuid: string }
      | { status: 'duplicate', id: string, mcpUuid: string }
      | { status: 'complete', id: string, mcpUuid: string, bytes: Uint8Array }
      | { status: 'rejected', reason: FragmentRejectReason, id?: string, mcpUuid?: string };

export interface ReassemblerOptions {
    /** Accepted `mcpUuid` values. Defaults to `'routed'`. */
    channel?:           FragmentChannel
    /** Clock in milliseconds. Defaults to `Date.now`. */
    now?:               () => number
    timeoutMs?:         number
    maxIncompleteSets?: number
    ceiling?:           number
    maxDataBytes?:      number
    maxPendingBytes?:   number
    completedMemoryMs?: number
    maxCompleted?:      number
}

interface FragmentSet {
    total:    number
    bytes:    number
    slices:   Map<number, Uint8Array>
    received: number
    lastSeen: number
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * Puts fragments back into messages. Pure apart from the injected clock:
 * the owner feeds it fragments with {@link accept}, and calls {@link expire}
 * from its own timer and {@link discardSession} / {@link clear} when a
 * session or the connection stops. Fragments may arrive in any order and
 * interleaved across messages.
 */
export class FragmentReassembler {
    private readonly sets = new Map<string, FragmentSet>();

    /** Sum of the declared `bytes` of every incomplete message held. */
    private pendingBytes = 0;

    /** Completed keys → completion time, in completion order (oldest first). */
    private readonly completed = new Map<string, number>();

    private readonly channel: FragmentChannel;

    private readonly now: () => number;

    private readonly timeoutMs: number;

    private readonly maxIncompleteSets: number;

    private readonly ceiling: number;

    private readonly maxDataBytes: number;

    private readonly maxPendingBytes: number;

    private readonly completedMemoryMs: number;

    private readonly maxCompleted: number;

    public constructor(options: ReassemblerOptions = {}) {
        this.channel = options.channel ?? 'routed';
        this.now = options.now ?? ((): number => Date.now());
        this.timeoutMs = options.timeoutMs ?? FRAGMENT_REASSEMBLY_TIMEOUT_MS;
        this.maxIncompleteSets = options.maxIncompleteSets ?? FRAGMENT_MAX_INCOMPLETE_SETS;
        this.ceiling = options.ceiling ?? FRAGMENT_MESSAGE_CEILING_BYTES;
        this.maxDataBytes = options.maxDataBytes ?? FRAGMENT_MAX_DATA_BYTES;
        this.maxPendingBytes = options.maxPendingBytes ?? FRAGMENT_MAX_PENDING_BYTES;
        this.completedMemoryMs = options.completedMemoryMs ?? FRAGMENT_COMPLETED_MEMORY_MS;
        this.maxCompleted = options.maxCompleted ?? FRAGMENT_MAX_COMPLETED_IDS;
    }

    /** Number of incomplete messages held. */
    public get pendingCount(): number {
        return this.sets.size;
    }

    /**
     * Take one fragment (unvalidated input). Any inconsistency rejects the
     * fragment AND discards everything held for its message. A fragment of a
     * message completed within the completed-memory window is an ignored
     * duplicate.
     */
    public accept(raw: unknown): FragmentOutcome {
        this.expire();
        const parsed = zodFragment.safeParse(raw);
        if(!parsed.success || !this.acceptsMcpUuid(parsed.data.mcpUuid)) {
            return { status: 'rejected', reason: 'malformed' };
        }
        const fragment = parsed.data;
        const key = FragmentReassembler.key(fragment.mcpUuid, fragment.id);
        if(this.completed.has(key)) {
            return { status: 'duplicate', id: fragment.id, mcpUuid: fragment.mcpUuid };
        }
        const refusal = this.checkHeader(fragment);
        if(refusal !== undefined) {
            return this.reject(key, fragment, refusal);
        }
        const slice = decodeBase64(fragment.data);
        if(slice === undefined) {
            return this.reject(key, fragment, 'invalid_base64');
        }
        if(slice.length > this.maxDataBytes) {
            return this.reject(key, fragment, 'oversize_data');
        }
        return this.store(key, fragment, slice);
    }

    /**
     * Drop incomplete messages idle for at least the timeout, and forget
     * completed keys older than the completed-memory window. Returns how many
     * incomplete messages were dropped.
     */
    public expire(): number {
        const current = this.now();
        this.forgetCompleted(current - this.completedMemoryMs);
        const cutoff = current - this.timeoutMs;
        let dropped = 0;
        for(const [key, set] of this.sets) {
            if(set.lastSeen <= cutoff) {
                this.removeSet(key);
                dropped++;
            }
        }
        return dropped;
    }

    /** Drop every incomplete message for one session. Returns how many. */
    public discardSession(mcpUuid: string): number {
        let dropped = 0;
        const prefix = `${mcpUuid}\u0000`;
        for(const key of this.sets.keys()) {
            if(key.startsWith(prefix)) {
                this.removeSet(key);
                dropped++;
            }
        }
        return dropped;
    }

    /** Drop everything held (incomplete messages and completed keys). */
    public clear(): void {
        this.sets.clear();
        this.pendingBytes = 0;
        this.completed.clear();
    }

    private static key(mcpUuid: string, id: string): string {
        return `${mcpUuid}\u0000${id}`;
    }

    private acceptsMcpUuid(mcpUuid: string): boolean {
        return this.channel === 'local'
            ? mcpUuid === LOCAL_CHANNEL_MCP_UUID
            : mcpUuid !== LOCAL_CHANNEL_MCP_UUID;
    }

    private removeSet(key: string): void {
        const set = this.sets.get(key);
        if(set !== undefined) {
            this.sets.delete(key);
            this.pendingBytes -= set.bytes;
        }
    }

    private rememberCompleted(key: string): void {
        this.completed.set(key, this.now());
        for(const oldest of this.completed.keys()) {
            if(this.completed.size <= this.maxCompleted) {
                break;
            }
            this.completed.delete(oldest);
        }
    }

    private forgetCompleted(cutoff: number): void {
        for(const [key, at] of this.completed) {
            if(at > cutoff) {
                break;
            }
            this.completed.delete(key);
        }
    }

    /** Header checks that need no decoding. */
    private checkHeader(fragment: Fragment): FragmentRejectReason | undefined {
        if(fragment.bytes > this.ceiling) {
            return 'over_ceiling';
        }
        // More fragments than bytes, or too few to carry `bytes` at the
        // receiver's per-fragment maximum: no honest sender produces either.
        if(fragment.total > fragment.bytes || fragment.total < Math.ceil(fragment.bytes / this.maxDataBytes)) {
            return 'impossible_total';
        }
        if(fragment.seq >= fragment.total) {
            return 'seq_out_of_range';
        }
        if(fragment.data.length > maxBase64Length(this.maxDataBytes)) {
            return 'oversize_data';
        }
        return undefined;
    }

    private reject(key: string, fragment: Fragment, reason: FragmentRejectReason): FragmentOutcome {
        this.removeSet(key);
        return { status: 'rejected', reason, id: fragment.id, mcpUuid: fragment.mcpUuid };
    }

    /** Why a NEW multi-fragment message cannot be held, if it cannot. */
    private newSetRefusal(fragment: Fragment): FragmentRejectReason | undefined {
        if(fragment.total === 1) {
            return undefined;
        }
        if(this.sets.size >= this.maxIncompleteSets) {
            return 'too_many_incomplete';
        }
        return this.pendingBytes + fragment.bytes > this.maxPendingBytes ? 'over_budget' : undefined;
    }

    private store(key: string, fragment: Fragment, slice: Uint8Array): FragmentOutcome {
        const { id, mcpUuid } = fragment;
        let set = this.sets.get(key);
        if(set === undefined) {
            const refusal = this.newSetRefusal(fragment);
            if(refusal !== undefined) {
                return { status: 'rejected', reason: refusal, id, mcpUuid };
            }
            set = { total: fragment.total, bytes: fragment.bytes, slices: new Map(), received: 0, lastSeen: this.now() };
        } else if(set.total !== fragment.total || set.bytes !== fragment.bytes) {
            return this.reject(key, fragment, 'inconsistent_set');
        }
        const existing = set.slices.get(fragment.seq);
        if(existing !== undefined) {
            return sameBytes(existing, slice)
                ? { status: 'duplicate', id, mcpUuid }
                : this.reject(key, fragment, 'conflicting_duplicate');
        }
        set.slices.set(fragment.seq, slice);
        set.received += slice.length;
        set.lastSeen = this.now();
        if(set.received > set.bytes) {
            return this.reject(key, fragment, 'size_mismatch');
        }
        if(set.slices.size < set.total) {
            if(!this.sets.has(key)) {
                this.sets.set(key, set);
                this.pendingBytes += set.bytes;
            }
            return { status: 'pending', id, mcpUuid };
        }
        this.removeSet(key);
        if(set.received !== set.bytes) {
            return { status: 'rejected', reason: 'size_mismatch', id, mcpUuid };
        }
        this.rememberCompleted(key);
        return { status: 'complete', id, mcpUuid, bytes: FragmentReassembler.concat(set) };
    }

    private static concat(set: FragmentSet): Uint8Array {
        const out = new Uint8Array(set.bytes);
        let offset = 0;
        for(let seq = 0; seq < set.total; seq++) {
            const slice = set.slices.get(seq);
            if(slice !== undefined) {
                out.set(slice, offset);
                offset += slice.length;
            }
        }
        return out;
    }
}
