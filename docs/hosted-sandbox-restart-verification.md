# Hosted Azure sandbox restart verification

Ordinary hosted deployment can qualify a stale restart-blocking pod after an
authenticated operator disposal has fenced its exact generation and fresh
provider evidence confirms execution closure. Remaining file cleanup does not
by itself prevent qualification. History, original outcomes and cleanup
receipts stay in place.

The ordinary gate can also consume a closure observed after the daemon restarted. It links the observation to the exact earlier, authenticated verification request (or confirmed Azure selection) for the same pod, disposal key, operation, scope and resource set. A recorded request, finished check, or single absent sandbox does not establish execution closure. The independent physical and custody checks below still apply. A live or unverified reviewer still blocks; older reviewer records without a positive Docker Engine binding are not backfilled.

## What the gate checks

- The read-only SQLite snapshot binds pod, singleton task, execution, exact
  disposal subject and generation. Scoped compute history supplies exact Azure
  IDs. The current pod and settled worker and validation claims account for those
  IDs against their startup admissions. The initial scope supports one
  unambiguous successful startup per allocation generation. A missing startup,
  an ambiguous same-generation replacement, a second unbound sandbox, or an
  unsupported allocation journal blocks. A cleared current pointer can qualify
  when durable scoped IDs are independently bound to settled executions and
  startup admissions, and all selected sandboxes are independently absent.
  Historical exact validation needs its settled owning admission and either
  settled result evidence or a matching fenced absence receipt with fresh
  absence. Open worker, retry, validation, wake, publication and delivery
  operations still block. So do linked task membership, unresolved recovery,
  managed allocations and external execution claims.
- A provider attempt that predates the exact disposal fence can remain open as
  an accounting record. Its outcome and costs stay as recorded. This requires
  an authenticated closure receipt for the complete independently bound ID set
  and a fresh exact observation at each gate. On Azure the live daemon also
  checks for active control operations and the gate requires exact absence.
  A provider attempt with an invalid or post-fence start time blocks.
- An expired validation recovery budget, completed deletion admission, or
  published or cancelled saved-work draft can remain in history. Active
  authorizations, unsettled transports and delivery cleanup holds
  still require their own reconciliation. An unverified validation projection
  without its immutable original dispatch remains blocking.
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
- Docker uses the live service's local Engine and all-state inventory, and
  checks each durable current and predecessor ID. An omitted ID needs an exact
  Docker absence response. An Engine mismatch, incomplete history, conflicting
  inventory, or unverified auxiliary execution blocks qualification.
  A settled stalled-worker recovery can retain its original run, archive, and
  source custody when the recovery binds that same settled run and its exact
  Engine and container. The container still needs independent Engine custody
  and fresh exit or absence evidence. Where provider accounting or settled
  recovery is reconciled, the gate inspects the remaining bounded inventory
  for unbound containers and shared namespaces. File cleanup remains pending.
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

Ordinary qualification supports modern Azure Kill when the immutable selection,
scoped one-shot DELETE admissions, and verified absence receipts match the
independently bound allocation history. Every selected ID still needs fresh
provider absence. Unproven selections or incomplete effect history block
qualification. Modern Azure Kill remains outside the fresh inventory gate's
supported histories.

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

At the reported `963947557f89f004dbe0c10ba1fe6a6dd2d35784` incumbent,
the Azure observer flag is off and ordinary preflight has Azure blockers.
The first observer-enabled restart is blocked under those conditions. A host
read-only Azure identity would supply provider state, but it would have no
access to the incumbent's in-memory operation ownership.

The incumbent's private observer checks `isHostedRestartIdle` before and after
the provider calls. That check includes the in-process facade control registry,
active agents, validation and recovery controllers, and disposal flights.
The authenticated deployment drain blocks new pod inserts. The disposal intent
fences ordinary pod creation and wake dispatch, and original sandbox recovery
checks disposal through deletion ownership. Those checks leave the authenticated
disposal observation route available. In particular, for a legacy fence without
an execution-closure receipt, `operator-disposal.ts` registers a flight and
awaits exact Azure observations before it writes closure or a diagnostic.
That flight can begin under a valid drain and stay in memory while SQLite,
MainPID, and the complete Azure list and exact GETs remain unchanged. The
private observer refuses during the flight. The drain also leaves Azure Kill
confirmation available for an eligible held pod with a legacy fence. That
handler awaits provider ownership checks before it admits the modern selection
and registers the dispatch flight. Repeated reads of the same ledger cannot
establish that these operation paths are idle.

