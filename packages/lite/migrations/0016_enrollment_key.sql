-- Keyed digest of the enrollment key that a pending device presented.
ALTER TABLE devices ADD COLUMN key_hash TEXT;

-- One-use approvals for devices that have not registered yet.
CREATE TABLE expected_devices (
  mac TEXT NOT NULL,
  scope TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (mac, scope)
) WITHOUT ROWID;
