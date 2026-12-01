# Autopod Development Guide

## Agent execution safeguards

Do not retry an identical failing command more than twice. Diagnose the root
cause or try a different approach.

### Configured Autopod workers (Linux containers)

These restrictions apply inside an Autopod worker, not to ordinary local human
development or deliberately authorized source changes to build tooling.

- **Native bindings:** Run the worker's configured build command, which handles
  native addon compilation (including `better-sqlite3`). If native binding errors
  occur after that build has run, call `report_blocker` immediately and report the
  command and failure evidence as infrastructure trouble. Do not repair the
  environment by running `node-gyp`, installing headers, modifying `.npmrc`, or
  changing build configuration. This repository-specific rule requires immediate
  reporting even if generic worker troubleshooting suggests another build retry.
- **Host daemon boundary:** Do not read `~/.autopod/dev-token`, authenticate with
  the host daemon API, or attempt direct host daemon access. All external
  communication must go through the provided MCP tools; do not reproduce MCP
  calls with HTTP clients or extract host credentials.
- **Ports:** Port 3100 belongs to the host control plane in this environment.
  `localhost:3100` is not a worker application endpoint and must not be probed as
  a route to the host daemon. Use the worker's assigned `$PORT` for the application
  under test and the provided MCP tools for control-plane communication.
- **Validation and evidence:** Run the smallest meaningful checks covering changed
  behavior, affected dependencies and contracts, then self-review the diff and run
  the required independent review. Broaden for shared interfaces, migrations,
  dependency/build configuration changes or uncertain impact. Documentation-only
  work needs applicable content/consistency checks, not an unrelated full worker
  preflight. Explicit task/contract checks and configured preparation/native-binding
  safeguards still apply. Full configured commands are references, not a mandatory
  worker checklist; the daemon independently runs its configured enabled gates.
  Do not disable those gates for documentation changes. Report exact commands,
  results, scope rationale, failures and deferred checks; never conceal known
  failures or relabel them as passes. Linux workers cannot validate macOS desktop code:
  defer Xcode/Swift checks to a Mac. An expected host-only check explicitly
  delegated to Mac/CI is not a worker infrastructure failure: record its exact
  source SHA, command and deferred/not-run status in `report_task_summary`, not
  `report_blocker`. `scripts/test-desktop.sh` refuses non-macOS hosts before Swift
  with `DEFERRED_NATIVE_CHECKS` and exit 2 (not a pass). A failed required Mac
  runner, or a contract requiring native proof without authorized deferral,
  remains a genuine blocker. Mock, unit, or browser results do not prove
  unavailable hardware or live infrastructure works.
- **Delivery:** Follow the active worker's delivery instructions: commit changes
  and leave pushing/PR creation to the host when it owns delivery, rather than
  following the local push commands below. Repository instruction changes do not
  detach live tool packs or alter frozen launches; operators must verify the
  instruction-owning revision is merged into the intended default source before
  migrating live references and archiving an old pack.

## Quick Reference

```bash
# Install (always use npx — pnpm is not globally installed)
npx pnpm install

# Full validation pipeline (install → lint → build → typecheck → test → audit → secret-scan)
./scripts/validate.sh

# Individual steps
npx pnpm lint              # Biome check
npx pnpm lint:fix          # Biome auto-fix
npx pnpm build             # Turborepo build (all packages)
npx pnpm test              # Full test suite (all packages + root scripts)
npx pnpm test:pr           # Bounded PR smoke lane (after build)

# Single package
npx pnpm --filter @autopod/daemon test
npx pnpm --filter @autopod/cli test
npx pnpm --filter @autopod/shared test
npx pnpm --filter @autopod/escalation-mcp test
npx pnpm --filter @autopod/validator test

# Docker (when available)
./scripts/docker-validate.sh   # Build image → compose up → health check → tear down
./scripts/smoke-test.sh        # Smoke tests against a running daemon
```

## Architecture

