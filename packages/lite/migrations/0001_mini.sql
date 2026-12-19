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
  identify INTEGER NOT NULL DEFAULT 0,
  label TEXT,
  host TEXT,
  network TEXT,
  ssh_host TEXT,
  ssh_pin TEXT,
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
  kind TEXT NOT NULL CHECK(kind IN ('web','ssh')),
  ssh_key TEXT,
  phase TEXT NOT NULL CHECK(phase IN ('creating','waiting','closing')),
  expires INTEGER NOT NULL,
  busy_until INTEGER NOT NULL,
  recheck INTEGER NOT NULL DEFAULT 0,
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

CREATE TABLE presses (
  event_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  at INTEGER NOT NULL
);

CREATE INDEX presses_by_device ON presses(device_id, at DESC);
CREATE INDEX presses_by_time ON presses(at);

CREATE TABLE lights (
  scope TEXT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL REFERENCES devices(id),
  email TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','offered','flashing','stopping','failed','off')),
  not_before INTEGER NOT NULL DEFAULT 0,
  expires INTEGER NOT NULL
);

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
