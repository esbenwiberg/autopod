import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { sandboxGoalProcess, sandboxGoalSupervisor } from './sandbox-goal-process.js';

// The Linux fixture makes the relay and worker real OS processes. Only the
// privilege drop is substituted so CI does not need root or a provider account.
const proof = String.raw`
import json, os, pathlib, signal, subprocess, sys, time
root=pathlib.Path(sys.argv[1]); script=root/'supervisor.py'
process=subprocess.Popen([sys.executable,'-I',str(script)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
try:
    import selectors
    ready=selectors.DefaultSelector()
    ready.register(process.stdout,selectors.EVENT_READ)
    assert ready.select(3), 'no output from relay'
    assert process.stdout.readline() == b'READY\n'
    # Model a provider dropping the whole exec relay process group, not just a cooperative close.
    os.killpg(process.pid, signal.SIGKILL)
    assert process.wait(timeout=3) == -signal.SIGKILL
    state=root/'state.json'
    assert json.loads(state.read_text())['observedExit'] is False
    (root/'stop').touch()
    deadline=time.monotonic()+5
    while time.monotonic()<deadline:
        evidence=json.loads(state.read_text())
        if evidence['observedExit']:
            assert evidence['childStarted'] is True
            assert evidence['exitCode'] in (-15,-9)
            break
        time.sleep(0.05)
    else: raise AssertionError('no independent child exit receipt')
finally:
    (root/'stop').touch()
    if process.poll() is None: process.kill(); process.wait()
`;

it.skipIf(process.platform !== 'linux' && !process.env.AUTOPOD_GOAL_LINUX_TEST_IMAGE)(
  'leaves a recoverable supervisor when the streaming process group is killed',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'autopod-stream-detach-'));
    try {
      const identity = sandboxGoalProcess('fixture', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      const sandboxDir = '/.goal-detach-fixture';
      const inDocker = process.platform !== 'linux' && !!process.env.AUTOPOD_GOAL_LINUX_TEST_IMAGE;
      const dir = inDocker ? sandboxDir : root;
      const script = sandboxGoalSupervisor(
        identity,
        ['python3', '-u', '-c', 'import time;print("READY");time.sleep(30)'],
        dir,
        {},
        true,
      )
        .replace("root=pathlib.Path(spec['root'])", `root=pathlib.Path(${JSON.stringify(dir)})`)
        .replace('os.geteuid()!=0 or ', '')
        .replace('root.stat().st_uid!=0', 'root.stat().st_uid!=os.getuid()')
        .replace('os.setgroups([]);os.setgid(1000);os.setuid(1000)', 'pass');
      writeFileSync(join(root, 'supervisor.py'), script, { mode: 0o700 });
      const image = process.env.AUTOPOD_GOAL_LINUX_TEST_IMAGE;
      if (inDocker && image) {
        const container = spawnSync(
          'docker',
          [
            'run',
            '--rm',
            '--network',
            'none',
            '--user',
            '0:0',
            '--mount',
            `type=bind,src=${root},dst=${dir}`,
            '--entrypoint',
            '/usr/bin/python3',
            image,
            '-I',
            '-c',
            proof,
            dir,
          ],
          { timeout: 12_000, encoding: 'utf8' },
        );
        expect(container.status, container.stderr).toBe(0);
        return;
      }
      const child = spawn('python3', ['-I', '-c', proof, dir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const output: Buffer[] = [];
      child.stderr.on('data', (data) => output.push(data));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      expect(code, Buffer.concat(output).toString()).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  15_000,
);
