-- @execute-whole
-- Forward-only source observations; never populate from workspace_checkpoints.
-- Keep the mutable checkpoint projection and its older writers independent.
CREATE TABLE saved_checkpoint_captures (
  pod_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  evidence TEXT NOT NULL CHECK (
    json_valid(evidence) AND json_extract(evidence,'$.version') IS 1
    AND json_extract(evidence,'$.podId') IS pod_id
    AND json_extract(evidence,'$.sequence') IS sequence
  ),
  PRIMARY KEY (pod_id, sequence)
);
CREATE TRIGGER saved_checkpoint_capture_no_replace BEFORE INSERT ON saved_checkpoint_captures
WHEN EXISTS (SELECT 1 FROM saved_checkpoint_captures WHERE pod_id=NEW.pod_id AND sequence=NEW.sequence)
BEGIN SELECT RAISE(ABORT, 'Saved checkpoint capture already exists'); END;
CREATE TRIGGER saved_checkpoint_capture_no_update BEFORE UPDATE ON saved_checkpoint_captures
BEGIN SELECT RAISE(ABORT, 'Saved checkpoint capture is immutable'); END;
CREATE TRIGGER saved_checkpoint_capture_no_delete BEFORE DELETE ON saved_checkpoint_captures
BEGIN SELECT RAISE(ABORT, 'Saved checkpoint capture is immutable'); END;
