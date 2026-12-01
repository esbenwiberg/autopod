import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';

/** A durable receipt shared by a supervisor and its sequential restart processes. */
export function openGoalQualificationReceipt(path: string, mode: 'create' | 'append') {
  // The supervisor must retain O_APPEND even on exclusive create. Its file
  // offset does not move when a child appends through a separate descriptor.
  const fd = openSync(path, mode === 'create' ? 'ax' : 'a', 0o600);
  return {
    record(event: Record<string, unknown>) {
      writeSync(fd, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
      fsyncSync(fd);
    },
    close() {
      closeSync(fd);
    },
  };
}
