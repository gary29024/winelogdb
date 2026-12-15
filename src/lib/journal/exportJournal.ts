/**
 * "Download my journal": a person's own wines and cellar as spreadsheets.
 *
 * CSV, because every spreadsheet app opens it (Excel, Numbers, Google Sheets)
 * and it stays readable as plain text in fifty years. Only the person's own
 * rows are read; wines friends shared carry their owner's notes, not the reader's.
 * Photos are not inside the file; the row says how many the wine has.
 */
import { allHoldings } from '../cellar/list';

type Cell = string | number | null | undefined;

/** Excel needs the byte-order mark to read accented producer names as UTF-8. */
const BOM = '﻿';

/**
 * One spreadsheet cell. A value starting with = + - @ (or a tab or return) would be
 * run as a formula by Excel, so it is prefixed with an apostrophe, which Excel hides.
 * Plain numbers are left alone so prices and ratings stay numbers.
 */
export function csvCell(value: Cell): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(header: string[], rows: Cell[][]): string {
  return BOM + [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** A stored JSON list of text ("["France","Burgundy"]") as "France; Burgundy". */
function list(json: unknown): string {
  if (typeof json !== 'string' || !json) return '';
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.trim()).join('; ') : '';
  } catch {
    return '';
  }
}

/** Grapes with their share where one was recorded: "Merlot 60%; Cabernet Franc 40%". */
function grapes(blendJson: unknown, grapesJson: unknown): string {
  if (typeof blendJson === 'string' && blendJson) {
    try {
      const blend: unknown = JSON.parse(blendJson);
      if (Array.isArray(blend) && blend.length) {
        return blend
          .flatMap((part: { grape?: unknown; percentage?: unknown }) =>
            typeof part?.grape === 'string' && part.grape.trim()
              ? [typeof part.percentage === 'number' ? `${part.grape} ${part.percentage}%` : part.grape]
              : [],
          )
          .join('; ');
      }
    } catch {
      // Fall back to the plain list below.
    }
  }
  return list(grapesJson);
}

const yesNo = (value: unknown) => (Number(value) ? 'Yes' : '');

export const JOURNAL_COLUMNS = [
  'Producer',
  'Wine',
  'Vintage',
  'Country',
  'Region',
  'Appellation',
  'Classification',
  'Style',
  'Colour',
  'Grapes',
  'Alcohol %',
  'Rating',
  'Favourite',
  'Tasting date',
  'Tasting',
  'Venue',
  'Occasion',
  'Place',
  'Price',
  'Currency',
  'Tags',
  'Tasting notes',
  'Photos',
  'LWIN',
  'Added',
  'Last changed',
  'WineLog id',
];

type JournalRow = Record<string, unknown>;

export async function journalCsv(db: D1Database, owner: string): Promise<string> {
  const { results } = await db
    .prepare(
      `SELECT w.*, t.name AS tasting_name, we.location_name,
              (SELECT count(*) FROM wine_images i WHERE i.owner_id=w.owner_id AND i.wine_id=w.id) AS photo_count
         FROM wines w
         LEFT JOIN wine_experiences we ON we.id=(SELECT le.id FROM wine_experiences le
              WHERE le.owner_id=w.owner_id AND le.wine_id=w.id ORDER BY le.created_at DESC LIMIT 1)
         LEFT JOIN tastings t ON t.id=we.tasting_id AND t.owner_id=w.owner_id
        WHERE w.owner_id=?
        ORDER BY coalesce(w.tasting_date, substr(w.created_at,1,10)) DESC, w.created_at DESC`,
    )
    .bind(owner)
    .all<JournalRow>();
  const text = (value: unknown) => (typeof value === 'string' ? value : value == null ? '' : String(value));
  const number = (value: unknown) => (typeof value === 'number' ? value : null);
  const rows = results.map((w) => [
    text(w.producer),
    text(w.wine_name),
    number(w.vintage) ??
      (w.vintage_kind === 'non_vintage' ? 'NV' : w.vintage_kind === 'multi_vintage' ? 'Multi-vintage' : ''),
    text(w.country),
    text(w.region),
    text(w.appellation),
    text(w.classification_override || w.classification),
    text(w.wine_style),
    text(w.colour),
    grapes(w.grape_blend_json, w.grapes_json),
    number(w.alcohol_percentage),
    number(w.rating),
    yesNo(w.favorite),
    text(w.tasting_date),
    text(w.tasting_name),
    text(w.venue),
    text(w.event),
    text(w.location_name),
    number(w.price),
    text(w.currency),
    list(w.tags_json),
    text(w.tasting_notes),
    number(w.photo_count) ?? 0,
    text(w.lwin11 || w.lwin7),
    text(w.created_at).slice(0, 10),
    text(w.updated_at).slice(0, 10),
    text(w.id),
  ]);
  return toCsv(JOURNAL_COLUMNS, rows);
}

export const CELLAR_COLUMNS = [
  'Producer',
  'Wine',
  'Vintage',
  'Country',
  'Region',
  'Appellation',
  'Classification',
  'Style',
  'Bottles',
  'Bottle size (ml)',
  'Purchase price',
  'Currency',
  'Bought on',
  'Merchant',
  'Where it is kept',
  'Notes',
];

export async function cellarCsv(db: D1Database, owner: string): Promise<string> {
  const rows = (await allHoldings(db, owner)).map((h) => [
    h.producer,
    h.wineName,
    h.vintage,
    h.country,
    h.region,
    h.appellation,
    h.classification,
    h.wineStyle,
    h.bottles,
    h.bottleSizeMl,
    h.purchasePrice,
    h.currency,
    h.purchasedAt,
    h.merchant,
    h.location,
    h.notes,
  ]);
  return toCsv(CELLAR_COLUMNS, rows);
}

/** "winelog-journal-2026-12-15.csv" */
export const exportFileName = (kind: 'journal' | 'cellar', now = new Date()) =>
  `winelog-${kind}-${now.toISOString().slice(0, 10)}.csv`;
