# Operator Abandon run, Kill and Delete

`ap abandon` accepts up to 16 distinct full pod IDs. Its default is a read-only
preview of each target's generation, receipt and applicable action.

```sh
ap abandon exact-full-pod-id another-exact-pod-id
ap abandon exact-full-pod-id another-exact-pod-id --apply --expected-selection <selectionDigest>
ap abandon exact-azure-pod-id --apply --preview-token <token> --acknowledge-data-loss
```

Batch apply requires the preview's `selectionDigest`. It refuses the whole
batch before dispatch if the selected identities or actions changed. A new
Docker stop also checks the previewed container when the daemon records the
request, even if the pod generation hasn't changed. Apply can record execution
closure for an existing Docker or Azure receipt without completing pending
file cleanup. An unfenced Azure run requires a fresh preview token and explicit
confirmation for that single pod. Review the selected sandbox IDs before
accepting permanent loss of sandbox-only files and reports.

Each target reports verified closure, pending, or refusal independently. Apply
exits nonzero if any target remains unverified. A pending submission includes
its request key for receipt lookup. Read the receipt before resubmitting after
a lost reply. Deployment makes its own fresh safety decision.

An authenticated operator can request disposal for an **exact existing pod ID**.
Docker Kill requests execution stop and retains files. Delete requests permanent discard
of supported unpublished resources after explicit data-loss consent. Azure Kill previews
and deletes only the selected sandbox resources. It retains pod history, host checkouts,
stored artifacts, pushed branches and PRs. Validation, review, delivery and lifecycle
history remain readable.

```sh
ap kill exact-full-pod-id --request-key operator-decision-1
ap delete exact-full-pod-id --acknowledge-data-loss --request-key operator-decision-2
ap disposal exact-full-pod-id
ap disposal exact-full-pod-id --observe
```

For Azure, run `ap kill exact-full-pod-id` first. Review the pod ID, generation,
Azure namespace and exact sandbox IDs. Sandbox-only files and reports will be lost.
Confirm the preview within two minutes using the printed command.

```sh
ap kill exact-full-pod-id --preview-token <token> --acknowledge-data-loss
ap disposal exact-full-pod-id --observe
```

In Desktop, choose **Kill…** on the Azure pod, review the exact selection, then choose
**Acknowledge loss and delete sandboxes**. A pending receipt appears in **Needs attention**.
Use **Check Azure deletion** in the receipt to refresh the evidence. Failed or held pods
require an explicit operator request. Active incompatible custody can block the preview.
Suspend and recovery remain separate controls.

The daemon commits actor, exact pod/generation, intent, scope, subject and idempotency
before effects. A pending Azure Kill stays in Needs attention. History/Recovery shows the
receipt alongside the original lifecycle. New execution, retries, publication and dependent release are fenced
across restart. The original pod, its failure/validation results and diagnostics remain
readable. Fleet archive is still visibility only and is not a disposal receipt.

`POST /pods/:podId/operator-disposal` takes `requestKey`, `expectedGeneration`,
`intent` (`kill` or `delete`) and, for Delete, `acknowledgeDataLoss: true`.
It returns **202** with the distinct `operator-disposal-v1` contract. The old Kill
and Delete endpoints retain their existing contracts. Azure preview is a read-only
`GET /pods/:podId/operator-disposal/azure-kill/preview`. Azure confirmation uses
`intent: azure-sandbox-kill`, `previewToken` and `acknowledgeDataLoss: true`, and returns
the `azure-sandbox-kill-v1` receipt. Older daemons can refuse the preview or confirmation.
Clients surface the refusal. Legacy receipts provide historical context and require a
fresh preview and confirmation to authorize Azure Kill.

`cleanup_pending` means acceptance only, including refused ownership, unsupported
backends/topology, partial removal and unknown stop outcomes. It must never be rendered
as killed/deleted. Azure Kill commits exclusive ownership of the exact selection and
journals each DELETE immediately before one dispatch. A confined active worker can
still be running when DELETE is sent. Shared, unbound, linked or incompletely qualified
resources block the request. An accepted DELETE, generic 404, or gap in a list keeps
cleanup pending. Autopod requires a fresh `SandboxNotFound` per ID and a complete group inventory
without any remaining matching sandbox. Missing or unsettled allocation evidence stays pending.
`sandbox_deleted` confirms the selected Azure sandbox scope only. Legacy Azure receipts
can still record read-only `executionClosure` after independently verified absence.
For unverified Azure validation, this requires a matching immutable original
dispatch in the selected pod and generation, no active admission or competing
execution custody, exact provider absence, and consistent complete group inventory.
The receipt records physical closure while cleanup remains pending. The
original validation result, publication state and retained source custody remain
in place.

