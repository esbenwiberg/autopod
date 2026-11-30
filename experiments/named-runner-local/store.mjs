import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { jobLaunch, jobSpec } from './job.mjs';

export const runnerIds = ['macbook', 'mini'];
export const fixture = 'hello-linux-v1';
export const fixtureOutput = 'Autopod offline Linux fixture v1\n';
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const fixtureInput = digest(fixture);
export const bodyLimit = 8192;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function privateRoot(path) {
  const root = realpathSync(path);
  const stat = lstatSync(root);
  requireThat(
    root === resolve(path) &&
      stat.isDirectory() &&
      stat.uid === process.getuid() &&
      (stat.mode & 0o777) === 0o700,
    'state root must be a canonical, owned 0700 directory',
  );
  return root;
}

export function openStore(path) {
  const root = privateRoot(path);
  const db = new DatabaseSync(resolve(root, 'custody.sqlite'));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS runners (
      id TEXT PRIMARY KEY, generation TEXT NOT NULL, online INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS attempts (
      attempt TEXT PRIMARY KEY, allocation TEXT UNIQUE NOT NULL,
      runner TEXT NOT NULL, generation TEXT NOT NULL, input TEXT NOT NULL,
      launch TEXT NOT NULL, phase TEXT NOT NULL, lease TEXT, observed INTEGER, seal TEXT,
      disk TEXT, result TEXT,
      cancelled INTEGER NOT NULL DEFAULT 0, released INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS capacity ON attempts(runner)
      WHERE phase NOT IN ('deleted', 'retired');
    CREATE TABLE IF NOT EXISTS imports (
      attempt TEXT PRIMARY KEY REFERENCES attempts(attempt),
      receipt TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, bytes TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state = 'pending')
    );
    CREATE TABLE IF NOT EXISTS desktop_grants (
      attempt TEXT PRIMARY KEY REFERENCES attempts(attempt), device TEXT NOT NULL
    );
  `);
  return { root, db };
}

export function transaction(db, work, { readOnly = false } = {}) {
  db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function identity(row) {
  const { attempt, allocation, runner, generation, input, launch } = row;
  return { attempt, allocation, runner, generation, input, launch };
}

export function exact(db, binding, { allowDeleted = false } = {}) {
  const row = db.prepare('SELECT * FROM attempts WHERE attempt = ?').get(binding.attempt);
  requireThat(
    row && Object.entries(identity(row)).every(([key, value]) => binding[key] === value),
    'allocation identity mismatch',
  );
  const enrollment = db.prepare('SELECT * FROM runners WHERE id = ?').get(row.runner);
  const grant = db.prepare('SELECT device FROM desktop_grants WHERE attempt = ?').get(row.attempt);
  requireThat(grant?.device === binding.deviceId, 'allocation device mismatch');
  requireThat(enrollment?.generation === row.generation, 'runner generation revoked');
  requireThat(
    row.phase !== 'retired' && (allowDeleted || row.phase !== 'deleted'),
    'allocation superseded or deleted',
  );
  return row;
}

export function admission(db, request, launch, job) {
  switch (request.op) {
    case 'enroll': {
      requireThat(runnerIds.includes(request.runner), 'unknown runner');
      const generation = randomUUID();
      db.prepare(`
        INSERT INTO runners VALUES (?, ?, 1)
        ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, online = 1
      `).run(request.runner, generation);
      db.prepare(`
        UPDATE attempts SET phase = 'retired' WHERE runner = ?
        AND phase IN ('reserved', 'stopped', 'deleting')
      `).run(request.runner);
      return { runner: request.runner, generation };
    }
    case 'online': {
      requireThat(typeof request.online === 'boolean', 'invalid availability');
      const updated = db
        .prepare('UPDATE runners SET online = ? WHERE id = ? AND generation = ?')
        .run(Number(request.online), request.runner, request.generation);
      requireThat(updated.changes === 1, 'runner generation revoked');
      return { online: request.online };
    }
    case 'claim': {
      let input = fixtureInput;
      if (job) {
        const spec = jobSpec(job);
        requireThat(
          request.os === 'linux' &&
            request.runner === spec.runner &&
            JSON.stringify(request.job) === JSON.stringify(spec) &&
            launch === jobLaunch(spec),
          'incompatible job dispatch',
        );
        input = launch.slice('local-check:'.length);
      } else {
        requireThat(
          request.os === 'linux' &&
            request.fixture === fixture &&
            !launch.startsWith('local-check:'),
          'incompatible guest',
        );
      }
      requireThat(runnerIds.includes(request.runner), 'unknown runner');
      requireThat(
        typeof request.attempt === 'string' && uuid.test(request.attempt),
        'claim requires a UUID attempt id',
      );
      const enrollment = db.prepare('SELECT * FROM runners WHERE id = ?').get(request.runner);
      requireThat(enrollment?.generation === request.generation, 'runner generation revoked');
      const replay = db.prepare('SELECT * FROM attempts WHERE attempt = ?').get(request.attempt);
      if (replay) {
        requireThat(
          replay.runner === request.runner &&
            replay.generation === request.generation &&
            replay.launch === launch &&
            replay.input === input &&
            !['deleted', 'retired'].includes(replay.phase),
          'attempt identity mismatch or superseded',
        );
        return { binding: identity(replay) };
      }
      if (!enrollment.online) return { waiting: 'offline' };
      const existing = db
        .prepare("SELECT * FROM attempts WHERE runner = ? AND phase NOT IN ('deleted', 'retired')")
        .get(request.runner);
      if (existing) return { waiting: 'busy' };
      const binding = {
        attempt: request.attempt,
        allocation: randomUUID(),
        runner: request.runner,
        generation: request.generation,
        input,
        launch,
      };
      db.prepare(`
        INSERT INTO attempts(attempt, allocation, runner, generation, input, launch, phase)
        VALUES (?, ?, ?, ?, ?, ?, 'reserved')
      `).run(...Object.values(binding));
      return { binding };
    }
    default:
      throw new Error('unknown operation');
  }
}