For a read-only live preflight, the authorized hosted operator should stream
the reviewed helper through the approved VM Run Command channel and use the
live service account. Verify the running release identity against the
expected incumbent before running the probe. In the host shell, with the
helper source on standard input, run the following. Record only the resulting
count and sanitized diagnostics.

```sh
gate_pid=$(systemctl show autopod-daemon --property=MainPID --value) || exit 1
gate_result=$(timeout 45s sudo -n -u ewi -H -- python3 -I -B - "$gate_pid" \
  /data/autopod/autopod.db /var/run/docker.sock '' '' preflight '' legacy) || exit 1
[ "$(systemctl show autopod-daemon --property=MainPID --value)" = "$gate_pid" ] || exit 1
printf '%s\n' "$gate_result"
[ "$gate_result" = 'RESTART_SAFETY=0' ] || exit 1
```

Only `RESTART_SAFETY=0` clears that observation. An unavailable observer or a
nonzero count leaves the rollout blocked. The parent operator owns any
separately approved change to hosted conditions and a fresh preflight
afterward. When the ordinary gate can clear, the approved rollout can enable
the startup observer and must still pass the ordinary deploy checks under the
exact drain and again just before the switch.

## Read-only cutover preview

`cutover-preview` on the same Python helper prepares an operator review snapshot
for a possible first observer-enabled restart. It is not a deploy-script option:
**no result permits a restart**. It cannot arm a drain, change the service or
release link, or make provider mutations. Even a matching snapshot leaves
incumbent in-memory idleness unverified and is not an approval receipt.

An authorized operator can stream the reviewed helper via VM Run Command as the
service user. Supply the actual systemd MainPID, full live and proposed published
SHAs, the known scope (`[data endpoint, subscription UUID, resource group,
sandbox group]`), and the VM's enrolled system-assigned principal object ID.
Do not guess a scope or enroll a new identity for this preview. With the helper
source on standard input, the host command is:

```sh
pid=$(systemctl show autopod-daemon --property=MainPID --value) || exit 1
sudo -n -u ewi -H -- python3 -I -B - cutover-preview \
  --main-pid "$pid" --live "$live_sha" --target "$target_sha" \
  --azure-scope "$scope_json" --vm-principal "$vm_principal_oid"
```

The preview checks the live process/release, DB identity and queue, exact disposal
fences, and all-state Docker inventory. It records scoped Azure target reads
between two matching group lists. Azure reads use the VM identity directly,
without passing a token in the command, output, or stored receipt. It refuses
live or unattributed resources, mismatched bounds or ownership, and a generic
404. It shows known durable holds, including reviewer allocations without an ID,
without settling them. A missing scope/read or changed process/DB/provider
observation is a refusal, not an empty inventory.

Retain the complete JSON privately. With VM Run Command, add
`--encode-for-run-command` and decode the `CUTOVER_PREVIEW_ZLIB_BASE64=` line
(base64, then zlib). If the complete encoded report exceeds its transport
limit, the helper returns a blocked diagnostic summary without a digest.
A missing or truncated line is not a snapshot.
`snapshot` means the observations can be reviewed. Rerun with
`--expect-digest <digest>` to compare a fresh observation against that exact
selection. `matches_snapshot` only means the digest matched. The digest includes
the target, pod roster (including non-blocking rows), blocker generations and
fences, exact observed custody records (even changes within one hold category),
and backend observations. The underlying private ledger rows are not output. The command exits
nonzero on `blocked`, including any digest mismatch. A blocked report can retain
partial diagnosis but emits no comparison digest. A previous report is always
just a past observation; it is not permission to stage, restart, or clear a hold.

## Scoped force for an already closed interactive workspace

