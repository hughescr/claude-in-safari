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
#   4. Rust through rustup (https://rustup.rs or `brew install rustup`), for
#      the gif_creator encoder that `bun run build` compiles to WebAssembly;
#      the build finds cargo in ~/.cargo/bin or Homebrew's rustup when it is
#      not on PATH.
#
# Usage (from any directory):
#   app/scripts/build-and-install.sh [--skip-clean] [--reset-tcc] [--allow-dirty] [--yes]
#   app/scripts/build-and-install.sh --dry-run-processes
#
# Flags:
#   --skip-clean   Skip the pre-build LaunchServices stale-registration
#                  cleanup (useful for CI or a known-clean machine).
#   --reset-tcc    Also reset TCC consent for AppleEvents + Accessibility
#                  after install (use when consent was attributed to a stale
#                  build artifact; the app will re-prompt on next tool call).

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------
SKIP_CLEAN=0
RESET_TCC=0
ALLOW_DIRTY=0
ASSUME_YES=0
DRY_RUN_PROCESSES=0

usage() {
    cat <<'USAGE'
Usage: app/scripts/build-and-install.sh [OPTIONS]

Options:
  --allow-dirty  Allow an already-dirty source tree (not a reproducible release).
                 Generator changes during the build still cause an error.
  --yes          Approve closing the listed browser/connector processes without a prompt.
  --dry-run-processes
                 List what would be closed and exit without building or stopping anything.
  --skip-clean   Skip the pre-build LaunchServices stale-registration cleanup.
                 Useful in CI environments or when you know your machine is clean.
  --reset-tcc    (OPTIONAL — off by default) After installing, reset TCC consent
                 decisions for the Apple Events and Accessibility permissions.
                 Use this if the System Settings → Privacy prompt attributed consent
                 to a stale build copy.
                   tccutil reset AppleEvents com.rungie.claude-in-safari
                   tccutil reset Accessibility com.rungie.claude-in-safari
                 After resetting, the app will re-request consent on the next tool
                 call that exercises AppleEvents or Accessibility (resize_window,
                 computer, etc.).
  --help, -h     Show this help message and exit.
USAGE
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --skip-clean)  SKIP_CLEAN=1; shift ;;
            --reset-tcc)   RESET_TCC=1; shift ;;
            --allow-dirty) ALLOW_DIRTY=1; shift ;;
            --yes)        ASSUME_YES=1; shift ;;
            --dry-run-processes) DRY_RUN_PROCESSES=1; shift ;;
            --help|-h)    usage; exit 0 ;;
            *)            echo "error: unknown flag: $1" >&2; usage >&2; exit 1 ;;
        esac
    done
}

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"

step() { echo; echo "==> $*"; }
die()  { echo "error: $*" >&2; exit 1; }

# Timeouts are poll counts, so tests can set the interval to zero without sleeping.
PROCESS_POLL_SECONDS="${INSTALL_PROCESS_POLL_SECONDS:-1}"
PROCESS_WAIT_POLLS="${INSTALL_PROCESS_WAIT_POLLS:-10}"
PROCESS_MAX_ATTEMPTS="${INSTALL_PROCESS_MAX_ATTEMPTS:-5}"
BROWSER_QUIT_TIMEOUT_SECONDS="${INSTALL_BROWSER_QUIT_TIMEOUT_SECONDS:-5}"
REGISTRATION_MAX_ATTEMPTS="${INSTALL_REGISTRATION_MAX_ATTEMPTS:-10}"
INSTALL_PATH="/Applications/MCP Connector.app"
INSTALL_APPEX_PATH="${INSTALL_PATH}/Contents/PlugIns/Extension.appex"
REGISTRATION_POLL_SECONDS="${INSTALL_REGISTRATION_POLL_SECONDS:-1}"
CLOSED_PROCESSES=()
PROCESS_PIDS=()
PROCESS_KINDS=()
PROCESS_COMMANDS=()
PROCESS_PARENTS=()
PROCESS_EXECUTABLES=()
PROCESS_SCOPES=()

