/**
 * @fileoverview Indicators API wire contracts for source axes, mixed periods and spelling.
 * @module tests/tools/worldbank-statistics-wire.test
 */
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { worldbankGetData } from '@/mcp-server/tools/definitions/worldbank-get-data.tool.js';
import { worldbankListCountries } from '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js';
import { worldbankSearchIndicators } from '@/mcp-server/tools/definitions/worldbank-search-indicators.tool.js';
import { initWorldBankApiService } from '@/services/worldbank/worldbank-service.js';

const country = { id: 'TON', iso2Code: 'TO', name: 'Tonga', region: { id: 'EAS' } };
const init = () => initWorldBankApiService({} as never, createInMemoryStorage());
beforeEach(init);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function page(items: unknown[]) {
  return [{ page: 1, pages: 1, per_page: 10000, total: items.length }, items];
}

it.each([
  ['2', 'Country', 'Time', '2020', 'annual'],
  ['16', 'Country', 'Year', '2020', 'annual'],
  ['77', 'Receiving Countries ', 'Time', '2020Q3', 'quarterly'],
] as const)(
  'reads listings, scoped dates and latest values for source %s',
  async (source_id, geography, period, date, frequency) => {
    const root = `/v2/sources/${source_id}`;
    const source = { id: source_id, name: 'Dataset' };
    const entity = encodeURIComponent(geography.toLowerCase());
    const row = {
      variable: [
        { concept: period, id: `YR${date}`, value: date },
        { concept: geography, id: 'TON', value: 'Tonga' },
        { concept: 'Series', id: 'X' },
      ],
      value: 9.75,
    };
    const listing = (variable: unknown[]) => ({ source: [{ concept: [{ variable }] }] });
    const routes = new Map<string, unknown>([
      ['/v2/country', page([country])],
      [`/v2/source/${source_id}`, page([source])],
      [
        `/v2/source/${source_id}/indicator/X`,
        page([{ id: 'X', name: 'Series', source: { id: source_id, value: 'Dataset' } }]),
      ],
      [
        `${root}/concepts`,
        { source: [{ ...source, concept: [geography, period, 'Series'].map((id) => ({ id })) }] },
      ],
      [`${root}/${entity}`, listing([{ id: 'TON', value: 'Tonga' }])],
      [`${root}/${period.toLowerCase()}`, listing([{ id: `YR${date}` }, { id: 'YR2019' }])],
      [
        `${root}/${entity}/TON/series/X/${period.toLowerCase()}/YR${date}`,
        { source: { data: [row] } },
      ],
      [`${root}/${entity}/TON/series/X`, { source: { data: [row] } }],
    ]);
    vi.stubGlobal('fetch', async (url: string) => {
      const body = routes.get(new URL(url).pathname);
      return body ? Response.json(body) : new Response(null, { status: 404 });
    });
    const list = await runToolContract(worldbankListCountries, { source_id });
    expect(list.structuredContent).toMatchObject({
      countries: [{ id: 'TON', sourceId: source_id }],
    });
    expect(JSON.stringify(list.content)).toContain('Tonga');
    for (const window of [{ date_range: date }, { mrnev: 1 }, { mrv: 1 }]) {
      const reply = await runToolContract(worldbankGetData, {
        source_id,
        countries: 'TO',
        indicator_id: 'X',
        frequency,
        ...window,
      });
      expect(reply.structuredContent).toMatchObject({
        sourceId: source_id,
        data: [{ date, value: 9.75, countryIso3: 'TON' }],
      });
      expect(JSON.stringify(reply.content)).toContain('9.75');
    }
  },
);

it('filters single series before paging, preserving nulls on warm and cold pages', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const rows = ['2030 Target', '2012', '2011', '2010', '2009'].map((date, i) => ({
    indicator: { id: 'X', value: 'Literacy' },
    country: { id: 'TO', value: 'Tonga' },
    countryiso3code: 'TON',
    date,
    value: i === 2 ? null : i,
  }));
  vi.stubGlobal('fetch', async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/v2/country') return Response.json(page([country]));
    const p = Number(u.searchParams.get('page')),
      size = Number(u.searchParams.get('per_page'));
    return Response.json([
      { page: p, pages: Math.ceil(rows.length / size), total: rows.length, per_page: size },
      rows.slice((p - 1) * size, p * size),
    ]);
  });
  const read = (p: number) =>
    runToolContract(worldbankGetData, {
      indicator_id: 'X',
      countries: 'TON',
      frequency: 'annual',
      per_page: 2,
      page: p,
    });
  const first = await read(1);
  expect(first.structuredContent).toMatchObject({
    totalCount: 4,
    totalPages: 2,
    nullCount: 1,
    data: [{ date: '2012' }, { date: '2011', value: null }],
  });
  expect(JSON.stringify(first.content)).not.toContain('2030 Target');
  for (const cold of [false, true]) {
    if (cold) vi.advanceTimersByTime(61_000);
    const next = await read(2);
    expect(next.structuredContent).toMatchObject({
      totalCount: 4,
      data: [{ date: '2010' }, { date: '2009' }],
    });
    expect(JSON.stringify(next.content)).toContain('2009');
    expect((next.structuredContent as { data: unknown[] }).data[0]).not.toHaveProperty(
      'indicatorId',
    );
  }
  expect((await read(3)).structuredContent).toMatchObject({
    totalCount: 4,
    data: [],
    notice: expect.stringContaining('past the end'),
  });
});

