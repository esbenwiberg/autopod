import { createHash } from 'node:crypto';
import { get } from 'node:http';
import { isAbsolute } from 'node:path';
import type {
  RuntimeInventoryCoverage,
  RuntimeInventoryReason,
  RuntimeInventoryReportV1,
  RuntimeInventoryResource,
  RuntimeInventoryState,
} from '@autopod/shared';
import { isDockerNativeId } from '../pods/retained-allocation-inventory.js';
import { type RuntimeClaim, runtimeClaimLimit } from '../pods/runtime-inventory-ledger.js';

const listLimit = 512;
const exactLimit = 128;
const maxBytes = 4 * 1024 * 1024;
const podPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const states = new Map<string, RuntimeInventoryState>([
  ['running', 'running'],
  ['paused', 'running'],
  ['restarting', 'starting'],
  ['created', 'stopped'],
  ['exited', 'stopped'],
  ['removing', 'deleting'],
  ['dead', 'unknown'],
]);

class ObservationError extends Error {
  constructor(readonly reason: RuntimeInventoryReason) {
    super(reason);
  }
}

type Read = (path: string, signal: AbortSignal) => Promise<unknown>;

/** Issue only bounded GETs on the socket selected by the daemon's Docker client. */
export function readDockerSocket(socketPath: string): Read {
  return (path, signal) =>
    new Promise((resolve, reject) => {
      const request = get({ socketPath, path, signal, agent: false }, (response) => {
        response.on('error', reject);
        if (response.statusCode !== 200) {
          reject(
            new ObservationError(
              response.statusCode === 404 && path.endsWith('/json')
                ? 'absence-unverified'
                : 'read-failed',
            ),
          );
          response.destroy();
          return;
        }
        let length = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > maxBytes) {
            reject(new ObservationError('read-limit'));
            response.destroy();
          } else chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new ObservationError('read-failed'));
          }
        });
      });
      request.on('error', reject);
    });
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function observation(value: unknown, exact: boolean) {
  const row = object(value);
  if (!isDockerNativeId(row?.Id)) throw new ObservationError('invalid-identity');
  const config = object(row.Config);
  const rawLabels = exact ? config?.Labels : row.Labels;
  const labels = object(rawLabels);
  if ((!labels && rawLabels !== null) || (exact && !config))
    throw new ObservationError('ownership-unverified');
  const rawState = exact ? object(row.State)?.Status : row.State;
  const state = typeof rawState === 'string' ? (states.get(rawState) ?? 'unknown') : 'unknown';
  const detail = exact ? object(row.State) : undefined;
  if (
    detail &&
    ((typeof detail.Running === 'boolean' &&
      (rawState === 'running' || rawState === 'paused'
        ? !detail.Running
        : (rawState === 'created' || rawState === 'exited') && detail.Running)) ||
      (detail.Paused === true && rawState !== 'paused') ||
      (detail.Restarting === true && rawState !== 'restarting'))
  )
    throw new ObservationError('conflicting-evidence');
  const marker = labels?.managedBy;
  const pod = labels?.['com.autopod.pod-id'];
  const markers = Object.keys(labels ?? {})
    .filter(
      (key) =>
        key.startsWith('com.autopod.') || key === 'dispatcher.spec-digest' || key === 'managedBy',
    )
    .sort()
    .map((key) => [key, labels?.[key]]);
  if (markers.some(([, value]) => typeof value !== 'string'))
    throw new ObservationError('ownership-unverified');
  const names = exact ? [row.Name] : Array.isArray(row.Names) ? row.Names : [];
  const autopod = marker === 'autopod' || markers.some(([key]) => key !== 'managedBy');
  const foreign = typeof marker === 'string' && marker.trim() !== '' && marker !== 'autopod';
  return {
    id: row.Id,
    state,
    fingerprint: JSON.stringify([rawState, markers]),
    pod: typeof pod === 'string' && podPattern.test(pod) ? pod : null,
    likely: autopod || names.some((name) => typeof name === 'string' && /^\/?autopod-/.test(name)),
    foreign,
    conflict:
      (autopod && foreign) ||
      (pod !== undefined && !(typeof pod === 'string' && podPattern.test(pod))),
  };
}

type Observation = ReturnType<typeof observation>;
type DockerReport = RuntimeInventoryReportV1['docker'];
const coverage = (
  status: RuntimeInventoryCoverage['status'],
  observedAt: string | null,
  reasons: Iterable<RuntimeInventoryReason> = [],
): RuntimeInventoryCoverage => ({ status, observedAt, reasons: [...new Set(reasons)] });

