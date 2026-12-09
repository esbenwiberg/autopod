#!/usr/bin/env bash
# Focused regression checks for the hosted deployment admission fence.
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/deploy-hosted-daemon.sh"
python3 "$(dirname "$script")/test-inspection-env.py"
python3 -B "$(dirname "$script")/test-hosted-reviewer-closure.py"
python3 -B "$(dirname "$script")/test-hosted-disposal-recovery.py"
tmp="$(mktemp -d)"
fixture_pid=""
trap 'if [ -n "$fixture_pid" ]; then kill "$fixture_pid"; wait "$fixture_pid" || true; fi; rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/home/.autopod"
mkdir -p "$tmp/releases/deadbeef/packages/daemon"
mkdir -p "$tmp/releases/cafebabe/packages/daemon/dist"
printf 'AUTOPOD_HOSTED_RESTART_INVENTORY\n' >"$tmp/releases/cafebabe/packages/daemon/dist/index.js"
ln -s "$tmp/releases/deadbeef" "$tmp/current"
printf 'daemon: https://daemon.example\n' >"$tmp/home/.autopod/config.yaml"

cat >"$tmp/bin/ap" <<'EOF'
#!/usr/bin/env bash
echo token
EOF
cat >"$tmp/bin/git" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  fetch) exit 0 ;;
  rev-parse) echo cafebabecafebabecafebabecafebabecafebabe ;;
  cat-file) exit 0 ;;
  merge-base) [ "${DEPLOY_TEST_TARGET_ANCESTOR:-0}" = 1 ] ;;
  diff) exit 0 ;;
esac
EOF
cat >"$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *'/pods'*)
    if [ "${DEPLOY_TEST_PODS_FAIL:-0}" = 1 ]; then echo 'curl: (28) timed out' >&2; exit 28; fi
    if [ -n "${DEPLOY_TEST_PODS_RAW:-}" ]; then echo "$DEPLOY_TEST_PODS_RAW"; exit 0; fi
    # The daemon excludes fleet-archived pods unless archive=include is requested.
    if [[ "$*" == *'archive=include'*'page=true'* ]]; then
      printf '{"pods":%s,"nextCursor":null}\n' "${DEPLOY_TEST_PODS_JSON:-[]}"
    else
      exit 1
    fi ;;
  *'hosted-deploy-drain'*)
    if [[ "$*" == *'-X DELETE'* ]]; then echo removed >"$DEPLOY_TEST_DRAIN_REMOVED"; fi
    if [[ "$*" == *'-X POST'* && "${DEPLOY_TEST_DRAIN_FAIL:-0}" = 1 ]]; then exit 22; fi
    if [[ "$*" == *'-X POST'* && -n "${DEPLOY_TEST_POST_DRAIN_DOCKER:-}" ]]; then
      echo "$DEPLOY_TEST_POST_DRAIN_DOCKER" >"$DEPLOY_TEST_DOCKER_STATE"
    fi
    echo '{"active":{"expiresAt":"2099-01-01T00:00:00.000Z"}}' ;;
  *'127.0.0.1:3100/health'*)
    count=$(cat "$DEPLOY_TEST_HEALTH_COUNT" 2>/dev/null || echo 0)
    count=$((count + 1)); echo "$count" >"$DEPLOY_TEST_HEALTH_COUNT"
    if [ "$count" -le "${DEPLOY_TEST_HEALTH_FAILURES:-0}" ]; then exit 7; fi
    echo '{"status":"ok"}'
    ;;
  *'/health?detail=full'*)
    if [ -n "${DEPLOY_TEST_NETWORK_SEVERITY:-}" ]; then
      printf '{"status":"degraded","docker":{"networks":{"severity":"%s","reclaimableHeadroom":0,"addressPools":{"source":"builtin-default","capacity":31,"used":31},"podNetworks":{"total":30,"retained":26}}}}\n' "$DEPLOY_TEST_NETWORK_SEVERITY"
    else
      echo '{"status":"ok"}'
    fi
    ;;
  *'/health'*)
    if [[ "$*" == *'%{http_code}'* ]]; then echo "${DEPLOY_TEST_EXTERNAL_CODE:-200}"; exit 0; fi
    python3 - <<'PYRELEASE'
import json,os
mode=os.environ.get('DEPLOY_TEST_RELEASE_MODE','valid')
r={'commitSha':'cafebabecafebabecafebabecafebabecafebabe','dirty':False,'source':'build','validationImplementationHash':'a'*64}
if mode=='wrong':r['commitSha']='b'*40
if mode=='dirty':r['dirty']=True
if mode=='unavailable':r['validationImplementationHash']=None
print(json.dumps({'status':'ok',**({'release':r} if mode!='missing' else {})}))
PYRELEASE
    ;;
  *) echo 200 ;;
esac
EOF
cat >"$tmp/bin/az" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = account ]; then exit 0; fi
count_file="$DEPLOY_TEST_AZ_COUNT"
count=$(cat "$count_file" 2>/dev/null || echo 0)
count=$((count + 1)); echo "$count" >"$count_file"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --scripts ]; then remote_script="$2"; break; fi
  shift
done
[ -n "${remote_script:-}" ] || { echo 'missing remote script' >&2; exit 1; }
if [ -n "${DEPLOY_TEST_FIXTURE_PID:-}" ]; then
  remote_script="${remote_script//\/data\/autopod\/autopod.db/$DEPLOY_TEST_FIXTURE_DB}"
  remote_script="${remote_script//\/var\/run\/docker.sock/$DEPLOY_TEST_FIXTURE_SOCKET}"