source_fingerprint() (
    set -o pipefail
    cd "$REPO_ROOT" || return 1
    {
        git status --porcelain || return 1
        git diff --binary HEAD || return 1
        git ls-files --others --exclude-standard -z | while IFS= read -r -d '' path; do
            if [[ -L "$path" || ! -f "$path" ]]; then
                echo "error: cannot fingerprint untracked path '$path': directory, symlink, or nested repository. Commit/remove it or add an explicit ignore rule before building." >&2
                return 1
            fi
            git hash-object -- "$path" 2>/dev/null || {
                echo "error: cannot fingerprint untracked file '$path'; check its readability before building." >&2
                return 1
            }
        done
    } | git hash-object --stdin
)

capture_source_identity() {
    GIT_VERSION="$(git describe --tags --dirty 2>/dev/null)" || die "Cannot determine a git version. Ensure this checkout has a reachable release tag (fetch/create tags), then retry."
    GIT_REVISION="$(git rev-parse HEAD)" || die "Cannot read the source revision."
    DISPLAY_VERSION="$GIT_VERSION"
    local untracked
    untracked="$(git ls-files --others --exclude-standard)" || die "Cannot list untracked source files."
    [[ -z "$untracked" ]] || DISPLAY_VERSION+="+untracked"
}

assert_source_unchanged() {
    local phase="$1" fingerprint
    fingerprint="$(source_fingerprint)" || die "Source fingerprint failed ${phase}; fix the paths listed above before rebuilding."
    if [[ "$fingerprint" != "$INITIAL_FINGERPRINT" ]]; then
        echo "Source status ${phase}:" >&2
        git -C "$REPO_ROOT" status --short >&2
        git -C "$REPO_ROOT" diff --name-only HEAD >&2
        die "Build changed source files ${phase}. Commit/fix generator drift, then rebuild; --allow-dirty does not bypass this check."
    fi
}

bundle_short_version() {
    /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/Contents/Info.plist"
}

assert_exported_identity() {
    assert_source_unchanged "after archive/export, before notarization"
    [[ "$(git rev-parse HEAD)" == "$GIT_REVISION" ]] || die "HEAD moved during the build; rebuild the checked-out version before notarizing."
    local bundle version
    for bundle in "$APP_PATH" "$APPEX_PATH"; do
        version="$(bundle_short_version "$bundle")" || die "Cannot read exported version at $bundle."
        [[ "$version" == "$GIT_VERSION" ]] || die "Exported version '$version' at '$bundle' does not match starting git version '$GIT_VERSION'. Source/version changed during the build; refusing notarization."
    done
}

