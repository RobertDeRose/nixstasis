-- Existing clients keep the original slot, pickup window and boolean result.
ALTER TABLE action_runs ADD COLUMN choice_type TEXT;
ALTER TABLE action_runs ADD COLUMN timeout INTEGER;
ALTER TABLE action_runs ADD COLUMN queued_at INTEGER;
ALTER TABLE action_runs ADD COLUMN started INTEGER;
ALTER TABLE action_runs ADD COLUMN reported INTEGER;
ALTER TABLE action_runs ADD COLUMN message TEXT;
ALTER TABLE action_runs ADD COLUMN exit_code INTEGER;

CREATE TABLE action_history (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  email TEXT NOT NULL,
  label TEXT NOT NULL,
  state TEXT NOT NULL,
  choice_type TEXT,
  timeout INTEGER,
  queued_at INTEGER NOT NULL,
  started INTEGER,
  reported INTEGER,
  expires INTEGER NOT NULL,
  message TEXT,
  exit_code INTEGER
);
CREATE INDEX history_by_device ON action_history(device_id, queued_at DESC);

-- The current request stays in the single dispatch slot. Archive only when
-- another request takes its place. Pre-feedback runs have no reliable start.
CREATE TRIGGER archive_action AFTER UPDATE OF id ON action_runs
WHEN OLD.id != NEW.id AND OLD.queued_at IS NOT NULL
BEGIN
  INSERT INTO action_history
    (id,device_id,scope,email,label,state,choice_type,timeout,queued_at,started,reported,expires,message,exit_code)
  VALUES
    (OLD.id,OLD.device_id,OLD.scope,OLD.email,OLD.label,OLD.state,OLD.choice_type,OLD.timeout,
     OLD.queued_at,OLD.started,OLD.reported,OLD.expires,OLD.message,OLD.exit_code);
  DELETE FROM action_history WHERE device_id=OLD.device_id AND id IN (
    SELECT id FROM action_history WHERE device_id=OLD.device_id ORDER BY queued_at DESC,rowid DESC LIMIT -1 OFFSET 9
  );
END;
