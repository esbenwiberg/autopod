#!/usr/bin/env bash
#
# deploy-hosted-daemon.sh — deploy a commit to the hosted Autopod daemon VM.
#
# The hosted daemon runs on an Azure VM (resource group ewi-sandboxes, VM
# autopod-daemon) behind Caddy. There is NO SSH; all remote work goes through
# `az vm run-command invoke`. Releases live at /opt/autopod/releases/<sha> and
# /opt/autopod/current is a symlink the systemd unit `autopod-daemon` runs from.
#
# This script automates the deploy dance (preflight → build new release on the
# VM → prewarm Playwright → verify the built bundle → atomic symlink swap →
# post-verify → prune → print rollback). See the `deploy-hosted-daemon` skill
# for the runbook and judgment that wraps it.
#
# Usage:
#   scripts/deploy-hosted-daemon.sh [--target <sha|ref>] [--yes] [--force]
#                                   [--full] [--keep N] [--verify-string STR]
#                                   [--skip-playwright-prewarm]
#   scripts/deploy-hosted-daemon.sh --rollback <sha>
#
#   --target <sha|ref>   Commit/ref to deploy (default: origin/main HEAD).
#   --yes                Skip the confirm-before-swap prompt (CI / unattended).
#   --force              Explicitly restart despite a verified ordinary blocking count.
#                        Counts local disposal subjects if Docker is verified idle;
#                        does not require historical closure for those subjects.
#                        Requires the deployment drain and a verified final gate.
#   --force-only IDS    Limit --force to named held pods (comma-separated IDs).
#                       New blockers or active execution still refuse the switch.
#   --full               Force clean clone + full `pnpm install` (no node_modules
#                        reuse). Auto-selected when deps changed or live sha is
#                        not present locally.
#   --keep N             Additional releases to retain when pruning (default: 2): the N
#                        newest releases other than current and previous-live, which are
#                        always kept. Total retained = N + current + previous-live (up to N+2).
#   --stage-only         Build and prewarm without activation, restart or release pruning.
#   --restart-inventory-shadow   Compare fresh execution evidence while using the legacy gate.
#   --restart-inventory-gate     Require fresh execution evidence (no force or rollback).
#   --verify-release     Require exact clean build identity before releasing maintenance.
#                        A failed post-swap check retains the existing expiring drain.
#   --verify-string STR  Extra gate: find literal STR on one built output line
#                        before swapping (catches "built the wrong thing").
#   --skip-playwright-prewarm
#                        Emergency escape hatch: do not install/launch-check the
#                        daemon Playwright Chromium browser before swapping.
#   --rollback <sha>     Repoint current -> releases/<sha>, restart, check health.
#
# Gotchas baked in (learned the hard way):
#   - VM run-command shell is `sh`, not bash: no pipefail, build runs via
#     `sudo -u ewi -H bash -lc` with absolute paths (run-command cwd is unstable).
#   - node_modules reuse (cp -a current) is ONLY valid when deps are unchanged;
#     a package.json / pnpm-lock.yaml change forces --full.
#   - Runtime data must live in DATA_DIR (systemd drop-in 10-data-dir.conf,
#     /data/autopod/data), never <release>/packages/daemon/.autopod-data —
#     pruning deletes releases. Preflight refuses to deploy without it.
#   - Verification searches built .js and .py files, not the source tree.
#     Choose a single-line marker that survives bundling.
#   - Host browser validation needs both OS libraries and an `ewi`-owned
#     Playwright browser cache. Deploys prewarm and launch-check daemon Chromium
#     before swapping so browser validation cannot come up half-ready.
#
set -euo pipefail

# ---- config ---------------------------------------------------------------
RG="ewi-sandboxes"
VM="autopod-daemon"
REPO_URL="https://github.com/esbenwiberg/autopod.git"
RELEASES="${AUTOPOD_DEPLOY_RELEASES:-/opt/autopod/releases}"
CURRENT_LINK="${AUTOPOD_DEPLOY_CURRENT_LINK:-/opt/autopod/current}"
SERVICE="autopod-daemon"
HEALTH_URL="https://autopod-daemon-ewi.swedencentral.cloudapp.azure.com/health"
SERVICE_USER="ewi"
SYSTEMD_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
CLAUDE_CLI_NPM_PACKAGE="${CLAUDE_CLI_NPM_PACKAGE:-@anthropic-ai/claude-code}"
CODEX_CLI_NPM_PACKAGE="${CODEX_CLI_NPM_PACKAGE:-@openai/codex}"

# ---- args -----------------------------------------------------------------
TARGET_REF=""
ASSUME_YES=0
FORCE=0
RESTART_INVENTORY_MODE=legacy
FORCED_HOLDS=
FULL=0
# Additional releases kept beyond the always-protected current and previous-live.
KEEP=2
VERIFY_STRING=""
STAGE_ONLY=0
VERIFY_RELEASE=0
SWAP_ATTEMPTED=0
DEPLOY_VERIFIED=0
ROLLBACK_SHA=""
PREWARM_PLAYWRIGHT=1

