ALTER TABLE devices ADD COLUMN identify INTEGER NOT NULL DEFAULT 0;
ALTER TABLE devices ADD COLUMN label TEXT;
ALTER TABLE devices ADD COLUMN host TEXT;
ALTER TABLE devices ADD COLUMN network TEXT;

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

ALTER TABLE leases ADD COLUMN recheck INTEGER NOT NULL DEFAULT 0;
