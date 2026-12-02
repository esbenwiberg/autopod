-- NULL is legacy/unknown. Never infer quiescence from a missing container
-- or an instantaneous bridge 404. The bridge name is deterministic from id.
ALTER TABLE isolated_reviewer_runs ADD COLUMN bridge_create_state TEXT
  CHECK (bridge_create_state IN ('not_started','outstanding','returned','refused'));
