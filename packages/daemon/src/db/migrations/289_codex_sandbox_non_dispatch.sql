-- @execute-whole
-- Positive adapter evidence, not a token observation. Run and attempt history
-- can outlive the pod; retain this receipt across history archival as well.
CREATE TABLE codex_sandbox_non_dispatch (
  run_id TEXT PRIMARY KEY NOT NULL,
  pod_id TEXT NOT NULL,
  provider_ordinal INTEGER NOT NULL CHECK(provider_ordinal > 0),
  boundary TEXT NOT NULL CHECK(boundary IN ('runtime-config','wrapper-staging')),
  UNIQUE(pod_id, provider_ordinal)
);
CREATE TRIGGER codex_sandbox_non_dispatch_no_update BEFORE UPDATE ON codex_sandbox_non_dispatch
BEGIN SELECT RAISE(ABORT,'Codex non-dispatch receipt is immutable'); END;
CREATE TRIGGER codex_sandbox_non_dispatch_no_delete BEFORE DELETE ON codex_sandbox_non_dispatch
BEGIN SELECT RAISE(ABORT,'Codex non-dispatch receipt is immutable'); END;
