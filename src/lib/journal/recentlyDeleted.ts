/**
 * "Recently deleted": deleting a wine can be undone for 30 days.
 *
 * The wine is still removed from its own tables straight away, exactly as
 * before, so the journal, statistics, search and sharing never see it. What
 * changes is that a copy of its rows is written to `deleted_wines` in the same
 * transaction, and its label photos stay in storage until that copy expires.
 * Restoring writes the rows back.
 *
 * Restoring is careful about what changed meanwhile: a column added by a later
 * migration takes its default, a producer or cuvee the tidy-up removed is
 * relinked by `ensureWineIdentity`, a tasting that was deleted is dropped from
 * the wine's experience, and a share is only put back to someone who is still a
 * friend.
 */
import { ensureWineIdentity } from '../wine/identity';

export const RECENTLY_DELETED_DAYS = 30;

type Row = Record<string, string | number | null>;
type Snapshot = { version: 1; tables: Record<string, Row[]> };

/**
 * The wine's own tables, in the order they are written back (the wine first,
 * then what hangs off it). Search text, embeddings and the shared-photo
 * thumbnails are rebuilt by the app on their own, so they are not copied.
 */
const TABLES: { table: string; where: string }[] = [
  { table: 'wines', where: 'owner_id=? AND id=?' },
  { table: 'wine_experiences', where: 'owner_id=? AND wine_id=?' },
  { table: 'wine_images', where: 'owner_id=? AND wine_id=?' },
  { table: 'wine_tasting_structures', where: 'owner_id=? AND wine_id=?' },
  { table: 'wine_sparkling_details', where: 'owner_id=? AND wine_id=?' },
  { table: 'wine_champagne_extractions', where: 'owner_id=? AND wine_id=?' },
  { table: 'wine_shares', where: 'owner_id=? AND wine_id=?' },
  { table: 'shared_wine_preferences', where: 'owner_id=? AND wine_id=?' },
];

/** Only plain values survive JSON; anything else (a blob) is left to its default. */
const plain = (row: Record<string, unknown>): Row =>
  Object.fromEntries(
    Object.entries(row).filter(([, value]) => value === null || typeof value === 'string' || typeof value === 'number'),
  ) as Row;

/** Read the wine's rows. Null when the wine does not exist for this owner. */
export async function snapshotWine(db: D1Database, owner: string, id: string) {
  const reads = await db.batch(
    TABLES.map(({ table, where }) => db.prepare(`SELECT * FROM ${table} WHERE ${where}`).bind(owner, id)),
  );
  const tables: Record<string, Row[]> = {};
  TABLES.forEach(({ table }, index) => {
    tables[table] = ((reads[index] as D1Result<Record<string, unknown>>).results ?? []).map(plain);
  });
  const wine = tables.wines[0];
  if (!wine) return null;
  const objectKeys = tables.wine_images.map((image) => String(image.object_key)).filter(Boolean);
  return { snapshot: { version: 1, tables } satisfies Snapshot, wine, objectKeys };
}

/** The statement that keeps the copy; the caller runs it in the delete's own batch. */
export function keepDeletedWine(
  db: D1Database,
  owner: string,
  taken: NonNullable<Awaited<ReturnType<typeof snapshotWine>>>,
) {
  const { wine, snapshot, objectKeys } = taken;
  return db
    .prepare(
      `INSERT INTO deleted_wines(id,owner_id,producer,wine_name,vintage,snapshot_json,object_keys_json,deleted_at) VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json,object_keys_json=excluded.object_keys_json,deleted_at=excluded.deleted_at`,
    )
    .bind(
      String(wine.id),
      owner,
      String(wine.producer ?? ''),
      String(wine.wine_name ?? ''),
      typeof wine.vintage === 'number' ? wine.vintage : null,
      JSON.stringify(snapshot),
      JSON.stringify(objectKeys),
      new Date().toISOString(),
    );
}

export type DeletedWine = {
  id: string;
  producer: string;
  wineName: string;
  vintage: number | null;
  deletedAt: string;
  daysLeft: number;
};

export async function listDeletedWines(db: D1Database, owner: string): Promise<DeletedWine[]> {
  const { results } = await db
    .prepare(
      'SELECT id,producer,wine_name,vintage,deleted_at FROM deleted_wines WHERE owner_id=? AND deleted_at>? ORDER BY deleted_at DESC LIMIT 200',
    )
    .bind(owner, expiryCutoff())
    .all<{ id: string; producer: string; wine_name: string; vintage: number | null; deleted_at: string }>();
  const now = Date.now();
  return results.map((row) => ({
    id: row.id,
    producer: row.producer,
    wineName: row.wine_name,
    vintage: row.vintage,
    deletedAt: row.deleted_at,
    daysLeft: Math.max(0, Math.ceil(RECENTLY_DELETED_DAYS - (now - Date.parse(row.deleted_at)) / 86400_000)),
  }));
}

const expiryCutoff = () => new Date(Date.now() - RECENTLY_DELETED_DAYS * 86400_000).toISOString();

