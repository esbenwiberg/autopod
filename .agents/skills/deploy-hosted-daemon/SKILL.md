---
name: deploy-hosted-daemon
description: Deploy a commit to the hosted Autopod daemon VM (Azure, no SSH). Use when asked to deploy/ship/update/redeploy the hosted daemon, roll out a daemon fix to the cloud box, or roll back the hosted daemon. Wraps scripts/deploy-hosted-daemon.sh with the runbook judgment the bare script can't encode.
---

# /deploy-hosted-daemon

Ship a commit to the hosted Autopod daemon and verify it's actually live. The
muscle is `scripts/deploy-hosted-daemon.sh`; this skill is the runbook — when to
run it, which mode, and how to bail safely.

## What you're deploying to

- Azure VM `autopod-daemon` in resource group `ewi-sandboxes`. **No SSH** — all
  remote work goes through `az vm run-command invoke` (you must be `az login`'d).
- Caddy terminates HTTPS at
  `https://autopod-daemon-ewi.swedencentral.cloudapp.azure.com` → `127.0.0.1:3100`.
- Releases live at `/opt/autopod/releases/<sha>`; `/opt/autopod/current` is a
  symlink; systemd unit `autopod-daemon` runs the node process from it as `ewi`.

## The one command

```bash
scripts/deploy-hosted-daemon.sh                 # deploy origin/main HEAD
scripts/deploy-hosted-daemon.sh --target <sha>  # deploy a specific commit
scripts/deploy-hosted-daemon.sh --rollback <sha>  # repoint, restart, check health
```

A normal deploy builds the release, prewarms and launch-checks Chromium, and
checks any requested verification string **before** switching `current`. Failure
at those steps leaves the live release untouched.

The script then switches `current`, restarts the daemon, and checks local and
external health. If a post-swap health check fails, **the new release stays
selected**. There is no automatic rollback: use `--rollback <previous-sha>`
to switch back. On success, the script prunes old releases (keeping current,
previous-live and the `--keep N` newest others; default 2), then prints the
rollback command.

Local post-restart health is retried for up to roughly one minute. A busy host
can take longer than a fixed sleep to bind port 3100; only exhaustion of the
bounded retry window is a deployment failure.

## Judgment the script can't make for you

- **Queued pods survive restarts.** Provisioning, running, validating, paused and
  other active lifecycle states block ordinary deploys, including fleet-archived
  pods. The API preflight requests `archive=include` and accepts a complete
  compact page. Failed, malformed or paginated observations fall back to the
  live VM database. Review-held pods also use the VM check.
- **A narrow restart exception applies to disposal-fenced local tasks.** The
  gate looks for an exact accepted human Kill or Delete for the current
  generation and subject of an ordinary `review_required` Docker task. It
  checks execution history and auxiliary admissions, verifies a durable binding
  for each exact current and historical container to the configured local engine,
  and requires a complete, stable engine inventory with every container exited.
  An exact validation dispatch scope, Docker allocation record, or disposal
  target can establish the engine binding. A worker record marked `local` alone
  leaves its engine unknown and blocks restart. Containers present in the
  inventory must independently inspect as owned and exited. An earlier,
  engine-bound container can be absent from the idle inventory while legacy
  discard still lacks historical ownership or closure proof.
- **Restart qualification leaves cleanup pending.** Worktrees, bridges, receipts,
  review history and custody can remain. A stopped receipt by itself cannot
  qualify a pod. Missing or stale fences, a missing current container, conflicting
  or foreign engine evidence, any live Docker work, open retries or provider
  attempts, unsupported review or pipeline execution, linked/recovery work and
  incomplete observations still block. The VM check requires the systemd
  daemon's open hosted database and supports the standard local Docker Unix
  socket with verifiable launch configuration. Inspect the refusal and the exact
  pod's History/Recovery receipt for the outstanding evidence.
- **The last observation runs beside the switch.** The script checks again after
  enabling drain and reads SQLite and Docker afresh in the same VM shell as the
  switch and restart. A drain that changed, disappeared or expired also blocks
  the switch. The VM qualification uses the shipped disposal schema and works
  before the new daemon release is installed.
- **A final-gate refusal is not a failed deploy.** "final gate refused before the
  release switch … nothing to roll back" means `current` was never switched. Do
  not run `--rollback`; resolve the blocking pod and redeploy.
- **`--force` means explicit interruption authority.** Use it only after the
  user explicitly approves restarting despite the exact restart-blocking pods.
  It overrides a verified ordinary lifecycle count with loud warnings. Unscoped
  force counts local Docker disposal subjects as named blockers without qualifying
  their historical receipts. It requires fresh exact exit checks across the complete
  stable local engine inventory. This does not settle the ledger or finish cleanup.
  Unknown counts, an active or unverified local engine in this case, and an unavailable
  drain still stop the deploy. Azure sandboxes in `review_required` count as named restart blockers even
  with accepted disposal; the Docker-only exception cannot prove they are idle. Use
  `--force --force-only <id>,<id>` to limit approval to exact named held pods. A new
  blocker or a pod that leaves `review_required`, `validated` or `merge_pending` for
  another blocking state stops that deploy. Build, reviewer/browser prewarm, bundle
  verification and service health still apply.
- **Deps changed = different deploy.** If `package.json`/`pnpm-lock.yaml` moved
  between live and target, the node_modules-reuse shortcut is invalid. The script
  auto-detects this and switches to `--full` (clean clone + `pnpm install`). Trust
  that; don't override it back to overlay.
- **Drifted box = full build.** If the live release sha isn't in your local git
  (box drifted far from main, or built off a branch), overlay can't compute a safe
  file set — the script forces `--full`. Good. Let it.
- **Verify the right thing.** When you're deploying a *specific* fix, pass
  `--verify-string '<a code string from the change>'`. Use a literal that appears on **one line** in a
  generated `.js` or `.py` file under `packages/daemon/dist` and is unique to
  the change. The script searches built files line by line; it does not flatten
  newlines or search source maps.
- **Browser readiness is part of deploy.** Provision Playwright Linux
  dependencies **only as a separate host provisioning operation**, not from a
  release during deploy. The deploy installs daemon Chromium into the `ewi`
  service user's cache and launch-checks it as that user before swapping. Do not use `--skip-playwright-prewarm`
  unless this is an emergency deploy where browser validation is explicitly
  allowed to be degraded.
- **Daemon browser prewarm is paired with app-local prewarm.** Required facts of
  kind `browser-test` run app worktree commands such as `npm run smoke`; those
  commands may use a newer app-local Playwright than the daemon package.
  Validation now prewarms `node_modules/.bin/playwright install chromium` in the
  affected worktree before running the fact. If that still reports "Playwright
  browser executable is missing or mismatched", inspect the affected worktree as
  `ewi` and prewarm that version there, for example:
  `sudo -u ewi -H bash -lc 'cd /home/ewi/.autopod/worktrees/<pod> && npx playwright install chromium'`.
  Treat a waiver as a temporary operator decision, not durable browser coverage.

- **Docker network capacity is a host condition, not a deploy step.** The
  preflight prints `Docker network capacity: ...` from `/health?detail=full`
  and warns on `warning` or `critical`. It never blocks. A deploy neither frees
  nor consumes subnets. If it is critical, tell the user that new local pods
  fail with `HOST_NETWORK_CAPACITY` until capacity is freed. Do not "fix" it
  during a deploy:
  - Never `docker network rm` retained-checkpoint bridges.
  - Never edit `/etc/docker/daemon.json` or restart dockerd as part of a
    deploy. Without `live-restore`, a dockerd restart stops every running pod
    container.
  - Enlarging `default-address-pools` is a separate operator procedure with
    its own approval and maintenance window. See
    `docs/hosted-daemon-docker-networks.md`.

## Rollback discipline

Every successful full or overlay deployment prints the exact rollback command (`--rollback <prev-sha>`).
If anything looks off after deploy — external health not 200, journal errors,
behavior regressed — roll back first, diagnose second. The old release is still
on the box (pruning always protects both current and previous-live, on top of the
`--keep N` newest other releases, default 2 — so at most N+2 releases remain).

## Before you run

- `az login` done, on the right subscription.
- You can mint a daemon token (`ap token`) for the API observation and drain.
  Without it the preflight uses the VM database and deployment stops at drain
  acquisition.
- You're deploying a commit that's actually pushed to `origin` — the VM clones
  from GitHub, not from your laptop's working tree. Uncommitted local changes
  will NOT ship.

## After you run

- Confirm the final line shows `DEPLOYED <old> -> <new>` and external health was
  200.
- Confirm the output included `PLAYWRIGHT_PREWARM_OK`; otherwise the deploy
  should have stopped before swapping.
- If sandbox MCP behavior was part of the change, smoke a pod
  (`ap pod create --profile <sandbox> --task "..."`) to confirm end-to-end.
- Related runbook for TLS/Caddy/Entra (not code deploy): `docs/hosted-daemon-tls-entra.md`.
