-- Reserve before ports/add: if the daemon loses the reply, do not adopt, remove or re-expose the port by number.
CREATE TABLE sandbox_app_preview_leases (
  pod_id TEXT PRIMARY KEY REFERENCES pods(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  container_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  port INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(container_id,port)
);