Free storage retains the historical `paused` status of a manually paused
interactive Azure workspace even after verified sandbox deletion. It still
counts as a restart subject. An operator can name that exact workspace in
`--force --force-only` if the live database binds its current generation,
original Delete, completed Free storage request, exact Azure absence receipt,
and archive. The gate rejects incomplete or superseded evidence and competing
execution. Ordinary pauses and archives without this proof are not eligible.
This only allows a named force subject; it does not claim a fresh Azure
observation or dispatch cleanup. The same drain and final-switch checks apply.

## Forced restart without historical local disposal qualification

Unscoped `--force` counts exact local Docker disposal subjects as restart
blockers instead of trying to prove their old execution and cleanup histories
settled. It independently inspects every container on the configured local
engine for exit and verifies that the complete inventory and engine identity
stay stable. This proves local engine idleness, not historical ownership,
provider or external execution closure, or permission to clean up resources.

Ordinary deploy and `--force-only` do not use this exception. Active or
uninspectable Docker work on that engine, unknown engine or database identity,
and an unverifiable drain still stop it. The same check runs again under the
drain immediately before the release switch.

## Fresh runtime inventory comparison and opt-in gate

`--restart-inventory-shadow` reports the fresh qualification alongside the
existing deploy checks. An unavailable or blocked comparison leaves the legacy
switch decision in effect, including its existing force behavior.
`--restart-inventory-gate` requires fresh qualification at preflight, after
drain activation, and in the switch shell. It is off by default and incompatible
with force and rollback. The running service needs
`AUTOPOD_HOSTED_RESTART_INVENTORY=1` to offer the private observation, and the
staged release must also support the restart fences. The Azure v1 observer
continues to use its original launch flag. First activation of the new observer
requires a separately authorized maintenance window under the existing gate.

To collect only the fresh comparison, an authorized hosted operator can run
the helper as the service user. Supply the actual live MainPID and paths.
This command returns the comparison and performs no deployment steps.

```bash
python3 scripts/hosted-restart-safety.py "$main_pid" "$db_path" "$docker_socket" \
  '' '' preflight '' compare
```

The private observation reads the live service's configured Azure group and
local Docker engine without sharing the public HTTP report's concurrent sample.
The host helper checks the Unix peer PID and UID, the live database identity
and snapshot, the engine and Azure namespace, and the current release and drain
at the switch boundary. The deploy drain closes ordinary pod admission at the
durable insert, including internal launch callers. For a stale active-looking
task, qualification also needs an immutable, authenticated disposal intent for
the exact generation, independent current and predecessor custody, and settled
execution and admission evidence. The disposal fence applies during worker
dispatch, wake, retry and startup reconciliation. Cleanup may remain pending.
Every live pod row requires that fence, including failed, complete, handoff and
killed pods. Those states can lead back to execution, including when a pod no
longer has a current container pointer. An unfenced row blocks qualification
even if its last observed execution was idle.

The observer includes discovery when the pod queue is empty. Positively
attributed foreign resources are excluded. Partial coverage, active or
unattributed execution, ambiguous ownership, stale evidence and changing
claims or provider observations block the fresh gate. The host helper accepts a
Docker predecessor with unverified exact absence only when the legacy
independent engine-bound proof also holds. This includes stable, complete
all-state discovery, engine identity and count checks, and exact exit checks
for the remaining inventory. The same fresh Docker proof can account for an
absent retired allocation when an immutable deletion tombstone, completed
container cleanup and its settled attempt bind the archived pod's exact ID and
generation to an owned allocation on that engine. The recorded container ID
must match the cleanup subject. Incomplete retirement evidence, a conflicting
allocation claim or any live instance of the retired container blocks.
Docker 404 remains unverified. Missing current or
predecessor custody, linked tasks, auxiliary execution, separate candidate or
managed runtimes, unsupported socket topology, and historical Azure bindings
outside the configured group remain outside qualification.

Run `bash scripts/deploy-hosted-daemon.test.sh` on Linux. It uses synthetic
same-process Unix socket responses, a migrated fixture database, fixture
Docker GETs and mocked switch commands. The tests cover shadow and opt-in
behavior, retained cleanup with stale status, active and unresolved evidence
and drift after a successful preflight. Live hosted socket, provider coverage,
and release-switch verification remain pending. A coordinated maintenance
window must keep out-of-band provider operators from mutating these resources.
