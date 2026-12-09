#!/usr/bin/env bash
# Source, export and registration gates; all build/OS services are faked.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TEST_DIR="$(mktemp -d "${TMPDIR:?TMPDIR must name a writable temporary directory}/installer-gates.XXXXXX")"
trap 'rm -rf "$TEST_DIR"' EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM
REAL_GIT="$(command -v git)"
export TEST_DIR ROOT REAL_GIT
export TMPDIR="$TEST_DIR/tmp"
mkdir -p "$TEST_DIR/bin" "$TMPDIR" "$TEST_DIR/nested-repo/.git"
printf 'untracked source\n' > "$TEST_DIR/untracked.txt"
ln -s "$TEST_DIR/nested-repo" "$TEST_DIR/source-link"
cat > "$TEST_DIR/bin/git" <<'FAKE'
#!/usr/bin/env bash
set -eu
if [[ "$1" == -C ]]; then shift 2; fi
case "$1" in
  describe)
    [[ "$GATE_MODE" != no-tags ]] || exit 128
    echo v1.2.3 ;;
  rev-parse)
    if [[ "$GATE_MODE" == export-head-moved ]]; then echo revision-new; else echo revision-start; fi ;;
  status)
    if [[ "$GATE_MODE" == untracked* ]]; then echo '?? untracked-fixture'
    elif [[ "$GATE_MODE" == dirty* || -f "$TEST_DIR/generated" ]]; then echo ' M generated-fixture.ts'; fi ;;
  diff)
    if [[ "${2:-}" == --name-only ]]; then echo generated-fixture.ts
    elif [[ -f "$TEST_DIR/generated" ]]; then echo generated-content
    elif [[ "$GATE_MODE" == dirty* ]]; then echo changed-content; fi ;;
  ls-files)
    path=""
    case "$GATE_MODE" in
      untracked-file) path="$TEST_DIR/untracked.txt" ;;
      untracked-dir) path="$TEST_DIR/nested-repo/" ;;
      untracked-symlink) path="$TEST_DIR/source-link" ;;
    esac
    if [[ -n "$path" ]]; then
      if [[ "$*" == *'-z'* ]]; then printf '%s\0' "$path"; else printf '%s\n' "$path"; fi
    fi ;;
  hash-object)
    # Only hash stdin or our untracked temp fixture. Never write git objects.
    [[ "$*" == 'hash-object --stdin' || "$*" == "hash-object -- $TEST_DIR/untracked.txt" ]] || exit 90
    "$REAL_GIT" -C "$ROOT" "$@" ;;
  *) echo "unexpected git call: $*" >&2; exit 90 ;;
esac
FAKE
cat > "$TEST_DIR/bin/id" <<'FAKE'
#!/usr/bin/env bash
echo 501
FAKE
cat > "$TEST_DIR/bin/ps" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  *pid=,uid=,comm=*)
    if [[ "$GATE_MODE" == preflight-* ]]; then
      echo '2147483003 501 /Applications/MCP Connector.app/Contents/MacOS/MCP Connector'
    fi ;;
  *ppid=*) echo 1 ;;
  *command=*|*comm=*) echo '/Applications/MCP Connector.app/Contents/MacOS/MCP Connector' ;;
  *) exit 90 ;;
