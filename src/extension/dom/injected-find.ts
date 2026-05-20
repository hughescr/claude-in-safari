/**
 * Page-world injected function for `find`.
 *
 * Walks visible text nodes and interactive elements, scoring each by:
 *   - exact match on innerText/aria-label/title/placeholder/alt → 100
 *   - prefix match                                                → 50
 *   - substring match                                             → 25
 *
 * Returns up to 20 best-scoring matches. Each match carries a `data-claude-ref`
 * attribute that the caller maps into a stable global `ref_id` via the
 * background ref-map.
 */

export interface InjectedFindArgs {
    query:    string
    idPrefix: string
    limit:    number
}

export interface InjectedFindMatch {
    refId:      string
    selector:   string
    tagName:    string
    text:       string
    role:       string
    attributes: Record<string, string>
    score:      number
}

export interface InjectedFindResult {
    matches: InjectedFindMatch[]
    total:   number
}

export function findInjected(args: InjectedFindArgs): InjectedFindResult {
    /**
     * Defense-in-depth query length cap (review pass #14 fix #3).
     *
     * The handler at `src/extension/dom/handlers.ts` already caps `find.query`
     * at 1024 chars at the wire boundary (`MAX_FIND_QUERY_LENGTH`). This
     * page-world cap is a redundant safety net for callers that bypass the
     * handler — direct `executeScript({ func: findInjected })` invocations
     * from a future test, the dispatch layer, or any code path that wires up
     * a custom registry without going through `parseFindParams`. Without it
     * an unbounded `args.query` would flow into `scoreString` which runs
     * once per visible element and computes `.toLowerCase().trim()` (linear
     * in the query length) plus `.startsWith` / `.includes` checks (also
     * linear). On a 10K-element page a 100 MB query is multi-second wall
     * time; the cap bounds peak per-element work to a few microseconds.
     *
     * Mirrors the wire-boundary value (1024 chars) so the two limits stay in
     * lockstep — if a future change loosens the wire cap, we want the
     * page-world to follow, and vice versa. They're documented as twins so
     * a mismatch is an obvious bug.
     *
     * Kept inside the function body (not module scope) so the entire function
     * is self-contained under `.toString()` page-world serialization — same
     * fix class as `PAGE_WORLD_VALUE_ARRAY_CAP` in `injected-form-input.ts`
     * (commit 9fb8951) and `javascriptInjected` helpers (commit b1e44e0).
     */
    const PAGE_WORLD_QUERY_CAP = 1024;
    // Defense-in-depth: bail before any DOM walk if the query is past the
    // cap. Returning `{ matches: [], total: 0 }` keeps the page DOM
    // pristine (no `data-claude-ref` stamps) — every other reject-early
    // path in this function does the same.
    if(args.query.length > PAGE_WORLD_QUERY_CAP) {
        return { matches: [], total: 0 };
    }
    const interactiveTags = new Set([
        'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION',
        'LABEL', 'SUMMARY',
    ]);
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const doc = globalThis.document;
    const needle = args.query.toLowerCase().trim();
    if(needle === '') {
        return { matches: [], total: 0 };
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
        const text = (el.textContent ?? '').trim();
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
        const codePoints = [...displayText];
        return { score: best, text: codePoints.length > 100 ? `${codePoints.slice(0, 100).join('')}…` : displayText };
    }

    const all = doc.body.querySelectorAll('*');
    const counterRef = { value: 0 };

    /**
     * Stamp `data-claude-ref` on the element and return the resulting CSS
     * attribute selector. Mutates the page DOM, so callers MUST defer this
     * until after sort+slice — otherwise pre-slice elements would still
     * carry the attribute even though they're discarded from the result,
     * polluting the DOM (and giving observers an inflated signal of how
     * many elements the connector touched).
     */
    function makeSelector(el: Element): string {
        const refId = `${args.idPrefix}_${counterRef.value.toString()}`;
        counterRef.value += 1;
        if(el instanceof HTMLElement) {
            el.dataset.claudeRef = refId;
        } else {
            // eslint-disable-next-line unicorn/prefer-dom-node-dataset -- non-HTMLElements (e.g. SVGElement) lack .dataset on older Safari; setAttribute is the portable fallback
            el.setAttribute('data-claude-ref', refId);
        }
        return `[data-claude-ref="${refId}"]`;
    }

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
     * front (cheap, read-only), then sort+slice, and ONLY THEN stamp
     * `data-claude-ref` on the survivors via `makeSelector`. This keeps
     * the page DOM untouched for the elements we end up discarding.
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
        if(skipTags.has(el.tagName)) {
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
            tagName:    el.tagName.toLowerCase(),
            text:       result.text,
            role:       el.getAttribute('role') ?? el.tagName.toLowerCase(),
            attributes: collectAttrs(el),
            score,
        });
    }

    candidates.sort((a, b) => b.score - a.score);
    const total = candidates.length;
    const survivors = candidates.slice(0, args.limit);
    // Stamp `data-claude-ref` only on survivors. Pre-slice candidates are
    // read-only — we observed them but never wrote anything to their DOM.
    const matches: InjectedFindMatch[] = survivors.map((c) => {
        const selector = makeSelector(c.el);
        return {
            refId:      selector,
            selector,
            tagName:    c.tagName,
            text:       c.text,
            role:       c.role,
            attributes: c.attributes,
            score:      c.score,
        };
    });
    return { matches, total };
}
