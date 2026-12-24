-- Presentation data only. Access and OPERATORS remain authoritative.
CREATE TABLE operator_profiles (
  email TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  avatar_jpeg TEXT CHECK (length(avatar_jpeg) <= 16384)
);
