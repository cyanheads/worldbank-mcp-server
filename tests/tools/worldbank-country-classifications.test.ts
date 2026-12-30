/** @fileoverview Country classification requests through both tool surfaces.
 * @module tests/tools/worldbank-country-classifications.test
 */
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { writeXlsx } from 'hucre/xlsx';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { worldbankGetCountry as get } from '@/mcp-server/tools/definitions/worldbank-get-country.tool.js';
import { worldbankListCountries as list } from '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js';
import { initWorldBankApiService } from '@/services/worldbank/worldbank-service.js';

const requests: URL[] = [];
const text = (r: Awaited<ReturnType<typeof runToolContract>>) =>
  r.content.map((b) => ('text' in b ? b.text : '')).join(' ');
beforeEach(() => {
  initWorldBankApiService({} as never, createInMemoryStorage());
  requests.length = 0;
  vi.stubGlobal('fetch', async (input: Request | string | URL) => {
    const u = new URL(input instanceof Request ? input.url : input);
    requests.push(u);
    const page = (rows: unknown[]) =>
      Response.json([{ page: 1, pages: 1, total: rows.length }, rows]);
    if (u.pathname === '/v2/region')
      return page([
        { code: 'SSF', name: 'Sub-Saharan Africa ' },
        { code: 'SSA', name: 'Sub-Saharan Africa (excluding high income)' },
        { code: 'MEA', name: 'Middle East, North Africa, Afghanistan & Pakistan' },
      ]);
    if (u.pathname === '/v2/incomeLevel')
      return page([
        { id: 'LIC', value: 'Low income' },
        { id: 'LMC', value: 'Lower middle income' },
      ]);
    if (u.pathname !== '/v2/country') throw Error(u.pathname);
    for (const key of ['region', 'incomeLevel']) {
      const value = u.searchParams.get(key);
      if (
        value
          ?.split(';')
          .some(
            (part) =>
              !['SSF', 'SSA', 'MEA', 'LDC', 'AFE', 'LIC', 'LMC'].includes(part.toUpperCase()),
          )
      )
        return Response.json([
          { message: [{ id: '120', key: 'Invalid value', value: 'Invalid value' }] },
        ]);
    }
    return page([]);
  });
});
afterEach(() => vi.unstubAllGlobals());
it('passes grouping codes directly and reports an empty intersection', async () => {
  const r = await runToolContract(list, { region: 'afe;LDC', income_level: 'LIC' });
  expect(requests).toHaveLength(1);
  expect(r.structuredContent).toMatchObject({ totalCount: 0, countries: [] });
  expect(text(r)).toContain('AND');
});
it.each([true, false])(
  'matches complete names in lists (include_aggregates=%s)',
  async (include_aggregates) => {
    const r = await runToolContract(list, {
      region:
        ' Sub-Saharan Africa ;Sub-Saharan Africa (excluding high income); Middle East, North Africa, Afghanistan and Pakistan ',
      income_level: 'LoW ;lower MIDDLE income;LMC',
      include_aggregates,
    });
    expect(r.structuredContent).toMatchObject({
      appliedFilters: { region: 'SSF;SSA;MEA', incomeLevel: 'LIC;LMC;LMC' },
    });
    expect(text(r)).toContain('SSF;SSA;MEA');
    expect(requests.at(-1)?.searchParams.get('incomeLevel')).toBe('LIC;LMC;LMC');
  },
);
it.each([
  {
    region: 'SSF',
    income_level: 'LIC;LMC;ZZZ',
    key: 'income_level',
    codes: 'HIC, INX, LIC, LMC, LMY, MIC, UMC',
  },
  {
    region: 'LDC;ZZZ',
    income_level: 'LIC',
    key: 'region',
    codes: 'EAS, ECS, LCN, MEA, NAC, SAS, SSF',
  },
])('identifies the rejected $key member', async ({ region, income_level, key, codes }) => {
  const r = await runToolContract(list, { region, income_level });
  expect(r.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_filter', field: key, value: 'ZZZ' } },
  });
  expect(text(r)).toContain(key);
  expect(text(r)).toContain('ZZZ');
  expect(text(r)).toContain(codes);
});
it('rejects source filters before catalog lookup', async () => {
  const r = await runToolContract(list, { region: 'Sub-Saharan Africa', source_id: '2' });
  expect(r.structuredContent).toMatchObject({
    error: { data: { reason: 'unsupported_source_filter' } },
  });
  expect(requests).toEqual([]);
});

