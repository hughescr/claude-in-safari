#!/usr/bin/env bash
# build-for-appstore.sh — Mac App Store build: sign with Apple Distribution,
# embed an App Store provisioning profile, and export a `.pkg` ready for
# upload to App Store Connect.
#
# Unlike `build-and-install.sh` (which produces a Developer ID notarized
# `.app` for direct download), this script targets the Mac App Store
# pipeline:
#   - Signing identity:    "Apple Distribution: Craig Hughes (GVYZ6YPF25)"
#   - Provisioning style:  App Store provisioning profile (manual or
#                          automatic; auto requires App Store Connect API key)
#   - Export method:       app-store-connect (Xcode 15+) / app-store (older)
#   - Output:              ${BUILD_DIR}/Export/ClaudeSafariConnector.pkg
#
# This script does NOT:
#   - Install to /Applications (the App Store installs the user copy)
#   - Run xcrun notarytool (MAS submissions are reviewed by App Review,
#     not the notary service)
#   - Staple anything (no notary ticket to staple)
#   - Refresh LaunchServices
#
# Prerequisites (one-time, must be set up by the maintainer):
#   1. "Apple Distribution: Craig Hughes (GVYZ6YPF25)" cert in the login
#      keychain (downloaded from developer.apple.com or created via Xcode).
#   2. App Store provisioning profile(s) created at developer.apple.com:
#        - One for the host app  (com.rungie.claude-in-safari)
#        - One for the .appex    (com.rungie.claude-in-safari.Extension)
#      Both profiles must authorize the App Group capability for
#      group.com.rungie.claude-in-safari.
#   3. App record created in App Store Connect for bundle ID
#      com.rungie.claude-in-safari with SKU, primary locale, and pricing.
#   4. bun on PATH (https://bun.sh) and xcodegen (`brew install xcodegen`).
#
# Usage (from any directory):
#   app/scripts/build-for-appstore.sh
#
# Environment overrides:
#   MAS_PROFILE          App Store provisioning profile NAME for the host
#                        app (default: "ClaudeSafariConnector-AppStore").
#   MAS_PROFILE_EXT      App Store provisioning profile NAME for the .appex
#                        (default: "ClaudeSafariConnectorExtension-AppStore").
#   MAS_SIGNING_IDENTITY Signing identity (default:
#                        "Apple Distribution: Craig Hughes (GVYZ6YPF25)").
#
# After this script succeeds, upload the resulting .pkg with:
#
#   # Modern (requires API key set up in Xcode → Settings → Accounts):
#   xcrun altool --upload-app -f <pkg> --type osx \
#       --apple-id <APPLE_ID> --password <APP_SPECIFIC_PASSWORD>
#
#   # Or use the Transporter.app from the Mac App Store (drag-and-drop GUI).
#
# Note: `xcrun notarytool` is for Developer ID notarization, NOT MAS.
# Do not use it on the .pkg produced here — App Review handles MAS validation.

set -euo pipefail

# ---------------------------------------------------------------------------
# Anchor at repo root regardless of where the script is invoked from.
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

# ---------------------------------------------------------------------------
# Configuration (overridable via env).
# ---------------------------------------------------------------------------
MAS_PROFILE="${MAS_PROFILE:-ClaudeSafariConnector-AppStore}"
MAS_PROFILE_EXT="${MAS_PROFILE_EXT:-ClaudeSafariConnectorExtension-AppStore}"
MAS_SIGNING_IDENTITY="${MAS_SIGNING_IDENTITY:-Apple Distribution: Craig Hughes (GVYZ6YPF25)}"
TEAM_ID="GVYZ6YPF25"
HOST_BUNDLE_ID="com.rungie.claude-in-safari"
EXT_BUNDLE_ID="com.rungie.claude-in-safari.Extension"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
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
# 3. Choose the export method string based on Xcode version.
#
# Xcode 15+ accepts (and prefers) `app-store-connect`. Older Xcodes only
# understand `app-store`. We detect the major version and pick accordingly.
# ---------------------------------------------------------------------------
XCODE_MAJOR="$(xcodebuild -version | awk '/^Xcode/ {split($2, a, "."); print a[1]; exit}')"
if [[ -z "${XCODE_MAJOR}" ]]; then
    die "Could not determine Xcode major version from \`xcodebuild -version\`."
fi
if [[ "${XCODE_MAJOR}" -ge 15 ]]; then
    EXPORT_METHOD="app-store-connect"
else
    EXPORT_METHOD="app-store"
fi
echo "Xcode major version: ${XCODE_MAJOR} → export method: ${EXPORT_METHOD}"

