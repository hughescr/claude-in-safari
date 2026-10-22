#!/usr/bin/env bash
# Hermetic shutdown regression tests. Never query or signal real processes.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TEST_DIR="$(mktemp -d "${TMPDIR:?TMPDIR must name a writable temporary directory}/installer-processes.XXXXXX")"
trap 'rm -rf "$TEST_DIR"' EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM
# Export before starting child Bash: Bash caches its here-string temp location
# at startup, and the normal macOS temp location may be outside a sandbox.
export TEST_DIR ROOT
export TMPDIR="$TEST_DIR/tmp"
mkdir -p "$TEST_DIR/bin" "$TMPDIR"
cat > "$TEST_DIR/bin/pgrep" <<'FAKE'
#!/usr/bin/env bash
set -eu
n=$(cat "$TEST_DIR/count" 2>/dev/null || echo 0)
echo $((n+1)) > "$TEST_DIR/count"
# Impossible live PIDs provide a second safety layer beyond intercepted kill.
case "$TEST_MODE" in
  empty) exit 1 ;;
  pgrep-error) exit 2 ;;
  list) printf '2147483001\n2147483002\n2147483003\n2147483004\n2147483005\n2147483006\n2147483007\n' ;;
  graceful) [[ ! -f "$TEST_DIR/stopped" ]] || exit 1; echo 2147483003 ;;
  browser) [[ ! -f "$TEST_DIR/quit" ]] || exit 1; echo 2147483001 ;;
  browser-stuck) echo 2147483001 ;;
  respawn) [[ "$n" -lt 6 ]] || exit 1; echo 2147483004 ;;
  persistent-appex) echo 2147483004 ;;
  persistent-shim) echo 2147483003 ;;
  pid-reuse) [[ ! -f "$TEST_DIR/reused" ]] || exit 1; echo 2147483003 ;;
  *) echo "error: unknown fake process scenario: $TEST_MODE" >&2; exit 2 ;;
esac
FAKE
cat > "$TEST_DIR/bin/ps" <<'FAKE'
#!/usr/bin/env bash
set -eu
pid=""; field=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -p) pid="$2"; shift 2 ;;
    -o) field="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$field" in
  ppid=) case "$pid" in 2147483003) echo 2147483201 ;; 2147483201) echo 2147483202 ;; *) echo 1 ;; esac ;;
  comm=|command=)
    if [[ "$field" == comm= ]]; then
      case "$pid" in
        2147483201) echo /usr/local/bin/node; exit ;;
        2147483202) echo '/Applications/Claude.app/Contents/MacOS/Claude'; exit ;;
        2147483007) echo /usr/bin/vim; exit ;;
        2147483005) echo '/Applications/MCP Connector.app/Contents/MacOS/MCP Connector'; exit ;;
      esac
    fi
    case "$pid" in
      2147483001) echo '/Applications/Safari.app/Contents/MacOS/Safari' ;;
      2147483002) echo '/Applications/Safari Technology Preview.app/Contents/MacOS/Safari Technology Preview' ;;
      2147483003)
        if [[ "$TEST_MODE" == pid-reuse ]]; then
          n=$(cat "$TEST_DIR/ps-count" 2>/dev/null || echo 0)
          echo $((n+1)) > "$TEST_DIR/ps-count"
          if [[ "$n" -ge 3 ]]; then touch "$TEST_DIR/reused"; echo /usr/bin/unrelated; exit; fi
        fi
        echo '/Applications/MCP Connector.app/Contents/MacOS/MCP Connector' ;;
      2147483004) echo '/Applications/MCP Connector.app/Contents/PlugIns/Extension.appex/Contents/MacOS/Extension' ;;
      2147483005) echo '/Applications/MCP Connector.app/Contents/MacOS/MCP Connector --worker' ;;
      2147483006) echo '/Applications/MCP Connector.app/Contents/MacOS/MCP Connector' ;;
      2147483007) echo 'vim /Applications/MCP Connector.app/Contents/MacOS/MCP Connector' ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
FAKE
cat > "$TEST_DIR/bin/launchctl" <<'FAKE'
#!/usr/bin/env bash
echo "launchctl $*" >> "$TEST_DIR/actions"
FAKE
cat > "$TEST_DIR/bin/osascript" <<'FAKE'
#!/usr/bin/env bash
echo "osascript $*" >> "$TEST_DIR/actions"
[[ "$TEST_MODE" == browser-stuck ]] || touch "$TEST_DIR/quit"
FAKE
cat > "$TEST_DIR/bin/sleep" <<'FAKE'
#!/usr/bin/env bash
[[ "$*" == 0 ]] || { echo 'error: test attempted a nonzero wait' >&2; exit 1; }
echo "sleep $*" >> "$TEST_DIR/actions"
FAKE
cat > "$TEST_DIR/run" <<'HARNESS'
#!/usr/bin/env bash
set -euo pipefail
# Safe fallback if the source-only guard regresses: dry-run cannot install.
source "$ROOT/app/scripts/build-and-install.sh" --dry-run-processes
# Intercept the explicit builtin call. The fake PIDs are never signalled.
builtin() {
  if [[ "$1" == kill ]]; then
    echo "$*" >> "$TEST_DIR/actions"
    if [[ "$TEST_MODE" == graceful ]]; then touch "$TEST_DIR/stopped"; fi
  else
    command builtin "$@"
  fi
}
ASSUME_YES="${TEST_YES:-0}"
if [[ "${TEST_TTY:-0}" -eq 1 ]]; then
  # Exercise the production read/approval path without allocating a pty.
  stdin_is_tty() { return 0; }