Monorepo with pnpm workspaces. Dependency graph:

```
shared ← daemon, cli, validator, escalation-mcp, mobile-web
daemon ← validator, escalation-mcp
```

| Package | Purpose |
|---------|---------|
| `shared` | Types, errors, constants, sanitization. Zero heavy deps. |
| `daemon` | Fastify server, pod orchestration, SQLite, Docker/Sandboxes container management |
| `cli` | Commander CLI |
| `validator` | Playwright smoke test script generation + result parsing (types only — execution lives in daemon) |
| `escalation-mcp` | MCP server injected into agent containers for escalation, actions, and browser self-validation |
| `mobile-web` | React/Vite phone PWA served by the daemon at `/mobile/*` |
| `desktop` | macOS native app (Swift/Xcode) for pod monitoring and management |

## Package Details

### @autopod/shared

Zero-dependency package providing the type backbone for the entire system.

Types live in `src/types/` — one file per concern (pod, profile, runtime, actions,
escalation, validation, events, injection, auth, model-provider, analytics,
history, issue-watcher, memory, notification, pod-options, readiness,
scheduled-job, security-scan, session, sidecar, task-summary). Browse the dir;
this list rots fast.

**Key exports**:
- `src/errors.ts` — `AutopodError`, `AuthError`, `PodNotFoundError`, etc.
- `src/constants.ts` — `POD_ID_LENGTH=8`, `CONTAINER_USER='autopod'`, `VALID_STATUS_TRANSITIONS`
- `src/sanitize/` — PII/injection pattern detection and quarantine (processor, patterns, quarantine)

### @autopod/daemon

The backend server. All heavy lifting lives here. See `packages/daemon/CLAUDE.md`
for the per-subsystem deep dive — what follows is just the entry-point map.

**Pod Management** (`src/pods/`) — large dir, ~30 modules; key entry points:
- `pod-manager.ts` — `processPod()` orchestration loop (the main module)
- `state-machine.ts` — `validateTransition()` + `canX()` helpers
- `pod-repository.ts` — pod CRUD; **never** set `pod.status` directly, go through `updateStatus()`
- `event-bus.ts` — publish/subscribe consumed by the WebSocket layer
- `system-instructions-generator.ts` — builds the container's CLAUDE.md
- `skill-resolver.ts` — resolves skill content (local file or GitHub)
- `registry-injector.ts` — generates `.npmrc` / `NuGet.config` for private feeds

**Container Management** (`src/containers/`):
- `docker-container-manager.ts` — Dockerode wrapper: spawn, kill, exec, file I/O, log streaming
- `docker-network-manager.ts` — Network isolation + iptables firewall (allow-all/deny-all/restricted modes)
- `sandbox-container-manager.ts` — Azure Container Apps Sandboxes backend (scaffold — alternative to Docker; not yet wired)

**Runtimes** (`src/runtimes/`):
- `claude-runtime.ts` — Anthropic Claude via API, streams `AgentEvent` from SSE
- `codex-runtime.ts` — OpenAI Codex/GPT streaming
- `copilot-runtime.ts` — GitHub Copilot streaming
- Each runtime has a co-located stream parser with `.test.ts` coverage

**Actions System** (`src/actions/`):
- `action-engine.ts` — Executes control-plane actions from agent requests
- `action-registry.ts` — Available action definitions
- `action-audit-repository.ts` — Persists audit trail
- `handlers/` — Azure, ADO, GitHub, and generic HTTP action handlers

**API & Routes** (`src/api/`):
- `server.ts` — Fastify app factory (registers plugins + routes)
- `routes/` — one file per resource: pods, profiles, health, diff, terminal,
  actions, files, history, issue-watcher, memory, memory-workspace,
  scheduled-jobs (including templates), screenshots, series, skills, mobile static
- `mcp-handler.ts` — MCP server bridge for escalation tool calls
- `websocket.ts` — WebSocket event streaming to CLI/desktop
- `plugins/` — auth, cors, rate-limit, request-logger middleware

