/**
 * Build-time seam for the page-world bootstrap. This tracked file is a fixed
 * stub and is NEVER rewritten by any build, test or lint command.
 *
 * `background/index.ts` passes `installPageWorldShim` as `func:` to
 * `chrome.scripting.executeScript({world: 'MAIN'})`. The runtime serialises
 * the function with `.toString()` and re-parses it in the tab's MAIN world,
 * which bypasses page CSP (see `./inject-page-world.ts`). For that to work,
 * the function body must contain the whole bundled `page-world.js` IIFE.
 *
 * `tools/build-extension.ts` produces that body-wrapping module under
 * `node_modules/.cache/csc-build/page-world-fn.ts` (untracked) and, while
 * bundling `background.js`, redirects the import of THIS module to it with a
 * `Bun.build` plugin. Keeping the generated text out of the tracked tree means
 * the bundler's output (which depends on the Bun version) can never dirty the
 * working tree, so `git describe --dirty` only reports real edits.
 *
 * Everything that does not go through that plugin (typecheck, lint, unit
 * tests) resolves to this stub. The stub throws if invoked so a build that
 * ever skips the redirect fails loudly instead of shipping a no-op shim; the
 * build also refuses to finish if {@link PAGE_WORLD_FN_STUB_SENTINEL} survives
 * in `background.js`.
 */

import { InvariantViolationError } from '../../errors';

/** Marker string the build asserts is absent from the shipped `background.js`. */
export const PAGE_WORLD_FN_STUB_SENTINEL = 'PAGE_WORLD_SHIM_STUB_NOT_REPLACED_BY_BUILD';

/**
 * Stub for the injected page-world bootstrap. Replaced at bundle time by the
 * generated module; never runs in a correctly built extension.
 */
export function installPageWorldShim(): void {
    throw new InvariantViolationError('background/page-world-fn.ts', PAGE_WORLD_FN_STUB_SENTINEL);
}
