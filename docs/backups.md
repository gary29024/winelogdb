# Backups

WineLog copies its data into a second private Cloudflare R2 bucket, `winelog-backup`, by itself.
The work happens a little at a time in the 5-minute maintenance job (`worker/backup.ts`). The Admin
page has a **Backups** card that shows how far it has got.

## What is copied

| What | How often | Kept for | Where in the bucket |
| --- | --- | --- | --- |
| Label photos and wine-list pages (originals; thumbnails are remade by the app) | Each new photo, within minutes | While the photo is in the app, then 90 more days | `photos/<same key as in winelog-private>` |
| The whole database (every table) | Once a week | The newest 8 weekly copies | `database/<date>/` |

Everything is stored in R2's *Infrequent Access* class. In December 2026 that was US$0.01 per GB a month, plus
US$0.01 per GB to read the files back during a restore. Each object must also be kept at least 30 days.
About 8.6 GB of photos therefore cost roughly US$0.09 a month.

Day to day, Cloudflare's own **D1 Time Travel** already lets the database be rewound to any minute in the
last 30 days (`npx wrangler d1 time-travel restore winelogdb --timestamp=<time>`). The weekly copies are
for anything older than that, or for a database that is lost outright.

A weekly copy is a folder:

- `schema.sql` holds every table, index and trigger, to read. `schema.json` holds the same statements one
  by one, for the restore script.
- `tables/<table>/<part>.ndjson.gz` holds the rows, as one JSON object per line, gzip-compressed, with up
  to 500 rows per file. Byte columns are written as `{"$base64": "..."}`.
- `manifest.json` holds the row count of each table. It is written last, so a folder without it is an
  unfinished copy.

## First-time setup (once, before merging the pull request that adds backups)

1. In the Cloudflare dashboard, open **R2 Object Storage**, then **Create bucket**.
2. Name it `winelog-backup`, leave the location on Automatic, and create it. The default storage class
   doesn't matter, because WineLog stores every file as Infrequent Access itself.

Deploying fails if the bucket does not exist, because `wrangler.jsonc` binds it as `BACKUPS`.

## Restoring

**One photo, or all of them:** copy the objects from `winelog-backup/photos/...` back to the same key
in `winelog-private`. This works with the dashboard for a few files, or with `rclone copy` for many.

**The database from a weekly copy:**

1. Download the folder `database/<date>/` (for example with `rclone copy`).
2. Run `node scripts/restore-backup.mjs <that folder> > restore.sql`.
3. Create a new, empty D1 database. Then run
   `npx wrangler d1 execute <new database> --remote --file restore.sql`.
4. Check the row counts against `manifest.json`, then point `wrangler.jsonc` at the new database and
   deploy.