**Database** (`src/db/`):
- `connection.ts` — SQLite connection (better-sqlite3)
- `migrate.ts` — migration runner (applies pending `.sql` files in filename order)
- `migrations/` — sequenced `NNN_*.sql` files; latest prefix is in the high 110s

**CRITICAL — migration numbering**: The runner uses the numeric prefix as the schema version. **Two files sharing the same prefix is a silent bug** — the runner applies the first one alphabetically and skips the second forever (same version number). A local `PreToolUse` hook (`.claude/hooks/migration-prefix-check.sh`) blocks Write/Edit on a colliding prefix; the cross-branch case still needs CI/manual rebase resolution. Check the highest existing prefix before creating one: `ls packages/daemon/src/db/migrations/ | tail -5`. Never reuse a number.

**Profiles** (`src/profiles/`):
- `profile-store.ts` — Profile CRUD with credential encryption
- `profile-validator.ts` — Zod-based profile validation
- `inheritance.ts` — Profile extends chain resolution

**Worktrees & PR Management** (`src/worktrees/`):
- `local-worktree-manager.ts` — Git worktree operations (create, checkout, push)
- `pr-manager.ts` — `GitHubApiPrManager` — creates + merges GitHub PRs
- `ado-pr-manager.ts` — Azure DevOps PR management
- `pr-body-builder.ts` — Generates PR description from pod + validation data

**Validation** (`src/validation/`):
- `local-validation-engine.ts` — Orchestrates setup/lint/SAST/build/test/health/pages/facts/review plus optional advisory browser QA

**Security** (`src/crypto/`):
- `credentials-cipher.ts` — AES-256 encryption for stored credentials
- `pod-tokens.ts` — HMAC-based pod token issuance + validation

**Images** (`src/images/`):
- `dockerfile-generator.ts` — Dynamic Dockerfile generation per profile/stack
- `acr-client.ts` — Azure Container Registry client
- `image-builder.ts` — Image warming for ACR

**Notifications** (`src/notifications/`):
- Teams webhook adapter + rate limiter

**Test Utilities** (`src/test-utils/`):
- `mock-helpers.ts` — `createTestDb()` (in-memory SQLite + all migrations), `insertTestProfile()`, mock container/runtime/network infrastructure

### @autopod/cli

Commander-based CLI.

**Commands** (`src/commands/`):
- `auth.ts` — login/logout via MSAL (Azure AD)
- `pod.ts` — create, list, inspect, kill pods (also `ap run`)
- `profile.ts` — profile CRUD, editor payloads, model-provider auth helpers
- `daemon.ts` — health check + version
- `workspace.ts` — workspace pod operations
- `validate.ts` — trigger smoke test validation
- `history.ts` — pod history queries
- `research.ts` — research-pod workflows
- `schedule.ts` — scheduled-job CRUD plus reusable prompt templates
- `series.ts` — multi-pod series from structured spec folders
- `spec.ts` — local spec parser/checker
- `mobile.ts` — Tailscale phone PWA pairing helpers
- `watch.ts` — live event tail

**Auth** (`src/auth/`):
- `msal-client.ts` — Azure AD MSAL integration
- `token-manager.ts` — Token caching + refresh

**Config** (`src/config/`):
- `config-store.ts` — Persists to `~/.autopod/config.yaml`
- `credential-store.ts` — Secure credential storage
- `schema.ts` — Zod schema for config

### @autopod/escalation-mcp

MCP server injected into agent containers. Provides tools for agents to interact with the control plane.

**Tools exposed** (`src/tools/`):

*Escalation*
- `ask_human` — escalate to human reviewer (blocks until response)
- `ask_ai` — consult another AI model
- `report_blocker` — report a blocking issue
- `report_plan` — report implementation plan before starting
- `report_progress` — report phase transition
- `report_task_summary` — final summary on completion
- `check_messages` — poll for pending human messages
- `request_credential` — JIT-vended credentials for an external service

