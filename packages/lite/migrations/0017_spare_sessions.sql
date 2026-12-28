-- A session without a device is a spare, published for one operator before they need it.
-- SQLite cannot drop NOT NULL from device_id, so replace the table and keep the open sessions.
CREATE TABLE open_leases AS SELECT * FROM leases;
DROP TABLE leases;
CREATE TABLE leases (
  id TEXT PRIMARY KEY,
  device_id TEXT UNIQUE REFERENCES devices(id),
  email TEXT NOT NULL,
  subject TEXT NOT NULL,
  hostname TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('web','ssh')),
  ssh_key TEXT,
  phase TEXT NOT NULL CHECK(phase IN ('creating','waiting','closing')),
  expires INTEGER NOT NULL,
  busy_until INTEGER NOT NULL,
  recheck INTEGER NOT NULL DEFAULT 0,
  resources TEXT NOT NULL DEFAULT '{}',
  tunnel_id TEXT,
  aud TEXT,
  access_group TEXT,
  group_expires INTEGER
);
INSERT INTO leases SELECT * FROM open_leases;
DROP TABLE open_leases;

CREATE INDEX leases_due ON leases(busy_until, expires);
-- A failed spare blocks its replacement until cleanup finishes, which limits retries.
CREATE UNIQUE INDEX spares ON leases(subject, email, kind) WHERE device_id IS NULL;