esac
FAKE
cat > "$TEST_DIR/bin/bun" <<'FAKE'
#!/usr/bin/env bash
echo bun >> "$TEST_DIR/actions"
if [[ "$GATE_MODE" == *drift ]]; then touch "$TEST_DIR/generated"; fi
FAKE
cat > "$TEST_DIR/bin/xcodegen" <<'FAKE'
#!/usr/bin/env bash
echo xcodegen >> "$TEST_DIR/actions"
FAKE
cat > "$TEST_DIR/bin/xcodebuild" <<'FAKE'
#!/usr/bin/env bash
echo xcodebuild >> "$TEST_DIR/actions"
# Do not continue to any signing, notary submission, shutdown or installation.
exit 42
FAKE
cat > "$TEST_DIR/bin/sleep" <<'FAKE'
#!/usr/bin/env bash
[[ "$*" == 0 ]] || { echo 'FAIL nonzero wait attempted' >&2; exit 90; }
echo 'wait 0' >> "$TEST_DIR/verification-actions"
FAKE
cat > "$TEST_DIR/bin/tccutil" <<'FAKE'
#!/usr/bin/env bash
echo "tccutil $*" >> "$TEST_DIR/verification-actions"
FAKE
chmod +x "$TEST_DIR/bin/"*
for mode in dirty clean drift dirty-allowed dirty-drift no-tags untracked-file untracked-dir untracked-symlink preflight-live preflight-yes invalid-count invalid-interval; do
    rm -f "$TEST_DIR/actions" "$TEST_DIR/generated"
    args=(--skip-clean)
    case "$mode" in dirty-allowed|dirty-drift|untracked-*) args+=(--allow-dirty) ;; esac
    [[ "$mode" != preflight-yes ]] || args+=(--yes)
    polls=1; interval=0
    [[ "$mode" != invalid-count ]] || polls=0
    [[ "$mode" != invalid-interval ]] || interval=invalid
    status=0
    GATE_MODE="$mode" INSTALL_PROCESS_WAIT_POLLS="$polls" INSTALL_PROCESS_POLL_SECONDS="$interval" PATH="$TEST_DIR/bin:$PATH" bash "$ROOT/app/scripts/build-and-install.sh" "${args[@]}" </dev/null > "$TEST_DIR/$mode.out" 2>&1 || status=$?
    [[ "$status" -eq 1 ]] || { cat "$TEST_DIR/$mode.out"; echo "FAIL unexpected gate exit: $status" >&2; exit 1; }
    case "$mode" in
        dirty)
            grep -q 'Source tree is not clean' "$TEST_DIR/$mode.out"
            [[ ! -e "$TEST_DIR/actions" ]] ;;
        drift|dirty-drift)
            grep -q 'Build changed source files' "$TEST_DIR/$mode.out"
            grep -q generated-fixture.ts "$TEST_DIR/$mode.out"
            if grep -q xcodebuild "$TEST_DIR/actions"; then echo 'FAIL drift reached archive' >&2; exit 1; fi ;;
        no-tags)
            grep -q 'reachable release tag' "$TEST_DIR/$mode.out"
            [[ ! -e "$TEST_DIR/actions" ]] ;;
        untracked-dir|untracked-symlink)
            grep -q 'cannot fingerprint untracked path' "$TEST_DIR/$mode.out"
            grep -q 'directory, symlink, or nested repository' "$TEST_DIR/$mode.out"
            [[ ! -e "$TEST_DIR/actions" ]] ;;
        preflight-live)
            grep -q 'before building/notarizing' "$TEST_DIR/$mode.out"
            grep -q 'PID 2147483003' "$TEST_DIR/$mode.out"
            [[ ! -e "$TEST_DIR/actions" ]] ;;
        invalid-count|invalid-interval)
            grep -q 'Install .*must be' "$TEST_DIR/$mode.out"
            [[ ! -e "$TEST_DIR/actions" ]] ;;
        *)
            grep -q xcodebuild "$TEST_DIR/actions"
            grep -q 'xcodebuild archive failed' "$TEST_DIR/$mode.out"
            if [[ "$mode" == untracked-file ]]; then grep -q 'Building MCP Connector v1.2.3+untracked' "$TEST_DIR/$mode.out"; fi ;;
    esac
    echo "PASS source/preflight: $mode"
done

