-- @execute-whole
-- No historical enrollment. A receipt here witnesses the actual pre-admission refusal.
CREATE TABLE saved_host_check_refusals (
  pod_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  cycle INTEGER NOT NULL,
  evidence TEXT NOT NULL CHECK (json_valid(evidence)),
  PRIMARY KEY(pod_id,generation,cycle)
);
CREATE TRIGGER saved_host_refusal_no_replace BEFORE INSERT ON saved_host_check_refusals
WHEN EXISTS(SELECT 1 FROM saved_host_check_refusals WHERE pod_id=NEW.pod_id AND generation=NEW.generation AND cycle=NEW.cycle)
BEGIN SELECT RAISE(ABORT,'Saved-host refusal is immutable'); END;
CREATE TRIGGER saved_host_refusal_no_update BEFORE UPDATE ON saved_host_check_refusals
BEGIN SELECT RAISE(ABORT,'Saved-host refusal is immutable'); END;
CREATE TRIGGER saved_host_refusal_no_delete BEFORE DELETE ON saved_host_check_refusals
BEGIN SELECT RAISE(ABORT,'Saved-host refusal is immutable'); END;

CREATE TABLE saved_host_check_events (
  recovery_id TEXT NOT NULL REFERENCES retained_checkpoint_recoveries(id),
  kind TEXT NOT NULL CHECK (kind IN ('prepared','outcome')),
  evidence TEXT NOT NULL CHECK (json_valid(evidence)),
  PRIMARY KEY(recovery_id,kind)
);
CREATE TRIGGER saved_host_outcome_no_replace BEFORE INSERT ON saved_host_check_events
WHEN EXISTS(SELECT 1 FROM saved_host_check_events WHERE recovery_id=NEW.recovery_id AND kind=NEW.kind)
BEGIN SELECT RAISE(ABORT,'Saved-host checks outcome is immutable'); END;
CREATE TRIGGER saved_host_outcome_no_update BEFORE UPDATE ON saved_host_check_events
BEGIN SELECT RAISE(ABORT,'Saved-host checks outcome is immutable'); END;
CREATE TRIGGER saved_host_outcome_no_delete BEFORE DELETE ON saved_host_check_events
BEGIN SELECT RAISE(ABORT,'Saved-host checks outcome is immutable'); END;
-- Never expose a conventional success/release event to an older daemon.
CREATE TRIGGER saved_host_no_legacy_checked BEFORE INSERT ON retained_checkpoint_recovery_events
WHEN NEW.kind='checked' AND EXISTS(SELECT 1 FROM retained_checkpoint_recoveries
 WHERE id=NEW.recovery_id AND json_type(binding,'$.savedHostChecks') IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'Saved-host checks cannot record an ordinary checked event'); END;
