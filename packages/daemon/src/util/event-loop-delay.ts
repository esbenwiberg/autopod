import { performance } from 'node:perf_hooks';
import type { Logger } from 'pino';

const INTERVAL_MS = 1_000;
const WARN_LATE_MS = 2_000;

interface Sample {
  now: number;
  active: number;
  idle: number;
  processCpuUs: number;
  threadCpuUs?: number;
}

function sample(): Sample {
  const { active, idle } = performance.eventLoopUtilization();
  const cpu = process.cpuUsage();
  // Node versions without per-thread accounting can still report process CPU.
  const thread = process.threadCpuUsage?.();
  return {
    now: performance.now(),
    active,
    idle,
    processCpuUs: cpu.user + cpu.system,
    threadCpuUs: thread && thread.user + thread.system,
  };
}

/** Report delayed timers without inferring host sleep or changing recovery decisions. */
export function startEventLoopDelayMonitor(logger: Logger, read = sample): () => void {
  let previous: Sample | undefined;
  function tick() {
    const last = previous;
    try {
      previous = read();
    } catch {
      // Discard the interval if OS accounting failed. Never join disjoint samples.
      previous = undefined;
      return;
    }
    if (!last) return;
    const elapsedMs = Math.round(previous.now - last.now);
    const timerLateMs = elapsedMs - INTERVAL_MS;
    if (timerLateMs < WARN_LATE_MS) return;

    logger.warn(
      {
        component: 'daemon-event-loop',
        intervalMs: INTERVAL_MS,
        elapsedMs,
        timerLateMs,
        activeMs: Math.round(previous.active - last.active),
        idleMs: Math.round(previous.idle - last.idle),
        processCpuMs: Math.round((previous.processCpuUs - last.processCpuUs) / 1000),
        ...(previous.threadCpuUs !== undefined &&
          last.threadCpuUs !== undefined && {
            mainThreadCpuMs: Math.round((previous.threadCpuUs - last.threadCpuUs) / 1000),
          }),
      },
      'Daemon event loop timer delayed',
    );
  }
  tick();
  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