export class RestoreError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
  ) {
    super(message);
  }
}

/** Write the wine back. Returns the wine id. */
export async function restoreDeletedWine(db: D1Database, owner: string, id: string): Promise<string> {
  const kept = await db
    .prepare('SELECT snapshot_json FROM deleted_wines WHERE owner_id=? AND id=? AND deleted_at>?')
    .bind(owner, id, expiryCutoff())
    .first<{ snapshot_json: string }>();
  if (!kept) throw new RestoreError('This wine is no longer in Recently deleted.', 404);
  if (await db.prepare('SELECT 1 FROM wines WHERE id=?').bind(id).first())
    throw new RestoreError('This wine is already in your journal.', 409);
  const snapshot = JSON.parse(kept.snapshot_json) as Snapshot;
  const tables = snapshot.tables;

  // What the rows may point at that could have gone in the meantime.
  const wine: Row = { ...tables.wines[0], owner_id: owner };
  const exists = async (sql: string, value: unknown) =>
    value != null && value !== '' && Boolean(await db.prepare(sql).bind(owner, value).first());
  const producerKept = await exists('SELECT 1 FROM producers WHERE owner_id=? AND id=?', wine.producer_id);
  const cuveeKept = await exists('SELECT 1 FROM cuvees WHERE owner_id=? AND id=?', wine.cuvee_id);
  // Relink only what the wine had and lost; an unlinked wine stays as it was.
  const relink = (wine.producer_id != null && !producerKept) || (wine.cuvee_id != null && !cuveeKept);
  if (!producerKept) wine.producer_id = null;
  if (!cuveeKept) wine.cuvee_id = null;
  const tastings = new Set<string>();
  for (const experience of tables.wine_experiences ?? []) {
    if (await exists('SELECT 1 FROM tastings WHERE owner_id=? AND id=?', experience.tasting_id))
      tastings.add(String(experience.tasting_id));
  }
  const friends = new Set<string>();
  for (const share of tables.wine_shares ?? []) {
    if (await exists('SELECT 1 FROM friendships WHERE user_id=? AND friend_id=?', share.recipient_id))
      friends.add(String(share.recipient_id));
  }
  const rows: Record<string, Row[]> = {
    ...tables,
    wines: [wine],
    wine_experiences: (tables.wine_experiences ?? []).map((row) => ({
      ...row,
      tasting_id: row.tasting_id != null && tastings.has(String(row.tasting_id)) ? row.tasting_id : null,
    })),
    wine_shares: (tables.wine_shares ?? []).filter((row) => friends.has(String(row.recipient_id))),
    shared_wine_preferences: (tables.shared_wine_preferences ?? []).filter((row) =>
      friends.has(String(row.recipient_id)),
    ),
  };

  const statements: D1PreparedStatement[] = [];
  for (const { table } of TABLES) {
    const list = rows[table] ?? [];
    if (!list.length) continue;
    // Only columns the table still has; a column added since takes its default.
    const columns = new Set(
      ((await db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>()).results ?? []).map(
        (c) => c.name,
      ),
    );
    for (const row of list) {
      const names = Object.keys(row).filter((name) => columns.has(name));
      const verb = table === 'wines' ? 'INSERT' : 'INSERT OR IGNORE';
      statements.push(
        db
          .prepare(`${verb} INTO ${table}(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`)
          .bind(...names.map((name) => row[name])),
      );
    }
  }
  statements.push(db.prepare('DELETE FROM deleted_wines WHERE owner_id=? AND id=?').bind(owner, id));
  await db.batch(statements);
  if (relink) await ensureWineIdentity(db, owner, id);
  return id;
}

/**
 * Copies older than 30 days go for good: their photos are handed to the
 * storage clean-up queue (originals and thumbnails), then the copy is removed.
 */
export async function expireDeletedWines(db: D1Database, photoKeys: (originalKey: string) => string[], limit = 20) {
  const { results } = await db
    .prepare('SELECT id,owner_id,object_keys_json FROM deleted_wines WHERE deleted_at<? ORDER BY deleted_at LIMIT ?')
    .bind(expiryCutoff(), limit)
    .all<{ id: string; owner_id: string; object_keys_json: string }>();
  for (const row of results) {
    let originals: string[] = [];
    try {
      originals = (JSON.parse(row.object_keys_json) as unknown[]).filter(
        (key): key is string => typeof key === 'string',
      );
    } catch {
      originals = [];
    }
    await db.batch([
      // A photo some wine still uses (one restored and deleted again) stays.
      ...originals.flatMap((original) =>
        photoKeys(original).map((key) =>
          db
            .prepare(
              'INSERT OR IGNORE INTO storage_deletions(object_key,owner_id) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM wine_images WHERE object_key=?)',
            )
            .bind(key, row.owner_id, original),
        ),
      ),
      db.prepare('DELETE FROM deleted_wines WHERE id=? AND deleted_at<?').bind(row.id, expiryCutoff()),
    ]);
  }
}