cat > "$TEST_DIR/export-tests" <<'HARNESS'
#!/usr/bin/env bash
set -euo pipefail
cd "$TMPDIR"
original_pwd="$PWD"
source "$ROOT/app/scripts/build-and-install.sh" --dry-run-processes
[[ "$PWD" == "$original_pwd" && "$DRY_RUN_PROCESSES" == 0 ]]
REPO_ROOT="$ROOT"
APP_PATH="$TEST_DIR/export-app"
APPEX_PATH="$APP_PATH/Contents/PlugIns/Extension.appex"
GIT_VERSION=v1.2.3
GIT_REVISION=revision-start
INITIAL_FINGERPRINT=stable
source_fingerprint() {
  if [[ "$GATE_MODE" == export-source-drift ]]; then echo changed; else echo stable; fi
}
bundle_short_version() {
  printf '%s\n' "$1" >> "$TEST_DIR/version-reads"
  if [[ "$GATE_MODE" == export-app-mismatch && "$1" == "$APP_PATH" ]] || [[ "$GATE_MODE" == export-appex-mismatch && "$1" == "$APPEX_PATH" ]]; then
    echo v2.0.0
  else
    echo v1.2.3
  fi
}
assert_exported_identity
HARNESS
for mode in export-valid export-source-drift export-head-moved export-app-mismatch export-appex-mismatch; do
  rm -f "$TEST_DIR/version-reads"
  status=0
  GATE_MODE="$mode" PATH="$TEST_DIR/bin:$PATH" bash "$TEST_DIR/export-tests" > "$TEST_DIR/$mode.out" 2>&1 || status=$?
  if [[ "$mode" == export-valid ]]; then
    [[ "$status" -eq 0 && $(wc -l < "$TEST_DIR/version-reads" | tr -d ' ') == 2 ]]
  else
    [[ "$status" -eq 1 ]] || { cat "$TEST_DIR/$mode.out"; exit 1; }
    case "$mode" in
      export-source-drift) grep -q 'before notarization' "$TEST_DIR/$mode.out"; [[ ! -f "$TEST_DIR/version-reads" ]] ;;
      export-head-moved) grep -q 'HEAD moved during the build' "$TEST_DIR/$mode.out"; [[ ! -f "$TEST_DIR/version-reads" ]] ;;
      *) grep -q 'does not match starting git version' "$TEST_DIR/$mode.out" ;;
    esac
  fi
  echo "PASS exported identity: $mode"
done

cat > "$TEST_DIR/election-tests" <<'HARNESS'
#!/usr/bin/env bash
set -euo pipefail
source "$ROOT/app/scripts/build-and-install.sh"
RESET_TCC=1
verify_registration_once() {
  local count
  count=$(cat "$TEST_DIR/verification-count" 2>/dev/null || echo 0)
  count=$((count+1))
  echo "$count" > "$TEST_DIR/verification-count"
  echo "verify $count" >> "$TEST_DIR/verification-actions"
  [[ "$ELECTION_MODE" == lag && "$count" -eq 3 ]]
}
verify_then_reset_tcc
HARNESS
for mode in lag exhausted; do
  rm -f "$TEST_DIR/verification-count" "$TEST_DIR/verification-actions"
  status=0
  ELECTION_MODE="$mode" INSTALL_REGISTRATION_MAX_ATTEMPTS=3 INSTALL_REGISTRATION_POLL_SECONDS=0 PATH="$TEST_DIR/bin:$PATH" bash "$TEST_DIR/election-tests" > "$TEST_DIR/election-$mode.out" 2>&1 || status=$?
  [[ $(cat "$TEST_DIR/verification-count") == 3 ]]
  [[ $(grep -c '^wait 0$' "$TEST_DIR/verification-actions") == 2 ]]
  if [[ "$mode" == lag ]]; then
    [[ "$status" -eq 0 ]]
    printf 'verify 1\nwait 0\nverify 2\nwait 0\nverify 3\ntccutil reset AppleEvents com.rungie.claude-in-safari\ntccutil reset Accessibility com.rungie.claude-in-safari\n' > "$TEST_DIR/election-expected"
    diff -u "$TEST_DIR/election-expected" "$TEST_DIR/verification-actions"
  else
    [[ "$status" -eq 1 ]]
    grep -q 'reset-tcc request was NOT performed' "$TEST_DIR/election-$mode.out"
    if grep -q tccutil "$TEST_DIR/verification-actions"; then echo 'FAIL TCC reset preceded successful verification' >&2; exit 1; fi
  fi
  echo "PASS registration election and TCC ordering: $mode"
done

cat > "$TEST_DIR/registration-tests" <<'HARNESS'
#!/usr/bin/env bash
set -euo pipefail
cd "$TMPDIR"
original_pwd="$PWD"
source "$ROOT/app/scripts/clean-registrations.sh" --verify-only
[[ "$PWD" == "$original_pwd" && "$VERIFY_ONLY" == 0 ]]
VERIFY_ONLY=1
LSREGISTER="$TEST_DIR/lsregister"
cat > "$LSREGISTER" <<'FAKE'
#!/usr/bin/env bash
case "$1" in
    -dump) cat "$TEST_DIR/ls-dump" ;;
    *) printf '%s\n' "$*" >> "$TEST_DIR/ls-actions" ;;
