#!/usr/bin/env bash
# build-for-appstore.sh — Mac App Store build: sign with Apple Distribution,
# embed an App Store provisioning profile (auto-fetched by Xcode), and export
# a `.pkg` ready for upload to App Store Connect.
#
# Unlike `build-and-install.sh` (which produces a Developer ID notarized
# `.app` for direct download), this script targets the Mac App Store
# pipeline:
#   - Signing identity:    "Apple Distribution: Craig Hughes (GVYZ6YPF25)"
#   - Provisioning style:  Automatic (xcodebuild + App Store Connect API key
#                          auto-creates / fetches / installs profiles for
#                          both bundle IDs)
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
#      Automatic signing handles the *profile*, not the cert — the cert
#      must already be in the keychain.
#   2. App Store Connect API key configured in Xcode → Settings → Accounts.
#      With this in place, `xcodebuild -allowProvisioningUpdates` auto-creates,
#      fetches, and installs App Store provisioning profiles for both the
#      host .app and the embedded .appex on demand. No manual profile
#      creation at developer.apple.com is required. See the "One-time API
#      key setup" section below.
#   3. App record created in App Store Connect for bundle ID
#      com.rungie.claude-in-safari with SKU, primary locale, and pricing.
#      Apple needs the app record to exist before profiles can be resolved.
#   4. bun on PATH (https://bun.sh) and xcodegen (`brew install xcodegen`).
#
# One-time API key setup (Xcode + App Store Connect):
#   a. Sign in to https://appstoreconnect.apple.com → Users and Access → Keys
#      (the Integrations / Team Keys tab — requires Admin role on the team).
#   b. Click "Generate API Key" (or the "+" button). Give it a name, choose
#      access role "Developer" (or "App Manager" — both can fetch profiles),
#      and click Generate. Download the resulting `.p8` file IMMEDIATELY —
#      Apple only lets you download it once. Save it somewhere safe
#      (e.g. ~/Library/MobileDevice/Keys/ or a password manager).
#   c. On the same Keys page, note the Key ID (10-char string next to the
#      key) and the Issuer ID (UUID shown at the top of the page).
#   d. In Xcode → Settings → Accounts, click the "+" button at the bottom
#      left → choose "App Store Connect" → paste the Key ID, paste the
#      Issuer ID, and select the .p8 file you downloaded. Click Add.
#   e. Once added, `xcodebuild -allowProvisioningUpdates` in this script
#      can auto-create, fetch, and install profiles via Apple's API.
#
# Usage (from any directory):
#   app/scripts/build-for-appstore.sh
#
# Environment overrides (optional — only needed if you want manual signing):
#   MAS_PROFILE          App Store provisioning profile NAME for the host
#                        app. Only used if you flip CODE_SIGN_STYLE back to
#                        Manual in the xcodebuild invocation below.
#   MAS_PROFILE_EXT      App Store provisioning profile NAME for the .appex
#                        (manual-signing only — see above).
#   MAS_SIGNING_IDENTITY Signing identity override (default:
#                        "Apple Distribution: Craig Hughes (GVYZ6YPF25)").
#                        Automatic signing picks the cert on its own; this
#                        variable is reserved for the manual-signing path.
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
# Configuration.
#
# With automatic signing, the only knob we need is the team ID — xcodebuild
# + the App Store Connect API key handle profile selection. The MAS_PROFILE*
# and MAS_SIGNING_IDENTITY env vars from the manual-signing era are
# documented in the header above as optional overrides for users who want
# to switch CODE_SIGN_STYLE back to Manual, but are not consumed here.
# ---------------------------------------------------------------------------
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
# 4. Archive + export with Apple Distribution via Xcode's automatic signing.
#
# We use the archive + exportArchive flow because distribution signing is
# only wired up by Xcode in the archive context. `-allowProvisioningUpdates`
# lets xcodebuild talk to Apple's API (via the App Store Connect API key
# configured in Xcode → Settings → Accounts) to auto-create the App Group
# identifier, App ID capability links, and App Store provisioning profiles
# for both bundle IDs (${HOST_BUNDLE_ID} and ${EXT_BUNDLE_ID}) on demand.
#
# CODE_SIGN_STYLE=Automatic is explicit (it's the project default too) to
# make the intent obvious. We deliberately do NOT pass
# CODE_SIGN_IDENTITY / PROVISIONING_PROFILE_SPECIFIER — those would apply
# globally to every target in the archive, which is wrong for a host + .appex
# pair where each target needs its own profile.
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
    CODE_SIGN_STYLE=Automatic \
    DEVELOPMENT_TEAM="${TEAM_ID}" \
    || die "xcodebuild archive failed — check the output above for details. \
Most common cause: no App Store Connect API key is configured in \
Xcode → Settings → Accounts, so -allowProvisioningUpdates cannot auto-create \
or fetch App Store profiles for ${HOST_BUNDLE_ID} and ${EXT_BUNDLE_ID}. \
See the 'One-time API key setup' section at the top of this script. \
The 'Apple Distribution: Craig Hughes (GVYZ6YPF25)' cert must also be in \
your login keychain (automatic signing picks the cert but does not install it)."

step "Writing ExportOptions.plist (method=${EXPORT_METHOD}, signingStyle=automatic)"
cat > "${EXPORT_OPTIONS_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key>
    <string>${EXPORT_METHOD}</string>
    <key>signingStyle</key>
    <string>automatic</string>
    <key>teamID</key>
    <string>${TEAM_ID}</string>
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
