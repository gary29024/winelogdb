import { afterEach, beforeEach, expect, it } from 'vitest';
import { realD1 } from './support/realD1';
import { cellarCsv, csvCell, JOURNAL_COLUMNS, journalCsv } from '../../src/lib/journal/exportJournal';

let database: ReturnType<typeof realD1>;
beforeEach(() => {
  database = realD1();
});
afterEach(() => database.close());

const parse = (csv: string) => {
  expect(csv.startsWith('﻿')).toBe(true);
  const rows: string[][] = [];
  let row: string[] = [],
    cell = '',
    quoted = false;
  const text = csv.slice(1);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else cell += ch;
  }
  return rows;
};
const wine = (id: string, owner: string, fields: Record<string, unknown> = {}) => {
  const row = {
    id,
    owner_id: owner,
    producer: 'Domaine Roulot',
    wine_name: 'Meursault',
    vintage: 2019,
    created_at: '2026-11-01T10:00:00Z',
    updated_at: '2026-11-02T10:00:00Z',
    ...fields,
  };
  const keys = Object.keys(row);
  database.sql
    .prepare(`INSERT INTO wines(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`)
    .run(...(Object.values(row) as never[]));
};

it('keeps quotes, commas and line breaks inside one cell', () => {
  expect(csvCell('Clos "des" Mouches, 1er')).toBe('"Clos ""des"" Mouches, 1er"');
  expect(csvCell('line one\nline two')).toBe('"line one\nline two"');
  expect(csvCell(null)).toBe('');
  expect(csvCell(92.5)).toBe('92.5');
});

it('stops spreadsheet apps running a note as a formula', () => {
  expect(csvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
  expect(csvCell('+1 great')).toBe("'+1 great");
  expect(csvCell('-')).toBe("'-");
  expect(csvCell(-3)).toBe('-3');
});

it("exports only the signed-in person's wines, with their tasting and photo count", async () => {
  wine('mine', 'owner', {
    tasting_date: '2026-11-01',
    rating: 94,
    favorite: 1,
    tasting_notes: 'Lemon, "flint",\nlong',
    tags_json: '["Burgundy","birthday"]',
    grape_blend_json: '[{"grape":"Chardonnay","percentage":100}]',
    price: 120,
    currency: 'HKD',
  });
  wine('nv', 'owner', {
    wine_name: 'Grande Cuvée',
    vintage: null,
    vintage_kind: 'non_vintage',
    tasting_date: '2026-10-01',
  });
  wine('theirs', 'member', { producer: 'Someone Else' });
  database.sql
    .prepare(
      "INSERT INTO tastings(id,owner_id,name,tasting_date,created_at,updated_at) VALUES('t1','owner','Friday dinner','2026-11-01','x','x')",
    )
    .run();
  database.sql
    .prepare(
      "INSERT INTO wine_experiences(id,owner_id,wine_id,tasting_id,location_name,created_at,updated_at) VALUES('e1','owner','mine','t1','Hong Kong','x','x')",
    )
    .run();
  database.sql
    .prepare(
      "INSERT INTO wine_images(id,owner_id,wine_id,object_key,content_type,byte_size,width,height,upload_status,created_at) VALUES('i1','owner','mine','k','image/jpeg',1,1,1,'uploaded','x')",
    )
    .run();

  const [header, first, second, ...rest] = parse(await journalCsv(database.db, 'owner'));
  expect(header).toEqual(JOURNAL_COLUMNS);
  expect(rest).toEqual([]);
  const cell = (row: string[], name: string) => row[JOURNAL_COLUMNS.indexOf(name)];
  expect(cell(first, 'Producer')).toBe('Domaine Roulot');
  expect(cell(first, 'Tasting notes')).toBe('Lemon, "flint",\nlong');
  expect(cell(first, 'Grapes')).toBe('Chardonnay 100%');
  expect(cell(first, 'Tags')).toBe('Burgundy; birthday');
  expect(cell(first, 'Favourite')).toBe('Yes');
  expect(cell(first, 'Tasting')).toBe('Friday dinner');
  expect(cell(first, 'Place')).toBe('Hong Kong');
  expect(cell(first, 'Photos')).toBe('1');
  expect(cell(second, 'Vintage')).toBe('NV');
});

it('exports the cellar the same way', async () => {
  const holding = (id: string, owner: string, producer: string) =>
    database.sql
      .prepare(
        `INSERT INTO cellar_holdings(id,owner_id,producer,wine_name,vintage,bottles,match_key,created_at,updated_at)
   VALUES(?,?,?,'Meursault',2019,6,?,'x','x')`,
      )
      .run(id, owner, producer, id);
  holding('h1', 'owner', 'Domaine Roulot');
  holding('h2', 'member', 'Someone Else');
  const [header, ...rows] = parse(await cellarCsv(database.db, 'owner'));
  expect(header.slice(0, 3)).toEqual(['Producer', 'Wine', 'Vintage']);
  expect(rows).toEqual([
    ['Domaine Roulot', 'Meursault', '2019', '', '', '', '', '', '6', '750', '', '', '', '', '', ''],
  ]);
});