# Follow ancestors to show a shim's client, not just its shell/helper process.
parent_client() {
    local pid="$1" parent command depth fallback=""
    for ((depth = 0; depth < 12; depth++)); do
        parent="$(ps -p "$pid" -o ppid= 2>/dev/null)" || break
        parent="${parent//[[:space:]]/}"
        [[ "$parent" =~ ^[0-9]+$ && "$parent" -gt 1 ]] || break
        command="$(ps -p "$parent" -o comm= 2>/dev/null)" || break
        if [[ "$command" == *.app/Contents/* ]]; then
            command="${command%%.app/Contents/*}"
            printf '%s (PID %s)' "${command##*/}" "$parent"
            return
        fi
        if [[ "$depth" -eq 0 ]]; then
            fallback="${command##*/} (PID ${parent})"
        fi
        pid="$parent"
    done
    printf '%s' "$fallback"
}

is_browser() {
    [[ "$1" == Safari || "$1" == "Safari Technology Preview (potential extension host)" ]]
}

enumerate_processes() {
    PROCESS_PIDS=(); PROCESS_KINDS=(); PROCESS_COMMANDS=(); PROCESS_PARENTS=()
    PROCESS_EXECUTABLES=(); PROCESS_SCOPES=()
    local snapshot current_uid pid uid command executable kind parent scope
    # Enumerate executable identities, not argv: symlinks / exec -a can make
    # a pgrep full-command prefilter miss otherwise relevant processes.
    snapshot="$(ps -axww -o pid=,uid=,comm=)" || die "ps failed; cannot safely enumerate running processes."
    current_uid="$(id -u)"
    while read -r pid uid executable; do
        [[ "$pid" =~ ^[0-9]+$ && "$uid" == "$current_uid" ]] || continue
        if [[ -L "$executable" ]]; then
            executable="$(realpath "$executable")" || continue
        fi
        scope="installed"
        case "$executable" in
            */Safari.app/Contents/MacOS/Safari) kind="Safari" ;;
            */Safari\ Technology\ Preview.app/Contents/MacOS/Safari\ Technology\ Preview) kind="Safari Technology Preview (potential extension host)" ;;
            */MCP\ Connector.app/Contents/PlugIns/Extension.appex/Contents/MacOS/Extension) kind="Safari Web Extension" ;;
            */MCP\ Connector.app/Contents/MacOS/MCP\ Connector) kind="MCP Connector" ;;
            *) continue ;;
        esac
        command="$(ps -ww -p "$pid" -o command= 2>/dev/null)" || continue
        if [[ "$kind" == "MCP Connector" ]]; then
            if [[ " $command " == *" --worker "* ]]; then
                kind="launchd worker"
            else
                parent="$(ps -p "$pid" -o ppid= 2>/dev/null)" || continue
                if [[ "${parent//[[:space:]]/}" == 1 ]]; then
                    kind="MCP Connector app UI"
                else
                    kind="MCP Connector stdio shim / app"
                fi
            fi
        fi
        if ! is_browser "$kind" && [[ "$executable" != /Applications/MCP\ Connector.app/* ]]; then
            scope="other"
        fi
        PROCESS_PIDS+=("$pid")
        PROCESS_KINDS+=("$kind")
        PROCESS_COMMANDS+=("$command")
        PROCESS_EXECUTABLES+=("$executable")
        PROCESS_SCOPES+=("$scope")
        PROCESS_PARENTS+=("$(parent_client "$pid")")
    done <<< "$snapshot"
}

list_processes() {
    local i scope
    if [[ "${#PROCESS_PIDS[@]}" -eq 0 ]]; then
        echo "  No running browser/connector processes found."
        return
    fi
    for scope in installed other; do
        if [[ "$scope" == installed ]]; then
            echo "  Browser hosts and /Applications connector processes:"
        else
            echo "  Non-/Applications connector processes (other builds/test hosts; also stopped if approved):"
        fi
        for ((i = 0; i < ${#PROCESS_PIDS[@]}; i++)); do
            [[ "${PROCESS_SCOPES[$i]}" == "$scope" ]] || continue
            printf '    PID %s — %s' "${PROCESS_PIDS[$i]}" "${PROCESS_KINDS[$i]}"
            [[ -z "${PROCESS_PARENTS[$i]}" ]] || printf ' — parent client: %s' "${PROCESS_PARENTS[$i]}"
            printf '\n      %s\n      executable: %s\n' "${PROCESS_COMMANDS[$i]}" "${PROCESS_EXECUTABLES[$i]}"
        done
    done
}

# Predicate seams cover both terminal descriptors without needing a pty.
# Requiring stdout too avoids a hidden prompt when output is piped to tee.
fd_is_tty() { [[ -t "$1" ]]; }
stdin_is_tty() { fd_is_tty 0 && fd_is_tty 1; }

approve_process_shutdown() {
    [[ "$ASSUME_YES" -eq 1 ]] && return 0
    stdin_is_tty || die "Processes must be closed before installing. Re-run on a TTY to approve, or pass --yes."
    local answer
    printf 'Quit these browser hosts and stop connector processes (TERM, then KILL if needed)? [y/N] '
    IFS= read -r answer || answer=""
    case "$answer" in
        y|Y|yes|YES) return 0 ;;
        *) die "Install cancelled; no processes were stopped. Re-run the installer when ready." ;;
    esac
}

validate_install_settings() {
    local value
    for value in "$PROCESS_WAIT_POLLS" "$PROCESS_MAX_ATTEMPTS" "$BROWSER_QUIT_TIMEOUT_SECONDS" "$REGISTRATION_MAX_ATTEMPTS"; do
        [[ "$value" =~ ^[1-9][0-9]*$ ]] || die "Install wait/retry/Apple Event timeout counts must be positive integers."
    done
    for value in "$PROCESS_POLL_SECONDS" "$REGISTRATION_POLL_SECONDS"; do
        [[ "$value" =~ ^[0-9]+([.][0-9]+)?$ ]] || die "Install poll intervals must be non-negative numbers."
    done
}

preflight_install_processes() {
    validate_install_settings
    enumerate_processes
    if [[ "${#PROCESS_PIDS[@]}" -gt 0 && "$ASSUME_YES" -ne 1 ]] && ! stdin_is_tty; then
        list_processes
        die "Running processes require shutdown approval, but stdin/stdout are not both TTYs. Re-run interactively or pass --yes before building/notarizing."
    fi
}

process_wait() { sleep "$PROCESS_POLL_SECONDS"; }
registration_wait() { sleep "$REGISTRATION_POLL_SECONDS"; }
verify_registration_once() { bash "${SCRIPT_DIR}/clean-registrations.sh" --verify-only; }
# clean-registrations.sh --verify-only exits 3 (expected registration missing)
# or 4 (missing and stale) when the /Applications app/appex is absent from
# LaunchServices or pluginkit; 1 means stale registrations / unreadable registry.
registration_status_has_missing() { [[ "$1" -eq 3 || "$1" -eq 4 ]]; }
registration_status_has_stale() { [[ "$1" -ne 3 ]]; }
# Ask PlugInKit to add the installed appex explicitly (lsregister alone does not
# make pluginkit see it). Best-effort: the verify loop is the real gate.
register_installed_appex() {
    [[ -d "$INSTALL_APPEX_PATH" ]] || return 0
    echo "Registering ${INSTALL_APPEX_PATH} with pluginkit"
    pluginkit -a "$INSTALL_APPEX_PATH" \
        || echo "warning: pluginkit -a failed; relying on app launch / discovery to register the extension." >&2
}
# Launching the app is known to make PlugInKit discover its appex. -g keeps it
# in the background and -j launches it hidden; it never takes focus from the user.
launch_installed_app_hidden() {
    echo "Expected registration missing; launching ${INSTALL_PATH} hidden in the background to trigger discovery."
    open -g -j "$INSTALL_PATH" \
        || echo "warning: could not launch ${INSTALL_PATH}; launch it manually once." >&2
}
registration_failure_message() {
    local status="$1" msg="Installed, but registration verification failed after ${REGISTRATION_MAX_ATTEMPTS} attempts."
    if registration_status_has_missing "$status"; then
        msg+=" The expected /Applications app/appex registration never appeared (a hidden launch of the app was tried): launch '${INSTALL_PATH}' once, then re-check with: pluginkit -m -A -v -i com.rungie.claude-in-safari.Extension."
    fi
    if registration_status_has_stale "$status"; then
        msg+=" Resolve stale registrations (run app/scripts/clean-registrations.sh) before reconnecting."
    fi
    msg+=" Any --reset-tcc request was NOT performed."
    printf '%s' "$msg"
}
# These directories were explicitly recreated by this invocation before
# archive/export. Never delete other discovered dev/test products.
remove_created_build_products() { rm -rf "$ARCHIVE_PATH" "$EXPORT_DIR"; }
verify_installed_registrations() {
    local attempt status=1 launched=0
    for ((attempt = 1; attempt <= REGISTRATION_MAX_ATTEMPTS; attempt++)); do
        status=0
        verify_registration_once || status=$?
        [[ "$status" -ne 0 ]] || return 0
        # Only a missing expected registration triggers the one-shot hidden
        # launch; never when the appex is already registered.
        if [[ "$launched" -eq 0 ]] && registration_status_has_missing "$status"; then
            launched=1
            launch_installed_app_hidden
        fi
        [[ "$attempt" -ge "$REGISTRATION_MAX_ATTEMPTS" ]] || registration_wait
    done
    die "$(registration_failure_message "$status")"
}

verify_then_reset_tcc() {
    verify_installed_registrations
    # Do not erase consent while registration election is still ambiguous.
    if [[ "$RESET_TCC" -eq 1 ]]; then
        step "Resetting TCC consent for Apple Events and Accessibility (--reset-tcc)"
        echo "Resetting: tccutil reset AppleEvents com.rungie.claude-in-safari"
        tccutil reset AppleEvents com.rungie.claude-in-safari 2>/dev/null || \
            echo "warning: tccutil reset AppleEvents failed (may require sudo on some systems)" >&2
        echo "Resetting: tccutil reset Accessibility com.rungie.claude-in-safari"
        tccutil reset Accessibility com.rungie.claude-in-safari 2>/dev/null || \
            echo "warning: tccutil reset Accessibility failed (may require sudo on some systems)" >&2
        echo "TCC consent reset. The app will re-prompt for Apple Events and Accessibility"
        echo "permissions on the next tool call that requires them (resize_window, computer, etc.)."
    fi
}

quit_browser_if_running() {
    local index="$1" browser="$2" current
    current="$(ps -ww -p "${PROCESS_PIDS[$index]}" -o comm= 2>/dev/null)" || return 0
    [[ "$current" == "${PROCESS_EXECUTABLES[$index]}" ]] || return 0
    osascript -e "with timeout of ${BROWSER_QUIT_TIMEOUT_SECONDS} seconds" \
        -e "quit app \"${browser}\"" -e 'end timeout' || true
}

# Never signal a reused PID whose command no longer matches the snapshot.
# `builtin kill` deliberately avoids trusting a third-party kill executable.
signal_connector_processes() {
    local signal="$1" i current
    for ((i = 0; i < ${#PROCESS_PIDS[@]}; i++)); do
        if is_browser "${PROCESS_KINDS[$i]}"; then continue; fi
        current="$(ps -ww -p "${PROCESS_PIDS[$i]}" -o command= 2>/dev/null)" || continue
        [[ "$current" == "${PROCESS_COMMANDS[$i]}" ]] || continue
        echo "  SIG${signal}: ${PROCESS_KINDS[$i]} (PID ${PROCESS_PIDS[$i]})"
        builtin kill "-$signal" "${PROCESS_PIDS[$i]}" 2>/dev/null || true
    done
}

wait_for_browser_quit() {
    local poll i found
    for ((poll = 0; poll < PROCESS_WAIT_POLLS; poll++)); do
        enumerate_processes
        found=0
        for ((i = 0; i < ${#PROCESS_PIDS[@]}; i++)); do
            if is_browser "${PROCESS_KINDS[$i]}"; then found=1; fi
        done
        [[ "$found" -eq 1 ]] || return 0
        process_wait
    done
    list_processes
    die "A browser did not quit in time (possibly an unsaved-work dialog). Quit it manually and retry; it was not force-killed."
}

prepare_install_processes() {
    local i attempt poll
    validate_install_settings
    step "Checking running browser and MCP Connector processes"
    enumerate_processes
    list_processes
    if [[ "${#PROCESS_PIDS[@]}" -gt 0 ]]; then
        approve_process_shutdown
        for ((i = 0; i < ${#PROCESS_PIDS[@]}; i++)); do
            CLOSED_PROCESSES+=("${PROCESS_KINDS[$i]} (PID ${PROCESS_PIDS[$i]})")
            case "${PROCESS_KINDS[$i]}" in
                Safari) quit_browser_if_running "$i" Safari ;;
                Safari\ Technology\ Preview*) quit_browser_if_running "$i" 'Safari Technology Preview' ;;
            esac
        done
        wait_for_browser_quit
        echo "MCP clients (Claude Desktop, ChatGPT, Claude Code /mcp) will need to reconnect."
    fi
    # Unload even an idle job: otherwise the next client can demand-launch the
    # old worker during replacement. bootout is harmless for an unloaded job.
    launchctl bootout "gui/$(id -u)/com.rungie.claude-in-safari.worker" 2>/dev/null || true
    for ((attempt = 1; attempt <= PROCESS_MAX_ATTEMPTS; attempt++)); do
        enumerate_processes
        [[ "${#PROCESS_PIDS[@]}" -gt 0 ]] || return 0
        # A browser relaunched by its user must not be killed under old consent.
        for ((i = 0; i < ${#PROCESS_PIDS[@]}; i++)); do
            if is_browser "${PROCESS_KINDS[$i]}"; then
                die "A browser reopened during install preparation. Close it and retry."
            fi
        done
        # If nothing was running at the consent check, a process can still race
        # in afterwards. Obtain approval before the first actual termination.
        if [[ "${#CLOSED_PROCESSES[@]}" -eq 0 ]]; then
            list_processes
            approve_process_shutdown
        fi
        for ((i = 0; i < ${#PROCESS_PIDS[@]}; i++)); do
            CLOSED_PROCESSES+=("${PROCESS_KINDS[$i]} (PID ${PROCESS_PIDS[$i]})")
        done
        signal_connector_processes TERM
        for ((poll = 0; poll < PROCESS_WAIT_POLLS; poll++)); do
            process_wait
            enumerate_processes
            [[ "${#PROCESS_PIDS[@]}" -gt 0 ]] || return 0
        done
        signal_connector_processes KILL
        process_wait
        # Re-check immediately before the caller's rm/ditto window. An appex
        # that respawns is retried, not mistaken for an app the user forgot.
    done
    enumerate_processes
    if [[ "${#PROCESS_PIDS[@]}" -gt 0 ]]; then
        list_processes
        for ((i = 0; i < ${#PROCESS_PIDS[@]}; i++)); do
            [[ "${PROCESS_KINDS[$i]}" == "Safari Web Extension" ]] || die "Processes keep respawning after ${PROCESS_MAX_ATTEMPTS} attempts. Disconnect MCP clients and re-run the installer."
        done
        # ExtensionKit may relaunch an appex even with both browsers closed.
        # Do not strand an already-notarized install on that system behavior.
        echo "warning: only the system-respawned appex remains; stopping it once more and replacing immediately." >&2
        signal_connector_processes KILL
    fi
}

# Functions can be sourced by a test harness without building or installing.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
    return 0
fi
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "$REPO_ROOT"
parse_args "$@"
if [[ "$DRY_RUN_PROCESSES" -eq 1 ]]; then
    step "Dry run: would close these processes immediately before install"
    enumerate_processes
    list_processes
    echo "No build, shutdown, registration change, or installation performed."
    exit 0
fi

capture_source_identity
step "Building MCP Connector ${DISPLAY_VERSION}"
INITIAL_STATUS="$(git status --porcelain)"
if [[ -n "$INITIAL_STATUS" && "$ALLOW_DIRTY" -ne 1 ]]; then
    printf '%s\n' "$INITIAL_STATUS" >&2
    die "Source tree is not clean. Commit changes first, or use --allow-dirty for a non-reproducible development build."
fi
[[ "$ALLOW_DIRTY" -ne 1 ]] || echo "warning: --allow-dirty permits non-reproducible source changes."
preflight_install_processes
INITIAL_FINGERPRINT="$(source_fingerprint)" || die "Cannot fingerprint the source tree; fix the paths listed above before building."

# ---------------------------------------------------------------------------
# clean_stale_registrations — remove all LaunchServices entries for the
# bundle IDs com.rungie.claude-in-safari and
# com.rungie.claude-in-safari.Extension except the canonical
# /Applications/MCP Connector.app install.
#
# Unregistering is reversible. The cleaner never deletes discovered bundles;
# only this installer's explicitly recreated archive/export outputs may be
# deleted, after copying, to prevent those outputs being re-registered.
# ---------------------------------------------------------------------------
clean_stale_registrations() {
    step "Cleaning stale LaunchServices registrations (pre-build)"
    if bash "${SCRIPT_DIR}/clean-registrations.sh" --unregister-only; then
        echo "Stale registration sweep complete; final verification follows install."
    else
        echo "warning: pre-build registration sweep could not complete; mandatory post-install verification still applies." >&2
    fi
}

# ---------------------------------------------------------------------------
# 0. Pre-build: clean stale LaunchServices registrations so that only the
#    canonical /Applications copy claims our bundle IDs after install.
#    This prevents TCC from attributing consent to a stale build artifact
#    (the bug that caused the 3-hour debugging session on 2026-05-14).
# ---------------------------------------------------------------------------
if [[ "$SKIP_CLEAN" -eq 0 ]]; then
    clean_stale_registrations
else
    echo "(--skip-clean: skipping pre-build LaunchServices cleanup)"
fi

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

assert_source_unchanged 'after bun run build / xcodegen generate'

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
APP_PATH="${EXPORT_DIR}/MCP Connector.app"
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
step "Checking source and exported app/appex versions before notarization"
assert_exported_identity

step "Verifying code signature (codesign --verify --deep --strict)"
codesign --verify --deep --strict --verbose=2 "${APP_PATH}" \
    || die "Signature verification failed for ${APP_PATH}"
codesign --verify --deep --strict --verbose=2 "${APPEX_PATH}" \
    || die "Signature verification failed for ${APPEX_PATH}"

step "Confirming Developer ID signature"
SIGNING_INFO="$(codesign -dvvv "${APP_PATH}" 2>&1)"
if ! grep -q "Authority=Developer ID Application:" <<<"${SIGNING_INFO}"; then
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
if ! grep -q "com.apple.security.application-groups" <<<"${APPEX_PROFILE_XML}"; then
    echo "Profile entitlements:" >&2
    echo "${APPEX_PROFILE_XML}" | sed -n '/<key>Entitlements<\/key>/,/<\/dict>/p' >&2
    die "Extension's profile does not authorize com.apple.security.application-groups. \
Enable App Groups capability for bundle ID com.rungie.claude-in-safari.Extension at \
developer.apple.com → Identifiers, link it to group.com.rungie.claude-in-safari, then re-run."
fi
echo "Profile authorizes App Groups"

# ---------------------------------------------------------------------------
# 6a. Empirical private-symbol scan.
#     Asserts the built app + embedded appex binaries contain NO
#     responsibility_spawnattrs_setdisclaim (or related private) symbol.
#     Run BEFORE the slow notary round-trip so a regression fails fast. See
#     docs/TCC_RESPONSIBILITY.md §3 / §4 and app/scripts/verify-no-private-symbols.sh.
# ---------------------------------------------------------------------------
step "Scanning for banned private symbols (nm/strings/otool on .app + .appex)"
bash "${SCRIPT_DIR}/verify-no-private-symbols.sh" "${APP_PATH}" \
    || die "Private-symbol scan failed — see output above. Do NOT install this build. (docs/TCC_RESPONSIBILITY.md §3)"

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
if ! grep -q "status: Accepted" <<<"${NOTARY_OUTPUT}"; then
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
# 10–12. Consent + shutdown AFTER the slow notary round-trip. Keep the final
# process re-check adjacent to replacement; never re-check/fail on appex
# respawns after the new copy has been installed.
# ---------------------------------------------------------------------------
step "Preparing to install ${DISPLAY_VERSION} to ${INSTALL_PATH}"
prepare_install_processes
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

# Unregister all discovered build-dir paths reversibly. Delete only our own
# archive/export outputs, which were explicitly recreated above.
step "Unregistering this build's archive/export app and appex products"
if [[ -x "${LSREGISTER}" ]]; then
    while IFS= read -r -d '' bundle; do
        echo "  lsregister -u: ${bundle}"
        "${LSREGISTER}" -u "${bundle}" 2>/dev/null || true
    done < <(find "${BUILD_DIR}" \( -name 'MCP Connector.app' -o -name 'Extension.appex' \) \( -type d -o -type l \) -print0)
fi
remove_created_build_products \
    || die "Installed, but could not remove this invocation's archive/export outputs. Check their permissions before reconnecting."
bash "${SCRIPT_DIR}/clean-registrations.sh" --unregister-only \
    || die "Installed, but stale-registration cleanup failed. Run app/scripts/clean-registrations.sh before reconnecting clients."

# ---------------------------------------------------------------------------
# 13. Force LaunchServices to re-register the /Applications copy.
#     Register the parent .app explicitly; also register the embedded .appex
#     directly because unregistering the parent doesn't always cascade.
# ---------------------------------------------------------------------------
step "Refreshing LaunchServices registration for ${INSTALL_PATH}"
if [[ -x "${LSREGISTER}" ]]; then
    "${LSREGISTER}" -f "${INSTALL_PATH}" 2>/dev/null || true
    if [[ -d "${INSTALL_APPEX_PATH}" ]]; then
        "${LSREGISTER}" -f "${INSTALL_APPEX_PATH}" 2>/dev/null || true
    fi
    echo "LaunchServices registration refreshed (app + embedded appex)."
else
    echo "warning: lsregister not found at expected path — skipping registration refresh" >&2
fi

register_installed_appex

step "Verifying only the /Applications app and appex remain registered"
verify_then_reset_tcc

# ---------------------------------------------------------------------------
# Done.
# ---------------------------------------------------------------------------
VERSION="$(/usr/libexec/PlistBuddy \
    -c "Print :CFBundleShortVersionString" \
    "${INSTALL_PATH}/Contents/Info.plist" 2>/dev/null \
    || echo "unknown")"

echo
echo "================================================================"
echo "  MCP Connector ${VERSION} installed to /Applications"
echo "  Git version: ${DISPLAY_VERSION}"
echo "  Notary submission: ${SUBMISSION_ID:-unknown} (Accepted; staple valid)"
echo "================================================================"
echo
echo "Closed / stopped (including respawned processes):"
if [[ "${#CLOSED_PROCESSES[@]}" -gt 0 ]]; then
    printf '  %s\n' "${CLOSED_PROCESSES[@]}" | sort -u
else
    echo "  None were running."
fi
echo "  Worker launchd job bootout requested (also safe if already unloaded)."
echo
echo "Next steps:"
echo "  1. Reopen Safari. In Settings → Extensions, check 'MCP Connector'"
echo "     is enabled. No 'Develop → Allow Unsigned Extensions' toggle is needed."
echo "  2. Reconnect MCP clients (Claude Desktop, ChatGPT, Claude Code /mcp)."
echo "  3. Launch MCP Connector from /Applications for onboarding if needed."
echo "  4. Approve permission prompts for Automation, Accessibility and the"
echo "     background helper ('Allow in Background'). If needed, enable it in"
echo "     System Settings → General → Login Items & Extensions. The worker"
echo "     cannot perform protected work until the required grants are approved."
echo "     See docs/TCC_RESPONSIBILITY.md."
echo
