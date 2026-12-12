# Composable configuration — candidate guide

This is the implementation candidate's interface, not a released feature. Production admission remains disabled while caller conversion, preserved integrations and provider/backend acceptance are incomplete. The commands below are examples; no live conversion or provider launch has been performed.

A repository owns source identity and project setups. An environment owns software and sidecar definitions. A profile selects reusable environment, AI, workflow, GitHub and tool-pack presets, plus execution and same-account PIM defaults. There is no profile inheritance. Repository defaults choose the usual profile; each launch can select another profile or override individual categories.

Images are identified by software configuration. Changing repository, AI account or container size does not create a different software identity. Repository preparation and caches remain scoped to the enrolled repository and selected setup.

## Enable npm dependency auditing

In the desktop repository editor, open **Project setups**, select the setup, and open **Validation**. Set **Dependency audit tool** to **npm**. In the setup JSON, the equivalent is `"dependencyAudit": { "tool": "npm" }`. Omit the field for **Off**. **Fail validation at** defaults to **Never** and can be set to **Critical**, **High**, **Moderate**, or **Low**. A launch freezes the selected policy for normal validation and revalidation.

The check runs `npm audit --json --audit-level=low` after setup in the configured working directory, using the pod's network and registry settings. Use npm 7 or newer and prepare the npm lockfile in that directory. If your SAST command combines npm audit with checks such as Gitleaks, remove the npm audit invocation and keep the other checks in the SAST command.

The pod’s Validation tab always shows **SCA** (Dependency Audit) next to SAST. It shows **Off** when the frozen launch records that the check is disabled, **Not started** when enabled but awaiting execution, and **Not recorded** when audit evidence is absent for an older launch or saved attempt. Findings and incomplete reports appear under **Dependency Audit** in Validation and under **Security** in Readiness. High and critical findings and incomplete reports require human review. Low and moderate findings are informational unless they meet your configured failure threshold. A confirmed finding that meets the threshold fails validation even when npm reports no fix. Autopod records fix availability for review.

## Author reusable presets

Reuse before creating: use `ap preset list --kind environment --json` (or `workflow`
or `tool-pack`), then `ap preset <kind> show <name-or-id> --json` to inspect complete
definitions. Inspect their references in profiles and launch consumers before reuse
or archival; a similar name alone does not establish compatibility. Create a new
preset only for a reusable difference, and name it by capability, policy or stack
rather than repository (for example, `node22-postgres`, `review-required` or
`browser-tools`). Parent, `create --help` and `update --help` repeat this guidance.

- Environments own reusable runtimes, versions, tooling and sidecars. Repository
  identity and project install/prep/build/test commands belong in repository setups.
- Workflows own reusable validation, output, approval, retry and budget policy.
  Keep genuinely different safety/policy variants; repository identity and one-off
  task missions are not workflow boundaries.
- Tool packs own reusable agent capabilities: skills, MCP connections, CLI tools
  and their usage guidance. Instruction-only reusable safety packs are legitimate.
  Repository product rules and safety conventions belong in source-controlled
  `AGENTS.md`, `CLAUDE.md` or linked canonical docs; task-specific mission and
  acceptance belong in the task brief/spec.

For safe cleanup, inspect complete definitions and references first. Do not detach
safety instructions until their source owner is merged into the intended default
source and available to future launches. Migrate live references deliberately
before archiving an old preset. Preset edits and archival leave frozen launches
and history unchanged; this guidance does not automatically consolidate presets.

## Launch and inspect

```sh
ap repository list --json
ap preset list --kind ai --json
ap profile show development --json
ap run --repo autopod --task 'Investigate startup' --preview --json
ap run --repo autopod --profile development --ai alternate --execution local --memory-gb 8 --task 'Investigate startup'
ap run --repo autopod --task 'Read the integration contract' --reference 'contracts=main'
ap run --repo autopod --spec ./specs/startup-fix --preview --json
ap run --repo autopod --task 'Implement this wireframe' --attach ./wireframe.html --attach ./wireframe.png
ap workspace autopod scratch --profile development --instructions 'Implement the reviewed brief'
ap shell autopod --ai alternate
```

