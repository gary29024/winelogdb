/**
 * Automatic backups into a second, private bucket (`winelog-backup`).
 *
 * Runs a little at a time from the 5-minute maintenance, so no single run is
 * long or heavy:
 *
 * - Photos: every label photo and wine-list page gets one copy, stored in R2's
 *   cheaper Infrequent Access class. Only photos without a copy are copied, a
 *   few per run, so after the first catch-up it is a handful a week. When a
 *   photo leaves the app, its copy is kept another 90 days, then removed.
 * - Database: once a week, every table is written out as compressed JSON lines
 *   (one file per few hundred rows) under database/<date>/, with the schema
 *   and a list of row counts. The last eight weeks are kept. Cloudflare's own
 *   30-day "Time Travel" covers the database day to day; these are the older
 *   and off-database copies.
 *
 * Restoring is described in docs/backups.md.
 */

export type BackupEnv = { DB: D1Database; WINE_IMAGES: R2Bucket; BACKUPS?: R2Bucket };

export const BACKUP_PHOTOS_PER_RUN = 12;
export const BACKUP_PHOTO_GRACE_DAYS = 90;
export const BACKUP_DATABASE_EVERY_DAYS = 7;
export const BACKUP_DATABASE_KEEP = 8;
export const BACKUP_ROWS_PER_PART = 500;
/** Pages written per 5-minute run; a run also stops early after about 20 seconds. */
export const BACKUP_PARTS_PER_RUN = 12;
const RUN_BUDGET_MS = 20_000;

const now = () => new Date().toISOString();
const daysAgo = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();

/** Everything the scheduled job does for backups; never throws into maintenance. */
export async function runBackups(env: BackupEnv) {
  if (!env.BACKUPS) return;
  const started = Date.now();
  for (const step of [backupPhotos, forgetGonePhotos, backupDatabase]) {
    try {
      await step(env as Required<BackupEnv>, started);
    } catch (error) {
      console.error(JSON.stringify({ event: 'backup_failed', step: step.name, error: (error as Error).message }));
    }
  }
}

/** The photos that matter: those on a wine, and wine-list pages of a tasting. */
const PHOTOS_SQL = `SELECT object_key,owner_id FROM wine_images WHERE wine_id IS NOT NULL AND upload_status='uploaded'
  UNION SELECT object_key,owner_id FROM tasting_documents`;

export async function backupPhotos(env: Required<BackupEnv>, started = Date.now()) {
  const { results } = await env.DB.prepare(
    `SELECT p.object_key,p.owner_id FROM (${PHOTOS_SQL}) p
      WHERE NOT EXISTS(SELECT 1 FROM backup_photos b WHERE b.object_key=p.object_key) LIMIT ?`,
  )
    .bind(BACKUP_PHOTOS_PER_RUN)
    .all<{ object_key: string; owner_id: string }>();
  for (const photo of results) {
    if (Date.now() - started > RUN_BUDGET_MS) break;
    const source = await env.WINE_IMAGES.get(photo.object_key);
    let size = -1;
    if (source) {
      // put() needs to know the length of a stream it did not create.
      const body = source.body.pipeThrough(new FixedLengthStream(source.size));
      await env.BACKUPS.put(`photos/${photo.object_key}`, body, {
        httpMetadata: source.httpMetadata,
        customMetadata: { owner: photo.owner_id },
        storageClass: 'InfrequentAccess',
      });
      size = source.size;
    }
    // A photo the app lists but storage does not have is recorded as -1, so it
    // is not looked for again every five minutes.
    await env.DB.prepare(
      'INSERT INTO backup_photos(object_key,owner_id,byte_size,copied_at) VALUES(?,?,?,?) ON CONFLICT(object_key) DO UPDATE SET byte_size=excluded.byte_size,copied_at=excluded.copied_at,missing_since=NULL',
    )
      .bind(photo.object_key, photo.owner_id, size, now())
      .run();
  }
}

