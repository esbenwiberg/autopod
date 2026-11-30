# Hosted Azure sandbox restart verification — next implementation slice

The hosted deploy gate treats review-held Azure sandboxes as blockers. An operator
may explicitly authorize those exact held pods with `--force --force-only`, but
neither the disposal receipt nor the pod status establishes provider idleness.
Kill/Delete remain fenced independently of deployment and currently report
`sandbox_unsupported` for physical cleanup.

## Proposed read-only qualification

- Under the exact current deploy drain, select a bounded inventory from the live
  database with the service PID/DB identity and mutation checks already used by
  the final gate. Bind to full pod IDs, generations, and configured Azure
  execution scopes. Enumerate current and historical worker, validation and
  auxiliary allocations; refuse to infer targets from display names or a single
  current container field. Start with ordinary standalone workloads. Linked PR
  repairs require explicit history checks across claims before qualifying them.
- Query Azure via the daemon's existing authenticated data-plane client with a
  bounded read-only operation. Use the exact scope and sandbox ID, and verify
  provider identity and Autopod ownership labels before interpreting state. Do
  not use the normal lifecycle status call if it can settle a wake journal,
  record a sample, or trigger effects. An unavailable provider, unsupported
  resource, missing ownership, conflicting label, transition, or unverified
  historical absence does not prove idle.
- Require settled execution, validation, wakeup and other resource claims, no
  authorized mutation in flight, and independently observed stopped/suspended
  state for every selected allocation. Reject stale proof if the drain, claims,
  process or database identity changes. Perform the fresh proof in the final
  switch shell while the exact drain is still active. Do not consume a cached
  API receipt as a substitute for final observation.
- Keep the old-daemon fallback conservative: known held sandbox blockers remain
  named blockers rather than preventing classification of the fleet. Do not
  apply the Docker exception to the Azure namespace or infer idle from accepted
  Delete, a merged GitHub PR, or a missing receipt.

## Qualification and later cleanup

Cover stopped, running, transitional, 404, provider-unavailable, wrong scope,
foreign owner, linked historical allocations, unsettled wake and changed drain.
Exercise the live read-only provider path before allowing it to reduce the
restart blocker count. These proposed checks do not authorize any provider or
filesystem writes. A future cleanup implementation needs its own exact durable
stop/delete admission and post-effect observations; resume, delete, and worktree
removal are not part of restart verification.
