/**
 * Bun test preload (`bunfig.toml` `[test] preload`).
 *
 * Registers the inline-injected-helpers transform for the test runner, so
 * every `src/extension/**\/injected-*.ts` module a test imports is the same
 * transformed code the build ships: each injected function carries its own
 * copies of the helpers it uses, and loading one that still refers to
 * module scope fails (see `tools/inline-injected-helpers.ts`).
 */

import { plugin } from 'bun';
import { injectedHelpersPlugin } from '../tools/inline-injected-helpers';

await plugin(injectedHelpersPlugin());
