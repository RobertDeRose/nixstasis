-- Only the current job can be running. Archived outcomes need no progress sample.
ALTER TABLE action_runs ADD COLUMN percent INTEGER
  CHECK (percent IS NULL OR (typeof(percent) = 'integer' AND percent BETWEEN 0 AND 100));