it('uses all catalog pages and retains the complete normalized label', async () => {
  const getPage = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json([
        { page: '1', pages: '2', total: '2' },
        [{ code: 'NAC', name: 'North America' }],
      ]),
    )
    .mockResolvedValueOnce(
      Response.json([
        { page: '2', pages: '2', total: '2' },
        [{ code: 'AFW', name: 'Africa Western and Central' }],
      ]),
    )
    .mockResolvedValueOnce(Response.json([{ page: 1, pages: 1, total: 0 }, []]));
  vi.stubGlobal('fetch', getPage);
  const result = await runToolContract(list, { region: 'Africa Western & Central;NAC' });
  expect(result.structuredContent).toMatchObject({ appliedFilters: { region: 'AFW;NAC' } });
  expect(text(result)).toContain('AFW;NAC');
  expect(getPage).toHaveBeenCalledTimes(3);
});
it('reports a missing workbook as retryable', async () => {
  vi.stubGlobal('fetch', async () => Response.json([{ page: 1, pages: 1, total: 0 }, []]));
  const result = await runToolContract(list, { fiscal_year: 2022 });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'upstream_unavailable', retryable: true } },
  });
  expect(text(result)).toContain('Retry');
});
it('selects historical income groups and lending with missing metadata, through the last page', async () => {
  const url = 'https://datacatalogfiles.worldbank.org/current.xlsx';
  const book = await writeXlsx({
    sheets: [
      {
        name: 'list',
        rows: [
          ['country', 'country_name', 'year', 'fcv', 'income', 'lending'],
          ['TWN', 'Taiwan, China', 1989, null, 'High income'],
          ['TWN', 'Taiwan, China', 2022, 'No', 'High income'],
          ['AAA', 'Economy A', 2022, 'Yes', 'Upper middle income', 'Blend'],
          ['BBB', 'Economy B', 2022, null, 'Lower middle income', 'IBRD'],
          ['CCC', 'Economy C', 2022, null, 'Low income', 'IDA'],
          ['DDD', 'Economy D', 2022],
        ],
      },
    ],
  });
  vi.stubGlobal('fetch', async (input: Request | string | URL) => {
    const u = new URL(input instanceof Request ? input.url : input);
    if (u.href === url) return new Response(book);
    if (u.pathname === '/resources')
      return Response.json({
        data: [
          {
            name: 'Historical classification by income, lending, and fragile status',
            last_updated_date: '2026-11-16T00:00:00Z',
            distribution: { url },
          },
        ],
      });
    return Response.json([
      { page: 1, pages: 1, total: 1 },
      [
        {
          id: 'AAA',
          iso2Code: 'AA',
          name: 'Economy A',
          region: { id: 'SSF', value: 'Sub-Saharan Africa' },
          incomeLevel: { id: 'LIC', value: 'Low income' },
        },
      ],
    ]);
  });
  const fy = { fiscal_year: 2023 };
  const first = await runToolContract(list, { ...fy, income_level: 'MIC', per_page: 1 });
  expect(first.structuredContent).toMatchObject({
    totalCount: 2,
    totalPages: 2,
    countries: [{ id: 'AAA', fragile: true, lendingType: 'Blend', incomeLevel: { id: 'UMC' } }],
  });
  expect(text(first)).toContain('**Fragile:** true');
  for (const [lending_type, id] of [
    ['IDB', 'AAA'],
    ['IBD', 'BBB'],
    ['IDX', 'CCC'],
    ['LNX', 'TWN'],
  ] as const) {
    const result = await runToolContract(list, { ...fy, lending_type });
    expect(result.structuredContent).toMatchObject({ countries: [{ id }], totalCount: 1 });
    expect(text(result)).toContain(id);
  }
  const past = await runToolContract(list, { ...fy, income_level: 'LMY', per_page: 1, page: 4 });
  expect(past.structuredContent).toMatchObject({ totalCount: 3, countries: [] });
  expect(text(past)).toContain('past');
  const early = await runToolContract(list, { fiscal_year: 1990, lending_type: 'LNX' });
  expect(early.structuredContent).toMatchObject({ totalCount: 0 });
  const raw = await runToolContract(list, { ...fy, per_page: 301, filter: 'DDD' });
  expect(raw.structuredContent).toMatchObject({
    countries: [
      { id: 'DDD', iso2: null, region: null, lendingType: null, fragile: null, incomeLevel: null },
    ],
    appliedFilters: { perPage: 300 },
  });
  expect(text(raw)).toContain('reduced');
  const invalid = await runToolContract(list, { ...fy, income_level: 'LIC;ZZZ' });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_filter', value: 'ZZZ' } },
  });
  expect(text(invalid)).toContain('ZZZ');
  const missing = await runToolContract(list, { fiscal_year: 1991 });
  expect(missing.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_fiscal_year' } },
  });
  expect(text(missing)).toContain('1991');
  const absent = await runToolContract(get, { country_code: 'AAA', include_history: true });
  expect(absent.structuredContent).toMatchObject({
    classificationHistory: [{ fromFiscalYear: 2023, lendingCategory: 'Blend' }],
  });
});
