#!/usr/bin/env bash
# Smoke test for the toolbar-button deep-link fix.
#
# Regression test for the case where clicking the Safari toolbar button while
# an MCP-server-mode process is already running should surface the connector
# UI window. The prior bug: a plain `open claude-safari-connector://status`
# routed to the running MCP-server process, which had no AppKit event loop
# and silently dropped the Apple Event (AEEvent error -600).
#
# ## What this test actually asserts (and what it cannot)
#
# The binary is built into $TMPDIR (Debug, CODE_SIGNING_ALLOWED=NO), which
# Spotlight excludes from indexing (/private/var/folders/ is not indexed).
# Because LaunchServices resolves URL-scheme handlers via the Spotlight index,
# `lsregister -f <TMPDIR-path>` cannot force-register a TMPDIR bundle as the
# handler — LS ignores it. (See app/scripts/clean-registrations.sh for the
# full explanation.) The `open claude-safari-connector://status` command
# therefore routes to whichever binary LaunchServices has *already* registered
# — typically the /Applications copy if one is installed, or nothing otherwise.
#
# As a result this script makes two distinct categories of assertions:
#
#   CATEGORY A — tested against the *launched* $TMPDIR binary (MCP_PID):
#     - Binary starts and stays alive (AppKit event loop is running, didn't crash).
#     - Binary exits cleanly after stdin EOF.
#     These exercise the threading fix (NSApp.run() on main + reader on background
#     thread) directly, regardless of which binary `open` routed to.
#
#   CATEGORY B — tested against *whatever* binary LaunchServices routes to:
#     - `open claude-safari-connector://status` exits 0 (LS accepted the URL).
#     - Idempotent second `open` also exits 0.
#     These are structural smoke (no crash, no AE error -600 from the handler).
#
#   CATEGORY C — requires manual visual inspection:
#     - A "Claude Safari Connector" window appeared after the first `open`.
#     This assertion requires Accessibility APIs and cannot be automated here.
#     If a /Applications build is registered, the window should appear on that
#     copy. If no registered copy exists, `open` will report "no application
#     knows how to open" — which is also visible in the script output.
#
# For full end-to-end regression coverage of the $TMPDIR binary specifically,
# install it via app/scripts/build-and-install.sh (notarized Release build,
# registers with LS) and then re-run this script.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "${SCRIPT_DIR}/.."

BUILD_DIR="${TMPDIR%/}/claude-safari-build"
APP="${BUILD_DIR}/Build/Products/Debug/ClaudeSafariConnector.app"
APPEX="${APP}/Contents/PlugIns/Extension.appex"
BIN="$APP/Contents/MacOS/ClaudeSafariConnector"

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"

# ---------------------------------------------------------------------------
# EXIT trap: clean up the TMPDIR build artifact from LaunchServices and kill
# the background MCP process if it's still running.
# ---------------------------------------------------------------------------
MCP_PID=""
PIPE_WRITE_FD=""

