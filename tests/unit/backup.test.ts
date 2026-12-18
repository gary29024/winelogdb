import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { realD1 } from './support/realD1';
import {
  BACKUP_DATABASE_KEEP,
  BACKUP_PHOTOS_PER_RUN,
  backupDatabase,
  backupPhotos,
  backupStatus,
  backupTables,
  forgetGonePhotos,
  runBackups,
} from '../../worker/backup';

type Stored = { body: Uint8Array; options?: R2PutOptions };
function fakeBucket(initial: Record<string, string> = {}) {
  const objects = new Map<string, Stored>(
    Object.entries(initial).map(([key, text]) => [key, { body: new TextEncoder().encode(text) }]),
  );
  const bytes = async (value: unknown) =>
    typeof value === 'string'
      ? new TextEncoder().encode(value)
      : value instanceof Uint8Array
        ? value
        : new Uint8Array(await new Response(value as ReadableStream).arrayBuffer());
  const bucket = {
    objects,
    get: vi.fn(async (key: string) => {
      const found = objects.get(key);
      return found
        ? {
            body: new Blob([found.body]).stream(),
            size: found.body.byteLength,
            httpMetadata: { contentType: 'image/jpeg' },
          }
        : null;
    }),
    put: vi.fn(
      async (key: string, value: unknown, options?: R2PutOptions) =>
        void objects.set(key, { body: await bytes(value), options }),
    ),
    delete: vi.fn(async (keys: string | string[]) => [keys].flat().forEach((key) => objects.delete(key))),
    list: vi.fn(async ({ prefix }: { prefix: string }) => ({
      objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
      truncated: false,
    })),
  };
  return bucket;
}

