#!/usr/bin/env zsh
set -e

# Pick up homebrew (Apple Silicon and Intel) and macports so we get a
# modern `git` and a `date` that knows %N. Falls back to system tools.
export PATH="/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:${PATH}"

# `git describe` walks parents looking for `.git`, so cd-ing into the
# Xcode project dir is enough — git finds the repo root one level up.
cd "${PROJECT_DIR}"

# Version string: prefer `git describe --tags --dirty` so a dirty tree
# is visible in the bundle. Fall back to a short hash, then to a
# literal "0.0.0-unknown" so a tarball checkout still produces a valid
# build (the App Store rejects empty CFBundleShortVersionString).
GIT_REVISION=$(git describe --tags --dirty 2>/dev/null \
            || git rev-parse --short=8 HEAD 2>/dev/null \
            || echo "0.0.0-unknown")

# Configuration suffix for non-Release builds so we can tell at a
# glance whether a copy is dev or release.
[ "${CONFIGURATION}" != "Release" ] && DEV_SUFFIX="-${CONFIGURATION}"

# CFBundleVersion must be monotonic per App Store rules AND must match
# between the host app and its embedded extension (otherwise
# embeddedBinaryValidationUtility warns and the App Store rejects).
# We compute the timestamp once per xcodebuild invocation and cache
# it in a marker file under the shared intermediates directory
# (OBJROOT) so both targets' postBuildScripts see the same value.
# Stale markers from previous builds are filtered by mtime — anything
# older than 60s is recomputed so a re-run produces a fresh stamp.
BUILD_DATESTAMP_MARKER="${OBJROOT}/.build-datestamp"
MARKER_AGE=999
if [ -f "${BUILD_DATESTAMP_MARKER}" ]; then
    # Use /usr/bin/stat explicitly: a homebrew GNU coreutils install on
    # PATH would shadow BSD stat with a different `-f` semantics.
    MARKER_MTIME=$(/usr/bin/stat -f '%m' "${BUILD_DATESTAMP_MARKER}")
    NOW=$(date +%s)
    MARKER_AGE=$(( NOW - MARKER_MTIME ))
fi
if [ ${MARKER_AGE} -lt 60 ]; then
    BUILD_DATESTAMP=$(<"${BUILD_DATESTAMP_MARKER}")
else
    # Nanosecond-resolution timestamp truncated to 17 chars (App Store
    # limit is 18). The `tr 'N' '0'` pads the literal `N` if `date`
    # lacks %N (BSD date does not), preserving monotonicity to second
    # resolution.
    BUILD_DATESTAMP=$(date +'%Y.%m.%d%H%M%S%N' | tr 'N' '0' | cut -c1-17)
    mkdir -p "${OBJROOT}"
    print -r -- "${BUILD_DATESTAMP}" > "${BUILD_DATESTAMP_MARKER}"
fi

INFO_PLIST="${BUILT_PRODUCTS_DIR}/${INFOPLIST_PATH}"

echo "Setting CFBundleShortVersionString=${GIT_REVISION}${DEV_SUFFIX}"
echo "Setting CFBundleVersion=${BUILD_DATESTAMP}"
defaults write "${INFO_PLIST}" CFBundleShortVersionString "${GIT_REVISION}${DEV_SUFFIX}"
defaults write "${INFO_PLIST}" CFBundleVersion "${BUILD_DATESTAMP}"