die() { echo "ERROR: $*" >&2; exit 1; }
note() { echo "==> $*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET_REF="${2:-}"; shift 2;;
    --yes|-y) ASSUME_YES=1; shift;;
    --force) FORCE=1; shift;;
    --restart-inventory-shadow) RESTART_INVENTORY_MODE=shadow; shift;;
    --restart-inventory-gate) RESTART_INVENTORY_MODE=fresh; shift;;
    --force-only) FORCED_HOLDS="${2:-}"; [ -n "$FORCED_HOLDS" ] || die '--force-only requires pod IDs'; shift 2;;
    --full) FULL=1; shift;;
    --keep) KEEP="${2:-}"; shift 2;;
    --stage-only) STAGE_ONLY=1; shift;;
    --verify-release) VERIFY_RELEASE=1; shift;;
    --verify-string) VERIFY_STRING="${2:-}"; shift 2;;
    --skip-playwright-prewarm) PREWARM_PLAYWRIGHT=0; shift;;
    --rollback) ROLLBACK_SHA="${2:-}"; shift 2;;
    -h|--help) sed -n '2,40p' "$0"; exit 0;;
    *) die "unknown arg: $1";;
  esac
done

if [ "$RESTART_INVENTORY_MODE" = fresh ]; then
  [[ "$FORCE" = 0 && -z "$ROLLBACK_SHA" ]] ||
    die '--restart-inventory-gate is incompatible with force and rollback'
fi

command -v az >/dev/null || die "az CLI not found"
az account show >/dev/null 2>&1 || die "az not logged in — run: az login"
case "$CLAUDE_CLI_NPM_PACKAGE" in
  *[!A-Za-z0-9@._/-]*|'') die "invalid CLAUDE_CLI_NPM_PACKAGE: $CLAUDE_CLI_NPM_PACKAGE";;
esac
case "$CODEX_CLI_NPM_PACKAGE" in
  *[!A-Za-z0-9@._/-]*|'') die "invalid CODEX_CLI_NPM_PACKAGE: $CODEX_CLI_NPM_PACKAGE";;
esac

if [ -n "$FORCED_HOLDS" ]; then
  [[ "$FORCE" = 1 && -z "$ROLLBACK_SHA" && "$FORCED_HOLDS" =~ ^[a-zA-Z0-9_-]+(,[a-zA-Z0-9_-]+)*$ ]] ||
    die '--force-only requires --force, exact comma-separated pod IDs, and a forward deploy'
fi

# Run a script block on the VM, returning its captured stdout/stderr message.
remote() {
  az vm run-command invoke -g "$RG" -n "$VM" --command-id RunShellScript \
    --scripts "$1" --query "value[0].message" -o tsv 2>&1
}

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

# ---- rollback mode (short-circuit) ---------------------------------------
if [ -n "$ROLLBACK_SHA" ]; then
  note "ROLLBACK -> $ROLLBACK_SHA"
  out="$(remote "
