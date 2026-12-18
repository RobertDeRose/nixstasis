-- Only an SSH-capable poller may offer a browser terminal public key.
ALTER TABLE devices ADD COLUMN terminal_key TEXT;

-- A restarted poller has discarded its old in-memory private key.
CREATE TRIGGER withdraw_terminal
AFTER UPDATE OF terminal_key ON devices
WHEN NEW.terminal_key IS NOT OLD.terminal_key
BEGIN
  UPDATE leases SET phase='closing'
    WHERE device_id=NEW.id AND kind='ssh' AND hostname LIKE 'term-%'
      AND ssh_key IS NOT NEW.terminal_key;
END;
