/**
 * The tag names whose content is never page text, shared by the `find` and
 * `read_page` walkers (`injected-find.ts`, `injected-read-page.ts`; the
 * inline-injected-helpers transform pastes this helper into each).
 */

/**
 * True for `<script>`, `<style>`, `<noscript>` and `<template>` (L-FA / M-BB
 * fix): these never appear as accessibility-tree nodes or `find` candidates,
 * and their descendant text is never aggregated into an ancestor's text.
 * `Element.textContent` would include it — the source of inline scripts and
 * style sheets, or bootstrap JSON in `<script type="application/json">` that
 * can carry account state.
 */
export function isNonContentTag(tagName: string): boolean {
    return tagName === 'SCRIPT' || tagName === 'STYLE' || tagName === 'NOSCRIPT' || tagName === 'TEMPLATE';
}