For an idle, manually paused interactive Azure workspace with an exact legacy
Delete, use **Recovery → Free storage** to finish the recorded disposal. It
requires a fresh explicit Recovery decision, checks the exact standalone workspace
and provider allocation, and dispatches at most one Azure DELETE. An already
absent sandbox needs no DELETE. Verified absence completes the sandbox scope and
moves the card to History without deleting host source or task history. An
unconfirmed DELETE is observation-only, including on restart or a new decision.

If linked pods or a separate unsettled execution still block closure, checking Azure
cleanup (`ap disposal POD --observe`) can record that the exact fenced sandbox
is absent, without closing the pod's execution. It needs an immutable validation
binding, matching scoped allocation history, no conflicting claim to the ID, and
an exact Azure `SandboxNotFound` response with no contradictory inventory entry.
The resource is marked **confirmed absent**; the receipt remains `cleanup_pending`
and the linked, reviewer, delivery, and restart holds still apply. In particular,
this is not evidence that an unbound reviewer sandbox was never allocated.

The hosted restart gate uses its own read-only qualification.
`dockerExecutionClosure` records verified stopped or absent execution for a
fenced Docker run with complete exact history in one Engine. Abandon uses
`POST /pods/:podId/operator-disposal/:key/observe-execution` to reconcile
closure. File cleanup and publication retain their original states.
`stopped` means independent physical observation confirmed the
recorded owned execution stopped; files remain. `discarded` means exact supported
execution/network/worktree targets were independently observed absent. PRs, branches,
shared Git stores and durable history are retained. Delete is an explicit later upgrade
from Kill, with its own key and data-loss acknowledgement.

Keep the printed request key. After a lost reply, read the receipt before submitting
anything else. Azure Kill previews are single-use and expire on daemon restart.
`--observe` only reads Azure, including after daemon restart. It never sends another
DELETE. After an interruption, startup can resume a previously admitted read-only
verification against the same selection. A legacy Kill/Delete fence alone is not
an observation request. For a confirmed Azure Kill the exact confirmation already
authorizes absence verification, but the original execution binding must still
match. A missing formerly active worker, changed allocation or active control
can leave it pending. Use `ap disposal POD --observe` for a fresh authenticated
Azure check; it still requires the exact original subject, nonconflicting claims,
provider absence and consistent inventory. It may still refuse. For Docker,
`ap abandon` can preview an explicit execution-only recheck. Startup verification never
dispatches a stop, wake, removal or DELETE, or starts a disposed run.

A recovered observation identifies the daemon and the sequence number of the
original authorization. Neither that authorization nor a finished check is
closure evidence. Only a separate verified observation changes the receipt.
Already admitted publication/merge or other external effects cannot be undone or promised prevented:
their owning ledgers require reconciliation, without replay or inferred approval.

Execution stop uses positive exact local Docker ownership and namespace evidence,
independently of publication settlement or branch/worktree availability. Discard uses
the existing Docker topology and reciprocal physical Git worktree proofs. Foreign/shared claims, incomplete allocation
history, additional linkage/recovery resources and unsupported generic Sandbox Delete remain
pending. Missing pod resource fields are not proof of absence. An earlier worker Docker
ID is accounted for even if validation-only retry reused the same task/worktree and
generation with a replacement container. The `favourite-salmon` and `statutory-tortoise`
fixtures retain generation-1 `EXEC_EXIT_UNVERIFIED` outcomes with no immutable original
validation dispatch; an absent predecessor without positive closure proof keeps cleanup
pending instead of bypassing the historical-ID guard that rejected #715.

Desktop cards and detail overview expose Kill and a Delete confirmation in every state.
History/Recovery shows receipt state and diagnostics independently of the old lifecycle.
Native desktop verification must run on macOS using `./scripts/test-desktop.sh` and
`swift build --package-path packages/desktop`; Linux checks do not establish native UI correctness.
