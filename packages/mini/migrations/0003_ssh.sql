ALTER TABLE devices ADD COLUMN ssh_host TEXT;
ALTER TABLE devices ADD COLUMN ssh_pin TEXT;

ALTER TABLE leases ADD COLUMN kind TEXT NOT NULL DEFAULT 'web' CHECK(kind IN ('web','ssh'));
ALTER TABLE leases ADD COLUMN ssh_key TEXT;

-- A disappearing capability or changed identity permanently cancels that lease,
-- even if the next heartbeat restores the old key before the sweeper runs.
CREATE TRIGGER cancel_route_after_device_change
AFTER UPDATE OF ssh_host, ssh_pin, web ON devices
WHEN NEW.status='approved' AND (NEW.ssh_host IS NOT OLD.ssh_host OR NEW.ssh_pin IS NOT OLD.ssh_pin
  OR NEW.web != OLD.web)
BEGIN
  UPDATE leases SET phase='closing'
  WHERE device_id=NEW.id AND
    ((kind='ssh' AND (NEW.ssh_host IS NULL OR NEW.ssh_host IS NOT NEW.ssh_pin))
     OR (kind='web' AND NEW.web=0));
END;