cleanup() {
    # Kill the MCP process if still running.
    if [[ -n "${MCP_PID}" ]]; then
        kill "${MCP_PID}" 2>/dev/null || true
        wait "${MCP_PID}" 2>/dev/null || true
    fi
    # Close the write end of the pipe if still open.
    if [[ -n "${PIPE_WRITE_FD}" ]]; then
        eval "exec ${PIPE_WRITE_FD}>&-" 2>/dev/null || true
    fi
    echo "smoke-toolbar: cleaning LaunchServices entries for build artifact..." >&2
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
trap cleanup EXIT

# ---------------------------------------------------------------------------
# 1. Build (incremental) — mirrors smoke-mcp.sh.
# ---------------------------------------------------------------------------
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

echo "smoke-toolbar: binary at ${BIN}"

# ---------------------------------------------------------------------------
# 2. Open a pipe and start the binary in MCP mode with stdin held open.
#    Using a named pipe (mkfifo) gives us a fd we can close later.
# ---------------------------------------------------------------------------
FIFO="$(mktemp -t smoke-toolbar-fifo)"
rm -f "${FIFO}"
mkfifo "${FIFO}"

# Open the write end so the binary's stdin does not see EOF yet.
exec 9>"${FIFO}"
PIPE_WRITE_FD=9

# Launch binary with stdin from the read end of the fifo.
"${BIN}" <"${FIFO}" >/dev/null 2>/dev/null &
MCP_PID=$!
echo "smoke-toolbar: started MCP server (pid=${MCP_PID})"

# Give the process a moment to start and register its AppKit event loop.
sleep 1

# Verify the process is still running (sanity check before the open call).
if ! kill -0 "${MCP_PID}" 2>/dev/null; then
    echo "FAIL: MCP server process exited before the deep-link test" >&2
    exit 1
fi
echo "smoke-toolbar: process alive — OK"

# ---------------------------------------------------------------------------
# 3. Deliver the deep-link URL via a plain `open` (CATEGORY B assertion).
#    `open` exits 0 if LaunchServices accepted the URL; non-zero otherwise.
#    Note: LS routes this to whatever binary it has registered (see header),
#    NOT necessarily to MCP_PID. The exit-0 check is structural only.
# ---------------------------------------------------------------------------
echo "smoke-toolbar: sending claude-safari-connector://status ..."
if ! open "claude-safari-connector://status"; then
    echo "FAIL: open claude-safari-connector://status returned non-zero" >&2
    exit 1
fi
echo "smoke-toolbar: open (first) exited 0 — OK (CATEGORY B)"

# Give the event loop a moment to process the deep-link and show the window.
sleep 1

# *** MANUAL VISUAL CHECK (CATEGORY C) ***
echo ""
echo "  >>> VISUAL CHECK: Did a 'Claude Safari Connector' window appear? <<<"
echo "  >>> (Only if a /Applications copy is registered with LaunchServices)  <<<"
echo "  >>> If NOT when one IS installed, the deep-link routing fix regressed. <<<"
echo ""

# CATEGORY A: the *launched* $TMPDIR binary must still be alive — its AppKit
# event loop should have processed the Apple Event without crashing. This is
# the direct test of the threading fix (NSApp.run on main + reader on bg thread).
if ! kill -0 "${MCP_PID}" 2>/dev/null; then
    echo "FAIL: launched MCP server process (pid=${MCP_PID}) exited after first open" >&2
    echo "  (The AppKit event loop crashed or exited unexpectedly)" >&2
    exit 1
fi
echo "smoke-toolbar: launched binary still alive after open (CATEGORY A) — OK"

# ---------------------------------------------------------------------------
# 4. Idempotency: send the URL a second time (CATEGORY B).
#    `open` must exit 0; the launched binary must remain alive (CATEGORY A).
# ---------------------------------------------------------------------------
echo "smoke-toolbar: sending claude-safari-connector://status (idempotency check) ..."
if ! open "claude-safari-connector://status"; then
    echo "FAIL: second open returned non-zero" >&2
    exit 1
fi
echo "smoke-toolbar: open (second) exited 0 (CATEGORY B) — OK"

sleep 0.5

# CATEGORY A: still alive after second open.
if ! kill -0 "${MCP_PID}" 2>/dev/null; then
    echo "FAIL: launched binary exited after second open (expected to stay alive)" >&2
    exit 1
fi
echo "smoke-toolbar: launched binary still alive after second open (CATEGORY A) — OK"

# ---------------------------------------------------------------------------
# 5. Quit-veto + no-crash regression test (CATEGORY A).
#
# Tell the running connector process to quit via AppleScript (same path as
# Cmd-Q / Dock right-click / App-menu Quit). In MCP mode with a live session
# applicationShouldTerminate must veto the quit and instead close the window,
# leaving the process alive. If the isReleasedWhenClosed double-free bug is
# present the process crashes here instead — a new .ips file appears and
# MCP_PID is gone.
#
# We test against MCP_PID (the launched $TMPDIR binary) directly. pkill any
# other connector instances first so there is exactly one running and the
# pgrep check below is unambiguous.
# ---------------------------------------------------------------------------
echo "smoke-toolbar: killing any other connector instances for clean Quit test ..."
pkill -9 -x ClaudeSafariConnector 2>/dev/null || true
# Re-check MCP_PID is still our process (pkill above should not have hit it
# because we targeted by name and our process was launched with the same binary
# name; if it did, detect that now).
if ! kill -0 "${MCP_PID}" 2>/dev/null; then
    echo "FAIL: our MCP process (pid=${MCP_PID}) was accidentally killed by pkill" >&2
    exit 1
fi

# Snapshot crash-report count before the Quit attempt.
CRASH_DIR="${HOME}/Library/Logs/DiagnosticReports"
crash_count_before=$(find "${CRASH_DIR}" -name "ClaudeSafariConnector-*.ips" 2>/dev/null | wc -l | tr -d ' ')
echo "smoke-toolbar: crash reports before Quit: ${crash_count_before}"

echo "smoke-toolbar: sending Quit via AppleScript (applicationShouldTerminate veto check) ..."
osascript -e 'tell application id "com.rungie.claude-in-safari" to quit' 2>/dev/null || true

# Give the deferred window?.close() and run-loop drain time to complete.
sleep 3

# CATEGORY A assertion 1: process must still be alive (Quit was vetoed).
if ! kill -0 "${MCP_PID}" 2>/dev/null; then
    echo "FAIL: MCP process (pid=${MCP_PID}) died after Quit — veto did not work" >&2
    echo "  (Check for a new .ips in ${CRASH_DIR} — may be the isReleasedWhenClosed crash)" >&2
    exit 1
fi
echo "smoke-toolbar: process alive after Quit (veto worked) — OK"

# CATEGORY A assertion 2: no new crash report appeared.
crash_count_after=$(find "${CRASH_DIR}" -name "ClaudeSafariConnector-*.ips" 2>/dev/null | wc -l | tr -d ' ')
if [[ "${crash_count_after}" -gt "${crash_count_before}" ]]; then
    echo "FAIL: new crash report appeared after Quit (double-free / use-after-free bug)" >&2
    echo "  Before: ${crash_count_before}  After: ${crash_count_after}" >&2
    find "${CRASH_DIR}" -name "ClaudeSafariConnector-*.ips" -newer "${CRASH_DIR}" 2>/dev/null \
        | head -3 | while read -r f; do echo "  ${f}"; done
    exit 1
fi
echo "smoke-toolbar: no new crash report after Quit — OK"

# ---------------------------------------------------------------------------
# 6. Close stdin → process should exit cleanly.
# ---------------------------------------------------------------------------
echo "smoke-toolbar: closing stdin (sending EOF) ..."
exec 9>&-  # close the write end; the binary's read() returns 0 (EOF)
PIPE_WRITE_FD=""

# Wait up to 5 seconds for the process to exit.
for i in $(seq 1 10); do
    sleep 0.5
    if ! kill -0 "${MCP_PID}" 2>/dev/null; then
        break
    fi
done

if kill -0 "${MCP_PID}" 2>/dev/null; then
    echo "FAIL: MCP server process did not exit within 5 s after stdin EOF" >&2
    exit 1
fi
echo "smoke-toolbar: process exited after stdin EOF — OK"
MCP_PID=""  # already gone; don't double-kill in cleanup

rm -f "${FIFO}"

echo ""
echo "OK: toolbar deep-link smoke test passed (deterministic parts)."
echo "    Remember to verify the VISUAL CHECK above manually."
