-- Each client opts in by advertising a single-use catalog. Keep just the last
-- request per device. The audit table retains previous request IDs and outcomes.
ALTER TABLE devices ADD COLUMN action_catalog TEXT;

CREATE TABLE action_runs (
  device_id TEXT PRIMARY KEY REFERENCES devices(id),
  id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  email TEXT NOT NULL,
  revision TEXT NOT NULL,
  action TEXT NOT NULL,
  label TEXT NOT NULL,
  choice_type TEXT NOT NULL CHECK(choice_type IN ('quick','menu')),
  queued_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','sent','succeeded','failed','cancelled')),
  expires INTEGER NOT NULL
);

CREATE TRIGGER withdraw_actions
AFTER UPDATE OF status,scope,action_catalog ON devices
WHEN NEW.status!='approved' OR NEW.scope IS NOT OLD.scope OR NEW.action_catalog IS NOT OLD.action_catalog
BEGIN
  UPDATE action_runs SET state='cancelled'
  WHERE device_id=NEW.id AND (state='queued' OR NEW.status!='approved' OR NEW.scope IS NOT OLD.scope);
END;
