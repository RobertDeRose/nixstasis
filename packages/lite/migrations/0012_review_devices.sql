CREATE TABLE review_devices (
  subject TEXT NOT NULL,
  scope TEXT NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  PRIMARY KEY (subject, scope, device_id)
) WITHOUT ROWID;

CREATE INDEX review_by_device ON review_devices(device_id);

-- An approved candidate stays selected only for its assigned group.
CREATE TRIGGER review_membership_changed
AFTER UPDATE OF status, scope ON devices
BEGIN
  DELETE FROM review_devices
  WHERE device_id = NEW.id
    AND (NEW.status = 'rejected' OR (NEW.status = 'approved' AND scope <> NEW.scope));
END;
