import { AutopodError } from '@autopod/shared';
import type { ContainerManager, StreamingExecResult } from '../interfaces/container-manager.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import { CONTAINER_APP_PORT, PREVIEW_AUTO_STOP_MS } from './resource-policy.js';

// Probe in the same execution as the server: Azure need not admit a concurrent exec
// beside a live stream. Only the monitor writes stdout, never app logs or asset bodies.
const monitor = `set -eu
command -v curl >/dev/null && command -v timeout >/dev/null || exit 69
# Give only this app tree a new group so the EXIT trap never signals the worker.
set -m
timeout -k 3 "$5" sh -c "$1" </dev/null >/dev/null 2>&1 &
app=$!
set +m
trap 'kill -TERM -- "-$app" 2>/dev/null || true' EXIT
trap 'exit 1' INT TERM HUP
while kill -0 "$app" 2>/dev/null; do
  code=$(curl --disable --noproxy '*' -s -o /dev/null -w '%{http_code}' --max-time 2 -H "Host: $2" -- "$3" || true)
  case "$code" in 2??) echo ready ;; *) echo waiting ;; esac
  sleep "$4"
done
wait "$app"`;

export async function launchNativePreviewProcess(
  cm: Pick<ContainerManager, 'execStreaming'>,
  containerId: string,
  profile: PodExecutionSettings,
  host: string,
  assertCurrent: () => void,
  port = CONTAINER_APP_PORT,
) {
  if (!profile.startCommand?.trim())
    throw new AutopodError('Configure an app start command.', 'PREVIEW_NOT_CONFIGURED', 409);
  const path = profile.healthPath || '/';
  if (!path.startsWith('/') || path.startsWith('//') || /[\s\\#]/.test(path))
    throw new AutopodError(
      'Configure a local preview health path.',
      'PREVIEW_INVALID_HEALTH_PATH',
      409,
    );
  const stream: StreamingExecResult = await cm.execStreaming(
    containerId,
    [
      'bash',
      '-c',
      monitor,
      'preview',
      profile.startCommand,
      host,
      `http://127.0.0.1:${port}${path}`,
      '2',
      String(PREVIEW_AUTO_STOP_MS / 1000),
    ],
    {
      cwd: profile.buildWorkDir ? `/workspace/${profile.buildWorkDir}` : '/workspace',
      env: { ...profile.buildEnv, __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: host },
      assertCurrent,
    },
  );
  let lastReady = 0;
  let ended = false;
  let partial = '';
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const ready = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const timer = setTimeout(
    () =>
      reject(
        new AutopodError(
          'App did not become ready. Check the frozen prepare/start commands and health path.',
          'PREVIEW_NOT_READY',
          409,
        ),
      ),
    Math.max(1, Math.min(profile.healthTimeout ?? 30, 120)) * 1000,
  );
  void ready.finally(() => clearTimeout(timer)).catch(() => {});
  stream.stderr.resume();
  stream.stdout.on('data', (chunk) => {
    const lines = (partial + String(chunk)).split('\n');
    partial = (lines.pop() ?? '').slice(-16);
    for (const line of lines) {
      lastReady = line === 'ready' ? Date.now() : 0;
      if (lastReady) resolve();
    }
  });
  const onExit = () => {
    ended = true;
    reject(
      new AutopodError(
        'Preview exited before readiness. Check the repository prepare command, start command, and image tools.',
        'PREVIEW_PROCESS_EXITED',
        409,
      ),
    );
  };
  void stream.exitCode.then(onExit, onExit);
  return {
    ready,
    reachable: () => !ended && lastReady > 0 && Date.now() - lastReady < 10000,
    kill: () => stream.kill(),
    ended: stream.exitCode,
  };
}
