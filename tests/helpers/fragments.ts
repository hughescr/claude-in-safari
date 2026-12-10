/**
 * Test helpers for the fragment layer. Tests that put envelopes on, or read
 * them off, a mocked wire go through these so they use the production
 * splitter and reassembler (`src/shared/fragment.ts`) instead of
 * re-implementing the split.
 */

import {
    encodeEnvelopeBytes,
    type Envelope,
    envelopeRouteUuid,
    type Fragment,
    FragmentReassembler,
    decodeEnvelopeBytes,
    PROTOCOL_VERSION,
    splitMessage,
    type ToolResponse
} from '@/shared';

let counter = 0;

/** The fragments the production splitter makes for `env`. */
export function fragmentsFor(env: Envelope, sliceBytes?: number): Fragment[] {
    counter += 1;
    return splitMessage(encodeEnvelopeBytes(env), {
        id:      `test-fragment-${counter.toString()}`,
        mcpUuid: envelopeRouteUuid(env),
        ...(sliceBytes === undefined ? {} : { sliceBytes }),
    });
}

/** `env` as the `{ name, userInfo }` messages `dispatchMessage` delivers (hop 1). */
export function dispatchMessagesFor(env: Envelope, sliceBytes?: number): { name: string, userInfo: Fragment }[] {
    return fragmentsFor(env, sliceBytes).map(fragment => ({ name: 'tool_request', userInfo: fragment }));
}

export function isFragment(value: unknown): value is Fragment {
    return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'fragment';
}

/** Reassemble every complete envelope found among posted messages (non-fragments are skipped). */
export function envelopesFrom(messages: readonly unknown[]): Envelope[] {
    const reassembler = new FragmentReassembler();
    const out: Envelope[] = [];
    for(const message of messages) {
        if(!isFragment(message)) {
            continue;
        }
        const outcome = reassembler.accept(message);
        if(outcome.status === 'complete') {
            out.push(decodeEnvelopeBytes(outcome.bytes));
        }
    }
    return out;
}

/** The appex's ack for one fragment: ok, or an error `tool_response`, with the fragment's `seq` echoed. */
export function ackFor(
    fragment: Fragment,
    error?: { code: 'browser_unavailable' | 'internal_error', message: string }
): ToolResponse & { seq: number } {
    const base = { v: PROTOCOL_VERSION, id: fragment.id, kind: 'tool_response', mcpUuid: fragment.mcpUuid, seq: fragment.seq } as const;
    return error === undefined ? { ...base, ok: true, result: null } : { ...base, ok: false, error };
}