set -eu
[ -d $RELEASES/$ROLLBACK_SHA ] || { echo 'MISSING_RELEASE'; exit 1; }
prev=\$(readlink $CURRENT_LINK)
ln -sfn $RELEASES/$ROLLBACK_SHA $CURRENT_LINK
echo \"current: \$prev -> \$(readlink $CURRENT_LINK)\"
systemctl restart $SERVICE
wait_for_local_health() {
  attempt=1
  while [ \"\$attempt\" -le 12 ]; do
    if curl -sS --max-time 8 http://127.0.0.1:3100/health; then
      echo
      echo \"LOCAL_HEALTH_OK attempt=\$attempt\"
      return 0
    fi
    [ \"\$attempt\" -lt 12 ] && sleep 5
    attempt=\$((attempt + 1))
  done
  return 1
}
echo \"active: \$(systemctl is-active $SERVICE)\"
wait_for_local_health || echo HEALTH_FAIL
")"
  echo "$out"
  echo "$out" | grep -q MISSING_RELEASE && die "release $ROLLBACK_SHA not on VM"
  echo "$out" | grep -q HEALTH_FAIL && die "local /health failed post-rollback"
  HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$HEALTH_URL")" || die "external health request failed post-rollback"
  [ "$HTTP_CODE" = 200 ] || die "external health returned $HTTP_CODE post-rollback"
  note "external HTTPS health 200 OK"
  note "rollback done"
  exit 0
fi

# ---- resolve target + live ------------------------------------------------
note "fetching origin"
git fetch -q origin

if [ -z "$TARGET_REF" ]; then TARGET_REF="origin/main"; fi
TARGET_SHA_FULL="$(git rev-parse "$TARGET_REF" 2>/dev/null)" || die "cannot resolve target ref: $TARGET_REF"
TARGET_SHA="${TARGET_SHA_FULL:0:8}"

note "discovering live release on VM"
LIVE_LINE="$(remote "echo live:\$(basename \$(readlink $CURRENT_LINK)); systemctl is-active $SERVICE; systemctl show $SERVICE -p Environment | tr ' ' '\n' | sed -n 's/^\(Environment=\)\{0,1\}DATA_DIR=/datadir:/p'")"
LIVE_SHA="$(printf '%s\n' "$LIVE_LINE" | sed -n 's/^live://p' | tr -d '[:space:]')"
[ -n "$LIVE_SHA" ] || die "could not read live release sha from VM:\n$LIVE_LINE"
# Pod artifacts, screenshots and spec context default to <cwd>/.autopod-data,
# i.e. inside the release dir that pruning deletes. Refuse to deploy unless the
# unit pins DATA_DIR outside the releases tree.
LIVE_DATA_DIR="$(printf '%s\n' "$LIVE_LINE" | sed -n 's/^datadir://p' | tail -n 1 | tr -d '[:space:]')"
case "$LIVE_DATA_DIR" in
  /*) ;;
  *) die "$SERVICE has no absolute DATA_DIR — set it in a systemd drop-in before deploying" ;;
esac
case "$LIVE_DATA_DIR" in
  "$RELEASES"/*|"$CURRENT_LINK"|"$CURRENT_LINK"/*) die "DATA_DIR=$LIVE_DATA_DIR lives inside a release; releases get pruned" ;;
esac

note "live=$LIVE_SHA  target=$TARGET_SHA ($TARGET_REF)"

if [ "$LIVE_SHA" = "$TARGET_SHA" ] && [ "$FORCE" -eq 0 ]; then
  die "live release already at $TARGET_SHA — nothing to deploy (use --force to redeploy)"
fi

# ---- decide overlay (fast) vs full clone ----------------------------------
DEPS_CHANGED=0
LIVE_KNOWN=0
if git cat-file -e "${LIVE_SHA}^{commit}" 2>/dev/null; then
  LIVE_KNOWN=1
  if [ "$LIVE_SHA" != "$TARGET_SHA" ] && git merge-base --is-ancestor "$TARGET_SHA_FULL" "$LIVE_SHA"; then
    die "live release $LIVE_SHA already includes target $TARGET_SHA; refusing to downgrade (use explicit --rollback for intentional rollback)"
  fi
  if ! git diff --quiet "$LIVE_SHA" "$TARGET_SHA_FULL" -- '**/package.json' 'package.json' 'pnpm-lock.yaml' 2>/dev/null; then
    DEPS_CHANGED=1
  fi
fi

if [ "$LIVE_KNOWN" -eq 0 ]; then
  note "live sha $LIVE_SHA not present locally — forcing --full (cannot compute a safe overlay)"
  FULL=1
elif [ "$DEPS_CHANGED" -eq 1 ]; then
  note "package.json / pnpm-lock.yaml changed between live and target — forcing --full install"
  FULL=1
fi

# Changed + deleted source files (overlay mode only).
CHANGED_FILES=""
DELETED_FILES=""
if [ "$FULL" -eq 0 ]; then
  CHANGED_FILES="$(git diff --name-only --diff-filter=ACMRT "$LIVE_SHA" "$TARGET_SHA_FULL")"
  DELETED_FILES="$(git diff --name-only --diff-filter=D "$LIVE_SHA" "$TARGET_SHA_FULL")"
  CHANGED_COUNT="$(printf '%s\n' "$CHANGED_FILES" | grep -c . || true)"
  note "overlay mode: $CHANGED_COUNT changed file(s), $(printf '%s\n' "$DELETED_FILES" | grep -c . || true) deleted"
else
  note "full mode: clean clone of $TARGET_SHA + pnpm install on the VM"
fi

# ---- preflight: restart-blocking pods ------------------------------------
# An API page can settle ordinary statuses. Review-held candidates require the
# same live VM observation used in the final switch shell.
RESTART_SAFETY_PY="$REPO_ROOT/scripts/hosted-restart-safety.py"
RESTART_SAFETY_SOURCE="$(cat "$RESTART_SAFETY_PY")"
RESTART_BLOCKING_QUERY="$(python3 "$RESTART_SAFETY_PY" statuses)"
api_active_count() {
  local api_mode=legacy
  if [ -z "$FORCED_HOLDS" ] && [ "$RESTART_INVENTORY_MODE" != fresh ]; then
    api_mode=ordinary
  fi
  curl -sS --fail --max-time 10 --max-filesize 8388608 \
    "$DAEMON/pods?status=$RESTART_BLOCKING_QUERY&archive=include&compact=true&page=true" \
    -H "Authorization: Bearer $TOKEN" 2>/dev/null |
    python3 "$RESTART_SAFETY_PY" api "$api_mode"
}

# Stream the checked-out helper over Run Command. The Azure exception also
# needs the private read-only observer from the running daemon.
restart_safety_command() {
  local review_ids="$1" drain="$2" phase="$3" mode="${4:-$RESTART_INVENTORY_MODE}"
  if [ "$FORCE" -eq 1 ] && [ -z "$FORCED_HOLDS" ]; then
    case "$mode" in legacy|shadow) mode="force-$mode";; esac
  fi
  printf '%s\n' "
restart_safety() {
  gate_pid=\$(systemctl show $SERVICE --property=MainPID --value) || return 1
  gate_result=\$(timeout 45s sudo -n -u $SERVICE_USER -H -- python3 -I -B - \"\$gate_pid\" /data/autopod/autopod.db /var/run/docker.sock '$review_ids' '$drain' '$phase' '$FORCED_HOLDS' '$mode' <<'PY_RESTART_SAFETY'
$RESTART_SAFETY_SOURCE
PY_RESTART_SAFETY
  ) || return 1
  [ \"\$(systemctl show $SERVICE --property=MainPID --value)\" = \"\$gate_pid\" ] || return 1
  case \"\$gate_result\" in
    RESTART_COMPARISON_ONLY=1)
      [ '$mode' = compare ] || return 1
      printf '%s\\n' \"\$gate_result\"
      return
      ;;
    RESTART_SAFETY=*) gate_count=\${gate_result#RESTART_SAFETY=} ;;
    *) return 1 ;;
  esac
  case \"\$gate_count\" in *[!0-9]*|'') return 1 ;; esac
  printf '%s\\n' \"\$gate_result\"
}"
}

