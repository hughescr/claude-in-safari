/**
 * Page-world injected function for `find`.
 *
 * Walks visible text nodes and interactive elements, scoring each by:
 *   - exact match on innerText/aria-label/title/placeholder/alt → 100
 *   - prefix match                                                → 50
 *   - substring match                                             → 25
 *
 * Returns up to 20 best-scoring matches. Each match carries a structural CSS
 * selector (`#id` or `:nth-child` path) that the caller maps into a stable
 * global `ref_id` via the background ref-map. The selector is computed without
 * mutating the DOM — no attributes are stamped on walked elements.
 */

export interface InjectedFindArgs {
    query: string
    limit: number
}

export interface InjectedFindMatch {
    /**
     * Structural CSS selector produced by `makeSelector` (e.g. `#my-id` or a
     * `:nth-child` path). Used by the handler to store in the ref-map; never
     * a `data-claude-ref` attribute selector — the DOM is never mutated.
     */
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

    /**
     * Build a structural CSS selector for `el` without mutating the DOM.
     *
     * Strategy (in priority order):
     *   1. If the element has a non-empty `id` attribute, return `#<escaped-id>`.
     *      IDs are the most stable and shortest selectors.
     *   2. Otherwise, walk up the ancestor chain from `el` to `doc.body`,
     *      recording `tagName:nth-child(N)` at each level (1-based, counting
     *      element siblings of any tag), then join with ` > ` to form a path.
     *      Capped at 15 ancestor levels to keep selectors compact.
     *
     * This selector is stored in the background ref-map and later passed back
     * into the page world as `args.rootSelector` for a re-rooted `read_page`
     * walk. `doc.querySelector(selector)` resolves it without any attribute
     * having been stamped on the element.
     *
     * No DOM mutation — no `setAttribute`, no `dataset` writes, no
     * `data-claude-ref` attributes. Page-side `MutationObserver`s watching
     * attribute changes (Heap, Mixpanel auto-track, analytics that
     * auto-instrument) are never triggered.
     */
    function makeSelector(el: Element): string {
        // Attempt 1: unique id attribute.
        const eid = el.getAttribute('id');
        if(eid !== null && eid !== '') {
            // CSS.escape is available in page world (WHATWG requirement, Safari 9.1+).
            return `#${CSS.escape(eid)}`;
        }
        // Attempt 2: :nth-child path up to body (max 15 levels).
        const parts: string[] = [];
        let cursor: Element | null = el;
        let depth = 0;
        const MAX_PATH_DEPTH = 15;
        // eslint-disable-next-line sonarjs/different-types-comparison -- doc.body is Element|null in lib.dom; cursor is Element|null; they share type and can compare equal
        while(cursor !== null && cursor !== doc.body && depth < MAX_PATH_DEPTH) {
            // parentElement typed as any in Bun's DOM stubs; use explicit
            // annotation so TypeScript can narrow to Element after the null
            // check below. At runtime in the page world, parentElement always
            // returns Element | null as per the WHATWG spec.
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- Bun stubs type parentElement as any
            const parent: Element | null = cursor.parentElement;
            if(parent === null) {
                break;
            }
            // Find 1-based index of `cursor` among its element siblings.
            // Access .children via the same Bun-stub workaround.
            let index = 1;
            // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- Bun stubs type parentElement (and its members) as any
            const kids: HTMLCollection = parent.children;
            for(const kid of kids) {
                if(kid === cursor) {
                    break;
                }
                index += 1;
            }
            parts.unshift(`${cursor.tagName.toLowerCase()}:nth-child(${index.toString()})`);
            cursor = parent;
            depth += 1;
        }
        if(parts.length === 0) {
            // Fallback: el is body itself or has no parent in the doc tree.
            return 'body';
        }
        return `body > ${parts.join(' > ')}`;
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
     * front (cheap, read-only), then sort+slice, and only then compute
     * structural selectors for survivors via `makeSelector`. The DOM is
     * never mutated — `makeSelector` builds a structural CSS path without
     * stamping any attributes.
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
    // Compute structural selectors only for survivors. Pre-slice candidates
    // are read-only — the DOM is never mutated at any point.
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
