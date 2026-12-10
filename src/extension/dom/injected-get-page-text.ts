/**
 * Page-world injected function for `get_page_text`.
 *
 * Returns the page's user-visible body text, capped at `maxChars` UTF-8 bytes.
 *
 * **Source: `document.body.innerText`** (L-03 fix). The earlier TreeWalker
 * implementation visited every text node — including `<script>`, `<style>`,
 * `<noscript>`, hidden chrome, collapsed menus, and `display:none` subtrees —
 * which surfaced as "bleed-through" on every real-world site:
 *
 *  - Wikipedia / MDN: navigation chrome and CSS-hidden mobile menus appeared
 *    in the output even though they're not visible to a sighted user.
 *  - civitai (and any Next.js SSR site): the `__NEXT_DATA__` JSON blob lived
 *    in a `<script>` tag and was emitted verbatim. **This is a real privacy
 *    leak (L-04)**: civitai's SSR payload contained the signed-in user's
 *    email address. Pages frequently embed PII, auth tokens, internal IDs,
 *    and feature flags in SSR JSON; surfacing those in `get_page_text` would
 *    hand them to any model with read-access to the page.
 *  - Google Docs / canvas-rendered editors: layout-hidden fallback text and
 *    accessibility shadow content appeared even when the user only saw the
 *    canvas.
 *
 * `body.innerText` solves all of these in one swap: WebKit/Blink's layout
 * engine already computes what's visible to the user (CSS `visibility`,
 * `display:none`, ancestor collapse, and the script/style/template filter)
 * and returns it as a single layout-cached string. We then truncate the
 * string at the UTF-8 byte budget.
 *
 * The previous TreeWalker also incrementally bounded peak memory at
 * `maxChars + one text node` to avoid allocating a 100 MB string on huge
 * pages. `innerText` does materialize one string for the whole body, but
 * browsers cap rendered text far below pathological DOM size (offscreen and
 * hidden content is skipped), and the budget at the handler boundary
 * (`GET_PAGE_TEXT_MAX` = 100 000 bytes) further bounds what we ship back.
 * Net peak memory is comparable; the privacy / correctness win is decisive.
 *
 * **UTF-8 truncation.** Re-uses the page-world copy of `findCleanCutPoint`
 * (`utf8CleanCut` below) so the cut never lands mid-codepoint. Output is
 * guaranteed to never contain U+FFFD from a half-decoded codepoint.
 *
 * **Non-HTML documents.** XML, plain SVG, and similar non-HTML documents
 * may have a `null` body; guard up front and return an empty result.
 *
 * **What we deliberately don't do:** we don't surface iframe / Shadow DOM
 * text. `innerText` of a host element returns its light-DOM text only; we
 * stop there. Cross-origin iframes are inaccessible from the page world
 * (same-origin policy); same-origin iframes / open shadow roots could be
 * surfaced explicitly via dedicated tools (`read_page` already crosses open
 * shadow roots per M-04). Keeping `get_page_text` strictly to the host
 * document's visible body keeps its semantics tight and predictable.
 */

export interface InjectedGetPageTextArgs {
    maxChars:      number
    /**
     * UTF-8 byte cap for the full text returned alongside a truncated result
     * (the full-output side channel). Absent → no full text is returned.
     */
    fullMaxBytes?: number
}

export interface InjectedGetPageTextResult {
    text:      string
    url:       string
    title:     string
    truncated: boolean
    /**
     * Present only when `truncated` is true and `args.fullMaxBytes` was set:
     * the text cut at `fullMaxBytes` instead of `maxChars`. `truncated` here
     * says whether even that cap was hit.
     */
    full?:     { text: string, truncated: boolean }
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
// jscpd:ignore-start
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
// jscpd:ignore-end

export function getPageTextInjected(args: InjectedGetPageTextArgs): InjectedGetPageTextResult {
    // Page-world self-contained copy of `findCleanCutPoint`. Named
    // `utf8CleanCut` (not `findCleanCutPoint`) to avoid the `no-shadow` rule;
    // the body is intentionally identical to the module-level export so the
    // parity test in `tests/unit/shims/find-clean-cut-point-parity.test.ts`
    // enforces algorithmic parity between the two copies.
    // The function MUST live inside the function body so `.toString()` captures
    // it when `executeScript` serializes the function for page-world evaluation.
    // jscpd:ignore-start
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
    // jscpd:ignore-end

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
    // the static narrowing — `body.innerText` would otherwise throw on
    // non-HTML documents.
    // boundary cast: lib.dom.d.ts overstates the non-nullness of Document.body for non-HTML documents (XML, plain SVG); we route through unknown so the runtime null check survives the static narrowing.
    const body = (doc as unknown as { body: (HTMLElement & { innerText?: string }) | null }).body;
    if(body === null) {
        return {
            text:      '',
            url:       doc.URL,
            title:     doc.title,
            truncated: false,
        };
    }

    // `body.innerText` (L-03/L-04 fix). The layout engine returns only what's
    // visible to a sighted user — script/style/noscript/template content is
    // filtered, hidden subtrees collapse, and SSR JSON blobs (`__NEXT_DATA__`,
    // Apollo cache, Redux dehydrated state) never appear because they live in
    // `<script>` tags. This closes the L-04 PII leak — civitai's signed-in
    // user email was leaking through the previous TreeWalker because the
    // walker happily descended into `<script type="application/json">`.
    //
    // Pages that override `Object.defineProperty(HTMLElement.prototype,
    // 'innerText', …)` could in theory poison the read; that's the same
    // attack surface as anything else we read off the page DOM (the page
    // already controls its own content). We accept it.
    //
    // eslint-disable-next-line unicorn/prefer-dom-node-text-content, @typescript-eslint/no-unnecessary-condition -- unicorn: intentional, innerText is layout-aware (PII filter L-03/L-04); no-unnecessary-condition: defensive guard, innerText can be absent in page-world contexts despite DOM types
    const raw = body.innerText ?? '';

    // Truncate at the UTF-8 byte budget using the same clean-cut helper as
    // the network capture path. The encode is one allocation; we don't try
    // to stream because `innerText` already materialized the visible text as
    // a JS string — there's no benefit to encoding lazily.
    const encoded = encoder.encode(raw);
    if(encoded.length <= maxBytes) {
        return {
            text:      raw,
            url:       doc.URL,
            title:     doc.title,
            truncated: false,
        };
    }
    // Over budget — clean-cut at the maxBytes boundary.
    const cut = utf8CleanCut(encoded, maxBytes);
    const truncated = encoded.subarray(0, cut);
    const text = decoder.decode(truncated);
    const out: InjectedGetPageTextResult = {
        text,
        url:       doc.URL,
        title:     doc.title,
        truncated: true,
    };
    // Full-output side channel: the same text with the larger cap. The cut
    // reuses the clean-cut helper so the full text never ends mid-codepoint.
    if(args.fullMaxBytes !== undefined) {
        const fullMax = Math.max(0, Math.floor(args.fullMaxBytes));
        out.full = encoded.length <= fullMax
            ? { text: raw, truncated: false }
            : { text: decoder.decode(encoded.subarray(0, utf8CleanCut(encoded, fullMax))), truncated: true };
    }
    return out;
}