`start` and `pod create` use the same flags as `run`. `workspace` and `shell` take a repository positionally; `shell` offers an enrolled-repository picker when omitted. All creation uses the shared resolver. Workspace preview prints the effective configuration without creating or attaching.

Select presets with `--environment`, `--ai`, `--workflow`, `--github-access` and repeated `--tool-pack`. Clear optional selections with `--no-github-access`, `--no-tool-packs` and `--no-references`. A reference requires an enrolled repository and explicit ref; admission freezes its resolved revision and read-only archive. It does not grant that repository's memory or GitHub actions.

Use repeatable `--attach <file>` / `--attach-dir <folder>` for reference-only files outside the target repository. See [reference attachments](input-attachments.md) for binary-safe uploads, limits, privacy, and visual interpretation limitations. Do not use `--include-specs` for source-free references.

Use `--sidecar <instance-id>` repeatedly to require configured environment sidecars. `--no-sidecars` clears the request's required list; it does not disable sidecars that the environment itself requires. Unsupported backend sizes and sidecars fail during resolution.

Full `LaunchRequest` JSON supports settings without dedicated flags, including exact PIM assignments and detailed allocations. `--config` rejects conflicting flags; `--override-config` explicitly creates a new request from those edits.

Before admission, the CLI saves the exact request in a private launch journal and prints its path. Retry a lost response with `ap run --config <saved-request.json>`. Retrying this file preserves the request ID and frozen digest. Do not edit a retry file to request different work. Previewing again deliberately reads current configuration and can report a stale digest.

### Profile identity in pod responses

Profile creation keeps a stable UUID and a separate readable name. Pod list (including compact),
detail and retained-history responses add optional `profileDisplay: { id, name, state }` metadata.
`name` is captured from the digest-bound launch revision, so a later rename does not rewrite
history. `state` describes the current profile: `active`, `archived`, `deleted`, `unavailable`
(missing or unusable snapshot), or `legacy` (name-keyed pod, with no composable ID).

The compatibility field `profileName` remains the identity/filter key: a UUID for composed
launches, a name for legacy pods. Do not use it as a new display label or replace persisted IDs
with names. `profileDisplay` is read-only presentation, never authority to launch or recover a pod.
Older daemons may omit it. `ap ls` and `ap status` display the captured name; status also prints
the profile ID. Desktop profile filters keep stable keys, Profiles search accepts full or partial
IDs as well as names, and active profiles can be opened directly from the pod overview.
Archived/deleted profiles retain their captured names without offering an edit link.

## Follow-up work

```sh
ap run --from-pod POD_ID --source-config original --task 'Continue this investigation'
ap run --from-pod POD_ID --source-config current --ai alternate --task 'Try the other provider'
ap complete POD_ID --pr --instructions 'Implement the reviewed brief'
ap research --repo autopod --task 'Investigate the parser' --preview --json
ap history --repo autopod --failures --limit 100 --preview --json
ap memory-workspace --repo autopod --preview --json
```

`original` reuses frozen settings and rejects category changes. `current` resolves today's repository/profile/preset choices and records the source. `worker` selects an interactive workspace's frozen worker template for a separate child. In-place handoff preserves pod identity and cumulative usage. Desktop worker creation synchronizes the workspace branch through the daemon before submitting; failed synchronization leaves the workspace available for repair.

History defaults to the selected repository's recorded launch identity. `--all-repositories` is explicit and can include older history without that identity. Memory workspaces export approved global and matching repository/setup entries. Selecting a shared profile does not combine private repository memories.

Create recurring tasks with `ap schedule create '0 9 * * *' --repo autopod --template 'Daily work'`. For an inline task, use `--name` and `--task` instead of `--template`. `create-launch` remains an alias for the same command. Create a report schedule with `ap schedule scan-create autopod 'Daily scan' '0 8 * * *' --base main --head main`. Both commands accept preset and allocation overrides.

Scheduled scans retain the configuration used when collecting each report. A human-selected repair uses those saved choices after preset edits and requires approval before delivery. Retrying the same selection returns the same repair pod. Older reports without a configuration snapshot require a new collection before launching a repair.

Tool packs can also own pinned CLI tools, their prerequisites and agent-facing usage guidance. Selecting a pack installs its CLIs into the worker image without separately editing the environment. Public npm packages, pinned public GitHub source recipes and checksum-verified GitHub release executables are supported. See [CLI tools in tool packs](tool-pack-clis.md) for source definitions, discretionary-use guidance and current private-source/Hindsight limitations.