/** Mark copies whose photo left the app, clear the mark if it came back, and remove copies gone 90 days. */
export async function forgetGonePhotos(env: Required<BackupEnv>) {
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE backup_photos SET missing_since=? WHERE missing_since IS NULL AND object_key IN (
        SELECT b.object_key FROM backup_photos b WHERE b.missing_since IS NULL
         AND NOT EXISTS(SELECT 1 FROM (${PHOTOS_SQL}) p WHERE p.object_key=b.object_key) LIMIT 200)`,
    ).bind(now()),
    env.DB.prepare(
      `UPDATE backup_photos SET missing_since=NULL WHERE missing_since IS NOT NULL AND object_key IN (
        SELECT b.object_key FROM backup_photos b JOIN (${PHOTOS_SQL}) p ON p.object_key=b.object_key WHERE b.missing_since IS NOT NULL LIMIT 200)`,
    ),
  ]);
  const { results } = await env.DB.prepare('SELECT object_key FROM backup_photos WHERE missing_since<? LIMIT 50')
    .bind(daysAgo(BACKUP_PHOTO_GRACE_DAYS))
    .all<{ object_key: string }>();
  if (!results.length) return;
  await env.BACKUPS.delete(results.map((row) => `photos/${row.object_key}`));
  await env.DB.batch(
    results.map((row) => env.DB.prepare('DELETE FROM backup_photos WHERE object_key=?').bind(row.object_key)),
  );
}

type Run = {
  id: string;
  started_at: string;
  finished_at: string | null;
  table_index: number;
  after_rowid: number;
  part: number;
  rows_written: number;
  bytes_written: number;
  tables_json: string;
  counts_json: string;
};

/**
 * Tables worth copying: not SQLite's or Cloudflare's own. A full-text search
 * table (wine_search) is copied through its own rows; the hidden tables SQLite
 * keeps behind it (wine_search_data, ...) are not, as they are rebuilt from those.
 */
export async function backupTables(db: D1Database) {
  const { results } = await db
    .prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name")
    .all<{ name: string; sql: string | null }>();
  const virtual = results.filter((t) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(t.sql ?? '')).map((t) => t.name);
  return results
    .map((t) => t.name)
    .filter((name) => !/^(sqlite_|_cf_)/.test(name) && !virtual.some((v) => name.startsWith(`${v}_`)));
}

async function gzip(text: string) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** JSON cannot hold raw bytes; a blob column (search embeddings) is written as base64. */
function jsonValue(value: unknown) {
  // D1 hands a BLOB back as an array of byte values; text columns, JSON included, come back as strings.
  const bytes =
    value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : Array.isArray(value) && value.every((item) => typeof item === 'number')
          ? Uint8Array.from(value as number[])
          : null;
  if (!bytes) return value;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { $base64: btoa(binary) };
}

const runKey = (run: Pick<Run, 'id'>, rest: string) => `database/${run.id}/${rest}`;

export async function backupDatabase(env: Required<BackupEnv>, started = Date.now()) {
  let run = await env.DB.prepare(
    'SELECT * FROM backup_runs WHERE finished_at IS NULL ORDER BY started_at LIMIT 1',
  ).first<Run>();
  if (!run) {
    const last = await env.DB.prepare('SELECT started_at FROM backup_runs ORDER BY started_at DESC LIMIT 1').first<{
      started_at: string;
    }>();
    if (last && last.started_at > daysAgo(BACKUP_DATABASE_EVERY_DAYS)) return;
    run = await startRun(env);
  }
  const tables = JSON.parse(run.tables_json) as string[];
  const counts = JSON.parse(run.counts_json) as Record<string, number>;
  let { table_index: index, after_rowid: after, part, rows_written: rows, bytes_written: bytes } = run;
  for (let written = 0; written < BACKUP_PARTS_PER_RUN && index < tables.length; written++) {
    if (Date.now() - started > RUN_BUDGET_MS) break;
    const table = tables[index];
    const page = await readPage(env.DB, table, after);
    if (page.rows.length) {
      const text =
        page.rows
          .map((row) => JSON.stringify(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, jsonValue(v)]))))
          .join('\n') + '\n';
      const body = await gzip(text);
      await env.BACKUPS.put(runKey(run, `tables/${table}/${String(part).padStart(5, '0')}.ndjson.gz`), body, {
        httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
        storageClass: 'InfrequentAccess',
      });
      part++;
      rows += page.rows.length;
      bytes += body.byteLength;
      counts[table] = (counts[table] ?? 0) + page.rows.length;
    }
    if (page.done) {
      index++;
      after = 0;
      counts[table] ??= 0;
    } else after = page.next;
  }
  const finished = index >= tables.length;
  if (finished) {
    await env.BACKUPS.put(
      runKey(run, 'manifest.json'),
      JSON.stringify(
        { id: run.id, startedAt: run.started_at, finishedAt: now(), rows, bytes, tables: counts },
        null,
        1,
      ),
      { httpMetadata: { contentType: 'application/json' }, storageClass: 'InfrequentAccess' },
    );
  }
  await env.DB.prepare(
    'UPDATE backup_runs SET table_index=?,after_rowid=?,part=?,rows_written=?,bytes_written=?,counts_json=?,finished_at=? WHERE id=?',
  )
    .bind(index, after, part, rows, bytes, JSON.stringify(counts), finished ? now() : null, run.id)
    .run();
  if (finished) await pruneOldRuns(env);
}

async function startRun(env: Required<BackupEnv>): Promise<Run> {
  const id = now().slice(0, 10);
  const tables = await backupTables(env.DB);
  const schema = await env.DB.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type='table' DESC,name",
  ).all<{ type: string; name: string; tbl_name: string; sql: string }>();
  // A search table's hidden tables are made by its own CREATE VIRTUAL TABLE.
  const kept = new Set(tables);
  const statements = schema.results.filter((row) => kept.has(row.tbl_name));
  await env.BACKUPS.put(`database/${id}/schema.sql`, statements.map((row) => `${row.sql};`).join('\n\n') + '\n', {
    httpMetadata: { contentType: 'application/sql' },
    storageClass: 'InfrequentAccess',
  });
  // The same statements one by one, for scripts/restore-backup.mjs: a trigger's
  // body has semicolons and blank lines of its own, so the .sql file cannot be split reliably.
  await env.BACKUPS.put(
    `database/${id}/schema.json`,
    JSON.stringify(statements.map(({ type, name, sql }) => ({ type, name, sql }))),
    {
      httpMetadata: { contentType: 'application/json' },
      storageClass: 'InfrequentAccess',
    },
  );
  const run: Run = {
    id,
    started_at: now(),
    finished_at: null,
    table_index: 0,
    after_rowid: 0,
    part: 0,
    rows_written: 0,
    bytes_written: 0,
    tables_json: JSON.stringify(tables),
    counts_json: '{}',
  };
  await env.DB.prepare('INSERT OR REPLACE INTO backup_runs(id,started_at,tables_json) VALUES(?,?,?)')
    .bind(run.id, run.started_at, run.tables_json)
    .run();
  return run;
}

/**
 * One page of a table in rowid order. A table declared WITHOUT ROWID has no
 * rowid; it is paged by position instead (after = rows already written).
 */
async function readPage(db: D1Database, table: string, after: number) {
  const quoted = `"${table.replaceAll('"', '""')}"`;
  try {
    const { results } = await db
      .prepare(`SELECT rowid AS "$rowid",* FROM ${quoted} WHERE rowid>? ORDER BY rowid LIMIT ?`)
      .bind(after, BACKUP_ROWS_PER_PART)
      .all<Record<string, unknown>>();
    const rows = results.map((row) => {
      const copy = { ...row };
      delete copy.$rowid;
      return copy;
    });
    const next = results.length ? Number(results[results.length - 1].$rowid) : after;
    return { rows, next, done: results.length < BACKUP_ROWS_PER_PART };
  } catch (error) {
    if (!/rowid/i.test((error as Error).message)) throw error;
    const { results } = await db
      .prepare(`SELECT * FROM ${quoted} ORDER BY 1 LIMIT ? OFFSET ?`)
      .bind(BACKUP_ROWS_PER_PART, after)
      .all<Record<string, unknown>>();
    return { rows: results, next: after + results.length, done: results.length < BACKUP_ROWS_PER_PART };
  }
}

