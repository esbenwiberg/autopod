import { randomUUID } from 'node:crypto';
import { AutopodError, type Pod } from '@autopod/shared';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import { launchNativePreviewProcess } from './native-preview-process.js';
import type { ResourcePreviewCaptured } from './resource-contracts.js';
import {
  CONTAINER_APP_PORT,
  nativePreviewEmails,
  PREVIEW_AUTO_STOP_MS,
} from './resource-policy.js';
import { captureValidationMutationGuard } from './validation-recovery-policy.js';

const needsInspection = 'Inspect the previous sandbox preview port and process before retrying.';
type Session = {
  token: string;
  containerId: string;
  generation: number;
  digest: Pod['launchConfigDigest'];
  url?: string;
  exposed: boolean;
  uncertain?: boolean;
  published?: boolean;
  process?: Awaited<ReturnType<typeof launchNativePreviewProcess>>;
  timer?: ReturnType<typeof setTimeout>;
};

export function createResourcePreview({
  containerManagerFactory,
  logger,
  podRepo,
}: ResourcePreviewCaptured) {
  const sessions = new Map<string, Session>();
  const operations = new Map<string, Promise<unknown>>();
  // Start, stop and expiry on one pod serialize; a stale expiry cannot remove a new session.
  function serialized<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const next = (operations.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    operations.set(id, next);
    void next
      .finally(() => {
        if (operations.get(id) === next) operations.delete(id);
      })
      .catch(() => {});
    return next;
  }
  function current(s: Session, p: Pod) {
    return (
      s.containerId === p.containerId &&
      s.generation === p.lifecycleGeneration &&
      s.digest === p.launchConfigDigest
    );
  }
  async function cleanup(id: string, s: Session) {
    if (sessions.get(id) !== s) return;
    if (s.timer) clearTimeout(s.timer);
    s.published = false;
    if (podRepo.previewLeases && !podRepo.previewLeases.owns(id, s.token)) {
      // Exact deletion already retired this session. Drop only local handles,
      // never issue an unexpose or process cancellation against its replacement.
      sessions.delete(id);
      return;
    }
    const cm = containerManagerFactory.get('sandbox');
    // Never use a workspace pidfile, stop a container, or adopt an unowned listener.
    if (!current(s, podRepo.getOrThrow(id)))
      throw new AutopodError(
        'Sandbox preview ownership changed; inspect the old port and process.',
        'PREVIEW_OWNERSHIP_CHANGED',
        409,
      );
    if (s.exposed) {
      if (!cm.unexposePort) throw new Error('Cannot remove the native preview port');
      await cm.unexposePort(s.containerId, CONTAINER_APP_PORT);
      s.exposed = false;
    }
    if (s.process) {
      await s.process.kill();
      s.process = undefined;
    }
    if (s.uncertain)
      throw new AutopodError(
        'Native port exposure was not confirmed. Inspect the sandbox port before retrying.',
        'PREVIEW_EXPOSURE_UNCERTAIN',
        409,
      );
    podRepo.previewLeases?.release(id, s.token);
    sessions.delete(id);
    // pod.previewUrl belongs to validation/worker transport, not browser preview.
  }
  function stopSandboxPreviewProxy(id: string) {
    return serialized(id, async () => {
      const s = sessions.get(id);
      if (s) await cleanup(id, s);
    });
  }
  function sandboxPreviewStatus(pod: Pod) {
    const s = sessions.get(pod.id);
    const running = Boolean(s && current(s, pod) && s.published && s.process);
    const preparationError = podRepo.interactivePreparation?.previewBlock(pod);
    const reachable = Boolean(!preparationError && running && s?.process?.reachable());
    return {
      running,
      reachable,
      restartCount: 0,
      lastError:
        preparationError ??
        (s?.uncertain || (!s && podRepo.previewLeases?.held(pod.id)) ? needsInspection : null),
      previewUrl: reachable ? (s?.url ?? null) : null,
    };
  }
  function startSandboxPreview(pod: Pod, profile: PodExecutionSettings) {
    const assertCurrent = captureValidationMutationGuard(podRepo, pod);
    return serialized(pod.id, async () => {
      assertCurrent();
      const containerId = pod.containerId;
      const preparationError = podRepo.interactivePreparation?.previewBlock(pod);
      if (preparationError)
        throw new AutopodError(preparationError, 'PREVIEW_PREPARATION_FAILED', 409);
      const cm = containerManagerFactory.get('sandbox');
      const owner = pod.creatorEmail?.trim().toLowerCase();
      const emails = nativePreviewEmails().filter((email) => email.toLowerCase() === owner);
      if (
        !containerId ||
        !cm.exposePort ||
        !cm.unexposePort ||
        !emails.length ||
        !(process.env.ENTRA_TENANT_ID ?? process.env.AUTOPOD_TENANT_ID)
      )
        throw new AutopodError(
          'Configure the daemon Entra tenant and preview email allowlist for native sandbox preview.',
          'PREVIEW_AUTH_REQUIRED',
          409,
        );
      if (!profile.startCommand?.trim())
        throw new AutopodError('No app start command configured.', 'PREVIEW_NOT_CONFIGURED', 409);
      const prev = sessions.get(pod.id);
      if (prev) {
        if (prev.published && current(prev, pod) && prev.process?.reachable() && prev.url)
          return { previewUrl: prev.url };
        await cleanup(pod.id, prev);
      }
      if (!podRepo.previewLeases || podRepo.previewLeases.held(pod.id))
        throw new AutopodError(needsInspection, 'PREVIEW_OWNERSHIP_UNCERTAIN', 409);
      const state = await cm.getStatus(containerId);
      assertCurrent();
      if (state === 'stopped') await cm.start(containerId, { assertCurrent });
      else if (state !== 'running')
        throw new AutopodError('Sandbox is unavailable.', 'INVALID_STATE', 409);
      assertCurrent();
      // Do not publish a pre-existing worker/validation listener or confuse it with this app's health.
      const available = await cm.execInContainer(
        containerId,
        [
          'bash',
          '-c',
          `if (: </dev/tcp/127.0.0.1/${CONTAINER_APP_PORT}) 2>/dev/null; then exit 1; fi`,
        ],
        { assertCurrent, timeout: 5000 },
      );
      assertCurrent();
      if (available.exitCode !== 0)
        throw new AutopodError(
          'App port is already in use or could not be checked. The existing process was left running.',
          'PREVIEW_PORT_BUSY',
          409,
        );
      const s: Session = {
        token: randomUUID(),
        containerId,
        generation: pod.lifecycleGeneration,
        digest: pod.launchConfigDigest,
        exposed: false,
      };
      podRepo.previewLeases.reserve(pod.id, s.token, containerId, s.generation, CONTAINER_APP_PORT);
      sessions.set(pod.id, s);
      try {
        s.uncertain = true;
        const exposed = await cm.exposePort(containerId, CONTAINER_APP_PORT, {
          entraEmails: emails,
          assertCurrent,
        });
        s.exposed = true;
        s.uncertain = false;
        assertCurrent();
        const url = new URL(exposed.url ?? '');
        if (
          exposed.port !== CONTAINER_APP_PORT ||
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          url.port ||
          url.search ||
          url.hash ||
          url.pathname !== '/' ||
          !/^[a-z0-9.-]+$/.test(url.hostname)
        )
          throw new Error('Azure did not assign a secure app preview origin');
        s.url = url.origin;
        s.process = await launchNativePreviewProcess(
          cm,
          containerId,
          profile,
          url.hostname,
          assertCurrent,
        );
        await s.process.ready;
        assertCurrent();
        if (!s.process.reachable()) throw new Error('Preview stopped before publication');
        s.published = true;
        // Only the browser start/status API publishes this gated URL.
        s.timer = setTimeout(() => {
          void serialized(pod.id, () => cleanup(pod.id, s)).catch((err) =>
            logger.warn({ err, podId: pod.id }, 'Native preview cleanup requires inspection'),
          );
        }, PREVIEW_AUTO_STOP_MS);
        s.timer.unref();
        const retire = () => {
          void serialized(pod.id, () => cleanup(pod.id, s)).catch((err) =>
            logger.warn({ err, podId: pod.id }, 'Exited preview cleanup requires inspection'),
          );
        };
        void s.process.ended.then(retire, retire);
        return { previewUrl: s.url };
      } catch (error) {
        if (
          error instanceof AutopodError &&
          ['PREVIEW_PORT_EXISTS', 'PREVIEW_PORT_NOT_EXPOSED'].includes(error.code)
        )
          s.uncertain = false;
        await cleanup(pod.id, s).catch((err) =>
          logger.warn({ err, podId: pod.id }, 'Native preview cleanup requires inspection'),
        );
        throw error;
      }
    });
  }
  return { startSandboxPreview, sandboxPreviewStatus, stopSandboxPreviewProxy };
}