fi
prepare_install_processes
HARNESS
chmod +x "$TEST_DIR"/bin/* "$TEST_DIR/run"
export PATH="$TEST_DIR/bin:$PATH"
# Exercise the production environment-variable seams, not function overrides.
export INSTALL_PROCESS_POLL_SECONDS=0
export INSTALL_PROCESS_WAIT_POLLS=1
export INSTALL_PROCESS_MAX_ATTEMPTS=2

assert_not() { if "$@"; then echo "FAIL unexpected match: $*" >&2; exit 1; fi; }
reset_case() { rm -f "$TEST_DIR/count" "$TEST_DIR/actions" "$TEST_DIR/stopped" "$TEST_DIR/quit" "$TEST_DIR/ps-count" "$TEST_DIR/reused"; }
run_case() {
  local mode="$1" yes="$2" expected="$3" status=0
  reset_case
  TEST_MODE="$mode" TEST_YES="$yes" bash "$TEST_DIR/run" </dev/null > "$TEST_DIR/$mode.out" 2>&1 || status=$?
  [[ "$status" -eq "$expected" ]] || { cat "$TEST_DIR/$mode.out"; echo "FAIL $mode: $status != $expected" >&2; exit 1; }
  echo "PASS process: $mode (status $status)"
}
run_case empty 0 0
[[ $(cat "$TEST_DIR/actions") == launchctl* ]]
run_case list 0 1
grep -q 'parent client: Claude (PID 2147483202)' "$TEST_DIR/list.out"
grep -q 'PID 2147483002' "$TEST_DIR/list.out"
grep -q 'launchd worker' "$TEST_DIR/list.out"
assert_not grep -q 'PID 2147483007' "$TEST_DIR/list.out"
[[ ! -e "$TEST_DIR/actions" ]]
run_case graceful 1 0
grep -q 'kill -TERM 2147483003' "$TEST_DIR/actions"
assert_not grep -q KILL "$TEST_DIR/actions"
run_case browser 1 0
grep -q 'osascript' "$TEST_DIR/actions"
assert_not grep -q 'kill' "$TEST_DIR/actions"
run_case browser-stuck 1 1
assert_not grep -q 'kill' "$TEST_DIR/actions"
run_case respawn 1 0
grep -q 'kill -KILL 2147483004' "$TEST_DIR/actions"
run_case persistent-appex 1 0
grep -q 'only the system-respawned appex remains' "$TEST_DIR/persistent-appex.out"
run_case persistent-shim 1 1
grep -q 'Processes keep respawning after 2 attempts' "$TEST_DIR/persistent-shim.out"
run_case pid-reuse 1 0
assert_not grep -q 'kill' "$TEST_DIR/actions"
run_case pgrep-error 1 1
[[ ! -e "$TEST_DIR/actions" ]]

# Inject only TTY availability; production read/prompt/consent logic still
# runs. EOF defaults to no. No terminal device, sleeps or expect dependency.
for answer in n y '' eof; do
  reset_case
  status=0
  printf '%s\n' "$answer" > "$TEST_DIR/input"
  if [[ "$answer" == eof ]]; then : > "$TEST_DIR/input"; fi
  TEST_MODE=graceful TEST_YES=0 TEST_TTY=1 bash "$TEST_DIR/run" < "$TEST_DIR/input" > "$TEST_DIR/tty-$answer.out" 2>&1 || status=$?
  grep -q '\[y/N\]' "$TEST_DIR/tty-$answer.out" || { cat "$TEST_DIR/tty-$answer.out"; exit 1; }
  if [[ "$answer" != y ]]; then
    [[ "$status" -eq 1 ]] || { cat "$TEST_DIR/tty-$answer.out"; echo "FAIL tty-${answer:-default} status $status" >&2; exit 1; }
    grep -q 'Install cancelled' "$TEST_DIR/tty-$answer.out"
    [[ ! -e "$TEST_DIR/actions" ]]
  else
    [[ "$status" -eq 0 ]] || { cat "$TEST_DIR/tty-$answer.out"; echo "FAIL tty-y status $status" >&2; exit 1; }
    grep -q 'kill -TERM 2147483003' "$TEST_DIR/actions"
  fi
  echo "PASS process: tty-${answer:-default}"
done
reset_case
TEST_MODE=list bash "$ROOT/app/scripts/build-and-install.sh" --dry-run-processes --yes > "$TEST_DIR/dry.out"
[[ ! -e "$TEST_DIR/actions" ]]
grep -q 'No build, shutdown, registration change, or installation performed' "$TEST_DIR/dry.out"
echo 'PASS process: dry-run --yes remains read-only'
