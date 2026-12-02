-- New task provenance and private, bounded source. No FK from the original:
-- its cleanup is independent, and its historical identity survives deletion.
CREATE TABLE independent_recovery_launches (
  request_id TEXT PRIMARY KEY,
  original_pod_id TEXT NOT NULL UNIQUE,
  new_pod_id TEXT NOT NULL UNIQUE,
  actor_scope TEXT NOT NULL,
  decision_digest TEXT NOT NULL,
  launch_digest TEXT NOT NULL,
  provenance TEXT NOT NULL,
  pack BLOB,
  pack_hash TEXT NOT NULL,
  pack_expires_at INTEGER NOT NULL,
  CHECK (pack IS NULL OR length(pack) <= 8388608)
);
