#!/usr/bin/env bash
# Unregister stray copies of ClaudeSafariConnector.app from macOS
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
# IMPORTANT — Spotlight / TMPDIR gotcha:
#   Spotlight excludes /private/var/folders/ (the real path of $TMPDIR) from
#   indexing. For bundles under TMPDIR, `lsregister -u <path>` fails with
#   -10814 because LS cannot resolve the path via the index. The correct
#   pattern for TMPDIR entries is:
#     1. rm -rf <path>           ← delete the file so LS has no anchor
#     2. lsregister -gc          ← garbage-collect pathless entries
#   For non-TMPDIR paths (DerivedData, app/build/), lsregister -u <path>
#   works directly.

set -euo pipefail

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"

if [[ ! -x "$LSREGISTER" ]]; then
    echo "error: lsregister not found at expected path:" >&2
    echo "  $LSREGISTER" >&2
    exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Resolve TMPDIR to its canonical /private/... path so comparisons work.
TMPDIR_REAL="${TMPDIR%/}"
TMPDIR_REAL="$(cd "$TMPDIR_REAL" 2>/dev/null && pwd -P || echo "$TMPDIR_REAL")"

# ---------------------------------------------------------------------------
# Classify a path as "under TMPDIR" or not.  TMPDIR on macOS typically
# resolves to /private/var/folders/..., which Spotlight excludes from
# indexing — lsregister -u fails with -10814 there.
# ---------------------------------------------------------------------------
is_tmpdir_path() {
    local p="$1"
    # Resolve symlinks in the given path for a reliable prefix check.
    local real_p
    real_p="$(cd "$(dirname "$p")" 2>/dev/null && pwd -P || echo "$p")"
    [[ "$real_p" == "${TMPDIR_REAL}"* ]] \
        || [[ "$real_p" == "/private/var/folders/"* ]] \
        || [[ "$p" == "/private/var/folders/"* ]] \
        || [[ "$p" == "/tmp/claude"* ]] \
        || [[ "$p" == "/private/tmp/claude"* ]]
}

# Track state for the gc pass and summary.
found_any=0
need_gc=0

# ---------------------------------------------------------------------------
# Unregister a .app or .appex via the correct mechanism for its location.
# Usage: unregister_bundle <path>
# ---------------------------------------------------------------------------
unregister_bundle() {
    local path="$1"
    if is_tmpdir_path "$path"; then
        if [[ -d "$path" ]]; then
            echo "  rm -rf (TMPDIR path, lsregister -u not supported): $path"
            rm -rf "$path" 2>/dev/null || echo "  warning: rm -rf failed for $path" >&2
        else
            echo "  already removed (will gc): $path"
        fi
        need_gc=1
    else
        echo "  lsregister -u: $path"
        "$LSREGISTER" -u "$path" 2>/dev/null || true
    fi
    found_any=1
}

# ---------------------------------------------------------------------------
# Scan a directory for ClaudeSafariConnector.app bundles and unregister each.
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
    done < <(find "$base" -name "ClaudeSafariConnector.app" -type d -prune 2>/dev/null)
}

# ---------------------------------------------------------------------------
# Scan LS dump for registered paths we might have missed via filesystem scan.
# This catches entries where the bundle was moved or deleted but LS still has
# a record — particularly important for TMPDIR entries whose directories were
# removed by a previous run.
# ---------------------------------------------------------------------------
scan_ls_dump() {
    echo "Scanning LaunchServices database for stale registrations..."
    local bundle_path=""
    while IFS= read -r line; do
        # lsregister -dump uses "path:" lines to indicate a registered path.
        if [[ "$line" =~ ^[[:space:]]*path:[[:space:]]*(.*) ]]; then
            bundle_path="${BASH_REMATCH[1]}"
            bundle_path="${bundle_path%"${bundle_path##*[![:space:]]}"}"  # rtrim
            # Skip the canonical /Applications install.
            if [[ "$bundle_path" == "/Applications/ClaudeSafariConnector.app" \
               || "$bundle_path" == "/Applications/ClaudeSafariConnector.app/Contents/PlugIns/Extension.appex" ]]; then
                continue
            fi
            # Only act on paths that are related to our bundle IDs and are
            # NOT under /Applications.
            if [[ "$bundle_path" != /* ]]; then
                continue
            fi
        fi
        # Look for identifier lines that match our bundle IDs.
        if [[ "$line" =~ identifier:[[:space:]]*com\.rungie\.claude-in-safari ]]; then
            if [[ -n "$bundle_path" \
               && "$bundle_path" != "/Applications/ClaudeSafariConnector.app" \
               && "$bundle_path" != "/Applications/ClaudeSafariConnector.app/Contents/PlugIns/Extension.appex" ]]; then
                echo "  Found stale LS entry: $bundle_path"
                unregister_bundle "$bundle_path"
                bundle_path=""
            fi
        fi
    done < <("$LSREGISTER" -dump 2>/dev/null | grep -A2 "com\.rungie\.claude-in-safari" || true)
}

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
# TMPDIR-based build paths. These need rm -rf + lsregister -gc (not -u).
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
# Run lsregister -gc once to sweep orphaned entries (path-less records left
# behind by rm -rf of TMPDIR bundles, or stale entries from the dump scan).
# ---------------------------------------------------------------------------
if [[ "$need_gc" -eq 1 ]] || [[ "$found_any" -eq 0 ]]; then
    echo "Running lsregister -gc to sweep orphaned entries..."
    "$LSREGISTER" -gc 2>/dev/null || true
fi

if [[ "$found_any" -eq 0 ]]; then
    echo "No stray ClaudeSafariConnector.app registrations found."
fi

# Verify what's left registered (informational).
echo
echo "Currently registered Safari Web Extensions matching this connector:"
pluginkit -mAvvv -p com.apple.Safari.web-extension 2>/dev/null \
    | grep -A2 "com.rungie.claude-in-safari" \
    | grep -E "Path|Display Name" \
    || echo "  (none)"
