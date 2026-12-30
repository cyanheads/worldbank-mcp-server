/**
 * @fileoverview Workbook discovery, literal data cells and historical classifications through dispatch.
 * @module tests/tools/worldbank-workbooks.test
 */
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { writeXlsx } from 'hucre/xlsx';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { worldbankGetCommodityPrices as prices } from '@/mcp-server/tools/definitions/worldbank-get-commodity-prices.tool.js';
import { worldbankGetCountry as country } from '@/mcp-server/tools/definitions/worldbank-get-country.tool.js';
import { worldbankListCountries as list } from '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js';
import { initWorldBankApiService } from '@/services/worldbank/worldbank-service.js';

const historyURL = 'https://datacatalogfiles.worldbank.org/ddh-published/0037712/new.xlsx';
const priceURL =
  'https://thedocs.worldbank.org/en/doc/test/related/CMO-Historical-Data-Monthly.xlsx';
const name = 'Historical classification by income, lending, and fragile status';
const requests: URL[] = [];
const monthly = await writeXlsx({
  sheets: [
    { name: 'Other', rows: [['ignore']] },
    {
      name: 'Monthly Prices',
      rows: [
        ['World Bank Commodity Price Data (The Pink Sheet)'],
        ['nominal'],
        ['USD'],
        ['Updated on December 02, 2026'],
        [null, 'Urea ', 'Palm oil', 'Palm kernel oil', 'Beef **', 'Natural gas index'],
        [null, '($/mt)', '($/mt)', '($/mt)', '($/kg)', '(2010=100)'],
        ['2026M10', '…', '...', '#VALUE!', 0, 112],
        ['2026M11', 414.4, 1086, 2630, 7.02, 181.9],
      ],
    },
    {
      name: 'Description',
      rows: [
        ['*', 'denotes forecast series'],
        ['**', 'Beef, replacement series from January 2024'],
        [null, 'October 2026: Replacement series for Palm oil from January 2026.'],
        [null, 'December 2026: Prices for lamb and Urea were updated.'],
        [null, 'Some oilseed prices are estimates.'],
      ],
    },
  ],
});
const historical = await writeXlsx({
  sheets: [
    {
      name: 'list',
      rows: [
        ['country', 'country_name', 'year', 'fcv', 'income', 'lending', 'Notes'],
        ['ZMB', 'Zambia', 1988, null, 'Low income'],
        ['ZMB', 'Zambia', 2021, 'No', 'Lower middle income', 'IDA'],
        ['ZMB', 'Zambia', 2022, 'No', 'Low income', 'IDA'],
        ['ZMB', 'Zambia', 2023, 'No', 'Lower middle income', 'IDA'],
        ['ZMB', 'Zambia', 2024, 'No', 'Lower middle income', 'IDA'],
        ['TWN', 'Taiwan, China', 2022, 'No', 'High income'],
        ['VEN', 'Venezuela, RB', 2022, 'Yes', 'Unclassified', 'IBRD'],
        ['ETH', 'Ethiopia', 2022, null, null, 'IDA'],
      ],
    },
  ],
});
const current = {
  id: 'ZMB',
  name: 'Zambia',
  iso2Code: 'ZM',
  region: { id: 'SSF', value: 'Sub-Saharan Africa' },
  incomeLevel: { id: 'LMC', value: 'Lower middle income' },
  lendingType: { id: 'IDX', value: 'IDA' },
};
beforeEach(() => {
  initWorldBankApiService({} as never, createInMemoryStorage());
  requests.length = 0;
  vi.stubGlobal('fetch', async (input: Request | string | URL) => {
    const u = new URL(input instanceof Request ? input.url : input);
    requests.push(u);
    if (u.pathname === '/en/research/commodity-markets')
      return new Response(`<a href="${priceURL}">Monthly</a>`);
    if (u.href === priceURL) return new Response(monthly);
    if (u.pathname === '/resources')
      return Response.json({
        data: [
          {
            name,
            last_updated_date: '2025-01-01T00:00:00+00:00',
            distribution: { url: 'https://datacatalogfiles.worldbank.org/old.xlsx' },
          },
          {
            name,
            last_updated_date: '2026-11-16T00:00:00+00:00',
            distribution: { url: historyURL },
          },
        ],
      });
    if (u.href === historyURL) return new Response(historical);
    if (u.pathname.toUpperCase().endsWith('/TWN') || u.pathname.toUpperCase().endsWith('/ZZZ'))
      return Response.json([{ page: 1, pages: 0, total: 0 }, null]);
    if (u.pathname.startsWith('/v2/country'))
      return Response.json([{ page: 1, pages: 1, total: 1 }, [current]]);
    throw Error(u.pathname);
  });
});
afterEach(() => vi.unstubAllGlobals());
const text = (r: Awaited<ReturnType<typeof runToolContract>>) =>
  r.content.map((b) => ('text' in b ? b.text : '')).join(' ');
