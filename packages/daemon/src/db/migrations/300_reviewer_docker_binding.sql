-- Only a positive observation during local reviewer creation can set this.
-- An old container ID, cleanup result, or operator reconciliation is not an engine binding.
ALTER TABLE isolated_reviewer_runs ADD COLUMN docker_resource_key TEXT;

CREATE TRIGGER reviewer_docker_binding_immutable BEFORE UPDATE OF
  id,pod_id,lifecycle_generation,configuration_digest,execution_target,container_id,docker_resource_key,created_at
  ON isolated_reviewer_runs WHEN OLD.docker_resource_key IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'bound reviewer allocation is immutable'); END;

CREATE TRIGGER reviewer_docker_binding_no_delete BEFORE DELETE ON isolated_reviewer_runs
  WHEN OLD.docker_resource_key IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'bound reviewer allocation is immutable'); END;

-- REPLACE can bypass delete triggers when SQLite recursive_triggers is off.
CREATE TRIGGER reviewer_docker_binding_no_replace BEFORE INSERT ON isolated_reviewer_runs
  WHEN EXISTS (SELECT 1 FROM isolated_reviewer_runs WHERE id=NEW.id AND docker_resource_key IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'bound reviewer allocation is immutable'); END;