esac
FAKE
cat > "$TEST_DIR/bin/pluginkit" <<'FAKE'
#!/usr/bin/env bash
if [[ "$*" == *'-v'* ]]; then cat "$TEST_DIR/plugin-paths"; else echo '+ com.rungie.claude-in-safari.Extension(1.2.3)'; fi
FAKE
chmod +x "$LSREGISTER" "$TEST_DIR/bin/pluginkit"
export PATH="$TEST_DIR/bin:$PATH"
cat > "$TEST_DIR/ls-dump" <<'DUMP'
bundle id: (0x1)
path:                       /Applications/MCP Connector.app (0x7f68)
name: MCP Connector
teamID: GVYZ6YPF25
identifier:                 com.rungie.claude-in-safari
bundle id: (0x2)
path:                       /Applications/MCP Connector.app/Contents/PlugIns/Extension.appex (0x7f6c)
name: MCP Connector
teamID: GVYZ6YPF25
identifier:                 com.rungie.claude-in-safari.Extension
bundle id: (0x3)
path:                       /not-ours/Fake.app (0x10)
identifier:                 com.rungie.claude-in-safarix
plugin id: (0x4)
identifier:                 com.rungie.claude-in-safari.Extension
DUMP
printf '+ com.rungie.claude-in-safari.Extension(1.2.3)\tUUID\tDATE\t/Applications/MCP Connector.app/Contents/PlugIns/Extension.appex\n (1 plug-in)\n' > "$TEST_DIR/plugin-paths"
verify_registrations > "$TEST_DIR/verify-clean.out"
[[ $(read_ls_paths | wc -l | tr -d ' ') == 2 ]]
echo 'PASS registrations: full dump, plugin record reset, exact IDs, canonical paths'
cp "$TEST_DIR/ls-dump" "$TEST_DIR/ls-original"
tail -n +6 "$TEST_DIR/ls-original" > "$TEST_DIR/ls-dump"
if verify_registrations > "$TEST_DIR/verify-missing.out" 2>&1; then echo 'FAIL missing canonical app accepted' >&2; exit 1; fi
cp "$TEST_DIR/ls-original" "$TEST_DIR/ls-dump"
echo 'PASS registrations: missing canonical app rejected'
cat >> "$TEST_DIR/ls-dump" <<'DUMP'
bundle id: (0x5)
path:                       /stale/Export/MCP Connector.app (0xabcd)
name: MCP Connector
teamID: GVYZ6YPF25
identifier:                 com.rungie.claude-in-safari
DUMP
if verify_registrations > "$TEST_DIR/verify-stale.out" 2>&1; then echo 'FAIL stale LS accepted' >&2; exit 1; fi
grep -q '/stale/Export/MCP Connector.app' "$TEST_DIR/verify-stale.out"
echo 'PASS registrations: stale LS rejected'
cp "$TEST_DIR/ls-original" "$TEST_DIR/ls-dump"
printf '+ com.rungie.claude-in-safari.Extension(1.0)\tUUID\tDATE\t/stale/Extension.appex\n' >> "$TEST_DIR/plugin-paths"
if verify_registrations > "$TEST_DIR/verify-plugin.out" 2>&1; then echo 'FAIL stale plugin accepted' >&2; exit 1; fi
echo 'PASS registrations: stale older pluginkit version rejected'
unregister_bundle '/Applications/MCP Connector.app'
unregister_bundle '/Applications/MCP Connector.app/Contents/PlugIns/Extension.appex'
[[ ! -f "$TEST_DIR/ls-actions" ]]
product="$TMPDIR/csc-build-parallel/MCP Connector.app"
mkdir -p "$product/Contents/PlugIns/Extension.appex"
unregister_bundle "$product/Contents/PlugIns/Extension.appex"
unregister_bundle "$product"
[[ -d "$product/Contents/PlugIns/Extension.appex" ]]
grep -Fxq -- "-u $product/Contents/PlugIns/Extension.appex" "$TEST_DIR/ls-actions"
grep -Fxq -- "-u $product" "$TEST_DIR/ls-actions"
echo 'PASS registrations: canonical protection; other TMPDIR app+appex never deleted'
source "$ROOT/app/scripts/build-and-install.sh"
ARCHIVE_PATH="$TMPDIR/this-run/archive"
EXPORT_DIR="$TMPDIR/this-run/export"
mkdir -p "$ARCHIVE_PATH" "$EXPORT_DIR"
remove_created_build_products
[[ ! -d "$ARCHIVE_PATH" && ! -d "$EXPORT_DIR" && -d "$product/Contents/PlugIns/Extension.appex" ]]
echo 'PASS cleanup: only this invocation archive/export outputs removed'
touch "$TEST_DIR/registration-complete"
HARNESS
bash "$TEST_DIR/registration-tests"
[[ -f "$TEST_DIR/registration-complete" ]]
cat > "$TEST_DIR/source-safety" <<'HARNESS'
#!/usr/bin/env bash
# Deliberately not strict: sourcing a helper must not change caller options.
cd "$TMPDIR" || exit 1
before_pwd="$PWD"
before_options="$-"
source "$ROOT/app/scripts/build-and-install.sh" --help
[[ "$PWD" == "$before_pwd" && "$-" == "$before_options" && "$DRY_RUN_PROCESSES" == 0 ]] || exit 1
source "$ROOT/app/scripts/clean-registrations.sh" --help
[[ "$PWD" == "$before_pwd" && "$-" == "$before_options" && "$VERIFY_ONLY" == 0 ]] || exit 1
[[ "$(set -o | awk '$1 == "pipefail" { print $2 }')" == off ]] || exit 1
touch "$TEST_DIR/source-safe"
HARNESS
bash --noprofile --norc "$TEST_DIR/source-safety"
[[ -f "$TEST_DIR/source-safe" ]]
echo 'PASS sourcing: no cwd, argv, shell-option or OS-service side effects'