The native library offers forms for project setups, tools, sidecars, instructions, skills and MCP connections; complete JSON remains available for advanced fields. For an isolated local interaction preview, run `swift run --package-path packages/desktop ConfigurationPreview`. It keeps edits in memory and connects to no daemon or provider.

## Package feeds

Reusable npm/NuGet feeds are configured in **Building blocks → Package feeds** and
selected under each repository setup's **PR & registries**. The secure credential
editor supports enrollment and revision-checked rotation without exposing PATs in
configuration JSON. Existing inline registries are retained. See
[Package feeds](package-feeds.md) for setup, connection-test limitations, adoption,
and explicit recovery of credential-blocked pods.

## Access and Goals

GitHub rules pair repository scope with operations. Workflows and branches have independent all/selected choices. Agent-requested reads, comments and workflow operations go through the daemon broker. Pods do not receive daemon GitHub/ADO publication credentials; source push, PR creation and merge remain control-plane operations.

PIM selections belong to the one configured user account and identify exact eligible assignments and scopes. `ap pim eligible` discovers choices. Preview and saving selections do not activate them. Activation can require provider approval and can expire independently of the pod.

Provider accounts are selected in AI preset routes. In desktop Settings, Provider Accounts handles authentication; “Open AI setups” opens account selection and fallback routes in the configuration library. Legacy profile-account links are rejected on the composable daemon. Custom advanced actions and test-repository pipelines are retired and are absent from composable schemas; conversion reports their legacy presence as a warning. Composed deployment uses the separately enrolled isolated runner described below; a legacy deployment configuration alone does not enable it.

Repository setups now support `integrations.serviceAccess` for scoped ADO reads and Azure logs. The desktop setup editor has service selectors, ADO operation checkboxes and workspace/table fields. Agents receive `service_access_list` and `service_read`; organization, project, repository and workspace come from the selected saved rule, not arbitrary request destinations. Operator suspension/repository revocation is checked before requests and again before results are released.

```json
{
  "serviceAccess": [
    {
      "id": "project-source",
      "service": "ado",
      "organization": "example",
      "project": "Example project",
      "repository": "Example repository",
      "operations": ["code.file", "code.search", "pr.read", "pr.threads", "pr.changes"]
    },
    {
      "id": "application-logs",
      "service": "azure-logs",
      "workspaceId": "11111111-1111-4111-8111-111111111111",
      "tables": ["ContainerAppConsoleLogs_CL"],
      "containerApp": "example-app"
    }
  ]
}
```

These are placeholders for explicit project setup values. ADO work-item reads/search can use a project-only rule; code and PR operations require a repository. Log reads select a table, bounded timespan and literal text filter. They do not accept arbitrary KQL, extra workspaces or cross-resource unions. Application Insights data uses the workspace tables `AppTraces`, `AppExceptions` and `AppRequests`. PIM remains a separate selected assignment; reading or listing these rules never activates it.

Offline conversion accepts a reviewed `serviceAccessByProfile` mapping. This explicitly replaces legacy ADO/log action choices; it does not silently preserve arbitrary query syntax or custom HTTP actions. Composed deployment now connects immutable source preparation, owner approval, deployment-only credentials, and an isolated Docker runner. The legacy host runner remains unavailable for composed pods.

Native Goals support Codex on Docker and Hosted sandbox after acceptance for the exact account, provider, CLI version and runtime image. The daemon reads operator-supplied `nativeGoalEvidence` from its configuration host file and advertises qualifying records for authenticated accounts on enabled, recoverable backends. The capability list is not launch approval. Preview and admission look up the **prepared composed image** for the selected environment build key, reject missing or unqualified images before creating a pod, and freeze the accepted digest in the launch. Goal provisioning uses that digest without rebuilding or republishing; startup still verifies the actual image, CLI and provider identity. Older snapshots retain their execution-time checks. Ordinary Task mode is unchanged. Claude and Dispatcher-managed Goals remain unavailable.

