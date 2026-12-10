/**
 * The inline result limit and the full-output side channel shared by
 * `read_page`, `get_page_text` and `javascript_tool`.
 *
 * ## Inline result limit
 *
 * Every tool reply carries at most {@link INLINE_RESULT_MAX_BYTES} UTF-8 bytes
 * of result JSON; a result over it is saved to a file by the app and the
 * reply carries only the file path and a note. The app enforces this for all
 * tools (`ToolDispatcher.maxInlineTextBytes` in
 * `app/ClaudeSafariConnector/ToolDispatcher.swift`, which this constant
 * mirrors). The extension uses it only to decide when to attach the
 * side channel below, so the file holds the right content, measuring the
 * result it will actually send ({@link exceedsInlineLimit}).
 * `tests/contract/inline-limits-parity.test.ts` checks that both constants
 * here equal their Swift copies.
 *
 * ## Side channel
 *
 * When a tool's inline result would be over the limit (`read_page` also when
 * its tree is over `max_chars`), its handler leaves the bulky field out and
 * attaches the complete output (up to {@link FULL_OUTPUT_MAX}) in the reserved
 * `_fullOutput` result field — for `read_page`, the tree with its refs. The
 * Swift dispatcher always strips that field before the result reaches the MCP
 * client, writes the content to a file in the app's sandbox Caches directory,
 * and adds `fullOutputPath` / `fullOutputBytes` / `fullOutputTruncated` /
 * `fullOutputNote` instead. See `docs/PROTOCOL.md` "Result data: inline result
 * limit".
 *
 * ## Size cap
 *
 * One plain constant, {@link FULL_OUTPUT_MAX} (5,000,000), whatever else is in
 * the response and however many results share a `browser_batch`:
 *
 * - `get_page_text`: the text is at most that many UTF-8 bytes, cut at a
 *   code-point boundary (the page-world function does the cut; see
 *   `src/extension/dom/injected-get-page-text.ts`).
 * - `javascript_tool`: likewise at most that many UTF-8 bytes, cut at a
 *   code-point boundary in the page world (`fullMaxBytes` in
 *   `src/extension/input/injected-javascript.ts`).
 * - `read_page`: the tree JSON is at most that many characters (JS string
 *   length), cut at node boundaries so it is still valid JSON
 *   (`serializeTreeWithinBudget` in `src/extension/dom/full-output.ts`).
 *
 * Content longer than the cap is cut and flagged `truncated`. The app
 * re-applies the cap, in the same units, to every side channel it saves
 * (`ToolDispatcher.fullOutputMax`).
 */

/**
 * The most UTF-8 bytes of result JSON one tool reply carries inline. Mirrors
 * the Swift constant `ToolDispatcher.maxInlineTextBytes`; the two must stay
 * equal.
 */
export const INLINE_RESULT_MAX_BYTES = 50_000;

/**
 * Hard cap shared by `read_page.max_chars` (upper bound), the `read_page`
 * walk, and the full-output side channel (UTF-8 bytes of `get_page_text` text
 * and `javascript_tool` values; characters of `read_page` JSON).
 */
export const FULL_OUTPUT_MAX = 5_000_000;

/** Reserved result field carrying the full output to the Swift side. */
export interface FullOutput {
    content:   string
    ext:       'json' | 'txt'
    /** True when the content itself had to be cut to fit {@link FULL_OUTPUT_MAX}. */
    truncated: boolean
}

/**
 * True when `result`'s JSON is over {@link INLINE_RESULT_MAX_BYTES} UTF-8
 * bytes: the app will not send it inline. A value with no JSON form (e.g.
 * `undefined`) is never over.
 */
export function exceedsInlineLimit(result: unknown): boolean {
    const json = JSON.stringify(result) as string | undefined;
    if(json === undefined) {
        return false;
    }
    // A UTF-16 code unit is at most 3 UTF-8 bytes, so short JSON cannot be over.
    if(json.length * 3 <= INLINE_RESULT_MAX_BYTES) {
        return false;
    }
    return new TextEncoder().encode(json).length > INLINE_RESULT_MAX_BYTES;
}
