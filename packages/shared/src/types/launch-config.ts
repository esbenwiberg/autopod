import type { z } from 'zod';
import type {
  agentRouteSchema,
  configurationKindSchema,
  configurationPayloadSchemas,
  configurationRevisionSchema,
  executionSettingsSchema,
  launchOverridesSchema,
  launchRequestSchema,
  pimSelectionSchema,
  savedLaunchSelectionSchema,
} from '../schemas/launch-config.schema.js';
import type { ResolvedCredentialReference } from './configuration-credential.js';
import type { ModelProvider } from './model-provider.js';

export type ConfigurationKind = z.infer<typeof configurationKindSchema>;
export type ConfigurationPayloads = {
  [K in ConfigurationKind]: z.infer<(typeof configurationPayloadSchemas)[K]>;
};
export type ConfigurationRevision = z.infer<typeof configurationRevisionSchema>;
export type ConfigurationEntity<K extends ConfigurationKind = ConfigurationKind> = {
  [P in K]: ConfigurationRevision & { kind: P; payload: ConfigurationPayloads[P] };
}[K];
export type RepositoryConfig = ConfigurationPayloads['repository'];
export type RepositorySetup = RepositoryConfig['setups'][number];
export type EnvironmentPreset = ConfigurationPayloads['environment'];
export type AiPreset = ConfigurationPayloads['ai'];
export type AgentRoute = z.infer<typeof agentRouteSchema>;
export type WorkflowPreset = ConfigurationPayloads['workflow'];
export type GitHubAccessPreset = ConfigurationPayloads['githubAccess'];
export type ToolPack = ConfigurationPayloads['toolPack'];
export type LaunchProfile = ConfigurationPayloads['profile'];
export type LaunchRequest = z.infer<typeof launchRequestSchema>;
export type SavedLaunchSelection = z.infer<typeof savedLaunchSelectionSchema>;
export type LaunchOrigin =
  | { kind: 'follow-up'; podId: string; digest: string; configuration: 'current' }
  | { kind: 'series'; seriesId: string; briefTitle: string }
  | { kind: 'schedule'; jobId: string; runKey: string }
  | {
      kind: 'issue-watcher';
      watcherId: string;
      issueId: string;
      triggerLabel: string;
      labelPrefix: string;
    };
export type LaunchOverrides = z.infer<typeof launchOverridesSchema>;
export type ExecutionSettings = z.infer<typeof executionSettingsSchema>;
export type PimSelection = z.infer<typeof pimSelectionSchema>;
export interface ResolvedAllocation {
  memoryGb: number;
  cpus: number | null;
  storageGb: number | null;
}
/**
 * A fixed hosted-sandbox resource bundle. Selecting `memoryGb` chooses the whole
 * bundle; CPU and disk are not independently adjustable.
 */
export interface SandboxMemoryBundle {
  tier: string;
  memoryGb: number;
  cpus: number;
  diskGb: number;
  /** Display text, e.g. `XL · 4 vCPU · 8 GiB RAM · 80 GiB disk`. */
  label: string;
}
/** The underlying failure of a Docker host-capacity (`docker info`) check. */
export interface ExecutionCapacityProbeFailure {
  kind: 'timeout' | 'error';
  /** Sanitized, bounded error message. */
  message: string;
  durationMs: number;
  /** When the failed check finished. */
  at: string;
}
/**
 * Docker only: how the host size behind `maxMemoryGb`/`maxCpus` was obtained.
 * `live` was just reported by Docker; `cached` is a report from the last 30 minutes
 * reused because the latest check failed; `unverified` means Docker has not reported
 * it recently. Unverified is transient: launches are admitted and in-flight work
 * continues, but new containers wait in the queue until Docker reports it.
 */