A Hosted operator can instead enroll a narrower receipt with `scope: "run-only"`, an exact `model` and `environmentImageKey`. That single-agent receipt requires observed start, automatic continuation, terminal evidence, cancellation, root-thread usage, confirmed termination, and verified disabled delegation. It does not claim child usage, `resume`, or `daemonRecovery`. Autopod disables both Codex multi-agent switches, verifies the effective thread configuration before starting the Goal, refuses linked descendant usage, and disallows Autopod worker delegation and provider failover for this mode. Preview shows the limitation and the frozen launch cannot start a second native attempt, even if a recoverable receipt is added later. Autopod still tries to reconcile the old process and usage after interruption; missing proof still holds the attempt. Use `uninterruptedProof: "single-agent"` to check the restricted lifecycle and usage on one exact candidate without simulating a crash. The `"continuation"`, `"child"`, and `"cancellation"` selections are independent diagnostics for unrestricted execution, not single-agent acceptance. The CLI does not edit or promote host settings. Stage a JSON array of accepted run-only receipts at `<configuration-host-file>.native-goal-run-only.json` (owner-controlled, readable by the daemon service user). The daemon reads it on boot. Keep limited receipts out of the main host file: older releases ignore the sidecar but cannot parse the new receipt format in their main configuration. Rollback does not require changing either file.

For a runtime or base-image upgrade, stage the new base by digest without moving the default tag: `node scripts/publish-base-images.mjs --registry <registry> --template node22-pw --candidate-only` (add `--dry-run` to check the plan first). Prepare the dependent composed environment images for the supported Goal presets (an ordinary Task launch with the candidate base and the same software selections builds/publishes the environment image). Record the resulting composed digest, not the base digest. Qualify each still-supported account/backend/image combination against the real candidate: start, continuation, terminal evidence, cancellation, resume, daemon recovery, evaluator-inclusive usage and confirmed termination. Add only successful operator receipts, with the candidate preview's `resolvedEnvironment.imageKey` in the receipt's `environmentImageKey` field. An eligible keyed receipt pins the composed digest independently of the environment cache tag; when several eligible digests exist, recoverable evidence takes precedence over run-only evidence, and the newest observation wins within that scope. An unavailable promoted digest fails closed instead of silently falling back to the tag. Then point the Goal presets at the tested base digest (do not rebuild during promotion) and verify Goal preview shows the intended composed-image pin. Keep the prior artifacts and evidence for admitted work and rollback. Updating an upstream pin or passing an offline fixture does not establish a new acceptance record.

A Goal's achievement is separate from pod validation/delivery. Post-achievement rework becomes a tracked Task phase, retaining the original Goal and usage. Goal controls retain the original objective, session and cumulative counters; resuming uses the whole-pod allowance remaining after earlier main and review work.

Codex's native Goal counter excludes cached input and ends at the completion mutation. Autopod combines full counters from the root and linked descendant rollouts, including cached input, and reconciles them after process exit and during restart recovery. Only bounded counters leave the sandbox; unrelated rollouts are not counted. A native completion mutation waits for a successful root turn boundary before normal completion so the final reply can be metered. Native budget values still use Codex's own counter units; the whole-pod allowance uses full observed usage. Limits are checked between model requests, so an in-flight request can exceed the remaining allowance.

Both backends record process identity before starting. After a daemon restart the daemon selects the original backend, stops the recorded process, reads the saved native Goal without loading its thread, reconciles usage and leaves paused work for explicit Resume. Missing process identity or uncertain termination blocks continuation.

Hosted sandbox uses a root-owned supervisor and private claim/exit receipts under `/run/autopod-goal-exec-<id>`. The agent runs as the ordinary container user and cannot forge termination evidence. The Linux supervisor adopts orphaned descendants, stops detached tool processes as well as the main process, and uses pidfds to avoid signalling reused PIDs. For native RPC streams, a detached supervisor owns Codex while the WebSocket owns only an output relay. Losing the relay leaves the supervisor able to stop the child and publish an exit receipt. Each stream has a private 32 MiB per-output spool; a full spool requests supervised termination rather than growing without a limit. Stop requests use Azure's files channel, which remains usable alongside the streaming agent; a closed WebSocket alone is never termination evidence. A persistent stop marker and one-start lock fence a delayed start whose acknowledgement was lost. Codex uses the existing outer sandbox boundary, matching ordinary Hosted sandbox tasks.

