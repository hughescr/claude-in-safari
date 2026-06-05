#!/usr/bin/env bash
# upload-to-appstore.sh — Upload a Mac App Store .pkg to App Store Connect
# using the `xcrun altool` API-key authentication path (no app-specific
# password required).
#
# What this script does:
#   1. Loads ASC credentials from ${REPO_ROOT}/.env.local (see contract below).
#   2. Ensures the API key .p8 file is discoverable by altool (copies it to
#      ~/.appstoreconnect/private_keys/ if not already there).
#   3. Resolves the .pkg path: uses the first argument if provided, otherwise
#      globs for a .pkg in the default export directory produced by
#      build-and-upload-to-appstore.sh.
#   4. Validates the .pkg with `xcrun altool --validate-app`.
#   5. Uploads the .pkg with `xcrun altool --upload-app`.
#
# .env.local contract (${REPO_ROOT}/.env.local, gitignored):
#   ASC_KEY_ID=<10-char key id, e.g. 5T8U37C45M>
#   ASC_ISSUER_ID=<issuer UUID, e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx>
#   ASC_KEY_PATH=<absolute path to the AuthKey_<KEY_ID>.p8 file>
#
# altool discovers the .p8 by filename (AuthKey_<KEY_ID>.p8) in one of:
#   ./private_keys, $HOME/private_keys, $HOME/.private_keys,
#   $HOME/.appstoreconnect/private_keys
# This script ensures the file is present in ~/.appstoreconnect/private_keys/.
#
# Usage (from any directory):
#   app/scripts/upload-to-appstore.sh [<path-to.pkg>]
#
#   If no .pkg path is given, the script looks in the default export directory:
#   ${TMPDIR%/}/claude-safari-build/Export-AppStore/
#   Run build-and-upload-to-appstore.sh first (or --no-upload) to produce it.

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
# 1. Load credentials from .env.local.
# ---------------------------------------------------------------------------
ENV_FILE="${REPO_ROOT}/.env.local"
if [[ ! -f "${ENV_FILE}" ]]; then
    die ".env.local not found at ${ENV_FILE}.
Create it with the following three variables:
  ASC_KEY_ID=<10-char key id, e.g. 5T8U37C45M>
  ASC_ISSUER_ID=<issuer UUID>
  ASC_KEY_PATH=<absolute path to the AuthKey_<KEY_ID>.p8 file>"
fi

set -a
# shellcheck source=/dev/null
. "${ENV_FILE}"
set +a

# Validate all three vars are present and non-empty.
MISSING_VARS=()
[[ -z "${ASC_KEY_ID:-}" ]]     && MISSING_VARS+=("ASC_KEY_ID")
[[ -z "${ASC_ISSUER_ID:-}" ]]  && MISSING_VARS+=("ASC_ISSUER_ID")
[[ -z "${ASC_KEY_PATH:-}" ]]   && MISSING_VARS+=("ASC_KEY_PATH")

if [[ ${#MISSING_VARS[@]} -gt 0 ]]; then
    die ".env.local is missing required variable(s): ${MISSING_VARS[*]}.
Expected in ${ENV_FILE}:
  ASC_KEY_ID=<10-char key id>
  ASC_ISSUER_ID=<issuer UUID>
  ASC_KEY_PATH=<absolute path to AuthKey_<KEY_ID>.p8>"
fi

# ---------------------------------------------------------------------------
# 2. Ensure altool can discover the API key .p8 by filename.
#
# altool auto-discovers a file named AuthKey_<KEY_ID>.p8 in one of several
# standard locations; ~/.appstoreconnect/private_keys/ is the most reliable.
# If the expected file is already there, leave it untouched. Otherwise copy
# from ASC_KEY_PATH (which may point to any location the user chose).
# ---------------------------------------------------------------------------
step "Verifying API key discovery path"
DISCOVER_DIR="${HOME}/.appstoreconnect/private_keys"
EXPECTED="${DISCOVER_DIR}/AuthKey_${ASC_KEY_ID}.p8"

if [[ -f "${EXPECTED}" ]]; then
    echo "API key already in place: ${EXPECTED}"
else
    [[ -f "${ASC_KEY_PATH}" ]] \
        || die "ASC_KEY_PATH does not point to a file: ${ASC_KEY_PATH}
Check the value in ${ENV_FILE}."
    mkdir -p "${DISCOVER_DIR}"
    cp "${ASC_KEY_PATH}" "${EXPECTED}"
    echo "Copied API key to: ${EXPECTED}"
fi

# ---------------------------------------------------------------------------
# 3. Resolve the .pkg path.
# ---------------------------------------------------------------------------
step "Resolving .pkg path"
if [[ $# -ge 1 && -n "${1:-}" ]]; then
    PKG_PATH="$1"
    [[ -f "${PKG_PATH}" ]] \
        || die "Explicit .pkg path does not exist: ${PKG_PATH}"
    echo "Using explicit path: ${PKG_PATH}"
else
    BUILD_DIR="${TMPDIR%/}/claude-safari-build"
    EXPORT_DIR="${BUILD_DIR}/Export-AppStore"
    PKG_PATH="$(find "${EXPORT_DIR}" -maxdepth 1 -name '*.pkg' -print -quit 2>/dev/null || true)"
    [[ -n "${PKG_PATH}" && -f "${PKG_PATH}" ]] \
        || die "No .pkg found in ${EXPORT_DIR}.
Run build-and-upload-to-appstore.sh (or build-and-upload-to-appstore.sh --no-upload) first,
or pass an explicit .pkg path as the first argument."
    echo "Found: ${PKG_PATH}"
fi

# ---------------------------------------------------------------------------
# 4. Validate the .pkg.
# ---------------------------------------------------------------------------
step "Validating .pkg with xcrun altool --validate-app"
xcrun altool --validate-app \
    -f "${PKG_PATH}" \
    --type osx \
    --apiKey "${ASC_KEY_ID}" \
    --apiIssuer "${ASC_ISSUER_ID}" \
    || die "altool --validate-app failed — check the output above for details."

# ---------------------------------------------------------------------------
# 5. Upload the .pkg.
# ---------------------------------------------------------------------------
step "Uploading .pkg with xcrun altool --upload-app"
xcrun altool --upload-app \
    -f "${PKG_PATH}" \
    --type osx \
    --apiKey "${ASC_KEY_ID}" \
    --apiIssuer "${ASC_ISSUER_ID}" \
    || die "altool --upload-app failed — check the output above for details."

# ---------------------------------------------------------------------------
# Done.
# ---------------------------------------------------------------------------
echo
echo "================================================================"
echo "  Upload complete: ${PKG_PATH}"
echo "================================================================"
echo
echo "The build will appear in App Store Connect under TestFlight for"
echo "internal testing within a few minutes. Submit for App Review from there."
echo