# ---------------------------------------------------------------------------
# Missing-vs-stale diagnostics and the register-then-verify flow. The registry
# state is a set of files edited by faked pluginkit/open, never the real OS.
# ---------------------------------------------------------------------------
APP=/Applications/MCP\ Connector.app
APPEX="$APP/Contents/PlugIns/Extension.appex"
export APP APPEX
cat > "$TEST_DIR/registry-lib" <<'LIB'
# Registry states the faked lsregister/pluginkit report. "observed" is the
# exact state seen on macOS 27.2: LS lists only the app; pluginkit prints
# nothing (plain) and the literal "  (no matches)" (-A -v), exiting 0.
reg_observed() {
  cat > "$TEST_DIR/ls-dump" <<DUMP
bundle id: (0x1)
path:                       $APP (0x7f68)
identifier:                 com.rungie.claude-in-safari
DUMP
  : > "$TEST_DIR/pk-plain"
  printf '  (no matches)\n' > "$TEST_DIR/pk-verbose"
}
reg_complete() {
  cat > "$TEST_DIR/ls-dump" <<DUMP
bundle id: (0x1)
path:                       $APP (0x7f68)
identifier:                 com.rungie.claude-in-safari
bundle id: (0x2)
path:                       $APPEX (0x7f6c)
identifier:                 com.rungie.claude-in-safari.Extension
DUMP
  printf '+ com.rungie.claude-in-safari.Extension(2.4.2)\n' > "$TEST_DIR/pk-plain"
  printf '+ com.rungie.claude-in-safari.Extension(2.4.2)\tUUID\tDATE\t%s\n (1 plug-in)\n' "$APPEX" > "$TEST_DIR/pk-verbose"
}
reg_add_stale() {
  printf 'bundle id: (0x9)\npath:                       /stale/Export/MCP Connector.app (0xabcd)\nidentifier:                 com.rungie.claude-in-safari\n' >> "$TEST_DIR/ls-dump"
}
LIB
cat > "$TEST_DIR/bin/pluginkit" <<'FAKE'
#!/usr/bin/env bash
if [[ "$1" == -a ]]; then
  printf 'pluginkit -a %s\n' "$2" >> "$TEST_DIR/actions"
  if [[ "$REG_ON" == pluginkit-a ]]; then source "$TEST_DIR/registry-lib"; reg_complete; fi
  exit 0
fi
if [[ "$*" == *-v* ]]; then cat "$TEST_DIR/pk-verbose"; else cat "$TEST_DIR/pk-plain"; fi
FAKE
cat > "$TEST_DIR/bin/open" <<'FAKE'
#!/usr/bin/env bash
printf 'open %s\n' "$*" >> "$TEST_DIR/actions"
if [[ "$REG_ON" == open ]]; then source "$TEST_DIR/registry-lib"; reg_complete; fi
FAKE
chmod +x "$TEST_DIR/bin/pluginkit" "$TEST_DIR/bin/open"