let database: ReturnType<typeof realD1>;
beforeEach(() => {
  database = realD1();
  database.sql.exec('PRAGMA foreign_keys=OFF');
  // Workers' FixedLengthStream only promises the length; a pass-through is enough here.
  vi.stubGlobal(
    'FixedLengthStream',
    class extends TransformStream {
      constructor() {
        super();
      }
    },
  );
});
afterEach(() => {
  database.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const photo = (id: string, key: string, wine: string | null = 'w1') =>
  database.sql
    .prepare(
      "INSERT INTO wine_images(id,owner_id,wine_id,object_key,content_type,byte_size,width,height,upload_status,created_at) VALUES(?,'alice',?,?,'image/jpeg',5,1,1,'uploaded','x')",
    )
    .run(id, wine, key);
const environment = (images: ReturnType<typeof fakeBucket>, backups: ReturnType<typeof fakeBucket>) =>
  ({ DB: database.db, WINE_IMAGES: images, BACKUPS: backups }) as unknown as Required<Parameters<typeof runBackups>[0]>;

it('copies each label photo and wine-list page once, in the cheaper storage class', async () => {
  const images = fakeBucket({ 'alice/a.jpg': 'AAAAA', 'alice/list.jpg': 'LIST' }),
    backups = fakeBucket();
  photo('i1', 'alice/a.jpg');
  photo('i2', 'alice/orphan.jpg', null);
  database.sql.exec(
    "INSERT INTO tastings(id,owner_id,name,created_at,updated_at) VALUES('t1','alice','Dinner','x','x'); INSERT INTO tasting_documents(id,owner_id,tasting_id,object_key,content_type,byte_size,created_at) VALUES('d1','alice','t1','alice/list.jpg','image/jpeg',4,'x')",
  );
  await backupPhotos(environment(images, backups));
  expect([...backups.objects.keys()].sort()).toEqual(['photos/alice/a.jpg', 'photos/alice/list.jpg']);
  expect(new TextDecoder().decode(backups.objects.get('photos/alice/a.jpg')!.body)).toBe('AAAAA');
  expect(backups.objects.get('photos/alice/a.jpg')!.options?.storageClass).toBe('InfrequentAccess');
  backups.put.mockClear();
  await backupPhotos(environment(images, backups));
  expect(backups.put).not.toHaveBeenCalled();
});

it('copies a few photos per run and does not keep looking for one storage lost', async () => {
  const images = fakeBucket(),
    backups = fakeBucket();
  for (let i = 0; i < BACKUP_PHOTOS_PER_RUN + 3; i++) {
    photo(`i${i}`, `alice/${i}.jpg`);
    images.objects.set(`alice/${i}.jpg`, { body: new Uint8Array([i]) });
  }
  photo('lost', 'alice/lost.jpg');
  await backupPhotos(environment(images, backups));
  expect(backups.objects.size).toBe(BACKUP_PHOTOS_PER_RUN);
  await backupPhotos(environment(images, backups));
  await backupPhotos(environment(images, backups));
  expect(backups.objects.size).toBe(BACKUP_PHOTOS_PER_RUN + 3);
  expect(database.sql.prepare("SELECT byte_size FROM backup_photos WHERE object_key='alice/lost.jpg'").get()).toEqual({
    byte_size: -1,
  });
});

it('keeps the copy of a removed photo for 90 days, and forgets the mark if the photo returns', async () => {
  const images = fakeBucket({ 'alice/a.jpg': 'A', 'alice/b.jpg': 'B' }),
    backups = fakeBucket();
  photo('i1', 'alice/a.jpg');
  photo('i2', 'alice/b.jpg');
  await backupPhotos(environment(images, backups));
  database.sql.exec("DELETE FROM wine_images WHERE id IN ('i1','i2')");
  await forgetGonePhotos(environment(images, backups));
  expect(backups.objects.size).toBe(2);
  photo('i2', 'alice/b.jpg');
  database.sql.exec("UPDATE backup_photos SET missing_since='2026-01-01T00:00:00Z' WHERE object_key='alice/a.jpg'");
  await forgetGonePhotos(environment(images, backups));
  expect([...backups.objects.keys()]).toEqual(['photos/alice/b.jpg']);
  expect(database.sql.prepare('SELECT object_key,missing_since FROM backup_photos').all()).toEqual([
    { object_key: 'alice/b.jpg', missing_since: null },
  ]);
});

it('writes every table once a week as compressed lines that read back to the same rows', async () => {
  const backups = fakeBucket();
  database.sql.exec(
    "INSERT INTO wines(id,owner_id,producer,wine_name,tasting_notes,created_at,updated_at) VALUES('w1','alice','Roulot','Meursault','Lemon, \"flint\"','x','x')",
  );
  for (let i = 0; i < 1100; i++)
    database.sql
      .prepare("INSERT INTO tastings(id,owner_id,name,created_at,updated_at) VALUES(?,'alice',?,'x','x')")
      .run(`t${i}`, `Tasting ${i}`);
  const env = environment(fakeBucket(), backups);
  for (let i = 0; i < 200 && !database.sql.prepare('SELECT finished_at FROM backup_runs').get()?.finished_at; i++)
    await backupDatabase(env);
  const run = database.sql.prepare('SELECT * FROM backup_runs').get() as {
    id: string;
    finished_at: string;
    counts_json: string;
  };
  expect(run.finished_at).toBeTruthy();
  const keys = [...backups.objects.keys()];
  expect(keys).toContain(`database/${run.id}/schema.sql`);
  expect(keys).toContain(`database/${run.id}/manifest.json`);
  // Parts are numbered across the whole copy, so find the wines file by name.
  const winesKey = keys.find((key) => key.startsWith(`database/${run.id}/tables/wines/`))!;
  const lines = gunzipSync(backups.objects.get(winesKey)!.body)
    .toString()
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(lines).toMatchObject([{ id: 'w1', producer: 'Roulot', tasting_notes: 'Lemon, "flint"' }]);
  expect(JSON.parse(run.counts_json).wines).toBe(1);
  // A table longer than one page is split over several files, every row once.
  const tastingIds = keys
    .filter((key) => key.startsWith(`database/${run.id}/tables/tastings/`))
    .flatMap((key) =>
      gunzipSync(backups.objects.get(key)!.body)
        .toString()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).id as string),
    );
  expect(tastingIds.length).toBe(1100);
  expect(new Set(tastingIds).size).toBe(1100);
  const tables = await backupTables(database.db);
  expect(tables).toContain('wines');
  expect(tables).toContain('wine_search');
  expect(tables.some((name) => name.startsWith('wine_search_'))).toBe(false);
  expect(keys.some((key) => key.startsWith(`database/${run.id}/tables/wine_search/`))).toBe(true);

  // A second run the same week does nothing; a week later it starts again.
  backups.put.mockClear();
  await backupDatabase(env);
  expect(backups.put).not.toHaveBeenCalled();
});

