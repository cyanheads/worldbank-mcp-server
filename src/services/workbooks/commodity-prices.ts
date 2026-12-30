/**
 * @fileoverview World Bank Pink Sheet monthly series in source column order, latest month first.
 * @module services/workbooks/commodity-prices
 */
import { z } from '@cyanheads/mcp-ts-core';
import { type DefaultTreeAdapterMap, parse } from 'parse5';
import { foldText } from '@/services/worldbank/country-aliases.js';
import { dailyWorkbook, workbookBytes, workbookRows } from './workbook.js';

const PAGE = 'https://www.worldbank.org/en/research/commodity-markets';
const FILE = 'CMO-Historical-Data-Monthly.xlsx';

/** Search the parsed links because the release directory changes with each edition. */
function monthlyLink(html: string): string {
  const nodes: DefaultTreeAdapterMap['node'][] = [parse(html)];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) break;
    if ('childNodes' in node) for (const child of node.childNodes) nodes.push(child);
    if ('tagName' in node && node.tagName === 'a') {
      const href = node.attrs.find((a) => a.name === 'href')?.value;
      if (href?.includes(FILE)) {
        const link = new URL(href, PAGE);
        if (link.origin === 'https://thedocs.worldbank.org' && link.pathname.endsWith(`/${FILE}`))
          return link.href;
      }
    }
  }
  throw new Error('Missing monthly price workbook link.');
}

/** Name and query tokens retain numeric grade distinctions such as 5% versus 25%. */
export function commodityWords(value: string) {
  return foldText(value).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The publication uses shorter names and different word order in revision notes. */
const noteSubjects = new Map([
  ['Coal, South African', 'coal south africa'],
  ['Fish meal', 'fishmeal'],
  ['Tea, Kolkata', 'kolkata'],
  ['Tea, avg 3 auctions', 'average tea'],
  ['Tobacco, US import u.v.', 'tobacco'],
  ['Liquefied natural gas, Japan', 'lng japan'],
  ['Cotton, A Index', 'cotton'],
]);

/** Match whole names anywhere in a note. A single update can cover multiple series. */
function seriesNote(commodity: string, notes: string[]) {
  const names = [commodityWords(commodity).join(' '), noteSubjects.get(commodity)].filter(Boolean);
  const matches = notes.filter((line) => {
    const words = ` ${commodityWords(line).join(' ')} `;
    return names.some((name) => words.includes(` ${name} `));
  });
  return matches.join('\n') || null;
}
function footnotes(rows: unknown[][]) {
  const first = rows.findIndex(([marker]) => String(marker).trim() === '**');
  const forecast = rows.findIndex(
    (row) => String(row[1]).trim().toLowerCase() === 'denotes forecast series',
  );
  return rows
    .slice(forecast >= 0 ? forecast + 1 : first >= 0 ? first : rows.length)
    .flatMap((row) => (typeof row[1] === 'string' ? [row[1].trim()] : []));
}
function priceValue(value: unknown): number | null {
  if (value == null || value === '…' || value === '..' || value === '...' || value === '#VALUE!')
    return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new Error('Unexpected price cell.');
}
const label = z.string().trim().min(1);
const monthId = label.regex(/^(\d{4})M(0[1-9]|1[0-2])$/);

/** Parse by sheet and source month. Empty styled cells past the last series aren't data. */
export const commodityPrices = dailyWorkbook(async (ctx) => {
  const html = new TextDecoder().decode(
    await workbookBytes(PAGE, 'https://www.worldbank.org', ctx),
  );
  const bytes = await workbookBytes(monthlyLink(html), 'https://thedocs.worldbank.org', ctx);
  const rows = await workbookRows(bytes, 'Monthly Prices', ctx);
  const notes = footnotes(await workbookRows(bytes, 'Description', ctx));
  const update = label.parse(rows[3]?.[0]).replace(/^Updated on\s+/i, '');
  if (!/^[A-Za-z]+ \d{1,2}, \d{4}$/.test(update)) throw new Error('Missing workbook vintage.');
  const updatedOn = new Date(`${update} UTC`).toISOString().slice(0, 10);
  const columns = rows[4]?.flatMap((raw, index) => {
    if (index === 0 || raw == null || raw === '') return [];
    const header = label.parse(raw);
    const marked = header.endsWith('**');
    const commodity = marked ? header.slice(0, -2).trimEnd() : header;
    const unit = label.parse(rows[5]?.[index]);
    const note = seriesNote(commodity, notes);
    return [{ commodity, unit, note, index, words: new Set(commodityWords(commodity)) }];
  });
  if (!columns?.length) throw new Error('Missing price series.');
  const months = rows
    .slice(6)
    .filter((row) => row.some((v) => v != null))
    .map((row) => {
      const month = monthId.parse(row[0]).replaceAll('M', '-');
      return { month, values: columns.map((c) => priceValue(row[c.index])) };
    })
    .sort((a, b) => b.month.localeCompare(a.month));
  const latest = months[0]?.month;
  if (!latest || new Set(months.map((m) => m.month)).size !== months.length)
    throw new Error('Missing or duplicated price months.');
  return { updatedOn, months, columns, latest, notes };
});
