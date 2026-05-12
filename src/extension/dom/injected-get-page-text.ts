/**
 * Page-world injected function for `get_page_text`.
 *
 * Returns the page's body text, capped at `maxChars` UTF-8 bytes (review pass
 * #12 fix #2 — was UTF-16 code units before, which let pages with emoji or
 * 4-byte CJK content smuggle 2-4× the apparent budget through the cap).
 *
 * **Memory-bound walk.** The naive implementation reads
 * `doc.body.textContent`, which on a 100 MB DOM allocates a 100 MB string
 * before slicing — wasteful, and a vector for resource-exhaustion bugs in
 * the SW. Instead we walk text nodes via `TreeWalker(NodeFilter.SHOW_TEXT)`
 * and accumulate UTF-8 bytes incrementally, stopping as soon as the cap is
 * reached.
 *
 * Trade-off considered: `doc.body.innerText` is layout-aware (skips
 * `display:none` etc.) but is also forbidden by `unicorn/prefer-dom-node-
 * text-content`. The TreeWalker approach gives us the same "all text"
 * semantics as `textContent` while bounding peak memory at ~maxChars + one
 * text node — far smaller than the worst-case page size.
 *
 * **UTF-8 truncation.** We measure bytes via TextEncoder and walk back past
 * trailing UTF-8 continuation bytes (`10xxxxxx`, `0x80-0xBF`) when the cut
 * lands mid-character, mirroring `truncateToBytes` in `network.ts` and
 * `console.ts`. The walk-back algorithm preserves complete trailing
 * characters when the cut lands exactly on a codepoint boundary (review
 * pass #13 fix #1 — the previous unconditional lead-byte drop was lossy).
 * Output is guaranteed to never contain U+FFFD from a half-decoded
 * codepoint.
 *
 * **Non-HTML documents.** XML, plain SVG, and similar non-HTML documents
 * may have a `null` body. `TreeWalker(null, ...)` throws, so guard up front
 * and return an empty result rather than crashing the injected eval.
 */

export interface InjectedGetPageTextArgs {
    maxChars: number
}

export interface InjectedGetPageTextResult {
    text:      string
    url:       string
    title:     string
    truncated: boolean
}

/**
 * Find the largest valid UTF-8 prefix `<= cut` bytes of `buf` that ends on a
 * complete codepoint boundary. Mirrors `findCleanCutPoint` in
 * `src/extension/shims/network.ts`; duplicated here because the page-world
 * injected function must be self-contained (no imports). Walks back across
 * continuation bytes (`10xxxxxx`) only as needed to expose the preceding
 * lead byte; if the lead byte's full multi-byte sequence is intact, all of
 * it is kept. The naive "walk continuations then drop the lead byte"
 * pattern dropped a full character whenever the cut landed exactly on a
 * codepoint boundary.
 *
 * Exported solely so the parity test in
 * `tests/unit/shims/find-clean-cut-point-parity.test.ts` can run the same
 * fixture table against both this copy and the `network.ts` copy. The
 * `export` keyword has no runtime effect on the page-world injection path:
 * Bun.build inlines/strips module-level exports during bundling (see the
 * compiled `app/Extension/Resources/{content,page-world,background}.js`
 * outputs — `findCleanCutPoint` appears as a sibling top-level function
 * with no `export` decoration). The function is reachable inside
 * `getPageTextInjected` via lexical scope in the bundled output, which is
 * the only path that matters at runtime.
 */
export function findCleanCutPoint(buf: Uint8Array, cut: number): number {
    if(cut <= 0) {
        return 0;
    }
    const upperBound = Math.min(cut, buf.length);
    let i = upperBound;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 continuation-byte test
    while(i > 0 && (buf[i - 1]! & 0xC0) === 0x80) {
        i -= 1;
    }
    if(i === 0) {
        return 0;
    }
    const lead = buf[i - 1]!;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 ASCII test
    if((lead & 0x80) === 0) {
        return i;
    }
    let needed: number;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
    if((lead & 0xE0) === 0xC0) {
        needed = 1;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
    } else if((lead & 0xF0) === 0xE0) {
        needed = 2;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
    } else if((lead & 0xF8) === 0xF0) {
        needed = 3;
    } else {
        return i - 1;
    }
    const haveContinuations = upperBound - i;
    if(haveContinuations === needed) {
        return upperBound;
    }
    return i - 1;
}

