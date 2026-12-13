# Azure Container Apps Sandboxes

Autopod can provision `executionTarget: sandbox` containers in Azure Container Apps Sandboxes.
This target is production-supported only with Autopod warm images published to ACR.

## Playwright browser cache in new base images

All eight current Playwright base templates (node22-pw, node22-pw-pg,
node24-pw, node24-pw-pg, go124-pw, python-node-pg, dotnet10 and dotnet10-go)
install browsers at /opt/pw-browsers and recursively assign the cache to
autopod:autopod. Playwright needs to create installer locks and .links entries
even when Chromium is already cached. Each template probes writes in both
directories as the runtime user before the existing real Chromium launch gate.

This correction applies to newly built images. Published or frozen image digests
are not repaired automatically. Source contract tests verify template intent;
they do not prove that a new image was built or launched. Root-owned caches are
a confirmed source defect, but do not explain every historical timeout.

## Current Contract

Supported:

- Short, buffered command execution through the sandbox data plane.
- Streaming command execution (agent runtimes) over the data plane's WebSocket endpoint
  (`wss://…/sandboxes/{id}/exec/stream`), the same transport used by the
  `@azure/containerapps-sandbox` reference SDK's `createExecStreamSession`.
- File upload/download/list operations.
- Snapshot workspace sync-in and sync-back through `/workspace`.
- Container-local validation probes for health and pages at `http://127.0.0.1:3000`.
- Stop/resume and native sandbox egress-policy refresh.
- Interactive terminal (`ap shell` / `ap attach`, `WS /pods/:podId/terminal`) over the exec-stream
  WebSocket TTY variant (`tty`/`stdin`/`resize` frames), with tmux-reattach parity where the warm
  image ships tmux. Validated live 2026-07-08.
- Interactive workspace pods (`ap shell` / `ap workspace` on a sandbox profile). The CLI attaches
  through the daemon terminal WebSocket instead of `docker exec`; `attachTerminal` resumes an
  auto-suspended sandbox before attaching (the platform memory-snapshots idle sandboxes after
  ~15 min, and tmux carries the session across reconnects). Caveats vs local workspace pods:
  no host bind mount (host edits after spawn are not live inside the sandbox) and no
  image-paste-to-container support in `ap attach`.
- Desktop sandbox app preview uses Azure native HTTP, gated by the daemon Entra tenant and the allowlisted pod creator. No daemon exec proxy fallback. Docker still uses the daemon-local host port.

Explicitly unsupported until Autopod wires up the remaining pieces:

- Source-IP ACLs (`ipAccessControl`) on exposed ports — the reference SDK's `addPort` doesn't model
  them yet.
- Sidecars. Reason: current sidecars require a Docker bridge network shared with the pod container.

## Resource bundles and large repositories

Azure Container Apps Sandboxes sell fixed bundles. When you pick a RAM size, you also get that
bundle's vCPU and disk. Autopod offers these bundles, all from one catalog
(`packages/daemon/src/containers/sandbox-tiers.ts`):

| Bundle | vCPU | RAM (GiB) | Disk (GiB) | Notes |
|---|---:|---:|---:|---|
| XS | 0.25 | 0.5 | 5 | |
| S | 0.5 | 1 | 10 | |
| M | 1 | 2 | 20 | |
| **L** | 2 | 4 | 40 | **Default** for every sandbox launch that does not select a size |
| XL | 4 | 8 | 80 | Opt-in per repository |
| 2XL | 8 | 16 | 160 | Opt-in per repository |
| 3XL | 16 | 32 | 320 | Opt-in per repository; the largest bundle Azure documents |

