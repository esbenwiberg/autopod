CREATE TABLE named_runner_enrollments (
  generation INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL UNIQUE,
  credential_digest BLOB NOT NULL UNIQUE CHECK(length(credential_digest) = 32),
  label TEXT NOT NULL,
  capabilities_json TEXT NOT NULL CHECK(json_valid(capabilities_json)),
  enrolled_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE named_runner_challenges (
  challenge_digest BLOB PRIMARY KEY NOT NULL CHECK(length(challenge_digest) = 32),
  device_id TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