# ---------------------------------------------------------------------------
# 4. Archive + export with Apple Distribution.
#
# We use the archive + exportArchive flow because distribution signing is
# only wired up by Xcode in the archive context. `-allowProvisioningUpdates`
# lets xcodebuild fetch / refresh provisioning profiles from Apple's API
# when an App Store Connect API key is configured in Xcode → Settings →
# Accounts. If no API key is configured, the named profiles below must
# already be installed in ~/Library/MobileDevice/Provisioning Profiles/.
# ---------------------------------------------------------------------------
BUILD_DIR="${TMPDIR%/}/claude-safari-build"
ARCHIVE_PATH="${BUILD_DIR}/ClaudeSafariConnector-AppStore.xcarchive"
EXPORT_DIR="${BUILD_DIR}/Export-AppStore"
EXPORT_OPTIONS_PLIST="${BUILD_DIR}/ExportOptions-AppStore.plist"
PKG_PATH="${EXPORT_DIR}/ClaudeSafariConnector.pkg"

step "Archiving Release configuration (xcodebuild archive)"
rm -rf "${ARCHIVE_PATH}"
xcodebuild archive \
    -project ClaudeSafariConnector.xcodeproj \
    -scheme ClaudeSafariConnector \
    -configuration Release \
    -derivedDataPath "${BUILD_DIR}" \
    -archivePath "${ARCHIVE_PATH}" \
    -allowProvisioningUpdates \
    CODE_SIGN_STYLE=Manual \
    "CODE_SIGN_IDENTITY=${MAS_SIGNING_IDENTITY}" \
    "PROVISIONING_PROFILE_SPECIFIER=${MAS_PROFILE}" \
    DEVELOPMENT_TEAM="${TEAM_ID}" \
    || die "xcodebuild archive failed — check the output above for details. \
Common cause: the named provisioning profiles do not exist yet. Create them at \
developer.apple.com → Profiles for bundle IDs ${HOST_BUNDLE_ID} (name: ${MAS_PROFILE}) \
and ${EXT_BUNDLE_ID} (name: ${MAS_PROFILE_EXT}), download, and double-click to install."

step "Writing ExportOptions.plist (method=${EXPORT_METHOD})"
cat > "${EXPORT_OPTIONS_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key>
    <string>${EXPORT_METHOD}</string>
    <key>signingStyle</key>
    <string>manual</string>
    <key>teamID</key>
    <string>${TEAM_ID}</string>
    <key>signingCertificate</key>
    <string>${MAS_SIGNING_IDENTITY}</string>
    <key>provisioningProfiles</key>
    <dict>
        <key>${HOST_BUNDLE_ID}</key>
        <string>${MAS_PROFILE}</string>
        <key>${EXT_BUNDLE_ID}</key>
        <string>${MAS_PROFILE_EXT}</string>
    </dict>
</dict>
</plist>
EOF

step "Exporting archive (xcodebuild -exportArchive) → .pkg"
rm -rf "${EXPORT_DIR}"
xcodebuild -exportArchive \
    -archivePath "${ARCHIVE_PATH}" \
    -exportPath "${EXPORT_DIR}" \
    -exportOptionsPlist "${EXPORT_OPTIONS_PLIST}" \
    -allowProvisioningUpdates \
    || die "xcodebuild -exportArchive failed — check the output above for details."

# ---------------------------------------------------------------------------
# 5. Verify the .pkg exists.
# ---------------------------------------------------------------------------
step "Verifying exported .pkg"
[[ -f "${PKG_PATH}" ]] \
    || die "Expected .pkg not found at: ${PKG_PATH}"
echo "Found: ${PKG_PATH}"

# Show signing metadata for quick sanity check.
step "Inspecting .pkg signature (pkgutil --check-signature)"
pkgutil --check-signature "${PKG_PATH}" || true

# ---------------------------------------------------------------------------
# Done.
# ---------------------------------------------------------------------------
echo
echo "================================================================"
echo "  Mac App Store .pkg ready:"
echo "    ${PKG_PATH}"
echo "================================================================"
echo
echo "Next steps — upload to App Store Connect:"
echo
echo "  Option A (CLI, requires app-specific password):"
echo "    xcrun altool --upload-app -f '${PKG_PATH}' --type osx \\"
echo "        --apple-id <APPLE_ID> --password <APP_SPECIFIC_PASSWORD>"
echo
echo "  Option B (Transporter.app, drag-and-drop GUI from the Mac App Store)."
echo
echo "  Option C (Xcode → Window → Organizer → Archives → Distribute App)."
echo
echo "After upload, the build appears in App Store Connect under TestFlight"
echo "for internal testing. Submit for App Review from there."
echo
