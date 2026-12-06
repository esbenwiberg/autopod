import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type Dockerode from 'dockerode';
import {
  assertDeliveryCleanupResourceAvailable,
  createDeliveryCleanupHolds,
} from '../pods/delivery-cleanup-holds.js';
import { block } from '../pods/retained-cleanup-proof.js';
import { overlaps, type Target } from '../pods/retained-cleanup-repository.js';
import { retainedPathIdentity } from '../pods/retained-path-identity.js';
import { ALLOCATION_LABEL } from './docker-allocation-evidence.js';
import { boundedDockerCall } from './docker-bounds.js';

type DockerTarget = Extract<Target, { kind: 'docker_container' | 'docker_bridge' }>;
const dockerTarget = (t: Target): t is DockerTarget =>
  t.kind === 'docker_container' || t.kind === 'docker_bridge';
const observe = <T>(call: Promise<T>) =>
  boundedDockerCall(call, { label: 'retained cleanup exact observation', timeoutMs: 5000 });
async function inspect<T>(call: Promise<T>, exactContainerId?: string): Promise<T | null> {
  try {
    return await observe(call);
  } catch (error) {
    const response = error as { statusCode?: number; json?: { message?: string } } | null;
    if (response?.statusCode === 404) {
      if (exactContainerId && response.json?.message !== `No such container: ${exactContainerId}`)
        block('OBSERVATION_UNAVAILABLE', 'Docker exact absence is unverified.', exactContainerId);
      return null;
    }
    throw error;
  }
}
export function createRetainedCleanupDocker(
  docker: Dockerode,
  requireLocalSocket = false,
  db?: Database.Database,
) {
  async function endpoint(guard: () => void) {
    if (!requireLocalSocket) return null;
    const modem = docker.modem as {
      host?: string;
      getSocketPath?: () => Promise<string>;
      pathPrefix?: string;
    };
    if (process.platform !== 'linux' || modem.host || modem.pathPrefix || !modem.getSocketPath)
      block('UNSUPPORTED_TOPOLOGY', 'A Linux host and its local Docker Unix socket are required.');
    try {
      const socket = await modem.getSocketPath!();
      if (!path.isAbsolute(socket)) throw new Error('not a local socket');
      const canonical = await realpath(socket);
      const st = await lstat(canonical, { bigint: true });
      guard();
      if (!st.isSocket() || !st.ino || !st.birthtimeNs)
        throw new Error('socket identity unavailable');
      return JSON.stringify([canonical, String(st.dev), String(st.ino), String(st.birthtimeNs)]);
    } catch {
      guard();
      block(
        'OBSERVATION_UNAVAILABLE',
        'The local Docker socket identity could not be established.',
      );
    }
  }
  async function engine(expected: string, guard: () => void) {
    const before = await endpoint(guard);
    guard();
    const info = (await observe(docker.info())) as { ID?: unknown };
    guard();
    if (info.ID !== expected)
      block('IDENTITY_CHANGED', 'The Docker Engine ID differs from the producer identity.');
    if ((await endpoint(guard)) !== before)
      block('IDENTITY_CHANGED', 'The local Docker socket changed during Engine observation.');
    guard();
    return before;
  }
  async function proof(
    targets: Target[],
    guard: () => void,
    allowRunning = false,
  ): Promise<Set<string>> {
    const selected = targets.filter(dockerTarget);
    const ns = selected[0]!.namespace;
    const socket = await engine(ns, guard);
    const containers = selected.filter((t) => t.kind === 'docker_container');
    const bridges = selected.filter((t) => t.kind === 'docker_bridge');
    const host = targets.filter((t) => !dockerTarget(t)).map((t) => t.id);
    const nativeAbsent = new Set<string>();
    const present = new Map<string, Set<string>>();
    const bridgeRefs = (ref: string | undefined) =>
      !!ref && bridges.some((b) => b.id === ref || b.name === ref);
    const checkedEndpoints: { id: string; endpoints: string[] }[] = [];
    const liveList = await observe(docker.listContainers({ all: true }));
    guard();
    for (const listed of liveList) {
      if (!/^[a-f0-9]{64}$/.test(listed.Id))
        block('OBSERVATION_UNAVAILABLE', 'Docker returned an incomplete container ID.');
      if (containers.some((t) => t.id === listed.Id)) continue;
      if ((listed.Names ?? []).some((n) => containers.some((t) => n === '/' + t.name)))
        block(
          'IDENTITY_CHANGED',
          'A foreign container occupies an original allocation name.',
          listed.Id,
        );
      const foreign = await inspect(docker.getContainer(listed.Id).inspect());
      guard();
      if (
        !foreign ||
        foreign.Id !== listed.Id ||
        !foreign.NetworkSettings?.Networks ||
        !foreign.HostConfig ||
        !foreign.Mounts
      )
        block(
          'OBSERVATION_UNAVAILABLE',
          'Docker did not return complete mount/network closure for a container.',
          listed.Id,
        );
      const foreignLabels = foreign.Config?.Labels ?? {};
      if (
        containers.some(
          (t) =>
            (!t.observedPodId && t.attemptId === foreignLabels[ALLOCATION_LABEL]) ||
            (t.observedPodId && foreign.Config?.Env?.includes('POD_ID=' + t.observedPodId)) ||
            (foreignLabels['com.autopod.pod-id'] &&
              t.name === 'autopod-' + foreignLabels['com.autopod.pod-id']),
        )
      )
        block(
          'FOREIGN_ATTACHMENT',
          'A container outside inventory claims this pod or an allocation attempt.',
          listed.Id,
        );
      const shared = [
        foreign.HostConfig.NetworkMode,
        foreign.HostConfig.IpcMode,
        foreign.HostConfig.PidMode,
        ...(foreign.HostConfig.VolumesFrom ?? []).map(
          (v: string) => 'container:' + v.split(':')[0],
        ),
      ];
      for (const mode of shared) {
        if (!mode?.startsWith('container:')) continue;
        const ref = mode.slice('container:'.length).replace(/^\//, '');
        if (!ref || containers.some((t) => t.id.startsWith(ref) || t.name === ref))
          block(
            'FOREIGN_ATTACHMENT',
            'A foreign container shares an owned execution namespace.',
            listed.Id,
          );
      }
      if (
        bridgeRefs(foreign.HostConfig.NetworkMode) ||
        Object.entries(foreign.NetworkSettings.Networks).some(([name, n]) =>
          bridges.some((b) => n.NetworkID === b.id || name === b.name),
        )
      )
        block('FOREIGN_ATTACHMENT', 'A foreign container references an owned bridge.', listed.Id);
      if (
        foreign.Mounts.some(
          (m) =>
            m.Source &&
            path.isAbsolute(m.Source) &&
            [path.resolve(m.Source), retainedPathIdentity(m.Source)].some((source) =>
              host.some((p) => overlaps(p, source)),
            ),
        )
      )
        block('FOREIGN_ATTACHMENT', 'A foreign container mounts a selected host path.', listed.Id);
    }
    const nets = await observe(docker.listNetworks());
    guard();
    if (
      nets.some(
        (n) => bridges.some((b) => b.name === n.Name) && !bridges.some((b) => b.id === n.Id),
      )
    )
      block('IDENTITY_CHANGED', 'A foreign bridge occupies an original allocation name.');
    for (const t of selected) {
      guard();
      if (t.kind === 'docker_container') {
        const live = await inspect(docker.getContainer(t.id).inspect());
        guard();
        if (!live) {
          if (liveList.some((c) => c.Id === t.id))
            block(
              'OBSERVATION_UNAVAILABLE',
              'Container inventory changed during observation.',
              t.id,
            );
          nativeAbsent.add(t.id);
          continue;
        }
        if (
          live.Id !== t.id ||
          live.Name !== '/' + t.name ||
          (t.observedPodId
            ? !live.Config?.Env?.includes('POD_ID=' + t.observedPodId) ||
              (live.Config.Labels?.['com.autopod.pod-id'] !== undefined &&
                live.Config.Labels['com.autopod.pod-id'] !== t.observedPodId)
            : live.Config?.Labels?.[ALLOCATION_LABEL] !== t.attemptId) ||
          !live.NetworkSettings?.Networks ||
          !live.Mounts ||
          !live.HostConfig
        )
          block(
            'IDENTITY_CHANGED',
            'Container identity or topology does not match its exact producer record.',
            t.id,
          );
        const st = live.State;
        if (
          !allowRunning &&
          (!st ||
            st.Running !== false ||
            st.Paused !== false ||
            st.Restarting !== false ||
            !['exited', 'created'].includes(st.Status))
        )
          block(
            'EXECUTION_NOT_STOPPED',
            'An exact guest execution is not proven stopped; cleanup never stops it.',
            t.id,
          );
        const hc = live.HostConfig;
        if (
          hc.Privileged ||
          hc.PidMode === 'host' ||
          hc.PidMode?.startsWith('container:') ||
          hc.IpcMode === 'host' ||
          hc.IpcMode?.startsWith('container:') ||
          !bridges.some(
            (b) => b.id === t.bridgeId && (b.name === hc.NetworkMode || b.id === hc.NetworkMode),
          ) ||
          (hc.VolumesFrom?.length ?? 0) ||
          !['no', '', undefined].includes(hc.RestartPolicy?.Name)
        )
          block(
            'UNSUPPORTED_TOPOLOGY',
            'Container uses unsupported namespace, restart or mount sharing.',
            t.id,
          );
        const checkout = targets.find((q) => q.kind === 'host_worktree' && q.id === t.sourceMount);
        if (checkout?.kind !== 'host_worktree')
          block('IDENTITY_CHANGED', 'No exact checkout covers the source mount.', t.id);
        const common = checkout.git.commonStore.path;
        if (
          t.observedPodId &&
          ((hc.CapAdd?.length ?? 0) > 0 ||
            (hc.Devices?.length ?? 0) > 0 ||
            live.Mounts.some(
              (m) =>
                m.Type !== 'bind' ||
                ![
                  '/mnt/worktree',
                  common,
                  '/autopod/spec',
                  '/autopod/inputs',
                  '/home/autopod/.claude/projects',
                  '/home/autopod/.codex/sessions',
                ].includes(m.Destination),
            ))
        )
          block(
            'UNSUPPORTED_TOPOLOGY',
            'Independent legacy ownership does not cover additional capabilities, devices or mount destinations.',
            t.id,
          );
        const source = live.Mounts.filter((m) => m.Destination === '/mnt/worktree');
        const git = live.Mounts.filter((m) => m.Destination === common);
        if (
          source.length !== 1 ||
          source[0]?.Type !== 'bind' ||
          source[0].Source !== t.sourceMount ||
          git.length !== 1 ||
          git[0]?.Type !== 'bind' ||
          git[0].Source !== common ||
          live.Mounts.some(
            (m) =>
              m !== source[0] &&
              m !== git[0] &&
              (overlaps(m.Destination, '/mnt/worktree') ||
                overlaps(m.Destination, common) ||
                (m.Source &&
                  path.isAbsolute(m.Source) &&
                  host.some(
                    (p) =>
                      overlaps(p, path.resolve(m.Source)) ||
                      overlaps(p, retainedPathIdentity(m.Source)),
                  ))),
          )
        )
          block(
            'IDENTITY_CHANGED',
            'The exact checkout or common-store mount topology changed.',
            t.id,
          );
        for (const [name, endpoint] of Object.entries(live.NetworkSettings.Networks)) {
          if (
            !bridges.some((b) => b.id === endpoint.NetworkID && b.name === name) ||
            (endpoint.NetworkID !== t.bridgeId &&
              name !== bridges.find((b) => b.id === t.bridgeId)?.name)
          )
            block(
              'FOREIGN_ATTACHMENT',
              'Owned execution refers to an unrecorded or unrelated bridge.',
              t.id,
            );
        }
        present.set(
          t.id,
          new Set(Object.values(live.NetworkSettings.Networks).map((n) => n.NetworkID)),
        );
      } else {
        const live = await inspect(docker.getNetwork(t.id).inspect());
        guard();
        if (!live) {
          if (nets.some((n) => n.Id === t.id))
            block('OBSERVATION_UNAVAILABLE', 'Bridge inventory changed during observation.', t.id);
          nativeAbsent.add(t.id);
          continue;
        }
        if (
          live.Id !== t.id ||
          live.Name !== t.name ||
          live.Scope !== 'local' ||
          live.Driver !== 'bridge' ||
          (t.observedPodId
            ? live.Labels?.['com.autopod.pod-id'] !== t.observedPodId ||
              live.Labels?.['com.autopod.pod-network'] !== 'true'
            : live.Labels?.[ALLOCATION_LABEL] !== t.attemptId) ||
          live.Ingress
        )
          block(
            'IDENTITY_CHANGED',
            'Bridge identity or topology does not match its exact producer record.',
            t.id,
          );
        checkedEndpoints.push({ id: t.id, endpoints: Object.keys(live.Containers ?? {}) });
      }
    }
    for (const bridge of checkedEndpoints)
      if (bridge.endpoints.some((id) => !present.get(id)?.has(bridge.id)))
        block(
          'FOREIGN_ATTACHMENT',
          'An owned bridge has a foreign or uncertain attached endpoint.',
          bridge.id,
        );
    if ((await engine(ns, guard)) !== socket)
      block('IDENTITY_CHANGED', 'Docker socket changed during resource inspection.');
    return nativeAbsent;
  }
  async function remove(t: DockerTarget, guard: () => void, dispatch: () => boolean) {
    await engine(t.namespace, guard);
    guard();
    if (db) {
      if (t.kind === 'docker_container') assertDeliveryCleanupResourceAvailable(db, t.id, 'local');
      else createDeliveryCleanupHolds(db).assertPodAvailable(t.name.replace(/^autopod-/, ''));
    }
    if (!dispatch()) return;
    await boundedDockerCall(
      t.kind === 'docker_container'
        ? docker.getContainer(t.id).remove({ force: false, v: false })
        : docker.getNetwork(t.id).remove(),
      { label: 'retained cleanup exact removal', timeoutMs: 10_000 },
    );
  }
  async function discover(podId: string, id: string, sourceMount: string, guard: () => void) {
    if (!/^[a-f0-9]{64}$/.test(id))
      block('UNSUPPORTED_HISTORY', 'A full recorded main container ID is required.');
    const socket = await endpoint(guard);
    const info = (await observe(docker.info())) as { ID?: string };
    guard();
    if (!info.ID || (await endpoint(guard)) !== socket)
      block('OBSERVATION_UNAVAILABLE', 'Local Engine identity is unavailable.');
    const live = await inspect(docker.getContainer(id).inspect());
    guard();
    if (!live || live.Id !== id || !live.Name || !live.Config?.Env?.includes('POD_ID=' + podId))
      block(
        'UNSUPPORTED_HISTORY',
        'The exact present container lacks corroborating managed pod identity. An absent legacy container cannot be adopted.',
      );
    const networks = Object.entries(live.NetworkSettings?.Networks ?? {});
    if (networks.length !== 1 || !/^[a-f0-9]{64}$/.test(networks[0]![1].NetworkID))
      block('UNSUPPORTED_TOPOLOGY', 'One exact owned local bridge is required.');
    const [name, network] = networks[0]!;
    return [
      {
        kind: 'docker_container',
        role: 'guest_execution',
        id,
        namespace: info.ID,
        name: live.Name.slice(1),
        attemptId: '',
        bridgeId: network.NetworkID,
        sourceMount,
        observedPodId: podId,
      },
      {
        kind: 'docker_bridge',
        role: 'owned_bridge',
        id: network.NetworkID,
        namespace: info.ID,
        name,
        attemptId: '',
        observedPodId: podId,
      },
    ] satisfies Target[];
  }
  async function stopped(targets: Target[], guard: () => void, containerId?: string) {
    await proof(targets, guard, true);
    const t = targets.find(
      (t) => t.kind === 'docker_container' && (!containerId || t.id === containerId),
    )!;
    const live = await inspect(docker.getContainer(t.id).inspect());
    guard();
    return (
      !live ||
      (live.State?.Running === false &&
        live.State.Paused === false &&
        live.State.Restarting === false &&
        ['exited', 'created'].includes(live.State.Status))
    );
  }
  async function stop(targets: Target[], guard: () => void, containerId?: string) {
    await proof(targets, guard, true);
    const t = targets.find(
      (t) => t.kind === 'docker_container' && (!containerId || t.id === containerId),
    )!;
    await engine(t.namespace, guard);
    guard();
    if (db) assertDeliveryCleanupResourceAvailable(db, t.id, 'local');
    await boundedDockerCall(docker.getContainer(t.id).stop({ t: 10 }), {
      label: 'validation-held exact stop',
      timeoutMs: 15_000,
    });
  }
  function assertOwnedStopTarget(
    live: Dockerode.ContainerInspectInfo | null,
    id: string,
    podId: string,
  ) {
    if (
      !live ||
      live.Id !== id ||
      !live.Name ||
      !live.Config?.Env?.includes('POD_ID=' + podId) ||
      (live.Config.Labels?.['com.autopod.pod-id'] !== undefined &&
        live.Config.Labels['com.autopod.pod-id'] !== podId) ||
      !live.HostConfig ||
      !live.State
    )
      block(
        'IDENTITY_CHANGED',
        'The exact present execution lacks positive managed pod ownership.',
      );
    const config = live!.HostConfig;
    if (
      config.Privileged ||
      config.PidMode === 'host' ||
      config.IpcMode === 'host' ||
      config.PidMode?.startsWith('container:') ||
      config.IpcMode?.startsWith('container:') ||
      config.NetworkMode?.startsWith('container:') ||
      (config.VolumesFrom?.length ?? 0) ||
      !['no', '', undefined].includes(config.RestartPolicy?.Name)
    )
      block('UNSUPPORTED_TOPOLOGY', 'Execution uses shared namespaces or automatic restart.');
    return live!;
  }
  const isStopped = (live: Dockerode.ContainerInspectInfo) =>
    live.State.Running === false &&
    live.State.Paused === false &&
    live.State.Restarting === false &&
    ['created', 'exited'].includes(live.State.Status);

  /** Stop-only custody does not require Git/file deletion eligibility. */
  async function stopOwned(
    podId: string,
    id: string,
    guard: () => void,
    admit: (target: {
      kind: 'docker_container';
      id: string;
      namespace: string;
      name: string;
    }) => boolean,
    expectedNamespace?: string,
  ) {
    if (!/^[a-f0-9]{64}$/.test(id))
      block('IDENTITY_CHANGED', 'A full recorded Docker ID is required.');
    const socket = await endpoint(guard);
    const info = (await observe(docker.info())) as { ID?: string };
    guard();
    if (!info.ID || (await endpoint(guard)) !== socket)
      block('OBSERVATION_UNAVAILABLE', 'Local Docker Engine identity is unavailable.');
    const namespace = info.ID!;
    if (expectedNamespace && namespace !== expectedNamespace)
      block('IDENTITY_CHANGED', 'The recorded stop target belongs to another Docker Engine.');
    if (expectedNamespace) {
      const prior = await inspect(docker.getContainer(id).inspect());
      guard();
      if (!prior) {
        await engine(namespace, guard);
        return {
          kind: 'docker_container' as const,
          id,
          namespace,
          name: '',
          stopped: true,
          absent: true,
        };
      }
    }
    async function owned() {
      await engine(namespace, guard);
      const live = await inspect(docker.getContainer(id).inspect());
      guard();
      return assertOwnedStopTarget(live, id, podId);
    }
    const before = await owned();
    const others = await observe(docker.listContainers({ all: true }));
    guard();
    for (const other of others) {
      if (other.Id === id) continue;
      const live = await inspect(docker.getContainer(other.Id).inspect());
      guard();
      if (!live || live.Id !== other.Id || !live.HostConfig)
        block('OBSERVATION_UNAVAILABLE', 'Foreign namespace closure is unavailable.');
      for (const mode of [
        live!.HostConfig.NetworkMode,
        live!.HostConfig.PidMode,
        live!.HostConfig.IpcMode,
        ...(live!.HostConfig.VolumesFrom ?? []).map((v: string) => 'container:' + v.split(':')[0]),
      ]) {
        if (!mode?.startsWith('container:')) continue;
        const ref = mode.slice(10).replace(/^\//, '');
        if (!ref || id.startsWith(ref) || before.Name === '/' + ref)
          block('FOREIGN_ATTACHMENT', 'Another execution shares the selected namespace.');
      }
    }
    const target = { kind: 'docker_container' as const, id, namespace, name: before.Name.slice(1) };
    const current = await owned();
    if (!isStopped(current)) {
      guard();
      if (db) assertDeliveryCleanupResourceAvailable(db, id, 'local');
      if (!admit(target)) return { ...target, stopped: false };
      try {
        await boundedDockerCall(docker.getContainer(id).stop({ t: 10 }), {
          label: 'operator exact stop',
          timeoutMs: 15_000,
        });
      } catch {
        /* Observe independently after a lost reply; no replay. */
      }
    }
    const after = await owned();
    return { ...target, stopped: isStopped(after) };
  }
  async function observeOwnedStops(
    podId: string,
    ids: string[],
    namespace: string,
    guard: () => void,
  ): Promise<void> {
    const socket = await engine(namespace, guard);
    const count = async () => {
      const info = await observe(docker.info());
      guard();
      if (info.ID !== namespace || !Number.isInteger(info.Containers) || info.Containers > 128)
        block('OBSERVATION_UNAVAILABLE', 'Complete scoped Docker inventory is unavailable.');
      return info.Containers;
    };
    const inventory = async () => {
      const expected = await count();
      const entries = await observe(docker.listContainers({ all: true }));
      guard();
      const byId = new Map(entries.map(({ Id, State }) => [Id, State]));
      if (
        entries.length !== expected ||
        byId.size !== entries.length ||
        entries.some(({ Id }) => !/^[a-f0-9]{64}$/.test(Id))
      )
        block('OBSERVATION_UNAVAILABLE', 'Complete Docker inventory disagrees with Engine info.');
      return byId;
    };
    const listed = await inventory();
    const names = new Set<string>();
    for (const id of ids) {
      const live = await inspect(docker.getContainer(id).inspect(), id);
      guard();
      if (Boolean(live) !== listed.has(id))
        block('OBSERVATION_UNAVAILABLE', 'Docker exact stop or absence conflicts with inventory.');
      if (!live) continue;
      const owned = assertOwnedStopTarget(live, id, podId);
      const owners = owned.Config.Env.filter((entry) => entry.startsWith('POD_ID='));
      if (
        owners.length !== 1 ||
        owned.State.Status !== listed.get(id) ||
        !isStopped(owned) ||
        owned.State.Pid !== 0 ||
        owned.State.Dead !== false ||
        owned.HostConfig.NetworkMode === 'host'
      )
        block('OBSERVATION_UNAVAILABLE', 'Docker exact stop is unverified.');
      names.add(owned.Name.replace(/^\//, ''));
    }
    for (const id of listed.keys()) {
      if (ids.includes(id)) continue;
      const other = await inspect(docker.getContainer(id).inspect());
      guard();
      if (
        !other ||
        other.Id !== id ||
        !other.Config ||
        !other.HostConfig ||
        other.Config.Env?.includes('POD_ID=' + podId) ||
        other.Config.Labels?.['com.autopod.pod-id'] === podId
      )
        block('FOREIGN_ATTACHMENT', 'Docker inventory contains an unbound or unverified guest.');
      for (const mode of [
        other!.HostConfig.NetworkMode,
        other!.HostConfig.PidMode,
        other!.HostConfig.IpcMode,
        ...(other!.HostConfig.VolumesFrom ?? []).map(
          (value: string) => 'container:' + value.split(':')[0],
        ),
      ]) {
        if (!mode?.startsWith('container:')) continue;
        const ref = mode.slice(10).replace(/^\//, '');
        if (
          !ref ||
          names.has(ref) ||
          ids.some((cid) => cid.startsWith(ref)) ||
          (names.size !== ids.length && !/^[a-f0-9]{64}$/.test(ref))
        )
          block('FOREIGN_ATTACHMENT', 'Another guest shares a selected Docker resource.');
      }
    }
    const after = await inventory();
    if (
      after.size !== listed.size ||
      [...after].some(([id, state]) => listed.get(id) !== state) ||
      (await engine(namespace, guard)) !== socket
    )
      block('OBSERVATION_UNAVAILABLE', 'Docker scope or inventory changed during observation.');
  }
  return { proof, remove, discover, stopped, stop, stopOwned, observeOwnedStops };
}
export type RetainedCleanupDocker = ReturnType<typeof createRetainedCleanupDocker>;
