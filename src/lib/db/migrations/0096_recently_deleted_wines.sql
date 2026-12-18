-- "Recently deleted": a deleted wine is kept here for 30 days so it can be put
-- back. The wine and the records that hang off it are removed from their own
-- tables exactly as before, so no list, statistic or search has to learn to
-- skip deleted rows; this table holds a copy of those rows instead. The label
-- photos stay in storage until the copy expires (object_keys_json), then the
-- maintenance sweep hands them to storage_deletions like any other cleanup.
CREATE TABLE deleted_wines (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES app_users(id),
  producer TEXT NOT NULL DEFAULT '',
  wine_name TEXT NOT NULL DEFAULT '',
  vintage INTEGER,
  snapshot_json TEXT NOT NULL,
  object_keys_json TEXT NOT NULL DEFAULT '[]',
  deleted_at TEXT NOT NULL
);
CREATE INDEX idx_deleted_wines_owner ON deleted_wines(owner_id, deleted_at DESC);
CREATE INDEX idx_deleted_wines_expiry ON deleted_wines(deleted_at);
