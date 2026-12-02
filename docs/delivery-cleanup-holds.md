# Delivery confirmed; cleanup held

A provider-confirmed merge, proof that it contains a particular source, the
original execution's result, and the disposition of its resources are four
separate facts. A PR can contain amendments not covered by the original
validation. A completed pod or an accepted disposal request does not prove a
sandbox, volume, worktree or report has been removed. Missing checkout bytes do
not mean that compute stopped billing.

## Incident handling and retained cost

**Owner:** The daemon/platform on-call owns the remediation ticket from the
first `DELIVERY_CLEANUP_HELD` alert. Assign a named operator in the incident
record, notify the original task owner (who decides what must be preserved),
and enlist the sandbox/Docker or storage owner and the subscription cost owner.
Assign those contacts and agree the escalation SLO before enabling on a hosted
daemon. Installing migration 294 with this daemon build enables the fence; this
document is not permission to deploy or to act on an existing incident.

1. Read the authorized disposition. Record pod ID, lifecycle generation,
   operation/intent and publication references, provider PR and candidate/merged
   heads, diagnostic code, timestamp and report uncertainty. Check other active
   custody and disposal receipts. Do not retry approval or merge to settle
   cleanup, and do not infer a stopped workload from `complete`.
2. In restricted daemon logs and the platform inventory correlate the exact
   bound execution/backend, checkout registration/mount, and allocation
   records. An observed `cwd_missing_at_probe` or `git_unresolved_at_probe` is
   evidence **at the probe**, not a cause reconstructed at the original spawn
   time. If either identity is missing or disagrees, record it as unverified;
   do not guess a replacement from the branch or container name. Preserve logs
   and reports via an already authorized non-destructive path where available.
   Do not paste credentials, raw Git stderr, tenant identifiers or workstation
   paths into shared incident tickets.
3. Keep the ticket open and assign a next review time, not an expiry. Running
   sandbox compute and retained storage may continue accruing charges; Docker
   resources and host storage may continue consuming capacity. Compare exact
   namespace/ID evidence with the platform's metering report and update the
   ticket with the cost estimate, its coverage/unknown intervals, budget owner
   acknowledgement and follow-up. Don't set costs to zero from a missing cwd,
   stopped-looking UI, partial meter or empty platform list. Escalate promptly
   to the platform incident lead and cost owner if the resource cannot be
   identified or the retained spend exceeds the agreed escalation threshold.
4. **No v1 release endpoint, manual SQL override, timeout, or reaper exception.**
   For settlement, escalate through the daemon/platform incident lead with the
   exact recorded operation, current resource inventory, preservation evidence,
   and a named human owner decision for each resource (retain, preserve then
   dispose, or separately approve loss). Record who approved each decision, its
   reason, time and cost impact in the incident ticket. If provider actions are
   unavailable, leave cleanup unresolved and escalate to the platform owner;
   an accepted unsupported sandbox disposal is not a workaround. A supported
   future settlement must durably admit exact destructive operations **before**
   dispatch and record independently observed outcomes (including prior
   effects, absent, present, or unknown) **after** dispatch. Until that path is
   qualified and explicitly authorized, keep the fence and cost follow-up open.
   It cannot undo a delete that was already dispatched, nor should a transport
   reply or vanished live binding be retroactively recorded as release.

## Read projection and task-only attribution

`GET /pods/:podId/delivery-disposition` is human-only, no-store, and requires the
exact pod owner with delegated operator/admin authority (an app token, admin
role alone, or viewer is insufficient). The same versioned projection appears
as optional `deliveryDisposition` on authorized `GET /pods/:podId/recoverable-work`.
It neither grants export access nor blocks export when unavailable. No provider
lookup, checkout repair, sandbox wake, or cleanup is triggered by either read.

Synthetic amended merge with missing checkout (example IDs and SHA values):

```json
{
  "contract": "delivery-disposition-v1",
  "podId": "example-a",
  "generation": 2,
  "asOf": "2026-12-02T09:19:18Z",
  "execution": {"status": "complete", "validation": "pass"},
  "associationBinding": null,
  "delivery": [{
    "kind": "provider_merged", "origin": "merge_journal", "scope": "published_source",
    "operationId": "merge-intent-a", "generation": 2,
    "prUrl": "https://github.com/example/repo/pull/303", "provider": "github",
    "repository": "https://github.com/example/repo", "baseBranch": "main", "branch": "example-a",
    "relation": "includes_source", "headSha": "1111111111111111111111111111111111111111",
    "treeSha": "2222222222222222222222222222222222222222",
    "mergedHeadSha": "3333333333333333333333333333333333333333",
    "observedAt": "2026-12-02T09:19:17Z"
  }],
  "deliveryReconciliationRequired": false,
  "custody": {"disposition": "held", "costs": "may_continue", "records": [{
    "origin": "post_merge_inspection", "operationId": "merge-intent-a", "generation": 2,
    "disposition": "held", "reports": "unknown", "diagnostic": "cwd_missing_at_probe",
    "observedAt": "2026-12-02T09:19:18Z", "blocker": "operator_reconciliation_required",
    "resources": [
      {"resourceRef": "opaque-a", "kind": "sandbox", "disposition": "held", "presence": "unverified", "executionNamespace": "recorded"},
      {"resourceRef": "opaque-b", "kind": "worktree", "disposition": "held", "presence": "unverified"}
    ]
  }]},
  "unavailable": []
}
```

`mergedHeadSha` is the provider's merged **PR head**, not the resulting merge
commit. `execution.validation` is the original pod's result, not the result of
checking any amendments. `retained_candidate` means a particular retained
candidate was bound and proved by its own receipt, not that any other original
execution was approved. Show conflicting evidence, not the last stored receipt;
`deliveryReconciliationRequired` flags competing provider heads/targets or a
same-generation independent report that conflicts with source-bound proof for
the same PR. Evidence from a different generation remains scoped to it. An
empty delivery array means unobserved, not unmerged. For a legacy completed row
without receipts, custody is `unknown` and no records are manufactured from
activity text. `released_confirmed` is per resource with a positive absence
receipt; it is not inferred for a whole pod. `resourceRef` is opaque; no host
paths, raw container IDs or secret-bearing URLs are returned. A resource with
`executionNamespace: "unverified"` still has a protective binding when known,
but requires exact namespace reconciliation. The status is not proof of presence.

Where an immutable task/target binding is available, the authorized pod owner
may append a **report**, via `POST /pods/:podId/task-delivery-observations`:

```json
{
  "requestKey": "fdde16e0-e86b-434f-83d6-e31ed656e34a",
  "expectedGeneration": 1,
  "expectedBinding": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "relation": "independent_reimplementation",
  "prUrl": "https://github.com/example/repo/pull/782",
  "reason": "A separate implementation addressed the brief; the original checkout had no diff."
}
```

Use the actual `associationBinding` from GET rather than the placeholder.
The report is accepted only for an allowlisted canonical PR identity under the
frozen repository/provider, scoped to the task's frozen base. The report's
`baseBranch` is the task target, **not** an observation of that PR's base or its
merge state. An identical request/key returns the same attribution; a changed
request or superseded generation/binding conflicts. The response is
`kind: "reported"`, `origin: "human_task_association"`, `scope: "task_only"`,
with the server-attributed actor, reason, operation ID and time. It contains no
provider merge/ancestry claim. This path does not approve, validate, publish,
complete, release dependents, change custody, or change costs. An original
`failed` or `review_required` execution stays that way; Recovery and normal new
admission remain independent.