Azure's non-TTY stream supplies EOF on stdin, so native Goal RPC input uses ordered files in that same private directory. The supervisor opens a pipe for the child, checks each packet's sequence, length and checksum before forwarding it, and writes without blocking process cancellation. An uncertain input upload stops the owned process instead of retrying the RPC mutation.

CI runs `bash scripts/check-native-goal-protocol.sh` against each distinct Codex version pinned by the base worker recipes. The two fixtures also run independently against actual dependencies without model calls. `AUTOPOD_CODEX_GOAL_FIXTURE_CLI` selects an absolute Codex executable for `codex-goal-protocol.native.test.ts`, which persists and inspects a paused Goal across fresh app-server processes. `AUTOPOD_GOAL_SANDBOX_FIXTURE` supplies a JSON object containing `subscriptionId`, `resourceGroup`, `location`, `sandboxGroup` and a digest-pinned `image` for `native-goal-recovery.sandbox.test.ts`; it creates and deletes one sandbox with outbound traffic denied. These checks establish protocol/process recovery, not provider inference or evaluator-usage acceptance.

For a live Hosted Codex protocol check, a host operator can run `node packages/daemon/dist/runtimes/native-goal-qualification-cli.js /absolute/private-config.json` from an isolated build on the daemon host; do not install it as a service or call it from a worker. The config must be mode `0600` and owned by the executing service user. Specify `dbPath`, `secretsKeyPath`, a new `receiptPath`, `providerAccountId`, the full digest-qualified `image`, `runtimeVersion`, `model`, and `sandbox` (`subscriptionId`, `resourceGroup`, `location`, `sandboxGroup`, `readyDiskImageId`). Choose the exact existing ready disk for that image. No image import or cache pruning is allowed. Run only with authority to allocate one M-tier sandbox and use the exact account/model. The active proof window is four minutes with a 120,000 observed full-thread token stop for the completion scenario. The threshold is checked on usage observations; an in-flight request can exceed it. The separate cancellation scenario starts with a 3,000-token native allowance and immediately clears the Goal.

The CLI reads the account read-only. It supplies only the unexpired access token to an ephemeral app-server; it cannot refresh it or modify the account. The test verifies restricted egress before authentication and uses an empty scratch workspace with no repository, service credentials, or MCP servers. The private JSONL receipt records the allocation and process identities before proceeding. Inspect it if a create or teardown is uncertain; do not start a second run to reconcile the first. Even a successful run does not promote the image: fresh-transport recovery and full-thread counts do not on their own establish daemon-restart recovery or evaluator-inclusive accounting in the whole-pod ledger.

Set `restartProof: true` to run the qualification in two separate Autopod processes, with a scratch SQLite database beside the private config. The first process exits after recording an active Goal and its process identity, without stopping the remote app-server. The second runs the daemon's startup recovery scan and Goal recovery service before resuming the same native thread; it then checks the real whole-task ledger against the root and descendant rollout counters, including the final response. `migrationsPath` may point to a verified directory of migrations for this exact build when the executable is run outside its normal distribution layout. This is a focused restart canary: it exercises the production Goal recovery and accounting code, not HTTP admission, the full daemon scheduler, or a production service restart. The runner requires a real child-agent call and nonzero descendant usage. Keep the receipt and scratch DB for diagnosis; never copy synthetic entries into the live daemon. Do not infer this from `fullThreadTokens > nativeTokens`: Codex 0.171.0 [includes descendant usage in native Goal accounting](https://github.com/openai/codex/blob/295eca93394bb83a6ec8e0841033f3997f97fcbd/codex-rs/ext/goal/src/extension.rs#L455-L476), while its [token notifications are scoped to a thread](https://github.com/openai/codex/blob/295eca93394bb83a6ec8e0841033f3997f97fcbd/codex-rs/app-server/src/bespoke_event_handling.rs#L1660-L1676). A larger root rollout counter can reflect cached input alone and does not prove child/evaluator usage was included.

The installed Claude 2.1.270 local fixture exposed native completion in transcript attachments and evaluator usage in final per-model totals. It did not establish reliable evaluator accounting after an interrupted run. Claude's documented native resume also resets its token-spend baseline, so that evidence cannot be treated as a durable whole-pod budget. See [Claude Goal behavior](https://code.claude.com/docs/en/goal).

