import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { realD1 } from './support/realD1';
import publicWorker from '../../worker/multiUserEntry';
import { hash, seconds } from '../../worker/multiUser/common';
import { maintainJobs } from '../../worker/multiUser/jobs';
import { photoObjectKeys } from '../../src/lib/r2/thumbnails';

let database: ReturnType<typeof realD1>, removed: string[];
const origin = 'https://wine.example';
const environment = () =>
  ({
    DB: database.db,
    AUTH_SECRET: 'a'.repeat(48),
    APP_URL: origin,
    OWNER_GOOGLE_SUB: 'explicit-owner-sub',
    WINE_IMAGES: {
      delete: vi.fn(async (keys: string | string[]) => void removed.push(...[keys].flat())),
      head: vi.fn(async () => null),
    },
    RESEARCH_QUEUE: { send: vi.fn() },
    ASSETS: { fetch: vi.fn(async () => Response.json({ error: 'Not found' }, { status: 404 })) },
  }) as unknown as Parameters<typeof publicWorker.fetch>[1];
const context = { waitUntil: () => undefined } as unknown as ExecutionContext;
const call = (path: string, method = 'GET') =>
  publicWorker.fetch(
    new Request(`${origin}${path}`, {
      method,
      headers: {
        Cookie: '__Host-winelog=alice-session',
        Origin: origin,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      body: method === 'POST' ? '{}' : undefined,
    }),
    environment(),
    context,
  );
const rows = (table: string, where = "wine_id='w1'") =>
  database.sql.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY 1`).all();
const everything = () => ({
  wine: rows('wines', "id='w1'"),
  experiences: rows('wine_experiences'),
  images: rows('wine_images'),
  structures: rows('wine_tasting_structures'),
  shares: rows('wine_shares'),
});

beforeEach(async () => {
  database = realD1();
  removed = [];
  for (const id of ['alice', 'bob']) {
    database.sql
      .prepare('INSERT INTO app_users(id,email,display_name,role) VALUES(?,?,?,?)')
      .run(id, `${id}@example.com`, id, 'member');
    database.sql.prepare('INSERT OR IGNORE INTO credit_wallets(user_id) VALUES(?)').run(id);
  }
  database.sql
    .prepare('INSERT INTO auth_sessions VALUES(?,?,?)')
    .run(await hash('alice-session'), 'alice', seconds() + 3600);
  database.sql.exec(`
    INSERT INTO friendships(user_id,friend_id) VALUES('alice','bob'),('bob','alice');
    INSERT INTO tastings(id,owner_id,name,tasting_date,created_at,updated_at) VALUES('t1','alice','Friday dinner','2026-11-01','2026-11-01T10:00:00Z','2026-11-01T10:00:00Z');
    INSERT INTO wines(id,owner_id,producer,wine_name,vintage,tasting_notes,rating,tasting_date,tags_json,created_at,updated_at)
      VALUES('w1','alice','Domaine Roulot','Meursault',2019,'Lemon and flint',94,'2026-11-01','["birthday"]','2026-11-01T10:00:00Z','2026-11-01T10:00:00Z');
    INSERT INTO wine_experiences(id,owner_id,wine_id,tasting_id,location_name,rating,tasting_notes,created_at,updated_at)
      VALUES('e1','alice','w1','t1','Hong Kong',94,'Lemon and flint','2026-11-01T10:00:00Z','2026-11-01T10:00:00Z');
    INSERT INTO wine_images(id,owner_id,wine_id,object_key,content_type,byte_size,width,height,upload_status,created_at)
      VALUES('i1','alice','w1','alice/label.jpg','image/jpeg',100,10,10,'uploaded','2026-11-01T10:00:00Z');
    INSERT INTO wine_tasting_structures(owner_id,wine_id,structure_json,created_at,updated_at) VALUES('alice','w1','{"acidity":4}','x','x');
    INSERT INTO wine_shares(wine_id,owner_id,recipient_id,created_at) VALUES('w1','alice','bob','2026-11-02T10:00:00Z');
  `);
});
afterEach(() => {
  database.close();
  vi.restoreAllMocks();
});

it('puts a deleted wine back exactly as it was, with its photo, tasting and share', async () => {
  const before = everything();
  expect((await call('/api/wines/w1', 'DELETE')).status).toBe(204);
  expect(rows('wines', "id='w1'")).toEqual([]);
  expect(rows('wine_images', "object_key='alice/label.jpg'")).toEqual([]);
  // The photo stays in storage while the wine can still come back.
  expect(removed).toEqual([]);

  const listed = (await (await call('/api/deleted-wines')).json()) as {
    items: { id: string; producer: string; daysLeft: number }[];
    days: number;
  };
  expect(listed.days).toBe(30);
  expect(listed.items).toMatchObject([
    { id: 'w1', producer: 'Domaine Roulot', wineName: 'Meursault', vintage: 2019, daysLeft: 30 },
  ]);

  const restored = await call('/api/deleted-wines/w1/restore', 'POST');
  expect(restored.status).toBe(200);
  expect(everything()).toEqual(before);
  expect(rows('deleted_wines', "id='w1'")).toEqual([]);
  expect((await call('/api/deleted-wines/w1/restore', 'POST')).status).toBe(404);
});

it('does not share a restored wine with someone who is no longer a friend, and drops a tasting deleted meanwhile', async () => {
  await call('/api/wines/w1', 'DELETE');
  database.sql.exec("DELETE FROM friendships; DELETE FROM tastings WHERE id='t1';");
  expect((await call('/api/deleted-wines/w1/restore', 'POST')).status).toBe(200);
  expect(rows('wine_shares')).toEqual([]);
  expect(rows('wine_experiences')).toMatchObject([{ id: 'e1', tasting_id: null, location_name: 'Hong Kong' }]);
  expect(rows('wines', "id='w1'")).toMatchObject([{ producer: 'Domaine Roulot', tasting_notes: 'Lemon and flint' }]);
});

it('only lists and restores your own deleted wines', async () => {
  await call('/api/wines/w1', 'DELETE');
  database.sql.prepare("UPDATE deleted_wines SET owner_id='bob'").run();
  expect(((await (await call('/api/deleted-wines')).json()) as { items: unknown[] }).items).toEqual([]);
  expect((await call('/api/deleted-wines/w1/restore', 'POST')).status).toBe(404);
});

it('lets the photos go for good once the 30 days are over', async () => {
  await call('/api/wines/w1', 'DELETE');
  database.sql.prepare("UPDATE deleted_wines SET deleted_at='2026-01-01T00:00:00Z'").run();
  expect(((await (await call('/api/deleted-wines')).json()) as { items: unknown[] }).items).toEqual([]);
  await maintainJobs(database.db, { send: vi.fn(), sendBatch: vi.fn() } as unknown as Queue<unknown>);
  expect(rows('deleted_wines', '1')).toEqual([]);
  const queued = (
    database.sql.prepare('SELECT object_key FROM storage_deletions ORDER BY 1').all() as { object_key: string }[]
  ).map((row) => row.object_key);
  expect(queued).toEqual([...photoObjectKeys('alice/label.jpg')].sort());
});

it('relinks the producer and cuvee when the tidy-up removed them while the wine was deleted', async () => {
  const { ensureWineIdentity } = await import('../../src/lib/wine/identity');
  await ensureWineIdentity(database.db, 'alice', 'w1');
  const linked = database.sql.prepare("SELECT producer_id,cuvee_id FROM wines WHERE id='w1'").get() as {
    producer_id: string;
    cuvee_id: string;
  };
  expect(linked.cuvee_id).toBeTruthy();
  await call('/api/wines/w1', 'DELETE');
  database.sql.prepare('DELETE FROM cuvees WHERE id=?').run(linked.cuvee_id);
  expect((await call('/api/deleted-wines/w1/restore', 'POST')).status).toBe(200);
  const relinked = database.sql.prepare("SELECT producer_id,cuvee_id FROM wines WHERE id='w1'").get() as {
    producer_id: string;
    cuvee_id: string;
  };
  expect(relinked.producer_id).toBeTruthy();
  expect(
    database.sql.prepare("SELECT count(*) AS n FROM cuvees WHERE owner_id='alice' AND id=?").get(relinked.cuvee_id),
  ).toEqual({ n: 1 });
});
