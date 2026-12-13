import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspaceFileObserver } from '../packages/daemon/src/pods/workspace-file-observer.ts';

const PATH = 'src/tracked.txt';
const FINGERPRINT = `100644:${'a'.repeat(40)}`;

const manifest = (files) =>
  JSON.stringify({
    version: 1,
    files,
    complete: true,
    capture: { start: 1, end: 2, clockStart: 1, clockEnd: 2 },
  });

test('final empty manifest emits one workspace delete for a tracked file', async () => {
  const outputs = [manifest([[PATH, FINGERPRINT]]), manifest([])];
  let execCalls = 0;
  const containerManager = {
    async execInContainer() {
      execCalls += 1;
      const stdout = outputs.shift();
      assert.notEqual(stdout, undefined, 'unexpected extra snapshot');
      return { exitCode: 0, stdout, stderr: '' };
    },
  };

  const events = [];
  let unavailableCalls = 0;
  const observer = createWorkspaceFileObserver({
    containerManager,
    containerId: 'fake-container',
    isCurrent: () => true,
    emit: (event) => events.push(event),
    unavailable: () => {
      unavailableCalls += 1;
    },
  });

  await observer.start();
  assert.equal(observer.active, true);
  assert.deepEqual(events, []);

  await observer.finish();

  assert.equal(execCalls, 2);
  assert.equal(unavailableCalls, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'file_change');
  assert.equal(events[0].path, PATH);
  assert.equal(events[0].action, 'delete');
  assert.equal(events[0].source, 'workspace');
});
