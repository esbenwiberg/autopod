import { createHash } from 'node:crypto';
import type {
  RuntimeInventoryCollectorV1,
  RuntimeInventoryCoverage,
  RuntimeInventoryExactObservation,
  RuntimeInventoryObservation,
  RuntimeInventoryReason,
  RuntimeInventoryReportV1,
  RuntimeInventoryResource,
} from '@autopod/shared';
import { type RuntimeClaim, runtimeClaimLimit } from './runtime-inventory-ledger.js';

const resourceId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const exactId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxAgeMs = 10_000;
const discoveryLimit = 512;
const exactLimit = 128;
const iso = (ms: number) => new Date(ms).toISOString();
const coverage = (
  status: RuntimeInventoryCoverage['status'],
  observedAt: string | null,
  ...reasons: RuntimeInventoryReason[]
): RuntimeInventoryCoverage => ({ status, observedAt, reasons });
const append = <T>(map: Map<string, T[]>, id: string, value: T) => {
  const existing = map.get(id);
  if (existing) existing.push(value);
  else map.set(id, [value]);
};

interface ExactSample {
  observed: RuntimeInventoryExactObservation;
  observedAt: string;
}

function classify(
  id: string,
  listings: RuntimeInventoryObservation[],
  sample: ExactSample | undefined,
  claims: RuntimeClaim[],
  unsettled: boolean,
  stale: boolean,
  requireUnambiguousForeign: boolean,
): RuntimeInventoryResource {
  const reasons = new Set<RuntimeInventoryReason>();
  const listed = listings[0];
  const exact = sample?.observed;
  const found = exact?.kind === 'present' ? exact.resource : undefined;
  const observed = found ?? listed;
  const podClaims = claims
    .filter((claim): claim is RuntimeClaim & { podId: string } => claim.podId !== null)
    .map(({ podId, kind }) => ({ podId, kind }));
  const owners = new Set(podClaims.map(({ podId }) => podId));
  const ownerConflict =
    owners.size > 1 ||
    (requireUnambiguousForeign &&
      observed?.ownerHint === 'foreign' &&
      (observed.podIdHint !== null || observed.managedExecution)) ||
    (listed &&
      found &&
      (listed.podIdHint !== found.podIdHint ||
        listed.ownerHint !== found.ownerHint ||
        listed.managedExecution !== found.managedExecution)) ||
    (owners.size > 0 &&
      observed &&
      (observed.ownerHint === 'foreign' ||
        (observed.podIdHint !== null && !owners.has(observed.podIdHint))));
  const evidenceConflict =
    listings.length > 1 ||
    (listed && exact?.kind === 'absent') ||
    (listed && found && listed.state !== found.state);

  let ownership: RuntimeInventoryResource['ownership'] = 'unknown';
  if (ownerConflict || listings.length > 1) {
    ownership = 'conflict';
  } else if (observed?.ownerHint === 'foreign') {
    ownership = 'foreign';
  } else if (
    found?.ownerHint === 'autopod' &&
    !found.managedExecution &&
    !stale &&
    claims.some(({ podId, bound }) => bound && podId && podId === found.podIdHint)
  ) {
    ownership = 'verified-autopod';
  } else if (observed?.ownerHint === 'autopod' || owners.size) {
    ownership = 'potential-autopod';
  }
  if (observed && (ownership === 'unknown' || ownership === 'potential-autopod'))
    reasons.add('ownership-unverified');

  const exactState = exact?.kind === 'absent' ? 'gone' : (found?.state ?? 'unknown');
  let state: RuntimeInventoryResource['state'] = exact ? exactState : (listed?.state ?? 'unknown');
  if (exact?.kind === 'absent') reasons.add('exact-not-found');
  if (exact?.kind === 'unverified') reasons.add(exact.reason);
  if (ownerConflict || evidenceConflict) reasons.add('conflicting-evidence');
  if (unsettled) reasons.add('mutation-in-flight');
  if (stale) reasons.add('stale-evidence');
  if (ownerConflict || evidenceConflict || stale) state = 'unknown';
  if (state === 'unknown') reasons.add('state-unverified');
  return {
    id,
    podClaims: [...new Map(podClaims.map((claim) => [JSON.stringify(claim), claim])).values()],
    ownership,
    state,
    discovery: listed ? { state: listed.state } : null,
    exact: sample ? { state: exactState, observedAt: sample.observedAt } : null,
    reasons: [...reasons],
  };
}

