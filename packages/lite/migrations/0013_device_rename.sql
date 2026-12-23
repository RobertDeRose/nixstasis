-- NULL keeps existing devices dashboard-only. Opting in never queues an old alias.
ALTER TABLE devices ADD COLUMN name_sync TEXT
  CHECK (name_sync IN ('ready','pending','applied','failed'));
ALTER TABLE devices ADD COLUMN name_revision TEXT;

-- An outstanding rename belongs to this approval and operator group.
CREATE TRIGGER discard_rename AFTER UPDATE OF status, scope ON devices
WHEN NEW.status != 'approved' OR NEW.scope IS NOT OLD.scope
BEGIN
  UPDATE devices SET name_revision=NULL, name_sync=NULL WHERE id=NEW.id;
END;
