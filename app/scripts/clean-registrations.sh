#!/usr/bin/env bash
# Unregister stray copies of MCP Connector.app from macOS
# LaunchServices.
#
# Why this exists: macOS LaunchServices auto-indexes user-space project
# directories and registers any .app it finds. Each registration causes
# the embedded Safari Web Extension (Extension.appex, bundle id
# `com.rungie.claude-in-safari.Extension`) to appear in Safari's
# Settings → Extensions list. With multiple registered copies, Safari
# may bind to the wrong one — and when that copy is later replaced or
# removed, the extension breaks until the registration is cleaned up.
#
# This script is the recovery tool. Run it any time:
#   - Safari shows the extension twice
#   - Safari shows an extension whose path doesn't match /Applications
#   - tabs_context_mcp times out with a connection error
#   - dispatchMessage returns SFErrorNoExtensionFound (error 1) even though
#     the extension is installed and enabled in Safari → Settings → Extensions
#
# Idempotent and safe to run repeatedly.
#
# Attempts lsregister -u for every stray bundle, then garbage-collects orphaned
# records. It NEVER deletes discovered bundles: other builds may be using them.
# --verify-only prints/checks LS + pluginkit without changing registrations.
# It exits 0 (clean), 1 (stale registration), 3 (expected /Applications
# registration missing) or 4 (missing and stale); see verify_registrations.
# --unregister-only defers verification until the caller registers its install.

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"
VERIFY_ONLY=0
UNREGISTER_ONLY=0
parse_args() {
    case "${1:-}" in
        --verify-only) VERIFY_ONLY=1; shift ;;
        --unregister-only) UNREGISTER_ONLY=1; shift ;;
        --help|-h) echo "Usage: clean-registrations.sh [--verify-only|--unregister-only]"; exit 0 ;;
        "") ;;
        *) echo "error: unknown option: $1" >&2; exit 1 ;;
    esac
    [[ $# -eq 0 ]] || { echo "error: unexpected arguments: $*" >&2; exit 1; }
}

found_any=0

# ---------------------------------------------------------------------------
# Unregister a .app or .appex via the correct mechanism for its location.
# Usage: unregister_bundle <path>
# ---------------------------------------------------------------------------
unregister_bundle() {
    local path="$1"
    [[ "$path" != "/Applications/MCP Connector.app" && "$path" != "/Applications/MCP Connector.app/Contents/PlugIns/Extension.appex" ]] || return 0
    echo "  lsregister -u: $path"
    "$LSREGISTER" -u "$path" 2>/dev/null || true
    found_any=1
}

# ---------------------------------------------------------------------------
# Scan a directory for MCP Connector.app bundles and unregister each.
# Usage: scan_dir <base_dir>
# ---------------------------------------------------------------------------
scan_dir() {
    local base="$1"
    [[ -d "$base" ]] || return 0
    while IFS= read -r app; do
        # Explicitly handle both the .app and its embedded .appex so that
        # unregistering the parent doesn't leave the .appex orphaned in LS.
        local appex="${app}/Contents/PlugIns/Extension.appex"
        if [[ -d "$appex" ]]; then
            unregister_bundle "$appex"
        fi
        unregister_bundle "$app"
    done < <(find "$base" -name "MCP Connector.app" -type d -prune 2>/dev/null)
}

# ---------------------------------------------------------------------------
# Scan LS dump for registered paths we might have missed via filesystem scan.
# This catches entries where the bundle was moved or deleted but LS still has
# a record — particularly important for TMPDIR entries whose directories were
# removed by a previous run.
# ---------------------------------------------------------------------------
# Parse the FULL dump: path precedes identifier by many lines on current
# macOS, and paths have a trailing LS metadata suffix such as " (0x7f68)".
# grep -A2 identifier loses the path entirely. Match exact IDs, not prefixes.
registered_paths() {
    awk '
        /^(bundle|plugin) id:/ { path = "" }
        /^[[:space:]]*path:/ {
            path = $0
            sub(/^[[:space:]]*path:[[:space:]]*/, "", path)
            sub(/[[:space:]]+\(0x[[:xdigit:]]+\)[[:space:]]*$/, "", path)
            sub(/[[:space:]]+$/, "", path)
        }
        /^[[:space:]]*identifier:[[:space:]]*com\.rungie\.claude-in-safari(\.Extension)?[[:space:]]*$/ {
            if (path ~ /^\//) print path
        }
    ' | sort -u
}

read_ls_paths() {
    local dump
    dump="$("$LSREGISTER" -dump)" || { echo "error: cannot read LaunchServices database" >&2; return 1; }
    printf '%s\n' "$dump" | registered_paths
}

scan_ls_dump() {
    echo "Scanning LaunchServices database for stale registrations..."
    local paths bundle_path
    paths="$(read_ls_paths)" || return 1
    while IFS= read -r bundle_path; do
        [[ -n "$bundle_path" ]] || continue
        unregister_bundle "$bundle_path"
    done <<< "$paths"
}

# Exit statuses of verify_registrations (the installer keys its remedy on them):
#   0 clean; 1 stale registration present (or a registry could not be read);
#   3 expected /Applications registration missing, nothing stale;
#   4 expected registration missing AND a stale registration present.
VERIFY_STATUS_STALE=1
VERIFY_STATUS_MISSING=3
VERIFY_STATUS_MISSING_AND_STALE=4
EXPECTED_APP="/Applications/MCP Connector.app"
EXPECTED_APPEX="/Applications/MCP Connector.app/Contents/PlugIns/Extension.appex"

verify_registrations() {
    local paths path plugin_output plugin_paths
    local missing="" stale="" plugin_missing=0
    paths="$(read_ls_paths)" || return 1
    echo "LaunchServices paths for connector bundle IDs:"
    printf '%s\n' "${paths:-  (none)}"
    if [[ "$VERIFY_ONLY" -eq 1 ]]; then
        grep -Fxq "$EXPECTED_APP" <<< "$paths" \
            || missing+="  LaunchServices has no registration for ${EXPECTED_APP}"$'\n'
        grep -Fxq "$EXPECTED_APPEX" <<< "$paths" \
            || missing+="  LaunchServices has no registration for ${EXPECTED_APPEX}"$'\n'
    fi
    while IFS= read -r path; do
        [[ -n "$path" ]] || continue
        if [[ "$path" != "$EXPECTED_APP" && "$path" != "$EXPECTED_APPEX" ]]; then
            stale+="  LaunchServices has a stale registration: ${path}"$'\n'
        fi
    done <<< "$paths"
    echo "pluginkit -m -i com.rungie.claude-in-safari.Extension:"
    plugin_output="$(pluginkit -m -i com.rungie.claude-in-safari.Extension 2>&1)" || {
        printf '%s\n' "$plugin_output" >&2
        return 1
    }
    printf '%s\n' "${plugin_output:-  (none)}"
    if [[ "$VERIFY_ONLY" -eq 1 && -z "$plugin_output" ]]; then plugin_missing=1; fi
    # The default listing omits paths. -A includes all versions, -v adds
    # tab-separated paths, so a stale older copy cannot hide behind the winner.
    # With no match, pluginkit -v exits 0 and prints the literal "(no matches)";
    # a match prints "+ <id>(<ver>)<TAB>…<TAB><path>" plus a " (N plug-in)"
    # footer. Only lines naming the extension ID are registrations, so both
    # sentinel lines yield no path and count as "missing", never as a record.
    echo "pluginkit -m -A -v -i com.rungie.claude-in-safari.Extension:"
    plugin_output="$(pluginkit -m -A -v -i com.rungie.claude-in-safari.Extension 2>&1)" || {
        printf '%s\n' "$plugin_output" >&2
        return 1
    }
    printf '%s\n' "${plugin_output:-  (none)}"
    plugin_paths="$(printf '%s\n' "$plugin_output" | awk -F '\t' '/com[.]rungie[.]claude-in-safari[.]Extension/ { print $NF }')"
    if [[ "$VERIFY_ONLY" -eq 1 ]]; then
        grep -Fxq "$EXPECTED_APPEX" <<< "$plugin_paths" || plugin_missing=1
    fi
    while IFS= read -r path; do
        [[ -z "$path" || "$path" == "$EXPECTED_APPEX" ]] \
            || stale+="  pluginkit has a stale registration: ${path}"$'\n'
    done <<< "$plugin_paths"
    [[ "$plugin_missing" -eq 0 ]] \
        || missing+="  pluginkit has no registration for ${EXPECTED_APPEX}"$'\n'
    if [[ -n "$missing" ]]; then
        printf 'error: expected connector registrations missing:\n%s' "$missing" >&2
    fi
    if [[ -n "$stale" ]]; then
        printf 'error: stale connector registrations remain:\n%s' "$stale" >&2
    fi
    if [[ -n "$missing" && -n "$stale" ]]; then return "$VERIFY_STATUS_MISSING_AND_STALE"; fi
    if [[ -n "$missing" ]]; then return "$VERIFY_STATUS_MISSING"; fi
    if [[ -n "$stale" ]]; then return "$VERIFY_STATUS_STALE"; fi
    return 0
}

# Test harnesses can source the parser/cleanup helpers without mutating LS.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
    return 0
fi
set -euo pipefail
parse_args "$@"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TMPDIR_REAL="$(cd "${TMPDIR%/}" && pwd -P)"
if [[ ! -x "$LSREGISTER" ]]; then
    echo "error: lsregister not found at expected path:" >&2
    echo "  $LSREGISTER" >&2
    exit 1
fi
if [[ "$VERIFY_ONLY" -eq 1 ]]; then
    verify_registrations
    exit
fi

# ---------------------------------------------------------------------------
# Known dev build locations (non-TMPDIR).
# ---------------------------------------------------------------------------

echo "Scanning known build directories..."

# Old project-relative build dir (legacy; fixed by switching to
# ${TMPDIR}/claude-safari-build but old copies may persist).
scan_dir "${PROJECT_DIR}/build"

# Default xcodebuild output if no -derivedDataPath was given.
scan_dir "${HOME}/Library/Developer/Xcode/DerivedData"

# ---------------------------------------------------------------------------
# TMPDIR-based build paths are unregistered, never deleted.
# ---------------------------------------------------------------------------

echo "Scanning TMPDIR build directories..."

for scan_root in "$TMPDIR_REAL" "/tmp/claude" "/private/tmp/claude"; do
    [[ -d "$scan_root" ]] || continue
    while IFS= read -r dir; do
        scan_dir "$dir"
    done < <(find "$scan_root" -maxdepth 1 \( \
        -name "claude-safari-build*" \
        -o -name "csc-build*" \
    \) -type d 2>/dev/null)
done

# ---------------------------------------------------------------------------
# Sweep LS dump for any remaining stale entries not caught by filesystem scan.
# ---------------------------------------------------------------------------
scan_ls_dump

# ---------------------------------------------------------------------------
# Sweep orphaned entries left by build outputs the caller already removed.
# ---------------------------------------------------------------------------
echo "Running lsregister -gc to sweep orphaned entries..."
"$LSREGISTER" -gc 2>/dev/null || true

if [[ "$found_any" -eq 0 ]]; then
    echo "No stray MCP Connector.app registrations found."
fi

if [[ "$UNREGISTER_ONLY" -ne 1 ]]; then
    echo
    verify_registrations
fi
