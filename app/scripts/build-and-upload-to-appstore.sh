#!/usr/bin/env bash
# build-and-upload-to-appstore.sh — Mac App Store build AND upload: sign with
# Apple Distribution, embed an App Store provisioning profile (auto-fetched by
# Xcode), export a `.pkg`, and upload it to App Store Connect via xcrun altool.
#
# Unlike `build-and-install.sh` (which produces a Developer ID notarized
# `.app` for direct download), this script targets the Mac App Store
# pipeline:
#   - Signing identity:    "Apple Distribution: Craig Hughes (GVYZ6YPF25)"
#   - Provisioning style:  Automatic (xcodebuild + App Store Connect API key
#                          auto-creates / fetches / installs profiles for
#                          both bundle IDs)
#   - Export method:       app-store-connect (Xcode 15+) / app-store (older)
#   - Output:              ${BUILD_DIR}/Export-AppStore/*.pkg
#                          (Xcode derives the basename from CFBundleName,
#                          i.e. "MCP Connector.pkg" with spaces)
#   - Upload:              xcrun altool --upload-app (API-key auth, no
#                          app-specific password required)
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
#   2. App Store Connect API key installed at the path xcodebuild
#      auto-discovers: ~/.appstoreconnect/private_keys/ApiKey_<KEY_ID>.p8.
#      With this in place, `xcodebuild -allowProvisioningUpdates` auto-creates,
#      fetches, and installs App Store provisioning profiles for both the
#      host .app and the embedded .appex on demand. No manual profile
#      creation at developer.apple.com is required. See the "One-time API
#      key setup" section below.
#   3. App record created in App Store Connect for bundle ID
#      com.rungie.claude-in-safari with SKU, primary locale, and pricing.
#      Apple needs the app record to exist before profiles can be resolved.
#   4. bun on PATH (https://bun.sh) and xcodegen (`brew install xcodegen`).
#   5. ASC upload credentials in ${REPO_ROOT}/.env.local (see below).
#
# One-time API key setup (filesystem auto-discovery):
#   a. Sign in to https://appstoreconnect.apple.com → Users and Access →
#      Keys tab (requires Admin role on the team).
#   b. Click the "+" button (labelled "Generate API Key" if the list is
#      empty). Name the key (e.g. "MAS distribution"); pick access role
#      "App Manager" (or "Developer" for minimum privilege — both can
#      fetch profiles). Click Generate.
#   c. The Keys page now lists the new key with a Key ID (10-character
#      string, e.g. 2X9R4HXF34) and shows the Issuer ID (UUID) at the
#      top of the page.
#   d. Click "Download API Key" — Apple only lets you download a given
#      .p8 ONCE. The downloaded filename is already ApiKey_<KEY_ID>.p8;
#      keep that exact name.
#   e. Install it at the path xcodebuild auto-discovers:
#        mkdir -p ~/.appstoreconnect/private_keys
#        mv ~/Downloads/ApiKey_<KEY_ID>.p8 ~/.appstoreconnect/private_keys/
#   f. Done. `xcodebuild -allowProvisioningUpdates` in this script will
#      auto-discover the key at that path and use it to create/fetch/install
#      profiles via Apple's API. No Xcode UI configuration is required.
#
# Alternative: explicit CLI flags (useful for CI / non-interactive contexts).
# This script relies on the auto-discovery path above, but you can also pass
# the key info directly to xcodebuild:
#       xcodebuild ... -allowProvisioningUpdates \
#           -authenticationKeyPath ~/.appstoreconnect/private_keys/ApiKey_<KEY_ID>.p8 \
#           -authenticationKeyID <KEY_ID> \
#           -authenticationKeyIssuerID <ISSUER_UUID>
# The IssuerID is the UUID at the top of the Keys page (shared across all
# keys on the team); the KeyID is the 10-character ID of the specific .p8.
#
# ASC upload credentials (.env.local contract):
#   The uploader (upload-to-appstore.sh, called automatically at the end)
#   reads ${REPO_ROOT}/.env.local for three variables:
#     ASC_KEY_ID=<10-char key id, e.g. 5T8U37C45M>
#     ASC_ISSUER_ID=<issuer UUID>
#     ASC_KEY_PATH=<absolute path to the AuthKey_<KEY_ID>.p8 file>
#   .env.local is gitignored. If it is absent or incomplete, the upload step
#   will die with a clear message. Use --no-upload to skip the upload entirely.
#
# Usage (from any directory):
#   app/scripts/build-and-upload-to-appstore.sh [--no-upload|--build-only]
#
# Flags:
#   --no-upload, --build-only   Build and export the .pkg but skip the upload
#                               to App Store Connect. The .pkg path is printed
#                               at the end for manual upload.
#
# Environment overrides:
#   SKIP_UPLOAD=1               Equivalent to --no-upload (useful for CI).
#   MAS_PROFILE                 App Store provisioning profile NAME for the
#                               host app. Only used if you flip CODE_SIGN_STYLE
#                               back to Manual in the xcodebuild invocation.
#   MAS_PROFILE_EXT             App Store provisioning profile NAME for the
#                               .appex (manual-signing only — see above).
#   MAS_SIGNING_IDENTITY        Signing identity override (default:
#                               "Apple Distribution: Craig Hughes (GVYZ6YPF25)").
#                               Automatic signing picks the cert on its own;
#                               this variable is reserved for the manual path.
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
# Helpers
# ---------------------------------------------------------------------------
step() { echo; echo "==> $*"; }
die()  { echo "error: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Parse CLI flags.
# ---------------------------------------------------------------------------
SKIP_UPLOAD="${SKIP_UPLOAD:-}"  # may already be set in environment
for arg in "$@"; do
    case "${arg}" in
        --no-upload|--build-only)
            SKIP_UPLOAD=1
            ;;
        *)
            die "Unknown argument: ${arg}