/** Keep the newest eight finished weekly copies; remove the files of older ones, a page at a time. */
async function pruneOldRuns(env: Required<BackupEnv>) {
  const { results } = await env.DB.prepare(
    'SELECT id FROM backup_runs WHERE finished_at IS NOT NULL ORDER BY started_at DESC LIMIT -1 OFFSET ?',
  )
    .bind(BACKUP_DATABASE_KEEP)
    .all<{ id: string }>();
  for (const old of results) {
    const listed = await env.BACKUPS.list({ prefix: `database/${old.id}/`, limit: 1000 });
    if (listed.objects.length) await env.BACKUPS.delete(listed.objects.map((object) => object.key));
    if (!listed.truncated) await env.DB.prepare('DELETE FROM backup_runs WHERE id=?').bind(old.id).run();
  }
}

/** For the owner's Admin page: when each kind of copy last moved. */
export async function backupStatus(db: D1Database) {
  const [photos, run] = await db.batch([
    db.prepare(
      `SELECT count(*) AS copied, coalesce(sum(CASE WHEN byte_size>0 THEN byte_size ELSE 0 END),0) AS bytes,
        (SELECT count(*) FROM (${PHOTOS_SQL}) p WHERE NOT EXISTS(SELECT 1 FROM backup_photos b WHERE b.object_key=p.object_key)) AS waiting
       FROM backup_photos WHERE missing_since IS NULL`,
    ),
    db.prepare(
      'SELECT id,started_at,finished_at,rows_written,bytes_written FROM backup_runs ORDER BY started_at DESC LIMIT 2',
    ),
  ]);
  return {
    photos: (photos as D1Result<{ copied: number; bytes: number; waiting: number }>).results[0],
    databaseRuns: (
      run as D1Result<{
        id: string;
        started_at: string;
        finished_at: string | null;
        rows_written: number;
        bytes_written: number;
      }>
    ).results,
  };
}
