import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspaceFileObserver } from '../packages/daemon/src/pods/workspace-file-observer.ts';

test('finish reports a workspace deletion when the final manifest is empty', async () => {
  const path = 'tracked.txt';
  const snapshots = [[[path, '100644:e69de29bb2d1d6434b8b29ae775ad8c2e48c5391']], []];
  const events = [];
  let errors = 0;
  const observer = createWorkspaceFileObserver({
    containerId: 'test-container',
    containerManager: {
      async execInContainer() {
        const stdout = JSON.stringify({ version: 1, complete: true, files: snapshots.shift() });
        return { exitCode: 0, stdout, stderr: '' };
      },
    },
    isCurrent: () => true,
    emit: (event) => events.push(event),
    unavailable: () => errors++,
  });

  await observer.start();
  assert.deepEqual(events, []);
  await observer.finish();

  assert.equal(errors, 0);
  assert.deepEqual(
    events.map(({ type, path, action, source }) => ({ type, path, action, source })),
    [{ type: 'file_change', path, action: 'delete', source: 'workspace' }],
  );
});