vm_db_active_count() {
  local raw
  if raw="$(remote "
set -eu
$(restart_safety_command "$1" "$DRAIN_EXPIRY" "$GATE_PHASE" "${2:-$RESTART_INVENTORY_MODE}")
restart_safety
")"; then
    if [ "${2:-}" = compare ] && printf '%s\n' "$raw" | grep -qxF RESTART_COMPARISON_ONLY=1; then
      printf '%s\n' "$raw" | awk '/^Fresh restart comparison: /' >&2
      return
    fi
    local count
    count="$(printf '%s\n' "$raw" | awk '
        /^RESTART_SAFETY=[0-9]+$/ { n++; sub(/^RESTART_SAFETY=/, ""); count=$0 }
        END { if (n == 1) print count; else print "?" }')"
    if [ "$count" != '?' ]; then
      printf '%s\n' "$raw" | awk '/^Restart blocker: |^Restart qualification refused |^Azure qualification |^Fresh restart comparison: |^FORCE: verified (idle local Docker|completed workspace recovery)/' >&2
      printf '%s\n' "$count"
      return
    fi
  fi
  printf '%s\n' "$raw" >&2
  if printf '%s\n' "$raw" | grep -qxF DEPLOY_DRAIN_UNVERIFIED; then
    echo 'drain?'
  else
    echo '?'
  fi
}

active_count() {
  local count='?'
  if [ -n "$TOKEN" ] && [ -n "$DAEMON" ]; then
    count="$(api_active_count)" || count='?'
  else
    note "WARN: no token/daemon URL" >&2
  fi
  if [ "$RESTART_INVENTORY_MODE" = fresh ]; then
    local review_ids=""
    if [[ "$count" =~ ^review:[a-zA-Z0-9_,\-]+$ ]]; then review_ids="${count#review:}"; fi
    vm_db_active_count "$review_ids"
  elif [[ "$count" =~ ^[0-9]+$ ]]; then
    if [ "$RESTART_INVENTORY_MODE" = shadow ] &&
       { [ -z "$FORCED_HOLDS" ] || [ "$count" = 0 ]; }; then
      vm_db_active_count "" compare >/dev/null
    fi
    if [ -n "$FORCED_HOLDS" ] && [ "$count" != 0 ]; then vm_db_active_count ""; else echo "$count"; fi
  elif [[ "$count" =~ ^subjects:[a-zA-Z0-9_,\-]+$ ]]; then
    note "checking exact restart subjects against the live VM DB and execution backends" >&2
    vm_db_active_count "$count"
  elif [[ "$count" =~ ^review:[a-zA-Z0-9_,\-]+$ ]]; then
    note "checking review-held pods against the live VM DB and configured execution backends" >&2
    vm_db_active_count "${count#review:}"
  else
    note "WARN: daemon pod observation unavailable or incomplete — falling back to VM DB count" >&2
    vm_db_active_count ""
  fi
}

note "checking for restart-blocking pods"
TOKEN="$(ap token 2>/dev/null || true)"
DAEMON="$(grep -E '^daemon:' "$HOME/.autopod/config.yaml" | awk '{print $2}')"
DRAIN_RESPONSE=""
DRAIN_EXPIRY=""
GATE_PHASE=preflight
ACTIVE="$(active_count)"
note "active (restart-blocking) pods: $ACTIVE"
if [ "$ACTIVE" != "0" ] && [ "$ACTIVE" != "?" ]; then
  if [ "$FORCE" -eq 0 ]; then
    die "$ACTIVE restart-blocking pod(s) — restart would interrupt them (use --force to override)"
  fi
  note "FORCE: proceeding with $ACTIVE restart-blocking pod(s) active at preflight"
fi
if [ "$ACTIVE" = "?" ]; then
  die "could not determine active pods from API or VM DB — refusing deployment"
fi

# ---- preflight: Docker network capacity (read-only, warning only) --------
# Each local pod bridge consumes a dockerd address-pool subnet and retained
# checkpoints never release theirs. A deploy neither fixes nor worsens this,
# so only warn; enlarging pools is a separate host change (see
# docs/hosted-daemon-docker-networks.md). Older daemons do not report it.
note "checking Docker network capacity"
NETWORK_HEALTH="$(curl -sS --max-time 15 "${HEALTH_URL}?detail=full" 2>/dev/null || true)"
NETWORK_CAPACITY="$(printf '%s' "$NETWORK_HEALTH" | python3 -c '
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    print("unreported"); sys.exit(0)
n = (d.get("docker") or {}).get("networks") if isinstance(d, dict) else None
if not isinstance(n, dict) or "severity" not in n:
    print("unreported"); sys.exit(0)
p = n.get("addressPools") or {}
q = n.get("podNetworks") or {}
v = lambda x: "?" if x is None else x
print("%s headroom=%s pools=%s/%s (%s) autopod=%s retained=%s" % (
    n["severity"], v(n.get("reclaimableHeadroom")), v(p.get("used")), v(p.get("capacity")),
    p.get("source", "?"), v(q.get("total")), v(q.get("retained"))))
' 2>/dev/null || true)"
[ -n "$NETWORK_CAPACITY" ] || NETWORK_CAPACITY=unreported
case "$NETWORK_CAPACITY" in
  critical*|warning*)
    note "WARN: Docker network capacity $NETWORK_CAPACITY — new local pods may fail with HOST_NETWORK_CAPACITY; deploying does not change this (see docs/hosted-daemon-docker-networks.md)" ;;
  *) note "Docker network capacity: $NETWORK_CAPACITY" ;;
esac