export function getPageTextInjected(args: InjectedGetPageTextArgs): InjectedGetPageTextResult {
    // Page-world self-contained copy of `findCleanCutPoint`. Named
    // `utf8CleanCut` (not `findCleanCutPoint`) to avoid the `no-shadow` rule;
    // the body is intentionally identical to the module-level export so the
    // parity test in `tests/unit/shims/find-clean-cut-point-parity.test.ts`
    // enforces algorithmic parity between the two copies.
    // The function MUST live inside the function body so `.toString()` captures
    // it when `executeScript` serializes the function for page-world evaluation.
    // eslint-disable-next-line sonarjs/no-identical-functions -- intentional duplicate: page-world serialization requires the helper to be inside the function body; the module-level copy exists only for the parity test
    function utf8CleanCut(buf: Uint8Array, cut: number): number {
        if(cut <= 0) {
            return 0;
        }
        const upperBound = Math.min(cut, buf.length);
        let i = upperBound;
        // eslint-disable-next-line no-bitwise -- standard UTF-8 continuation-byte test
        while(i > 0 && (buf[i - 1]! & 0xC0) === 0x80) {
            i -= 1;
        }
        if(i === 0) {
            return 0;
        }
        const lead = buf[i - 1]!;
        // eslint-disable-next-line no-bitwise -- standard UTF-8 ASCII test
        if((lead & 0x80) === 0) {
            return i;
        }
        let needed: number;
        // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
        if((lead & 0xE0) === 0xC0) {
            needed = 1;
        // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
        } else if((lead & 0xF0) === 0xE0) {
            needed = 2;
        // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
        } else if((lead & 0xF8) === 0xF0) {
            needed = 3;
        } else {
            return i - 1;
        }
        const haveContinuations = upperBound - i;
        if(haveContinuations === needed) {
            return upperBound;
        }
        return i - 1;
    }

    const doc = globalThis.document;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8', { fatal: false });

    // The cap is in UTF-8 bytes (the protocol contract). `args.maxChars` is
    // the legacy parameter name; treat it as a byte budget. Defensive lower
    // bound at 0 so a hostile/buggy caller can't go negative.
    const maxBytes = Math.max(0, Math.floor(args.maxChars));

    // Non-HTML documents (XML, plain SVG, etc.) may have a null body even
    // though `lib.dom.d.ts` types `Document.body` as `HTMLElement`. We route
    // through `unknown` to widen the type so the runtime null check survives
    // the static narrowing — `TreeWalker(null, ...)` would otherwise throw on
    // non-HTML documents.
    // boundary cast: lib.dom.d.ts overstates the non-nullness of Document.body for non-HTML documents (XML, plain SVG); we route through unknown so the runtime null check survives the static narrowing.
    const body = (doc as unknown as { body: HTMLElement | null }).body;
    if(body === null) {
        return {
            text:      '',
            url:       doc.URL,
            title:     doc.title,
            truncated: false,
        };
    }

    // Walk text nodes via TreeWalker. Use SHOW_TEXT (= 4) to visit only
    // text nodes; we accumulate their `data` (the underlying string) as
    // UTF-8 bytes into a flat buffer. Bail as soon as the buffer reaches
    // the cap — peak memory is bounded by `maxBytes + one text node`.
    const SHOW_TEXT = 4;
    const walker = doc.createTreeWalker(body, SHOW_TEXT);

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let truncated = false;

    let node = walker.nextNode();
    while(node !== null && !truncated) {
        // `node.nodeValue` is the same as `data` on Text nodes; both are
        // strings. Empty/whitespace-only nodes still get encoded — the
        // protocol says "text content" not "non-empty text content".
        const text = node.nodeValue ?? '';
        if(text !== '') {
            const remaining = maxBytes - totalBytes;
            if(remaining <= 0) {
                // Budget already exhausted by previous nodes (or maxBytes==0
                // to begin with) and we still have non-empty text waiting:
                // we must surface the truncation.
                truncated = true;
                break;
            }
            // For very large individual text nodes (rare but possible for
            // <pre> with megabytes of text) we use a length-prefix trick
            // first: every UTF-16 code unit takes ≥ 1 UTF-8 byte, so
            // `text.length > remaining` means we'll definitely hit the cap
            // inside this node — slice the JS string first to bound the
            // encode allocation at ~3 × remaining. Track the slice via
            // `slicedThisNode` so we can flag truncation even when the
            // encoded prefix happens to land exactly at `remaining`
            // bytes (e.g. ASCII content where `text.length === bytes`).
            let encoded: Uint8Array;
            let slicedThisNode = false;
            if(text.length > remaining) {
                // Slice may cut mid-surrogate; the byte-level continuation
                // walk below handles the half-codepoint case.
                encoded = encoder.encode(text.slice(0, remaining));
                slicedThisNode = true;
            } else {
                encoded = encoder.encode(text);
            }
            if(encoded.length > remaining) {
                // Even the JS-sliced encoded buffer overflows (multi-byte
                // chars push us past the byte budget). Take only the
                // longest valid prefix that ends on a complete UTF-8
                // codepoint boundary — `utf8CleanCut` preserves a complete
                // trailing character when the cut lands exactly on a
                // boundary (the prior naive walk-then-drop-lead pattern
                // lost that character). `utf8CleanCut` is the page-world
                // copy of `findCleanCutPoint` (same algorithm, distinct
                // name to avoid no-shadow / no-identical-functions).
                const cut = utf8CleanCut(encoded, remaining);
                if(cut > 0) {
                    chunks.push(encoded.subarray(0, cut));
                    totalBytes += cut;
                }
                truncated = true;
                break;
            }
            chunks.push(encoded);
            totalBytes += encoded.length;
            // If we sliced the JS string above, the original text was
            // larger than `remaining` and we dropped the tail — that's a
            // truncation regardless of whether more text nodes follow.
            if(slicedThisNode) {
                truncated = true;
                break;
            }
            // If we filled exactly the cap, look ahead to see if there is
            // more text waiting; if so, that's a truncation.
            if(totalBytes >= maxBytes) {
                const next = walker.nextNode();
                if(next === null) {
                    break;
                }
                // Skip empty text nodes — they don't count toward content.
                let probe: { nodeValue: string | null } | null = next;
                while(probe !== null && (probe.nodeValue ?? '') === '') {
                    probe = walker.nextNode();
                }
                if(probe !== null) {
                    truncated = true;
                }
                break;
            }
        }
        node = walker.nextNode();
    }

    // Concat into one buffer and decode in a single pass.
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for(const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    const text = decoder.decode(merged);

    return {
        text,
        url:   doc.URL,
        title: doc.title,
        truncated,
    };
}
