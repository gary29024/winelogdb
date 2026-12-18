-- Weekly backups into the separate winelog-backup bucket (worker/backup.ts).
--
-- backup_photos remembers which label photos and wine-list pages already have
-- a copy, so each 5-minute run copies only new ones. missing_since marks a copy
-- whose photo has gone from the app; the copy is kept 90 days after that, then
-- removed, so a deleted photo can still be found for three months.
CREATE TABLE backup_photos (
  object_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  copied_at TEXT NOT NULL,
  missing_since TEXT
);
CREATE INDEX idx_backup_photos_missing ON backup_photos(missing_since);

-- One row per weekly database copy. The copy is written a few pages per run,
-- so the row says where it got to: which table, and the last row written.
CREATE TABLE backup_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  table_index INTEGER NOT NULL DEFAULT 0,
  after_rowid INTEGER NOT NULL DEFAULT 0,
  part INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0,
  bytes_written INTEGER NOT NULL DEFAULT 0,
  tables_json TEXT NOT NULL DEFAULT '[]',
  counts_json TEXT NOT NULL DEFAULT '{}'
);