## Offline conversion and restore

Rehearse first against a copied database with the existing protected encryption key. The mapping file contains account/credential references and policy choices, not secret values.

```sh
node packages/daemon/dist/configuration/conversion-cli.js --source DATABASE --output-directory EXISTING_DIRECTORY --secrets-key ORIGINAL_KEY --owner OPERATOR_ID --bindings MAPPINGS_JSON
```

The result includes source path identity, source content fingerprint, a redacted conversion manifest, blockers and its digest. Supply `--expected-digest REVIEWED_DIGEST` to rehearse applying on another private copy. Resolve all blockers and inspect the report before live apply.

The following operation is a separate, explicitly authorized cutover. Stop the daemon first; the tool requires an exclusive database connection and drained regular/managed work. It does not kill work or manage service processes.

```sh
node packages/daemon/dist/configuration/cutover-cli.js --operation apply-reviewed --database DATABASE --secrets-key ORIGINAL_KEY --source-identity REVIEWED_ID --source-fingerprint REVIEWED_FINGERPRINT --conversion-digest REVIEWED_DIGEST --owner OPERATOR_ID --bindings MAPPINGS_JSON
```

It verifies database/key backups and repeats conversion on a disposable copy before applying. Configuration conversion and its immutable cutover receipt commit together. It preserves dispatcher settings and does not start dispatchers or enable admission. The candidate's source release gate remains closed even after a successful conversion.

Before admitting new work, restore rehearsal can produce a separate database/key candidate:

```sh
node packages/daemon/dist/configuration/cutover-cli.js --operation restore-candidate --database DATABASE --secrets-key ORIGINAL_KEY --conversion-digest REVIEWED_DIGEST --output-directory EXISTING_DIRECTORY
```

It refuses any changed operational database or key state after cutover, including changes without new pods. Reconcile and retain those effects before considering rollback. It never replaces the active database. Selecting a restored database/key with the compatible prior binary is a separate operator action; do not run that binary against the converted schema.

## Deployments

Deployment supports the **latest published default branch**, pinned to an exact commit when requested. It does not deploy an unmerged pod worktree. A later branch push cannot change a pending approval. GitHub source discovery and local Docker execution are currently supported, regardless of the requesting pod's backend.

Isolated reviewers run in a digest-pinned image named per backend by `reviewerImages.local` / `reviewerImages.sandbox` in `configuration-host.json`. When a backend names none and ACR is configured, the daemon resolves the `autopod-node22` base (runtime CLIs, no repository content) to its current digest, re-resolving every 10 minutes; without either, review-enabled launches fail with `REVIEWER_IMAGE_UNAVAILABLE` (503).

Enroll a `deploymentTargets` entry in the operator's `configuration-host.json` with `id`, `repositoryId`, `setupId`, `image` (an already cached digest-pinned image), `allowedScripts`, `allowedEnv`, `allowedHosts`, `memoryBytes`, `cpus`, and `timeoutMs`. For networked execution the image must provide the daemon's firewall dependencies (iptables/ip6tables, HAProxy and dnsmasq); bootstrap failure prevents execution. Empty `allowedHosts` gives no network. There are no host mounts, daemon gateway exemption, implicit package/provider hosts, or source-push credentials.

In the repository setup, select the enrolled `targetId` under `integrations.deployment`, set `enabled: true`, `source: "published-default"`, and select `allowedScripts`. `env` uses normal value/secret references; only `deployment-env` credentials are resolved. Both setup and operator target must allow the script. Deployment credentials are version-bound to approval, separate from ordinary pod credential rotation. Launch overrides cannot edit integrations.

The pod's `deployment_request` takes `operationKey`, `scriptPath`, and `args`. It returns an approval request, not permission to execute; `deployment_status` observes its result. Keep the operation key when retrying. In the desktop configuration library, **Deployments** lists requests and shows the exact source, script, arguments and runner before approval. The CLI equivalent is:

```sh
ap deployment request POD_ID scripts/deploy.sh --key release-1 --args-json '["--production"]'
ap deployment review RUN_ID
ap deployment approve RUN_ID --digest REVIEW_DIGEST
ap deployment status RUN_ID
```

