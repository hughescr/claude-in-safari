#!/usr/bin/env bash
# Smoke test for the Swift MCP server.
#
# Builds the app (incrementally) and feeds a few JSON-RPC requests through
# its stdio. We assert:
#  - `initialize` returns serverInfo.name == "claude-in-safari".
#  - `tools/list` returns 15 tools.
#  - `ping` round-trips.
#
# Tools/call is intentionally NOT exercised here: it'd require a live Safari
# extension peer (P10) connected via the App-Group mailbox.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "${SCRIPT_DIR}/.."

# Build (incremental) if the app hasn't been built yet.
# Use ${TMPDIR} so the output lands outside project directories that macOS
# LaunchServices auto-indexes — a ./build path would register a phantom
# copy of the .appex alongside any /Applications install.
BUILD_DIR="${TMPDIR%/}/claude-safari-build"
APP="${BUILD_DIR}/Build/Products/Debug/MCP Connector.app"
APPEX="${APP}/Contents/PlugIns/Extension.appex"
BIN="$APP/Contents/MacOS/MCP Connector"

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"

# ---------------------------------------------------------------------------
# EXIT trap: clean up the TMPDIR build artifact from LaunchServices.
# Spotlight excludes /private/var/folders/ from indexing, so lsregister -u
# does not work there (returns -10814). The correct pattern is rm -rf + gc.
#
# We delete the .app bundle (which contains the binary) so that LS has no
# anchor for the stale registration; lsregister -gc then sweeps the record.
# The next run of this script will rebuild from the cached derived data
# (xcodebuild incremental build) — the build is fast because object files
# and the xcarchive under ${BUILD_DIR} survive the .app deletion.
# ---------------------------------------------------------------------------
cleanup_ls() {
    echo "smoke-mcp: cleaning LaunchServices entries for build artifact..." >&2
    if [[ -d "${APPEX}" ]]; then
        rm -rf "${APPEX}" 2>/dev/null || true
    fi
    if [[ -d "${APP}" ]]; then
        rm -rf "${APP}" 2>/dev/null || true
    fi
    if [[ -x "${LSREGISTER}" ]]; then
        "${LSREGISTER}" -gc 2>/dev/null || true
    fi
}
trap cleanup_ls EXIT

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

# Drive the hermetic single-session direct-stdio MCP path explicitly via
# --mcp-stdio. Without the flag a piped stdin now routes to runShim(), which
# needs a registered+running SMAppService worker (impossible for an unsigned
# ${TMPDIR} Debug build). --mcp-stdio serves one session over real stdin/stdout
# (no shim, no launchd) so these appex-free assertions stay hermetic + green.
OUTPUT=$(printf '%s\n' "$REQUESTS" | "$BIN" --mcp-stdio 2>/dev/null)

# Each line is a JSON-RPC response. Parse and assert.
INIT_NAME=$(printf '%s\n' "$OUTPUT" | jq -r 'select(.id==1) | .result.serverInfo.name')
TOOL_COUNT=$(printf '%s\n' "$OUTPUT" | jq -r 'select(.id==2) | .result.tools | length')
PING_RESULT=$(printf '%s\n' "$OUTPUT" | jq -c 'select(.id==3) | .result')

if [[ "$INIT_NAME" != "claude-in-safari" ]]; then
    echo "FAIL: initialize.serverInfo.name was '$INIT_NAME'" >&2
    exit 1
fi
if [[ "$TOOL_COUNT" != "15" ]]; then
    echo "FAIL: tools/list returned $TOOL_COUNT tools (expected 15)" >&2
    exit 1
fi
if [[ "$PING_RESULT" != "{}" ]]; then
    echo "FAIL: ping returned $PING_RESULT" >&2
    exit 1
fi

echo "OK: initialize, tools/list (15 tools), ping all pass."