export interface ExecutionHostCapacity {
  state: 'live' | 'cached' | 'unverified';
  /** When Docker last reported the host size; null when it has not since daemon start. */
  observedAt: string | null;
  /** The latest failed check, when the state is not `live`. */
  probeFailure?: ExecutionCapacityProbeFailure;
  /** Operator-facing explanation, when the state is not `live`. */
  reason?: string;
}
export interface ExecutionCapabilities {
  target: ExecutionSettings['target'];
  available: boolean;
  unavailableReason?: string;
  /** Docker only; absent for targets with a static catalog. */
  hostCapacity?: ExecutionHostCapacity;
  defaults: ResolvedAllocation;
  maxMemoryGb: number;
  maxCpus: number | null;
  maxStorageGb: number | null;
  memoryTiersGb: number[] | null;
  /** The bundle behind each memory tier, in the same order; `null` for targets without bundles. */
  memoryBundles: SandboxMemoryBundle[] | null;
  sidecars: boolean;
  privilegedSidecars: boolean;
  sidecarStorageLimit: boolean;
  maxTotalMemoryGb: number;
  maxTotalCpus: number | null;
  sidecarDefaults: Record<EnvironmentPreset['sidecars'][number]['type'], ResolvedAllocation>;
}
export interface ResolvedExecution {
  target: ExecutionSettings['target'];
  main: ResolvedAllocation;
  sidecars: Record<string, ResolvedAllocation>;
  totalMemoryGb: number;
  totalCpus: number | null;
}
export interface ResolvedEnvironment {
  pinnedBase: string;
  platform: 'linux/amd64' | 'linux/arm64';
  agentToolingDigest: string;
  toolInstallCommands: string[];
  /** Selected tool-pack software; absent on launches predating CLI support. */
  cliInstallCommands?: string[];
  imageKey: string;
}
export interface ResolvedAgentAccount {
  accountId: string;
  providerId: string;
  adapter: ModelProvider;
  createdAt: string;
}
export interface ResolvedGitHubRule {
  rule: GitHubAccessPreset['rules'][number];
  repositoryIds: string[];
  workflowBindings: Array<{ repositoryId: string; path: string; workflowId: string }>;
}
export interface LaunchProvenance {
  source: 'default' | 'repository' | 'profile' | 'preset' | 'override';
  entityId?: string;
  revision?: number;
}
export interface EffectiveLaunchConfig {
  schemaVersion: 1;
  repository: { id: string; config: RepositoryConfig; setup: RepositorySetup } | null;
  profileId: string;
  task: string;
  /** Daemon-owned caller identity. Never accepted in a public launch request. */
  origin?: LaunchOrigin;
  work: NonNullable<LaunchRequest['work']>;
  derivation?: {
    podId: string;
    digest: string;
    kind:
      | 'fix'
      | 'worker'
      | 'rerun'
      | 'watcher-worker'
      | 'manual-fix'
      | 'follow-up'
      | 'goal-rework'
      | 'spawn-worker'
      | 'recovery-fork';
  };
  intent: 'task' | 'goal';
  /** Daemon-resolved immutable environment artifact for a new native Goal. */
  nativeGoalImage?: string;
  /** Limited Hosted qualification: this frozen execution may not resume. */
  nativeGoalRunOnly?: true;
  environment: EnvironmentPreset;
  resolvedEnvironment: ResolvedEnvironment;
  ai: AiPreset;
  agentAccounts: Record<string, ResolvedAgentAccount>;
  credentialReferences: Record<string, ResolvedCredentialReference>;
  workflow: WorkflowPreset;
  githubAccess: ResolvedGitHubRule[];
  execution: ExecutionSettings;
  requiredSidecarIds: string[];
  resolvedExecution: ResolvedExecution;
  pim: PimSelection[];
  toolPacks: ToolPack[];
  toolContents: Record<string, { content: string; digest: string }>;
  references: Array<{ id: string; remote: string; revision: string }>;
  revisions: ConfigurationRevision[];
  provenance: Record<string, LaunchProvenance>;
  worker: EffectiveLaunchConfig | null;
  digest: string;
}