export function createRuntimeInventory(options: {
  azure?: { scope: string; collector: RuntimeInventoryCollectorV1<AbortSignal> };
  docker?: () => Promise<RuntimeInventoryReportV1['docker']>;
  readClaims(scope: string): RuntimeClaim[];
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let inFlight: Promise<RuntimeInventoryReportV1> | undefined;

  async function collect(recheckDiscovery = false): Promise<RuntimeInventoryReportV1> {
    const started = now();
    const configured = options.azure;
    const unsupported = coverage('unsupported', null, 'not-configured');
    const report: RuntimeInventoryReportV1 = {
      version: 1,
      generatedAt: iso(started),
      expiresAt: iso(started + maxAgeMs),
      azure: {
        scopeId: configured ? createHash('sha256').update(configured.scope).digest('hex') : null,
        sources: { ledger: unsupported, discovery: unsupported, exact: unsupported },
        resources: [],
      },
      docker: coverage('unsupported', null, 'observer-not-wired'),
      restart: {
        status: 'unsupported',
        reasons: ['unsupported-topology', 'restart-fences-unverified'],
      },
    };
    if (!configured) return report;
    const { scope, collector } = configured;
    const signal = AbortSignal.timeout(8_000);
    const { sources } = report.azure;
    const claims = new Map<string, RuntimeClaim[]>();
    let rows: RuntimeClaim[] | undefined;
    try {
      const observedAt = iso(now());
      rows = options.readClaims(scope);
      const issues = new Set<RuntimeInventoryReason>();
      if (rows.length > runtimeClaimLimit) issues.add('read-limit');
      const unscoped: RuntimeClaim[] = [];
      for (const claim of rows.slice(0, runtimeClaimLimit)) {
        if (!claim.scoped) unscoped.push(claim);
        else if (
          !claim.id ||
          !exactId.test(claim.id) ||
          (claim.podId !== null && !resourceId.test(claim.podId))
        )
          issues.add('invalid-identity');
        else append(claims, claim.id, claim);
      }
      for (const claim of unscoped) {
        const scoped = claim.id ? claims.get(claim.id) : undefined;
        if (scoped?.some(({ scoped, podId }) => scoped && podId === claim.podId))
          scoped.push(claim);
        else issues.add('unscoped-claim');
      }
      sources.ledger = coverage(issues.size ? 'partial' : 'complete', observedAt, ...issues);
    } catch {
      sources.ledger = coverage('unavailable', null, 'read-failed');
    }

    const byPod = new Map<string, string[]>();
    for (const [id, refs] of claims) {
      for (const podId of new Set(refs.map((ref) => ref.podId))) {
        if (podId) append(byPod, podId, id);
      }
    }
    const unsettled = new Set<string>();
    const checkMutations = () => {
      for (const [podId, ids] of byPod) {
        if (collector.mutationInFlight(podId, ids)) for (const id of ids) unsettled.add(id);
      }
    };
    checkMutations();

    const listings = new Map<string, RuntimeInventoryObservation[]>();
    const discoveryAt = iso(now());
    let firstDiscovery: string | undefined;
    const fingerprint = (rows: RuntimeInventoryObservation[]) =>
      JSON.stringify(rows.map((row) => JSON.stringify(row)).sort());
    try {
      const found = await collector.discover(signal);
      signal.throwIfAborted();
      if (recheckDiscovery) firstDiscovery = fingerprint(found);
      const issues = new Set<RuntimeInventoryReason>();
      if (found.length > discoveryLimit) issues.add('read-limit');
      for (const item of found.slice(0, discoveryLimit)) {
        if (!resourceId.test(item.id)) {
          issues.add('invalid-identity');
          continue;
        }
        // Azure UUID identities are case insensitive for joining. Exact GETs use durable IDs.
        const id = exactId.test(item.id.toLowerCase()) ? item.id.toLowerCase() : item.id;
        if (listings.has(id)) issues.add('conflicting-evidence');
        append(listings, id, item);
      }
      sources.discovery = coverage(issues.size ? 'partial' : 'complete', discoveryAt, ...issues);
    } catch {
      sources.discovery = coverage(
        'unavailable',
        null,
        signal.aborted ? 'deadline-exceeded' : 'read-failed',
      );
    }

    const samples = new Map<string, ExactSample>();
    const exactIssues = new Set<RuntimeInventoryReason>();
    // Prioritize current claims over historical allocations when the budget is exhausted.
    const ids = [...new Set([...claims.keys(), ...(recheckDiscovery ? listings.keys() : [])])]
      .filter((id) => !recheckDiscovery || exactId.test(id))
      .sort(
        (a, b) =>
          Number(claims.get(b)?.some((c) => c.kind === 'current')) -
            Number(claims.get(a)?.some((c) => c.kind === 'current')) || a.localeCompare(b),
      );
    if (recheckDiscovery && [...listings.keys()].some((id) => !exactId.test(id)))
      exactIssues.add('invalid-identity');
    const exactAt = iso(now());
    if (ids.length > exactLimit) exactIssues.add('read-limit');
    for (
      let offset = 0;
      offset < Math.min(ids.length, exactLimit) && !signal.aborted;
      offset += 4
    ) {
      await Promise.all(
        ids.slice(offset, offset + 4).map(async (id) => {
          const observedAt = iso(now());
          try {
            const observed = await collector.observe(id, signal);
            signal.throwIfAborted();
            if (observed.kind === 'unverified') exactIssues.add(observed.reason);
            if (observed.kind === 'present' && observed.resource.state === 'unknown')
              exactIssues.add('state-unverified');
            samples.set(id, { observed, observedAt });
          } catch {
            exactIssues.add(signal.aborted ? 'deadline-exceeded' : 'read-failed');
          }
        }),
      );
    }
    if (signal.aborted && samples.size < ids.length) exactIssues.add('deadline-exceeded');
    const exactStatus = exactIssues.size ? (samples.size ? 'partial' : 'unavailable') : 'complete';
    sources.exact = rows
      ? coverage(exactStatus, exactStatus === 'unavailable' ? null : exactAt, ...exactIssues)
      : coverage('unavailable', null, 'incomplete-coverage');

    if (recheckDiscovery && firstDiscovery !== undefined) {
      try {
        const final = await collector.discover(signal);
        signal.throwIfAborted();
        if (fingerprint(final) !== firstDiscovery)
          sources.discovery = coverage('partial', discoveryAt, 'conflicting-evidence');
      } catch {
        sources.discovery = coverage('unavailable', null, 'read-failed');
      }
    }
    checkMutations();
    if (rows) {
      try {
        if (JSON.stringify(options.readClaims(scope)) !== JSON.stringify(rows)) {
          sources.ledger.status = 'partial';
          sources.ledger.reasons.push('conflicting-evidence');
        }
      } catch {
        sources.ledger.status = 'partial';
        sources.ledger.reasons.push('read-failed');
      }
    }

    const finished = now();
    const stale = finished >= started + maxAgeMs || finished < started;
    if (stale) {
      for (const source of Object.values(sources)) {
        if (source.status === 'complete') source.status = 'partial';
        if (source.observedAt) source.reasons.push('stale-evidence');
      }
    }
    for (const id of [...new Set([...listings.keys(), ...claims.keys()])].sort()) {
      const refs = claims.get(id) ?? [];
      const sample = samples.get(id);
      const resource = classify(
        id,
        listings.get(id) ?? [],
        sample,
        refs,
        unsettled.has(id) || refs.some((ref) => ref.unsettled),
        stale,
        recheckDiscovery,
      );
      if (refs.length && !sample) {
        resource.state = 'unknown';
        resource.reasons.push('incomplete-coverage');
      }
      report.azure.resources.push(resource);
    }
    const restartReasons = new Set(report.restart.reasons);
    const block = (reason: RuntimeInventoryReason) => {
      report.restart.status = 'blocked';
      restartReasons.add(reason);
    };
    if (Object.values(sources).some((source) => source.status !== 'complete'))
      block('incomplete-coverage');
    for (const resource of report.azure.resources) {
      if (['running', 'starting', 'waking'].includes(resource.state)) block('execution-active');
      if (resource.state === 'unknown' || resource.state === 'deleting') block('state-unverified');
      for (const reason of resource.reasons) {
        if (
          reason === 'mutation-in-flight' ||
          reason === 'conflicting-evidence' ||
          reason === 'stale-evidence'
        )
          block(reason);
      }
    }
    report.generatedAt = iso(finished);
    report.restart.reasons = [...restartReasons];
    return report;
  }

  // Bound aggregate provider load across concurrently polling operator clients.
  async function collectReport() {
    if (!options.docker) return collect();
    const [report, docker] = await Promise.all([collect(), options.docker()]);
    report.docker = docker;
    report.generatedAt = iso(now());
    const reasons = new Set(report.restart.reasons);
    if (docker.status !== 'complete') reasons.add('incomplete-coverage');
    for (const row of docker.resources ?? []) {
      if (row.ownership === 'foreign') continue;
      if (row.state === 'running' || row.state === 'starting') reasons.add('execution-active');
      if (row.state === 'unknown' || row.state === 'deleting') reasons.add('state-unverified');
    }
    if (
      reasons.has('incomplete-coverage') ||
      reasons.has('execution-active') ||
      reasons.has('state-unverified')
    )
      report.restart.status = 'blocked';
    report.restart.reasons = [...reasons];
    return report;
  }

  const report = () => {
    inFlight ??= collectReport().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
  // The same bounded provider reads, without the public single-flight report.
  return Object.assign(report, { observeAzure: async () => (await collect(true)).azure });
}
