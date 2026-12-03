-- One attempt per actual fresh workspace. Never infer successful preparation from a restart.
CREATE TABLE interactive_workspace_preparation (
  pod_id TEXT NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  container_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('preparing','passed','failed')),
  detail TEXT,
  PRIMARY KEY(pod_id, container_id)
);
