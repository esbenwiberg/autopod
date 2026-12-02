import { AgentContinuationSupersededError } from './continuation-preflight.js';
import { verifyIndependentGuest } from './independent-recovery-guest.js';
import { createProvisioningAgentMaterials } from './provisioning-agent-materials.js';
import { createProvisioningContainer } from './provisioning-container.js';
import type {
  ProvisioningCaptured,
  ProvisioningInput,
  ProvisioningLiveDependencies,
  ProvisioningResult,
} from './provisioning-ports.js';
import { createProvisioningSessionMaterials } from './provisioning-session-materials.js';
import { createProvisioningWorkspace } from './provisioning-workspace.js';
import { createProvisioningWorkspacePopulation } from './provisioning-workspace-population.js';

type Captured = Pick<
  ProvisioningCaptured,
  | 'qualifyCodingCandidate'
  | 'scheduleDockerNetworkCapacityRetry'
  | 'materializeSpecFiles'
  | 'captureDeployBaselineHashes'
  | 'podRepo'
  | 'profileStore'
  | 'providerAccountStore'
  | 'providerCatalog'
  | 'containerManagerFactory'
  | 'worktreeManager'
  | 'logger'
  | 'repoScanner'
  | 'executionCredentialsFor'
  | 'resolveGitCredential'
  | 'assertSandboxAgentStreamingExecSupported'
  | 'destroyPodNetwork'
  | 'stopSandboxPreviewProxy'
  | 'killSidecarsForPod'
  | 'closeProviderAttempt'
  | 'resolveEffectiveBoundProfile'
  | 'openProviderTargetAttempt'
  | 'persistRuntimeCredentialsForPod'
  | 'syncWorkspaceBack'
  | 'transition'
  | 'allocateHostPort'
  | 'CONTAINER_APP_PORT'
  | 'execFileAsync'
  | 'networkManager'
  | 'sidecarManager'
  | 'mcpBaseUrl'
  | 'injectionsForPod'
  | 'startHaproxyDenyReceiver'
  | 'hostnameFromUrl'
  | 'portFromUrl'
  | 'buildPrFixTask'
  | 'fixFeedbackRepo'
  | 'escalationRepo'
  | 'validationRepo'
  | 'progressEventRepo'
  | 'safetyEventsRepo'
  | 'rememberMaxCredentialLineage'
  | 'emitActivityStatus'
>;

export function createProvisioningWorkflow(deps: ProvisioningLiveDependencies, captured: Captured) {
  const {
    qualifyCodingCandidate,
    scheduleDockerNetworkCapacityRetry,
    materializeSpecFiles,
    captureDeployBaselineHashes,
    podRepo,
    profileStore,
    providerAccountStore,
    providerCatalog,
    containerManagerFactory,
    worktreeManager,
    logger,
    repoScanner,
    executionCredentialsFor,
    resolveGitCredential,
    assertSandboxAgentStreamingExecSupported,
    destroyPodNetwork,
    stopSandboxPreviewProxy,
    killSidecarsForPod,
    closeProviderAttempt,
    resolveEffectiveBoundProfile,
    openProviderTargetAttempt,
    persistRuntimeCredentialsForPod,
    syncWorkspaceBack,
    transition,
    allocateHostPort,
    CONTAINER_APP_PORT,
    execFileAsync,
    networkManager,
    sidecarManager,
    mcpBaseUrl,
    injectionsForPod,
    startHaproxyDenyReceiver,
    hostnameFromUrl,
    portFromUrl,
    buildPrFixTask,
    fixFeedbackRepo,
    escalationRepo,
    validationRepo,
    progressEventRepo,
    safetyEventsRepo,
    rememberMaxCredentialLineage,
    emitActivityStatus,
  } = captured;
  const workspace = createProvisioningWorkspace(deps, {
    materializeSpecFiles,
    captureDeployBaselineHashes,
    podRepo,
    profileStore,
    providerAccountStore,
    providerCatalog,
    containerManagerFactory,
    worktreeManager,
    logger,
    repoScanner,
    executionCredentialsFor,
    resolveGitCredential,
    assertSandboxAgentStreamingExecSupported,
    destroyPodNetwork,
    stopSandboxPreviewProxy,
    killSidecarsForPod,
    closeProviderAttempt,
    resolveEffectiveBoundProfile,
    openProviderTargetAttempt,
    persistRuntimeCredentialsForPod,
    syncWorkspaceBack,
    transition,
  });
  const container = createProvisioningContainer(deps, {
    scheduleDockerNetworkCapacityRetry,
    allocateHostPort,
    CONTAINER_APP_PORT,
    execFileAsync,
    podRepo,
    profileStore,
    containerManagerFactory,
    worktreeManager,
    networkManager,
    sidecarManager,
    mcpBaseUrl,
    logger,
    executionCredentialsFor,
    injectionsForPod,
    startHaproxyDenyReceiver,
    hostnameFromUrl,
    portFromUrl,
  });
  const population = createProvisioningWorkspacePopulation(deps, {
    buildPrFixTask,
    podRepo,
    fixFeedbackRepo,
    logger,
    transition,
  });
  const materials = createProvisioningSessionMaterials(deps, {
    podRepo,
    escalationRepo,
    mcpBaseUrl,
    logger,
    validationRepo,
    progressEventRepo,
    safetyEventsRepo,
    injectionsForPod,
  });
  const agent = createProvisioningAgentMaterials(deps, {
    podRepo,
    profileStore,
    providerAccountStore,
    providerCatalog,
    mcpBaseUrl,
    logger,
    safetyEventsRepo,
    injectionsForPod,
    rememberMaxCredentialLineage,
    emitActivityStatus,
  });
  async function preparePodExecution(input: ProvisioningInput): Promise<ProvisioningResult> {
    const assertCurrent = () => {
      const current = podRepo.getOrThrow(input.podId);
      if (current.lifecycleGeneration !== input.lifecycleGeneration || current.status !== 'running')
        throw new AgentContinuationSupersededError();
    };
    const workspaceResult = await workspace.prepareWorkspace(input);
    if (workspaceResult.kind === 'halted') return workspaceResult;
    const containerResult = await container.prepareContainer(workspaceResult);
    if (containerResult.kind === 'halted') return containerResult;
    const populationResult = await population.populateWorkspace(containerResult);
    if (podRepo.retainedCheckpoints?.latest(input.podId)?.savedHost) {
      assertCurrent();
      return {
        kind: 'ready',
        prepared: {
          ...populationResult,
          systemInstructions: '',
          secretEnv: {},
          mcpServers: [],
          providerResult: {
            env: {},
            containerFiles: [],
            secretFiles: [],
            requiresPostExecPersistence: false,
          },
        },
      };
    }
    const materialsResult = await materials.prepareSessionMaterials(populationResult);
    if (materialsResult.kind === 'halted') return materialsResult;
    assertCurrent();
    const prepared = await agent.prepareAgentMaterials(materialsResult);
    assertCurrent();
    // Normal repository preparation precedes actual-resource qualification; no
    // runtime has been selected or its lazy iterator pulled at this boundary.
    await qualifyCodingCandidate?.(prepared);
    assertCurrent();
    const independent = podRepo.independentRecoveryBinding?.(input.podId);
    if (independent) {
      await verifyIndependentGuest(
        prepared.containerManager,
        prepared.containerId,
        independent,
        containerResult.independentImage,
      );
      assertCurrent();
    }
    return { kind: 'ready', prepared };
  }
  return { preparePodExecution };
}
