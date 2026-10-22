#!/usr/bin/env bash
# Exercise source/registration gates with fake build and OS registration tools.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TEST_DIR="$(mktemp -d "${TMPDIR:?TMPDIR must name a writable temporary directory}/installer-gates.XXXXXX")"
trap 'rm -rf "$TEST_DIR"' EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM
REAL_GIT="$(command -v git)"
export TEST_DIR ROOT REAL_GIT
export TMPDIR="$TEST_DIR/tmp"
mkdir -p "$TEST_DIR/bin" "$TMPDIR"
cat > "$TEST_DIR/bin/git" <<'FAKE'
#!/usr/bin/env bash
set -eu
case "$1" in
  describe) echo v1.2.3 ;;
  status)
    if [[ "$GATE_MODE" == dirty* || -f "$TEST_DIR/generated" ]]; then echo ' M generated-fixture.ts'; fi ;;
  diff)
    if [[ "${2:-}" == --name-only ]]; then echo generated-fixture.ts
    elif [[ -f "$TEST_DIR/generated" ]]; then echo generated-content
    elif [[ "$GATE_MODE" == dirty* ]]; then echo changed-content; fi ;;
  ls-files) ;;
  # Hash stdin only. No git objects, index, refs or real source files change.
  hash-object)
    [[ "$*" == 'hash-object --stdin' ]] || exit 90
    "$REAL_GIT" -C "$ROOT" "$@" ;;
  *) echo "unexpected git call: $*" >&2; exit 90 ;;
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
# Never continue to signing, notary submission, shutdown or installation.
exit 42
FAKE
chmod +x "$TEST_DIR/bin/"*
for mode in dirty clean drift dirty-allowed dirty-drift; do
    rm -f "$TEST_DIR/actions" "$TEST_DIR/generated"
    args=(--skip-clean)
    if [[ "$mode" == dirty-allowed || "$mode" == dirty-drift ]]; then args+=(--allow-dirty); fi
    status=0
    GATE_MODE="$mode" PATH="$TEST_DIR/bin:$PATH" bash "$ROOT/app/scripts/build-and-install.sh" "${args[@]}" > "$TEST_DIR/$mode.out" 2>&1 || status=$?
    [[ "$status" -eq 1 ]] || { cat "$TEST_DIR/$mode.out"; echo "FAIL unexpected gate exit: $status" >&2; exit 1; }
    grep -q 'Building MCP Connector v1.2.3' "$TEST_DIR/$mode.out"
    case "$mode" in
        dirty)
            grep -q 'Source tree is not clean' "$TEST_DIR/$mode.out"
            [[ ! -e "$TEST_DIR/actions" ]] ;;
        drift|dirty-drift)
            grep -q 'Build generators changed source files' "$TEST_DIR/$mode.out"
            grep -q generated-fixture.ts "$TEST_DIR/$mode.out"
            if grep -q xcodebuild "$TEST_DIR/actions"; then echo 'FAIL drift reached archive' >&2; exit 1; fi ;;
        *)
            grep -q xcodebuild "$TEST_DIR/actions"
            grep -q 'xcodebuild archive failed' "$TEST_DIR/$mode.out" ;;
    esac
    echo "PASS source gate: $mode"
done

# Run sourced helpers in a fresh Bash with the exported sandbox-writable
# TMPDIR. Only these fakes can be invoked; no real LS service is contacted.
cat > "$TEST_DIR/registration-tests" <<'HARNESS'
#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=app/scripts/clean-registrations.sh
source "$ROOT/app/scripts/clean-registrations.sh" --verify-only
LSREGISTER="$TEST_DIR/lsregister"
TMPDIR_REAL="$TMPDIR"
cat > "$LSREGISTER" <<'FAKE'
#!/usr/bin/env bash
case "$1" in
    -dump) cat "$TEST_DIR/ls-dump" ;;
    *) printf '%s\n' "$*" >> "$TEST_DIR/ls-actions" ;;
esac
FAKE
cat > "$TEST_DIR/bin/pluginkit" <<'FAKE'
#!/usr/bin/env bash
if [[ "$*" == *'-v'* ]]; then
    cat "$TEST_DIR/plugin-paths"
else
    echo '+ com.rungie.claude-in-safari.Extension(1.2.3)'
fi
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
DUMP
printf '+ com.rungie.claude-in-safari.Extension(1.2.3)\tUUID\tDATE\t/Applications/MCP Connector.app/Contents/PlugIns/Extension.appex\n (1 plug-in)\n' > "$TEST_DIR/plugin-paths"
verify_registrations > "$TEST_DIR/verify-clean.out"
[[ $(read_ls_paths | wc -l | tr -d ' ') == 2 ]]
echo 'PASS registrations: full LS dump, metadata suffixes, exact IDs, canonical paths'
# A missing canonical app cannot be masked by the appex sharing its prefix.
cp "$TEST_DIR/ls-dump" "$TEST_DIR/ls-original"
tail -n +6 "$TEST_DIR/ls-original" > "$TEST_DIR/ls-dump"
if verify_registrations > "$TEST_DIR/verify-missing.out" 2>&1; then echo 'FAIL missing canonical app accepted' >&2; exit 1; fi
cp "$TEST_DIR/ls-original" "$TEST_DIR/ls-dump"
echo 'PASS registrations: missing canonical app rejected'
cat >> "$TEST_DIR/ls-dump" <<'DUMP'
bundle id: (0x4)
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
product="$TMPDIR/Archive/MCP Connector.app"
mkdir -p "$product/Contents/PlugIns/Extension.appex"
unregister_bundle "$product/Contents/PlugIns/Extension.appex"
unregister_bundle "$product"
[[ ! -d "$product" ]]
grep -Fxq -- "-u $product/Contents/PlugIns/Extension.appex" "$TEST_DIR/ls-actions"
grep -Fxq -- "-u $product" "$TEST_DIR/ls-actions"
[[ "$need_gc" == 1 ]]
echo 'PASS registrations: canonical protection, temp app+appex unregister/removal'
HARNESS
bash "$TEST_DIR/registration-tests"
