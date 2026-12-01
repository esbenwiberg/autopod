# Saved checkpoint evidence for future first-checks recovery

The daemon can record **prospective checkpoint provenance**, not select an old
worktree, admit validation, or publish work. There is no new HTTP or CLI control.
The ordinary checkpoint, continuation, retry, cleanup and delivery policies do
not read this evidence and are unchanged.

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

## What the scoped follow-up must do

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
