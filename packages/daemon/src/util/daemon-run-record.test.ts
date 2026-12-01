import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DaemonRunSample, startDaemonRunRecord } from './daemon-run-record.js';

const GIB = 1024 ** 3;

describe('startDaemonRunRecord', () => {
  let directory: string;
  let file: string;
  let warn: ReturnType<typeof vi.fn>;
  let logger: pino.Logger;
  let now: DaemonRunSample;
  const sample = () => now;

  beforeEach(() => {
    vi.useFakeTimers();
    directory = mkdtempSync(join(tmpdir(), 'autopod-run-record-'));
    file = join(directory, 'autopod.db.daemon-run.json');
    logger = pino({ level: 'silent' });
    warn = vi.fn();
    logger.warn = warn as never;
    now = { now: new Date('2026-12-01T11:00:00.000Z'), rssBytes: GIB, hostMemoryBytes: 16 * GIB };
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  it('reports nothing about a previous run on the first start', () => {
    const record = startDaemonRunRecord({ file, logger, sample });
    expect(record.previousRun).toBeNull();
    expect(record.unexpectedRestart).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    expect(record.health()).toEqual({
      rssBytes: GIB,
      hostMemoryBytes: 16 * GIB,
      previousRun: null,
    });
    record.stop();
  });

  it('recognizes a requested restart', () => {
    const first = startDaemonRunRecord({ file, logger, sample });
    now = { ...now, now: new Date('2026-12-01T11:05:00.000Z') };
    first.markStopRequested();

    const second = startDaemonRunRecord({ file, logger, sample });
    expect(second.previousRun).toMatchObject({
      ended: 'stopped',
      startedAt: '2026-12-01T11:00:00.000Z',
      lastSeenAt: '2026-12-01T11:05:00.000Z',
    });
    expect(second.unexpectedRestart).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    second.stop();
  });

  it('reports a killed process with its last recorded memory', () => {
    const killed = startDaemonRunRecord({ file, logger, sample, intervalMs: 15_000 });
    now = {
      now: new Date('2026-12-01T11:28:40.000Z'),
      rssBytes: 15 * GIB,
      hostMemoryBytes: 16 * GIB,
    };
    vi.advanceTimersByTime(15_000);
    // The process is killed here: no stop request is ever recorded.
    killed.stop();

    const next = startDaemonRunRecord({ file, logger, sample });
    expect(next.previousRun).toEqual({
      ended: 'unexpected',
      startedAt: '2026-12-01T11:00:00.000Z',
      lastSeenAt: '2026-12-01T11:28:40.000Z',
      rssBytes: 15 * GIB,
      hostMemoryBytes: 16 * GIB,
    });
    expect(next.unexpectedRestart).toBe(
      'The previous daemon process ended without a stop request (crash or kill). It was last seen at 2026-12-01T11:28:40.000Z using 15.0 GiB of 16.0 GiB host memory, which points to the host running out of memory.',
    );
    expect(warn).toHaveBeenCalledWith({ previousRun: next.previousRun }, next.unexpectedRestart);
    expect(next.health().previousRun).toEqual(next.previousRun);
    next.stop();
  });

  it('does not suggest memory exhaustion for a crash with ordinary memory use', () => {
    startDaemonRunRecord({ file, logger, sample }).stop();
    const next = startDaemonRunRecord({ file, logger, sample });
    expect(next.unexpectedRestart).toBe(
      'The previous daemon process ended without a stop request (crash or kill). It was last seen at 2026-12-01T11:00:00.000Z using 1.0 GiB of 16.0 GiB host memory.',
    );
    next.stop();
  });

  it('describes only the run immediately before this one', () => {
    startDaemonRunRecord({ file, logger, sample }).stop();
    const afterCrash = startDaemonRunRecord({ file, logger, sample });
    afterCrash.markStopRequested();
    const afterRestart = startDaemonRunRecord({ file, logger, sample });
    expect(afterRestart.previousRun?.ended).toBe('stopped');
    expect(afterRestart.unexpectedRestart).toBeNull();
    afterRestart.stop();
  });

  it('ignores an unreadable record and replaces it', () => {
    writeFileSync(file, '{"pid": "not a run"');
    const record = startDaemonRunRecord({ file, logger, sample });
    expect(record.previousRun).toBeNull();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      pid: process.pid,
      stopRequestedAt: null,
    });
    record.stop();
  });

  it('keeps the daemon running when the record cannot be written', () => {
    const record = startDaemonRunRecord({
      file: join(directory, 'missing', 'daemon-run.json'),
      logger,
      sample,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(() => record.markStopRequested()).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(record.health().rssBytes).toBe(GIB);
  });
});
