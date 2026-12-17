CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  mac TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
  scope TEXT,
  proof_hash TEXT,
  proposed_hash TEXT,
  runtime_hash TEXT,
  last_seen INTEGER NOT NULL,
  web INTEGER NOT NULL DEFAULT 0,
  active_id TEXT,
  fault INTEGER NOT NULL DEFAULT 0,
  CHECK (status != 'approved' OR scope IS NOT NULL)
);

CREATE UNIQUE INDEX active_mac ON devices(mac) WHERE status!='rejected';
CREATE INDEX devices_by_status_scope ON devices(status, scope);
CREATE INDEX past_mac ON devices(mac) WHERE status='rejected';

CREATE TABLE leases (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL UNIQUE REFERENCES devices(id),
  email TEXT NOT NULL,
  subject TEXT NOT NULL,
  hostname TEXT NOT NULL UNIQUE,
  phase TEXT NOT NULL CHECK(phase IN ('creating','waiting','closing')),
  expires INTEGER NOT NULL,
  busy_until INTEGER NOT NULL,
  resources TEXT NOT NULL DEFAULT '{}',
  tunnel_id TEXT,
  aud TEXT
);

CREATE INDEX leases_due ON leases(busy_until, expires);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  lease_id TEXT
);
