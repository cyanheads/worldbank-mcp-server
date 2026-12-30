/**
 * @fileoverview Fiscal-year classifications published separately from the current Indicators index.
 * @module services/worldbank/classification-history
 */
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { dailyWorkbook, workbookBytes, workbookRows } from '@/services/workbooks/workbook.js';
import type { Country } from './types.js';

const title = 'Historical classification by income, lending, and fragile status';
const catalogOrigin = 'https://ddh-openapi.worldbank.org';
const releases = z.object({ data: z.array(z.looseObject({ name: z.string() })) });
const publication = z.object({
  last_updated_date: z.iso.datetime({ offset: true }),
  distribution: z.object({ url: z.url() }),
});
const incomeCodes = new Map([
  ['High income', 'HIC'],
  ['Upper middle income', 'UMC'],
  ['Lower middle income', 'LMC'],
  ['Low income', 'LIC'],
  ['Unclassified', 'INX'],
]);
const lendingCodes = new Map([
  ['IBRD', 'IBD'],
  ['Blend', 'IDB'],
  ['IDA', 'IDX'],
]);
const record = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  year: z.number().int(),
  fcv: z.enum(['Yes', 'No']).nullish(),
  income: z
    .string()
    .trim()
    .refine((value) => incomeCodes.has(value))
    .nullish(),
  lending: z
    .string()
    .trim()
    .refine((value) => lendingCodes.has(value))
    .nullish(),
});
type Entry = z.infer<typeof record>;

/** The Bank dates each row by the July start of the fiscal year. */
export const classifications = dailyWorkbook(async (ctx) => {
  const bytes = await workbookBytes(
    `${catalogOrigin}/resources?dataset_unique_id=0037712`,
    catalogOrigin,
    ctx,
  );
  const { data } = releases.parse(JSON.parse(new TextDecoder().decode(bytes)));
  const latest = data
    .filter((item) => item.name === title)
    .map((item) => publication.parse(item))
    .sort((a, b) => Date.parse(b.last_updated_date) - Date.parse(a.last_updated_date))[0];
  if (!latest) throw new Error('No historical classification workbook in the WDI catalog.');
  const book = await workbookBytes(
    latest.distribution.url,
    'https://datacatalogfiles.worldbank.org',
    ctx,
  );
  const [header, ...rows] = await workbookRows(book, 'list', ctx);
  if (
    header?.slice(0, 6).join(',') !== 'country,country_name,year,fcv,income,lending' ||
    !rows.length
  )
    throw new Error('Unexpected classification worksheet.');
  const years = new Map<number, Map<string, Entry>>();
  for (const [id, name, year, fcv, income, lending] of rows) {
    const item = record.parse({ id, name, year, fcv, income, lending });
    const fiscalYear = item.year + 1;
    let group = years.get(fiscalYear);
    if (!group) {
      group = new Map();
      years.set(fiscalYear, group);
    }
    if (group.has(item.id)) throw new Error('Duplicate classification record.');
    group.set(item.id, item);
  }
  return years;
});

/** Classification notes apply across both country tools. */
export const classificationNotes =
  'Blank cells are unknown (null). Lending records from the 1990s are under review. From FY2027 the narrower FCV list measures exposure to conflict fatalities, replacing the combined conflict and institutional fragility list.';

/** Merge adjacent identical observations only. No interpolation across missing years. */
export function historySpans(years: Awaited<ReturnType<typeof classifications>>, id: string) {
  const spans: Array<{
    fromFiscalYear: number;
    toFiscalYear: number;
    incomeLevel: string | null;
    lendingCategory: string | null;
    fragile: boolean | null;
  }> = [];
  for (const year of [...years.keys()].sort((a, b) => a - b)) {
    const row = years.get(year)?.get(id);
    if (!row) continue;
    const incomeLevel = row.income ?? null,
      lendingCategory = row.lending ?? null,
      fragile = row.fcv == null ? null : row.fcv === 'Yes';
    const prev = spans.at(-1);
    if (
      prev &&
      prev.toFiscalYear + 1 === year &&
      prev.incomeLevel === incomeLevel &&
      prev.lendingCategory === lendingCategory &&
      prev.fragile === fragile
    )
      prev.toFiscalYear = year;
    else
      spans.push({
        fromFiscalYear: year,
        toFiscalYear: year,
        incomeLevel,
        lendingCategory,
        fragile,
      });
  }
  return spans;
}

/** Historical lists use the workbook population, even for economies absent from Indicators. */
export function historicalCountries(
  years: Awaited<ReturnType<typeof classifications>>,
  fiscalYear: number,
  current: Country[],
  opts: { region?: string; incomeLevel?: string; lendingType?: string },
) {
  const rows = years.get(fiscalYear);
  if (!rows)
    throw validationError(
      `No classifications for fiscal_year=${fiscalYear}. Select a fiscal year in FY${Math.min(...years.keys())}–${Math.max(...years.keys())}.`,
      { reason: 'invalid_fiscal_year', fiscalYear },
    );
  const index = new Map(current.map((c) => [c.id, c]));
  const incomes = new Set(opts.incomeLevel?.toUpperCase().split(';'));
  if (incomes.has('LMY')) {
    incomes.add('LIC');
    incomes.add('MIC');
  }
  if (incomes.has('MIC')) {
    incomes.add('LMC');
    incomes.add('UMC');
  }
  return [...rows.values()].flatMap((row) => {
    const metadata = index.get(row.id);
    if (opts.region && !metadata) return [];
    const code = row.income ? incomeCodes.get(row.income) : undefined;
    if (incomes.size && (!code || !incomes.has(code))) return [];
    const lending = row.lending
      ? lendingCodes.get(row.lending)
      : fiscalYear >= 2001 && row.income
        ? 'LNX'
        : undefined;
    if (opts.lendingType && lending !== opts.lendingType) return [];
    return [
      {
        id: row.id,
        name: row.name,
        iso2: metadata?.iso2 ?? null,
        region: metadata?.region ?? null,
        capitalCity: metadata?.capitalCity ?? null,
        longitude: metadata?.longitude ?? null,
        latitude: metadata?.latitude ?? null,
        isAggregate: false,
        incomeLevel: row.income && code ? { name: row.income, id: code } : null,
        lendingType: row.lending ?? (lending === 'LNX' ? 'Not classified' : null),
        fragile: row.fcv == null ? null : row.fcv === 'Yes',
      },
    ];
  });
}
