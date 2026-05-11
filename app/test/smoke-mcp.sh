#!/usr/bin/env bash
# Smoke test for the Swift MCP server.
#
# Builds the app (incrementally) and feeds a few JSON-RPC requests through
# its stdio. We assert:
#  - `initialize` returns serverInfo.name == "claude-in-safari".
#  - `tools/list` returns 20 tools.
#  - `ping` round-trips.
#
# Tools/call is intentionally NOT exercised here: it'd require a live Safari
# extension peer (P10) connected via the App-Group mailbox.

set -euo pipefail

cd "$(dirname "$0")/.."

# Build (incremental) if the app hasn't been built yet.
# Use ${TMPDIR} so the output lands outside project directories that macOS
# LaunchServices auto-indexes — a ./build path would register a phantom
# copy of the .appex alongside any /Applications install.
BUILD_DIR="${TMPDIR}/claude-safari-build"
APP="${BUILD_DIR}/Build/Products/Debug/ClaudeSafariConnector.app"
BIN="$APP/Contents/MacOS/ClaudeSafariConnector"
if [[ ! -x "$BIN" ]]; then
    mkdir -p "${BUILD_DIR}"
    xcodegen generate >/dev/null
    xcodebuild \
        -scheme ClaudeSafariConnector \
        -destination 'platform=macOS' \
        -configuration Debug \
        -derivedDataPath "${BUILD_DIR}" \
        CODE_SIGNING_ALLOWED=NO \
        build >/dev/null
fi

REQUESTS=$(cat <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"ping"}
EOF
)

OUTPUT=$(printf '%s\n' "$REQUESTS" | "$BIN" 2>/dev/null)

# Each line is a JSON-RPC response. Parse and assert.
INIT_NAME=$(printf '%s\n' "$OUTPUT" | jq -r 'select(.id==1) | .result.serverInfo.name')
TOOL_COUNT=$(printf '%s\n' "$OUTPUT" | jq -r 'select(.id==2) | .result.tools | length')
PING_RESULT=$(printf '%s\n' "$OUTPUT" | jq -c 'select(.id==3) | .result')

if [[ "$INIT_NAME" != "claude-in-safari" ]]; then
    echo "FAIL: initialize.serverInfo.name was '$INIT_NAME'" >&2
    exit 1
fi
if [[ "$TOOL_COUNT" != "20" ]]; then
    echo "FAIL: tools/list returned $TOOL_COUNT tools (expected 20)" >&2
    exit 1
fi
if [[ "$PING_RESULT" != "{}" ]]; then
    echo "FAIL: ping returned $PING_RESULT" >&2
    exit 1
fi

echo "OK: initialize, tools/list (20 tools), ping all pass."