# ---- deployment drain -----------------------------------------------------
# The initial active-pod snapshot is not enough: a pod can be created while the
# staged release builds. A durable daemon-owned drain closes admission, then we
# take a second snapshot before proceeding.
DEPLOY_DRAIN_ACTIVE=0
release_hosted_deploy_drain() {
  if [ "$DEPLOY_DRAIN_ACTIVE" -eq 1 ]; then
    if [ "$VERIFY_RELEASE" -eq 1 ] && [ "$SWAP_ATTEMPTED" -eq 1 ] && [ "$DEPLOY_VERIFIED" -ne 1 ]; then
      note "release unverified: retaining the existing maintenance drain until its expiry; inspect and renew maintenance before recovery"
      return
    fi
    curl -sS --max-time 10 -X DELETE "$DAEMON/maintenance/hosted-deploy-drain" \
      -H "Authorization: Bearer $TOKEN" >/dev/null 2>&1 || true
    DEPLOY_DRAIN_ACTIVE=0
  fi
}

if [ -n "$TOKEN" ] && [ -n "$DAEMON" ]; then
  DRAIN_RESPONSE="$(curl -sS --fail --max-time 10 -X POST "$DAEMON/maintenance/hosted-deploy-drain" \
    -H "Authorization: Bearer $TOKEN" \
    -H 'Content-Type: application/json' \
    --data '{"ttlSeconds":1800}')" || DRAIN_RESPONSE=""
fi

DRAIN_EXPIRY="$(printf '%s' "$DRAIN_RESPONSE" | python3 "$RESTART_SAFETY_PY" drain 2>/dev/null)" ||
  die "cannot verify the hosted deployment drain — refusing deployment"
DEPLOY_DRAIN_ACTIVE=1
trap release_hosted_deploy_drain EXIT
note "hosted deployment drain active"

GATE_PHASE=post-drain
ACTIVE_AFTER_DRAIN="$(active_count)"
if [ "$ACTIVE_AFTER_DRAIN" = 'drain?' ]; then
  DEPLOY_DRAIN_ACTIVE=0 # the drain no longer matches this deployment
  die "could not verify the drain after activation — refusing deployment"
fi
[ "$ACTIVE_AFTER_DRAIN" != "?" ] ||
  die "could not determine active pods after drain activation — refusing deployment"
if [ "$ACTIVE_AFTER_DRAIN" != "0" ]; then
  if [ "$FORCE" -eq 0 ]; then
    die "${ACTIVE_AFTER_DRAIN} restart-blocking pod(s) remain after drain activation — refusing deployment"
  fi
  note "FORCE: $ACTIVE_AFTER_DRAIN restart-blocking pod(s) still active after drain"
fi

# ---- confirm --------------------------------------------------------------
echo
echo "  DEPLOY PLAN"
echo "  VM:        $RG/$VM"
echo "  live:      $LIVE_SHA"
echo "  target:    $TARGET_SHA  ($TARGET_REF)"
echo "  mode:      $([ "$FULL" -eq 1 ] && echo 'FULL (clone + install)' || echo 'overlay (reuse node_modules)')"
echo "  browser:   $([ "$PREWARM_PLAYWRIGHT" -eq 1 ] && echo 'prewarm + launch-check daemon Playwright Chromium' || echo 'SKIPPED')"
echo "  reviewer:  ensure claude + codex CLIs for hosted review paths"
echo "  rollback:  scripts/deploy-hosted-daemon.sh --rollback $LIVE_SHA"
echo
if [ "$ASSUME_YES" -eq 0 ]; then
  printf "Proceed? [y/N] "
  read -r ans
  case "$ans" in y|Y|yes) ;; *) die "aborted by user";; esac
fi

NEW="$RELEASES/$TARGET_SHA"
TMP="/tmp/autopod-deploy-$TARGET_SHA"

# ---- build new release on the VM (no swap yet) ---------------------------
note "building release $TARGET_SHA on the VM (this can take a while)"

if [ "$FULL" -eq 1 ]; then
  BUILD_SCRIPT="
set -eu
NEW=$NEW
TMP=$TMP
run_and_tail() {
  log=\"\$1\"
  lines=\"\$2\"
  shift 2
  if ! \"\$@\" >\"\$log\" 2>&1; then
    tail -n 80 \"\$log\" || true
    exit 1
  fi
  tail -n \"\$lines\" \"\$log\" || true
}
echo '=== clean clone of target ==='
sudo -u ewi rm -rf \"\$TMP\"
run_and_tail /tmp/autopod-clone-$TARGET_SHA.log 2 sudo -u ewi git clone --no-checkout '$REPO_URL' \"\$TMP\"
run_and_tail /tmp/autopod-fetch-$TARGET_SHA.log 1 sudo -u ewi git -C \"\$TMP\" fetch --depth 1 origin $TARGET_SHA_FULL
sudo -u ewi git -C \"\$TMP\" checkout -q $TARGET_SHA_FULL
echo \"checked out: \$(sudo -u ewi git -C \"\$TMP\" rev-parse HEAD)\"
echo '=== install + build (all packages) ==='
run_and_tail /tmp/autopod-build-$TARGET_SHA.log 24 sudo -u ewi -H bash -lc \"cd \$TMP && npx --yes pnpm@9.15.4 install --frozen-lockfile && npx --yes pnpm@9.15.4 build\"
echo '=== stage as new release ==='
rm -rf \"\$NEW\"
mv \"\$TMP\" \"\$NEW\"
chown -R ewi:ewi \"\$NEW\"
ls -la \"\$NEW/packages/daemon/dist/index.js\"
echo '=== BUILD DONE (symlink NOT swapped) ==='
"
else
  # Overlay mode: reuse current release's node_modules, overlay changed source.
  BUILD_SCRIPT="