Source: [Azure Container Apps Sandboxes resource tiers](https://learn.microsoft.com/en-us/azure/container-apps/sandboxes-overview#resource-tiers)
and the [Sandboxes tier table](https://sandboxes.azure.com/docs/sandboxes/sandbox#resource-tiers).
Autopod offers every documented tier. Requests above 32 GiB are refused.

How a size is chosen:

- The daemon reports each bundle in its execution capabilities: `memoryTiersGb` plus
  `memoryBundles`, with labels such as `XL · 4 vCPU · 8 GiB RAM · 80 GiB disk`. The desktop memory
  pickers and launch preview show these labels.
- On a launch, the sandbox memory must be one of the listed tiers (0.5, 1, 2, 4, 8, 16 or 32).
  Choosing 8, 16 or 32 selects the whole XL, 2XL or 3XL bundle. Any other value is refused at preview or
  admission (`ALLOCATION_UNSUPPORTED`). Setting CPU or disk on its own is still refused for this
  target, so CPU and disk always follow the bundle.
- If no size is selected, the launch freezes the configured default, normally L. The choice is
  stored in the launch's resolved allocation (`resolvedExecution.main.memoryGb`). Retry,
  recovery and resume reuse that frozen value; they never fall back to the default. If the
  backend can no longer provide the frozen bundle, recovery fails with
  `EXECUTION_CAPABILITIES_CHANGED` and does not shrink the bundle. Profiles have no separate
  sizing field.
- Legacy pods without a frozen launch work the same way. With no memory setting they get the
  default bundle, not the 10 GB generic Docker default. An explicit value up to 4 GB rounds up
  to the nearest bundle (XS–L). Above 4 GB, only exactly 8 (XL), 16 (2XL) or 32 (3XL) is accepted. Any
  other value, such as 10, is refused before a sandbox is created
  (`PREFLIGHT_INSUFFICIENT_MEMORY`). It is never rounded up.
- If Azure refuses a create for lack of quota or capacity, the error reaches the pod unchanged.
  Autopod never retries with a smaller bundle. Running sandboxes cannot be resized.

Example: a large repository whose build or tests outgrow L. Select XL on the profile that
repository uses. In the desktop, open the profile's execution defaults, set **Run in** to
**Hosted sandbox**, and pick **XL · 4 vCPU · 8 GiB RAM · 80 GiB disk**. In the profile JSON, set:

```json
{ "execution": { "target": "sandbox", "main": { "memoryGb": 8, "cpus": null, "storageGb": null } } }
```

To use a larger bundle for a single launch only, override it and check the preview first:

```sh
ap run --repo big-repo --execution sandbox --memory-gb 16 --task 'Run the full suite' --preview --json
```

Other repositories and profiles keep L.

Cost: while running, sandboxes are billed per vCPU-second and per GiB-second
(see [sandbox compute cost](sandbox-compute-cost.md)). XL costs about 2× L, 2XL about 4× L and 3XL about 8× L
for each second they run. Every isolated reviewer run (review, advisor and memory) gets its own
sandbox with the same bundle as the main worker. A task therefore holds at least twice the
bundle's cores while one of them runs alongside the worker (for example 32 cores for 3XL), and
more if runs overlap. Those cores count against the concurrent-core quota of the subscription and region (300 by
default), which is shared with every other sandbox there. Reaching it blocks all sandbox creates
and starts. Choose a larger bundle only where the repository needs it.

`AZURE_SANDBOX_TIER` sets the **fleet default** and accepts only `XS`, `S`, `M` or `L`. Keep it at
`L`. `XL`, `2XL` and `3XL` are per-repository opt-in. As a fleet default they count as invalid
configuration: the daemon logs a warning, ignores the value and uses `L`, as it does for an
unknown value.

Rollout check (separate authorization): Microsoft's documentation confirms the bundle shapes, but
not capacity in our hosted region or subscription. Before offering XL, 2XL or 3XL to hosted users,
create one disposable sandbox per new bundle, compare the CPU and RAM it actually gets with the
request, and verify that it is deleted.

## Provisioning deadlines and buffered-exec failures

Direct exec calls in workspace population, session-material and agent-material
setup use a 60-second minimum request timeout on sandboxes, including Git probes,
credential hooks, agent home ownership, secret/shim permissions, handoff/cache
guards and legacy reference staging. Longer existing budgets (such as the
120-second workspace copy) remain unchanged. This floor is specific to these
provisioning steps: Docker, agent and validation command deadlines are not raised globally.
The budget includes cloud transport latency, not just command execution time.

A lost buffered-exec response remains `EXEC_EXIT_UNVERIFIED`; Autopod does not
replay it or infer that the command failed, succeeded or stopped. Unknown-exit
errors and structured warnings retain an operation ID, sandbox ID, dispatch-attempt
flag, configured request timeout, elapsed time and fixed failure classification
(`timeout`, `authentication`, `pre_dispatch`, `http`, `network`,
`invalid_response` or `unknown`). Observed HTTP status and strictly validated
UUID/trace correlation headers are included when available. Raw causes, commands,
environment, URLs, credentials and response bodies are not attached to these
unknown-exit diagnostics. Dispatch attempts and response headers are diagnostic
context, not execution-settlement receipts.

For a replay-fenced buffered validation command with a configured timeout,
the same deadline runs from dispatch through the response body. An HTTP
status can arrive before the body stalls. In that case the diagnostic keeps
both the status and the timeout. A completed empty 403 remains an HTTP
failure. In either case, check the operation ID and recovery state before
taking action. The transport does not resend the command.

These changes improve future setup tolerance and diagnosis; they neither settle
historical lost executions nor authorize retries or worker recovery. Regression
tests simulate delayed transport and failure/redaction behavior; they do not
establish live Azure latency or reliability.

## Validation build dispatch

For new Azure Sandbox validation runs, configured setup and build commands use
streaming exec with their existing working directories, environment, worker
identity and deadlines. The speculative empty `node_modules/.bin` scan,
conditional `npm rebuild` and root executable-bit repair remain on Docker.
Azure dependencies should come from the qualified image and the project's
declared preparation, such as a locked install in `validationSetupCommand`.
Qualify setup on a fresh sandbox using the selected image and configuration.

A configured build with an observed nonzero exit fails the build phase and
reports its output. The engine dispatches the build once per validation run.
Losing the target exit still fences validation as `EXEC_EXIT_UNVERIFIED`.
Skipping these helpers removes up to three buffered launches that could lose
their acknowledgements before the build starts. Genuine stream loss and Facts
execution are outside the scope of this change.

## Exec Streaming Transport

The preview Python SDK (`azure-containerapps-sandbox==0.1.0b3`) only exposes buffered
`exec()`. The streaming transport below was confirmed from the newer JS reference SDK
(`@azure/containerapps-sandbox@1.0.0-beta.1`, shipped inside `@acaexpress/containerapps-cli`),
which uses it for both one-shot streaming exec and interactive `sandbox shell`:

- Endpoint: `wss://management.<region>.azuredevcompute.io/subscriptions/{sub}/resourceGroups/{rg}/sandboxGroups/{group}/sandboxes/{id}/exec/stream` (no `api-version` query parameter).
- Auth: `Authorization: Bearer <token>` header on the WebSocket upgrade.
- Client → server frames (JSON text):
  - `{"type":"start","start":{"command":"…","environment":{…},"tty":bool,"stdin":bool,"height":N,"width":N}}` — sent once on open. No working-directory or user field.
  - `{"type":"stdin","data":"<base64>"}` — interactive input (TTY sessions).
  - `{"type":"resize","width":N,"height":N}` — terminal resize (TTY sessions).
- Server → client frames: `{"type":"stdout"|"stderr","data":"<base64>"}`, terminal
  `{"type":"exit_code","exitCode":N}`, and `{"type":"error",…}`.

**`start.command` is a single path, `execve`d literally — not a shell string.** Live
validation (2026-07-08, `swedencentral`) showed the runtime treats `command` as `argv[0]`
with no shell interpretation and no arguments: a joined `sh -lc '…'` string fails with
`executable file not found in $PATH`. The reference SDK only ever sends a bare binary
(`/bin/bash`) here and drives real work through stdin. To run an arbitrary argv with
streaming output, `AzureSandboxApiClient.execStream()` stages the command as an executable
`#!/bin/sh` wrapper script (writeFile → the files API writes it as `root:0644`, so a
`chmod 0755` as `root` follows) and sends that script path as `command`. Azure may start
the exec-stream wrapper as root even when buffered `executeShellCommand` calls run as the
image user. The wrapper therefore drops a root-started stream to `autopod` before running
the requested command; this keeps agent, terminal, and validation artifacts under one
filesystem identity. `cwd` is folded into the wrapper (`cd … || exit 1`); `env` rides the
start frame's `environment`.

Autopod's `AzureSandboxApiClient.execStream()` implements the non-TTY variant, which flips
`SandboxContainerManager.supportsStreamingExec` to `true` and unblocks agent runtimes on
this target. The TTY variant is `AzureSandboxApiClient.attachTerminal()`, surfaced as
`SandboxContainerManager.attachTerminal()` and consumed by the daemon terminal route
(`WS /pods/:podId/terminal`) — the transport behind `ap shell` / `ap attach` for sandbox pods.

The data-plane token scope is `https://dynamicsessions.io/.default` for both the HTTPS
data plane and the WebSocket upgrade — the live run confirmed no per-endpoint scope split is
needed. The exec-stream WebSocket accepts the Bearer token via undici's `headers` option on
the upgrade, against the regional `management.<region>.azuredevcompute.io` endpoint, with no
`api-version` query parameter.

### Retrying a failed start

For an ordinary exec stream without a process supervisor, Autopod makes one
new WebSocket connection after an error before the start frame. It reuses the
staged wrapper within the original timeout. A failed send is ambiguous and
never reconnects. If the second connection fails before start, Autopod reports
non-dispatch, not a running-agent failure.

For supervised repository preparation, an HTTP 403 while uploading the
supervisor via buffered exec permits one staging retry at a fresh private path,
within the original timeout. Autopod never retries the supervisor launch
request itself. If staging is refused again, the preparation result stays
unverified, but no target command was launched; further recovery still goes
through normal pod or validation admission.

### Missing exec-stream exit evidence

A WebSocket close, including code 1000, does not prove that the remote invocation
exited. `execStream` keeps `AZURE_SANDBOX_EXEC_STREAM` and unknown-exit behavior
when no valid `exit_code` arrives. It retains a bounded `transport` diagnostic on
the error and logs unexpected closure with the same operation ID, sandbox ID,
start-dispatch flag, error-event flag, close code and close source (local/remote).
Native Goal streams also identify the recorded native exec ID. These are transport
correlation fields, not an execution-settlement receipt.

Close reasons are untrusted. Only an exact, case-normalized fixed vocabulary
(empty, `normal closure`, `going away`, `idle timeout`, `service restart`,
`internal error`) is retained; everything else, including reasons over 64 characters,
is `[redacted]`. Codes must be integers from 1000 through 4999. Errors never include
WebSocket URLs, headers, commands, environment, raw error frames or JSON parse
snippets. A close following an error event augments the first transport error rather
than discarding its close details. Late close details may appear in the structured
close log after the caller has already received an error.

For a Native Goal invocation that already has a private root-owned supervisor and
persisted exec identity, transport loss first reads that invocation's existing exit
receipt through the files channel. Only a matching exec ID with observed child exit
can supply the actual exit code (including failure/signal exits), without sending a
stop request. If absent or invalid, the existing owned-process termination path
still requires a valid private receipt; inability to prove termination stays unknown.
This does not recover stream output lost in transit.

Ordinary runtime/validation wrappers record PID and process start identity for
cancellation, but have no durable child-exit receipt. PID absence, an empty process
group, sandbox status and cleanup-command success cannot establish their exit code.
There is no non-destructive settlement API for those lost-delivery invocations today.
A future path would need a durable private receipt created by the original invocation,
bound to immutable execution identity and read without stopping/restarting work.
Existing incidents cannot be backfilled with such receipts. Do not infer success,
respawn work or delete a sandbox to settle an unknown exit.

For an interrupted ordinary Sandbox Codex turn with no observed exit, automatic
continuation requires verified termination. If the single bounded cancellation
cannot verify termination, the diagnostic may report an unavailable process
record, a rejected record or unverified identity, or unverified group absence
after cleanup. An unrecognized result leaves the cleanup evidence unknown.
Each of these outcomes blocks automatic continuation.

These adapter regressions are local protocol/receipt tests. They do not qualify
native process behavior or transport reliability against the live Azure service.

### Prototype Facts artifact proof

The internal validation engine seam can enroll an exact Azure Sandbox for a
single observed probe per required artifact through the final-validation router.
Only that Sandbox route supplies the probe; unenrolled targets retain their
existing artifact checks. If an enrolled check has no routed observer or
ownership guard, it stays incomplete without running a legacy artifact helper
or starting the fact command. Production supplies no enrollment. The existing
root-private supervisor starts a fixed isolated Python invocation
as the workspace user (UID and GID 1000, no supplementary groups). The child
resolves a relative path under a pinned `/workspace` descriptor with Linux
`openat2`. It rejects symlinks, mount crossings, and non-regular files and hashes
up to 64 MiB from the pinned file using the worker's read permissions. The probe
has an eight-second child alarm, a ten-second observation deadline plus bounded
cleanup, and a 512-byte supervisor output limit. A missing path and an
unavailable proof are separate outcomes.

If empty HTTP 403 responses exhaust staging before detach is attempted,
validation records incomplete Facts artifact infrastructure with proven
non-dispatch and leaves the fact command unstarted. If detach was sent, its
HTTP response alone proves neither child start nor exit. An in-flight validator
can recover the artifact proof from the exact matching private terminal receipt
through the supervisor RPC, including after an empty HTTP 403. Missing or
mismatched receipts keep the unknown-exit hold without replaying detach or
falling back to the legacy shell probe. This path does not use a generic Azure
workspace file GET. The prototype leaves fact command dispatch, optional
attachments, approved replacements, and host/macOS checks on their existing
paths. It supplies no daemon-restart recovery or final report custody guarantee.

#### Qualify a dedicated Azure Facts target

From the repository root with Node.js 22, install the locked dependencies and
run the offline checks. The tests bundle the shipped Azure client, container
manager and Facts probe and feed them scripted Azure responses. The fixtures
exercise stage-only refusals with zero detach POSTs and empty 403s after one
detach POST, with exact, missing, and mismatched terminal receipts. They assert
no legacy shell fallback. The fixtures verify local adapter and receipt handling.
Live authentication, service behavior, guest process execution and filesystem
behavior require the separate dedicated Azure qualification.

```bash
npx pnpm install --frozen-lockfile
node --test scripts/qualify-sandbox-facts.test.mjs
```

For a future operator run, use a clean committed checkout containing
`d0695d71a` (#804) and the qualifier. Sign into Azure CLI with the intended
subscription selected. The operator identity needs ARM read access to the
selected group and data-plane access for listing, reading, creating, buffered
exec and deleting sandboxes in that group. Use an exclusively reserved, empty
Sandbox Group tagged `autopodQualification=facts`, with its existing
image-pull identity and a ready cached disk image for the selected immutable ACR
digest. Keep the group reserved until cleanup is verified. The qualifier checks
the subscription, ARM group identity, region, tag, image-pull identity, exact
cache entry and empty sandbox list before create. The supported API version is
`2026-02-01-preview` on the regional Azure Sandbox data plane.

Save this template outside the checkout, substituting the dedicated target's
values. The selection contains only identifiers.

```json
{
  "confirm": "dedicated-empty-facts-sandbox-group",
  "subscriptionId": "00000000-0000-0000-0000-000000000000",
  "resourceGroup": "facts-qualification-rg",
  "location": "northeurope",
  "sandboxGroup": "facts-qualification",
  "readyDiskImageId": "selected-ready-disk-image-id",
  "image": "example.azurecr.io/autopod/sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "imagePullIdentityResourceId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/facts-qualification-rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/facts-image-pull"
}
```

```bash
node scripts/qualify-sandbox-facts.mjs --live /private/selected-target.json
```

Without explicit selection the command exits before Azure access. A selected
run creates one deny-egress sandbox under a generated run ID. It uses the
adapter's existing root buffered exec for a fixed synthetic fixture and the
private supervisor. The guest needs a real `/workspace`, Python 3 with
`pidfd_open` and `pidfd_send_signal`, Linux x86-64 or arm64 with `openat2`,
procfs descriptor access, and support for running the child as UID/GID 1000.
The image and provider must allow the supervisor to detach and publish its
private receipt across buffered exec requests. The check needs no pod, profile,
worker privilege grant, repository mount, or daemon enrollment.

The fixture has known binary bytes, an absent sibling, a symlink, and a
root-owned mode-0600 file containing the same bytes. The shipped probe must
refuse both the symlink and the unreadable file. Each case has a distinct supervisor invocation and
must produce one launch and a matching started-child terminal receipt. For the
binary case only, the client discards the successful detach acknowledgement
after the actual request returns and recovers the result through ordinary
receipt reads. The absent case must return `missing`, and both inaccessible cases must
return `unavailable`. Missing and rebound receipts are tested offline and must
remain unknown.

The private receipt under `.autopod-data/qualification/facts/<run-id>/receipt.json`
records source and bundle fingerprints, backend, image and run identity, launch
counts, acknowledgement loss, terminal receipt fingerprints, results and
cleanup status. If the run fails, inspect the recorded stage, HTTP statuses,
fixture exit and receipt observation to locate the failed boundary. The guest
probe intentionally reports a common unavailable result for unreadable or
unsafe paths and unsupported kernel operations. The receipt omits access
tokens, command bodies and provider stdout.
The work process has ten minutes and the independent cleanup process has six.
Cleanup resolves only the new sandbox with matching run ownership and verifies
deletion by a subsequent 404. The group and image cache remain available for
operator inspection. On an unresolved create or cleanup, keep the receipt and
reconcile the generated run ID and exact ownership in the dedicated group
before taking further action. A repeated invocation creates a new run.

A pass applies to that recorded backend, API, image and source combination.
Provider refusal of bounded root exec, loss of a detached process between
requests, or unavailable worker filesystem primitives leaves the target
unqualified. The canary does not exercise daemon restart or production Facts
enrollment.

### Supervised lint exit: offline qualification

Ordinary Sandbox `runLint` still uses buffered exec (120 seconds by default).
A lost or timed-out response is not a lint exit. The Facts qualifier above
proves a fixed artifact read, not completion of a general lint command.

The [lint fixture](../spikes/aca-sandbox/qualify-lint-exit.test.mjs) uses the
shipped `sandboxGoalSupervisor` unchanged. The local shim forwards one real
`--detach`, then drops the successful launch acknowledgement. The same fixed
lint program checks a relative file in a synthetic `/workspace` subdir and exits
0 or 7. It verifies UID/GID 1000, no supplementary groups, the admitted cwd and
fixture environment, workspace write access, and denial of access to the
root-private receipt directory. Separate observer processes read only the
recorded identity and `state.json`, recovering the same exit and receipt hash.
Missing, nonterminal, malformed, oversized, unstarted, or wrong-owner evidence
stays unknown. The fixture does not run the Azure adapter or a daemon.

Run only in a fresh disposable guest, with locked dependencies available in
this checkout and a locally cached Node 22.18+ Linux image with Python 3 and
Linux pidfd support. The fixture creates `/workspace` and private directories
under `/run` as guest root. Do not mount credentials or a real workspace.

```bash
# From the repo root, after installing locked dependencies in this checkout.
docker run --rm --init --pull=never --network none --user 0:0 \
  --mount "type=bind,src=$PWD,dst=/fixture,readonly" --workdir /fixture \
  --entrypoint node node:22-bookworm \
  --test --test-timeout=20000 spikes/aca-sandbox/qualify-lint-exit.test.mjs
```

The fixture gives the child a 10 s budget, captures at most 512 combined
stdout/stderr bytes, and caps each local receipt read at 1 KiB. A separate
regression demonstrates a blocker: the existing supervisor checks the deadline
**after** `Popen`. An expired detached request can start a child before it is
stopped. The test rejects that timeout receipt as a lint verdict; it does not
make late starts safe. Do not enroll lint on this evidence.

#### Future disposable Azure canary (not implemented or run here)

1. With separate authorization, use a dedicated, exclusively reserved empty
   Sandbox Group and one newly owned deny-egress sandbox on
   `2026-02-01-preview`. Reuse the Facts qualifier's target selection, ARM and
   inventory checks, ownership guard and exact-ID cleanup pattern, not its
   Facts probe as proof. Pin the source revision, API/region, group identity,
   ready disk image and immutable ACR digest. Require ARM read and scoped
   data-plane create/read/exec/files/delete access and the existing image-pull
   identity. Validate Python, procfs, pidfd/subreaping, private `/run` and
   writable `/workspace` under the actual image; use no real repo or secrets.
2. Before sending, persist an immutable join from the exact resource instance
   and owner epoch to the fresh exec ID, validation dispatch/admission and
   generation, lint step, command/config/source fingerprints, UID/GID, cwd and
   deadline. Require a pre-spawn late-start fence, not just a request timeout;
   verify planned execution, cleanup and observation budgets separately.
   Compare the actual lint shell/argv, environment (including any secret-file
   shim), privileges and workspace behavior with ordinary lint before proposing
   enrollment. The offline fixture has only a fixed Python command and no
   credential setup.
3. For each fixed 0/7 case, send one bounded, fenced, nonredirecting detach
   request. Discard its success at the client after the send and restart the
   observer while the same sandbox remains owned. Reopen the dispatch binding
   and read only `state.json` via a separately budgeted, resource-scoped files
   GET (see strict `readChildExit` in `azure-sandbox-api-client.ts`). Bound the
   entire request, including auth and response body (start with 5 s per read,
   1 KiB receipt plus bounded wire envelope, and a finite polling window).
   Qualify file access to the private path and the returned shape on that exact
   backend; no fallback to another launch or to a mutating helper. Recheck
   ownership before and after the read. Compare receipt hashes across observer
   restarts and count launches and actual child starts. Test real transport
   abort as well as injected acknowledgement loss; if the supervisor or receipt
   does not survive, the result stays unknown. Test delayed launch, missing,
   rebound, non-start, signal and cancel cases; cleanup evidence is not a normal
   lint verdict. Process restart is not sandbox reboot or receipt retention
   across replacement; do not assume any of those preserve the binding.
4. Keep a private run receipt with exact target, revision, safe request IDs,
   send count, receipt fingerprints, results and cleanup disposition. Release
   only the canary's verified resource after evidence capture and record deletion
   by exact-ID 404. On uncertainty retain the receipt and reconcile ownership;
   do not replay, touch existing holds or enroll production.

An exit receipt answers how this child exited. Even with supervisor descendant
cleanup it does not prove all workspace writers are stopped or that exact final
source and ignored report bytes were captured immutably. That separate proof
would need custody, quiescence and final-byte capture tested against a late
writer. Neither the fixture nor the proposed canary authorizes recovery,
override, publication or deletion of original work.

## Native Port Exposure

Desktop offers app preview for a composed sandbox launch only when its frozen repository setup declares a web UI and a nonblank start command. A stored host port is not a running app. For an ineligible setup, the detail and fleet views omit the preview URL and Start returns `409 PREVIEW_NOT_CONFIGURED` without waking the sandbox. Editing the repository setup later does not change an existing launch.

The data plane can expose an in-sandbox port on a public URL, an alternative to the daemon-side
exec proxy. `SandboxApiClient.addPort(sandboxId, port, auth?)` / `removePort(sandboxId, port)`:

- `POST {sandboxPath}/ports/add` with `{ "port": N }` plus optional
  `{ "auth": { "entraId": { "enabled": true, "tenantIds": ["<tenant UUID>"], "emails": ["<owner UPN>"] } } }` or `{ "auth": { "anonymous": true } }`.
  Autopod defaults to **Entra** auth — never silently anonymous.
- The public URL is assigned **asynchronously**: the POST response has no `url`; it surfaces on the
  sandbox object's `ports[].url` a few seconds later, so `addPort` polls `getSandbox` for it. URL
  shape: `https://<sandboxId>--<port>.<region>.adcproxy.io`.
- `POST {sandboxPath}/ports/remove` with `{ "port": N }` (idempotent).

**Validated live 2026-07-08** (`swedencentral`): an Entra-gated port yielded
`https://…--3000.swedencentral.adcproxy.io`; an unauthenticated request returned **401** (gated, no
leak), and after `removePort` the URL returned **404**. Source-IP ACLs (`ipAccessControl`) are not
yet modeled — the reference SDK's `addPort` doesn't set them; tracked as a follow-up.

**Desktop preview.** Set `ENTRA_TENANT_ID` (or `AUTOPOD_TENANT_ID`) and `AUTOPOD_SANDBOX_NATIVE_PREVIEW_EMAILS` on the daemon. The latter is a comma/space-separated allowlist: only the matching pod creator email is sent. Missing identity/configuration refuses Start; neither status polling nor old daemon proxy URLs open a sandbox port. Docker preview is unchanged.

Start checks port 3000 is unused, requests its gated HTTPS origin, then runs the frozen start command in its configured working directory with only the assigned hostname added to Vite. The preview monitor needs Bash, curl and GNU timeout in the sandbox. It checks the configured health path on loopback with the assigned Host; the browser is opened only after a 2xx. For a fresh interactive workspace, set the repository setup’s `prepareCommand` (for example, `npm ci` for a project with a committed npm lockfile). Provisioning runs that frozen command once, before publishing the running workspace, with its configured build working directory, environment, and timeout. If unset, preparation is skipped; an already-ready app can still start. If preparation fails, the terminal stays available for inspection and preview reports the preparation error. After correcting the setup, launch a fresh workspace. Start Preview never reinstalls dependencies, guesses a package manager, or substitutes the validation setup command.

Stop and the ten-minute expiry remove the preview port and its own process, not the sandbox. Lost exposure responses or daemon restarts with a recorded lease require inspection; the daemon does not adopt a process, replay exposure or delete an unknown port by number. An operator must verify the exact sandbox, port and process before retiring a stale lease. Destroying a disposable workspace is a separate operator action.

## Snapshot Warm-Starts

Snapshots let a second pod for the same profile skip cold disk-image boot + dependency install.
`SandboxApiClient.createSnapshot(sandboxId, name?)` / `createFromSnapshot(snapshotId)` /
`deleteSnapshot(snapshotId)`:

- `POST {sandboxPath}/snapshot` (optional `{ labels: { name } }`) → snapshot id.
- Create from snapshot: `PUT {group}/sandboxes` with **only** `sourcesRef: { snapshot: { id } }` —
  the data plane rejects `resources`/`lifecycle`/`environment`/`egressPolicy` on snapshot creates
  (the snapshot carries them), so pod-specific env (e.g. `POD_ID`) and egress must be re-applied
  post-resume rather than at create time.
- `DELETE {group}/snapshots/{id}` (idempotent).

**Validated live 2026-07-08** (`swedencentral`): a marker file written before `createSnapshot` was
present in a sandbox provisioned via `createFromSnapshot` (state carried), and the warm create
(~1.4s, skipping disk-image build) beat the cold spawn. This is the client **capability**;
provisioning-loop integration (snapshot-after-provision, keying by image digest + lockfile hash,
credential scrubbing before snapshot since it outlives the pod, and a GC policy) is the tracked
follow-up for #190.

## Preview Tunnel Proof

Sandbox app preview needs an outbound reverse tunnel because Azure Sandboxes do
not expose inbound app ports. Before building the daemon-owned tunnel broker,
prove the core runtime behavior with Cloudflare quick tunnels:

```bash
npx pnpm --filter @autopod/daemon build

SANDBOX_IMAGE=<acr-qualified-warm-image> \
AZURE_SUBSCRIPTION_ID=<subscription-id> \
AZURE_RESOURCE_GROUP=<resource-group> \
AZURE_SANDBOX_GROUP=<sandbox-group> \
node scripts/prove-sandbox-preview-tunnel.mjs
```

The proof creates a disposable sandbox, writes a tiny Node HTTP server listening
on `127.0.0.1:3000`, downloads `cloudflared`, starts
`cloudflared tunnel --url http://127.0.0.1:3000` inside the sandbox, waits for a
temporary `trycloudflare.com` URL, then fetches that public URL from the daemon
host and verifies a random proof token.

By default the proof uses `allow-all` egress so a failure isolates tunnel/runtime
behavior instead of allowlist tuning. To also prove restricted egress:

```bash
SANDBOX_TUNNEL_NETWORK=restricted \
SANDBOX_TUNNEL_ALLOWED_HOSTS='github.com,*.github.com,*.githubusercontent.com,*.githubassets.com,cloudflare.com,*.cloudflare.com,argotunnel.com,*.argotunnel.com,*.trycloudflare.com' \
node scripts/prove-sandbox-preview-tunnel.mjs
```

Debug flags:

- `SANDBOX_TUNNEL_KEEP=1` keeps a passing sandbox alive.
- `SANDBOX_TUNNEL_KEEP_ON_FAIL=1` keeps a failing sandbox for manual inspection.
- `SANDBOX_TUNNEL_CLOUDFLARED_URL=<url>` overrides the binary download URL.

A passing proof means the hard product assumption is true: a sandbox process can
keep an outbound tunnel open and serve its own localhost app externally. It does
not mean production preview is complete; Autopod still needs a first-party daemon
tunnel broker, authenticated preview URLs, lifecycle cleanup, and wildcard
preview DNS/Caddy routing.

## Required Azure Setup

- Use an Entra organization identity. Personal Microsoft accounts are not supported by the preview.
- The sandbox group must live in a region where `Microsoft.App/sandboxGroups` is listed. The 2026-06-25 spike confirmed `swedencentral` and `northeurope`; `westeurope` was not listed.
- Grant the daemon identity `Container Apps SandboxGroup Data Owner` on the sandbox group, or on the resource group that contains it. This is the data-plane role used for sandbox, disk-image, exec, file, lifecycle, and egress-policy operations.
- If the daemon should create or read the sandbox group through ARM, grant normal control-plane RBAC with `Microsoft.App/sandboxGroups/read` and `Microsoft.App/sandboxGroups/write`, such as resource-group `Contributor` or `Owner`. If an admin pre-creates the group, set `AZURE_SANDBOX_ASSUME_GROUP_EXISTS=1` and grant only data-plane access.
- Create or choose a user-assigned managed identity for private image pulls. Attach it to the sandbox group and grant that identity `AcrPull` on the ACR that stores Autopod warm images. The current preview data plane still requires `registryCredentials` on disk-image creation, so Autopod mints a short-lived ACR refresh token from the daemon identity for each request instead of storing a static registry secret.
- Grant the daemon identity enough ACR rights to push and inspect warm images. In practice this means `AcrPush` plus manifest read on the registry used by `ACR_REGISTRY_URL`.

Managed identity plus short-lived token exchange is the production image-pull model. The adapter also supports explicitly provided `registryCredentials` through `AZURE_SANDBOX_REGISTRY_USERNAME` + `AZURE_SANDBOX_REGISTRY_TOKEN`; use that only for short-lived smoke tokens or emergency diagnostics, not as the steady-state auth model.

Example shape:

```bash
export AZURE_SUBSCRIPTION_ID=06bb959b-9458-41a6-bdf5-77cc12feaab9
export AZURE_RESOURCE_GROUP=ewi-sandboxes
export AZURE_SANDBOX_LOCATION=swedencentral
export AZURE_SANDBOX_GROUP=autopod-spike

az identity create \
  --subscription "$AZURE_SUBSCRIPTION_ID" \
  --resource-group "$AZURE_RESOURCE_GROUP" \
  --name autopod-sandbox-acr-pull

export AZURE_SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID="$(
  az identity show \
    --subscription "$AZURE_SUBSCRIPTION_ID" \
    --resource-group "$AZURE_RESOURCE_GROUP" \
    --name autopod-sandbox-acr-pull \
    --query id -o tsv
)"

export AZURE_SANDBOX_IMAGE_PULL_PRINCIPAL_ID="$(
  az identity show \
    --subscription "$AZURE_SUBSCRIPTION_ID" \
    --resource-group "$AZURE_RESOURCE_GROUP" \
    --name autopod-sandbox-acr-pull \
    --query principalId -o tsv
)"

az role assignment create \
  --assignee "$AZURE_SANDBOX_IMAGE_PULL_PRINCIPAL_ID" \
  --role AcrPull \
  --scope "$(az acr show --name <acr-name> --query id -o tsv)"
```

## Daemon Env

Required for sandbox execution:

```bash
export AZURE_SUBSCRIPTION_ID=06bb959b-9458-41a6-bdf5-77cc12feaab9
export AZURE_RESOURCE_GROUP=ewi-sandboxes
export AZURE_SANDBOX_LOCATION=swedencentral
export AZURE_SANDBOX_GROUP=autopod-spike
export AZURE_SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID=/subscriptions/.../userAssignedIdentities/autopod-sandbox-acr-pull
export ACR_REGISTRY_URL=<registry>.azurecr.io
```

Recommended:

```bash
export AZURE_SANDBOX_TIER=L   # fleet default: XS|S|M|L only; XL/2XL/3XL are per-repository opt-in
export AZURE_SANDBOX_ASSUME_GROUP_EXISTS=1
export AUTOPOD_CONTAINER_HOST=<daemon-host-reachable-from-azure-sandbox>
# Optional when containers must reach the daemon through a proxy/front door:
export AUTOPOD_MCP_BASE_URL=https://<daemon-host-reachable-from-azure-sandbox>
```

`AUTOPOD_CONTAINER_HOST` must resolve from inside the cloud sandbox. The Docker default `host.docker.internal` is not reachable from Azure. Use a Tailscale address, private endpoint, tunnel, or public DNS name that routes back to the daemon. If the container-reachable MCP URL uses a different scheme or port than the daemon bind port, set `AUTOPOD_MCP_BASE_URL` to the full base URL, for example a port-80 or port-443 reverse proxy in front of a daemon still listening on `PORT=3100`. Restricted network policy automatically allowlists the host derived from the MCP base URL.

For the hosted `ewi-sandboxes` daemon, use:

```bash
export AUTOPOD_MCP_BASE_URL=https://autopod-daemon-ewi.swedencentral.cloudapp.azure.com
```

See `docs/hosted-daemon-tls-entra.md` for the Caddy, NSG, cert renewal, and Entra desktop-login setup.

## Base Images and Warm Images

Profile warm images are built from repository-owned base templates in `templates/base/`. Publish
those base images before asking the daemon to build or maintain profile warm images:

```bash
# Review every build and verification operation; this has no registry side effects.
node scripts/publish-base-images.mjs \
  --registry "$ACR_REGISTRY_URL" --all --dry-run

# Explicit operator action: build all bases for linux/amd64 and publish revision + latest tags.
node scripts/publish-base-images.mjs \
  --registry "$ACR_REGISTRY_URL" --all
```

The utility maps `Dockerfile.<template>` to the root ACR repository
`autopod-<template>`, uses the repository root as build context, and verifies the immutable and
`latest` tags resolve to the same manifest digest. Use one or more `--template <name>` options for
a bounded repair, but production readiness requires every concrete base template to be published.
The registry argument is configurable and must not be hardcoded into source or profiles. Actual
publication refuses a dirty worktree so the immutable tag describes the uploaded build context.

When ACR is configured, the warm-image builder resolves each base tag in that registry, pulls the
exact digest with ACR authentication, and emits
`FROM <registry>/autopod-<template>@sha256:<digest>`. A non-null entry in
`packages/daemon/src/images/image-digests.json` is an explicit digest override; a null entry means
resolve the ACR tag to an immutable digest at build time. Without ACR, local Docker behavior remains
unchanged and local base tags or configured local digests are used.

If maintenance reports `Unable to resolve ACR base image`, verify the named root base repository
was published and that the daemon identity can read it. Do not work around this by tagging only on
the daemon VM, disabling maintenance, or allowing an unqualified Docker Hub fallback.

Docker 29's containerd image store has an upstream defect that can make a successfully built warm
image fail to push with `NotFound: content digest ... not found` (Moby issue #51665). Hosts that
build and push profile warm images must currently use Docker's legacy image store. Set
`features.containerd-snapshotter` to `false` in `/etc/docker/daemon.json`, restart Docker only when
no pods or Docker containers are active, and verify `docker info` reports `overlay2` without
`io.containerd.snapshotter.v1`. This is a host prerequisite, not a reason to weaken digest pinning.

Sandbox pods do not fall back to stock base images. The pod manager requires `profile.warmImageTag`, and it must be an ACR-qualified tag such as:

```text
<registry>.azurecr.io/autopod/<profile>:latest
```

Build one with ACR configured:

```bash
export ACR_REGISTRY_URL=<registry>.azurecr.io
ap profile warm <profile> --rebuild
```

When ACR is configured, the image builder stores the ACR-qualified tag on the profile. When ACR is missing, it stores a local Docker tag; Docker pods can use that, but sandbox pods reject it before provisioning.

The reviewed Dispatcher profile-set lane uses a narrower image than native AutoPod profiles. It
contains only the Codex CLI and the exact portfolio dependency tree; it does not install the other
native agent CLIs. Build it from an exact repository commit and immutable tag:

```bash
node scripts/publish-managed-codex-image.mjs \
  --registry <registry>.azurecr.io \
  --repository-url https://github.com/context-and/portfolio-simulation \
  --source-repository /absolute/path/to/portfolio-simulation \
  --base-revision <40-hex-commit> \
  --tag dispatcher-voice-<immutable-suffix>
```

The command validates the local origin and archives only the exact committed revision. Dirty
working files, untracked files, and Git credential configuration are excluded. The archive is
uploaded to the selected ACR build context; no GitHub credential is supplied to the build.
The command submits one `linux/amd64` ACR build, waits for success, verifies the manifest, and
returns a digest-pinned image reference. The paired managed profile document must bind
`mirror.dependencyCachePath` to
`/opt/autopod-managed/portfolio-simulation/node_modules`. AutoPod creates only an ignored symlink
inside its isolated attempt checkout and verifies that the image-owned target is a root-owned,
non-writable directory before the worker starts. This keeps dependency installation out of the
deny-all runtime network path.

ACR warm-image builds force `linux/amd64`, because the Sandboxes preview rejects `linux/arm64` images even when they are otherwise valid OCI images.

Daemons with `ACR_REGISTRY_URL` configured also run a daemon-native warm-image maintenance
scheduler by default. It scans profiles after startup and every 24 hours, rebuilds missing or stale
warm images, and continues if one profile fails. The default scope is `sandbox`: profiles whose
default `executionTarget` is `sandbox`, plus any local profile that already has a warm image. Set
`AUTOPOD_WARM_IMAGE_MAINTENANCE_SCOPE=all` to keep every repo-backed profile warm, or set
`AUTOPOD_WARM_IMAGE_MAINTENANCE=false` to disable the scheduler. Override the cadence with
`AUTOPOD_WARM_IMAGE_MAINTENANCE_INTERVAL_MS`.

At sandbox pod spawn, the daemon checks:

- `profile.warmImageTag` exists.
- The tag is ACR-qualified.
- If `ACR_REGISTRY_URL` is configured, the tag exists and is readable by the daemon identity.

The sandbox data plane then proves the image can be pulled by creating the disk image with a short-lived ACR refresh token minted by the daemon identity. A failure there usually means the daemon identity lacks ACR access, the user-assigned identity is not attached to the sandbox group, or the preview API changed its registry credential shape.

## Workspace Sync

Sandboxes do not support Docker bind mounts. Autopod uses a snapshot model:

- Sync-in: each configured host volume is packed as one gzip-compressed tar archive, uploaded in bounded chunks (one file API request for archives up to 64 MiB), and extracted inside the sandbox. This avoids the Sandboxes data-plane 600 requests/minute limit that a file-by-file worktree upload can exhaust. For pod worktrees, `/mnt/worktree` is staging only; provisioning copies it into writable `/workspace`, matching Docker's existing overlayfs workspace flow.
  The archive is written to a temporary file on the daemon host and read back one chunk at a time, so daemon memory does not grow with the size of a volume. At most `SANDBOX_VOLUME_UPLOAD_CONCURRENCY` archives (default 2) are built and uploaded at once; later uploads wait their turn. An archive larger than `SANDBOX_VOLUME_MAX_ARCHIVE_BYTES` (default 4 GiB compressed) fails that pod with `SANDBOX_VOLUME_TOO_LARGE` before anything is uploaded. Worst-case temporary disk use is the concurrency multiplied by the limit. The bare repository is one of the uploaded volumes, so an oversized archive usually means its object store needs Git maintenance.
- Runtime: the sandbox mutates `/workspace`, not the uploaded staging tree.
- Sync-back: `extractDirectoryFromContainer` lists runtime sandbox files recursively through the file API, reads file contents, writes into a staging directory, then mirrors staging back to the host while honoring excludes such as `node_modules` and `.autopod-*` staging directories.

This is the supported production workspace path for sandbox pods. It is not a live mount, so host edits made after spawn are not visible inside the sandbox until a future explicit resync feature exists.

## Smoke

Build the daemon, choose an existing ACR warm image, then run:

```bash
npx pnpm --filter @autopod/daemon build

export AZURE_SUBSCRIPTION_ID=06bb959b-9458-41a6-bdf5-77cc12feaab9
export AZURE_RESOURCE_GROUP=ewi-sandboxes
export AZURE_SANDBOX_LOCATION=swedencentral
export AZURE_SANDBOX_GROUP=autopod-spike
export AZURE_SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID=/subscriptions/.../userAssignedIdentities/autopod-sandbox-acr-pull
export SANDBOX_IMAGE=<registry>.azurecr.io/autopod/<profile>:latest

node scripts/smoke-sandbox-adapter.mjs
```

If `AcrPull` role assignment is unavailable during a smoke, use a short-lived ACR refresh token instead of opening the registry:

```bash
export AZURE_SANDBOX_REGISTRY_USERNAME=00000000-0000-0000-0000-000000000000
export AZURE_SANDBOX_REGISTRY_TOKEN="$(az acr login --name <acr-name> --expose-token --query accessToken -o tsv)"
unset AZURE_SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID

node scripts/smoke-sandbox-adapter.mjs
```

The smoke creates one sandbox from the warm image, proves buffered exec, WebSocket streaming
exec (chunk arrival timing + non-zero exit code propagation — see the `exec_stream=` line),
file write/read, workspace upload into staging, copy into writable `/workspace`, workspace
sync-back, restricted egress-policy refresh, and then destroys the sandbox plus its disk image.

### Scruffy PostgreSQL smoke and validation setup

The Scruffy warm image has a dedicated PostgreSQL smoke that exercises the real Azure Sandbox
runtime. The image wraps PostgreSQL's real `initdb` and appends
`unix_socket_directories = ''` to each successfully generated cluster; changing Debian's
`postgresql.conf.sample` is insufficient because PostgreSQL 17 rewrites that setting during
initialization. PostgreSQL starts with `pg_ctl -l "$PGDATA/postgres.log"` so the detached server
does not retain the Azure exec stream's output handles and block the response. The smoke initializes
a clean TCP-only cluster, replaces an agent-like cluster whose administrator is `scruffy`, repeats
the validation reset, and verifies the final role, database ownership, and application connection:

```bash
npx pnpm --filter @autopod/daemon build
export SANDBOX_IMAGE=<registry>.azurecr.io/autopod/<scruffy-profile>:latest
# Set the same AZURE_SUBSCRIPTION_ID, AZURE_RESOURCE_GROUP, Sandbox group/location,
# and image-pull identity or short-lived registry credentials used above.
node scripts/smoke-scruffy-postgres-sandbox.mjs
```

This script calls `SandboxContainerManager.withAzureClient`; an ACR Task or local Docker run is not
an acceptance substitute. It always destroys the sandbox in `finally`.

After publishing the corrected `autopod-node22-pw-pg` base image and rebuilding the hosted Scruffy
warm image, replace the hosted Scruffy `validationSetupCommand` with this exact command:

```sh
npm ci && if [ -s "$PGDATA/PG_VERSION" ] && pg_ctl -D "$PGDATA" status >/dev/null 2>&1; then pg_ctl -D "$PGDATA" -m fast -w stop; fi && rm -rf -- "$PGDATA" && initdb -D "$PGDATA" -U postgres --auth=trust && pg_ctl -D "$PGDATA" -o "-h 127.0.0.1 -p 5433" -l "$PGDATA/postgres.log" -w start && createuser -h 127.0.0.1 -p 5433 -U postgres --login scruffy && createdb -h 127.0.0.1 -p 5433 -U postgres -O scruffy scruffy
```

Keep `SCRUFFY_REQUIRE_DB=1` in the profile build environment. Review the stored command after the
profile update to catch quoting damage. Then run the dedicated smoke against the published Scruffy
warm image and start or revalidate a fresh Scruffy pod; setup and DB-backed tests must pass without
a waiver. These are post-merge operator actions, in order:

1. Build and publish the corrected `autopod-node22-pw-pg` base image.
2. Rebuild the hosted Scruffy warm image.
3. Apply and review the command above while retaining `SCRUFFY_REQUIRE_DB=1`.
4. Run `scripts/smoke-scruffy-postgres-sandbox.mjs` through Azure Sandbox.
5. Start or revalidate a fresh Scruffy pod and confirm DB-backed validation passes.

> **Validated live on 2026-07-08** (`ewi-sandboxes` / `swedencentral` / group `autopod-spike`,
> warm image `autopod/autopod-self:latest`). The full smoke passed: buffered exec, streaming
> exec (`exec_stream={"exitCode":7,"chunks":4,"spreadMs":3006,…}` — three 1s-spaced echoes
> arrived spread over 3s, confirming true streaming rather than a single buffered burst),
> file I/O, workspace sync-in/out, and egress refresh. The run required the caller identity to
> hold the `Container Apps SandboxGroup Data Owner` data-plane role (a `Contributor`-only login
> gets 403 on the data plane). It also surfaced and fixed a real bug: the exec-stream
> `start.command` is `execve`d literally, so `execStream()` now stages an executable wrapper
> script instead of sending a shell string (see "Exec Streaming Transport" above).

## Interrupted startup

A daemon restart during provisioning does not prove that Azure never allocated a sandbox.
Ordinary provisioning publishes the usable container pointer only after workspace setup;
a crash during create or upload can leave it blank. A pod with unverified provisioning is
held without a replacement sandbox or worker dispatch. Read the recovery note and inspect
`ap retry-state <id> --stage sandbox_startup --json` before taking action. Any recorded sandbox
or worktree pointer is evidence to retain, not a fully provisioned resource to resume. A pod
with such a pointer stays in `provisioning` with a hold reason rather than becoming eligible
for failed-pod checks or Resume. A pod without those pointers is marked failed. A known
unstarted admission can only be requeued if the existing retry ledger permits it.

This does not reconstruct a missing sandbox ID. A matching `podId` label tells the orphan
reaper to retain possible evidence; it does not prove exact allocation ownership or authorize
reuse or deletion.

The daemon keeps a small run record next to its database (`<DB_PATH>.daemon-run.json`): start
time, a memory sample every 15 seconds and whether a stop was requested. When the previous
process ended without a stop request (a crash, a kill or a host out-of-memory kill), the next
start logs a warning and adds one sentence to the reasons of the sandbox pods it holds or
parks, including the last recorded memory use. `ap health` and `/health?detail=full`
(`process.previousRun`) show the same. A restart that follows a requested stop, such as a
deploy, adds nothing. The record states what the process last wrote about itself. It is not a
substitute for the host journal when the exact cause matters. Local Docker pod reconciliation
does not carry this sentence.

## Cleanup and Reaping

Three layers, because a leaked sandbox bills cold storage indefinitely — unlike a stopped
Docker container, which is free:

1. **Inline teardown.** Every terminal transition in `pod-manager.ts` is preceded by
   `cleanupContainer(pod, label, 'kill')`, which kills the sandbox and, for
   `executionTarget: 'sandbox'`, clears `container_id` on the pod row. This is the normal path.
2. **`SandboxTerminalReaper`** (`pods/sandbox-terminal-reaper.ts`, every
   `SANDBOX_TERMINAL_REAPER_INTERVAL_MS`, default 5 min). Backstop for an inline kill that
   failed or timed out. Walks *from the DB*: `complete` or `killed` pods that still hold a
   `container_id`. Failed pods are not automatic terminal deletion candidates.
3. **`SandboxOrphanReaper`** (`pods/sandbox-orphan-reaper.ts`, every
   `SANDBOX_ORPHAN_REAPER_INTERVAL_MS`, default 30 min). Walks *from the platform listing*
   (`GET {group}/sandboxes`), which is the only view of objects the DB has forgotten. Deletes
   sandboxes that **no pod row references at all** — pod row deleted by history retention or an
   operator, `container_id` cleared while the delete actually failed asynchronously on the
   platform side, or an id that was never persisted (daemon crash between create and the
   `container_id` write).

   Two hard guards:
   - **Ownership** — only `labels.managedBy === 'autopod'` is ever considered. A sandbox group is
     shared infrastructure; in September 2026 `autopod-spike` held 22 `dataverse-harness`
     sandboxes owned by another workload, and an unguarded reaper would have destroyed them.
   - **Attribution** — a sandbox is deleted only if it is older than
     `SANDBOX_ORPHAN_REAPER_MIN_AGE_MS` (default 60 min, comfortably past worst-case
     disk-image-pull + poll-to-`Running`), *and* only if its age is actually known. A sandbox with
     a missing, unparseable, or future `createdAt` is logged at `warn` and **retained** — failing
     closed leaks money, failing open deletes a sandbox out from under a provisioning pod.

   The sweep also retains sandboxes labelled for provisioning pods, including while startup
   reconciliation is pending, and for failed pods while the record remains available.
   The sweep reads the platform listing **before** the DB claim set, so a `container_id` written
   between the two reads makes the sandbox look claimed rather than orphaned. Deletes are capped
   per sweep (20) and each delete races a 15 s deadline; anything not deleted is retried next sweep.

Anything the orphan reaper reports but will not delete (`ageUnknown`) needs an operator, as do
objects it structurally cannot own: **disk images**, **snapshots**, and **volumes** have no reaper
at all. Disk images are GC'd only opportunistically, when `ensureDiskImage` runs for the same
`sourceImageHash` with a newer digest.

To manually check for leaks:

```bash
BASE="https://management.${AZURE_SANDBOX_LOCATION}.azuredevcompute.io/subscriptions/${AZURE_SUBSCRIPTION_ID}/resourceGroups/${AZURE_RESOURCE_GROUP}/sandboxGroups/${AZURE_SANDBOX_GROUP}"
API="api-version=2026-02-01-preview"

az rest --resource https://dynamicsessions.io --method get --url "$BASE/sandboxes?$API"
az rest --resource https://dynamicsessions.io --method get --url "$BASE/diskimages?$API"
```

Every object kind, including the ones no reaper touches:

```bash
for kind in sandboxes diskimages snapshots volumes; do
  echo "== $kind"
  az rest --resource https://dynamicsessions.io --method get --url "$BASE/$kind?$API"
done
```

Managed sandbox allocation records also count as ownership claims during orphan detection. A sandbox retained in `managed_sandbox_allocations` is not eligible for the orphan reaper even if no pod row currently contains its ID.