*Validation*
- `validate_in_browser` — browser-based Playwright validation
- `validate_locally` — local validation (setup / lint / SAST / build / test / health/pages/facts where requested)
- `pre_submit_review` — pre-merge AI review of the agent's diff

*Memory*
- `memory_list`, `memory_read`, `memory_search`, `memory_suggest` — pod-scoped memory tools; durable candidates are curated by the daemon/reviewer loop

*Actions*
- `execute_action` — control-plane actions (Azure, ADO, GitHub, HTTP)

**Key files**:
- `src/server.ts` — `createEscalationMcpServer()` factory
- `src/pod-bridge.ts` — `PodBridge` interface (links MCP to daemon internals)
- `src/pod-bridge-impl.ts` — Bridge implementation
- `src/pending-requests.ts` — Async escalation request tracking

### @autopod/validator

Thin package for Playwright test script generation and result parsing. Execution happens inside containers managed by the daemon.

- `src/playwright-script.ts` — `generateValidationScript()` — generates Playwright test code
- `src/parse-results.ts` — `parsePageResults()` — parses Playwright JSON output

### packages/desktop

macOS native app (Swift/Xcode) for pod monitoring and management. Not part of the pnpm workspace — build with Xcode or `xcodebuild`.

## Build System

- **Turborepo** orchestrates tasks with `^build` dependency chains (builds `shared` before `daemon`, etc.)
- **tsup** (esbuild) compiles each package to ESM with source maps and `.d.ts` declarations
- **Biome** handles lint + format (not ESLint/Prettier)
- **Vitest** for all testing with in-memory SQLite for daemon tests

**Turborepo tasks** (`turbo.json`):
- `build` — depends on `^build` (transitive), outputs `dist/**`
- `test` — depends on `build`
- `lint` — no dependencies
- `dev` — depends on `^build`, non-cached, persistent

**TypeScript** (`tsconfig.base.json`):
- Target ES2022, module ESNext, strict mode
- `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`
- Each package extends the base config with its own paths

## Pod Lifecycle (the core flow)

```
queued → provisioning → running → validating → validated → approved → merging → complete
                                     ↓                        ↓             ↓
                                   failed ←──── retry ────── rejected  merge_pending
                                                                             ↓
                                                                   fix pod spawned on CI failure,
                                                                   CHANGES_REQUESTED review comments
                                                                   or confirmed merge conflicts
                                                                   (up to maxPrFixAttempts, default 3)

Any non-terminal state can → killing → killed
```

Workspace pods follow a simplified flow:
```
queued → provisioning → running (interactive — no agent) → complete (auto-pushes branch on exit)
```

Key code paths:
- `packages/daemon/src/pods/pod-manager.ts:processPod()` — main orchestration loop
- `packages/daemon/src/pods/pod-manager.ts:startMergePolling()` — polls PR status every 60s; spawns fix pods on actionable failures via `maybeSpawnFixPod()`
- `packages/daemon/src/containers/docker-container-manager.ts` — Docker operations
- `packages/daemon/src/containers/docker-network-manager.ts` — network isolation + iptables
- `packages/daemon/src/pods/state-machine.ts` — transition validation
- `packages/daemon/src/pods/registry-injector.ts` — `.npmrc` / `NuGet.config` generation
- `packages/daemon/src/pods/skill-resolver.ts` — skill content resolution
- `packages/daemon/src/pods/system-instructions-generator.ts` — container CLAUDE.md builder

## Testing Patterns

### Unit tests
Each module has a co-located `.test.ts` file. Use `createTestDb()` from
`packages/daemon/src/test-utils/mock-helpers.ts` — it wires up real SQLite with all
migrations applied + mocked container/runtime/network infrastructure.

### Docker container tests
`docker-container-manager.test.ts` tests Dockerode interactions via mock objects.
When Docker is available, `scripts/docker-validate.sh` runs real container smoke tests.

