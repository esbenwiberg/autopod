import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { NamedRunnerCapabilities, NamedRunnerInventory } from '@autopod/shared';
import type Database from 'better-sqlite3';

const challengeLifetime = 5 * 60_000;
const maxChallenges = 64;
const maxEnrollments = 1024;
const maxSessions = 32;

const secret = () => randomBytes(32).toString('base64url');
const digest = (purpose: 'challenge' | 'device', value: string) =>
  createHash('sha256').update(purpose).update(':').update(value).digest();
const iso = (value: number | null) => (value === null ? null : new Date(value).toISOString());

interface EnrollmentRow {
  device_id: string;
  generation: number;
  label: string;
  capabilities_json: string;
  enrolled_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

export function createNamedRunnerRegistry(
  db: Database.Database,
  approvedImage: string,
  now: () => number = Date.now,
) {
  const sessions = new Map<string, () => void>();
  const list = db.prepare<[], EnrollmentRow>(`
    SELECT device_id, generation, label, capabilities_json, enrolled_at, last_seen_at, revoked_at
    FROM named_runner_enrollments ORDER BY generation
  `);
  const countEnrollments = db
    .prepare<[], number>('SELECT count(*) FROM named_runner_enrollments')
    .pluck();
  const countChallenges = db
    .prepare<[], number>('SELECT count(*) FROM named_runner_challenges')
    .pluck();
  const prune = db.prepare('DELETE FROM named_runner_challenges WHERE expires_at <= ?');
  const insertChallenge = db.prepare(`
    INSERT INTO named_runner_challenges (challenge_digest, device_id, label, expires_at)
    VALUES (?, ?, ?, ?)
  `);
  const consume = db.prepare<[Buffer, number], { device_id: string; label: string }>(`
    DELETE FROM named_runner_challenges WHERE challenge_digest = ? AND expires_at > ?
    RETURNING device_id, label
  `);
  const insertDevice = db.prepare(`
    INSERT INTO named_runner_enrollments
      (device_id, credential_digest, label, capabilities_json, enrolled_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const getCredential = db
    .prepare<[string], Buffer>(`
    SELECT credential_digest FROM named_runner_enrollments
    WHERE device_id = ? AND revoked_at IS NULL
  `)
    .pluck();
  const touch = db.prepare(
    'UPDATE named_runner_enrollments SET last_seen_at = ? WHERE device_id = ?',
  );
  const rename = db.prepare('UPDATE named_runner_enrollments SET label = ? WHERE device_id = ?');
  const revoke = db.prepare(`
    UPDATE named_runner_enrollments SET revoked_at = coalesce(revoked_at, ?) WHERE device_id = ?
  `);
  const issue = db.transaction((label: string) => {
    const time = now();
    prune.run(time);
    if (
      (countChallenges.get() ?? maxChallenges) >= maxChallenges ||
      (countEnrollments.get() ?? maxEnrollments) >= maxEnrollments
    )
      return null;
    const challenge = secret();
    const deviceId = randomUUID();
    const expiresAt = time + challengeLifetime;
    insertChallenge.run(digest('challenge', challenge), deviceId, label, expiresAt);
    return { deviceId, challenge, expiresAt: new Date(expiresAt).toISOString() };
  });
  const enroll = db.transaction((challenge: string, capabilities: NamedRunnerCapabilities) => {
    const time = now();
    if ((countEnrollments.get() ?? maxEnrollments) >= maxEnrollments)
      return { status: 'full' } as const;
    const grant = consume.get(digest('challenge', challenge), time);
    if (!grant) return { status: 'denied' } as const;
    const deviceId = grant.device_id;
    const credential = secret();
    const result = insertDevice.run(
      deviceId,
      digest('device', credential),
      grant.label,
      JSON.stringify(capabilities),
      time,
    );
    return {
      status: 'enrolled',
      deviceId,
      enrollmentGeneration: Number(result.lastInsertRowid),
      credential,
    } as const;
  });

  return {
    issueChallenge: issue.immediate,
    enroll: enroll.immediate,
    inventory(): NamedRunnerInventory {
      return {
        devices: list.all().map((row) => {
          const capabilities = JSON.parse(row.capabilities_json) as NamedRunnerCapabilities;
          const connected = row.revoked_at === null && sessions.has(row.device_id);
          return {
            deviceId: row.device_id,
            enrollmentGeneration: row.generation,
            label: row.label,
            capabilities,
            enrolledAt: new Date(row.enrolled_at).toISOString(),
            lastSeenAt: iso(row.last_seen_at),
            revokedAt: iso(row.revoked_at),
            connected,
            executionEligible:
              connected &&
              capabilities.imageDigest === approvedImage &&
              capabilities.checks.imageVerified &&
              capabilities.checks.guestBoot,
          };
        }),
      };
    },
    rename(deviceId: string, label: string) {
      return rename.run(label, deviceId).changes > 0;
    },
    revoke(deviceId: string) {
      if (!revoke.run(now(), deviceId).changes) return false;
      const disconnect = sessions.get(deviceId);
      sessions.delete(deviceId);
      disconnect?.();
      return true;
    },
    openSession(deviceId: string, credential: string, disconnect: () => void) {
      const expected = getCredential.get(deviceId);
      if (!expected || !timingSafeEqual(expected, digest('device', credential))) return 'denied';
      if (sessions.has(deviceId)) return 'duplicate';
      if (sessions.size >= maxSessions) return 'full';
      touch.run(now(), deviceId);
      sessions.set(deviceId, disconnect);
      return () => {
        if (sessions.get(deviceId) === disconnect) sessions.delete(deviceId);
      };
    },
    disconnectAll() {
      for (const disconnect of sessions.values()) disconnect();
      sessions.clear();
    },
  };
}

export type NamedRunnerRegistry = ReturnType<typeof createNamedRunnerRegistry>;
