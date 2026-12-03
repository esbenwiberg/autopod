import { AgentContinuationSupersededError } from './continuation-preflight.js';
import type { PodRepository } from './pod-repository.js';
import type { ContainerPrepared } from './provisioning-container.js';
import { buildRegistryFiles } from './registry-injector.js';
import { prepareLaunchRepository, RepositoryPreparationError } from './repository-preparation.js';

/** Before publishing the new container to attach, promotion, or browser preview. */
export async function prepareFreshInteractiveWorkspace(
  input: ContainerPrepared,
  repo: PodRepository,
) {
  const { launchConfig, containerId, containerManager, profile, pod, run, launchRegistry } = input;
  if (
    pod.executionTarget !== 'sandbox' ||
    pod.options.agentMode !== 'interactive' ||
    input.isRecovery ||
    input.isInfrastructureRecovery ||
    input.isRework ||
    !launchConfig?.repository?.setup.prepareCommand?.trim()
  )
    return null;
  const store = repo.interactivePreparation;
  if (!store) throw new Error('Workspace preparation store unavailable.');
  const assertCurrent = () => {
    const now = repo.getOrThrow(pod.id);
    if (
      now.lifecycleGeneration !== input.lifecycleGeneration ||
      now.status !== 'provisioning' ||
      now.launchConfigDigest !== launchConfig.digest ||
      now.executionTarget !== 'sandbox' ||
      now.options.agentMode !== 'interactive' ||
      (now.containerId && now.containerId !== containerId)
    )
      throw new AgentContinuationSupersededError();
    repo.deletionOwnership?.assertTaskAvailable(pod.id);
  };
  assertCurrent();
  if (!store.claim(pod.id, containerId)) throw new AgentContinuationSupersededError();
  run.emitStatus('Preparing workspace dependencies…');
  let failure: string | null = null;
  try {
    const files =
      launchRegistry?.files ??
      buildRegistryFiles(profile.privateRegistries, input.effectiveRegistryPat);
    for (const file of files) {
      assertCurrent();
      await containerManager.writeFile(containerId, file.path, file.content);
    }
    const evidence = await prepareLaunchRepository(
      launchConfig,
      containerManager,
      containerId,
      {
        ...profile.buildEnv,
        ...(launchRegistry?.nugetSecret
          ? { [launchRegistry.nugetSecret.envKey]: launchRegistry.nugetSecret.content }
          : {}),
      },
      {
        assertCurrent,
        sensitiveValues: [
          ...(launchRegistry?.redactionSecrets ?? []),
          ...(input.effectiveRegistryPat ? [input.effectiveRegistryPat] : []),
        ],
      },
    );
    if (evidence.status !== 'passed') throw new Error('Preparation did not return a pass.');
  } catch (error) {
    // A changed generation/custody is not an install failure; never publish its workspace.
    assertCurrent();
    // Only the repository preparation adapter's bounded, redacted diagnostic is suitable for Desktop.
    const reason =
      error instanceof RepositoryPreparationError
        ? error.message.slice(0, 600)
        : 'Setup could not be verified.';
    const outcome =
      error instanceof RepositoryPreparationError && error.terminationUnverified
        ? 'Workspace preparation may still be running; its exit could not be verified.'
        : 'Workspace preparation failed.';
    failure = `${outcome} ${reason} Inspect the workspace; Start Preview will not reinstall dependencies.`;
  }
  assertCurrent();
  store.finish(pod.id, containerId, failure);
  run.emitStatus(failure ?? 'Workspace dependencies prepared.');
  return assertCurrent;
}
