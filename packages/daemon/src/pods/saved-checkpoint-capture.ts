import type { Pod } from '@autopod/shared';
import type Database from 'better-sqlite3';
import type { WorkspaceCheckpointResult } from '../worktrees/sandbox-workspace-checkpoint.js';
import {
  type SavedCheckpointObjects,
  verifySavedCheckpointObjects,
} from '../worktrees/saved-checkpoint-checkout.js';
import { unpublishedSandboxSourceBase } from './sandbox-checkpoint-policy.js';

interface Producer {
  taskId: string;
  executionId: string;
  runId: string;
  generation: number;
  cycle: number;
  allocationId: string;
  resourceScope: string;
  launchDigest: string;
  branch: string;
  base: string;
}

/** A producer observation only. This does not certify settlement, host registration or admission. */
interface CaptureEvidence extends Omit<Producer, 'base' | 'branch'>, SavedCheckpointObjects {
  version: 1;
}
export interface SavedCheckpointCapture extends CaptureEvidence {
  recordedAt: string;
}

export interface CapturedSavedCheckpoint {
  evidence: CaptureEvidence;
  /** Recheck inside the same SQLite transaction as the checkpoint/capture insert. */
  isCurrent(): boolean;
}

export type SavedCheckpointWitness = (
  result: WorkspaceCheckpointResult,
) => Promise<CapturedSavedCheckpoint | null>;

export type CaptureSavedCheckpoint = (
  podId: string,
  assertCurrent: () => void,
) => SavedCheckpointWitness | undefined;

export function createSavedCheckpointCaptureWitness(
  db: Database.Database,
  readPod: (podId: string) => Pod,
  readSandboxScope: () => string | undefined,
): CaptureSavedCheckpoint {
  const exactRun =
    db.prepare(`SELECT t.task_id AS taskId,t.execution_id AS executionId,r.id AS runId
    FROM task_executions t JOIN task_agent_runs r ON r.pod_id=t.pod_id
    WHERE t.pod_id=? AND t.parent_pod_id IS NULL AND r.generation=? AND r.cycle=?
      AND json_extract(r.binding,'$.version')=2
      AND json_extract(r.binding,'$.resource.executionTarget')='sandbox'
      AND json_extract(r.binding,'$.resource.containerId')=?`);
  function read(podId: string) {
    const pod = readPod(podId);
    const base = unpublishedSandboxSourceBase(pod);
    const cycle = pod.finalization?.cycle;
    if (
      !base ||
      !pod.containerId ||
      !pod.worktreePath ||
      !cycle ||
      pod.finalization?.generation !== pod.lifecycleGeneration ||
      !pod.launchConfigDigest ||
      !/^[a-f0-9]{64}$/.test(pod.launchConfigDigest) ||
      (pod.options.output ?? pod.outputMode) !== 'pr' ||
      pod.requireSidecars.length > 0 ||
      Object.keys(pod.sidecarContainerIds ?? {}).length > 0
    )
      return null;
    const resourceScope = readSandboxScope();
    if (!resourceScope) return null;
    const run = exactRun.get(podId, pod.lifecycleGeneration, cycle, pod.containerId) as
      | Pick<Producer, 'taskId' | 'executionId' | 'runId'>
      | undefined;
    if (!run) return null;
    return {
      binding: {
        ...run,
        generation: pod.lifecycleGeneration,
        cycle,
        allocationId: pod.containerId,
        resourceScope,
        launchDigest: pod.launchConfigDigest,
        branch: pod.branch,
        base,
      } satisfies Producer,
      // Path comparison fences producer drift; do not treat it as ownership evidence.
      worktreePath: pod.worktreePath,
    };
  }
  return (podId, assertCurrent) => {
    assertCurrent();
    const original = read(podId);
    if (!original) return;
    const identity = JSON.stringify(original);
    const isCurrent = () => {
      assertCurrent();
      return JSON.stringify(read(podId)) === identity;
    };
    return async (result: WorkspaceCheckpointResult): Promise<CapturedSavedCheckpoint | null> => {
      if (
        !result.objectStore ||
        result.error ||
        !result.transferVerified ||
        !result.bundleVerified ||
        !result.hostImported ||
        !result.lineageVerified ||
        !result.promoted ||
        !result.materialized ||
        result.sourceHead !== result.snapshotCommit ||
        result.sourceTree !== result.snapshotTree ||
        !isCurrent()
      )
        return null;
      const evidence: CaptureEvidence = {
        version: 1,
        ...original.binding,
        podId,
        sequence: result.sequence,
        objectStore: result.objectStore,
        ref: result.quarantineRef,
        head: result.snapshotCommit,
        tree: result.snapshotTree,
      };
      try {
        await verifySavedCheckpointObjects(evidence, assertCurrent);
      } catch {
        // Missing/moved Git bytes cannot become producer evidence. Existing
        // checkpoint semantics are unchanged; still surface lost source authority.
        assertCurrent();
        return null;
      }
      return isCurrent() ? { evidence, isCurrent } : null;
    };
  };
}

/** An exact historical read. The mutable workspace projection is never a fallback. */
export function readSavedCheckpointCapture(db: Database.Database, podId: string, sequence: number) {
  const row = db
    .prepare(`SELECT evidence FROM saved_checkpoint_captures WHERE pod_id=? AND sequence=?`)
    .get(podId, sequence) as { evidence: string } | undefined;
  return row ? (JSON.parse(row.evidence) as SavedCheckpointCapture) : null;
}