Only the owning operator can approve or deny. The daemon records the decision and starts the isolated execution once. Pods receive a script-exit/cleanup receipt; raw script output is withheld because it may contain credentials. A successful script exit does not independently verify the deployed service.

An uncertain execution blocks the target across pods and request keys. After checking the destination, use the desktop's **Reconcile** action or `ap deployment reconcile RUN_ID --digest REVIEW_DIGEST --outcome deployed --note 'What was checked'` (or `not-deployed`). AutoPod first confirms cleanup, then records the operator's external observation. It never automatically repeats an uncertain deployment.

Offline conversion requires an explicit `deploymentByProfile` mapping containing `source: "published-default"`, `targetId`, and `allowedScripts`; enroll the resulting repository/setup IDs on the target before launch. This does not modify any hosted profile by itself. Production admission remains closed pending the overall configuration cutover and live acceptance.

### Worker Fast mode

Fast is off by default. To request it for one automatic Task, preview the launch:

```sh
ap run --repo autopod --ai openai --task 'Investigate startup' --fast --preview
```

Remove `--preview` when you are ready to launch. To reuse the setting, enable
**Request Fast mode** in Desktop → AI setup → Main agent, or set
`"mainFastMode": true` in the AI preset JSON. A launch can override the preset
with `--no-fast` or `"overrides": { "ai": { "mainFastMode": false } }`. An original
configuration follow-up keeps the frozen setting; use `--source-config current`
to change it.

