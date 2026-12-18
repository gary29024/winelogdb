#!/usr/bin/env node
/**
 * Turns one weekly database copy from the winelog-backup bucket back into SQL.
 *
 *   node scripts/restore-backup.mjs <folder> > restore.sql
 *
 * <folder> is a downloaded database/<date>/ folder (schema.json, manifest.json,
 * tables/<table>/<part>.ndjson.gz). The output is the schema followed by one
 * INSERT per row, ready for `npx wrangler d1 execute <new database> --remote --file restore.sql`.
 * See docs/backups.md.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import console from 'node:console';

const folder = process.argv[2];
if (!folder || !existsSync(join(folder, 'tables'))) {
  console.error('Usage: node scripts/restore-backup.mjs <downloaded database/<date> folder> > restore.sql');
  process.exit(1);
}

const literal = (value) => {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'object' && typeof value.$base64 === 'string')
    return `X'${Buffer.from(value.$base64, 'base64').toString('hex')}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
};
const name = (identifier) => `"${identifier.replaceAll('"', '""')}"`;

const out = process.stdout;
out.write('PRAGMA defer_foreign_keys=ON;\n');
// Triggers come after the rows: written first, they would fire on every restored row.
const statements = existsSync(join(folder, 'schema.json'))
  ? JSON.parse(readFileSync(join(folder, 'schema.json'), 'utf8')).map((row) => row.sql)
  : [];
const isTrigger = (sql) => /^CREATE\s+TRIGGER/i.test(sql);
for (const sql of statements.filter((sql) => !isTrigger(sql))) out.write(`${sql};\n`);
let rows = 0;
for (const table of readdirSync(join(folder, 'tables')).sort()) {
  for (const part of readdirSync(join(folder, 'tables', table)).sort()) {
    const lines = gunzipSync(readFileSync(join(folder, 'tables', table, part)))
      .toString('utf8')
      .split('\n')
      .filter(Boolean);
    for (const line of lines) {
      const row = JSON.parse(line);
      const columns = Object.keys(row);
      out.write(
        `INSERT INTO ${name(table)}(${columns.map(name).join(',')}) VALUES(${columns.map((c) => literal(row[c])).join(',')});\n`,
      );
      rows++;
    }
  }
}
for (const sql of statements.filter(isTrigger)) out.write(`${sql};\n`);
console.error(`Wrote ${rows} rows.`);
