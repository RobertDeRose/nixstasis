-- A link is only a lookup ID. The helper must authenticate as its creator.
CREATE TABLE native_launches (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  subject TEXT NOT NULL,
  email TEXT NOT NULL,
  scope TEXT NOT NULL,
  pin TEXT NOT NULL,
  expires INTEGER NOT NULL,
  UNIQUE(device_id, subject)
);
CREATE INDEX native_expiry ON native_launches(expires);
ALTER TABLE leases ADD COLUMN native INTEGER NOT NULL DEFAULT 0;