fi
case "$remote_script" in
  *'echo live:'*)
    printf 'live:deadbeef\nactive\n'
    [ -z "$DEPLOY_TEST_DATA_DIR" ] || printf 'datadir:%s\n' "$DEPLOY_TEST_DATA_DIR"
    ;;
  *'BUILD DONE'*)
    if [[ "$remote_script" == *'copy current release'* ]]; then
      [[ "$remote_script" == *'bind target Git identity'* ]]
      [[ "$remote_script" == *'rm -rf "$NEW/.git"'* ]]
      [[ "$remote_script" == *'mv "$TMP/.git" "$NEW/.git"'* ]]
      [[ "$remote_script" == *'rm -rf "$NEW/packages/daemon/.autopod-data"'* ]]
    fi
    echo 'BUILD DONE'
    if [ "${DEPLOY_TEST_RELEASE_DRIFT:-0}" = 1 ]; then
      mkdir -p "$AUTOPOD_DEPLOY_RELEASES/newer123/packages/daemon"
      ln -sfn "$AUTOPOD_DEPLOY_RELEASES/newer123" "$AUTOPOD_DEPLOY_CURRENT_LINK"
    fi
    ;;
  *'REVIEWER_CLI_PREWARM_OK'*) echo 'REVIEWER_CLI_PREWARM_OK' ;;
  *'PLAYWRIGHT_PREWARM_OK'*)
    printf '%s\n' "$remote_script" >"$DEPLOY_TEST_BROWSER_SCRIPT"
    # The production payload uses absolute binaries. Substitute only the
    # expected privilege-drop prefix when exercising it in an unprivileged harness.
    prefix='/usr/bin/sudo -n -u ewi -H -- /usr/bin/setpriv --no-new-privs /bin/sh'
    [[ "$remote_script" == *"$prefix"* ]] || exit 1
    remote_script="${remote_script/"$prefix"//bin/sh}"
    # Run Command may return transport success for a nonzero guest exit.
    sh -c "$remote_script" || true ;;
  *'MISSING_RELEASE'*) sh -c "$remote_script" ;;
  *'VERIFY_MARKER='*) sh -c "$remote_script" ;;
  *'FINAL_ACTIVE='*)
    # Like Run Command: transport success even when the guest script exits 1.
    if [ -n "${DEPLOY_TEST_FINAL_DOCKER:-}" ]; then
      echo "$DEPLOY_TEST_FINAL_DOCKER" >"$DEPLOY_TEST_DOCKER_STATE"
    fi
    if [ "${DEPLOY_TEST_FINAL_DRAIN_CHANGED:-0}" = 1 ]; then
      python3 - "$DEPLOY_TEST_FIXTURE_DB" <<'PYDRAIN'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("UPDATE hosted_deploy_drain SET expires_at='2099-01-02T00:00:00.000Z'")
PYDRAIN
    fi
    export DEPLOY_TEST_GATE_FINAL=1
    if [ "${DEPLOY_TEST_TRUNCATE_REMOTE:-0}" = 1 ]; then
      { sh -c "$remote_script" || true; } | tail -c 512
    else
      sh -c "$remote_script" || true
    fi
    ;;
  *'restart_safety() {'*)
    echo db-preflight >>"$DEPLOY_TEST_DB_PREFLIGHT"
    sh -c "$remote_script" || true
    ;;
  *'keep_set='*) echo 'keep (protected): cafebabe' ;;
  *) echo "unexpected VM command $count" >&2; exit 1 ;;
esac
EOF
cat >"$tmp/bin/sudo" <<'EOF'
#!/usr/bin/env bash
if [ -n "${DEPLOY_TEST_FIXTURE_PID:-}" ]; then
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
  shift
  [ "$1" = python3 ] || exit 1
  exec "$@"
fi
if [ "${DEPLOY_TEST_GATE_FINAL:-0}" = 1 ]; then
  echo "RESTART_SAFETY=${DEPLOY_TEST_FINAL_ACTIVE:-0}"
elif [ "${DEPLOY_TEST_DB_FAIL:-0}" = 1 ]; then
  echo 'fixture: SQLite failed' >&2
  exit 1
else
  echo "RESTART_SAFETY=${DEPLOY_TEST_DB_ACTIVE:-0}"
fi
EOF
cat >"$tmp/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = restart ]; then echo reached >"$DEPLOY_TEST_RESTART_MARKER"; fi
if [ "$1" = is-active ]; then echo active; fi
if [ "$1" = show ]; then echo "${DEPLOY_TEST_FIXTURE_PID:-123}"; fi
exit 0
EOF
cat >"$tmp/bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat >"$tmp/bin/ps" <<'EOF'
#!/usr/bin/env bash
echo "$AUTOPOD_DEPLOY_RELEASES/cafebabe/packages/daemon/dist/index.js"
EOF
cat >"$tmp/bin/journalctl" <<'EOF'
#!/usr/bin/env bash
if [ "${DEPLOY_TEST_TRUNCATE_REMOTE:-0}" = 1 ]; then
  i=0
  while [ "$i" -lt 100 ]; do
    echo 'long hosted journal entry that pushes earlier service state out of Azure Run Command output'
    i=$((i + 1))
  done
