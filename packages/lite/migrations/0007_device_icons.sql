-- Keep image bytes out of the device rows updated on every heartbeat.
CREATE TABLE device_icons (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  png BLOB NOT NULL CHECK(length(png) BETWEEN 1 AND 16384)
);

CREATE TRIGGER remove_revoked_icon AFTER UPDATE OF status ON devices
WHEN NEW.status = 'rejected'
BEGIN
  DELETE FROM device_icons WHERE device_id = NEW.id;
END;