it('keeps only the newest eight weekly copies', async () => {
  const backups = fakeBucket();
  for (let week = 0; week < BACKUP_DATABASE_KEEP + 2; week++) {
    const id = `2026-0${Math.floor(week / 9) + 1}-${String(week + 10).padStart(2, '0')}`;
    database.sql
      .prepare("INSERT INTO backup_runs(id,started_at,finished_at,tables_json,table_index) VALUES(?,?,?,'[]',0)")
      .run(id, `${id}T00:00:00Z`, `${id}T01:00:00Z`);
    backups.objects.set(`database/${id}/schema.sql`, { body: new Uint8Array() });
  }
  database.sql
    .prepare("INSERT INTO backup_runs(id,started_at,tables_json) VALUES('2026-12-18',?,'[]')")
    .run(new Date().toISOString());
  backups.objects.set('database/2026-12-18/schema.sql', { body: new Uint8Array() });
  await backupDatabase(environment(fakeBucket(), backups));
  const kept = (
    database.sql.prepare('SELECT id FROM backup_runs WHERE finished_at IS NOT NULL').all() as { id: string }[]
  ).length;
  expect(kept).toBe(BACKUP_DATABASE_KEEP);
  expect([...backups.objects.keys()].filter((key) => key.endsWith('schema.sql'))).toHaveLength(BACKUP_DATABASE_KEEP);
});

it('does nothing without the backup bucket, and a failure never stops maintenance', async () => {
  await expect(
    runBackups({ DB: database.db, WINE_IMAGES: fakeBucket() as unknown as R2Bucket }),
  ).resolves.toBeUndefined();
  const broken = fakeBucket();
  broken.put.mockRejectedValue(new Error('bucket down'));
  photo('i1', 'alice/a.jpg');
  const images = fakeBucket({ 'alice/a.jpg': 'A' });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await expect(runBackups(environment(images, broken))).resolves.toBeUndefined();
});

it('reports progress for the Admin page', async () => {
  const images = fakeBucket({ 'alice/a.jpg': 'AAAAA' }),
    backups = fakeBucket();
  photo('i1', 'alice/a.jpg');
  photo('i2', 'alice/b.jpg');
  images.put('alice/b.jpg', 'BB');
  expect((await backupStatus(database.db)).photos).toEqual({ copied: 0, bytes: 0, waiting: 2 });
  await backupPhotos(environment(images, backups));
  expect((await backupStatus(database.db)).photos).toEqual({ copied: 2, bytes: 7, waiting: 0 });
});

it('turns a weekly copy back into a working database with scripts/restore-backup.mjs', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { dirname, join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { DatabaseSync } = await import('node:sqlite');
  database.sql.exec(`
    INSERT INTO app_users(id,email,display_name,role) VALUES('alice','alice@example.com','Alice','member');
    INSERT INTO wines(id,owner_id,producer,wine_name,tasting_notes,tags_json,created_at,updated_at) VALUES('w1','alice','Roulot','Meursault','Lemon, it''s "flinty"','["birthday"]','x','x');
    INSERT INTO wine_experiences(id,owner_id,wine_id,created_at,updated_at) VALUES('e1','alice','w1','x','x');
  `);
  const backups = fakeBucket(),
    env = environment(fakeBucket(), backups);
  for (let i = 0; i < 200 && !database.sql.prepare('SELECT finished_at FROM backup_runs').get()?.finished_at; i++)
    await backupDatabase(env);
  const run = database.sql.prepare('SELECT id FROM backup_runs').get() as { id: string };
  const folder = mkdtempSync(join(tmpdir(), 'winelog-restore-'));
  try {
    for (const [key, { body }] of backups.objects) {
      const path = join(folder, key.slice(`database/${run.id}/`.length));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }
    const sql = execFileSync(process.execPath, ['scripts/restore-backup.mjs', folder], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const restored = new DatabaseSync(':memory:');
    // D1 runs an imported file as one transaction, which is what lets foreign keys wait until the end.
    restored.exec('PRAGMA foreign_keys=ON');
    restored.exec(`BEGIN;\n${sql}\nCOMMIT;`);
    expect(restored.prepare("SELECT producer,tasting_notes FROM wines WHERE id='w1'").get()).toEqual({
      producer: 'Roulot',
      tasting_notes: 'Lemon, it\'s "flinty"',
    });
    expect(restored.prepare("SELECT wine_id FROM wine_search WHERE wine_search MATCH 'Meursault'").all()).toEqual([
      { wine_id: 'w1' },
    ]);
    expect(restored.prepare('SELECT count(*) AS n FROM wine_experiences').get()).toEqual({ n: 1 });
    restored.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
