/* eslint-disable no-console -- this is a CLI tool whose entire purpose is to print to stdout */
/**
 * Stub: re-source the upstream `mcp__claude-in-chrome__*` schemas.
 *
 * Re-snapshotting requires running inside a Claude Code session that has the
 * `mcp__claude-in-chrome__*` tools available. The orchestrator (Claude) uses
 * `ToolSearch select:mcp__claude-in-chrome__<name>` to fetch each schema and
 * writes the results into `tests/fixtures/tool-schemas.snapshot.json`.
 *
 * This script is a placeholder for a future automated re-sourcing flow.
 * Invoke via: `bun run snapshot:upstream`.
 */
console.log('snapshot-upstream-schemas: stub. See file header for re-sourcing instructions.');
console.log('Pinned snapshot lives at: tests/fixtures/tool-schemas.snapshot.json');
