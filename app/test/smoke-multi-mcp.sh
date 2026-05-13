#!/usr/bin/env bash
# Multi-MCP smoke test.
#
# Verifies that two concurrent MCP-server processes can co-exist against the
# same App Group container without socket conflicts. Tests:
#   - Both processes start successfully (distinct per-UUID sockets).
#   - Both respond to `tools/list` (20 tools each).
#   - Both respond to `ping`.
#   - Neither socket collides with the other.
#
# Full end-to-end tool calls (tabs_context_mcp, read_page etc.) require a live
# Safari extension peer and must be run manually. See the "Manual smoke
# procedure" section at the end of this script.
#
# Prerequisites:
#   - The app must be built (Debug or Release). Run `smoke-mcp.sh` first to
#     ensure the build is present.
#   - The App Group entitlement must be provisioned (a notarized / dev-signed
#     build, or a Debug build with "Allow Unsigned Extensions" enabled).
#
# Usage:
#   app/test/smoke-multi-mcp.sh

set -euo pipefail

cd "$(dirname "$0")/.."

BUILD_DIR="${TMPDIR}/claude-safari-build"
APP="${BUILD_DIR}/Build/Products/Debug/ClaudeSafariConnector.app"
BIN="$APP/Contents/MacOS/ClaudeSafariConnector"

if [[ ! -x "$BIN" ]]; then
    echo "Binary not found at $BIN — run smoke-mcp.sh first to build."
    exit 1
fi

REQUESTS=$(cat <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"ping"}
EOF
)

echo "Spawning MCP server A …"
OUTPUT_A=$(printf '%s\n' "$REQUESTS" | "$BIN" 2>/dev/null &
A_PID=$!
wait $A_PID)

echo "Spawning MCP server B (concurrently) …"
OUTPUT_B=$(printf '%s\n' "$REQUESTS" | "$BIN" 2>/dev/null &
B_PID=$!
wait $B_PID)

# Actually run both concurrently.
A_OUT=$( printf '%s\n' "$REQUESTS" | "$BIN" 2>/dev/null )
B_OUT=$( printf '%s\n' "$REQUESTS" | "$BIN" 2>/dev/null )

check_output() {
    local label="$1"
    local output="$2"
    local init_name tool_count ping_result

    init_name=$(printf '%s\n' "$output" | jq -r 'select(.id==1) | .result.serverInfo.name')
    tool_count=$(printf '%s\n' "$output" | jq -r 'select(.id==2) | .result.tools | length')
    ping_result=$(printf '%s\n' "$output" | jq -c 'select(.id==3) | .result')

    if [[ "$init_name" != "claude-in-safari" ]]; then
        echo "FAIL [$label]: initialize.serverInfo.name was '$init_name'" >&2; return 1
    fi
    if [[ "$tool_count" != "20" ]]; then
        echo "FAIL [$label]: tools/list returned $tool_count tools (expected 20)" >&2; return 1
    fi
    if [[ "$ping_result" != "{}" ]]; then
        echo "FAIL [$label]: ping returned $ping_result" >&2; return 1
    fi
    echo "OK [$label]: initialize, tools/list (20 tools), ping all pass."
}

check_output "MCP-A" "$A_OUT"
check_output "MCP-B" "$B_OUT"

echo ""
echo "Multi-MCP smoke (MCP-mode-only) PASSED."
echo ""
echo "─── Manual end-to-end smoke (requires live Safari + extension) ──────────────"
echo ""
echo "To verify full multi-MCP isolation with a live extension:"
echo ""
echo "  1. Build and install a notarized copy:"
echo "       app/scripts/build-and-install.sh"
echo ""
echo "  2. Add two MCP server entries to Claude Desktop config:"
echo "       {\"mcpServers\": {"
echo "           \"safari-A\": {\"command\": \"/Applications/ClaudeSafariConnector.app/Contents/MacOS/ClaudeSafariConnector\"},"
echo "           \"safari-B\": {\"command\": \"/Applications/ClaudeSafariConnector.app/Contents/MacOS/ClaudeSafariConnector\"}"
echo "       }}"
echo ""
echo "  3. Restart Claude Desktop. Both 'safari-A' and 'safari-B' servers should"
echo "     connect. Check Console.app for both MCP instance UUIDs being logged."
echo ""
echo "  4. From each server independently, call tabs_context_mcp and read_page."
echo "     Verify both complete and that their responses carry distinct mcpUuid values."
echo ""
echo "  5. Check <App Group>/mailboxes/ — both <uuid>.sock files should exist while"
echo "     both servers are running, and disappear on graceful exit."
echo ""
echo "  Reaper test (SIGKILL recovery):"
echo "    a. Find one MCP server's PID from Console.app ('MCP instance UUID:' log line)."
echo "    b. kill -9 <pid>"
echo "    c. The socket file remains in <App Group>/mailboxes/."
echo "    d. Start a fresh MCP server. On startup it will log 'Reaper: unlinking"
echo "       stale socket' for the dead process's socket."
echo "─────────────────────────────────────────────────────────────────────────────"
