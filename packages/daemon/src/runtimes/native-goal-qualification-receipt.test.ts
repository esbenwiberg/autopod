import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openGoalQualificationReceipt } from './native-goal-qualification-receipt.js';

it('retains the child checkpoint when the parent acknowledges exit on its original descriptor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autopod-goal-receipt-'));
  const file = join(dir, 'receipt.jsonl');
  try {
    const parent = openGoalQualificationReceipt(file, 'create');
    try {
      parent.record({ stage: 'claimed' });
      const first = openGoalQualificationReceipt(file, 'append');
      try {
        first.record({ stage: 'checkpoint-persisted' });
      } finally {
        first.close();
      }
      parent.record({ stage: 'checkpoint-process-exited' });
      const next = openGoalQualificationReceipt(file, 'append');
      try {
        next.record({ stage: 'recovered' });
      } finally {
        next.close();
      }
      parent.record({ stage: 'sandbox-deleted' });
    } finally {
      parent.close();
    }
    expect(
      readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).stage),
    ).toEqual([
      'claimed',
      'checkpoint-persisted',
      'checkpoint-process-exited',
      'recovered',
      'sandbox-deleted',
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => openGoalQualificationReceipt(file, 'create')).toThrow('EEXIST');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
