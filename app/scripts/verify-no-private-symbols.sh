#!/usr/bin/env bash
# verify-no-private-symbols.sh — App Store Guideline 2.5.1 gate.
#
# Empirically asserts that the built product contains NO known-private Apple
# symbol — most importantly the `responsibility_spawnattrs_setdisclaim`
# ("disclaim") symbol that got submission ea207308 (v2.2.2) rejected under
# 2.5.1 (see docs/TCC_RESPONSIBILITY.md §3). The compliant SMAppService-worker
# replacement carries no private symbol, but "removed all private symbols" is a
# WHOLE-BINARY property: a transitively-linked flagged symbol could still trip
# review even after the source delete. So we scan the *built* Mach-O binaries,
# not the source.
#
# Authoritative check: `nm -u` (undefined/imported symbols) on each binary.
# Belt-and-braces: `strings` (catches a symbol referenced only via dlsym/string)
# and `otool -L` (confirms only public frameworks are linked).
#
# Scans BOTH Mach-O binaries in the bundle:
#   - the main app binary  (Contents/MacOS/MCP Connector)         — shim+worker
#   - the embedded appex   (...Extension.appex/Contents/MacOS/Extension)
#
# Usage:
#   app/scripts/verify-no-private-symbols.sh [/path/to/MCP Connector.app]
#
# With no argument it defaults to the canonical install path. In CI / from
# build-and-install.sh, pass the freshly-exported .app explicitly.
#
# Exit status: 0 = clean; non-zero = a banned symbol was found (or the bundle /
# its binaries were not found).

set -euo pipefail

APP_PATH="${1:-/Applications/MCP Connector.app}"

if [[ ! -d "${APP_PATH}" ]]; then
    echo "error: .app not found at: ${APP_PATH}" >&2
    echo "usage: $0 [/path/to/MCP Connector.app]" >&2
    exit 2
fi

APP_BIN="${APP_PATH}/Contents/MacOS/MCP Connector"
APPEX_BIN="${APP_PATH}/Contents/PlugIns/Extension.appex/Contents/MacOS/Extension"

# ---------------------------------------------------------------------------
# Banned private symbols. `responsibility_spawnattrs_setdisclaim` is the one
# that caused the 2.5.1 rejection; the rest are other commonly-flagged private
# TCC/responsibility/quarantine symbols from the same family, included so a
# future regression that reaches for "another disclaim-like trick" is caught
# too. Matched as fixed strings (grep -F) against both `nm -u` and `strings`.
# ---------------------------------------------------------------------------
BANNED_SYMBOLS=(
    "responsibility_spawnattrs_setdisclaim"
    "responsibility_get_pid_responsible_for_pid"
    "responsibility_spawnattrs_get_disclaim"
    "_responsibility_spawnattrs_setdisclaim"
)

step() { echo; echo "==> $*"; }

# scan_binary <label> <path>
# Runs nm -u (authoritative) and strings (belt-and-braces) for each banned
# symbol. Sets FOUND=1 (global) on any hit. otool -L is informational.
#
# In a RELEASE build the app's Swift/ObjC code is statically linked into the
# main Mach-O, so scanning it is authoritative. In a DEBUG build the code lives
# in a sibling `<name>.debug.dylib` (the thin main binary just dlopens it), so
# we ALSO scan that dylib when present — harmless on Release (no such file),
# necessary on Debug for the scan to mean anything.
FOUND=0
scan_binary() {
    local label="$1" bin="$2"

    if [[ ! -f "${bin}" ]]; then
        echo "error: ${label} binary not found at: ${bin}" >&2
        exit 2
    fi

    local debug_dylib="${bin}.debug.dylib"
    if [[ -f "${debug_dylib}" ]]; then
        scan_one "${label} (debug dylib)" "${debug_dylib}"
    fi
    scan_one "${label}" "${bin}"
}

# scan_one <label> <path> — scan a single Mach-O for banned symbols.
scan_one() {
    local label="$1" bin="$2"

    step "Scanning ${label}: ${bin}"

    # Pre-compute the symbol tables once.
    local nm_out strings_out
    # `nm -u` lists undefined (imported) symbols — a privately-linked Apple
    # symbol shows up here. Tolerate nm's nonzero exit on fat/odd binaries.
    nm_out="$(nm -u "${bin}" 2>/dev/null || true)"
    strings_out="$(strings -a "${bin}" 2>/dev/null || true)"

    local sym hit_nm hit_strings
    for sym in "${BANNED_SYMBOLS[@]}"; do
        hit_nm="$(printf '%s\n' "${nm_out}" | grep -F "${sym}" || true)"
        hit_strings="$(printf '%s\n' "${strings_out}" | grep -F "${sym}" || true)"

        if [[ -n "${hit_nm}" ]]; then
            echo "FAIL: ${label} imports banned private symbol via nm -u: ${sym}" >&2
            printf '       %s\n' ${hit_nm} >&2
            FOUND=1
        elif [[ -n "${hit_strings}" ]]; then
            # nm clean but the literal string is present — could be a benign
            # string (e.g. this very script's name embedded in a log line) OR a
            # dlsym() lookup. We FAIL conservatively: a dlsym of a private
            # symbol is exactly the kind of thing review flags, and there is no
            # legitimate reason for this string to appear in a shipping binary.
            echo "FAIL: ${label} contains banned private symbol string (possible dlsym): ${sym}" >&2
            printf '       %s\n' ${hit_strings} >&2
            FOUND=1
        else
            echo "  ok: ${sym} absent (nm -u + strings)"
        fi
    done

    # Informational: linked libraries. We do not hard-fail here (a private
    # *framework* link is rarer and harder to enumerate exhaustively), but we
    # print it so a reviewer of the CI log can eyeball it.
    echo "  linked libraries (otool -L):"
    otool -L "${bin}" 2>/dev/null | tail -n +2 | sed 's/^/    /' || true
}

scan_binary "app" "${APP_BIN}"
scan_binary "appex" "${APPEX_BIN}"

echo
if [[ "${FOUND}" -ne 0 ]]; then
    echo "================================================================" >&2
    echo "  PRIVATE-SYMBOL SCAN FAILED — do NOT submit to the App Store." >&2
    echo "  See docs/TCC_RESPONSIBILITY.md §3 / §4." >&2
    echo "================================================================" >&2
    exit 1
fi

echo "================================================================"
echo "  Private-symbol scan PASSED (app + appex)."
echo "  No responsibility_spawnattrs_setdisclaim or related private"
echo "  symbol present. 2.5.1 clean."
echo "================================================================"