cat > "$TEST_DIR/diag-tests" <<'HARNESS'
#!/usr/bin/env bash
set -euo pipefail
source "$ROOT/app/scripts/clean-registrations.sh" --verify-only
source "$TEST_DIR/registry-lib"
export PATH="$TEST_DIR/bin:$PATH"
VERIFY_ONLY=1
LSREGISTER="$TEST_DIR/lsregister"
printf '#!/usr/bin/env bash\n[[ "$1" != -dump ]] || cat "$TEST_DIR/ls-dump"\n' > "$LSREGISTER"
chmod +x "$LSREGISTER"
run() { local s=0; verify_registrations > "$TEST_DIR/diag.out" 2> "$TEST_DIR/diag.err" || s=$?; echo "$s"; }
reg_observed
[[ "$(run)" == 3 ]]
grep -Fq '(no matches)' "$TEST_DIR/diag.out"
grep -Fq "expected connector registrations missing" "$TEST_DIR/diag.err"
grep -Fq "LaunchServices has no registration for $APPEX" "$TEST_DIR/diag.err"
grep -Fq "pluginkit has no registration for $APPEX" "$TEST_DIR/diag.err"
if grep -Fxq "  LaunchServices has no registration for $APP" "$TEST_DIR/diag.err"; then echo 'FAIL app wrongly missing' >&2; exit 1; fi
if grep -Fq stale "$TEST_DIR/diag.err"; then echo 'FAIL missing state reported as stale' >&2; exit 1; fi
echo 'PASS diagnostics: observed state (LS app only, pluginkit "(no matches)") is missing, not stale'
reg_complete; reg_add_stale
[[ "$(run)" == 1 ]]
grep -Fq 'stale connector registrations remain' "$TEST_DIR/diag.err"
grep -Fq 'LaunchServices has a stale registration: /stale/Export/MCP Connector.app' "$TEST_DIR/diag.err"
if grep -Fq 'missing' "$TEST_DIR/diag.err"; then echo 'FAIL stale state reported as missing' >&2; exit 1; fi
echo 'PASS diagnostics: stale-only names the stale path, no missing report'
reg_observed; reg_add_stale
[[ "$(run)" == 4 ]]
grep -Fq 'expected connector registrations missing' "$TEST_DIR/diag.err"
grep -Fq 'stale connector registrations remain' "$TEST_DIR/diag.err"
echo 'PASS diagnostics: missing and stale reported together'
reg_complete
[[ "$(run)" == 0 && ! -s "$TEST_DIR/diag.err" ]]
echo 'PASS diagnostics: complete registry is clean'
printf '+ com.rungie.claude-in-safari.Extension(1.0)\tUUID\tDATE\t/stale/Extension.appex\n' >> "$TEST_DIR/pk-verbose"
[[ "$(run)" == 1 ]]
grep -Fq 'pluginkit has a stale registration: /stale/Extension.appex' "$TEST_DIR/diag.err"
echo 'PASS diagnostics: stale pluginkit path named'
HARNESS
bash "$TEST_DIR/diag-tests"

cat > "$TEST_DIR/flow-tests" <<'HARNESS'
#!/usr/bin/env bash
set -euo pipefail
source "$ROOT/app/scripts/build-and-install.sh"
SCRIPT_DIR="$ROOT/app/scripts"
INSTALL_PATH="$TEST_DIR/fake/MCP Connector.app"
INSTALL_APPEX_PATH="$INSTALL_PATH/Contents/PlugIns/Extension.appex"
mkdir -p "$INSTALL_APPEX_PATH"
source "$TEST_DIR/registry-lib"
case "$START" in
  observed) reg_observed ;;
  complete) reg_complete ;;
  stale) reg_complete; reg_add_stale ;;
  both) reg_observed; reg_add_stale ;;
