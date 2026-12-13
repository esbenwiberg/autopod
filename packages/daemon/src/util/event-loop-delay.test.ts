import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startEventLoopDelayMonitor } from './event-loop-delay.js';

describe('daemon event loop delay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('records a late interval once, rebases on recovery and stops at shutdown', () => {
    vi.useFakeTimers();
    const logger = pino({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn');
    let ms = 100;
    const stop = startEventLoopDelayMonitor(logger, () => ({
      now: ms,
      active: ms * 0.9,
      idle: ms * 0.1,
      processCpuUs: ms * 1100,
      threadCpuUs: ms * 800,
    }));
    ms += 1000;
    vi.advanceTimersByTime(1000);
    expect(warn).not.toHaveBeenCalled();
    ms += 27000;
    vi.advanceTimersByTime(1000);
    expect(warn).toHaveBeenCalledWith(
      {
        component: 'daemon-event-loop',
        intervalMs: 1000,
        elapsedMs: 27000,
        timerLateMs: 26000,
        activeMs: 24300,
        idleMs: 2700,
        processCpuMs: 29700,
        mainThreadCpuMs: 21600,
      },
      expect.any(String),
    );
    ms += 1000;
    vi.advanceTimersByTime(1000);
    expect(warn).toHaveBeenCalledTimes(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('discards an unavailable sample without joining disjoint intervals', () => {
    vi.useFakeTimers();
    const logger = pino({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn');
    let ms = 0;
    const stop = startEventLoopDelayMonitor(logger, () => {
      if (ms === 1000) throw new Error('CPU accounting unavailable');
      return { now: ms, active: ms, idle: 0, processCpuUs: 0 };
    });
    ms = 1000;
    vi.advanceTimersByTime(1000);
    ms = 27000;
    vi.advanceTimersByTime(1000);
    expect(warn).not.toHaveBeenCalled();
    ms = 54000;
    vi.advanceTimersByTime(1000);
    expect(warn).toHaveBeenCalledTimes(1);
    stop();
  });

  it('does not attribute process CPU to the main thread if thread metrics are unavailable', () => {
    vi.useFakeTimers();
    const logger = pino({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn');
    let ms = 0;
    const stop = startEventLoopDelayMonitor(logger, () => ({
      now: ms,
      active: ms,
      idle: 0,
      processCpuUs: ms * 50,
    }));
    ms = 34000;
    vi.advanceTimersByTime(1000);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ processCpuMs: 1700 }),
      expect.any(String),
    );
    expect(warn.mock.calls[0]?.[0]).not.toHaveProperty('mainThreadCpuMs');
    stop();
  });
});