set -eu
SRC=$RELEASES/$LIVE_SHA
NEW=$NEW
TMP=$TMP
run_and_tail() {
  log=\"\$1\"
  lines=\"\$2\"
  shift 2
  if ! \"\$@\" >\"\$log\" 2>&1; then
    tail -n 80 \"\$log\" || true
    exit 1
  fi
  tail -n \"\$lines\" \"\$log\" || true
}
echo '=== copy current release (reuses node_modules) ==='
rm -rf \"\$NEW\"
cp -a \"\$SRC\" \"\$NEW\"
# Runtime data lives in DATA_DIR (preflight-checked); never carry a stale
# release-local copy forward.
rm -rf \"\$NEW/packages/daemon/.autopod-data\"
echo '=== fetch target source ==='
sudo -u ewi rm -rf \"\$TMP\"
run_and_tail /tmp/autopod-clone-$TARGET_SHA.log 1 sudo -u ewi git clone --no-checkout '$REPO_URL' \"\$TMP\"
run_and_tail /tmp/autopod-fetch-$TARGET_SHA.log 1 sudo -u ewi git -C \"\$TMP\" fetch --depth 1 origin $TARGET_SHA_FULL
sudo -u ewi git -C \"\$TMP\" checkout -q $TARGET_SHA_FULL
echo \"target source: \$(sudo -u ewi git -C \"\$TMP\" rev-parse HEAD)\"
echo '=== overlay changed files ==='
while IFS= read -r f; do
  [ -z \"\$f\" ] && continue
  mkdir -p \"\$NEW/\$(dirname \"\$f\")\"
  cp \"\$TMP/\$f\" \"\$NEW/\$f\"
done <<'CHANGED_EOF'
$CHANGED_FILES
CHANGED_EOF
echo '=== remove deleted files ==='
while IFS= read -r f; do
  [ -z \"\$f\" ] && continue
  rm -f \"\$NEW/\$f\"
done <<'DELETED_EOF'
$DELETED_FILES
DELETED_EOF
echo '=== bind target Git identity ==='
rm -rf \"\$NEW/.git\"
mv \"\$TMP/.git\" \"\$NEW/.git\"
chown -R ewi:ewi \"\$NEW\"
echo '=== rebuild (turbo rebuilds only changed packages) ==='
run_and_tail /tmp/autopod-build-$TARGET_SHA.log 24 sudo -u ewi -H bash -lc \"cd \$NEW && npx --yes pnpm@9.15.4 build\"
sudo -u ewi rm -rf \"\$TMP\"
ls -la \"\$NEW/packages/daemon/dist/index.js\"
echo '=== BUILD DONE (symlink NOT swapped) ==='
"
fi

BUILD_OUT="$(remote "$BUILD_SCRIPT")"
echo "$BUILD_OUT"
echo "$BUILD_OUT" | grep -q "BUILD DONE" || die "build did not complete — see output above; symlink untouched"

# ---- prewarm reviewer CLIs (no swap yet) ---------------------------------
note "ensuring hosted reviewer CLIs are installed on the VM"
REVIEWER_CLI_SCRIPT="
set -eu
SERVICE=$SERVICE
SERVICE_USER=$SERVICE_USER
SYSTEMD_PATH='$SYSTEMD_PATH'
CLAUDE_CLI_NPM_PACKAGE='$CLAUDE_CLI_NPM_PACKAGE'
CODEX_CLI_NPM_PACKAGE='$CODEX_CLI_NPM_PACKAGE'

command -v npm >/dev/null 2>&1 || { echo NPM_MISSING; exit 1; }

ensure_npm_cli() {
  name=\"\$1\"
  package=\"\$2\"
  upper=\"\$(printf '%s' \"\$name\" | tr '[:lower:]' '[:upper:]')\"

  if ! PATH=\"\$SYSTEMD_PATH\" command -v \"\$name\" >/dev/null 2>&1; then
    echo \"=== installing \$name from \$package ===\"
    npm install -g \"\$package\"
  fi

  if ! PATH=\"\$SYSTEMD_PATH\" command -v \"\$name\" >/dev/null 2>&1; then
    global_bin=\"\$(npm prefix -g)/bin/\$name\"
    discovered=\"\$(command -v \"\$name\" 2>/dev/null || true)\"
    if [ -x \"\$global_bin\" ]; then
      ln -sfn \"\$global_bin\" \"/usr/local/bin/\$name\"
    elif [ -n \"\$discovered\" ] && [ -x \"\$discovered\" ]; then
      ln -sfn \"\$discovered\" \"/usr/local/bin/\$name\"
    fi
  fi

  resolved=\"\$(PATH=\"\$SYSTEMD_PATH\" command -v \"\$name\" 2>/dev/null || true)\"
  [ -n \"\$resolved\" ] || { echo \"\${upper}_CLI_MISSING\"; exit 1; }

  echo \"\$name: \$resolved\"
  version_log=\"/tmp/autopod-\$name-version.log\"
  if ! sudo -u \"\$SERVICE_USER\" -H env PATH=\"\$SYSTEMD_PATH\" \"\$resolved\" --version >\"\$version_log\" 2>&1; then
    if ! sudo -u \"\$SERVICE_USER\" -H env PATH=\"\$SYSTEMD_PATH\" \"\$resolved\" --help >\"\$version_log\" 2>&1; then
      tail -n 20 \"\$version_log\" || true
      echo \"\${upper}_CLI_UNRUNNABLE_AS_\$SERVICE_USER\"
      exit 1
    fi
  fi
  head -n 1 \"\$version_log\" || true
}

ensure_npm_cli claude \"\$CLAUDE_CLI_NPM_PACKAGE\"
ensure_npm_cli codex \"\$CODEX_CLI_NPM_PACKAGE\"

echo '=== OpenRouter support ==='
if systemctl show \"\$SERVICE\" -p Environment 2>/dev/null | grep -q 'OPENROUTER_API_KEY'; then
  echo 'OPENROUTER_API_KEY is configured in the service environment'
else
  echo 'OPENROUTER_API_KEY not found in the service environment; per-profile OpenRouter credentials still work'
fi
echo REVIEWER_CLI_PREWARM_OK
"
REVIEWER_CLI_OUT="$(remote "$REVIEWER_CLI_SCRIPT")"
echo "$REVIEWER_CLI_OUT"
echo "$REVIEWER_CLI_OUT" | grep -q "REVIEWER_CLI_PREWARM_OK" || die "reviewer CLI prewarm failed — symlink untouched"

# ---- prewarm host browser cache (no swap yet) -----------------------------
if [ "$PREWARM_PLAYWRIGHT" -eq 1 ]; then
  note "prewarming daemon Playwright Chromium on the VM"
  # Azure Run Command enters as root. Drop privileges before entering the
  # checkout; release code must not install host OS packages or write root logs.
  PREWARM_SCRIPT="
set -eu
if ! /usr/bin/sudo -n -u ewi -H -- /usr/bin/setpriv --no-new-privs /bin/sh -eu -s -- '$NEW/packages/daemon' >/dev/null 2>&1 <<'BROWSER'
cd \"\$1\"
test -x ./node_modules/.bin/playwright
PLAYWRIGHT_SKIP_BROWSER_GC=1 ./node_modules/.bin/playwright install chromium
node -e 'const {chromium}=require(\"playwright\"); (async()=>{const browser=await chromium.launch({headless:true}); await browser.close()})().catch(()=>process.exit(1))'
BROWSER
then
  echo PLAYWRIGHT_PREWARM_FAILED
  exit 1
fi
echo PLAYWRIGHT_PREWARM_OK
"
  PREWARM_OUT="$(remote "$PREWARM_SCRIPT")"
  echo "$PREWARM_OUT"
  grep -qxF PLAYWRIGHT_PREWARM_OK <<<"$PREWARM_OUT" || die "browser install or launch failed as ewi; check provisioned Linux dependencies before staging again — symlink untouched"
else
  note "skipping Playwright Chromium prewarm (--skip-playwright-prewarm)"
fi

# ---- verify built bundle (optional semantic gate) -------------------------
if [ -n "$VERIFY_STRING" ]; then
  note "verifying built bundle contains: $VERIFY_STRING"
  VERIFY_STRING_B64="$(printf '%s' "$VERIFY_STRING" | base64 | tr -d '\n')"
  VOUT="$(remote "
DIST=$NEW/packages/daemon/dist
VERIFY_MARKER=\$(printf '%s' '$VERIFY_STRING_B64' | base64 -d)
if grep -R -qF --include='*.js' --include='*.py' --exclude='*.map' -- \"\$VERIFY_MARKER\" \"\$DIST\"; then echo VERIFY_OK; else echo VERIFY_MISSING; fi
")"
  echo "$VOUT" | grep -q VERIFY_OK || die "expected string NOT in built bundle — refusing swap. Rollback unaffected (current still $LIVE_SHA)."
  note "bundle verify OK"
fi

if [ "$STAGE_ONLY" -eq 1 ]; then
  release_hosted_deploy_drain
  trap - EXIT
  note "STAGED $TARGET_SHA ($TARGET_SHA_FULL); current release unchanged"
  exit 0
fi

# ---- final restart-blocking-pod gate + atomic swap ------------------------
# The drain blocks new admission. Query the VM instead of relying on an access
# token that may have expired during build/prewarm. The assertion and restart share
# one remote shell to minimize the interval between observation and switch.
note "swapping symlink + restarting $SERVICE"
final_gate_refused() {
  if printf '%s\n' "$SWAP_OUT" | grep -qxF FINAL_GATE_REFUSED; then
    SWAP_ATTEMPTED=0 # explicit pre-switch refusal: the maintenance drain may be released
    if printf '%s\n' "$SWAP_OUT" | grep -qxF DEPLOY_DRAIN_UNVERIFIED; then
      DEPLOY_DRAIN_ACTIVE=0
    fi
    die "final gate refused before the release switch — live release $LIVE_SHA unchanged, nothing to roll back"
  fi
}
SWAP_ATTEMPTED=1
if ! SWAP_OUT="$(remote "
set -eu
cd $CURRENT_LINK/packages/daemon
PREV=\$(readlink $CURRENT_LINK)
if [ \"\$(basename \"\$PREV\")\" != '$LIVE_SHA' ]; then
  echo 'live release changed during staging; refusing to replace another deployment'
  echo FINAL_GATE_REFUSED
  exit 1
fi
FORCE=$FORCE
if [ '$RESTART_INVENTORY_MODE' = fresh ] &&
   ! grep -Fq 'AUTOPOD_HOSTED_RESTART_INVENTORY' $NEW/packages/daemon/dist/index.js; then
  echo 'staged daemon does not support inventory restart fences'
  echo FINAL_GATE_REFUSED
  exit 1
fi
$(restart_safety_command "" "$DRAIN_EXPIRY" switch)
if ! FINAL_RESULT=\$(restart_safety) || [ \"\$(readlink $CURRENT_LINK)\" != \"\$PREV\" ]; then
  echo 'Final restart safety or live release identity could not be verified'
  echo FINAL_GATE_REFUSED
  exit 1
fi
FINAL_ACTIVE=\${FINAL_RESULT#RESTART_SAFETY=}
if [ \"\$FINAL_ACTIVE\" != 0 ]; then
  if [ \"\$FORCE\" != 1 ]; then
    echo \"\$FINAL_ACTIVE active pod(s) at final restart gate — refusing deployment\"
    echo FINAL_GATE_REFUSED
    exit 1
  fi
  echo \"FORCE: restarting with \$FINAL_ACTIVE active pod(s) at final gate\"
fi
ln -sfn $NEW $CURRENT_LINK
systemctl restart $SERVICE
echo \"prev: \$PREV\"
echo \"now:  \$(readlink $CURRENT_LINK)\"
wait_for_local_health() {
  attempt=1
  while [ \"\$attempt\" -le 12 ]; do
    if curl -sS --max-time 8 http://127.0.0.1:3100/health; then
      echo
      echo \"LOCAL_HEALTH_OK attempt=\$attempt\"
      return 0
    fi
    [ \"\$attempt\" -lt 12 ] && sleep 5
    attempt=\$((attempt + 1))
  done
  return 1
}
echo \"active: \$(systemctl is-active $SERVICE)\"
echo \"running on: \$(ps -o args= -C node | grep -o '$RELEASES/[^/]*' | head -1)\"
health_result=ok
wait_for_local_health || health_result=fail
echo '--- journal tail ---'
journalctl -u $SERVICE -n 12 --no-pager 2>&1 | tail -12
service_state=\$(systemctl is-active $SERVICE)
echo \"FINAL_SERVICE_STATE: \$service_state\"
if [ \"\$service_state\" = active ]; then echo SERVICE_ACTIVE_OK; else echo SERVICE_ACTIVE_FAIL; fi
if [ \"\$health_result\" = ok ]; then echo LOCAL_HEALTH_FINAL_OK; else echo HEALTH_FAIL; fi
")"; then
  echo "$SWAP_OUT"
  final_gate_refused
  die "remote final gate or restart failed — symlink may be unchanged; inspect output above"
fi
echo "$SWAP_OUT"
# Run Command reports transport success even when the guest script exits 1, so
# an explicit pre-switch refusal must be recognised here, not as a failed restart.
final_gate_refused

# ---- post-verify ----------------------------------------------------------
echo "$SWAP_OUT" | grep -q "SERVICE_ACTIVE_OK" || die "service not active after restart — ROLL BACK: scripts/deploy-hosted-daemon.sh --rollback $LIVE_SHA"
echo "$SWAP_OUT" | grep -q "LOCAL_HEALTH_FINAL_OK" || die "local /health failed — ROLL BACK: scripts/deploy-hosted-daemon.sh --rollback $LIVE_SHA"

note "checking external HTTPS health"
HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 12 "$HEALTH_URL" || echo 000)"
[ "$HTTP_CODE" = "200" ] || die "external health returned $HTTP_CODE — investigate (Caddy?). ROLL BACK: scripts/deploy-hosted-daemon.sh --rollback $LIVE_SHA"
note "external HTTPS health 200 OK"
if [ "$VERIFY_RELEASE" -eq 1 ]; then
  if ! curl -fsS --max-time 12 "$HEALTH_URL" | EXPECTED_RELEASE_SHA="$TARGET_SHA_FULL" python3 -c '
import json, os, re, sys
try:
    raw = sys.stdin.buffer.read(65537)
    if len(raw) > 65536:
        raise ValueError("response bound")
    release = json.loads(raw).get("release")
    valid = (isinstance(release, dict)
        and release.get("commitSha") == os.environ["EXPECTED_RELEASE_SHA"]
        and release.get("dirty") is False
        and release.get("source") == "build"
        and isinstance(release.get("validationImplementationHash"), str)
        and re.fullmatch(r"[a-f0-9]{64}", release["validationImplementationHash"]) is not None)
    if not valid:
        raise ValueError("identity mismatch")
except (ValueError, TypeError, AttributeError):
    sys.exit(1)
print("RELEASE_IDENTITY_OK")
'; then
    die "release identity was not verified; preserve the database and inspect the staged release before recovery"
  fi
fi
DEPLOY_VERIFIED=1
release_hosted_deploy_drain
trap - EXIT

# ---- prune old releases ---------------------------------------------------
note "pruning old releases (keep $KEEP newest others, plus current and previous-live)"
# Emits the remote pruning script (also exercised by deploy-hosted-daemon.test.sh).
# Protected: current + previous-live, never pruned and not counted against KEEP.
# Of the rest, the KEEP newest are retained; older ones are removed.
prune_script() {
  cat <<PRUNE_EOF
set -eu
cur=\$(basename \$(readlink $CURRENT_LINK))
keep_set=" \$cur $LIVE_SHA "
i=0
for d in \$(ls -1dt $RELEASES/*/ 2>/dev/null); do
  name=\$(basename "\$d")
  case "\$keep_set" in *" \$name "*) echo "keep (protected): \$name"; continue;; esac
  i=\$((i+1))
  if [ "\$i" -gt $KEEP ]; then echo "prune: \$name"; rm -rf "\$d"; else echo "keep: \$name"; fi
done
PRUNE_EOF
}
PRUNE_OUT="$(remote "$(prune_script)")"
echo "$PRUNE_OUT"

echo
note "DEPLOYED $LIVE_SHA -> $TARGET_SHA"
echo "  rollback if needed:  scripts/deploy-hosted-daemon.sh --rollback $LIVE_SHA"