it.each([
  { label: 'null paging', body: [null, null] },
  { label: 'missing envelope', body: null },
  { label: 'invalid total', body: [{ pages: 1, total: null }, []] },
  { label: 'invalid pages', body: [{ pages: false, total: 0 }, null] },
  { label: 'non-array rows', body: [{ pages: 1, total: 2 }, {}] },
  { label: 'missing rows', body: [{ pages: 1, total: 2 }, null] },
  { label: 'excess rows', body: [{ pages: 1, total: 0 }, [{ date: '2020' }]] },
  { label: 'null row', body: page([{ date: '2020' }, null]) },
  { label: 'invalid period', body: page([{ date: '2020' }, { date: 2021 }]) },
  { label: 'invalid country', body: page([{ date: '2020' }, { country: { id: 42 } }]) },
])('rejects $label on direct and bounded observation reads', async ({ body }) => {
  for (const wide of [true, false]) {
    vi.stubGlobal('fetch', async (url: string) => {
      if (wide && new URL(url).searchParams.get('per_page') === '1') {
        return Response.json([{ page: 1, pages: 2, total: 2 }, [{ date: '2020', value: 1 }]]);
      }
      return Response.json(body);
    });
    const reply = await runToolContract(worldbankGetData, {
      indicator_id: 'X',
      countries: 'TON',
      frequency: 'annual',
      per_page: 1,
    });
    expect(reply.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_inconsistent' } },
    });
    expect(JSON.stringify(reply.content)).toContain('Retry later');
  }
});

it('accepts a no-data envelope with null rows', async () => {
  vi.stubGlobal('fetch', async () => Response.json([{ page: 0, pages: 0, total: 0 }, null]));
  const reply = await runToolContract(worldbankGetData, { indicator_id: 'X', countries: 'TON' });
  expect(reply.structuredContent).toMatchObject({ totalCount: 0, data: [] });
});

it('offers a replacement latest-value selector before alternate frequencies for an empty year', async () => {
  vi.stubGlobal('fetch', async () => Response.json(page([])));
  const reply = await runToolContract(worldbankGetData, {
    indicator_id: 'X',
    countries: 'TON',
    frequency: 'annual',
    date_range: '2026',
  });
  for (const surface of [JSON.stringify(reply.structuredContent), JSON.stringify(reply.content)]) {
    expect(surface).toMatch(/2026.*mrnev=1.*quarterly/);
  }
});

it('ranks alternate spellings, preserving publisher text and literal substring hits', async () => {
  const items = [
    ['A', 'Literacy', ''],
    ['B', 'Labour force participation rate', ''],
    ['C', 'Labor force participation, total', ''],
    ['D', 'Work', 'Labour force participation'],
    ['E', 'Liters', ''],
    ['F', 'Health centres', ''],
    ['G', 'Fertilizer utilization', ''],
    ['H', 'Specialist', ''],
  ].map(([id, name, sourceNote]) => ({ id, name, sourceNote, source: { id: '2', value: 'WDI' } }));
  vi.stubGlobal('fetch', async () => Response.json(page(items)));
  for (const [query, ids] of [
    ['labour force participation', ['C', 'B', 'D']],
    ['labor force participation', ['C', 'B', 'D']],
    ['litre', ['E']],
    ['liter', ['E', 'A']],
    ['health centers', ['F']],
    ['fertiliser utilisation', ['G']],
    ['specialist', ['H']],
  ] as const) {
    const reply = await runToolContract(worldbankSearchIndicators, { query, source_id: '2' });
    expect(reply.structuredContent).toMatchObject({
      indicators: ids.map((id) => ({ id })),
      appliedFilters: { query },
    });
    expect(JSON.stringify(reply.content)).toContain(query);
    if (query.startsWith('labour'))
      expect(JSON.stringify(reply.content)).toContain('Labor force participation, total');
  }
});