esac
# Real verify logic over the faked registries, in a subshell so its helpers
# (a second parse_args etc.) do not replace the installer's.
verify_registration_once() {
  echo verify >> "$TEST_DIR/actions"
  (
    source "$ROOT/app/scripts/clean-registrations.sh" --verify-only
    VERIFY_ONLY=1
    LSREGISTER="$TEST_DIR/lsregister"
    verify_registrations
  )
}
printf '#!/usr/bin/env bash\n[[ "$1" != -dump ]] || cat "$TEST_DIR/ls-dump"\n' > "$TEST_DIR/lsregister"
chmod +x "$TEST_DIR/lsregister"
register_installed_appex
verify_installed_registrations
HARNESS
run_flow() { # name start reg_on max
  local name="$1" start="$2" reg_on="$3" max="$4"
  : > "$TEST_DIR/actions"
  FLOW_STATUS=0
  START="$start" REG_ON="$reg_on" INSTALL_REGISTRATION_MAX_ATTEMPTS="$max" INSTALL_REGISTRATION_POLL_SECONDS=0 \
    PATH="$TEST_DIR/bin:$PATH" bash "$TEST_DIR/flow-tests" > "$TEST_DIR/flow-$name.out" 2>&1 || FLOW_STATUS=$?
}
FAKE_APPEX="$TEST_DIR/fake/MCP Connector.app/Contents/PlugIns/Extension.appex"
FAKE_APP="$TEST_DIR/fake/MCP Connector.app"

run_flow launch observed open 5
[[ "$FLOW_STATUS" -eq 0 ]] || { cat "$TEST_DIR/flow-launch.out"; exit 1; }
printf 'pluginkit -a %s\nverify\nopen -g -j %s\nverify\n' "$FAKE_APPEX" "$FAKE_APP" > "$TEST_DIR/flow-expected"
diff -u "$TEST_DIR/flow-expected" "$TEST_DIR/actions"
echo 'PASS flow: pluginkit -a first, one hidden launch on missing appex, verification passes once registered'

run_flow pka observed pluginkit-a 5
[[ "$FLOW_STATUS" -eq 0 ]]
printf 'pluginkit -a %s\nverify\n' "$FAKE_APPEX" > "$TEST_DIR/flow-expected"
diff -u "$TEST_DIR/flow-expected" "$TEST_DIR/actions"
echo 'PASS flow: pluginkit -a alone suffices -> app is never launched'

run_flow present complete none 5
[[ "$FLOW_STATUS" -eq 0 ]]
if grep -q '^open ' "$TEST_DIR/actions"; then echo 'FAIL launched app although appex registered' >&2; exit 1; fi
echo 'PASS flow: appex already registered -> no launch'

run_flow never observed none 4
[[ "$FLOW_STATUS" -eq 1 ]]
[[ "$(grep -c '^open ' "$TEST_DIR/actions")" == 1 && "$(grep -c '^verify$' "$TEST_DIR/actions")" == 4 ]]
grep -Fq 'launch' "$TEST_DIR/flow-never.out"
grep -Fq 're-check with: pluginkit -m -A -v -i com.rungie.claude-in-safari.Extension' "$TEST_DIR/flow-never.out"
grep -Fq 'reset-tcc request was NOT performed' "$TEST_DIR/flow-never.out"
if grep -Fq 'clean-registrations.sh' "$TEST_DIR/flow-never.out"; then echo 'FAIL missing-only gave stale remedy' >&2; exit 1; fi
echo 'PASS flow: still missing -> exactly one launch, missing remedy, no stale guidance'

run_flow stale stale none 3
[[ "$FLOW_STATUS" -eq 1 ]]
if grep -q '^open ' "$TEST_DIR/actions"; then echo 'FAIL launched app for stale-only failure' >&2; exit 1; fi
grep -Fq 'app/scripts/clean-registrations.sh' "$TEST_DIR/flow-stale.out"
grep -Fq 'reset-tcc request was NOT performed' "$TEST_DIR/flow-stale.out"
if grep -Fq 're-check with:' "$TEST_DIR/flow-stale.out"; then echo 'FAIL stale-only gave missing remedy' >&2; exit 1; fi
echo 'PASS flow: stale only -> no launch, clean-registrations guidance'

run_flow both both none 3
[[ "$FLOW_STATUS" -eq 1 && "$(grep -c '^open ' "$TEST_DIR/actions")" == 1 ]]
grep -Fq 're-check with: pluginkit -m -A -v -i' "$TEST_DIR/flow-both.out"
grep -Fq 'app/scripts/clean-registrations.sh' "$TEST_DIR/flow-both.out"
echo 'PASS flow: missing and stale -> both remedies'
