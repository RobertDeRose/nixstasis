-- Keep the administrator's choice independent of the label refreshed by each heartbeat.
ALTER TABLE devices ADD COLUMN display_name TEXT;