Usage: app/scripts/build-and-upload-to-appstore.sh [--no-upload|--build-only]"
            ;;
    esac
done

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
# auto-discovered at ~/.appstoreconnect/private_keys/ApiKey_<KEY_ID>.p8)
# to auto-create the App Group identifier, App ID capability links, and
# App Store provisioning profiles for both bundle IDs (${HOST_BUNDLE_ID}
# and ${EXT_BUNDLE_ID}) on demand.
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
Most common cause: no App Store Connect API key is installed at \
~/.appstoreconnect/private_keys/ApiKey_<KEY_ID>.p8, so \
-allowProvisioningUpdates cannot auto-create or fetch App Store profiles \
for ${HOST_BUNDLE_ID} and ${EXT_BUNDLE_ID}. See the 'One-time API key \
setup' section at the top of this script. The 'Apple Distribution: Craig \
Hughes (GVYZ6YPF25)' cert must also be in your login keychain (automatic \
signing picks the cert but does not install it)."

# ---------------------------------------------------------------------------
# 4a. Empirical private-symbol scan (App Store Guideline 2.5.1 gate).
#     Asserts the built app + embedded appex binaries contain NO
#     responsibility_spawnattrs_setdisclaim (or related private) symbol —
#     the exact thing that got submission ea207308 rejected. Run BEFORE the
#     slow export/upload steps so a regression fails fast. See
#     docs/TCC_RESPONSIBILITY.md §3 / §4 and
#     app/scripts/verify-no-private-symbols.sh.
# ---------------------------------------------------------------------------
step "Scanning for banned private symbols (nm/strings/otool on .app + .appex)"
# The .app lives under Products/Applications/ inside the .xcarchive.
# Glob for exactly one .app rather than hard-coding the CFBundleName.
_APP_GLOB=("${ARCHIVE_PATH}/Products/Applications/"*.app)
if [[ "${#_APP_GLOB[@]}" -ne 1 || ! -d "${_APP_GLOB[0]}" ]]; then
    die "Expected exactly one .app under ${ARCHIVE_PATH}/Products/Applications/ \
but found ${#_APP_GLOB[@]}. Cannot run private-symbol scan."
fi
_ARCHIVED_APP="${_APP_GLOB[0]}"
bash "${SCRIPT_DIR}/verify-no-private-symbols.sh" "${_ARCHIVED_APP}" \
    || die "Private-symbol scan failed — see output above. \
Do NOT submit to the App Store. (docs/TCC_RESPONSIBILITY.md §3)"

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
#
# Xcode derives the .pkg basename from CFBundleName (currently "MCP
# Connector", with spaces), so don't hard-code it — glob for any .pkg in the
# export dir and pick the first one (there should only be one).
# ---------------------------------------------------------------------------
step "Verifying exported .pkg"
PKG_PATH="$(find "${EXPORT_DIR}" -maxdepth 1 -name '*.pkg' -print -quit)"
[[ -n "${PKG_PATH}" && -f "${PKG_PATH}" ]] \
    || die "No .pkg found in ${EXPORT_DIR}. Expected Xcode to produce one. Check the exportArchive output above."
echo "Found: ${PKG_PATH}"

# Show signing metadata for quick sanity check.
step "Inspecting .pkg signature (pkgutil --check-signature)"
pkgutil --check-signature "${PKG_PATH}" || true

# ---------------------------------------------------------------------------
# 6. Upload to App Store Connect (or print manual instructions if skipped).
# ---------------------------------------------------------------------------
echo
echo "================================================================"
echo "  Mac App Store .pkg ready:"
echo "    ${PKG_PATH}"
echo "================================================================"

if [[ -n "${SKIP_UPLOAD}" ]]; then
    echo
    echo "Upload skipped (--no-upload / SKIP_UPLOAD set)."
    echo
    echo "To upload manually, use one of:"
    echo
    echo "  Option A (API key, recommended — run the uploader script):"
    echo "    app/scripts/upload-to-appstore.sh '${PKG_PATH}'"
    echo "    (Requires \${REPO_ROOT}/.env.local with ASC_KEY_ID, ASC_ISSUER_ID,"
    echo "     ASC_KEY_PATH — see upload-to-appstore.sh header for details.)"
    echo
    echo "  Option B (Transporter.app, drag-and-drop GUI from the Mac App Store)."
    echo
    echo "  Option C (Xcode → Window → Organizer → Archives → Distribute App)."
    echo
    echo "After upload, the build appears in App Store Connect under TestFlight"
    echo "for internal testing. Submit for App Review from there."
else
    echo
    "${SCRIPT_DIR}/upload-to-appstore.sh" "${PKG_PATH}"
fi
