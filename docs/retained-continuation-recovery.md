# Retained agent continuation

A saved human answer is not proof that a worker received it, and a retained
container ID is not proof that the container is running.

## Preparation order

Detached human replies and task-feedback continuations use the original bound
resource. Before building resume environment variables, reading rotated auth,
writing registry credentials, probing the CLI or configuring a runtime:

1. Check the current lifecycle, container, provider/model binding, source location
   and unanswered decisions. Unverified task execution still blocks continuation.
2. Observe the original container status. A running resource needs no wakeup;
   a stopped resource gets a wakeup operation; deleted or unknown resources fail
   closed without spawning a replacement worker.
3. Recheck ownership after each awaited observation or wakeup. Observe Running
   before preparing credentials. A superseded continuation must not fail or
   configure the lifecycle that replaced it.
4. Keep the existing execution-provenance and runtime-priming checks before
   dispatch. Native Goal controls and retry/budget admission are unchanged.

This applies to ordinary auto-suspended sandboxes, not only resources marked for
recovery after a daemon restart. A wakeup failure retains the original resource
and dispatches no new worker.

## Human reply custody

Normal replies are recorded in the escalation history and queued for
`check_messages` in the same durable transaction, before wakeup or dispatch.
The worker must acknowledge delivery through the existing message protocol.
A credential-write failure, lost resume response or daemon restart must not turn
a recorded human answer into an implicitly consumed answer. Detached MCP
fallbacks retain the same text and are queued once, not twice.

## Ordinary Codex loses its Azure exec stream

Correlate the Azure `execStream` operation with the exact pod, lifecycle and
sandbox. A remote close after `startSent=true` leaves dispatch possible. Code
1006 means the connection closed abnormally and gives no backend cause. The
ordinary wrapper records PID and process start time for cancellation. It has no
authenticated child-exit receipt or supported reattachment protocol.

The runtime drains received output and can read the current session's rollout
under its existing ownership fence. A rollout can recover observed activity
and terminal records. A task summary, verified Git checkpoint and PID-wrapper
cleanup each establish different facts, and process exit can remain unknown
after all three. Previously the container manager erased the distinction
between a rejected transport and generic missing exit in
`sandbox-container-manager.ts` (`38ac99450`). Codex converted the rejection
into a timeout and took the generic cleanup path in `codex-runtime.ts`
(`f94c9569f`). A buffered
`turn_aborted` could also reach interruption admission after cleanup returned.

After the fix, a recognized ordinary stream loss without exit evidence retains
the original resource and marks the worker termination unverified. Any observed
terminal record is retained. The unresolved worker remains in the task execution
ledger, with no validation, delivery or automatic interruption admission. An
exit frame accepted before the close follows the existing exit path. Intentional
stop still uses its own settlement path. If ownership changes and the event
consumer closes before the adapter learns about the disconnect, the old run
stays held while its exit is unknown.

The separately qualified ordinary Codex supervisor can observe a private child
receipt bound to the exact exec and current owner. That mode requires both a
runtime opt-in and exact resource qualification. Native Goal also binds its
supervised process and durable ownership before dispatch. Ordinary local Docker
uses its own exec/termination evidence. Codex interruption recovery requires an
actual interruption indication, an exact session and settled prior execution,
then still checks ownership, outstanding decisions and task-wide retry and
budget admission. A dropped stream and partial rollout alone supply none of that
authority. This fix leaves the supervisor rollout and those admission rules in
place.

### Operator handoff for specific-skunk

For the reported failure on `ec417814477fb20f08d3c758c8c6ecc4ec5a44fe`, the
ordinary Codex 0.171.0 stream closed with 1006 during review corrections. The
reported 167 stdout events and rollout replay supplied no terminal proof or task
summary. Checkpoint 9 and its three commits are the verified saved source.
Uncaptured edits, reports and outstanding review calls may still need independent
inspection. The finalization row had no agent settlement, and there was no
pending termination claim or interruption admission. No host checks or PR ran.

Start with read-only inspection on the owning daemon:

