import {
  AutopodError,
  type InjectedMcpServer,
  type NetworkPolicy,
  type NetworkPolicyMode,
  type PrivateRegistry,
  type RetainedNetworkCandidate,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import type Dockerode from 'dockerode';
import type { Logger } from 'pino';
import {
  assertDeliveryCleanupResourceAvailable,
  createDeliveryCleanupHolds,
} from '../pods/delivery-cleanup-holds.js';
import {
  type AllocationScope,
  createRetainedAllocationInventory,
  isDockerNativeId,
} from '../pods/retained-allocation-inventory.js';
import {
  assertCheckpointResourceNotRetained,
  checkpointError,
  retainedCheckpointNetworkIdentities,
} from '../pods/retained-checkpoint-repository.js';
import { assertRetainedCleanupBridgeAvailable } from '../pods/retained-cleanup-repository.js';
import { ALLOCATION_LABEL, observeDockerEngine } from './docker-allocation-evidence.js';
import {
  boundedDockerCall,
  DOCKER_CALL_TIMEOUTS,
  DockerCallTimeoutError,
} from './docker-bounds.js';
import { isExpectedDockerError } from './docker-helpers.js';
import {
  DOCKER_SUBNET_EXHAUSTED,
  HOST_NETWORK_CAPACITY,
  NETWORK_CAPACITY_DOCS,
} from './docker-network-capacity.js';
import { generateHaproxyConfig, HAPROXY_LISTEN_PORT } from './haproxy-config.js';
import { inspectPodNetworkPrune, podNetworkPruneOwner } from './pod-network-prune.js';
import { planRetainedNetworkReleases, releaseRetainedNetwork } from './retained-network-release.js';

// Defense-in-depth: only allow hostnames/IPs that are safe to interpolate into shell scripts.
// Blocks shell metacharacters even if an unsafe value somehow bypassed schema validation.
const SAFE_HOST_REGEX =
  /^(\*\.)?[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$|^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * Per-pod Docker network naming. Each pod gets its own bridge
 * (`autopod-<podId>`) with inter-container communication enabled — that way
 * a pod and its sidecars (e.g. Dagger engine) can talk to each other without
 * flipping the shared bridge's ICC flag and opening pod-to-pod visibility.
 * Cross-pod isolation is preserved because different pods are on different
 * bridges entirely, so their L2 domains never intersect.
 */
export function networkNameForPod(podId: string): string {
  return `autopod-${podId}`;
}

function isSubnetExhausted(err: unknown): boolean {
  return ((err as { message?: string })?.message ?? '').includes(DOCKER_SUBNET_EXHAUSTED);
}

export interface SubnetPruneOutcome {
  totalPodNetworks: number;
  candidates: number;
  removed: number;
  retained: number;
  attached: number;
  failed: number;
  /** Allocating/live or unverified owners protected from automatic GC. */
  owned?: number;
  /** Superseded retained bridges released under pressure (oldest first). */
  released?: number;
}

// Only the create boundary can certify no outstanding create. A capacity error
// from another path, even with the same code/status, is not that proof.
const refusedBridge = new WeakMap<AutopodError, string>();
export function isDefinitiveBridgeRefusal(error: unknown, runId: string): boolean {
  return error instanceof AutopodError && refusedBridge.get(error) === networkNameForPod(runId);
}

/** Distinct, actionable failure once pruning could not free a bridge subnet. */
export function hostNetworkCapacityError(outcome: SubnetPruneOutcome): AutopodError {
  return new AutopodError(
    `Host network capacity exhausted: Docker has no free address-pool subnet for a new pod ` +
      `network. ${outcome.totalPodNetworks} autopod networks exist; ${outcome.retained} are held ` +
      `by retained checkpoints, ${outcome.owned ?? 0} have live or unverified owners, ` +
      `${outcome.attached} are attached to containers, ` +
      `${outcome.removed} unattached were pruned, ${outcome.released ?? 0} superseded retained ` +
      `bridges were released and ${outcome.failed} could not be inspected or removed. Current ` +
      `retained, finalized and recovery-fork bridges are never released automatically. To free ` +
      `capacity, kill failed pods you no longer need or enlarge Docker default-address-pools on the host ` +
      `(${NETWORK_CAPACITY_DOCS}). Check pressure with \`ap health\`.`,
    HOST_NETWORK_CAPACITY,
    503,
  );
}

export const DEFAULT_ALLOWED_HOSTS = [
  'api.anthropic.com',
  'api.openai.com',
  // Codex CLI with ChatGPT/Pro auth talks to chatgpt.com plus supporting subdomains.
  'chatgpt.com',
  '*.chatgpt.com',
  // ChatGPT subscription auth refreshes Codex OAuth tokens here.
  'auth.openai.com',
  'files.openai.com',
  'registry.npmjs.org',
  'pypi.org',
  // NuGet (.NET package registry + CDN)
  'api.nuget.org',
  'globalcdn.nuget.org',
  'nupkg.nuget.org',
  // Azure CDN wildcards — HAProxy SNI suffix match covers any subdomain
  '*.blob.core.windows.net',
  '*.vo.msecnd.net',
  // NOTE: github.com, objects.githubusercontent.com, and raw.githubusercontent.com are
  // intentionally excluded. Pods commit locally and don't push; npm uses registry.npmjs.org.
  // Including github.com lets agents bypass ACP action tools via WebFetch/curl to GitHub
  // web pages. Profiles that need GitHub for "github:org/repo" npm deps can add it explicitly.
  // Azure DevOps package feeds (npm / NuGet)
  'pkgs.dev.azure.com',
  // Required for MAX/PRO OAuth token refresh (Claude Code refreshes internally)
  'platform.claude.com',
  // Required by Claude Code/MAX for hosted MCP proxy negotiation.
  'mcp-proxy.anthropic.com',
  // Required for GitHub Copilot CLI (token exchange + inference)
  'api.enterprise.githubcopilot.com',
  'copilot-proxy.githubusercontent.com',
  'githubcopilot.com',
];

export function computeNetworkPolicyAllowlist(
  policy: NetworkPolicy,
  mcpServers: InjectedMcpServer[],
  daemonGatewayHost: string,
  registries: PrivateRegistry[] = [],
  extraAllowedHosts: string[] = [],
  includeDaemonGateway = true,
): string[] {
  const hosts = new Set<string>();

  // Start with defaults (unless explicitly replaced)
  if (!policy.replaceDefaults) {
    for (const h of DEFAULT_ALLOWED_HOSTS) {
      hosts.add(h);
    }
  }

  // Add profile-specified hosts (wildcards preserved)
  for (const h of policy.allowedHosts) {
    hosts.add(h);
  }

  // Add daemon gateway so the container can reach the daemon's MCP endpoint
  if (includeDaemonGateway) {
    hosts.add(daemonGatewayHost);
    // Also add host.docker.internal as a common alternative
    hosts.add('host.docker.internal');
  }

  // Add caller-supplied control-plane hostnames. Docker pods can reach the
  // daemon by bridge IP, but explicit HTTPS MCP URLs still present their DNS
  // hostname as TLS SNI and must pass the HAProxy allowlist.
  for (const h of extraAllowedHosts) {
    hosts.add(h);
  }

  // Extract hostnames from MCP server URLs
  for (const server of mcpServers) {
    if (server.type === 'stdio') continue;
    try {
      const url = new URL(server.url);
      hosts.add(url.hostname);
    } catch {
      // Malformed URL — skip
    }
  }

  // Extract hostnames from private package registries (npm/NuGet feeds)
  for (const reg of registries) {
    try {
      const url = new URL(reg.url);
      hosts.add(url.hostname);
    } catch {
      // Malformed URL — skip
    }
  }

  // Auto-allow common package manager registries when the flag is set
  if (policy.allowPackageManagers) {
    // Registry families whose every subdomain is registry infrastructure get apex + `*.apex`:
    // SNI matching is exact for plain entries, and `*.foo` only matches strict subdomains, so
    // listing individual hosts kept missing ones (www.nuget.org, index.crates.io, ...).
    // Families with user-hosted subdomains (e.g. people.debian.org) stay exact.
    const PACKAGE_MANAGER_HOSTS = [
      'registry.npmjs.org',
      '*.yarnpkg.com',
      'pypi.org',
      'files.pythonhosted.org',
      'crates.io',
      '*.crates.io',
      'deb.debian.org',
      'security.debian.org',
      'nuget.org',
      '*.nuget.org',
      'proxy.golang.org',
      'sum.golang.org',
      // The Go proxy redirects module/toolchain ZIPs to this shared CDN. Exact
      // host only (not *.googleapis.com), and only under package-manager consent.
      'storage.googleapis.com',
      'rubygems.org',
      '*.rubygems.org',
    ];
    for (const h of PACKAGE_MANAGER_HOSTS) {
      hosts.add(h);
    }
  }

  return [...hosts];
}

interface DockerNetworkManagerOptions {
  docker: Dockerode;
  logger: Logger;
  managedDatabase?: Database.Database;
}

export interface NetworkConfig {
  networkName: string;
  firewallScript: string;
}

export class DockerNetworkManager {
  private docker: Dockerode;
  private logger: Logger;
  private managedDatabase?: Database.Database;

  constructor({ docker, logger, managedDatabase }: DockerNetworkManagerOptions) {
    this.docker = docker;
    this.managedDatabase = managedDatabase;
    this.logger = logger.child({ component: 'docker-network-manager' });
  }

  private assertNetworkMutable(name: string, containerIds: string[] = []) {
    if (!this.managedDatabase) return;
    assertRetainedCleanupBridgeAvailable(this.managedDatabase, name);
    createDeliveryCleanupHolds(this.managedDatabase).assertPodAvailable(
      name.replace(/^autopod-/, ''),
    );
    const held = retainedCheckpointNetworkIdentities(this.managedDatabase);
    if ([...held].some((id) => networkNameForPod(id) === name))
      checkpointError(
        'Retained source owns this Docker network; no teardown is authorized',
        'CHECKPOINT_NETWORK_RETAINED',
      );
    for (const id of containerIds) {
      assertDeliveryCleanupResourceAvailable(this.managedDatabase, id, 'local');
      assertCheckpointResourceNotRetained(this.managedDatabase, id);
    }
  }

  /** Automatic GC is not the exact owner's teardown authority. */
  private assertNetworkPrunable(name: string): void {
    if (podNetworkPruneOwner(this.managedDatabase, name) === 'unclaimed') return;
    throw new AutopodError(
      'Network has a live or unverified allocation owner; retain it for owner cleanup.',
      'NETWORK_OWNER_RETAINED',
      409,
    );
  }

  private async inspectNetworkCustody(network: ReturnType<Dockerode['getNetwork']>, name: string) {
    this.assertNetworkMutable(name);
    if (!this.managedDatabase) return;
    // Never infer permission from stale list data or an inspection failure.
    const live = await boundedDockerCall(network.inspect(), {
      label: 'network.inspect (custody)',
      timeoutMs: DOCKER_CALL_TIMEOUTS.inspectNetwork,
      logger: this.logger,
    });
    if (!live?.Name || live.Name !== name) throw new Error('Docker network identity unavailable');
    this.assertNetworkMutable(live.Name, Object.keys(live.Containers ?? {}));
    return live;
  }

  /**
   * Create (or reuse) the per-pod bridge network. Idempotent — safe to call
   * on recovery paths where the network may already exist from a previous
   * daemon run. Returns the network name.
   *
   * ICC is enabled: every container on this bridge can talk to every other.
   * That's what we want — the pod + its sidecars share this bridge and
   * nothing else lives here. Pod-to-pod isolation comes from each pod
   * having its own bridge, not from ICC.
   */
  async ensureNetworkForPod(podId: string, scope?: AllocationScope): Promise<string> {
    const name = networkNameForPod(podId);
    // Refresh can allocate a bridge too. Ordinary names map directly to the
    // logical pod; replacement names are scoped explicitly by provisioning.
    scope ??= this.managedDatabase
      ? createRetainedAllocationInventory(this.managedDatabase).scope(podId)
      : undefined;
    const engine = scope ? await observeDockerEngine(this.docker, this.logger) : null;
    let initiallyAbsent = false;
    let existing: Awaited<ReturnType<Dockerode.Network['inspect']>> | undefined;
    try {
      existing = await boundedDockerCall(this.docker.getNetwork(name).inspect(), {
        label: 'network.inspect',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspectNetwork,
        logger: this.logger,
      });
    } catch (err) {
      initiallyAbsent = isExpectedDockerError(err, [404]);
      if (!initiallyAbsent)
        scope?.begin('bridge', name).refuse('unverified', 'initial-bridge-observation-unavailable');
      // Preserve ordinary provisioning's create fallback.
    }
    if (existing) {
      if (this.managedDatabase) assertRetainedCleanupBridgeAvailable(this.managedDatabase, name);
      if (
        scope &&
        !(
          engine &&
          isDockerNativeId(existing.Id) &&
          scope.knowsBridge({ engineId: engine, id: existing.Id })
        )
      )
        scope.begin('bridge', name).refuse('reused-or-foreign', 'bridge-name-preexisted');
      this.logger.debug({ network: name, podId }, 'Pod network already exists');
      return name;
    }
    this.logger.info({ network: name, podId }, 'Creating pod network');
    const networkConfig = {
      Name: name,
      Driver: 'bridge',
      Labels: {
        'com.autopod.pod-network': 'true',
        'com.autopod.pod-id': podId,
      },
      Options: {
        // ICC on — sidecar + pod must reach each other. Pod-to-pod isolation
        // is provided by the fact that each pod is on its own bridge.
        'com.docker.network.bridge.enable_icc': 'true',
      },
    };
    let attempts = 0;
    let definitiveRefusals = 0;
    const createBridge = async () => {
      attempts++;
      const before = scope ? await observeDockerEngine(this.docker, this.logger) : null;
      if (this.managedDatabase) assertRetainedCleanupBridgeAvailable(this.managedDatabase, name);
      const allocation = scope?.begin('bridge', name);
      const network = await boundedDockerCall(
        this.docker.createNetwork(
          allocation
            ? {
                ...networkConfig,
                Labels: { ...networkConfig.Labels, [ALLOCATION_LABEL]: allocation.id },
              }
            : networkConfig,
        ),
        {
          label: 'network.create',
          timeoutMs: DOCKER_CALL_TIMEOUTS.createNetwork,
          logger: this.logger,
        },
      ).catch((err: unknown) => {
        // Require Docker's structured API rejection at createNetwork, not a
        // timeout/transport error whose message happens to trigger capacity handling.
        if (
          isExpectedDockerError(err, [400]) &&
          (err as { json?: { message?: string } }).json?.message === DOCKER_SUBNET_EXHAUSTED
        )
          definitiveRefusals++;
        if (isExpectedDockerError(err, [409]))
          allocation?.refuse('reused-or-foreign', 'bridge-create-conflict');
        throw err;
      });
      if (!allocation) return;
      const id = network.id;
      if (isDockerNativeId(id)) allocation.createReply({ engineId: before, id });
      const observed =
        before && isDockerNativeId(id)
          ? await boundedDockerCall(this.docker.getNetwork(id).inspect(), {
              label: 'network.inspect (allocation identity)',
              timeoutMs: DOCKER_CALL_TIMEOUTS.inspectNetwork,
              logger: this.logger,
            }).catch(() => null)
          : null;
      if (
        before &&
        observed?.Id === id &&
        observed.Name === name &&
        observed.Driver === 'bridge' &&
        observed.Labels?.[ALLOCATION_LABEL] === allocation.id &&
        (await observeDockerEngine(this.docker, this.logger)) === before
      ) {
        allocation.owned({ engineId: before, id });
      } else {
        allocation.refuse('unverified', 'bridge-create-identity-unavailable');
      }
    };
    try {
      await createBridge();
    } catch (err: unknown) {
      if (isSubnetExhausted(err)) {
        // Docker's default subnet pool is exhausted by orphaned autopod networks.
        // An unattached bridge can still belong to an in-flight allocation.
        // Require durable owner/custody checks as well as fresh attachment state.
        this.logger.warn({ podId }, 'Subnet pool exhausted — pruning unattached autopod networks');
        const prune = { candidates: 0, removed: 0, retained: 0, attached: 0, failed: 0, owned: 0 };
        const nets = await boundedDockerCall(
          this.docker.listNetworks({
            filters: JSON.stringify({ label: ['com.autopod.pod-network=true'] }),
          }),
          {
            label: 'network.list',
            timeoutMs: DOCKER_CALL_TIMEOUTS.listNetworks,
            logger: this.logger,
          },
        );
        // The list's endpoint map may be omitted or stale. Like health, use
        // a live inspection before deciding whether a bridge can free capacity.
        prune.candidates = nets.length;
        await Promise.all(
          nets.map(async (n) => {
            try {
              const db = this.managedDatabase;
              const network = this.docker.getNetwork(n.Id);
              const live = await this.inspectNetworkCustody(network, n.Name);
              if (!db || !live) {
                prune.owned++;
                return;
              }
              const result = await inspectPodNetworkPrune(this.docker, db, n, live, this.logger);
              const verdict = result.kind === 'eligible' ? result.recheck() : result.kind;
              if (verdict !== 'eligible') {
                prune[verdict === 'blocked' ? 'owned' : verdict]++;
                return;
              }
              await boundedDockerCall(network.remove(), {
                label: 'network.remove',
                timeoutMs: DOCKER_CALL_TIMEOUTS.removeNetwork,
                logger: this.logger,
              });
              prune.removed++;
              if (result.kind === 'eligible' && result.staleContainerId) {
                this.logger.info(
                  { networkId: n.Id, network: n.Name, staleContainerId: result.staleContainerId },
                  'Pruned empty bridge from completed Docker pod',
                );
              }
            } catch (pruneErr) {
              // Best effort. Custody refusals (409) are expected for retained
              // checkpoints and are counted separately from Docker failures.
              if (pruneErr instanceof AutopodError && pruneErr.statusCode === 409) prune.retained++;
              else prune.failed++;
            }
          }),
        );
        this.logger.warn(
          { podId, totalPodNetworks: nets.length, ...prune },
          'Subnet pool prune finished',
        );
        const create = async (): Promise<boolean> => {
          try {
            await createBridge();
            return true;
          } catch (retryErr) {
            if (!isSubnetExhausted(retryErr)) throw retryErr;
            return false;
          }
        };
        let released = 0;
        if (!(await create())) {
          // Release protocol (#565): superseded retained bridges, oldest first,
          // one at a time and only until creation succeeds. Each release
          // re-establishes scope and live state and is recorded before removal.
          if (this.managedDatabase) {
            const deps = { docker: this.docker, db: this.managedDatabase, logger: this.logger };
            let candidates: RetainedNetworkCandidate[] = [];
            try {
              candidates = (await planRetainedNetworkReleases(deps)).filter((c) => c.eligible);
            } catch (planErr) {
              this.logger.warn({ err: planErr, podId }, 'Retained bridge release plan failed');
            }
            for (const candidate of candidates) {
              const result = await releaseRetainedNetwork(deps, candidate, 'subnet_pressure');
              if (result.outcome !== 'removed' && result.outcome !== 'already_absent') continue;
              released++;
              if (await create()) {
                this.logger.warn({ podId, released }, 'Pod network created after retained release');
                return name;
              }
            }
          }
          const error = hostNetworkCapacityError({
            totalPodNetworks: nets.length,
            ...prune,
            released,
          });
          if (initiallyAbsent && attempts === definitiveRefusals) refusedBridge.set(error, name);
          throw error;
        }
      } else {
        throw err;
      }
    }
    return name;
  }

  /** Remove one per-run network after its container has been destroyed. */
  async removeNetworkForPod(podId: string): Promise<void> {
    const name = networkNameForPod(podId);
    this.assertNetworkMutable(name);
    const engine = this.managedDatabase
      ? await observeDockerEngine(this.docker, this.logger)
      : null;
    const namedNetwork = this.docker.getNetwork(name);
    try {
      const live = await this.inspectNetworkCustody(namedNetwork, name);
      const id = isDockerNativeId(live?.Id) ? live.Id : null;
      const network = id ? this.docker.getNetwork(id) : namedNetwork;
      this.assertNetworkMutable(name, Object.keys(live?.Containers ?? {}));
      try {
        await boundedDockerCall(network.remove(), {
          label: 'network.remove',
          timeoutMs: DOCKER_CALL_TIMEOUTS.removeNetwork,
          logger: this.logger,
        });
      } catch (error) {
        if (
          error instanceof DockerCallTimeoutError &&
          engine &&
          id &&
          (await this.confirmNetworkRemoved(network, id, engine))
        ) {
          this.logger.info({ network: name, id }, 'Confirmed Docker network removal after timeout');
          return;
        }
        throw error;
      }
    } catch (error) {
      if (!isExpectedDockerError(error, [404])) throw error;
    }
  }

  private async confirmNetworkRemoved(
    network: ReturnType<Dockerode['getNetwork']>,
    id: string,
    engine: string,
  ): Promise<boolean> {
    // The original DELETE may still settle. Do not retry it or inspect by
    // mutable name: only the same engine's exact absence is cleanup proof.
    try {
      await boundedDockerCall(network.inspect(), {
        label: 'network.inspect (remove-timeout recheck)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspectNetwork,
        logger: this.logger,
      });
      return false;
    } catch (error) {
      return (
        isExpectedDockerError(error, [404]) &&
        (error as { json?: { message?: unknown } }).json?.message === `network ${id} not found` &&
        (await observeDockerEngine(this.docker, this.logger)) === engine
      );
    }
  }

  /**
   * Remove orphaned pod networks left behind by a crashed daemon. Called on
   * startup after pod reconciliation so we know which pod IDs are still active.
   * Networks whose pod ID is not in `activePodIds` have no living pod and are
   * safe to prune.
   */
  async reconcileOrphanNetworks(activePodIds: Set<string>): Promise<number> {
    const networks = await boundedDockerCall(
      this.docker.listNetworks({
        filters: JSON.stringify({ label: ['com.autopod.pod-network=true'] }),
      }),
      {
        label: 'network.list',
        timeoutMs: DOCKER_CALL_TIMEOUTS.listNetworks,
        logger: this.logger,
      },
    );
    let pruned = 0;
    await Promise.all(
      networks.map(async (net) => {
        const podId = net.Labels?.['com.autopod.pod-id'];
        if (!podId || activePodIds.has(podId)) return;
        const network = this.docker.getNetwork(net.Id);
        try {
          this.assertNetworkPrunable(net.Name);
          // A previous daemon crash can leave containers attached to the network.
          // Docker rejects `network rm` with 403 ("has active endpoints") until
          // every endpoint is detached, so force-disconnect each one first. The
          // containers themselves get reaped by the sidecar/local reconcilers.
          await this.inspectNetworkCustody(network, net.Name);
          await this.detachEndpoints(network, net);
          const live = await this.inspectNetworkCustody(network, net.Name);
          this.assertNetworkMutable(net.Name, Object.keys(live?.Containers ?? {}));
          this.assertNetworkPrunable(net.Name);
          await boundedDockerCall(network.remove(), {
            label: 'network.remove',
            timeoutMs: DOCKER_CALL_TIMEOUTS.removeNetwork,
            logger: this.logger,
          });
          this.logger.info({ network: net.Name, podId }, 'Pruned orphan pod network');
          pruned++;
        } catch (err) {
          this.logger.warn({ err, network: net.Name, podId }, 'Failed to prune orphan pod network');
        }
      }),
    );
    return pruned;
  }

  /**
   * Force-disconnect every container currently attached to `network`. Used by
   * the orphan reconciler to clear stale endpoints left behind by a crashed
   * daemon so the network can subsequently be removed.
   */
  private async detachEndpoints(
    network: ReturnType<Dockerode['getNetwork']>,
    listEntry: Dockerode.NetworkInspectInfo,
  ): Promise<void> {
    this.assertNetworkMutable(listEntry.Name);
    // Prefer the live inspection — `listNetworks` returns containers only when
    // the network is on the same node as the daemon, and the data can lag.
    let containerIds: string[] = [];
    try {
      const info = (await boundedDockerCall(network.inspect(), {
        label: 'network.inspect',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspectNetwork,
        logger: this.logger,
      })) as { Containers?: Record<string, unknown> } | undefined;
      containerIds = Object.keys(info?.Containers ?? {});
    } catch (error) {
      if (this.managedDatabase) throw error;
      containerIds = Object.keys(listEntry.Containers ?? {});
    }
    this.assertNetworkMutable(listEntry.Name, containerIds);
    if (containerIds.length === 0) return;
    await Promise.all(
      containerIds.map(async (containerId) => {
        try {
          this.assertNetworkMutable(listEntry.Name, [containerId]);
          this.assertNetworkPrunable(listEntry.Name);
          await boundedDockerCall(network.disconnect({ Container: containerId, Force: true }), {
            label: 'network.disconnect',
            timeoutMs: DOCKER_CALL_TIMEOUTS.disconnectNetwork,
            logger: this.logger,
          });
          this.logger.info(
            { network: listEntry.Name, containerId },
            'Force-disconnected stale endpoint from orphan pod network',
          );
        } catch (err) {
          this.logger.warn(
            { err, network: listEntry.Name, containerId },
            'Failed to force-disconnect stale endpoint',
          );
        }
      }),
    );
  }

  /**
   * Remove the per-pod bridge. Called from the pod cleanup path so networks
   * don't accumulate. Idempotent — swallows "already gone" errors.
   */
  async destroyNetworkForPod(podId: string): Promise<void> {
    const name = networkNameForPod(podId);
    this.assertNetworkMutable(name);
    try {
      const network = this.docker.getNetwork(name);
      const live = await this.inspectNetworkCustody(network, name);
      this.assertNetworkMutable(name, Object.keys(live?.Containers ?? {}));
      await boundedDockerCall(network.remove(), {
        label: 'network.remove',
        timeoutMs: DOCKER_CALL_TIMEOUTS.removeNetwork,
        logger: this.logger,
      });
      this.logger.info({ network: name, podId }, 'Pod network removed');
    } catch (err: unknown) {
      const statusCode = (err as { statusCode?: number }).statusCode;
      if (statusCode === 404) {
        this.logger.debug({ network: name, podId }, 'Pod network already gone');
        return;
      }
      // 403 "has active endpoints" means the pod or sidecar containers are
      // still attached. Log and continue — the orphan reconciler will sweep
      // them on next startup.
      this.logger.warn({ err, network: name, podId }, 'Failed to remove pod network');
      if (this.managedDatabase) throw err;
    }
  }

  /**
   * Compute the effective allowlist for a pod, merging defaults,
   * profile policy, daemon gateway, and MCP server hosts.
   *
   * Wildcard entries (e.g. `*.blob.core.windows.net`) are preserved and
   * turned into HAProxy SNI suffix-match ACLs by `generateHaproxyConfig`.
   */
  computeAllowlist(
    policy: NetworkPolicy,
    mcpServers: InjectedMcpServer[],
    daemonGatewayIp: string,
    registries: PrivateRegistry[] = [],
    extraAllowedHosts: string[] = [],
    includeDaemonGateway = true,
  ): string[] {
    return computeNetworkPolicyAllowlist(
      policy,
      mcpServers,
      daemonGatewayIp,
      registries,
      extraAllowedHosts,
      includeDaemonGateway,
    );
  }

  /**
   * Generate a firewall script for the container. Behaviour depends on mode:
   *
   * - 'allow-all'  — flush rules, allow loopback + established; no DROP (open egress)
   * - 'deny-all'   — flush rules, allow loopback + established + DNS, REJECT everything else
   * - 'restricted' — HAProxy SNI allowlist for outbound HTTPS; port 80 dropped;
   *                  sidecars + daemon gateway bypass HAProxy via direct ACCEPT
   *
   * **restricted mode** (HAProxy SNI splice):
   *   - HAProxy listens on `127.0.0.1:8443` inside the pod, accepts only
   *     allowlisted SNI values from the TLS ClientHello, resolves the SNI to
   *     an IP, and splices the unmodified TLS bytes through (no MITM).
   *   - iptables NAT `REDIRECT`s outbound port 443 to HAProxy.
   *   - Port 80 is dropped — agents that need plain HTTP must use `allow-all`.
   *   - Sidecars + daemon gateway IPs are ACCEPTed unconditionally before
   *     the REDIRECT, so they bypass HAProxy entirely.
   *   - DNS uses Docker's default resolver (`127.0.0.11` on a custom bridge),
   *     which forwards to the host. HAProxy is the sole allowlist.
   *   - HAProxy denials are logged via UDP to a loopback receiver started
   *     by this script; the daemon's container log pump parses them and
   *     emits `pod.firewall_denied` events.
   *
   * The script is idempotent: safe to re-exec on a running container for live updates.
   */
  async generateFirewallScript(
    allowedHosts: string[],
    mode: NetworkPolicyMode = 'restricted',
    daemonGatewayIp?: string,
    /**
     * Raw IPs (e.g. sidecar bridge IPs) that must be reachable regardless of
     * the domain allowlist. These are added as explicit ACCEPT rules so the
     * pod can always reach its companion sidecars even under `deny-all`, and
     * so traffic to sidecars under `restricted` bypasses HAProxy (sidecars
     * speak arbitrary protocols, not just TLS-with-SNI).
     */
    extraAllowedIps: string[] = [],
    daemonGatewayPort = 3100,
    includeDaemonGateway = true,
  ): Promise<string> {
    const lines = ['#!/bin/sh', 'set -e', ''];

    lines.push('# Flush existing OUTPUT rules');
    lines.push('iptables -F OUTPUT 2>/dev/null || true');
    lines.push('iptables -t nat -F OUTPUT 2>/dev/null || true');
    lines.push('');
    // Flushing nat OUTPUT above drops the `-d 127.0.0.11 -j DOCKER_OUTPUT`
    // jump Docker installs for its embedded DNS resolver. Without it,
    // 127.0.0.11:53 resolves nothing and every hostname lookup in the
    // container fails (EAI_AGAIN). Re-add the jump when the chain exists.
    lines.push("# Restore Docker's embedded-DNS DNAT jump (flushed above)");
    lines.push('if iptables -t nat -L DOCKER_OUTPUT >/dev/null 2>&1; then');
    lines.push('  iptables -t nat -A OUTPUT -d 127.0.0.11 -j DOCKER_OUTPUT');
    lines.push('fi');
    lines.push('');
    lines.push('# Allow loopback');
    lines.push('iptables -A OUTPUT -o lo -j ACCEPT');
    lines.push('');
    lines.push('# Allow established/related connections');
    lines.push('iptables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT');

    if (mode === 'allow-all') {
      lines.push('');
      lines.push('echo "Firewall: allow-all mode — no outbound restrictions"');
      return lines.join('\n');
    }

    if (mode === 'deny-all') {
      lines.push('');
      // Always allow the daemon gateway so the container can reach the MCP endpoint.
      // Without this, escalation tools (ask_human, report_plan, etc.) are unreachable.
      // host.docker.internal is in /etc/hosts (injected via ExtraHosts), not DNS,
      // so we must resolve it via getent inside the container.
      if (includeDaemonGateway) {
        lines.push('# Allow daemon gateway (MCP escalation endpoint)');
        lines.push(
          "for _gw_ip in $(getent ahostsv4 host.docker.internal 2>/dev/null | awk '{print $1}' | sort -u); do",
        );
        lines.push(
          `  iptables -A OUTPUT -p tcp -d "$_gw_ip" --dport ${daemonGatewayPort} -j ACCEPT`,
        );
        lines.push('done');
        if (daemonGatewayIp) {
          lines.push(
            `iptables -A OUTPUT -p tcp -d "${daemonGatewayIp}" --dport ${daemonGatewayPort} -j ACCEPT 2>/dev/null || true`,
          );
        }
      }
      lines.push('');
      lines.push("# Allow DNS only to Docker's embedded resolver");
      lines.push('iptables -A OUTPUT -p udp -d 127.0.0.11 --dport 53 -j ACCEPT');
      lines.push('iptables -A OUTPUT -p tcp -d 127.0.0.11 --dport 53 -j ACCEPT');
      if (extraAllowedIps.length > 0) {
        lines.push('');
        lines.push(`# Allow sidecar IPs (${extraAllowedIps.length})`);
        for (const ip of extraAllowedIps) {
          lines.push(`iptables -A OUTPUT -d "${ip}" -j ACCEPT`);
        }
      }
      lines.push('');
      lines.push(
        '# Reject everything else outbound (REJECT, not DROP — fast failure for debugging)',
      );
      lines.push('iptables -A OUTPUT -j REJECT --reject-with icmp-port-unreachable');
      lines.push('');
      lines.push('# IPv6: deny all outbound (mirrors IPv4 deny-all)');
      lines.push('ip6tables -F OUTPUT 2>/dev/null || true');
      lines.push('ip6tables -A OUTPUT -o lo -j ACCEPT');
      lines.push('ip6tables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT');
      lines.push('ip6tables -A OUTPUT -j REJECT --reject-with icmp6-port-unreachable');
      lines.push('');
      lines.push('echo "Firewall: deny-all mode — all outbound blocked (daemon gateway allowed)"');
      return lines.join('\n');
    }

    // --- restricted mode: HAProxy SNI allowlist ---
    // Filter the allowlist defensively (in case schema validation was bypassed).
    const safeHosts = allowedHosts.filter((h) => SAFE_HOST_REGEX.test(h));
    const haproxyConfig = generateHaproxyConfig({ allowedHosts: safeHosts });

    lines.push('');
    lines.push("# DNS: use Docker's embedded resolver only. HAProxy is the allowlist.");
    lines.push('iptables -A OUTPUT -p udp -d 127.0.0.11 --dport 53 -j ACCEPT');
    lines.push('iptables -A OUTPUT -p tcp -d 127.0.0.11 --dport 53 -j ACCEPT');
    lines.push('');

    if (includeDaemonGateway) {
      lines.push('# Allow daemon gateway (MCP escalation endpoint) — bypasses HAProxy');
      lines.push(
        "for _gw_ip in $(getent ahostsv4 host.docker.internal 2>/dev/null | awk '{print $1}' | sort -u); do",
      );
      lines.push(`  iptables -A OUTPUT -p tcp -d "$_gw_ip" --dport ${daemonGatewayPort} -j ACCEPT`);
      lines.push('done');
      if (daemonGatewayIp) {
        lines.push(
          `iptables -A OUTPUT -p tcp -d "${daemonGatewayIp}" --dport ${daemonGatewayPort} -j ACCEPT 2>/dev/null || true`,
        );
      }
      lines.push('');
    }

    if (extraAllowedIps.length > 0) {
      lines.push(
        `# Allow sidecar IPs unconditionally (${extraAllowedIps.length}) — bypass HAProxy`,
      );
      for (const ip of extraAllowedIps) {
        lines.push(`iptables -A OUTPUT -d "${ip}" -j ACCEPT`);
      }
      lines.push('');
    }

    // Write HAProxy config + start it before applying the REDIRECT, so the
    // first request after this script runs doesn't race a not-yet-listening
    // proxy. Run as the dedicated `haproxy:haproxy` user (Debian package
    // postinst creates it). Different UID from the agent's `autopod` user
    // means the agent cannot kill or reconfigure HAProxy.
    lines.push('# Write HAProxy config');
    lines.push('mkdir -p /etc/haproxy /var/run/haproxy');
    lines.push("cat > /etc/haproxy/haproxy.cfg << 'HAPROXYCFG'");
    lines.push(haproxyConfig);
    lines.push('HAPROXYCFG');
    lines.push('');
    lines.push('# Stop any previous HAProxy instance (live-refresh path)');
    lines.push(
      '[ -f /var/run/haproxy/haproxy.pid ] && haproxy -f /etc/haproxy/haproxy.cfg -sf "$(cat /var/run/haproxy/haproxy.pid)" -D -p /var/run/haproxy/haproxy.pid 2>/dev/null || \\',
    );
    lines.push('  haproxy -f /etc/haproxy/haproxy.cfg -D -p /var/run/haproxy/haproxy.pid');
    lines.push('');

    // HAProxy logs to its configured UDP loopback port. A long-running
    // `socat -u UDP-RECV` exec spawned by `DockerContainerManager.streamHaproxyDenials`
    // owns that socket and feeds parsed lines to the daemon's event bus —
    // we do NOT start it from this script because shell backgrounding under
    // `docker exec` doesn't reliably survive the exec's exit.

    // REDIRECT outbound 443 → HAProxy, drop 80, REJECT the rest.
    // The `! --uid-owner haproxy` exemption is load-bearing: HAProxy's own
    // spliced upstream connections also target port 443, and without the
    // exemption they get REDIRECT-ed straight back into HAProxy's own
    // listener — an infinite loopback that surfaces as SSL_ERROR_SYSCALL /
    // cert-verification failures in the agent. Owner-matched traffic skips
    // the redirect and goes upstream directly (the filter-table uid-owner
    // ACCEPT rule below then lets it past the final REJECT).
    lines.push('# Redirect outbound 443 → HAProxy SNI allowlist (HAProxy itself exempt)');
    lines.push(
      `iptables -t nat -A OUTPUT -p tcp --dport 443 ! -d 127.0.0.0/8 -m owner ! --uid-owner haproxy -j REDIRECT --to-ports ${HAPROXY_LISTEN_PORT}`,
    );
    lines.push('');
    lines.push('# Drop port 80 entirely (HTTPS-only policy)');
    lines.push('iptables -A OUTPUT -p tcp --dport 80 -j DROP');
    lines.push('');
    lines.push('# Allow HAProxy itself to reach upstream (it runs as haproxy uid)');
    lines.push('iptables -A OUTPUT -m owner --uid-owner haproxy -j ACCEPT');
    lines.push('');
    // REDIRECT rewrites the packet's destination to 127.0.0.1:HAPROXY_LISTEN_PORT
    // in nat OUTPUT, but at filter-OUTPUT time the packet still carries its
    // original output interface (eth0) — so the earlier `-o lo` ACCEPT rule
    // does NOT match it. Without an explicit accept for the redirected
    // destination it falls through to the final REJECT and the agent sees
    // ECONNREFUSED. Match on the rewritten destination instead of the interface.
    lines.push('# Allow the REDIRECT-ed traffic to reach HAProxy on loopback');
    lines.push(`iptables -A OUTPUT -p tcp -d 127.0.0.1 --dport ${HAPROXY_LISTEN_PORT} -j ACCEPT`);
    lines.push('');
    lines.push('# Reject everything else outbound.');
    lines.push('iptables -A OUTPUT -j REJECT --reject-with icmp-port-unreachable');
    lines.push('');

    lines.push(
      `echo "Firewall: restricted mode (HAProxy SNI) — ${safeHosts.length} allowed hosts"`,
    );

    // IPv6: deny all outbound. HAProxy listens on IPv4 only; allowing v6
    // egress would create an obvious bypass of the v4 allowlist.
    lines.push('');
    lines.push('# IPv6: deny all outbound (HAProxy is v4-only; fail closed)');
    lines.push('ip6tables -F OUTPUT 2>/dev/null || true');
    lines.push('ip6tables -A OUTPUT -o lo -j ACCEPT');
    lines.push('ip6tables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT');
    lines.push('ip6tables -A OUTPUT -j REJECT --reject-with icmp6-port-unreachable');

    return lines.join('\n');
  }

  /**
   * Build the full network config for a pod, or null if network isolation is
   * not enabled for this profile. Per-pod: each call creates/reuses
   * `autopod-<podId>`. `extraAllowedIps` lets callers whitelist specific IPs
   * (e.g. sidecar bridge IPs discovered after the sidecar is spawned) so the
   * pod can reach them through the restrictive iptables rules.
   */
  async buildNetworkConfig(
    policy: NetworkPolicy | null,
    mcpServers: InjectedMcpServer[],
    daemonGatewayIp: string,
    registries: PrivateRegistry[] = [],
    podId?: string,
    extraAllowedIps: string[] = [],
    extraAllowedHosts: string[] = [],
    daemonGatewayPort = 3100,
    includeDaemonGateway = true,
    allocation?: AllocationScope,
  ): Promise<NetworkConfig | null> {
    if (!policy?.enabled) return null;

    const networkName = podId
      ? await this.ensureNetworkForPod(podId, allocation)
      : // Legacy / refresh path — caller didn't pass a podId. Fall back to
        // the default per-pod name format using a synthetic `shared` tag so
        // existing tests that don't thread podId still get a valid string.
        // Real pod spawns always pass podId.
        'autopod-shared';

    const allowlist = this.computeAllowlist(
      policy,
      mcpServers,
      daemonGatewayIp,
      registries,
      extraAllowedHosts,
      includeDaemonGateway,
    );
    const firewallScript = await this.generateFirewallScript(
      allowlist,
      policy.mode,
      daemonGatewayIp,
      extraAllowedIps,
      daemonGatewayPort,
      includeDaemonGateway,
    );

    return {
      networkName,
      firewallScript,
    };
  }

  /**
   * Detect the gateway IP of the pod's bridge network. Falls back to
   * `host.docker.internal` if the network doesn't exist yet or inspection
   * fails — the container's `ExtraHosts: host.docker.internal:host-gateway`
   * provides a safe default.
   */
  async getGatewayIp(podId?: string): Promise<string> {
    if (!podId) return 'host.docker.internal';
    try {
      const network = this.docker.getNetwork(networkNameForPod(podId));
      const info = await boundedDockerCall(network.inspect(), {
        label: 'network.inspect',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspectNetwork,
        logger: this.logger,
      });
      const gateway = info.IPAM?.Config?.[0]?.Gateway;
      if (gateway) return gateway;
    } catch {
      // Network might not exist yet
    }
    return 'host.docker.internal';
  }
}