### Integration tests
- `packages/daemon/src/integration.test.ts` — Fastify HTTP endpoints with `app.inject()`
- `packages/daemon/src/pods/pod-lifecycle.e2e.test.ts` — full state machine traversal with mocked infra

### Runtime stream parser tests
Each runtime (`claude-runtime.ts`, `codex-runtime.ts`, `copilot-runtime.ts`) has a
`.test.ts` covering stream event parsing edge cases.

## Environment Variables

**Daemon** (`packages/daemon`):

| Variable | Default | Required | Notes |
|----------|---------|----------|-------|
| `PORT` | `3100` | no | HTTP bind port |
| `HOST` | `127.0.0.1` (daemon binary); `0.0.0.0` in `.env.example`/Compose | no | HTTP bind address. Prefer Tailscale Serve for phone exposure instead of publishing the daemon directly to the internet. |
| `DB_PATH` | `./autopod.db` | no | SQLite file location |
| `DATA_DIR` | `<cwd>/.autopod-data` | yes (hosted) | Artifacts, screenshots, spec context. Hosted VM pins `/data/autopod/data` via systemd drop-in — the default lives inside the pruned release dir. `pods.artifacts_path` stores absolute paths validated against it, so moving it needs a DB rewrite. |
| `LOG_LEVEL` | `info` | no | pino log level |
| `NODE_ENV` | — | yes (prod) | If `production`, auth is enforced |
| `ENTRA_CLIENT_ID` | — | yes* | Azure AD app ID (*placeholders OK in dev) |
| `ENTRA_TENANT_ID` | — | yes* | Azure AD tenant ID |
| `MAX_CONCURRENCY` | `3` | no | Pod queue concurrency |
| `TEAMS_WEBHOOK_URL` | — | no | Teams notification webhook |
| `ACR_REGISTRY_URL` | — | no | Azure Container Registry for image warming |
| `AZURE_SUBSCRIPTION_ID` | — | no | Enables the Sandbox execution target (scaffold — not yet wired) |
| `AZURE_RESOURCE_GROUP` | — | no | Required for Sandbox execution target |
| `AZURE_LOCATION` | `westeurope` | no | Region for Sandbox placement |
| `AUTOPOD_CONTAINER_HOST` | — | no | Override host for MCP base URL inside containers |
| `AUTOPOD_MCP_BASE_URL` | — | no | Full MCP base URL for containers when it differs from `http://AUTOPOD_CONTAINER_HOST:PORT` |
| `AUTOPOD_MOBILE_DIST` | — | no | Override mobile PWA dist dir (default: `packages/mobile-web/dist`). See `docs/mobile.md`. |
| `SANDBOX_TERMINAL_REAPER_INTERVAL_MS` | `300000` | no | How often the DB-driven terminal sandbox reaper sweeps. Clamped to 1 s–24 h. |
| `SANDBOX_ORPHAN_REAPER_INTERVAL_MS` | `1800000` | no | How often the platform-driven orphan sandbox reaper sweeps. Clamped to 1 s–24 h. |
| `SANDBOX_ORPHAN_REAPER_MIN_AGE_MS` | `3600000` | no | Grace period before an unreferenced `managedBy: autopod` sandbox is eligible for deletion. Must exceed worst-case provisioning time. See `docs/azure-container-apps-sandboxes.md`. |
| `SANDBOX_VOLUME_UPLOAD_CONCURRENCY` | `2` | no | Sandbox volume archives built and uploaded at once. Archives are spooled to the host temporary directory, not held in memory. |
| `SANDBOX_VOLUME_MAX_ARCHIVE_BYTES` | `4294967296` | no | Largest compressed volume archive a sandbox pod may upload; larger fails the pod with `SANDBOX_VOLUME_TOO_LARGE`. See `docs/azure-container-apps-sandboxes.md`. |
| `AUTOPOD_SANDBOX_NATIVE_PREVIEW_EMAILS` | — | no | Comma/space-separated Entra emails. When set, sandbox pod previews use the platform's native public URL (Entra-gated to these addresses) instead of the daemon exec proxy. Falls back to the proxy if unset or on failure. See `docs/azure-container-apps-sandboxes.md`. |

