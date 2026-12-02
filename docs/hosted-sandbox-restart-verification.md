# Hosted Azure sandbox restart verification

Ordinary hosted deployment can exempt a standalone Azure task in
`review_required` after an authenticated human Kill or Delete has fenced its
exact current generation and the running daemon independently observes idle
execution. Qualification preserves the pod, source and files. Kill and Delete
retain their own outcome and cleanup policies.

## What the gate checks

- The read-only SQLite snapshot binds pod, singleton task, execution, exact
  disposal subject and generation. Scoped compute history supplies exact Azure
  IDs. The current pod and settled worker and validation claims account for those
  IDs against their startup admissions. The initial scope supports one
  unambiguous successful startup per allocation generation. A missing startup,
  an ambiguous same-generation replacement, a second unbound sandbox, or an
  unsupported allocation journal blocks. Historical exact validation also
  needs its published execution result and settled owning admission. Open
  worker, validation, wake, publication and other conflicting custody block.
  Linked, recovered, managed and external auxiliary executions remain blocking.
- A private Unix socket connects the gate to the systemd MainPID running with
  the configured Azure client and identity. The gate checks Linux peer PID and
  UID. The daemon checks the exact configured endpoint, subscription, resource
  group and sandbox group against the durable resource scope. The socket
  carries resource references and observation results. Azure credentials stay
  inside the running daemon.
- Each observation reads the group inventory and independently GETs every
  durable ID. A successful list, including one without a continuation, can
  omit a known resource. Only an exact provider `SandboxNotFound` response or
  an exact owned `Stopped` or `Suspended` response qualifies. Generic 404s,
  transitional state, inconsistent ownership and any extra allocation attributed
  to the pod block. A disposal receipt can identify historical targets. Those
  targets still need independent custody and a fresh exact GET.
- The same gate runs at preflight, after drain activation and beside the release
  switch. The two latter observations use the exact active drain. The gate
  checks PID, database identity and SQLite changes across observation and
  verifies the live release immediately before switching. The durable disposal
  fence applies at Azure create and wake dispatch, including terminal and
  retained execution wakeups. The daemon checks for in-flight work before and
  after provider reads.

## Compatibility and staged rollout

The observer uses the existing schema and needs no backfill. The running
release must supply the observer. The pre-change daemon at
`016d57444f9c53b855a49686b3b31b994fa259a7` has the schema but lacks that
capability. It continues to report held Azure pods as named blockers. Missing
historical admissions or ownership evidence remain blocking on newer releases.

1. Stage the observer-capable daemon in an ordinary maintenance window in which
   the existing gate permits a restart. Set
   `AUTOPOD_HOSTED_RESTART_AZURE=1` in the hosted service's launch environment
   for that release. The service defaults to leaving the observer disabled.
   On Linux the service creates the private socket
   `.hosted-restart/<MainPID>.sock` beside its database. Its parent must be
   service-owned and mode `0700`. A disabled, missing, or incompatible observer
   leaves all Azure holds blocking.
2. Before relying on exemptions, an authorized hosted operator should run the
   checked-in helper as the hosted service user with MainPID, the live database
   path, Docker socket path, empty expected-review IDs, empty drain and
   `preflight`. This directly runs a read-only observation and has no release
   switch. For an observation under an independently authorized, active
   maintenance drain, use its exact expiry in place of the empty drain and
   `post-drain` in place of `preflight`.
3. Confirm hosted socket permissions, peer identity, actual Azure list and exact
   response shapes, configured scope, and correlation of durable admissions
   with all known allocations. Verify the decision for an owned stopped sandbox
   (including one omitted by the group list), a specifically absent sandbox,
   an unqualified case, and the behavior under the exact drain. Coordinate the
   maintenance window with Azure operators so there are no out-of-band
   mutations. Compare the observed IDs and state to fresh read-only Azure
   evidence and retain only sanitized results. Linux fixtures use synthetic
   evidence and live qualification is pending.
4. Once the hosted read path is qualified, use the updated deploy helper. The
   final switch still requires fresh evidence. If the first maintenance restart
   itself is blocked by legacy holds, defer the rollout until ordinary restart
   criteria can be met through separately authorized operations. An old
   receipt, the group's omission of an ID and possession of a deploy script
   confer no authority to force, stop, wake or remove a pod.
