-- Keep the optional dark override on the same row as its default image.
ALTER TABLE device_icons ADD COLUMN dark_digest TEXT;
ALTER TABLE device_icons ADD COLUMN dark_png BLOB
  CHECK((dark_digest IS NULL AND dark_png IS NULL) OR
        (dark_digest IS NOT NULL AND dark_png IS NOT NULL AND length(dark_png) BETWEEN 1 AND 16384));
