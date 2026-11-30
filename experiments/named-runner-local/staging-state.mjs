import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkedResult, jobLaunch, jobSpec } from './job.mjs';
import { digest, privateRoot, requireThat, transaction } from './store.mjs';

export const baseline = '73928abd3900d2cbd8ae1777246d16e926de4876';
export const pinnedJob = Object.freeze(
  jobSpec({
    runner: 'macbook',
    sha: baseline,
    sourceDigest: digest('Gate 2 synthetic source v1'),
  }),
);

export function journal(root, name, initial) {
  const db = new DatabaseSync(join(privateRoot(root), name));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT);
  `);
  db.prepare('INSERT OR IGNORE INTO snapshot VALUES (1, ?)').run(JSON.stringify(initial));
  return {
    update(work) {
      return transaction(db, () => {
        const state = JSON.parse(db.prepare('SELECT body FROM snapshot WHERE id = 1').get().body);
        const before = JSON.stringify(state);
        const result = work(state);
        const after = JSON.stringify(state);
        if (after !== before) db.prepare('UPDATE snapshot SET body = ? WHERE id = 1').run(after);
        return result;
      });
    },
    close: () => db.close(),
  };
}

const opaque = () => randomBytes(32).toString('hex');
const secret = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const exact = (expected, supplied) =>
  supplied &&
  Object.keys(supplied).length === Object.keys(expected).length &&
  Object.entries(expected).every(([key, value]) => supplied[key] === value);
const deviceTarget = (device) => ({ id: device.id, generation: device.generation });

const requestFields = new Map([
  ['pair', ['runner', 'code']],
  ['authenticate', ['deviceId', 'credential']],
  ['claim', ['runner']],
  ['start', ['binding']],
  ['stopped', ['binding']],
  ['result', ['binding', 'bytes']],
  ['release-status', ['binding', 'receipt']],
  ['deleted', ['binding', 'receipt']],
]);

export function stagingController(root, { now = Date.now, fixedJob = pinnedJob } = {}) {
  const real = Boolean(fixedJob.recipe);
  const store = journal(root, real ? 'desktop-tart.sqlite' : 'staging.sqlite', {
    jobs: [],
    sequence: 0,
    ...(real && { fixedJob }),
  });
  if (real) {
    try {
      requireThat(
        store.update((state) => exact(state.fixedJob, fixedJob)),
        'frozen job changed',
      );
    } catch (error) {
      store.close();
      throw error;
    }
  }

  function authorize(state, session) {
    const device = state.device;
    requireThat(
      device &&
        !device.revoked &&
        session?.deviceId === device.id &&
        session.generation === device.generation,
      'device session denied',
    );
    return device;
  }

  return {
    close: store.close,
    // Fixture bootstrap via the inherited harness channel. No pairing exchange.
    seedDesktopDevice() {
      return store.update((state) => {
        if (real && state.desktopAuth) {
          requireThat(!state.device.revoked, 'private preview device revoked');
          return state.desktopAuth;
        }
        requireThat(
          (!state.device || state.device.revoked) && !state.offer,
          'fixture requires an empty device slot',
        );
        const credential = opaque();
        const deviceId = randomUUID();
        state.device = { id: deviceId, generation: randomUUID(), hash: digest(credential) };
        const auth = { deviceId, credential };
        if (real) state.desktopAuth = auth;
        return auth;
      });
    },
    admin(request, online) {
      return store.update((state) => {
        switch (request.op) {
          case 'issue': {
            requireThat(
              !real &&
                request.runner === fixedJob.runner &&
                (!state.device || state.device.revoked),
              'runner cannot pair',
            );
            const code = opaque();
            state.offer = { hash: digest(code), expires: now() + 60_000 };
            return { code, expires: state.offer.expires };
          }
          case 'revoke':
            requireThat(state.device?.id === request.deviceId && state.device, 'unknown device');
            state.device.revoked = true;
            return { revoked: true };
          case 'device': {
            if (!state.device) return { device: null };
            const { id, generation, revoked = false } = state.device;
            return { device: { id, generation, revoked } };
          }
          case 'submit': {
            requireThat(
              typeof request.key === 'string' &&
                /^[\w-]{1,80}$/.test(request.key) &&
                exact(fixedJob, request.job),
              'unsupported submission',
            );
            const previous = state.jobs.find(({ key }) => key === request.key);
            if (previous) {
              requireThat(
                previous.target && exact(previous.target, request.target),
                'conflicting submission target',
              );
              return { attempt: previous.attempt };
            }
            const device = state.device;
            requireThat(
              device && !device.revoked && exact(deviceTarget(device), request.target),
              'submission target denied',
            );
            requireThat(state.jobs.length < 64, 'staging journal full');
            const attempt = randomUUID();
            state.jobs.push({
              key: request.key,
              attempt,
              target: deviceTarget(device),
              createdAt: now(),
            });
            return { attempt };
          }
          case 'release': {
            const job = state.jobs.find(({ attempt }) => attempt === request.binding?.attempt);
            requireThat(
              job?.binding && exact(job.binding, request.binding),
              'allocation identity mismatch',
            );
            requireThat(
              job.receipt && job.receipt.receipt === request.receipt && job.stopped,
              'release requires exact receipt and observed stop',
            );
            const device = state.device;
            requireThat(
              device &&
                !device.revoked &&
                exact(deviceTarget(device), job.target) &&
                job.binding.generation === device.generation,
              'device session denied',
            );
            job.released = true;
            return { released: true };
          }
          case 'status': {
            const job = state.jobs.find(({ attempt }) => attempt === request.attempt);
            requireThat(job, 'unknown attempt');
            const device = state.device;
            const active = device && !device.revoked && exact(deviceTarget(device), job.target);
            const availability = active ? (online ? 'online' : 'offline') : 'revoked';
            return {
              sequence: ++state.sequence,
              status: job.receipt ? 'finished' : job.started ? 'running' : 'queued',
              availability,
              target: job.target ?? null,
              outcome: job.receipt ? (job.exit === 0 ? 'passed' : 'failed') : 'pending',
              disk: job.deleted
                ? 'deleted'
                : job.stopped
                  ? 'retained'
                  : real && job.started
                    ? 'unknown'
                    : 'none',
              ...(job.receipt && { receipt: job.receipt.receipt }),
              binding: job.binding,
              startUnresolved: Boolean(job.started && !job.stopped),
              releaseAuthorized: Boolean(job.released),
            };
          }
          case 'attempts':
            return state.jobs.map(({ key, attempt, target, createdAt }) => ({
              key,
              attempt,
              target,
              createdAt,
            }));
          case 'receipt': {
            const job = state.jobs.find(({ attempt }) => attempt === request.attempt);
            requireThat(job?.receipt, 'receipt unavailable');
            return { ...job.receipt, bytes: job.bytes };
          }
          default:
            throw new Error('unknown admin operation');
        }
      });
    },
    runner(request, session) {
      const fields =
        real && request?.op === 'claim' ? ['runner', 'attempt'] : requestFields.get(request?.op);
      requireThat(fields, 'unknown runner operation');
      requireThat(
        Object.keys(request).length === fields.length + 1 &&
          fields.every((field) => Object.hasOwn(request, field)),
        'invalid runner request',
      );
      return store.update((state) => {
        if (request.op === 'pair') {
          requireThat(
            !real &&
              !session &&
              request.runner === pinnedJob.runner &&
              (!state.device || state.device.revoked) &&
              state.offer &&
              now() < state.offer.expires &&
              secret(request.code) &&
              digest(request.code) === state.offer.hash,
            'pairing denied',
          );
          const credential = opaque();
          const deviceId = randomUUID();
          const generation = randomUUID();
          state.device = { id: deviceId, generation, hash: digest(credential) };
          delete state.offer;
          return { deviceId, credential };
        }
        if (request.op === 'authenticate') {
          const device = state.device;
          requireThat(
            !session &&
              device &&
              !device.revoked &&
              request.deviceId === device.id &&
              secret(request.credential) &&
              digest(request.credential) === device.hash,
            'device authentication denied',
          );
          return { deviceId: device.id, generation: device.generation };
        }
        const device = authorize(state, session);
        if (request.op === 'claim') {
          requireThat(request.runner === fixedJob.runner, 'runner identity mismatch');
          const target = deviceTarget(device);
          const pending = state.jobs.filter((job) => !job.deleted);
          const job = pending.find(
            (item) => exact(target, item.target) && (!real || item.attempt === request.attempt),
          );
          if (!job) {
            return { waiting: pending.length ? 'fenced' : 'empty' };
          }
          const launch = jobLaunch(fixedJob);
          job.binding ??= {
            attempt: job.attempt,
            allocation: randomUUID(),
            runner: fixedJob.runner,
            generation: device.generation,
            input: launch.slice('local-check:'.length),
            launch,
            ...(real && { deviceId: device.id }),
          };
          return { binding: job.binding, job: fixedJob };
        }
        const job = state.jobs.find(({ attempt }) => attempt === request.binding?.attempt);
        requireThat(
          job?.binding &&
            exact(job.binding, request.binding) &&
            exact(deviceTarget(device), job.target) &&
            job.binding.generation === device.generation,
          'allocation identity mismatch',
        );
        switch (request.op) {
          case 'start':
            requireThat(!job.started, 'start already recorded; execution may be uncertain');
            requireThat(
              !real || !state.jobs.some((item) => item.started && !item.receipt),
              'another Tart attempt is still in custody without a receipt',
            );
            job.started = true;
            return { granted: true };
          case 'stopped':
            requireThat(job.started && !job.deleted, 'stop evidence denied');
            job.stopped = true;
            return { stopped: true };
          case 'result': {
            requireThat(job.stopped && !job.deleted, 'result requires retained stopped allocation');
            const { exit } = checkedResult(request.bytes, fixedJob, job.binding);
            const hash = digest(request.bytes);
            if (job.receipt) {
              requireThat(
                job.bytes === request.bytes && job.receipt.digest === hash,
                'conflicting result',
              );
              return job.receipt;
            }
            job.bytes = request.bytes;
            job.exit = exit;
            job.receipt = { receipt: job.binding.allocation, digest: hash, state: 'pending' };
            return job.receipt;
          }
          case 'release-status':
            requireThat(job.receipt?.receipt === request.receipt, 'release requires exact receipt');
            return { released: Boolean(job.released), deleted: Boolean(job.deleted) };
          case 'deleted':
            requireThat(
              job.released && job.receipt.receipt === request.receipt,
              'deletion confirmation denied',
            );
            job.deleted = true;
            return { deleted: true };
          default:
            throw new Error('unknown runner operation');
        }
      });
    },
  };
}
