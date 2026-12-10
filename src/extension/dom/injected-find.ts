/**
 * ISOLATED-world injected function for `find`.
 *
 * Walks visible text nodes and interactive elements, scoring each by:
 *   - exact match on innerText/aria-label/title/placeholder/alt → 100
 *   - prefix match                                                → 50
 *   - substring match                                             → 25
 *
 * Returns up to 20 best-scoring matches. Each match carries its element's
 * permanent ref (`ref_<N>`) from the ISOLATED-world registry
 * `globalThis.__csc_ref_registry__v3` (`installRefRegistry`; see
 * `src/shared/refs.ts`): an element already numbered by an earlier `find` /
 * `read_page` keeps its number, a new one gets the next number above both the
 * registry counter and the global high-water mark `args.hwm`, never above
 * `args.hwm + args.limit` (a match that would need one is left out and
 * counted in `unnumbered`). The registry
 * never mutates the DOM — no attributes are stamped on walked elements. With
 * no registry on the page the function returns `{ registryMissing: true }`
 * and does nothing else.
 *
 * Security note: `executeScript` is invoked with `world: 'ISOLATED'`, so the
 * registry lives in the extension content-script world's `globalThis` — NOT the
 * page's `window`. Page-world JS cannot pre-plant, tamper with, or enumerate it.
 * DOM walking works identically in ISOLATED world because both worlds share
 * the same live DOM tree — only the JS global scope is separate.
 */

import type { RefRegistryHost, RefRegistryMissing } from '../../shared';
import { isNonContentTag } from './non-content-tags';

/**
 * Maximum `find` query length in UTF-16 code units (review pass #12 fix #5).
 *
 * `find.query` is a natural-language description; the upstream connector
 * descriptions are typically a few words. 1024 chars is comfortably above
 * any realistic phrase ("organic mango product container with arrows")
 * yet small enough to bound the per-element string-comparison work
 * {@link findInjected} does (it scores every visible element against the
 * needle).
 *
 * One value for both checks: the handler rejects a longer query at the wire
 * boundary (`parseFindParams`), and {@link findInjected} re-checks it in the
 * page as defense in depth (review pass #14 fix #3) for callers that bypass
 * the handler.
 */
export const MAX_FIND_QUERY_LENGTH = 1024;

export interface InjectedFindArgs {
    query: string
    /** Most matches returned, and the call's reserve: no new number above `hwm + limit`. */
    limit: number
    /** The global ref high-water mark; new numbers start above it. */
    hwm:   number
}

interface InjectedFindMatch {
    /** The element's permanent ref, `ref_<N>`. */
    refId:      string
    tagName:    string
    text:       string
    role:       string
    attributes: Record<string, string>
    score:      number
}

export interface InjectedFindResult {
    matches:     InjectedFindMatch[]
    total:       number
    /**
     * Matches among the best `limit` left out of `matches` because they had
     * no number yet and a new one would have been above `hwm + limit`.
     * Absent on the early returns, which number nothing.
     */
    unnumbered?: number
    /** The registry's counter after this call (highest number it has issued). */
    counter:     number
}