export function createDockerRuntimeInventory(options: {
  socketPath: string | undefined;
  engine: string | undefined;
  readClaims(engine: string): RuntimeClaim[];
  read?: Read;
  now?: () => number;
  timeoutMs?: number;
}): () => Promise<DockerReport> {
  const { engine, socketPath } = options;
  const now = options.now ?? Date.now;
  return async () => {
    if (!socketPath || !isAbsolute(socketPath) || !engine?.trim()) {
      const unsupported = coverage('unsupported', null, ['docker-engine-unverified']);
      return {
        ...unsupported,
        scopeId: null,
        sources: { ledger: unsupported, discovery: unsupported, exact: unsupported },
        resources: [],
      };
    }

    const read = options.read ?? readDockerSocket(socketPath);
    const signal = AbortSignal.timeout(options.timeoutMs ?? 8_000);
    const started = now();
    const at = () => new Date(now()).toISOString();
    const reason = (error: unknown): RuntimeInventoryReason =>
      signal.aborted
        ? 'deadline-exceeded'
        : error instanceof ObservationError
          ? error.reason
          : 'read-failed';
    const checkEngine = async () => {
      const id = object(await read('/info', signal))?.ID;
      if (typeof id !== 'string' || !id.trim())
        throw new ObservationError('docker-engine-unverified');
      if (id !== engine) throw new ObservationError('docker-engine-changed');
    };
    try {
      await checkEngine();
    } catch (error) {
      const unavailable = coverage('unavailable', null, [
        reason(error),
        'docker-engine-unverified',
      ]);
      return {
        ...unavailable,
        scopeId: null,
        sources: { ledger: unavailable, discovery: unavailable, exact: unavailable },
        resources: [],
      };
    }

    const ledgerAt = at();
    const ledgerIssues = new Set<RuntimeInventoryReason>();
    let rows: RuntimeClaim[] | undefined;
    const claims = new Map<string, RuntimeClaim[]>();
    const unscoped = new Map<string, RuntimeClaim[]>();
    try {
      rows = options.readClaims(engine);
      if (rows.length > runtimeClaimLimit) ledgerIssues.add('read-limit');
      for (const claim of rows.slice(0, runtimeClaimLimit)) {
        if (claim.unsettled) ledgerIssues.add('mutation-in-flight');
        if (!isDockerNativeId(claim.id) || !claim.podId || !podPattern.test(claim.podId)) {
          ledgerIssues.add(claim.scoped ? 'invalid-identity' : 'unscoped-claim');
          continue;
        }
        const target = claim.scoped ? claims : unscoped;
        target.set(claim.id, [...(target.get(claim.id) ?? []), claim]);
      }
      for (const [id, pointers] of unscoped) {
        const refs = claims.get(id);
        for (const pointer of pointers) {
          if (refs?.some((ref) => ref.scoped && ref.podId === pointer.podId)) refs.push(pointer);
          else ledgerIssues.add('unscoped-claim');
        }
      }
    } catch {
      ledgerIssues.add('read-failed');
    }

    const discoveryAt = at();
    const discoveryIssues = new Set<RuntimeInventoryReason>();
    const discover = async () => {
      const data = await read('/containers/json?all=1', signal);
      if (!Array.isArray(data)) throw new ObservationError('read-failed');
      if (data.length > listLimit) discoveryIssues.add('read-limit');
      const found = new Map<string, Observation>();
      const duplicates = new Set<string>();
      for (const item of data.slice(0, listLimit)) {
        try {
          const sample = observation(item, false);
          if (found.has(sample.id)) {
            duplicates.add(sample.id);
            discoveryIssues.add('conflicting-evidence');
          }
          if (sample.state === 'unknown') discoveryIssues.add('state-unverified');
          found.set(sample.id, sample);
        } catch (error) {
          discoveryIssues.add(reason(error));
        }
      }
      return { found, duplicates };
    };
    let first: Awaited<ReturnType<typeof discover>> | undefined;
    try {
      first = await discover();
    } catch (error) {
      discoveryIssues.add(reason(error));
    }

    const exactAt = at();
    const exactIssues = new Set<RuntimeInventoryReason>();
    const ids = [...new Set([...claims.keys(), ...(first?.found.keys() ?? [])])].sort(
      (a, b) => Number(claims.has(b)) - Number(claims.has(a)) || a.localeCompare(b),
    );
    if (ids.length > exactLimit) exactIssues.add('read-limit');
    const samples = new Map<
      string,
      { item?: Observation; at: string; failure?: RuntimeInventoryReason }
    >();
    for (
      let offset = 0;
      offset < Math.min(ids.length, exactLimit) && !signal.aborted;
      offset += 4
    ) {
      await Promise.all(
        ids.slice(offset, Math.min(offset + 4, exactLimit)).map(async (id) => {
          const observedAt = at();
          try {
            const item = observation(await read(`/containers/${id}/json`, signal), true);
            if (item.id !== id) throw new ObservationError('invalid-identity');
            samples.set(id, { item, at: observedAt });
            if (item.state === 'unknown') exactIssues.add('state-unverified');
          } catch (error) {
            const failure = reason(error);
            exactIssues.add(failure);
            samples.set(id, { at: observedAt, failure });
          }
        }),
      );
    }

    let last: Awaited<ReturnType<typeof discover>> | undefined;
    const invalid = new Set<RuntimeInventoryReason>();
    try {
      last = await discover();
    } catch (error) {
      discoveryIssues.add(reason(error));
      invalid.add(reason(error));
    }
    let engineVerified = true;
    try {
      await checkEngine();
    } catch (error) {
      engineVerified = false;
      invalid.add(reason(error));
      invalid.add('docker-engine-unverified');
    }
    if (rows) {
      try {
        if (JSON.stringify(rows) !== JSON.stringify(options.readClaims(engine)))
          ledgerIssues.add('docker-observation-changed');
      } catch {
        ledgerIssues.add('read-failed');
      }
    }
    if (ledgerIssues.has('docker-observation-changed') || ledgerIssues.has('read-failed'))
      invalid.add('incomplete-coverage');
    if (signal.aborted) invalid.add('deadline-exceeded');
    const finished = now();
    if (finished < started || finished >= started + 10_000) invalid.add('stale-evidence');

    const resources: RuntimeInventoryResource[] = [];
    for (const id of new Set([...ids, ...(last?.found.keys() ?? [])])) {
      const listed = first?.found.get(id);
      const final = last?.found.get(id);
      const sample = samples.get(id);
      const item = sample?.item;
      const evidence = item ?? listed ?? final;
      const refs = claims.get(id) ?? [];
      const hints = unscoped.get(id) ?? [];
      const owners = new Set([...refs, ...hints].map(({ podId }) => podId));
      const reasons = new Set(invalid);
      const changed = first && last && listed?.fingerprint !== final?.fingerprint;
      if (changed) {
        discoveryIssues.add('docker-observation-changed');
        reasons.add('docker-observation-changed');
      }
      const ownerConflict =
        evidence?.conflict ||
        owners.size > 1 ||
        (owners.size > 0 && (evidence?.foreign || (evidence?.pod && !owners.has(evidence.pod))));
      const conflict =
        ownerConflict ||
        first?.duplicates.has(id) ||
        last?.duplicates.has(id) ||
        (listed && item && listed.fingerprint !== item.fingerprint) ||
        (listed && sample?.failure === 'absence-unverified');
      if (conflict) {
        reasons.add('conflicting-evidence');
        exactIssues.add('conflicting-evidence');
      }
      if (sample?.failure) reasons.add(sample.failure);
      if (!sample) reasons.add('incomplete-coverage');
      const unsettled = refs.some((ref) => ref.unsettled);
      if (unsettled) reasons.add('mutation-in-flight');
      const state =
        conflict || changed || invalid.size || unsettled ? 'unknown' : (item?.state ?? 'unknown');
      const ownership = conflict
        ? 'conflict'
        : changed || invalid.size
          ? 'unknown'
          : item?.foreign && rows && !ledgerIssues.has('read-limit')
            ? 'foreign'
            : item && refs.some((ref) => ref.bound) && !unsettled
              ? 'verified-autopod'
              : evidence?.likely || owners.size
                ? 'potential-autopod'
                : 'unknown';
      if (ownership === 'unknown' || ownership === 'potential-autopod') {
        reasons.add('ownership-unverified');
        exactIssues.add('ownership-unverified');
      }
      if (state === 'unknown') reasons.add('state-unverified');
      resources.push({
        id,
        podClaims: [
          ...new Map(
            refs.flatMap(({ podId, kind }) =>
              podId ? [[JSON.stringify([podId, kind]), { podId, kind }] as const] : [],
            ),
          ).values(),
        ],
        ownership,
        state,
        discovery: listed ? { state: listed.state } : null,
        exact: sample ? { state: item?.state ?? 'unknown', observedAt: sample.at } : null,
        reasons: [...reasons],
      });
    }

    const source = (available: boolean, observedAt: string, issues: Set<RuntimeInventoryReason>) =>
      coverage(
        available ? (issues.size ? 'partial' : 'complete') : 'unavailable',
        available ? observedAt : null,
        issues,
      );
    if (!rows || !first || !last) exactIssues.add('incomplete-coverage');
    const sources = {
      ledger: source(!!rows, ledgerAt, ledgerIssues),
      discovery: source(
        !!first && engineVerified,
        discoveryAt,
        new Set([...discoveryIssues, ...invalid]),
      ),
      exact: source(
        ((ids.length === 0 && !!rows && !!first && !!last) ||
          [...samples.values()].some(({ item }) => item !== undefined)) &&
          engineVerified,
        exactAt,
        new Set([...exactIssues, ...invalid]),
      ),
    };
    const all = Object.values(sources);
    return {
      ...coverage(
        !engineVerified
          ? 'unavailable'
          : all.every((s) => s.status === 'complete')
            ? 'complete'
            : 'partial',
        engineVerified ? discoveryAt : null,
        all.flatMap((s) => s.reasons),
      ),
      scopeId: engineVerified
        ? createHash('sha256')
            .update(JSON.stringify(['docker', engine]))
            .digest('hex')
        : null,
      sources,
      resources: engineVerified ? resources : [],
    };
  };
}
