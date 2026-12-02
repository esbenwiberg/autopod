-- Post-merge custody is not an approval, disposal receipt or presence observation.
-- No cascading deletion, expiry or automatic release. Keep the original bindings.
CREATE TABLE delivery_cleanup_holds (
  intent_id TEXT PRIMARY KEY REFERENCES merge_intents(id),
  pod_id TEXT NOT NULL REFERENCES pods(id),
  generation INTEGER NOT NULL,
  publication_id TEXT NOT NULL,
  execution_target TEXT NOT NULL,
  execution_namespace TEXT,
  container_id TEXT,
  sidecar_ids TEXT NOT NULL CHECK (json_valid(sidecar_ids)),
  worktree_path TEXT,
  path_identity TEXT,
  registered_paths TEXT NOT NULL CHECK (json_valid(registered_paths)),
  diagnostic TEXT NOT NULL CHECK (json_valid(diagnostic))
);
CREATE INDEX delivery_cleanup_holds_pod ON delivery_cleanup_holds(pod_id);
CREATE INDEX delivery_cleanup_holds_container ON delivery_cleanup_holds(container_id COLLATE NOCASE);
CREATE TRIGGER delivery_cleanup_hold_no_update BEFORE UPDATE ON delivery_cleanup_holds
BEGIN SELECT RAISE(ABORT, 'Delivery cleanup hold is immutable'); END;
CREATE TRIGGER delivery_cleanup_hold_no_delete BEFORE DELETE ON delivery_cleanup_holds
BEGIN SELECT RAISE(ABORT, 'Delivery cleanup holds have no release operation'); END;

-- Human attribution alone. Deliberately not read by merge, validation, quota,
-- dependency, cleanup, or source-eligibility code.
CREATE TABLE reported_task_deliveries (
  id TEXT PRIMARY KEY,
  pod_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  task_binding TEXT NOT NULL,
  receipt TEXT NOT NULL CHECK (json_valid(receipt)),
  UNIQUE (pod_id, request_key)
);
CREATE TRIGGER reported_task_delivery_no_update BEFORE UPDATE ON reported_task_deliveries
BEGIN SELECT RAISE(ABORT, 'Task delivery attribution is append-only'); END;
CREATE TRIGGER reported_task_delivery_no_delete BEFORE DELETE ON reported_task_deliveries
BEGIN SELECT RAISE(ABORT, 'Task delivery attribution is append-only'); END;
