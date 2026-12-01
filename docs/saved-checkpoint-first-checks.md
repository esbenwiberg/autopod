# Saved checkpoint evidence for future first-checks recovery

Migration 291 records **prospective checkpoint provenance**. It does not
select an old worktree, admit validation, or publish work. A separate
checks-only candidate uses migration 292; it is **inactive in production**.

## Evidence produced

For a new completion capture on an ordinary first-generation unpublished
Sandbox PR task, the checkpoint controller can record a versioned receipt. It
requires the durable run for the exact task execution, generation, completion
cycle and Sandbox allocation ID, plus the same configured Sandbox namespace,
launch digest, branch and admitted base across capture. The existing capture
must verify transfer, bundle, import, lineage and materialization. A synthetic
dirty snapshot, rejected promotion or unverified transfer does not qualify.
The daemon additionally checks the exact committed quarantine ref, commit,
tree and base ancestry using only the local Git store. Captures without all this
evidence remain ordinary checkpoint projections. Interval capture and startup
reconciliation never mint these receipts.

The new verified projection and receipt commit in one SQLite transaction. If a
supplemental insert is specifically refused, and rollback and current authority
can be proved, the normal verified projection may be inserted alone. The daemon
records a bounded diagnostic and does not issue a receipt. Projection, identity,
conflict, and ambiguous transaction failures still propagate. The receipt is
append-only, independent of legacy projection updates, and protected
against replacement as well as update/delete; a replay reads the existing
exact key and never reinserts. The migration does not backfill, and a crash
that leaves only Git objects is not a recorded capture. An older daemon can
still update the checkpoint projection but does not produce receipts. A receipt
proves the exact bytes witnessed by one producing attempt. It is not proof of
current provider state, settled ownership, complete sandbox contents, original
physical checkout registration, or usable rollback/release authority. Neither
receipt existence nor absence alters cleanup. Git objects still have to be
available and verified when used; the recorded path is only a locator.

`prepareSavedCheckpointCheckout` is an internal, offline materializer for a
trusted exact capture descriptor. With a caller-fenced private root it verifies
the quarantined source, exports only that ref's reachable Git history, and
materializes the frozen branch in an independent object store with no remote or
alternates. It does not open the original worktree, copy ignored/untracked host
files, or touch the sandbox. It rejects a different ref, tree/base or existing
preparation root rather than substituting source. It is not itself an admission
or an authenticated selection endpoint.

## Checks-only contract

1. Inspect a settled, original held task and its exact recorded capture. Do not
   read from the original Sandbox. Check durable worker settlement and current
   generation, cycle, allocation ID/namespace, launch/configuration and task-wide
   absence of any validation execution, retry admission or result, competing
   custody and pending human decisions. Reject missing historical proof rather
   than enrolling from old pod-keyed `workspace_checkpoints` rows or Git refs.
2. Add authenticated human exact selection and a stable request binding that
   freezes the capture, task/run identity and check configuration. Admit once
   under the existing task, source, resource, validation and retry fences. The
   operator must be told this selects saved committed bytes, not any unsynced
   sandbox edits or reports. Keep original resources and reports held. Use an
   exclusive daemon-owned preparation directory with explicit custody and replay
   handling for both the Git preparation and fresh checks invocation.
3. Reuse normal configured checks, Facts and independent review on a distinct
   resource that can prove the exact candidate before and after the checks, without
   probing, waking or mutating the old Sandbox. Record an explicit checks-only
   result; even on pass it must not enter ordinary approval-side delivery, deploy,
   PR/merge, dependents or worker/rework paths. A later delivery decision would
   be a separate bounded operation.
4. Exercise authenticated production entrypoints and queue ownership in the
   `saved-host-first-checks` Git/SQLite Fact, including stale, unauthorized, busy,
   replay-after-restart, missing settlement, dirty/moved source and all legacy
   refusal cases. `saved-checkpoint-capture.integration.test.ts` validates producer
   persistence and isolated materialization only; it is not that Fact.

## Activation hold

The authenticated owner entrypoints are `GET /pods/:id/saved-host-checks?sequence=N`,
`POST /pods/:id/saved-host-checks`, and exact observation by request ID.
`ap saved-host-checks <id>` uses those endpoints. An unqualified daemon returns
`SAVED_HOST_CHECKS_ROLLOUT_HELD` without creating a claim or contacting a
provider. The same qualification gates observation of new saved-host refusal
receipts; ordinary source-refusal parking does not depend on that write. The
opt-in is injected only by local tests; there is no production flag.

The retained create path sends one Sandbox create request, binds a distinct
returned allocation to the held generation before polling, and compares the
provider readback to the exact create label before uploading. It does not use
ordinary spawn's cleanup on upload failure. Failed upload retains the known
allocation; ambiguous create retains the request and its potentially orphaned
pod-labelled resource, without redispatch. Retained upload, extraction and
checkout materialization refuse redirects and recheck candidate custody at
dispatch and on outcome. Extraction and checkout require a bounded native
observed exit (30 seconds each). Missing exit, timeout or lost transport holds
the candidate without cleanup or replay; stale custody cannot advance the pod
to running. Ordinary Sandbox traffic is unchanged. Before activation, qualify
the exact backend/image for these limits and receipt semantics. Restart on the
current reader does not probe, wake, or replay the fresh allocation.

**Required before enabling:** enforce a minimum runnable daemon version on
the database/daemon startup and rollback path, including every supported
startup lane that could read the same database, or independently verify
that the minimum supported rollback release already ships the startup and
reaper custody guards. Test downgrade, including an in-flight candidate
with a persisted allocation and one whose spawn reply was lost. An older
`reconcileSandboxSessions` can probe or wake a candidate in provisioning,
running, awaiting-input or paused before consulting the retained custody
ledger. A schema version or ordinary recovery's permanent blocked event is
not that guard. No deployment tooling or activation is included here.
