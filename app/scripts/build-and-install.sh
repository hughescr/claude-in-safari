#!/usr/bin/env bash
# build-and-install.sh — Release build: sign with Developer ID, notarize,
# staple, and install to /Applications.
#
# After this script completes, Safari loads the embedded extension WITHOUT
# the "Develop → Allow Unsigned Extensions" toggle, because the host .app
# is signed with a Developer ID Application cert and notarized by Apple.
#
# Prerequisites (one-time, already done by the maintainer):
#   1. Developer ID Application cert in the login keychain.
#   2. Notary credentials stored as keychain profile "claude-safari-notary":
#        xcrun notarytool store-credentials claude-safari-notary \
#          --apple-id <email> --team-id GVYZ6YPF25 \
#          --password <app-specific-password>
#   3. bun on PATH (https://bun.sh).
#
# Usage (from any directory):
#   app/scripts/build-and-install.sh

set -euo pipefail

# ---------------------------------------------------------------------------
# Anchor at repo root regardless of where the script is invoked from.
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"

step() { echo; echo "==> $*"; }
die()  { echo "error: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 1. Refresh the TypeScript extension bundle.
# ---------------------------------------------------------------------------
step "Building TypeScript extension bundle (bun run build)"
if ! command -v bun &>/dev/null; then
    die "bun is not on PATH. Install it from https://bun.sh and re-run."
fi
bun run build

# ---------------------------------------------------------------------------
# 2. Regenerate the Xcode project from project.yml (idempotent).
# ---------------------------------------------------------------------------
step "Regenerating Xcode project (xcodegen generate)"
cd "${REPO_ROOT}/app"
if ! command -v xcodegen &>/dev/null; then
    die "xcodegen is not on PATH. Install it with: brew install xcodegen"
fi
xcodegen generate

# ---------------------------------------------------------------------------
# 3. Archive + export with Developer ID via Xcode's automatic signing.
#
# We use the archive + exportArchive flow rather than `xcodebuild build`
# because automatic signing for Developer ID distribution is only
# triggered by Xcode in the archive context. `-allowProvisioningUpdates`
# lets xcodebuild talk to Apple's API to auto-create the App Group
# identifier, App ID capability links, and Developer ID provisioning
# profiles for both bundle IDs on demand.
#
# The exported .app is fully signed with `Developer ID Application` and
# carries an `embedded.provisionprofile` that authorizes the entitlements
# (com.apple.application-identifier, com.apple.developer.team-identifier,
# App Group). AMFI accepts these at exec time, and Safari's WebExtension
# subsystem accepts them at extension-load time.
# ---------------------------------------------------------------------------
BUILD_DIR="${TMPDIR%/}/claude-safari-build"
ARCHIVE_PATH="${BUILD_DIR}/ClaudeSafariConnector.xcarchive"
EXPORT_DIR="${BUILD_DIR}/Export"
EXPORT_OPTIONS_PLIST="${BUILD_DIR}/ExportOptions.plist"
APP_PATH="${EXPORT_DIR}/ClaudeSafariConnector.app"
APPEX_PATH="${APP_PATH}/Contents/PlugIns/Extension.appex"

step "Archiving Release configuration (xcodebuild archive)"
rm -rf "${ARCHIVE_PATH}"
xcodebuild archive \
    -project ClaudeSafariConnector.xcodeproj \
    -scheme ClaudeSafariConnector \
    -configuration Release \
    -derivedDataPath "${BUILD_DIR}" \
    -archivePath "${ARCHIVE_PATH}" \
    -allowProvisioningUpdates \
    || die "xcodebuild archive failed — check the output above for details."

step "Writing ExportOptions.plist (method=developer-id)"
cat > "${EXPORT_OPTIONS_PLIST}" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key>
    <string>developer-id</string>
    <key>signingStyle</key>
    <string>automatic</string>
    <key>teamID</key>
    <string>GVYZ6YPF25</string>
</dict>
</plist>
EOF

step "Exporting archive (xcodebuild -exportArchive)"
rm -rf "${EXPORT_DIR}"
xcodebuild -exportArchive \
    -archivePath "${ARCHIVE_PATH}" \
    -exportPath "${EXPORT_DIR}" \
    -exportOptionsPlist "${EXPORT_OPTIONS_PLIST}" \
    -allowProvisioningUpdates \
    || die "xcodebuild -exportArchive failed — check the output above for details."

# ---------------------------------------------------------------------------
# 4. Verify the exported .app exists and is Developer-ID signed.
# ---------------------------------------------------------------------------
step "Verifying exported build output"
[[ -d "${APP_PATH}" ]] \
    || die "Expected .app not found at: ${APP_PATH}"
[[ -d "${APPEX_PATH}" ]] \
    || die "Expected .appex not found at: ${APPEX_PATH}"
echo "Found: ${APP_PATH}"

step "Verifying code signature (codesign --verify --deep --strict)"
codesign --verify --deep --strict --verbose=2 "${APP_PATH}" \
    || die "Signature verification failed for ${APP_PATH}"
codesign --verify --deep --strict --verbose=2 "${APPEX_PATH}" \
    || die "Signature verification failed for ${APPEX_PATH}"

step "Confirming Developer ID signature"
SIGNING_INFO="$(codesign -dvvv "${APP_PATH}" 2>&1)"
if ! echo "${SIGNING_INFO}" | grep -q "Authority=Developer ID Application:"; then
    echo "Signing info dump:" >&2
    echo "${SIGNING_INFO}" >&2
    die "The .app is NOT signed with a Developer ID Application cert."
fi
echo "Confirmed: signed with Developer ID Application"

step "Confirming embedded provisioning profile"
HOST_PROFILE="${APP_PATH}/Contents/embedded.provisionprofile"
APPEX_PROFILE="${APPEX_PATH}/Contents/embedded.provisionprofile"
[[ -f "${HOST_PROFILE}" ]] \
    || die "Host .app is missing embedded.provisionprofile (expected at ${HOST_PROFILE}). \
Without it, AMFI will reject the team-identifier / application-identifier entitlements at exec time."
[[ -f "${APPEX_PROFILE}" ]] \
    || die "Extension .appex is missing embedded.provisionprofile (expected at ${APPEX_PROFILE})."
echo "Embedded profiles present in both .app and .appex"

# Verify the .appex's profile actually authorizes the App Group capability.
# The signed entitlements claim `com.apple.security.application-groups`, but
# unless the bundle ID's App Groups capability is enabled in the developer
# portal AND linked to the App Group identifier, the auto-fetched profile
# won't authorize it — Safari then silently refuses to load the extension
# (it disappears from Develop → Web Extension Background Content entirely).
step "Confirming the .appex profile authorizes App Groups"
APPEX_PROFILE_XML="$(security cms -D -i "${APPEX_PROFILE}" 2>/dev/null)"
if ! echo "${APPEX_PROFILE_XML}" | grep -q "com.apple.security.application-groups"; then
    echo "Profile entitlements:" >&2
    echo "${APPEX_PROFILE_XML}" | sed -n '/<key>Entitlements<\/key>/,/<\/dict>/p' >&2
    die "Extension's profile does not authorize com.apple.security.application-groups. \
Enable App Groups capability for bundle ID com.rungie.claude-in-safari.Extension at \
developer.apple.com → Identifiers, link it to group.com.rungie.claude-in-safari, then re-run."
fi
echo "Profile authorizes App Groups"

# ---------------------------------------------------------------------------
# 7. Zip the .app for notarization.
# ---------------------------------------------------------------------------
NOTARY_ZIP="${TMPDIR%/}/claude-safari-notary.zip"
step "Creating notarization zip: ${NOTARY_ZIP}"
rm -f "${NOTARY_ZIP}"
ditto -c -k --keepParent "${APP_PATH}" "${NOTARY_ZIP}"

# ---------------------------------------------------------------------------
# 8. Submit for notarization and wait for Apple's verdict.
# ---------------------------------------------------------------------------
step "Submitting for notarization (this typically takes 30 s – 5 min)"
NOTARY_OUTPUT="$(xcrun notarytool submit "${NOTARY_ZIP}" \
    --keychain-profile claude-safari-notary \
    --wait \
    2>&1)" || {
    echo "${NOTARY_OUTPUT}"
    die "notarytool submit failed — see output above."
}
echo "${NOTARY_OUTPUT}"

# Parse submission ID for potential log fetch.
SUBMISSION_ID="$(echo "${NOTARY_OUTPUT}" | grep -E "^\s*id:" | head -1 | awk '{print $2}')"

# Check for Accepted status.
if ! echo "${NOTARY_OUTPUT}" | grep -q "status: Accepted"; then
    echo >&2
    echo "Notarization was NOT accepted. Fetching Apple log for details..." >&2
    if [[ -n "${SUBMISSION_ID}" ]]; then
        xcrun notarytool log "${SUBMISSION_ID}" \
            --keychain-profile claude-safari-notary 2>&1 >&2 || true
    fi
    die "Notarization failed — see Apple log above."
fi
echo "Notarization: Accepted"

# ---------------------------------------------------------------------------
# 9. Staple the notarization ticket to the .app, then validate.
# ---------------------------------------------------------------------------
step "Stapling notarization ticket"
xcrun stapler staple "${APP_PATH}" \
    || die "stapler staple failed."
xcrun stapler validate "${APP_PATH}" \
    || die "stapler validate failed — staple may not have been applied correctly."
echo "Staple: valid"

# ---------------------------------------------------------------------------
# 10. Pre-install: unregister stale build artifacts from LaunchServices.
#     Source clean-registrations.sh (same repo) to share the logic.
# ---------------------------------------------------------------------------
step "Unregistering stale build artifacts from LaunchServices"
# clean-registrations.sh uses set -euo pipefail and is safe to source.
# Temporarily allow it to find its own dirname correctly by calling it
# as a subprocess rather than sourcing (sourcing would change $0).
bash "${SCRIPT_DIR}/clean-registrations.sh" || true

# Also explicitly unregister the TMPDIR build location, which
# clean-registrations.sh already covers, but be explicit about it since
# macOS LaunchServices DOES auto-index ${TMPDIR}.
if [[ -x "${LSREGISTER}" ]] && [[ -d "${APP_PATH}" ]]; then
    echo "Unregistering build artifact: ${APP_PATH}"
    "${LSREGISTER}" -u "${APP_PATH}" 2>/dev/null || true
fi

# ---------------------------------------------------------------------------
# 11. Check whether the app is currently running; bail if so.
# ---------------------------------------------------------------------------
step "Checking for running ClaudeSafariConnector instance"
if pgrep -f "ClaudeSafariConnector" &>/dev/null; then
    echo >&2
    echo "ClaudeSafariConnector is currently running." >&2
    echo "Please quit the app before installing the new version." >&2
    echo >&2
    echo "  To quit from the command line:" >&2
    echo "    osascript -e 'quit app \"ClaudeSafariConnector\"'" >&2
    echo >&2
    echo "Re-run this script after quitting." >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# 12. Install to /Applications.
# ---------------------------------------------------------------------------
INSTALL_PATH="/Applications/ClaudeSafariConnector.app"
step "Installing to ${INSTALL_PATH}"
# Remove any existing /Applications copy first — ditto is additive (it
# overwrites existing files but does not delete files in dst that are
# absent from src), so a previous install with stale plug-ins (e.g.
# ConnectorTests.xctest left over from an old Debug+test build) would
# linger and confuse codesign / Safari.
if [[ -e "${INSTALL_PATH}" ]]; then
    echo "Removing previous install: ${INSTALL_PATH}"
    rm -rf "${INSTALL_PATH}" \
        || die "could not remove previous install — try: sudo rm -rf '${INSTALL_PATH}'"
fi
ditto "${APP_PATH}" "${INSTALL_PATH}" \
    || die "ditto install failed."
echo "Installed."

# ---------------------------------------------------------------------------
# 13. Force LaunchServices to re-register the /Applications copy.
# ---------------------------------------------------------------------------
step "Refreshing LaunchServices registration for ${INSTALL_PATH}"
if [[ -x "${LSREGISTER}" ]]; then
    "${LSREGISTER}" -f "${INSTALL_PATH}" 2>/dev/null || true
    echo "LaunchServices registration refreshed."
else
    echo "warning: lsregister not found at expected path — skipping registration refresh" >&2
fi

# ---------------------------------------------------------------------------
# Done.
# ---------------------------------------------------------------------------
VERSION="$(/usr/libexec/PlistBuddy \
    -c "Print :CFBundleShortVersionString" \
    "${INSTALL_PATH}/Contents/Info.plist" 2>/dev/null \
    || echo "unknown")"

echo
echo "================================================================"
echo "  ClaudeSafariConnector ${VERSION} installed to /Applications"
echo "================================================================"
echo
echo "Next steps:"
echo "  1. Quit Safari if it is running."
echo "  2. Open Safari — the ClaudeSafariConnector extension should be"
echo "     listed in Safari Settings → Extensions WITHOUT needing the"
echo "     'Develop → Allow Unsigned Extensions' toggle."
echo "  3. Launch ClaudeSafariConnector from /Applications to complete"
echo "     the onboarding / MCP registration if not already done."
echo
