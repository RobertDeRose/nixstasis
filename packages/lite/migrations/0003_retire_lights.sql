-- Indicator controls now use the same local Stary registry as all other actions.
-- Do not convert historical light requests into new, executable actions.
DROP TABLE lights;
ALTER TABLE devices DROP COLUMN identify;
