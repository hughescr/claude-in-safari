/**
 * Page-world entry for the shim layer.
 *
 * ## Why a separate entry?
 *
 * `chrome.scripting.executeScript({ world: "MAIN" })` exists in MV3 but
 * Safari's support is uneven across versions. The portable approach — and the
 * one we use — is to inject this bundle as a `<script textContent="...">`
 * appended to `document.documentElement`. The script then runs synchronously
 * in the page's main world, sees the page's `console.*`, `fetch`, and
 * `XMLHttpRequest`, and replaces them.
 *
 * ## Build pipeline (P7)
 *
 * P7's `build-extension.ts` bundles this entry point separately from the
 * content/background entries, producing `dist/page-world.js`. The content
 * script in `src/extension/shims/index.ts` reads that file at build time
 * (it's stamped into the bundle as a string literal) and injects it.
 *
 * ## Capture flow
 *
 * 1. Page calls `console.log(x)` (or `fetch(...)`).
 * 2. Override here serializes the call and calls `dispatchCaptured`.
 * 3. With no `chrome.runtime` in the page world, `dispatchCaptured` falls
 *    back to `window.postMessage(MARKER, ...)`.
 * 4. The content-script-world trampoline (installed by
 *    `src/extension/shims/index.ts`) listens for those marker payloads and
 *    forwards them to the background via `runtime.sendMessage`.
 *
 * Idempotent: every shim install path is guarded by a `Symbol.for` marker.
 */

import { installConsoleShim } from '../console';
import { installNetworkShim } from '../network';

installConsoleShim();
installNetworkShim();
