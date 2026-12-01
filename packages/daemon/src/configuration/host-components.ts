import { existsSync, readFileSync } from 'node:fs';
import { type EffectiveLaunchConfig, referenceRendererImageSchema } from '@autopod/shared';
import type Dockerode from 'dockerode';
import type { Logger } from 'pino';
import { z } from 'zod';
import { createDeploymentHostAdapter } from '../actions/deployment-host-adapter.js';
import { deploymentTargetSchema } from '../actions/deployment-service.js';
import { createServiceReadTransport } from '../actions/service-read-transport.js';
import type { SandboxDefaultTier } from '../containers/sandbox-tiers.js';
import type { CredentialsCipher } from '../crypto/credentials-cipher.js';
import { createGitHubApiClient } from '../github/api-client.js';
import type { DaemonGitHubAuth } from '../github/daemon-github-auth.js';
import { createGitHubDownloadClient } from '../github/download-client.js';
import { DockerReferenceRenderer } from '../inputs/reference-renderer.js';
import { createPimAccountCredential } from '../pim/account-credential.js';
import { createPimActivationProvider } from '../pim/activation-provider.js';
import { createPimApiClient } from '../pim/api-client.js';
import { createPimEligibilityService } from '../pim/eligibility-service.js';
import { createPimPolicyReader } from '../pim/policy-reader.js';
import type { AzureDevOpsAuth } from '../providers/azure-devops-auth.js';
import { getAzureToken } from '../providers/azure-token.js';
import { supportsCodexModelVersion } from '../runtimes/agent-cli-preflight.js';
import {
  nativeGoalCapability,
  nativeGoalEvidenceSchema,
  nativeGoalImageDigest,
} from '../runtimes/native-goal-capability.js';
import {
  createDockerHostCapacityProbe,
  dockerCapabilities,
  sandboxCapabilities,
} from './backend-capabilities.js';
import {
  type ConfigurationComponentsOptions,
  createConfigurationComponents,
} from './components.js';
import { configurationError, createConfigurationStore } from './configuration-store.js';
import { createConfigurationCredentialStore } from './credential-store.js';
import { createServiceCredentialBoundary } from './service-credential-boundary.js';
import { createConfigurationSourceReaders } from './source-readers.js';

const PINNED_REVIEWER_IMAGE = /@sha256:[a-f0-9]{64}$/;
const REVIEWER_IMAGE_CACHE_MS = 10 * 60_000;

