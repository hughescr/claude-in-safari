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
 * (`FULL_OUTPUT_MAX` = 5 000 000 bytes) further bounds what we ship back.
 * Net peak memory is comparable; the privacy / correctness win is decisive.
 *
 * **UTF-8 truncation.** Uses `findCleanCutPoint` (`src/utils/utf8.ts`, the
 * same helper as the network capture path) so the cut never lands
 * mid-codepoint. Output is guaranteed to never contain U+FFFD from a
 * half-decoded codepoint.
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

import { findCleanCutPoint } from '../../utils';

export interface InjectedGetPageTextArgs {
    /** UTF-8 byte budget for `text` (the legacy name says chars). */
    maxChars: number
}

export interface InjectedGetPageTextResult {
    text:      string
    url:       string
    title:     string
    truncated: boolean
}

export function getPageTextInjected(args: InjectedGetPageTextArgs): InjectedGetPageTextResult {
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
    const cut = findCleanCutPoint(encoded, maxBytes);
    const truncated = encoded.subarray(0, cut);
    const text = decoder.decode(truncated);
    return {
        text,
        url:       doc.URL,
        title:     doc.title,
        truncated: true,
    };
}