## Environment Gotchas

- **`npx pnpm`** — pnpm is NOT globally installed. Always prefix with npx.
- **No Playwright/Chromium** — use the `validate_in_browser` MCP tool instead of running Playwright directly.
- **NODE_ENV=development** — required when dev dependencies are needed at runtime.
- **Docker may not be available** — the daemon requires Docker but the sandbox may not have it.
  Unit tests mock Dockerode and work without Docker.
- **Azure File Share** — use explicit fetch refspec: `git fetch origin +refs/heads/main:refs/remotes/origin/main`
  Wildcard fetches fail on Azure SMB mounts. Ignore `chmod on config.lock` warnings on push.

## Daemon Startup Requirements

The daemon (`packages/daemon/src/index.ts`) needs:
- Docker socket accessible (pings Docker on start, exits if unreachable)
- `ENTRA_CLIENT_ID` + `ENTRA_TENANT_ID` env vars (placeholders OK in dev)
- SQLite (auto-created at `DB_PATH`, defaults to `./autopod.db`)

In dev mode (`NODE_ENV !== 'production'`), auth is stubbed to accept all tokens.

## Security Architecture

- **Credential encryption** — AES-256 via `credentials-cipher.ts`; key stored at `~/.autopod/secrets.key`
- **Pod tokens** — HMAC-based short-lived tokens issued by `pod-tokens.ts`
- **Network isolation** — iptables firewall per container (`docker-network-manager.ts`):
  - `allow-all` — unrestricted outbound
  - `deny-all` — no outbound
  - `restricted` — allowlist of hosts/ports
- **PII sanitization** — `shared/src/sanitize/` strips PII + prompt injection patterns from agent output before storage
- **Git PAT stripping** — bare repos mounted into containers have PATs stripped from remote URLs

## Adding New Profile Fields

Adding a field to `Profile` touches ~11 layers (shared types, daemon migration,
profile-store, validator, 6 desktop layers, CLI). The checklist + verification
steps live in the `/add-profile-field` skill — run it whenever you're touching
`packages/shared/src/types/profile.ts`. Skipping a layer is the #1 way to ship
a profile field that the daemon validates but the desktop can't render.

## Code Style

- Biome: 2-space indent, 100-char lines, single quotes, trailing commas, always semicolons
- Strict TypeScript: no `any`, no unused vars/params
- Test files co-located with source: `foo.ts` → `foo.test.ts`
- Mocks in `test-utils/mock-helpers.ts`, not scattered across test files
- Interfaces for all injectable infrastructure (ContainerManager, Runtime, WorktreeManager, ValidationEngine)

## PR Workflow

Routine CI keeps full lint/build/typecheck plus a bounded test lane; full Linux
and native macOS validation run nightly at 03:17 UTC and on manual dispatch.
See [CI coverage and full-run instructions](docs/testing/ci.md), including native
deferral, failure triage, and running full checks on a risky PR before merge.
`pnpm test` remains the full test suite; `scripts/validate.sh` retains the full
local pipeline.

- Always use `gh pr create --head <branch>` — worktrees don't track remotes
- Push before creating PRs: `git push -u origin <branch>`
- Commit and push as you go — don't batch up work

## Docker / Production

The production Dockerfile is multi-stage:
1. `builder` — installs all deps, runs `pnpm build`
2. `production` — Alpine + Node 22, tini for signal handling, non-root user `autopod:1000`

Health check: `GET /health` on the configured port.
SQLite volume: `/data` (set `DB_PATH=/data/autopod.db`).

Dev image (`Dockerfile.daemon.dev`): includes all dev deps, supports hot reload.