fi
exit 0
EOF
chmod +x "$tmp/bin"/*

run_deploy() {
  PATH="$tmp/bin:$PATH" HOME="$tmp/home" DEPLOY_TEST_AZ_COUNT="$tmp/az-count" \
    DEPLOY_TEST_RESTART_MARKER="$tmp/restarted" \
    AUTOPOD_DEPLOY_RELEASES="$tmp/releases" AUTOPOD_DEPLOY_CURRENT_LINK="$tmp/current" \
    DEPLOY_TEST_PODS_JSON="${DEPLOY_TEST_PODS_JSON:-[]}" \
    DEPLOY_TEST_FINAL_ACTIVE="${DEPLOY_TEST_FINAL_ACTIVE:-0}" \
    DEPLOY_TEST_HEALTH_COUNT="$tmp/health-count" \
    DEPLOY_TEST_HEALTH_FAILURES="${DEPLOY_TEST_HEALTH_FAILURES:-0}" \
    DEPLOY_TEST_TRUNCATE_REMOTE="${DEPLOY_TEST_TRUNCATE_REMOTE:-0}" \
    DEPLOY_TEST_RELEASE_MODE="${DEPLOY_TEST_RELEASE_MODE:-valid}" \
    DEPLOY_TEST_DRAIN_REMOVED="$tmp/drain-removed" \
    DEPLOY_TEST_DB_PREFLIGHT="$tmp/db-preflight" \
    DEPLOY_TEST_DATA_DIR="${DEPLOY_TEST_DATA_DIR-/data/autopod/data}" \
    DEPLOY_TEST_BROWSER_SCRIPT="$tmp/browser-script" \
    bash "$script" --target cafebabe --yes ${DEPLOY_TEST_SKIP_BROWSER---skip-playwright-prewarm} "$@"
}

reset_fixture() {
  ln -sfn "$tmp/releases/deadbeef" "$tmp/current"
  rm -f "$tmp/restarted" "$tmp/az-count" "$tmp/health-count" "$tmp/drain-removed" "$tmp/db-preflight"
}

# Run the real VM helper against the admitted SQL migrations and an isolated
# Docker Unix API. Neither the service process nor the DB lives on the VM.
gate_fixture="$(dirname "$script")/hosted-restart-safety-fixture.py"
fixture_db="$tmp/restart.db"
fixture_socket="$tmp/docker.sock"
fixture_state="$tmp/docker-state"
review_page='[{"id":"inventory-held","status":"review_required","fleetArchivedAt":"2026-01-01T00:00:00Z"},{"id":"legacy-replaced-one","status":"review_required"},{"id":"legacy-replaced-two","status":"review_required"}]'

start_gate_fixture() {
  local mode="$1" i
  if [ -n "$fixture_pid" ]; then
    kill "$fixture_pid"
    wait "$fixture_pid" 2>/dev/null || true
    fixture_pid=""
  fi
  rm -f "$fixture_db" "$fixture_socket" "$fixture_state.gets"
  printf 'idle\n' >"$fixture_state"
  python3 "$gate_fixture" seed "$fixture_db" "$mode"
  (
    cd /
    settings=(PATH="$PATH" DB_PATH="$fixture_db")
    if [ "$mode" = remote-host ]; then settings+=(DOCKER_HOST=tcp://remote.example:2376); fi
    case "$mode" in
      azure-*-old|azure-old) settings+=(AUTOPOD_HOSTED_RESTART_AZURE=0) ;;
      azure-*) settings+=(AUTOPOD_HOSTED_RESTART_AZURE=1) ;;
    esac
    exec env -i "${settings[@]}" python3 "$gate_fixture" serve "$fixture_db" "$fixture_socket" "$fixture_state" "$mode"
  ) &
  fixture_pid=$!
  for ((i=0; i<100; i++)); do
    [ ! -S "$fixture_socket" ] || break
    /bin/sleep 0.02
  done
  [ -S "$fixture_socket" ]
}

run_real_gate() {
  DEPLOY_TEST_FIXTURE_PID="$fixture_pid" DEPLOY_TEST_FIXTURE_DB="$fixture_db" \
    DEPLOY_TEST_FIXTURE_SOCKET="$fixture_socket" DEPLOY_TEST_DOCKER_STATE="$fixture_state" \
    DEPLOY_TEST_PODS_JSON="$review_page" run_deploy "$@"
}

refused_gate() {
  local diagnostic="$1"
  shift
  reset_fixture
  if run_real_gate "$@" >"$tmp/real-gate-out" 2>&1; then
    echo "unexpected switch, expected diagnostic '$diagnostic'" >&2
    cat "$tmp/real-gate-out" >&2
    exit 1
  fi
  grep -qF "$diagnostic" "$tmp/real-gate-out" || { cat "$tmp/real-gate-out" >&2; exit 1; }
  [ ! -e "$tmp/restarted" ]
  [ "$(readlink "$tmp/current")" = "$tmp/releases/deadbeef" ]
}

start_gate_fixture idle
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
for api in complete unavailable partial malformed bad-row; do
  reset_fixture
  case "$api" in
    complete) run_real_gate >"$tmp/real-gate-out" 2>&1 ;;
    unavailable) DEPLOY_TEST_PODS_FAIL=1 run_real_gate >"$tmp/real-gate-out" 2>&1 ;;
    partial) DEPLOY_TEST_PODS_RAW='{"pods":[],"nextCursor":"more"}' run_real_gate >"$tmp/real-gate-out" 2>&1 ;;
    malformed) DEPLOY_TEST_PODS_RAW='{"items":[]}' run_real_gate >"$tmp/real-gate-out" 2>&1 ;;
    bad-row) DEPLOY_TEST_PODS_RAW='{"pods":[{"id":"odd","status":"unknown"}],"nextCursor":null}' \
      run_real_gate >"$tmp/real-gate-out" 2>&1 ;;
  esac || { cat "$tmp/real-gate-out" >&2; exit 1; }
  grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
  [ "$(wc -l <"$tmp/db-preflight")" -eq 2 ]
  [ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]
done

printf 'stale-idle\n' >"$fixture_state"
reset_fixture
run_real_gate >"$tmp/real-gate-out" 2>&1 || { cat "$tmp/real-gate-out" >&2; exit 1; }
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
[ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]

for item in 'running:local Docker inventory contains non-exited work' 'current-missing:Docker exact absence is unverified' \
  'stale-live:does not confirm exited execution' 'stale-missing:Docker GET failed' \
  'truncated-inventory:inventory count conflicts' 'duplicate-inventory:invalid or duplicate ID' \
  'inspect-error:Docker GET failed' 'inspect-conflict:does not confirm exited execution' \
  'auto-restart:unsupported namespaces or restart policy'; do
  printf '%s\n' "${item%%:*}" >"$fixture_state"
  DEPLOY_TEST_PODS_RAW='{"pods":[],"nextCursor":"more"}' refused_gate "${item#*:}"
done
printf 'idle\n' >"$fixture_state"
DEPLOY_TEST_POST_DRAIN_DOCKER=running refused_gate 'after drain activation'
[ -e "$tmp/drain-removed" ]
printf 'idle\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DOCKER=running refused_gate 'final gate refused before the release switch'
[ -e "$tmp/drain-removed" ]
printf 'idle\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DOCKER=inspect-error refused_gate 'final gate refused before the release switch' --force
[ -e "$tmp/drain-removed" ]
printf 'idle\n' >"$fixture_state"
review_page='[{"id":"not-in-db","status":"review_required"}]' refused_gate 'API and live database disagree'
DEPLOY_TEST_DRAIN_FAIL=1 refused_gate 'cannot verify the hosted deployment drain' --force
[ ! -e "$tmp/drain-removed" ]
DEPLOY_TEST_FINAL_DRAIN_CHANGED=1 refused_gate 'deployment drain changed or disappeared' --force
[ ! -e "$tmp/drain-removed" ]

# Unscoped force counts disposal subjects without relying on historical
# qualification. It must still prove the configured Engine is idle.
review_page='[{"id":"inventory-held","status":"running"}]'
start_gate_fixture force-open-provider
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
refused_gate 'inventory-held: open provider attempt'
refused_gate 'restart blocker outside approved held-pod scope' --force --force-only inventory-held
reset_fixture
run_real_gate --force >"$tmp/real-gate-out" 2>&1 || { cat "$tmp/real-gate-out" >&2; exit 1; }
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
grep -qF 'FORCE: restarting with 3 active pod(s) at final gate' "$tmp/real-gate-out"
[ "$(grep -cF 'FORCE: verified idle local Docker; disposal ledger not evaluated' "$tmp/real-gate-out")" -eq 3 ]
[ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]
DEPLOY_TEST_POST_DRAIN_DOCKER=running refused_gate 'after drain activation' --force
printf 'idle\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DOCKER=force-contradictory-inspect refused_gate 'does not confirm exited execution' --force
printf 'idle\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DOCKER=truncated-inventory refused_gate 'Docker inventory count conflicts' --force
printf 'idle\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DRAIN_CHANGED=1 refused_gate 'deployment drain changed or disappeared' --force
start_gate_fixture force-open-provider-linked
refused_gate 'task membership is missing or not a singleton'
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
reset_fixture
run_real_gate --force >"$tmp/real-gate-out" 2>&1 || { cat "$tmp/real-gate-out" >&2; exit 1; }
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
[ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]

# The fresh gate observes even when the API reports an empty queue. The
# stale running label and incomplete cleanup stay intact after qualification.
review_page='[]'
start_gate_fixture fresh
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
reset_fixture
run_real_gate --restart-inventory-shadow >"$tmp/real-gate-out" 2>&1 ||
  { cat "$tmp/real-gate-out" >&2; exit 1; }
grep -qF 'Fresh restart comparison: clear' "$tmp/real-gate-out"
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
for state in idle foreign fresh-absent; do
  printf '%s\n' "$state" >"$fixture_state"
  : >"$fixture_state.gets"
  reset_fixture
  run_real_gate --restart-inventory-gate >"$tmp/real-gate-out" 2>&1 ||
    { cat "$tmp/real-gate-out" >&2; exit 1; }
  grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
  [ "$(cat "$fixture_state.gets")" = "$(printf 'fresh preflight\nfresh %s\nfresh %s' \
    '2099-01-01T00:00:00.000Z' '2099-01-01T00:00:00.000Z')" ]
  [ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]
done
for state in running starting partial unavailable stale-evidence; do
  printf '%s\n' "$state" >"$fixture_state"
  refused_gate 'Restart safety unverified' --restart-inventory-gate
done
printf 'idle\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DOCKER=running refused_gate 'final gate refused before the release switch' --restart-inventory-gate
printf 'idle\n' >"$fixture_state"
DEPLOY_TEST_POST_DRAIN_DOCKER=partial refused_gate 'after drain activation' --restart-inventory-gate
start_gate_fixture fresh
DEPLOY_TEST_FINAL_DRAIN_CHANGED=1 refused_gate 'deployment drain changed' --restart-inventory-gate
[ ! -e "$tmp/drain-removed" ]
start_gate_fixture fresh
DEPLOY_TEST_FINAL_DOCKER=fresh-db-drift refused_gate 'daemon or database changed' --restart-inventory-gate
start_gate_fixture fresh-unbound
refused_gate 'historical container has no durable binding' --restart-inventory-gate
start_gate_fixture fresh-open-validation
refused_gate 'unsettled fleet execution or admission in validation_dispatches' --restart-inventory-gate
start_gate_fixture fresh-failed
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
refused_gate 'legacy-replaced-one: exact execution fence unavailable' --restart-inventory-gate
if python3 "$(dirname "$script")/hosted-restart-safety.py" "$fixture_pid" "$fixture_db" \
    "$fixture_socket" '' '2099-01-01T00:00:00.000Z' switch '' fresh >"$tmp/real-gate-out" 2>&1; then
  echo 'unfenced failed pod qualified under the exact drain' >&2
  exit 1
fi
grep -qF 'legacy-replaced-one: exact execution fence unavailable' "$tmp/real-gate-out"
[ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]

start_gate_fixture fresh-retired
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
reset_fixture
run_real_gate --restart-inventory-gate >"$tmp/real-gate-out" 2>&1 ||
  { cat "$tmp/real-gate-out" >&2; exit 1; }
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
[ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]
for case in 'retired-running:relevant execution active or unverified' \
            'retired-stopped:stopped execution lacks an exact fenced owner' \
            'partial:inventory coverage incomplete' \
            'retired-unowned:unproven retired Docker history' \
            'retired-unknown:relevant execution active or unverified'; do
  printf 'idle\n' >"$fixture_state"
  DEPLOY_TEST_FINAL_DOCKER="${case%%:*}" refused_gate "${case#*:}" --restart-inventory-gate
  grep -qF 'final gate refused before the release switch' "$tmp/real-gate-out"
done
for mode in fresh-retired-no-closure fresh-retired-conflict; do
  start_gate_fixture "$mode"
  refused_gate 'unproven retired Docker history' --restart-inventory-gate
done

start_gate_fixture fresh-empty
printf 'running\n' >"$fixture_state"
refused_gate 'relevant execution active or unverified' --restart-inventory-gate
start_gate_fixture idle
refused_gate 'compatible restart observer unavailable' --restart-inventory-gate
review_page='[{"id":"inventory-held","status":"review_required","fleetArchivedAt":"2026-01-01T00:00:00Z"},{"id":"legacy-replaced-one","status":"review_required"},{"id":"legacy-replaced-two","status":"review_required"}]'
reset_fixture
run_real_gate --restart-inventory-shadow >"$tmp/real-gate-out" 2>&1 ||
  { cat "$tmp/real-gate-out" >&2; exit 1; }
grep -qF 'Fresh restart comparison: unavailable' "$tmp/real-gate-out"
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"

for item in 'wrong-subject:does not bind the current exact human subject' \
  'foreign-engine:unknown or foreign engine' 'remote-host:not the supported local socket' \
  'foreign-validation:validation dispatch has an unknown or foreign engine' \
  'unbound-engine:no durable binding to the observed Docker engine' \
  'unbound-worker:legacy-replaced-one: historical container has no durable binding to the observed Docker engine' \
  'sidecar:unsupported topology in require_sidecars' \
  'reviewer:open or external reviewer' 'external-reviewer:open or external reviewer' \
  'archived-ordinary:1 restart-blocking pod(s)' \
  'pipeline:pipeline action' 'missing-drain:deployment drain changed or disappeared'; do
  start_gate_fixture "${item%%:*}"
  refused_gate "${item#*:}"
done
start_gate_fixture sandbox
refused_gate '1 restart-blocking pod(s)'
grep -qF 'Restart blocker: inventory-held (review_required, sandbox)' "$tmp/real-gate-out"
reset_fixture
run_real_gate --force --force-only inventory-held >"$tmp/real-gate-out" 2>&1 || { cat "$tmp/real-gate-out" >&2; exit 1; }
grep -qF 'Restart blocker: inventory-held (review_required, sandbox)' "$tmp/real-gate-out"
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
refused_gate 'inventory-held: restart blocker outside approved held-pod scope' --force --force-only another-pod
start_gate_fixture archived-ordinary
refused_gate 'ordinary-archive: restart blocker outside approved held-pod scope' --force --force-only ordinary-archive

# A historical pause is only acceptable with exact, completed Free storage
# evidence AND the workspace explicitly named in the scoped force request.
saved_review_page="$review_page"
review_page='[{"id":"closed-workspace","status":"paused"}]'
start_gate_fixture closed-workspace
refused_gate '1 restart-blocking pod(s)'
refused_gate 'closed-workspace: restart blocker outside approved held-pod scope' --force --force-only another-pod
reset_fixture
run_real_gate --force --force-only closed-workspace >"$tmp/real-gate-out" 2>&1 || { cat "$tmp/real-gate-out" >&2; exit 1; }
grep -qF 'FORCE: verified completed workspace recovery for closed-workspace' "$tmp/real-gate-out"
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
for mode in closed-workspace-stale closed-workspace-no-proof closed-workspace-wrong-scope closed-workspace-worker; do
  start_gate_fixture "$mode"
  refused_gate 'closed-workspace: restart blocker outside approved held-pod scope' --force --force-only closed-workspace
done
review_page="$saved_review_page"

# Compatible schema and an older daemon process without the observer stay blocking.
start_gate_fixture azure-old
refused_gate 'Restart blocker: inventory-held (review_required, sandbox)'
[ ! -e "$fixture_state.gets" ]

start_gate_fixture azure-eligible
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
for observation in azure-omitted-stopped azure-exact-404; do
  printf '%s\n' "$observation" >"$fixture_state"
  reset_fixture
  : >"$fixture_state.gets"
  run_real_gate >"$tmp/real-gate-out" 2>&1 || { cat "$tmp/real-gate-out" >&2; exit 1; }
  grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
  [ "$(grep -cF '10000000-0000-0000-0000-000000000001' "$fixture_state.gets")" -eq 3 ]
  [ "$(grep -cFx '2099-01-01T00:00:00.000Z 10000000-0000-0000-0000-000000000001' "$fixture_state.gets")" -eq 2 ]
  [ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]
done
for observation in azure-extra azure-generic-404 azure-foreign azure-transitional azure-running \
    azure-list-foreign azure-list-running azure-unavailable; do
  printf '%s\n' "$observation" >"$fixture_state"
  refused_gate 'Restart blocker: inventory-held (review_required, sandbox)'
done
printf 'azure-omitted-stopped\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DOCKER=azure-running refused_gate 'final gate refused before the release switch'
printf 'azure-omitted-stopped\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DOCKER=azure-running refused_gate 'exact Azure execution is running' --force --force-only inventory-held
printf 'azure-omitted-stopped\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DRAIN_CHANGED=1 refused_gate 'final gate refused before the release switch'
for mode in azure-scope azure-fence azure-unbound azure-startup azure-worker azure-worker-admission azure-admission \
    azure-open-validation azure-no-result azure-wake azure-extra-claim azure-foreign-claim; do
  start_gate_fixture "$mode"
  refused_gate 'Restart blocker: inventory-held (review_required, sandbox)'
done
start_gate_fixture azure-eligible
DEPLOY_TEST_FINAL_DOCKER=azure-db-drift refused_gate 'database changed during qualification'
echo 'Disposal-fenced restart safety checks passed.'

# The release switch and restart can succeed while the proxy serves an error.
for code in 503 302 200; do
  reset_fixture
  if DEPLOY_TEST_EXTERNAL_CODE="$code" run_deploy --rollback cafebabe >"$tmp/rollback-out" 2>&1; then
    [ "$code" = 200 ] || { echo "rollback accepted HTTP $code" >&2; exit 1; }
    grep -qxF '==> rollback done' "$tmp/rollback-out"
  else
    [ "$code" != 200 ]
    grep -qF "external health returned $code post-rollback" "$tmp/rollback-out"
    if grep -qF 'rollback done' "$tmp/rollback-out"; then exit 1; fi
  fi
  [ -e "$tmp/restarted" ]
  [ "$(readlink "$tmp/current")" = "$tmp/releases/cafebabe" ]
done

# A newer deployed descendant must not be replaced by an older requested target,
# even when --force was supplied. Refuse before build, maintenance or restart.
reset_fixture
if DEPLOY_TEST_TARGET_ANCESTOR=1 run_deploy --force >"$tmp/ancestor-out" 2>&1; then
  echo 'deployment unexpectedly downgraded a newer descendant release' >&2
  exit 1
fi
grep -qF 'already includes target' "$tmp/ancestor-out"
[ "$(cat "$tmp/az-count")" = 1 ]
[ ! -e "$tmp/restarted" ]
[ ! -e "$tmp/drain-removed" ]
[ "$(readlink "$tmp/current")" = "$tmp/releases/deadbeef" ]

# Runtime data inside a release is deleted by pruning. Refuse before any build
# unless the unit pins an absolute DATA_DIR outside the releases tree.
for data_dir in '' 'relative/data' "$tmp/releases/deadbeef/packages/daemon/.autopod-data" "$tmp/current/data"; do
  reset_fixture
  if DEPLOY_TEST_DATA_DIR="$data_dir" run_deploy >"$tmp/data-dir-out" 2>&1; then
    echo "deployment accepted unsafe DATA_DIR '$data_dir'" >&2
    exit 1
  fi
  grep -qE 'no absolute DATA_DIR|lives inside a release' "$tmp/data-dir-out"
  [ "$(cat "$tmp/az-count")" = 1 ]
  [ ! -e "$tmp/restarted" ]
done

# Another deployment may finish while this one stages its build. Preserve it.
reset_fixture
if DEPLOY_TEST_RELEASE_DRIFT=1 run_deploy >"$tmp/drift-out" 2>&1; then
  echo 'deployment unexpectedly replaced a concurrently deployed release' >&2
  exit 1
fi
grep -qF 'live release changed during staging' "$tmp/drift-out"
[ ! -e "$tmp/restarted" ]
[ "$(readlink "$tmp/current")" = "$tmp/releases/newer123" ]

# The first API snapshot is empty, but the atomic VM gate sees one pod just
# before restart. The same remote script must refuse before systemctl executes.
reset_fixture
if DEPLOY_TEST_FINAL_ACTIVE=1 run_deploy >"$tmp/out" 2>&1; then
  echo 'deployment unexpectedly passed despite a pod at the final restart gate' >&2
  exit 1
fi
grep -qF '1 active pod(s) at final restart gate — refusing deployment' "$tmp/out"
grep -qF 'final gate refused before the release switch — live release deadbeef unchanged, nothing to roll back' "$tmp/out"
if grep -qF 'ROLL BACK' "$tmp/out"; then echo 'final-gate refusal advised a rollback' >&2; exit 1; fi
[ "$(cat "$tmp/az-count")" = 4 ]
[ ! -e "$tmp/restarted" ]
[ "$(readlink "$tmp/current")" = "$tmp/releases/deadbeef" ]
[ -e "$tmp/drain-removed" ]

# A fleet-archived pod can still own restart-blocking work. The API preflight
# must request archived pods and refuse before any build is staged.
reset_fixture
if DEPLOY_TEST_PODS_JSON='[{"id":"archived-pod","status":"review_required","fleetArchivedAt":"2026-01-01T00:00:00Z"}]' \
  DEPLOY_TEST_DB_ACTIVE=1 run_deploy >"$tmp/archived-out" 2>&1; then
  echo 'deployment ignored a fleet-archived restart-blocking pod' >&2
  exit 1
fi
grep -qxF 'ERROR: 1 restart-blocking pod(s) — restart would interrupt them (use --force to override)' "$tmp/archived-out"
[ "$(cat "$tmp/az-count")" = 2 ]
[ ! -e "$tmp/restarted" ]

# A failed pod query must yield one value and fall back to the VM DB count,
# neither printing a doubled "?" nor proceeding on an unknown count.
reset_fixture
if DEPLOY_TEST_PODS_FAIL=1 DEPLOY_TEST_DB_ACTIVE=1 run_deploy >"$tmp/api-fail-out" 2>&1; then
  echo 'deployment proceeded despite a VM DB restart-blocking pod' >&2
  exit 1
fi
grep -qF 'falling back to VM DB count' "$tmp/api-fail-out"
grep -qxF '==> active (restart-blocking) pods: 1' "$tmp/api-fail-out"
grep -qxF 'ERROR: 1 restart-blocking pod(s) — restart would interrupt them (use --force to override)' "$tmp/api-fail-out"
if grep -qF '?' <(grep -F 'restart-blocking pod' "$tmp/api-fail-out"); then exit 1; fi
[ ! -e "$tmp/restarted" ]
reset_fixture
if ! DEPLOY_TEST_PODS_FAIL=1 run_deploy >"$tmp/api-fail-ok-out" 2>&1; then
  cat "$tmp/api-fail-ok-out" >&2
  exit 1
fi
[ "$(wc -l <"$tmp/db-preflight")" -eq 2 ] # preflight and post-drain snapshots
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/api-fail-ok-out"
reset_fixture
if DEPLOY_TEST_PODS_FAIL=1 DEPLOY_TEST_DB_FAIL=1 run_deploy >"$tmp/unknown-out" 2>&1; then
  echo 'deployment proceeded with an unknown active-pod count' >&2
  exit 1
fi
grep -qF 'could not determine active pods from API or VM DB' "$tmp/unknown-out"
[ ! -e "$tmp/restarted" ]

# Queued work has no running workload to interrupt. It must remain queued and
# must not block an ordinary daemon restart.
reset_fixture
if ! DEPLOY_TEST_PODS_JSON='[{"id":"queued-pod","status":"queued"}]' \
  run_deploy >"$tmp/queued-out" 2>&1; then
  cat "$tmp/queued-out" >&2
  exit 1
fi
grep -qF 'active (restart-blocking) pods: 0' "$tmp/queued-out"
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/queued-out"
[ -e "$tmp/restarted" ]

# --force is explicit operator authorization to restart even when genuinely
# running work remains. It must warn at both snapshots and at the atomic gate.
reset_fixture
if ! DEPLOY_TEST_PODS_JSON='[{"id":"running-pod","status":"running"}]' \
  DEPLOY_TEST_DB_ACTIVE=1 DEPLOY_TEST_FINAL_ACTIVE=1 run_deploy --force >"$tmp/force-out" 2>&1; then
  cat "$tmp/force-out" >&2
  exit 1
fi
grep -qF 'FORCE: 1 restart-blocking pod(s) still active after drain' "$tmp/force-out"
grep -qF 'FORCE: restarting with 1 active pod(s) at final gate' "$tmp/force-out"
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/force-out"
[ -e "$tmp/restarted" ]

# Docker network pressure is a host condition a deploy neither fixes nor
# worsens: report it loudly but never block the deployment on it.
reset_fixture
if ! DEPLOY_TEST_NETWORK_SEVERITY=critical run_deploy >"$tmp/network-out" 2>&1; then
  cat "$tmp/network-out" >&2
  exit 1
fi
grep -qF 'WARN: Docker network capacity critical headroom=0 pools=31/31 (builtin-default) autopod=30 retained=26' "$tmp/network-out"
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/network-out"
grep -qF 'Docker network capacity: unreported' "$tmp/queued-out"

# Startup can legitimately take longer than one fixed sleep. The local health
# gate must retry boundedly before declaring the new release unhealthy.
reset_fixture
if ! DEPLOY_TEST_HEALTH_FAILURES=2 run_deploy >"$tmp/health-retry-out" 2>&1; then
  cat "$tmp/health-retry-out" >&2
  exit 1
fi
[ "$(cat "$tmp/health-count")" = 3 ]
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/health-retry-out"

# Semantic verification must inspect emitted chunks and copied runtime helpers,
# while source maps alone cannot satisfy the deployed-code gate.
reset_fixture
printf 'const marker = "chunk-only-marker";\n' >"$tmp/releases/cafebabe/packages/daemon/dist/chunk-ABC.js"
printf 'source map mentions map-only-marker\n' >"$tmp/releases/cafebabe/packages/daemon/dist/index.js.map"
if ! run_deploy --verify-string chunk-only-marker >"$tmp/chunk-verify-out" 2>&1; then
  cat "$tmp/chunk-verify-out" >&2
  exit 1
fi
grep -qF 'bundle verify OK' "$tmp/chunk-verify-out"
reset_fixture
if run_deploy --verify-string map-only-marker >"$tmp/map-verify-out" 2>&1; then
  echo 'deployment incorrectly accepted a marker found only in a source map' >&2
  exit 1
fi
grep -qF 'expected string NOT in built bundle' "$tmp/map-verify-out"
[ ! -e "$tmp/restarted" ]

# Azure Run Command returns only a bounded output tail. Long journal lines must
# not push the authoritative service/health sentinels out of the returned text.
reset_fixture
if ! DEPLOY_TEST_TRUNCATE_REMOTE=1 run_deploy >"$tmp/truncated-out" 2>&1; then
  cat "$tmp/truncated-out" >&2
  exit 1
fi
grep -qF 'SERVICE_ACTIVE_OK' "$tmp/truncated-out"
grep -qF 'LOCAL_HEALTH_FINAL_OK' "$tmp/truncated-out"
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/truncated-out"

# Source identity must be verified before releasing maintenance admission.
reset_fixture
if ! run_deploy --verify-release >"$tmp/release-valid-out" 2>&1; then
  cat "$tmp/release-valid-out" >&2
  exit 1
fi
grep -qF RELEASE_IDENTITY_OK "$tmp/release-valid-out"
[ -e "$tmp/drain-removed" ]
for mode in wrong dirty missing unavailable; do
  reset_fixture
  if DEPLOY_TEST_RELEASE_MODE="$mode" run_deploy --verify-release >"$tmp/release-$mode-out" 2>&1; then
    echo "deployment incorrectly accepted $mode release identity" >&2
    exit 1
  fi
  grep -qF 'release identity was not verified' "$tmp/release-$mode-out"
  [ -e "$tmp/restarted" ]
  [ ! -e "$tmp/drain-removed" ]
done
# A known pre-swap refusal can release the drain without opening a failed release.
reset_fixture
if DEPLOY_TEST_PODS_JSON='[{"id":"running-pod","status":"running"}]' \
  DEPLOY_TEST_DB_ACTIVE=1 run_deploy --verify-release >"$tmp/release-blocked-out" 2>&1; then exit 1; fi
[ ! -e "$tmp/restarted" ]
echo 'Hosted deployment release verification tests passed.'

# Staging performs build/readiness gates without activating or pruning a release.
reset_fixture
if ! run_deploy --stage-only >"$tmp/stage-only-out" 2>&1; then
  cat "$tmp/stage-only-out" >&2
  exit 1
fi
grep -qF 'STAGED cafebabe' "$tmp/stage-only-out"
[ ! -e "$tmp/restarted" ]
[ "$(readlink "$tmp/current")" = "$tmp/releases/deadbeef" ]
[ -e "$tmp/drain-removed" ]

# Exercise the emitted install/launch payload, not a manufactured success
# marker. A failed child printing the magic string must not pass Azure's gate.
daemon="$tmp/releases/cafebabe/packages/daemon"
mkdir -p "$daemon/node_modules/.bin"
cat >"$daemon/node_modules/.bin/playwright" <<'EOF'
#!/bin/sh
[ "$*" = 'install chromium' ] && [ "$PLAYWRIGHT_SKIP_BROWSER_GC" = 1 ] || exit 1
echo install >> "$PWD/browser-calls"
echo PLAYWRIGHT_PREWARM_OK
[ ! -f "$PWD/fail-install" ]
EOF
cat >"$tmp/bin/node" <<'EOF'
#!/bin/sh
case "$*" in *'chromium.launch({headless:true})'*'browser.close()'*) ;; *) exit 2;; esac
echo launch >> "$PWD/browser-calls"
echo PLAYWRIGHT_PREWARM_OK
[ ! -f "$PWD/fail-launch" ]
EOF
chmod +x "$tmp/bin/node" "$daemon/node_modules/.bin/playwright"
for mode in success install launch; do
  reset_fixture
  rm -f "$daemon"/{fail-install,fail-launch,browser-calls}
  if [ "$mode" != success ]; then touch "$daemon/fail-$mode"; fi
  if DEPLOY_TEST_SKIP_BROWSER='' run_deploy >"$tmp/browser-out" 2>&1; then
    [ "$mode" = success ]
    grep -qxF PLAYWRIGHT_PREWARM_OK "$tmp/browser-out"
    [ -e "$tmp/restarted" ]
    grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/browser-out"
  else
    [ "$mode" != success ]
    grep -qxF PLAYWRIGHT_PREWARM_FAILED "$tmp/browser-out"
    if grep -qF 'DEPLOYED deadbeef' "$tmp/browser-out"; then exit 1; fi
    [ ! -e "$tmp/restarted" ]
    [ "$(readlink "$tmp/current")" = "$tmp/releases/deadbeef" ]
  fi
  grep -qxF install "$daemon/browser-calls"
  expected=install
  if [ "$mode" != install ]; then expected=$'install\nlaunch'; fi
  [ "$(cat "$daemon/browser-calls")" = "$expected" ]
done
rm -f "$tmp/bin/node"
echo 'Unprivileged browser readiness gate tests passed.'

# The config loader evaluates tsup.config while its generated sibling exists.
# That transient file must not mark a clean build dirty; actual source still must.
provenance="$tmp/provenance"
mkdir -p "$provenance/packages/daemon/src" "$provenance/packages/shared"
cp "$(dirname "$script")/../.gitignore" "$provenance/.gitignore"
printf 'export default {};\n' >"$provenance/packages/daemon/tsup.config.ts"
git -C "$provenance" init -q
git -C "$provenance" add .
git -C "$provenance" -c user.name=fixture -c user.email=fixture@example.invalid -c core.hooksPath=/dev/null commit -qm fixture
printf 'generated config\n' >"$provenance/packages/daemon/tsup.config.bundled_abc123.mjs"
printf 'parallel generated config\n' >"$provenance/packages/shared/tsup.config.bundled_xyz789.cjs"
[ -z "$(git -C "$provenance" status --porcelain -- packages)" ] || { echo 'generated config falsely marks release dirty' >&2; exit 1; }
printf 'real source\n' >"$provenance/packages/daemon/src/new-source.ts"
[ -n "$(git -C "$provenance" status --porcelain -- packages)" ]
rm "$provenance/packages/daemon/src/new-source.ts"
printf 'actual config change\n' >>"$provenance/packages/daemon/tsup.config.ts"
[ -n "$(git -C "$provenance" status --porcelain -- packages)" ]
echo 'Build provenance generated-file and real-source checks passed.'

# Release pruning selection: run the real prune_script against a temp fixture.
prune="$tmp/prune"
mkdir -p "$prune/releases"
for n in r1 r2 r3 r4 r5 r6 r7; do mkdir "$prune/releases/$n"; done
i=0
for n in r1 r2 r3 r4 r5 r6 r7; do i=$((i+1)); touch -d "2024-01-0$i" "$prune/releases/$n"; done
ln -s "$prune/releases/r1" "$prune/current" # current is the OLDEST release
eval "$(sed -n '/^prune_script() {/,/^}/p' "$script")"
run_prune() { # $1=keep
  RELEASES="$prune/releases" CURRENT_LINK="$prune/current" LIVE_SHA=r2 KEEP="$1"
  prune_script | sh
}
grep -q '^KEEP=2$' "$script" || { echo 'default KEEP is not 2' >&2; exit 1; }
cp -a "$prune/releases" "$prune/releases.orig"
out="$(run_prune 2)"
for n in r1 r2 r7 r6; do [ -d "$prune/releases/$n" ] || { echo "$n wrongly pruned" >&2; exit 1; }; done
for n in r3 r4 r5; do [ ! -e "$prune/releases/$n" ] || { echo "$n not pruned" >&2; exit 1; }; done
grep -q 'keep (protected): r1' <<<"$out" && grep -q 'keep (protected): r2' <<<"$out"
# --keep override
rm -rf "$prune/releases"; cp -a "$prune/releases.orig" "$prune/releases"
run_prune 4 >/dev/null
for n in r1 r2 r4 r5 r6 r7; do [ -d "$prune/releases/$n" ] || { echo "keep 4: $n wrongly pruned" >&2; exit 1; }; done
[ ! -e "$prune/releases/r3" ] || { echo 'keep 4: r3 not pruned' >&2; exit 1; }
echo 'Release pruning selection checks passed.'

review_page='[]'
start_gate_fixture fresh-azure
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
printf 'azure-exact-404\n' >"$fixture_state"
reset_fixture
run_real_gate --restart-inventory-gate >"$tmp/real-gate-out" 2>&1 ||
  { cat "$tmp/real-gate-out" >&2; exit 1; }
grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
[ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]
DEPLOY_TEST_FINAL_DOCKER=azure-starting-untracked refused_gate \
  'relevant execution active or unverified' --restart-inventory-gate
echo 'Fresh Azure sandbox restart safety checks passed.'
for mode in fresh-azure-modern fresh-azure-selection; do
  start_gate_fixture "$mode"
  refused_gate 'modern Azure Kill restart qualification unsupported' --restart-inventory-gate
done
start_gate_fixture azure-modern
review_page='[{"id":"inventory-held","status":"review_required"}]'
refused_gate 'does not bind the current exact human subject'

review_page='[{"id":"inventory-held","status":"running"}]'
for mode in ordinary-stale azure-stale azure-pointerless azure-modern-proven azure-validation-closure; do
  start_gate_fixture "$mode"
  fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
  if [ "$mode" != ordinary-stale ]; then
    printf 'azure-all-absent\n' >"$fixture_state"
  fi
  reset_fixture
  run_real_gate >"$tmp/real-gate-out" 2>&1 || { cat "$tmp/real-gate-out" >&2; exit 1; }
  grep -qF 'DEPLOYED deadbeef -> cafebabe' "$tmp/real-gate-out"
  [ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]
  if [ "$mode" = ordinary-stale ]; then
    DEPLOY_TEST_FINAL_DOCKER=legacy-prior-running refused_gate 'local Docker inventory contains non-exited work'
    printf 'idle\n' >"$fixture_state"
    DEPLOY_TEST_FINAL_DOCKER=legacy-unbound-exited refused_gate 'Docker inventory contains an unbound container'
  else
    [ "$(grep -cFx '2099-01-01T00:00:00.000Z 10000000-0000-0000-0000-000000000001' "$fixture_state.gets")" -eq 2 ]
    DEPLOY_TEST_FINAL_DOCKER=azure-contradictory refused_gate 'extra, foreign or conflicting Azure sandbox'
    printf 'azure-all-absent\n' >"$fixture_state"
    DEPLOY_TEST_FINAL_DOCKER=azure-running refused_gate 'exact Azure execution is running'
  fi
done
start_gate_fixture ordinary-stale-late
refused_gate 'open provider attempt 12: start does not precede the disposal fence'
start_gate_fixture ordinary-stale-unbound
refused_gate 'historical container has no durable binding to the observed Docker engine'
start_gate_fixture ordinary-stale-pending
refused_gate 'stalled worker recovery has open or conflicting Docker custody'
start_gate_fixture azure-stale-old
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
printf 'azure-all-absent\n' >"$fixture_state"
refused_gate 'compatible live Azure restart observer unavailable'
[ ! -e "$fixture_state.gets" ]
[ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]
[ ! -e "$tmp/drain-removed" ]

start_gate_fixture azure-stale
printf 'azure-omitted-stopped\n' >"$fixture_state"
refused_gate 'exact Azure absence is required for the selected history'
printf 'azure-all-absent\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DRAIN_CHANGED=1 refused_gate 'deployment drain changed or disappeared'

# The same exact provider absence and durable history cannot establish idle
# when an in-process disposal operation begins before the final observation.
start_gate_fixture azure-retained
review_page='[{"id":"inventory-held","status":"review_required"}]'
fixture_digest="$(sha256sum "$fixture_db" "$fixture_db-wal")"
printf 'azure-all-absent\n' >"$fixture_state"
DEPLOY_TEST_FINAL_DOCKER=azure-disposal-in-flight refused_gate \
  'live Azure restart observer could not prove idle execution in the exact subject and scope'
grep -qF 'final gate refused before the release switch' "$tmp/real-gate-out"
[ "$(grep -cF '10000000-0000-0000-0000-000000000001' "$fixture_state.gets")" -eq 2 ]
[ "$(sha256sum "$fixture_db" "$fixture_db-wal")" = "$fixture_digest" ]
