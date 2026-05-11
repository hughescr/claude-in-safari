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

set -euo pipefail

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"

if [[ ! -x "$LSREGISTER" ]]; then
    echo "error: lsregister not found at expected path:" >&2
    echo "  $LSREGISTER" >&2
    exit 1
fi

# Locations where stray builds typically end up. /Applications is
# intentionally NOT scanned — that's the install location and we don't
# want to unregister the production copy.
SEARCH_PATHS=(
    # Old project-relative build dir (legacy; fixed by switching to
    # ${TMPDIR}/claude-safari-build but old copies may persist).
    "$(cd "$(dirname "$0")/.." && pwd)/build"
    # Default xcodebuild output if no -derivedDataPath was given.
    "${HOME}/Library/Developer/Xcode/DerivedData"
)

found_any=0

# Collect all found .app paths here, then unregister.
unregister_app() {
    echo "unregistering: $1"
    "$LSREGISTER" -u "$1" || true
    found_any=1
}

# Scan fixed SEARCH_PATHS first.
for base in "${SEARCH_PATHS[@]}"; do
    [[ -d "$base" ]] || continue
    # Find every ClaudeSafariConnector.app under this base. -prune so we
    # don't descend into the .app bundle itself.
    while IFS= read -r app; do
        unregister_app "$app"
    done < <(find "$base" -name "ClaudeSafariConnector.app" -type d -prune 2>/dev/null)
done

# Scan all claude-safari-build* variants in TMPDIR.  The canonical name is
# `claude-safari-build` but ad-hoc variants (e.g. `claude-safari-build-nosign`,
# `claude-safari-build-prestest`) end up registered by LaunchServices and cause
# Safari to see multiple copies of the extension with the same bundle id.  We
# also cover /tmp/claude (the Claude Code sandbox TMPDIR) which is a second
# write-able temp location that can accumulate stale builds.
TMPDIR_REAL="${TMPDIR%/}"
TMPDIR_REAL="$(cd "$TMPDIR_REAL" 2>/dev/null && pwd -P || echo "$TMPDIR_REAL")"

for scan_root in "$TMPDIR_REAL" "/tmp/claude" "/private/tmp/claude"; do
    [[ -d "$scan_root" ]] || continue
    while IFS= read -r dir; do
        while IFS= read -r app; do
            unregister_app "$app"
        done < <(find "$dir" -name "ClaudeSafariConnector.app" -type d -prune 2>/dev/null)
    done < <(find "$scan_root" -maxdepth 1 -name "claude-safari-build*" -type d 2>/dev/null)
done

if [[ "$found_any" -eq 0 ]]; then
    echo "no stray ClaudeSafariConnector.app registrations found"
fi

# Verify what's left registered (informational).
echo
echo "Currently registered Safari Web Extensions matching this connector:"
pluginkit -mAvvv -p com.apple.Safari.web-extension 2>/dev/null \
    | grep -A2 "com.rungie.claude-in-safari" \
    | grep -E "Path|Display Name" \
    || echo "  (none)"
