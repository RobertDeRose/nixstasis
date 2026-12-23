-- Keep the source of an authorization across device polls without storing its token.
-- Explicit operator grants have no group. Group work expires with its Access assertion.
ALTER TABLE leases ADD COLUMN access_group TEXT;
ALTER TABLE leases ADD COLUMN group_expires INTEGER;
ALTER TABLE action_runs ADD COLUMN access_group TEXT;
