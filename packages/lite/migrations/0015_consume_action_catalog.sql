-- Dispatch consumes the current offer in the claim transaction. A lost
-- response permits a later heartbeat to offer the same revision again.
CREATE TRIGGER consume_action_catalog
AFTER UPDATE OF state ON action_runs
WHEN OLD.state='queued' AND NEW.state='sent'
BEGIN
  UPDATE devices SET action_catalog=NULL WHERE id=NEW.device_id;
END;