export function findInjected(args: InjectedFindArgs): InjectedFindResult | RefRegistryMissing {
    // The page's ref registry (`installRefRegistry`). Without one, do
    // nothing: the handler installs it and calls again.
    const registry = (globalThis as RefRegistryHost).__csc_ref_registry__v3;
    if(registry === undefined) {
        return { registryMissing: true };
    }
    // Defense-in-depth query length cap: without it an unbounded `args.query`
    // would flow into `scoreString`, which runs once per visible element and
    // is linear in the query length. On a 10K-element page a 100 MB query is
    // multi-second wall time; the cap bounds peak per-element work to a few
    // microseconds.
    if(args.query.length > MAX_FIND_QUERY_LENGTH) {
        return { matches: [], total: 0, counter: registry.counter };
    }
    const interactiveTags = new Set([
        'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION',
        'LABEL', 'SUMMARY',
    ]);
    const doc = globalThis.document;
    const needle = args.query.toLowerCase().trim();
    if(needle === '') {
        return { matches: [], total: 0, counter: registry.counter };
    }

    /**
     * Concatenate descendant text node values while skipping the contents of
     * `<script>`, `<style>`, `<noscript>`, and `<template>` elements (L-FA / M-BB fix).
     *
     * `Element.textContent` includes ALL descendant text — including the source
     * code of any `<script>` or `<style>` child. That's why `match.text` on
     * chatgpt.com began with the page's `__oai_logHTML` bootstrap blob: the
     * candidate `<div>` had a script-child whose source contained the needle.
     * This helper walks the descendants explicitly and stops at any element
     * whose tagName is in the skip-set, so only visible text-node values reach
     * the scoring function.
     *
     * The candidate filter at the call site (`if(isNonContentTag(el.tagName))
     * continue;`) already prevents `<script>` / `<style>` elements from being
     * scored as candidates themselves; this helper closes the second leak —
     * an ancestor's text aggregation pulling in descendant script/style
     * source. (`read_page` applies the same skip set, with a bounded walk, in
     * `injected-read-page.ts`'s `collectText`.)
     */
    function textContentSkippingScripts(el: Element): string {
        const parts: string[] = [];
        function walkText(node: Node): void {
            if(node.nodeType === 3 /* Node.TEXT_NODE */) {
                parts.push(node.nodeValue ?? '');
                return;
            }
            if(node.nodeType !== 1 /* Node.ELEMENT_NODE */) {
                return;
            }
            if(isNonContentTag((node as Element).tagName)) {
                return;
            }
            for(const child of (node as Element).childNodes) {
                walkText(child);
            }
        }
        walkText(el);
        return parts.join('');
    }

    function scoreString(haystack: string): number {
        const h = haystack.toLowerCase().trim();
        if(h === '') {
            return 0;
        }
        if(h === needle) {
            return 100;
        }
        if(h.startsWith(needle)) {
            return 50;
        }
        if(h.includes(needle)) {
            return 25;
        }
        return 0;
    }

    function scoreElement(el: Element): { score: number, text: string } {
        const candidates: string[] = [];
        // Use the script/style-skipping helper so an ancestor's text doesn't
        // pull in inline `<script>` or `<style>` source from descendants
        // (L-FA / M-BB fix). The candidate-filter at the call site already
        // prevents `<script>` / `<style>` from being scored as candidates
        // themselves; this guards the aggregation path.
        const text = textContentSkippingScripts(el).trim();
        candidates.push(text);
        const aria = el.getAttribute('aria-label');
        if(aria !== null) {
            candidates.push(aria);
        }
        const title = el.getAttribute('title');
        if(title !== null) {
            candidates.push(title);
        }
        const placeholder = el.getAttribute('placeholder');
        if(placeholder !== null) {
            candidates.push(placeholder);
        }
        const alt = el.getAttribute('alt');
        if(alt !== null) {
            candidates.push(alt);
        }

        let best = 0;
        let bestText = '';
        for(const c of candidates) {
            const s = scoreString(c);
            if(s > best) {
                best = s;
                bestText = c;
            }
        }
        const displayText = bestText === '' ? text : bestText;
        // Use code-point-aware slicing (spread → slice → join) so that a
        // surrogate pair straddling position 100 is never split into a lone
        // surrogate. The spread iterator yields Unicode scalar values, not
        // UTF-16 code units, so emoji and supplementary CJK are handled safely.
        // eslint-disable-next-line @typescript-eslint/no-misused-spread -- deliberate code-point-aware iteration via string iterator; surrogate-pair safety requires Unicode scalar values, not UTF-16 code units
        const codePoints = [...displayText];
        return { score: best, text: codePoints.length > 100 ? `${codePoints.slice(0, 100).join('')}…` : displayText };
    }

    const all = doc.body.querySelectorAll('*');

    function collectAttrs(el: Element): Record<string, string> {
        const out: Record<string, string> = {};
        for(const key of ['id', 'name', 'type', 'href', 'placeholder', 'aria-label']) {
            const v = el.getAttribute(key);
            if(v !== null && v !== '') {
                out[key] = v;
            }
        }
        return out;
    }

    /**
     * Scored candidate buffer: holds everything we'd consider returning,
     * but does NOT mutate the DOM. We materialize attributes / text up
     * front (cheap, read-only), then sort+slice, and only then register
     * survivors in the page-world WeakMap registry. The DOM is never
     * mutated — no attribute is ever set on any element.
     */
    interface ScoredCandidate {
        el:         Element
        tagName:    string
        text:       string
        role:       string
        attributes: Record<string, string>
        score:      number
    }
    const candidates: ScoredCandidate[] = [];

    for(const el of all) {
        if(isNonContentTag(el.tagName)) {
            continue;
        }
        const result = scoreElement(el);
        if(result.score === 0) {
            continue;
        }
        // Prefer interactive elements: bump their score slightly.
        const isInteractive = interactiveTags.has(el.tagName) || el.getAttribute('role') !== null;
        const score = isInteractive ? result.score + 5 : result.score;
        candidates.push({
            el,
            // tagName is emitted verbatim (DOM `el.tagName` is already
            // UPPER-case for HTML elements) so the wire shape matches the
            // contract fixtures and a case-sensitive chrome-trained client.
            // `role` deliberately stays lower-case (the role fallback below).
            tagName:    el.tagName,
            text:       result.text,
            role:       el.getAttribute('role') ?? el.tagName.toLowerCase(),
            attributes: collectAttrs(el),
            score,
        });
    }

    candidates.sort((a, b) => b.score - a.score);
    const total = candidates.length;
    const survivors = candidates.slice(0, args.limit);
    // Number the survivors only. Pre-slice candidates are read-only — the DOM
    // is never mutated at any point. The reserve is absolute: no new number
    // above `hwm + limit`, even when the page's counter is already above
    // `hwm`. A survivor that would need one is left out (never returned
    // without a valid ref) and counted in `unnumbered`.
    const ceiling = args.hwm + args.limit;
    const matches: InjectedFindMatch[] = [];
    let unnumbered = 0;
    for(const c of survivors) {
        const n = registry.refNumberFor(c.el, args.hwm, ceiling);
        if(n === undefined) {
            unnumbered += 1;
            continue;
        }
        matches.push({
            refId:      `ref_${n.toString()}`,
            tagName:    c.tagName,
            text:       c.text,
            role:       c.role,
            attributes: c.attributes,
            score:      c.score,
        });
    }
    return { matches, total, unnumbered, counter: registry.counter };
}