- **OpenAI (Codex 0.171.0 or later):** use an explicit coding model that advertises
  Fast, such as `gpt-6.2-sol` or `gpt-6.3-astra` (Astra 6.3 requires Codex 0.177.3 or later). Autopod requests the
  [OpenAI priority tier](https://developers.openai.com/api/docs/guides/priority-processing)
  through Codex. Third-party Codex providers are not supported.
- **Anthropic (Claude Code 2.1.280 or later):** use Claude Opus 5.5 or Opus 5
  with a direct Anthropic API account or an eligible Claude subscription.
  [Claude Fast requirements](https://code.claude.com/docs/en/fast-mode#requirements)
  include usage credits for subscribers.

The provider can reject or downgrade the request. The launch preview shows
**Fast requested**, not confirmation of the delivered tier. Fast may use credits
or cost more per token; standard-rate cost estimates may not reflect the premium.
It does not change reasoning effort or token limits. The primary worker retains
the setting when resumed; backups, reviewers, and advisors don't inherit it.
Native Goals and interactive workspaces do not support this setting.

### Advisor and Reviewer routes

AI presets contain `main`, `reviewer`, and optional `advisor`. Reviewer runs automated
facts, task, pre-submit and browser reviews, including browser script generation.
Advisor handles `ask_ai`, proactive consultations, and human questions rerouted to AI
by the existing escalation policy. Consultation enablement and rate limits still apply.

Advisor accepts `{ "mode": "follow-main" }`, `{ "mode": "follow-reviewer" }`, or
`{ "mode": "independent", "route": { ... } }`. Absence means follow-reviewer;
existing saved presets and frozen snapshots need no migration. Follow main uses the
effective main binding after failover. Independent routes use the same controls as
Reviewer: `providerAccountId`, `runtime`, `model`, `reasoningEffort`, ordered
`failover` targets and `maxHops`. Advisor failover does not change Main or Reviewer.
All accounts, including Advisor-only fallbacks, are frozen and checked at launch.

Desktop AI setup tabs are Main agent / Reviewer / Advisor / Failover / Complete JSON.
Choose Follow main, Follow reviewer, or Independent account and model on Advisor.
Independent Advisor fallbacks appear in Failover (inline in the older editor).
Reviewer and Advisor share `reviewerTokenBudget` and whole-task budget accounting,
including unknown-usage reconciliation and cleanup guards; there is no separate
Advisor budget. Non-composed legacy profiles retain their existing behavior.

### Configuration explanations

Desktop Failover shows a short purpose, off/empty-list status and clickable info
buttons. The buttons open explanations without changing the draft; examples and
JSON paths are collapsed until requested. Backup account/runtime/model/effort
fields have their own help. Followed Reviewer/Advisor routes are identified rather
than creating hidden independent settings.

Main-agent automatic continuation requires a confirmed usage/quota limit and safe
execution settlement. It is not a general outage or test-failure fallback. Isolated
Reviewer/Advisor calls instead try supported authentication/provider-unavailable
alternatives only with measured usage and within the shared call deadline. A zero
switch limit or an empty backup list disables alternatives for either case.

The same static help is available offline, without connecting to a daemon:

```sh
ap preset ai explain
ap preset ai explain main.failover
ap preset ai explain reviewer.route.failover
ap preset ai explain main.maxHops
ap preset ai explain --list
ap preset ai explain 'main.failover[0].model' --json
```

Workflow → Validation uses the same pattern for all ten phases and the attempt
limit: short descriptions, source mappings and expandable explanations. Source
links let you choose a saved Repository or AI setup to inspect; they do not select
a launch default or claim that a shared Workflow has one effective command. Links
to Repository project setups or AI Reviewer retain the unsaved-change guard.

```sh
ap preset workflow explain
ap preset workflow explain validation.build
ap preset workflow explain validation.facts
ap preset workflow explain validation.advisory
ap preset workflow explain maxValidationAttempts
ap preset workflow explain --list --json
```

Workflow enables checks; Repository setups supply commands/web targets, the task
supplies structured acceptance facts, and AI setup selects Reviewer. Missing
required commands can block launch. Pages need passing Health and configured
pages; Facts without required facts skip. Advisory browser QA needs passing
blocking checks/Health, a web UI and a scenario/human-review checklist; it is not a
blocking acceptance gate. The first validation run counts toward the attempt limit.
These explanations do not change phase selections or defaults.

Tool pack → Instructions explains reusable guidance included in the main agent's
instructions when that pack is selected. Heading and text fields have expandable
help for formatting, limits, ordering and the distinction from skills, CLI tools,
MCP connections and enforceable permissions. An empty pack adds no extra sections;
opening help does not change its payload. Repository instruction files are not
overwritten. Do not assume this text is copied into every Reviewer/Advisor prompt,
and never put credentials in instruction prose.

```sh
ap preset tool-pack explain
ap preset tool-pack explain instructions.heading
ap preset tool-pack explain 'instructions[0].content' --json
ap preset tool-pack explain --list
```

### All configuration and operating settings

Every composable editor area has a short purpose and visible impact line, plus a
keyboard-accessible **Settings explained** browser. Search by setting name or JSON
path, including conditional and currently empty settings. Field info buttons open
the same details directly where a field has an unambiguous mapping. Choices,
examples and JSON paths are collapsed; reading help never writes configuration.

Coverage includes all eight configuration kinds, Repository setup subsections,
launch-only selections/allocation, Provider Accounts, watchers, deployment,
Podsitter and local app settings. Scope is explicit: daemon-hosted Docker is not
necessarily this Mac; credentials, software, permission and execution capacity
are separate. Preview/selection does not execute work, activate PIM or approve
deployment. Sidecar allocation maps replace rather than recursively merge the
Profile map; inspect resolved Preview after changing one.

Offline CLI examples:

```sh
ap profile explain environmentId
ap profile explain 'execution.sidecars.database.memoryGb'
ap repository explain 'setups[0].buildCommand'
ap preset environment explain template
ap preset github-access explain 'rules[0].operations'
ap provider-account explain --list
ap watcher explain --list
ap deployment explain --list
ap explain --kind launch --list
ap explain --kind app theme
ap explain --kind podsitter --list --json
```

`ap explain --kind <kind>` also covers desktop-only settings as an offline guide,
not commands that alter those preferences. Existing AI/Workflow/Tool-pack default
explain topics are retained; `--list` exposes all their settings. Existing
`show`, `--payload` and JSON configuration output are unchanged. Editing a
reusable block affects future launches, not captured configuration in running pods.

Help content is canonical in `packages/shared/src/configuration-help/{failover,validation,instructions,settings}.json`.
After changing it, run `node scripts/sync-configuration-help.mjs` to update the
checked-in Swift resources. Shared tests check byte parity and schema-field
coverage; `node scripts/sync-configuration-help.mjs --check` checks parity alone.
Validation phase topic IDs such as `validation.build` are help topics, not extra
object keys under the `validationPhases` JSON array.