export const hostConfigurationSettingsSchema = z
  .object({
    nativeGoalEvidence: z.array(nativeGoalEvidenceSchema).default([]),
    /** Trusted, locally present renderer image; never a repository/environment image. */
    referenceRendererImage: referenceRendererImageSchema.optional(),
    deploymentTargets: z
      .array(deploymentTargetSchema)
      .refine((v) => new Set(v.map((t) => t.id)).size === v.length, 'Duplicate deployment targets')
      .default([]),
    skillRoots: z.array(z.string().min(1)).default([]),
    pimAccount: z
      .object({ tenantId: z.string().uuid(), principalId: z.string().uuid() })
      .strict()
      .nullable()
      .default(null),
    reviewerImages: z
      .object({
        local: z
          .string()
          .regex(/@sha256:[a-f0-9]{64}$/)
          .optional(),
        sandbox: z
          .string()
          .regex(/@sha256:[a-f0-9]{64}$/)
          .optional(),
      })
      .strict()
      .default({}),
    docker: z
      .object({
        privilegedSidecars: z.boolean().default(false),
        limits: z
          .object({ memoryGb: z.number().positive(), cpus: z.number().positive() })
          .strict()
          .default({ memoryGb: 128, cpus: 128 }),
        defaults: z
          .object({ memoryGb: z.number().positive(), cpus: z.number().positive() })
          .strict()
          .default({ memoryGb: 2, cpus: 1 }),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .refine(
    (value) =>
      !value.referenceRendererImage ||
      (value.docker.limits.memoryGb >= 1 && value.docker.limits.cpus >= 1),
    {
      path: ['referenceRendererImage'],
      message:
        'Reference rendering requires a one-CPU/1-GiB allowance within the existing Docker operator ceiling',
    },
  );

/** Keep new receipt types out of the legacy strict host file so rollback remains bootable. */
export function loadHostConfigurationSettings(hostPath: string) {
  const settings = hostConfigurationSettingsSchema.parse(
    existsSync(hostPath) ? JSON.parse(readFileSync(hostPath, 'utf8')) : {},
  );
  const runOnlyPath = `${hostPath}.native-goal-run-only.json`;
  if (!existsSync(runOnlyPath)) return settings;
  const receipts = z
    .array(nativeGoalEvidenceSchema)
    .max(64)
    .parse(JSON.parse(readFileSync(runOnlyPath, 'utf8')));
  if (receipts.some((receipt) => !('scope' in receipt) || receipt.scope !== 'run-only'))
    throw new Error('Native Goal sidecar accepts only single-agent run-only receipts');
  return { ...settings, nativeGoalEvidence: [...settings.nativeGoalEvidence, ...receipts] };
}

type ReviewerTarget = 'local' | 'sandbox';

/**
 * Configured images win. Otherwise a registry fallback is resolved and re-resolved periodically so a
 * republished image is picked up; failures are not cached, so a registry outage only affects the
 * launches that hit it.
 */
export function createReviewerImageSelector(input: {
  configured: Partial<Record<ReviewerTarget, string>>;
  fallback?: ((target: ReviewerTarget) => Promise<string>) | undefined;
  logger: Pick<Logger, 'warn'>;
  now?: () => number;
}) {
  const now = input.now ?? Date.now;
  const cache = new Map<ReviewerTarget, { image: string; expiresAt: number }>();
  return async (target: ReviewerTarget): Promise<string> => {
    const configured = input.configured[target];
    if (configured) return configured;
    const cached = cache.get(target);
    if (cached && cached.expiresAt > now()) return cached.image;
    let resolved: string | null = null;
    if (input.fallback) {
      try {
        resolved = await input.fallback(target);
      } catch (err) {
        input.logger.warn({ err, target }, 'Default reviewer image resolution failed');
      }
    }
    if (!resolved || !PINNED_REVIEWER_IMAGE.test(resolved))
      configurationError(
        'Configure a pinned isolated reviewer image for this backend',
        'REVIEWER_IMAGE_UNAVAILABLE',
        503,
      );
    cache.set(target, { image: resolved, expiresAt: now() + REVIEWER_IMAGE_CACHE_MS });
    return resolved;
  };
}

/** Real host composition. Library editing is available while execution remains cutover-gated. */
export function createHostConfigurationComponents(
  options: Pick<
    ConfigurationComponentsOptions,
    | 'db'
    | 'logger'
    | 'pods'
    | 'accounts'
    | 'accountHealth'
    | 'audit'
    | 'podManager'
    | 'admissionReady'
    | 'authorizeParentLaunch'
    | 'parentCandidate'
    | 'savedDelegationHost'
  > & {
    cipher: CredentialsCipher;
    githubAuth: DaemonGitHubAuth;
    azureDevOpsAuth: AzureDevOpsAuth;
    images?: ConfigurationComponentsOptions['images'] &
      Partial<Pick<import('../images/image-builder.js').ImageBuilder, 'findEnvironmentImage'>>;
    reviewerManager: ConfigurationComponentsOptions['reviewer']['manager'];
    network?: ConfigurationComponentsOptions['reviewer']['network'];
    docker?: Dockerode;
    readSnapshotArchive?: (input: { repoUrl: string; revision: string }) => Promise<Buffer>;
    sandboxEnabled: boolean;
    sandboxDefaultTier: SandboxDefaultTier;
    settings: z.infer<typeof hostConfigurationSettingsSchema>;
    /** Registry-pinned fallback used when settings name no reviewer image for a target. */
    defaultReviewerImage?: (target: 'local' | 'sandbox') => Promise<string>;
  },
) {
  const { settings, readSnapshotArchive } = options;
  const store = createConfigurationStore(options.db);
  const github = {
    ...createGitHubApiClient(options.githubAuth),
    ...createGitHubDownloadClient(options.githubAuth),
  };
  const sources = createConfigurationSourceReaders({
    store,
    github,
    skillRoots: settings.skillRoots,
  });
  const pimClient = settings.pimAccount
    ? createPimApiClient(
        settings.pimAccount,
        createPimAccountCredential(settings.pimAccount, options.logger),
      )
    : undefined;
  const credentials = createConfigurationCredentialStore(
    options.db,
    options.cipher,
    createServiceCredentialBoundary(async () => {
      const providers = new Set(store.list('repository').map((entry) => entry.payload.provider));
      const protectedValues: string[] = [];
      if (providers.has('github'))
        protectedValues.push((await options.githubAuth.resolveCredential()).token);
      if (providers.has('ado')) protectedValues.push(await options.azureDevOpsAuth.getToken());
      return protectedValues;
    }),
  );
  const image = createReviewerImageSelector({
    configured: settings.reviewerImages,
    fallback: options.defaultReviewerImage,
    logger: options.logger,
  });
  // One shared host-size reader: coalesces checks and keeps the last report (#665).
  const dockerCapacityProbe = options.docker
    ? createDockerHostCapacityProbe({ docker: options.docker, logger: options.logger })
    : null;
  const requireImages = () => {
    if (!options.images)
      configurationError(
        'Environment image building is unavailable on this daemon',
        'ENVIRONMENT_BUILDER_UNAVAILABLE',
        503,
      );
    return options.images;
  };
  const goalRoutes = (config: EffectiveLaunchConfig) => [
    config.ai.main,
    ...config.ai.main.failover,
  ];
  const goalRouteAccepted = (
    config: EffectiveLaunchConfig,
    route: ReturnType<typeof goalRoutes>[number],
    digest?: string,
    scope: 'recoverable' | 'run-only' = 'recoverable',
  ) =>
    settings.nativeGoalEvidence.some(
      (record) =>
        (digest === undefined ||
          (record.imageDigest === digest &&
            (!record.environmentImageKey ||
              record.environmentImageKey === config.resolvedEnvironment.imageKey) &&
            supportsCodexModelVersion(record.runtimeVersion, route.model))) &&
        nativeGoalCapability(
          {
            runtime: route.runtime,
            runtimeVersion: record.runtimeVersion,
            imageDigest: record.imageDigest,
            backend: config.execution.target,
            providerId: config.agentAccounts[route.providerAccountId]?.providerId ?? '',
            accountId: route.providerAccountId,
            model: route.model,
            environmentImageKey: config.resolvedEnvironment.imageKey,
          },
          [record],
          false,
          scope,
        ).available,
    );
  return createConfigurationComponents({
    ...options,
    nativeGoalEvidence: settings.nativeGoalEvidence,
    referenceRenderer:
      settings.referenceRendererImage && options.docker
        ? new DockerReferenceRenderer(options.docker, settings.referenceRendererImage)
        : undefined,
    deployment:
      options.docker && readSnapshotArchive
        ? {
            ...createDeploymentHostAdapter({
              docker: options.docker,
              network: options.network,
              logger: options.logger,
              targets: settings.deploymentTargets,
            }),
            publishedDefault: sources.publishedDefault,
            archive: (repository, commit) =>
              readSnapshotArchive({ repoUrl: repository.remote, revision: commit }),
          }
        : undefined,
    credentials,
    serviceReadTransport: createServiceReadTransport({
      ado: () => options.azureDevOpsAuth.getToken(),
      logs: async () =>
        (await getAzureToken('https://api.loganalytics.io/.default', options.logger)).token,
    }),
    github,
    images: {
      resolveEnvironment: (environment, target, clis) =>
        requireImages().resolveEnvironment(environment, target, clis),
      buildEnvironmentImage: (input, buildOptions) =>
        requireImages().buildEnvironmentImage(input, buildOptions),
    },
    pim: pimClient
      ? {
          eligibility: createPimEligibilityService(pimClient, createPimPolicyReader(pimClient)),
          provider: createPimActivationProvider(pimClient),
        }
      : undefined,
    reviewer: { manager: options.reviewerManager, image, network: options.network },
    ports: {
      ...sources,
      executionCapabilities: (target) =>
        target === 'local'
          ? dockerCapabilities({ probe: dockerCapacityProbe, ...settings.docker })
          : Promise.resolve(
              sandboxCapabilities({
                enabled: options.sandboxEnabled,
                defaultTier: options.sandboxDefaultTier,
              }),
            ),
      async resolveNativeGoalImage(config) {
        const imageKey = config.resolvedEnvironment.imageKey;
        const target = config.execution.target;
        // A promoted artifact survives a rebuild/move of the cache tag for the same inputs.
        const promotedRecords = settings.nativeGoalEvidence
          .filter((record) => record.environmentImageKey === imageKey && record.backend === target)
          .sort(
            (a, b) =>
              Date.parse(b.observedAt) - Date.parse(a.observedAt) ||
              a.imageDigest.localeCompare(b.imageDigest),
          );
        const routes = goalRoutes(config);
        const supports = (digest: string, scope: 'recoverable' | 'run-only') =>
          routes.every((route) => goalRouteAccepted(config, route, digest, scope));
        // A newly enrolled limited artifact must not displace a qualified
        // recoverable artifact for the same environment and routes.
        const promoted =
          promotedRecords.find((record) => supports(record.imageDigest, 'recoverable')) ??
          (config.worker || config.ai.main.failover.length
            ? undefined
            : promotedRecords.find((record) => supports(record.imageDigest, 'run-only')));
        let reference: string | null | undefined;
        try {
          reference = await options.images?.findEnvironmentImage?.(
            imageKey,
            target,
            promoted?.imageDigest,
          );
        } catch (error) {
          options.logger.warn({ err: error, imageKey, target }, 'Native Goal image lookup failed');
          configurationError(
            'Could not inspect the prepared Native Goal image',
            'GOAL_UNAVAILABLE',
            503,
          );
        }
        const digest = reference && nativeGoalImageDigest(reference, target);
        if (!reference || !digest || (promoted && digest !== promoted.imageDigest))
          configurationError(
            'No prepared image for this Native Goal environment. Build and qualify the exact environment image before launching a Goal.',
            'GOAL_UNAVAILABLE',
            409,
          );
        const recoverable = supports(digest, 'recoverable');
        return {
          nativeGoalImage: reference,
          ...(!recoverable && supports(digest, 'run-only')
            ? { nativeGoalRunOnly: true as const }
            : {}),
        };
      },
      async assertCapabilities(config: EffectiveLaunchConfig) {
        if (config.intent === 'goal') {
          if (!options.reviewerManager(config.execution.target).supportsExecRecovery)
            configurationError(
              'Native Goal process recovery is unavailable on this backend',
              'GOAL_UNAVAILABLE',
              409,
            );
          // Older snapshots lacked an admission pin. Their observed image/version is
          // still checked by the runtime; never rebind those snapshots at resume.
          if (config.nativeGoalRunOnly && (config.worker || config.ai.main.failover.length))
            configurationError(
              'Single-agent Native Goals do not support worker delegation or provider failover',
              'GOAL_UNAVAILABLE',
              409,
            );
          const reference = config.nativeGoalImage;
          const digest = reference && nativeGoalImageDigest(reference, config.execution.target);
          for (const route of goalRoutes(config)) {
            if (
              (reference && !digest) ||
              !goalRouteAccepted(
                config,
                route,
                digest || undefined,
                config.nativeGoalRunOnly && digest ? 'run-only' : 'recoverable',
              )
            )
              configurationError(
                reference
                  ? `Native Goal is not qualified for the selected provider account and model on image ${digest ?? '(invalid digest)'}`
                  : 'Native Goal lifecycle and usage have not been verified for the selected provider and backend',
                'GOAL_UNAVAILABLE',
                409,
              );
          }
        }
        const routes = [
          config.ai.main,
          ...config.ai.main.failover,
          ...(config.ai.reviewer.mode === 'independent'
            ? [config.ai.reviewer.route, ...config.ai.reviewer.route.failover]
            : []),
        ];
        const escalation = config.workflow.escalation;
        const consultationEnabled =
          escalation &&
          (escalation.askAi.enabled ||
            escalation.advisor.enabled ||
            !escalation.askHuman ||
            escalation.askHumanOnTimeout === 'ask_ai');
        if (config.ai.advisor?.mode === 'independent' || consultationEnabled) {
          const advisor = config.ai.advisor;
          const selection =
            advisor && advisor.mode !== 'follow-reviewer' ? advisor : config.ai.reviewer;
          const selected = selection.mode === 'independent' ? selection.route : config.ai.main;
          const advisorRoutes = [selected, ...selected.failover];
          for (const route of advisorRoutes)
            if (!['claude', 'codex'].includes(route.runtime))
              configurationError(
                'Advisor runtime has no isolated inference adapter',
                'ADVISOR_RUNTIME_UNAVAILABLE',
                409,
              );
          if (advisor?.mode === 'independent') routes.push(...advisorRoutes);
          await image(config.execution.target);
        }
        for (const route of routes) {
          if (config.agentAccounts[route.providerAccountId]?.providerId === 'copilot')
            configurationError(
              'Copilot requires a source-isolated authentication adapter',
              'PROVIDER_SOURCE_CREDENTIAL_UNSAFE',
              409,
            );
        }
        if (
          config.workflow.validationPhases.includes('review') ||
          config.workflow.advisoryBrowserQaEnabled
        )
          await image(config.execution.target);
      },
    },
  });
}