it('selects named sheets, preserves units and notes, and serves a complete latest month', async () => {
  const r = await runToolContract(prices, {});
  expect(r.structuredContent).toMatchObject({
    updatedOn: '2026-12-02',
    totalCount: 5,
    prices: expect.arrayContaining([
      {
        commodity: 'Urea',
        month: '2026-11',
        unit: '($/mt)',
        price: 414.4,
        note: 'December 2026: Prices for lamb and Urea were updated.',
      },
      expect.objectContaining({
        commodity: 'Palm oil',
        note: expect.stringContaining('Replacement series for Palm oil'),
      }),
      expect.objectContaining({ commodity: 'Palm kernel oil', note: null }),
      expect.objectContaining({
        commodity: 'Beef',
        note: 'Beef, replacement series from January 2024',
      }),
    ]),
  });
  expect(text(r)).toContain('replacement series');
  expect(r.structuredContent).toMatchObject({
    publicationNotes: expect.arrayContaining(['Some oilseed prices are estimates.']),
  });
  expect(text(r)).toContain('Some oilseed prices are estimates.');
  expect(text(r)).toContain('181');
  expect(requests).toHaveLength(2);
  const again = await runToolContract(prices, {
    commodities: ['oil, PALM', 'kernel'],
    date_from: '2026-10',
    per_page: 2,
  });
  expect(again.structuredContent).toMatchObject({
    totalCount: 4,
    totalPages: 2,
    prices: [
      { commodity: 'Palm oil', price: 1086 },
      { commodity: 'Palm kernel oil', price: 2630 },
    ],
  });
  expect(requests).toHaveLength(2);
});
it('distinguishes zero, unavailable cells, a page past the end and no records', async () => {
  const r = await runToolContract(prices, { date_to: '2026-10' });
  expect(r.structuredContent).toMatchObject({
    prices: [{ price: null }, { price: null }, { price: null }, { price: 0 }, { price: 112 }],
  });
  expect(text(r)).toContain('null');
  const end = await runToolContract(prices, { page: 2, per_page: 4001 });
  expect(end.structuredContent).toMatchObject({
    prices: [],
    totalCount: 5,
    notice: expect.stringMatching(/past.*reduced/i),
  });
  expect((await runToolContract(prices, { date_from: '2040-01' })).structuredContent).toMatchObject(
    { totalCount: 0, notice: expect.stringContaining('2040-01') },
  );
});
it('rejects bad ranges locally and identifies a single missed commodity', async () => {
  for (const args of [{ date_from: '2026-13' }, { date_from: '2026-04', date_to: '2026-03' }])
    expect((await runToolContract(prices, args)).isError).toBe(true);
  expect(requests).toEqual([]);
  const r = await runToolContract(prices, { commodities: ['Urea', 'nothing'] });
  expect(r.structuredContent).toMatchObject({ error: { data: { reason: 'unknown_commodity' } } });
  expect(text(r)).toContain('nothing');
  expect(text(r)).toContain('Palm oil');
});
it('follows a workbook-only ID to history without claiming current classifications', async () => {
  const r = await runToolContract(country, { country_code: 'twn', include_history: true });
  expect(r.structuredContent).toMatchObject({
    id: 'TWN',
    iso2: null,
    incomeLevel: null,
    region: null,
    lendingType: null,
    classificationHistory: [
      { fromFiscalYear: 2023, toFiscalYear: 2023, incomeLevel: 'High income' },
    ],
    notice: expect.stringContaining('current metadata'),
  });
  expect(text(r)).toContain('High income');
  expect(text(r)).toContain('current metadata');
  for (const args of [{ country_code: 'TWN' }, { country_code: 'ZZZ', include_history: true }]) {
    expect((await runToolContract(country, args)).structuredContent).toMatchObject({
      error: { data: { reason: 'country_not_found' } },
    });
  }
});
it('joins adjacent years only and leaves current metadata intact', async () => {
  const r = await runToolContract(country, { country_code: 'ZMB', include_history: true });
  expect(r.structuredContent).toMatchObject({
    incomeLevel: { id: 'LMC' },
    classificationHistory: [
      { fromFiscalYear: 1989, toFiscalYear: 1989, lendingCategory: null, fragile: null },
      { fromFiscalYear: 2022, toFiscalYear: 2022 },
      { fromFiscalYear: 2023, toFiscalYear: 2023, incomeLevel: 'Low income', fragile: false },
      { fromFiscalYear: 2024, toFiscalYear: 2025, lendingCategory: 'IDA' },
    ],
  });
  expect(text(r)).toContain('2023');
  expect(text(r)).toContain('Low income');
});
it('filters the historical population before paging and retains coverage gaps', async () => {
  const r = await runToolContract(list, {
    fiscal_year: 2023,
    income_level: 'low',
    lending_type: 'IDX',
  });
  expect(r.structuredContent).toMatchObject({
    appliedFilters: { fiscalYear: 2023, incomeLevel: 'LIC' },
    totalCount: 1,
    countries: [{ id: 'ZMB', incomeLevel: { id: 'LIC' }, lendingType: 'IDA', fragile: false }],
  });
  expect(text(r)).toContain('2023');
  expect(text(r)).toContain('ZMB');
  const all = await runToolContract(list, { fiscal_year: 2023 });
  expect(all.structuredContent).toMatchObject({
    totalCount: 4,
    countries: expect.arrayContaining([
      expect.objectContaining({ id: 'TWN' }),
      expect.objectContaining({ id: 'ETH', incomeLevel: null }),
      expect.objectContaining({ id: 'VEN', incomeLevel: { id: 'INX', name: 'Unclassified' } }),
    ]),
  });
  expect((await runToolContract(list, { fiscal_year: 2026 })).isError).toBe(true);
  expect((await runToolContract(list, { fiscal_year: 2023, source_id: '16' })).isError).toBe(true);
});