```sh
ap status specific-skunk --json
ap reconcile-termination specific-skunk --json
ap retry-state specific-skunk --stage worker --json
ap retry-state specific-skunk --stage codex_interruption --json
ap retained-continuation specific-skunk --json
```

- **Current release and this historical attempt after upgrading.** Preserve
  the verified checkpoint and original sandbox, and correlate the original
  activity, execution and pre-submit review records. An empty termination claim
  list supplies no settlement evidence. This change issues no retrospective
  receipt. Retained continuation stays blocked while the original outcome is
  unknown. [Saved-host first checks](saved-checkpoint-first-checks.md) remains
  rollout-held and independently requires settlement and matching provenance.
  Leave the original held if evidence cannot be established. If the owner
  independently resolves overlap and outstanding side effects, a separately
  authorized distinct task can use reviewed, explicitly selected saved source
  under normal checks. It has its own outcome and leaves the original failure
  history intact.
- **A future loss on the fixed release.** Inspect the pending run with
  `ap reconcile-termination <full-pod-id> --json`. A supported reconciliation
  requires a dispatch-bound owner and backend-confirmed deletion of that exact
  sandbox. If deletion is already established after source and report custody
  are secured, the authenticated owner can apply the receipt with the exact run
  ID and a reason. The receipt only reconciles termination. Any further
  execution needs its own admission, and all checks still run normally.

The local regression uses the real Azure adapter, sandbox manager and Codex
runtime with synthetic frames. On the incident baseline the 1006 case
reproduced the generic exit error and issued a cleanup command. With a buffered
interruption record it also tried to admit recovery. The fixed path is exercised
by `codex-sandbox-stream-loss.test.ts`, including observed exit, terminal record
without exit, and superseded ownership. The same fixture drives the production
event consumer and task ledger to verify retention and refusal of repeated
worker, validation and PR requests. Live Azure process and release qualification
remain operator checks.

## Current readiness and automatic retention

An explicitly cleared current validation result is unknown; a historical pass
must not silently replace it. Cached ready snapshots are projected against the
current lifecycle and proof on detail/list reads without rewriting historical
approval. Code delivery, current-source validation, runtime recovery and report
preservation remain separate.

Automatic terminal reaping no longer wakes, checkpoints or deletes failed
sandboxes. Git checkpoints do not establish preservation of ignored reports.
Completed/killed resources also remain held while task runs or validation exits
are unsettled. Orphan detection includes unresolved dispatch-bound resources
even after the current pod's container pointer is cleared, retains possible
sources labelled for failed/review-required owners, and rechecks claims before
each deletion. A label only justifies retention, never source adoption or proof
of backend termination. Existing exact-source external-delivery holds still
apply. This can retain billable storage indefinitely; it is not a report archive
or an automatic cleanup permission.

## Durable wakeup custody

The Azure adapter uses the SQLite journal described in
[`sandbox-wakeup-recovery.md`](sandbox-wakeup-recovery.md). Potentially dispatched
resumes survive restart and cannot be blindly reposted. Revoking an unsent
claim cannot revoke an admitted transport. Caller ownership checks propagate
through provider/auth awaits. Legacy stopped resources without a Running
baseline fail closed; this deliberately does not turn old uncertain restores
into retry permission.

Inline failed-worker checkpointing no longer deletes the original sandbox.
Stopped, active/unsettled or unverified-validation resources are not restored
for that background collection. Pending wakeup claims also fence explicit
cleanup/Kill/Delete and backend deletion; current-pointer loss does not release
the resource, and a recorded owner label retains its host source too.

## Scope and remaining work

The sequencing/custody fix does not itself establish that an outcome-unknown
provider resume was accepted, terminate an old execution, adopt a newer remote
source revision, or recover inaccessible reports. It does not authorize a retry,
reset task-wide accounting, waive validation, or complete a pod whose delivery is
unresolved. Provider diagnosis for pre-journal uncertain restores, reviewed legacy recovery
controls and verified capture/release of report-retention holds remain separate
recovery concerns. No provider timeout is treated as termination or as permission
to blindly repeat its mutation.
