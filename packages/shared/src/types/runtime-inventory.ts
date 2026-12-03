export type RuntimeInventoryState =
  | 'running'
  | 'starting'
  | 'waking'
  | 'stopped'
  | 'deleting'
  | 'gone'
  | 'unknown';

export type RuntimeInventoryReason =
  | 'not-configured'
  | 'observer-not-wired'
  | 'unsupported-topology'
  | 'read-failed'
  | 'deadline-exceeded'
  | 'read-limit'
  | 'unscoped-claim'
  | 'invalid-identity'
  | 'stale-evidence'
  | 'exact-not-found'
  | 'absence-unverified'
  | 'conflicting-evidence'
  | 'ownership-unverified'
  | 'state-unverified'
  | 'mutation-in-flight'
  | 'execution-active'
  | 'incomplete-coverage'
  | 'docker-engine-unverified'
  | 'docker-engine-changed'
  | 'docker-observation-changed'
  | 'restart-fences-unverified';

export interface RuntimeInventoryCoverage {
  status: 'complete' | 'partial' | 'unavailable' | 'unsupported';
  observedAt: string | null;
  reasons: RuntimeInventoryReason[];
}

export interface RuntimeInventoryResource {
  id: string;
  podClaims: { podId: string; kind: 'current' | 'archived' | 'historical' | 'disposal' }[];
  ownership: 'verified-autopod' | 'potential-autopod' | 'foreign' | 'unknown' | 'conflict';
  state: RuntimeInventoryState;
  discovery: { state: RuntimeInventoryState } | null;
  exact: { state: RuntimeInventoryState; observedAt: string } | null;
  reasons: RuntimeInventoryReason[];
}

export interface RuntimeInventoryReportV1 {
  version: 1;
  generatedAt: string;
  expiresAt: string;
  azure: {
    scopeId: string | null;
    sources: {
      ledger: RuntimeInventoryCoverage;
      discovery: RuntimeInventoryCoverage;
      exact: RuntimeInventoryCoverage;
    };
    resources: RuntimeInventoryResource[];
  };
  docker: RuntimeInventoryCoverage & Partial<RuntimeInventoryReportV1['azure']>;
  restart: {
    status: 'blocked' | 'unsupported';
    reasons: RuntimeInventoryReason[];
  };
}

/** Collector input to report assembly. Provider labels must be reduced to these hints. */
export interface RuntimeInventoryObservation {
  id: string;
  state: Exclude<RuntimeInventoryState, 'gone'>;
  ownerHint: 'autopod' | 'foreign' | 'unknown';
  podIdHint: string | null;
  managedExecution: boolean;
}

export type RuntimeInventoryExactObservation<Resource = RuntimeInventoryObservation> =
  | { kind: 'present'; resource: Resource }
  | { kind: 'absent' }
  | { kind: 'unverified'; reason: 'absence-unverified' | 'invalid-identity' };

/** A collector is bound at daemon composition to one provider namespace. */
export interface RuntimeInventoryCollectorV1<Signal> {
  version: 1;
  discover(signal: Signal): Promise<RuntimeInventoryObservation[]>;
  observe(id: string, signal: Signal): Promise<RuntimeInventoryExactObservation>;
  mutationInFlight(podId: string, ids: string[]): boolean;
}
