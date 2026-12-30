/**
 * @fileoverview Wire-level tests for multi-indicator worldbank_get_data (#119):
 * input parsing/deduplication/cap, standard common-source routing, source-scoped
 * pre-validation/ordering/row-limit/Version-dimension requirement, per-indicator
 * confirmRead/mrv/mrnev isolation, cross-issue interactions, and output parity.
 * @module tests/tools/worldbank-get-data-multi-indicator.test
 */

import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { worldbankGetData } from '@/mcp-server/tools/definitions/worldbank-get-data.tool.js';
import {
  dedupeIndicatorIds,
  hasValidIndicatorIds,
  INDICATOR_ARRAY_ITEM_CHARS,
  INDICATOR_LIST_CHARS,
  INDICATOR_LIST_MESSAGE,
  splitIndicatorIds,
} from '@/services/worldbank/identifiers.js';
import {
  getWorldBankApiService,
  initWorldBankApiService,
} from '@/services/worldbank/worldbank-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://api.worldbank.org/v2',
    defaultPerPage: 50,
    catalogCacheTtlMs: 60_000,
    clampLimits: true,
  }),
}));

const COUNTRY_LISTING = [
  { page: 1, pages: 1, per_page: '10000', total: 4 },
  [
    {
      id: 'NGA',
      iso2Code: 'NG',
      name: 'Nigeria',
      region: { id: 'SSF', value: 'Sub-Saharan Africa ' },
      incomeLevel: { id: 'LMC', value: 'Lower middle income' },
      lendingType: { id: 'IDB', value: 'Blend' },
      capitalCity: 'Abuja',
      longitude: '7.48906',
      latitude: '9.05804',
    },
    {
      id: 'USA',
      iso2Code: 'US',
      name: 'United States',
      region: { id: 'NAC', value: 'North America' },
      incomeLevel: { id: 'HIC', value: 'High income' },
      lendingType: { id: 'LNX', value: 'Not classified' },
      capitalCity: 'Washington D.C.',
      longitude: '-77.032',
      latitude: '38.8895',
    },
    {
      id: 'SDN',
      iso2Code: 'SD',
      name: 'Sudan',
      region: { id: 'SSF', value: 'Sub-Saharan Africa ' },
      incomeLevel: { id: 'LIC', value: 'Low income' },
      lendingType: { id: 'IDX', value: 'IDA' },
      capitalCity: 'Khartoum',
      longitude: '32.5363',
      latitude: '15.5932',
    },
    {
      id: 'ERI',
      iso2Code: 'ER',
      name: 'Eritrea',
      region: { id: 'SSF', value: 'Sub-Saharan Africa ' },
      incomeLevel: { id: 'LIC', value: 'Low income' },
      lendingType: { id: 'IDX', value: 'IDA' },
      capitalCity: 'Asmara',
      longitude: '38.9183',
      latitude: '15.3315',
    },
  ],
];

/** Captured live response for NGA × 3 electricity indicators (source 2, 2022:2024). */
const STD_3IND_SRC2 = [
  { page: 1, pages: 1, per_page: 50, total: 9, sourceid: null, lastupdated: '2026-12-16' },
  [
    {
      indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
      country: { id: 'NG', value: 'Nigeria' },
      countryiso3code: 'NGA',
      date: '2024',
      value: 62.5,
      unit: '',
      obs_status: '',
      decimal: 1,
    },
    {
      indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
      country: { id: 'NG', value: 'Nigeria' },
      countryiso3code: 'NGA',
      date: '2023',
      value: 61.2,
      unit: '',
      obs_status: '',
      decimal: 1,
    },
    {
      indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
      country: { id: 'NG', value: 'Nigeria' },
      countryiso3code: 'NGA',
      date: '2022',
      value: 60.5,
      unit: '',
      obs_status: '',
      decimal: 1,
    },
    {
      indicator: {
        id: 'EG.ELC.ACCS.UR.ZS',
        value: 'Access to electricity, urban (% of urban population)',
      },
      country: { id: 'NG', value: 'Nigeria' },
      countryiso3code: 'NGA',
      date: '2024',
      value: 85.5,
      unit: '',
      obs_status: '',
      decimal: 1,
    },
    {
      indicator: {
        id: 'EG.ELC.ACCS.UR.ZS',
        value: 'Access to electricity, urban (% of urban population)',
      },
      country: { id: 'NG', value: 'Nigeria' },
      countryiso3code: 'NGA',
      date: '2023',
      value: 85,
      unit: '',
      obs_status: '',
      decimal: 1,
    },
    {
      indicator: {
        id: 'EG.ELC.ACCS.UR.ZS',
        value: 'Access to electricity, urban (% of urban population)',
      },
      country: { id: 'NG', value: 'Nigeria' },
      countryiso3code: 'NGA',
      date: '2022',
      value: 89,
      unit: '',
      obs_status: '',
      decimal: 1,
    },
    {
      indicator: {
        id: 'EG.ELC.ACCS.RU.ZS',
        value: 'Access to electricity, rural (% of rural population)',
      },
      country: { id: 'NG', value: 'Nigeria' },
      countryiso3code: 'NGA',
      date: '2024',
      value: 23.5,
      unit: '',
      obs_status: '',
      decimal: 1,
    },
    {
      indicator: {
        id: 'EG.ELC.ACCS.RU.ZS',
        value: 'Access to electricity, rural (% of rural population)',
      },
      country: { id: 'NG', value: 'Nigeria' },
      countryiso3code: 'NGA',
      date: '2023',
      value: 32.9,
      unit: '',
      obs_status: '',
      decimal: 1,
    },
    {
      indicator: {
        id: 'EG.ELC.ACCS.RU.ZS',
        value: 'Access to electricity, rural (% of rural population)',
      },
      country: { id: 'NG', value: 'Nigeria' },
      countryiso3code: 'NGA',
      date: '2022',
      value: 27,
      unit: '',
      obs_status: '',
      decimal: 1,
    },
  ],
];

/** Captured live source-scoped response where upstream reverses requested series order. */
const SCOPED_2IND_SRC2 = {
  page: 1,
  pages: 1,
  per_page: 50,
  total: 4,
  lastupdated: '2026-12-16',
  source: {
    id: '2',
    name: 'World Development Indicators',
    data: [
      {
        variable: [
          { concept: 'Country', id: 'NGA', value: 'Nigeria' },
          {
            concept: 'Series',
            id: 'EG.ELC.ACCS.UR.ZS',
            value: 'Access to electricity, urban (% of urban population)',
          },
          { concept: 'Time', id: 'YR2023', value: '2023' },
        ],
        value: 85,
      },
      {
        variable: [
          { concept: 'Country', id: 'NGA', value: 'Nigeria' },
          {
            concept: 'Series',
            id: 'EG.ELC.ACCS.UR.ZS',
            value: 'Access to electricity, urban (% of urban population)',
          },
          { concept: 'Time', id: 'YR2022', value: '2022' },
        ],
        value: 89,
      },
      {
        variable: [
          { concept: 'Country', id: 'NGA', value: 'Nigeria' },
          {
            concept: 'Series',
            id: 'EG.ELC.ACCS.ZS',
            value: 'Access to electricity (% of population)',
          },
          { concept: 'Time', id: 'YR2023', value: '2023' },
        ],
        value: 61.2,
      },
      {
        variable: [
          { concept: 'Country', id: 'NGA', value: 'Nigeria' },
          {
            concept: 'Series',
            id: 'EG.ELC.ACCS.ZS',
            value: 'Access to electricity (% of population)',
          },
          { concept: 'Time', id: 'YR2022', value: '2022' },
        ],
        value: 60.5,
      },
    ],
  },
};

/** Captured live source-57 response for SDN × 2 indicators at Version 202503. */
const SCOPED_2IND_SRC57_VER = {
  page: 1,
  pages: 1,
  per_page: 50,
  total: 2,
  lastupdated: '2025-10-29',
  source: {
    id: '57',
    name: 'WDI Database Archives',
    data: [
      {
        variable: [
          { concept: 'Country', id: 'SDN', value: 'Sudan' },
          { concept: 'Version', id: '202503', value: '2025 Mar' },
          { concept: 'Series', id: 'SP.POP.TOTL', value: 'Population, total' },
          { concept: 'Time', id: 'YR2015', value: '2015' },
        ],
        value: 40024431,
      },
      {
        variable: [
          { concept: 'Country', id: 'SDN', value: 'Sudan' },
          { concept: 'Version', id: '202503', value: '2025 Mar' },
          {
            concept: 'Series',
            id: 'SM.POP.REFG.OR',
            value: 'Refugee population by country or territory of origin',
          },
          { concept: 'Time', id: 'YR2015', value: '2015' },
        ],
        value: 627080,
      },
    ],
  },
};

const CATALOG_ROWS: Record<
  string,
  Array<{ id: string; name: string; source: { id: string; value: string } }>
> = {
  'EG.ELC.ACCS.ZS': [
    {
      id: 'EG.ELC.ACCS.ZS',
      name: 'Access to electricity (% of population)',
      source: { id: '2', value: 'World Development Indicators' },
    },
  ],
  'EG.ELC.ACCS.UR.ZS': [
    {
      id: 'EG.ELC.ACCS.UR.ZS',
      name: 'Access to electricity, urban (% of urban population)',
      source: { id: '2', value: 'World Development Indicators' },
    },
  ],
  'EG.ELC.ACCS.RU.ZS': [
    {
      id: 'EG.ELC.ACCS.RU.ZS',
      name: 'Access to electricity, rural (% of rural population)',
      source: { id: '2', value: 'World Development Indicators' },
    },
  ],
  'SP.POP.TOTL': [
    {
      id: 'SP.POP.TOTL',
      name: 'Population, total',
      source: { id: '2', value: 'World Development Indicators' },
    },
    {
      id: 'SP.POP.TOTL',
      name: 'Population, total',
      source: { id: '57', value: 'WDI Database Archives' },
    },
  ],
  CPTOTSAXN: [
    {
      id: 'CPTOTSAXN',
      name: 'CPI Price, seas. adj.',
      source: { id: '15', value: 'Global Economic Monitor' },
    },
  ],
  'SM.POP.REFG.OR': [
    {
      id: 'SM.POP.REFG.OR',
      name: 'Refugee population by country or territory of origin',
      source: { id: '57', value: 'WDI Database Archives' },
    },
  ],
};

function catalogResponse(id: string): Response {
  const rows = CATALOG_ROWS[id.toUpperCase()] ?? CATALOG_ROWS[id];
  if (!rows) {
    return Response.json([
      { message: [{ id: '120', key: 'Invalid value', value: 'Invalid value' }] },
    ]);
  }
  return Response.json([{ page: 1, pages: 1, per_page: 50, total: rows.length }, rows]);
}

describe('worldbank_get_data multi-indicator support (#119)', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    initWorldBankApiService({} as never, createInMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts comma, semicolon, pipe strings and arrays, deduplicating case-insensitively', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) return catalogResponse(decodeURIComponent(indMatch[1]!));
      if (url.pathname.includes('/indicator/')) {
        expect(url.searchParams.get('source')).toBe('2');
        return Response.json(STD_3IND_SRC2);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS;EG.ELC.ACCS.RU.ZS',
      countries: 'NGA',
      date_range: '2022:2024',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      sourceId?: string;
      indicator: { id: string; name: string };
      indicators: Array<{ id: string; name: string }>;
      data: Array<{ indicatorId?: string; date: string; value: number | null }>;
      appliedFilters: { indicatorId: string };
    };
    expect(structured.sourceId).toBe('2');
    expect(structured.indicator).toEqual({
      id: 'EG.ELC.ACCS.ZS',
      name: 'Access to electricity (% of population)',
    });
    expect(structured.indicators).toEqual([
      { id: 'EG.ELC.ACCS.ZS', name: 'Access to electricity (% of population)' },
      { id: 'EG.ELC.ACCS.UR.ZS', name: 'Access to electricity, urban (% of urban population)' },
      { id: 'EG.ELC.ACCS.RU.ZS', name: 'Access to electricity, rural (% of rural population)' },
    ]);
    expect(structured.data).toHaveLength(9);
    expect(structured.data.map((r) => `${r.indicatorId}:${r.date}`)).toEqual([
      'EG.ELC.ACCS.ZS:2024',
      'EG.ELC.ACCS.ZS:2023',
      'EG.ELC.ACCS.ZS:2022',
      'EG.ELC.ACCS.UR.ZS:2024',
      'EG.ELC.ACCS.UR.ZS:2023',
      'EG.ELC.ACCS.UR.ZS:2022',
      'EG.ELC.ACCS.RU.ZS:2024',
      'EG.ELC.ACCS.RU.ZS:2023',
      'EG.ELC.ACCS.RU.ZS:2022',
    ]);
    expect(structured.appliedFilters.indicatorId).toBe(
      'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS;EG.ELC.ACCS.RU.ZS',
    );
    const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('EG.ELC.ACCS.ZS');
    expect(text).toContain('EG.ELC.ACCS.UR.ZS');
    expect(text).toContain('EG.ELC.ACCS.RU.ZS');
    expect(text).toContain('Serving source ID:** 2');
  });

  it('deduplicates repeated IDs down to a single ID without doubling rows', async () => {
    const singleFixture = [
      { page: 1, pages: 1, per_page: 50, total: 2, sourceid: '2', lastupdated: '2026-12-16' },
      (STD_3IND_SRC2[1] as unknown[]).slice(0, 2),
    ];
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      if (url.pathname === '/v2/country/NGA/indicator/EG.ELC.ACCS.ZS') {
        expect(url.searchParams.get('source')).toBeNull();
        return Response.json(singleFixture);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const result = await runToolContract(worldbankGetData, {
      indicator_id: ['EG.ELC.ACCS.ZS', 'eg.elc.accs.zs'],
      countries: 'NGA',
      date_range: '2023:2024',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      indicator: { id: string; name: string };
      indicators: Array<{ id: string; name: string }>;
      data: Array<{ indicatorId?: string }>;
      appliedFilters: { indicatorId: string };
    };
    expect(structured.data).toHaveLength(2);
    expect(structured.data[0]).not.toHaveProperty('indicatorId');
    expect(structured.indicators).toEqual([structured.indicator]);
    expect(structured.appliedFilters.indicatorId).toBe('EG.ELC.ACCS.ZS');
  });

  it('rejects >60 unique indicator IDs pre-request and allows duplicates that deduplicate to <=60', async () => {
    const sixtyOne = Array.from({ length: 61 }, (_, i) => `IND.${i + 1}`);
    const rejected = await runToolContract(worldbankGetData, {
      indicator_id: sixtyOne,
      countries: 'NGA',
      date_range: '2024',
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'too_many_indicators', count: 61, limit: 60 },
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['all;SP.POP.TOTL', 'SP.POP.TOTL,ALL', ['SP.POP.TOTL', 'all']])(
    'rejects "all" mixed with indicator IDs pre-request: %j',
    async (indicator_id) => {
      const result = await runToolContract(worldbankGetData, {
        indicator_id,
        countries: 'NGA',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'multiple_indicators' },
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('rejects cross-source indicators naming each indicator and its sources', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) return catalogResponse(decodeURIComponent(indMatch[1]!));
      throw new Error(`unmocked: ${url}`);
    });

    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'SP.POP.TOTL;CPTOTSAXN',
      countries: 'NGA',
      date_range: '2022',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'multiple_sources' },
      },
    });
    const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('SP.POP.TOTL');
    expect(text).toContain('World Development Indicators');
    expect(text).toContain('CPTOTSAXN');
    expect(text).toContain('Global Economic Monitor');
  });

  it('rejects unknown IDs in a multi-ID standard call pre-data-request naming the bad IDs', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) return catalogResponse(decodeURIComponent(indMatch[1]!));
      throw new Error(`unmocked: ${url}`);
    });

    const result = await runToolContract(worldbankGetData, {
      indicator_id: ['EG.ELC.ACCS.ZS', 'NOT.A.REAL.IND'],
      countries: 'NGA',
      date_range: '2022',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'indicator_not_found', unknownIndicatorIds: ['NOT.A.REAL.IND'] },
      },
    });
    const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('NOT.A.REAL.IND');
  });

  it('refuses standard-unserved multi-ID calls (id 175) without automatic source-scoped fallback', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) return catalogResponse(decodeURIComponent(indMatch[1]!));
      if (url.pathname.includes('/indicator/')) {
        expect(url.searchParams.get('source')).toBe('57');
        return Response.json([
          {
            message: [
              {
                id: '175',
                key: 'Invalid format',
                value: 'The indicator was not found. It may have been deleted or archived.',
              },
            ],
          },
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'SM.POP.REFG.OR;SP.POP.TOTL',
      countries: 'SDN',
      date_range: '2015',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'indicator_not_queryable', sourceId: '57' },
      },
    });
    const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('SM.POP.REFG.OR');
    expect(text).toContain('SP.POP.TOTL');
    expect(text).toContain('source_id="57"');
  });

  it('source-scoped multi-ID validates IDs, orders rows as requested, and fails on unknown ID', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      if (url.pathname === '/v2/source/2') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id: '2', name: 'World Development Indicators' }],
        ]);
      }
      if (url.pathname === '/v2/sources/2/concepts') {
        return Response.json({
          source: [
            {
              id: '2',
              name: 'World Development Indicators',
              concept: [{ id: 'Country' }, { id: 'Series' }, { id: 'Time' }],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/2/series') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '2',
              concept: [
                {
                  id: 'series',
                  variable: [
                    { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
                    {
                      id: 'EG.ELC.ACCS.UR.ZS',
                      value: 'Access to electricity, urban (% of urban population)',
                    },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/2/country') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            { id: '2', concept: [{ id: 'country', variable: [{ id: 'NGA', value: 'Nigeria' }] }] },
          ],
        });
      }
      if (url.pathname === '/v2/sources/2/time') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '2',
              concept: [
                {
                  id: 'time',
                  variable: [
                    { id: 'YR2022', value: '2022' },
                    { id: 'YR2023', value: '2023' },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.startsWith('/v2/sources/2/country/NGA/series/')) {
        return Response.json(SCOPED_2IND_SRC2);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const ok = await runToolContract(worldbankGetData, {
      source_id: '2',
      indicator_id: ['EG.ELC.ACCS.ZS', 'EG.ELC.ACCS.UR.ZS'],
      countries: 'NGA',
      date_range: '2022:2023',
    });

    expect(ok.isError).toBeFalsy();
    const structured = ok.structuredContent as {
      sourceId: string;
      indicators: Array<{ id: string; name: string }>;
      data: Array<{ indicatorId?: string; date: string; value: number | null }>;
    };
    expect(structured.sourceId).toBe('2');
    expect(structured.data.map((r) => `${r.indicatorId}:${r.date}`)).toEqual([
      'EG.ELC.ACCS.ZS:2023',
      'EG.ELC.ACCS.ZS:2022',
      'EG.ELC.ACCS.UR.ZS:2023',
      'EG.ELC.ACCS.UR.ZS:2022',
    ]);

    const bad = await runToolContract(worldbankGetData, {
      source_id: '2',
      indicator_id: ['EG.ELC.ACCS.ZS', 'NOT.A.REAL.IND'],
      countries: 'NGA',
      date_range: '2022:2023',
    });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'indicator_not_found', unknownIndicatorIds: ['NOT.A.REAL.IND'] },
      },
    });
  });

  it('requires dimension_value for multi-ID on Version-dimension source 57, and succeeds when pinned', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      if (url.pathname === '/v2/source/57') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id: '57', name: 'WDI Database Archives' }],
        ]);
      }
      if (url.pathname === '/v2/sources/57/concepts') {
        return Response.json({
          source: [
            {
              id: '57',
              name: 'WDI Database Archives',
              concept: [{ id: 'Country' }, { id: 'Series' }, { id: 'Time' }, { id: 'Version' }],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/57/series') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '57',
              concept: [
                {
                  id: 'series',
                  variable: [
                    { id: 'SP.POP.TOTL', value: 'Population, total' },
                    {
                      id: 'SM.POP.REFG.OR',
                      value: 'Refugee population by country or territory of origin',
                    },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/57/version') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '57',
              concept: [
                {
                  id: 'version',
                  variable: [
                    { id: '202407', value: '2024 Jul' },
                    { id: '202503', value: '2025 Mar' },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/57/country') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            { id: '57', concept: [{ id: 'country', variable: [{ id: 'SDN', value: 'Sudan' }] }] },
          ],
        });
      }
      if (url.pathname === '/v2/sources/57/time') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            { id: '57', concept: [{ id: 'time', variable: [{ id: 'YR2015', value: '2015' }] }] },
          ],
        });
      }
      if (url.pathname.includes('/version/202503')) {
        return Response.json(SCOPED_2IND_SRC57_VER);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const missingVer = await runToolContract(worldbankGetData, {
      source_id: '57',
      indicator_id: 'SM.POP.REFG.OR;SP.POP.TOTL',
      countries: 'SDN',
      date_range: '2015',
    });
    expect(missingVer.isError).toBe(true);
    expect(missingVer.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'dimension_value_required', sourceId: '57', concept: 'Version' },
      },
    });

    const pinned = await runToolContract(worldbankGetData, {
      source_id: '57',
      indicator_id: 'SM.POP.REFG.OR;SP.POP.TOTL',
      countries: 'SDN',
      date_range: '2015',
      dimension_value: '202503',
    });
    expect(pinned.isError).toBeFalsy();
    const structured = pinned.structuredContent as {
      data: Array<{ indicatorId?: string; value: number | null }>;
    };
    expect(structured.data.map((r) => r.indicatorId)).toEqual(['SM.POP.REFG.OR', 'SP.POP.TOTL']);
  });

  it('isolates confirmRead(), mrv, mrnev, and missing-economy notices per indicator', async () => {
    const mixedGridRows = [
      { page: 1, pages: 1, per_page: 20000, total: 6, sourceid: null, lastupdated: '2026-12-16' },
      [
        // Indicator A: annual 2024..2023, NGA has 2024=62.5, USA has 2024=100
        {
          indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
          country: { id: 'NG', value: 'Nigeria' },
          countryiso3code: 'NGA',
          date: '2024',
          value: 62.5,
          obs_status: '',
        },
        {
          indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
          country: { id: 'NG', value: 'Nigeria' },
          countryiso3code: 'NGA',
          date: '2023',
          value: 61.2,
          obs_status: '',
        },
        {
          indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2024',
          value: 100,
          obs_status: '',
        },
        {
          indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2023',
          value: 100,
          obs_status: '',
        },
        // Indicator B: different period grid (2021..2020), only NGA present (USA missing in B)
        {
          indicator: {
            id: 'EG.ELC.ACCS.UR.ZS',
            value: 'Access to electricity, urban (% of urban population)',
          },
          country: { id: 'NG', value: 'Nigeria' },
          countryiso3code: 'NGA',
          date: '2021',
          value: 80,
          obs_status: '',
        },
        {
          indicator: {
            id: 'EG.ELC.ACCS.UR.ZS',
            value: 'Access to electricity, urban (% of urban population)',
          },
          country: { id: 'NG', value: 'Nigeria' },
          countryiso3code: 'NGA',
          date: '2020',
          value: 78,
          obs_status: '',
        },
      ],
    ];

    let dataReads = 0;
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) return catalogResponse(decodeURIComponent(indMatch[1]!));
      if (url.pathname.includes('/indicator/')) {
        dataReads++;
        return Response.json(mixedGridRows);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS',
      countries: 'NGA;USA;ERI',
      mrv: 1,
    });

    expect(result.isError).toBeFalsy();
    // Differing grids across A (2024..2023) and B (2021..2020) must NOT trigger a confirmRead re-read!
    expect(dataReads).toBe(1);
    const structured = result.structuredContent as {
      data: Array<{
        indicatorId?: string;
        countryIso3: string;
        date: string;
        value: number | null;
      }>;
      notice?: string;
    };
    expect(structured.data.map((r) => `${r.indicatorId}:${r.countryIso3}:${r.date}`)).toEqual([
      'EG.ELC.ACCS.ZS:NGA:2024',
      'EG.ELC.ACCS.ZS:USA:2024',
      'EG.ELC.ACCS.UR.ZS:NGA:2021',
    ]);
    // ERI is missing across the whole result; USA has rows in A and is missing only in B!
    expect(structured.notice).toContain('No observations returned for ERI.');
    expect(structured.notice).toContain('No observations returned for USA in EG.ELC.ACCS.UR.ZS.');
    expect(structured.notice).not.toContain('No observations returned for USA.');
    expect(structured.notice).not.toContain('No observations returned for USA, ERI.');
    expect(structured.notice).not.toContain('No observations returned for ERI, USA.');
  });

  it('accepts comma, pipe, mixed delimiters, arrays, and the indicator alias, and accepts 65 items deduplicating to 60', async () => {
    for (const indicator_id of [
      'EG.ELC.ACCS.ZS, EG.ELC.ACCS.UR.ZS',
      'EG.ELC.ACCS.ZS | EG.ELC.ACCS.UR.ZS',
      ' EG.ELC.ACCS.ZS ; EG.ELC.ACCS.UR.ZS , EG.ELC.ACCS.RU.ZS | EG.ELC.ACCS.ZS ',
      ['EG.ELC.ACCS.ZS,EG.ELC.ACCS.UR.ZS', 'EG.ELC.ACCS.RU.ZS'],
    ]) {
      expect(worldbankGetData.input.safeParse({ indicator_id, countries: 'NGA' }).success).toBe(
        true,
      );
    }

    for (const bad of [
      '',
      '   ',
      ';,|',
      [],
      [''],
      [';', ' '],
      'a/b',
      'SP.POP.TOTL;a/b',
      'A B',
      ['SP.POP.TOTL', 'A%3BB'],
    ]) {
      expect(
        worldbankGetData.input.safeParse({ indicator_id: bad, countries: 'NGA' }).success,
        JSON.stringify(bad),
      ).toBe(false);
    }

    // 65 raw entries with 5 duplicates -> 60 unique IDs (allowed, reaches upstream).
    const sixtyUniquePlusDups = [
      ...Array.from({ length: 60 }, (_, i) => `IND.${i + 1}`),
      'ind.1',
      'IND.2',
      'ind.3',
      'IND.4',
      'ind.5',
    ];
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) {
        const id = decodeURIComponent(indMatch[1]!);
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id, name: `Name ${id}`, source: { id: '2', value: 'World Development Indicators' } }],
        ]);
      }
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      if (url.pathname.includes('/indicator/')) {
        expect(url.searchParams.get('source')).toBe('2');
        return Response.json([
          { page: 1, pages: 1, per_page: 20000, total: 1, sourceid: null },
          [
            {
              indicator: { id: 'IND.1', value: 'Name IND.1' },
              country: { id: 'NG', value: 'Nigeria' },
              countryiso3code: 'NGA',
              date: '2024',
              value: 1,
              obs_status: '',
            },
          ],
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const sixtyResult = await runToolContract(worldbankGetData, {
      indicator_id: sixtyUniquePlusDups,
      countries: 'NGA',
      date_range: '2024',
    });
    expect(sixtyResult.isError).toBeFalsy();
    expect((sixtyResult.structuredContent as { indicators: unknown[] }).indicators).toHaveLength(
      60,
    );

    // indicator alias still works with delimited lists.
    const aliasResult = await runToolContract(worldbankGetData, {
      indicator: 'IND.1|IND.2',
      countries: 'NGA',
      date_range: '2024',
    } as never);
    expect(aliasResult.isError).toBeFalsy();
    expect((aliasResult.structuredContent as { indicators: unknown[] }).indicators).toHaveLength(2);
  });

  it('keeps indicator-ID scanners and regexes linear across worst-case inputs', () => {
    const measureCpuMs = (fn: () => void) => {
      const start = process.cpuUsage();
      fn();
      const delta = process.cpuUsage(start);
      return (delta.user + delta.system) / 1000;
    };
    for (const shape of [
      (n: number) => `${'§1 x'.repeat(n)}\ny`,
      (n: number) => '  \r\n'.repeat(n),
      (n: number) => 'SP.POP.TOTL; '.repeat(n),
    ]) {
      const input = shape(20_000);
      const ms = measureCpuMs(() => {
        INDICATOR_LIST_CHARS.test(input);
        INDICATOR_ARRAY_ITEM_CHARS.test(input);
        hasValidIndicatorIds(input);
        dedupeIndicatorIds(splitIndicatorIds(input));
      });
      expect(ms).toBeLessThan(500);
    }
  });

  it('prefers WDI over other live sources and live over archive, and reuses a warm indicator catalog', async () => {
    let perIdLookups = 0;
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      if (url.pathname === '/v2/indicator') {
        return Response.json([
          { page: 1, pages: 1, per_page: 10000, total: 4 },
          [
            { id: 'IND.A', name: 'Ind A', source: { id: '1', value: 'Doing Business' } },
            {
              id: 'IND.A',
              name: 'Ind A WDI',
              source: { id: '2', value: 'World Development Indicators' },
            },
            { id: 'IND.B', name: 'Ind B', source: { id: '1', value: 'Doing Business' } },
            {
              id: 'IND.B',
              name: 'Ind B WDI',
              source: { id: '2', value: 'World Development Indicators' },
            },
          ],
        ]);
      }
      if (/^\/v2\/indicator\/[^/]+$/.test(url.pathname)) {
        perIdLookups++;
        return Response.json([{ page: 1, pages: 1, per_page: 50, total: 0 }, []]);
      }
      if (url.pathname.includes('/indicator/')) {
        expect(url.searchParams.get('source')).toBe('2');
        return Response.json([
          { page: 1, pages: 1, per_page: 20000, total: 2, sourceid: null },
          [
            {
              indicator: { id: 'IND.A', value: 'Ind A WDI' },
              country: { id: 'NG', value: 'Nigeria' },
              countryiso3code: 'NGA',
              date: '2024',
              value: 10,
              obs_status: '',
            },
            {
              indicator: { id: 'IND.B', value: 'Ind B WDI' },
              country: { id: 'NG', value: 'Nigeria' },
              countryiso3code: 'NGA',
              date: '2024',
              value: 20,
              obs_status: '',
            },
          ],
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    // Warm the indicator catalog via searchIndicators
    await getWorldBankApiService().searchIndicators({ query: 'Ind', page: 1, perPage: 10 }, {
      log: { debug() {}, info() {}, warning() {}, error() {} },
      signal: new AbortController().signal,
    } as never);

    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'IND.A;IND.B',
      countries: 'NGA',
      date_range: '2024',
    });
    expect(result.isError).toBeFalsy();
    expect(perIdLookups).toBe(0);
    expect((result.structuredContent as { sourceId?: string }).sourceId).toBe('2');
  });

  it('preserves ?source= on #105 singleton recovery, composes with #106/#108/#109, and handles no-date paging', async () => {
    const requestedUrls: URL[] = [];
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requestedUrls.push(url);
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) {
        const id = decodeURIComponent(indMatch[1]!);
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id, name: `Series ${id}`, source: { id: '15', value: 'Global Economic Monitor' } }],
        ]);
      }
      if (url.pathname.includes('/indicator/')) {
        expect(url.searchParams.get('source')).toBe('15');
        const date = url.searchParams.get('date');
        if (date === '2020') {
          return Response.json([
            { page: 1, pages: 0, per_page: 20000, total: 0, sourceid: null },
            [],
          ]);
        }
        if (date === '2020Q1') {
          return Response.json([
            { page: 1, pages: 1, per_page: 20000, total: 2, sourceid: null },
            [
              {
                indicator: { id: 'GEM.A', value: 'Series GEM.A' },
                country: { id: 'WLT', value: 'World' },
                countryiso3code: '',
                date: '2020Q1',
                value: 100,
                obs_status: '',
              },
              {
                indicator: { id: 'GEM.B', value: 'Series GEM.B' },
                country: { id: 'WLT', value: 'World' },
                countryiso3code: '',
                date: '2020Q1',
                value: 200,
                obs_status: '',
              },
            ],
          ]);
        }
        if (date === '2020Q1:2020Q4') {
          return Response.json([
            { page: 1, pages: 1, per_page: 20000, total: 2, sourceid: null },
            [
              {
                indicator: { id: 'GEM.A', value: 'Series GEM.A' },
                country: { id: 'WLT', value: 'World' },
                countryiso3code: '',
                date: '2020Q1',
                value: 100,
                obs_status: '',
              },
              {
                indicator: { id: 'GEM.B', value: 'Series GEM.B' },
                country: { id: 'WLT', value: 'World' },
                countryiso3code: '',
                date: '2020Q1',
                value: 200,
                obs_status: '',
              },
            ],
          ]);
        }
        if (date === '2024M01:2024M12') {
          return Response.json([
            { page: 1, pages: 1, per_page: 20000, total: 2, sourceid: null },
            [
              {
                indicator: { id: 'GEM.A', value: 'Series GEM.A' },
                country: { id: 'NG', value: 'Nigeria' },
                countryiso3code: 'NGA',
                date: '2024M01',
                value: 1.5,
                obs_status: '',
              },
              {
                indicator: { id: 'GEM.B', value: 'Series GEM.B' },
                country: { id: 'NG', value: 'Nigeria' },
                countryiso3code: 'NGA',
                date: '2024M01',
                value: 2.5,
                obs_status: '',
              },
            ],
          ]);
        }
        if (date === '1900:2100') {
          return Response.json([
            { page: 1, pages: 2, per_page: 2, total: 4, sourceid: null, lastupdated: '2026-12-16' },
            [
              {
                indicator: { id: 'GEM.A', value: 'Series GEM.A' },
                country: { id: 'NG', value: 'Nigeria' },
                countryiso3code: 'NGA',
                date: '2024',
                value: 10,
                obs_status: '',
              },
              {
                indicator: { id: 'GEM.B', value: 'Series GEM.B' },
                country: { id: 'NG', value: 'Nigeria' },
                countryiso3code: 'NGA',
                date: '2024',
                value: 20,
                obs_status: '',
              },
            ],
          ]);
        }
      }
      if (url.pathname === '/v2/sources/15/country') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            { id: '15', concept: [{ id: 'country', variable: [{ id: 'NGA', value: 'Nigeria' }] }] },
          ],
        });
      }
      throw new Error(`unmocked: ${url}`);
    });

    // #105 singleton recovery + #109 source aggregate classification with sourceid: null
    const recovered = await runToolContract(worldbankGetData, {
      indicator_id: 'GEM.A;GEM.B',
      countries: 'WLT',
      date_range: '2020',
    });
    expect(recovered.isError).toBeFalsy();
    const recStruct = recovered.structuredContent as {
      sourceId?: string;
      data: Array<{ indicatorId?: string; isAggregate: boolean; date: string }>;
    };
    expect(recStruct.sourceId).toBe('15');
    expect(recStruct.data).toEqual([
      expect.objectContaining({ indicatorId: 'GEM.A', isAggregate: true, date: '2020Q1' }),
      expect.objectContaining({ indicatorId: 'GEM.B', isAggregate: true, date: '2020Q1' }),
    ]);
    const recoveryDataUrls = requestedUrls.filter(
      (u) => u.pathname.includes('/country/') && u.pathname.includes('/indicator/'),
    );
    expect(recoveryDataUrls.length).toBeGreaterThanOrEqual(3);
    expect(recoveryDataUrls.every((u) => u.searchParams.get('source') === '15')).toBe(true);

    // #106 country name resolution + #108 expanded date_range + frequency
    const expanded = await runToolContract(worldbankGetData, {
      indicator_id: 'GEM.A;GEM.B',
      countries: 'Nigeria',
      date_range: '2024',
      frequency: 'monthly',
    });
    expect(expanded.isError).toBeFalsy();
    expect(expanded.structuredContent).toMatchObject({
      sourceId: '15',
      appliedFilters: { dateRange: '2024M01:2024M12', frequency: 'monthly' },
      notice: expect.stringContaining('"Nigeria" resolved as NGA'),
    });

    // No-date paged multi-ID read
    const paged = await runToolContract(worldbankGetData, {
      indicator_id: 'GEM.A;GEM.B',
      countries: 'NGA',
      page: 1,
      per_page: 2,
    });
    expect(paged.isError).toBeFalsy();
    expect(paged.structuredContent).toMatchObject({
      sourceId: '15',
      totalCount: 4,
      totalPages: 2,
      indicators: [
        { id: 'GEM.A', name: 'Series GEM.A' },
        { id: 'GEM.B', name: 'Series GEM.B' },
      ],
    });
  });

  it('partial mrnev widening widens only short countries without duplicating complete indicators, and reports per-indicator null-only economies', async () => {
    const fetchedPaths: string[] = [];
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) return catalogResponse(decodeURIComponent(indMatch[1]!));
      if (url.pathname.includes('/indicator/')) {
        fetchedPaths.push(
          `${url.pathname}?date=${url.searchParams.get('date')}&source=${url.searchParams.get('source')}`,
        );
        const date = url.searchParams.get('date');
        if (date !== '1900:2100') {
          // Window read: NGA complete on both; ERI null on ZS (short!), complete on UR.ZS!
          return Response.json([
            { page: 1, pages: 1, per_page: 20000, total: 4, sourceid: null },
            [
              {
                indicator: {
                  id: 'EG.ELC.ACCS.ZS',
                  value: 'Access to electricity (% of population)',
                },
                country: { id: 'NG', value: 'Nigeria' },
                countryiso3code: 'NGA',
                date: '2024',
                value: 62.5,
                obs_status: '',
              },
              {
                indicator: {
                  id: 'EG.ELC.ACCS.ZS',
                  value: 'Access to electricity (% of population)',
                },
                country: { id: 'ER', value: 'Eritrea' },
                countryiso3code: 'ERI',
                date: '2024',
                value: null,
                obs_status: '',
              },
              {
                indicator: {
                  id: 'EG.ELC.ACCS.UR.ZS',
                  value: 'Access to electricity, urban (% of urban population)',
                },
                country: { id: 'NG', value: 'Nigeria' },
                countryiso3code: 'NGA',
                date: '2024',
                value: 85.5,
                obs_status: '',
              },
              {
                indicator: {
                  id: 'EG.ELC.ACCS.UR.ZS',
                  value: 'Access to electricity, urban (% of urban population)',
                },
                country: { id: 'ER', value: 'Eritrea' },
                countryiso3code: 'ERI',
                date: '2024',
                value: 70.1,
                obs_status: '',
              },
            ],
          ]);
        }
        // Widened read for ERI only: ERI still has only null on ZS, and 70.1 on UR.ZS
        return Response.json([
          { page: 1, pages: 1, per_page: 20000, total: 4, sourceid: null },
          [
            {
              indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
              country: { id: 'ER', value: 'Eritrea' },
              countryiso3code: 'ERI',
              date: '2024',
              value: null,
              obs_status: '',
            },
            {
              indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
              country: { id: 'ER', value: 'Eritrea' },
              countryiso3code: 'ERI',
              date: '2010',
              value: null,
              obs_status: '',
            },
            {
              indicator: {
                id: 'EG.ELC.ACCS.UR.ZS',
                value: 'Access to electricity, urban (% of urban population)',
              },
              country: { id: 'ER', value: 'Eritrea' },
              countryiso3code: 'ERI',
              date: '2024',
              value: 70.1,
              obs_status: '',
            },
            {
              indicator: {
                id: 'EG.ELC.ACCS.UR.ZS',
                value: 'Access to electricity, urban (% of urban population)',
              },
              country: { id: 'ER', value: 'Eritrea' },
              countryiso3code: 'ERI',
              date: '2010',
              value: 65,
              obs_status: '',
            },
          ],
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS',
      countries: 'NGA;ERI',
      mrnev: 1,
    });
    expect(result.isError).toBeFalsy();
    // Widened only ERI (not NGA), with ?source=2
    expect(fetchedPaths).toHaveLength(2);
    expect(fetchedPaths[1]).toContain('/country/ERI/indicator/');
    expect(fetchedPaths[1]).toContain('date=1900:2100&source=2');

    const structured = result.structuredContent as {
      data: Array<{
        indicatorId?: string;
        countryIso3: string;
        date: string;
        value: number | null;
      }>;
      notice?: string;
    };
    // ERI must NOT be duplicated on EG.ELC.ACCS.UR.ZS!
    expect(structured.data.map((r) => `${r.indicatorId}:${r.countryIso3}:${r.date}`)).toEqual([
      'EG.ELC.ACCS.ZS:NGA:2024',
      'EG.ELC.ACCS.UR.ZS:NGA:2024',
      'EG.ELC.ACCS.UR.ZS:ERI:2024',
    ]);
    // ERI has data in UR.ZS, only null in ZS -> per-indicator null-only notice, not whole-result missing!
    expect(structured.notice).toContain('No non-null value selected for ERI in EG.ELC.ACCS.ZS.');
    expect(structured.notice).not.toContain('No non-null value selected for ERI.');
  });

  it('scales SOURCE_SCOPE_ROW_LIMIT by countries × indicators × periods × dimensionValues', async () => {
    const periods = Array.from({ length: 100 }, (_, i) => ({
      id: `YR${1925 + i}`,
      value: String(1925 + i),
    }));
    const countries = Array.from({ length: 301 }, (_, i) => ({
      id: `C${String(i).padStart(2, '0')}`,
      value: `Country ${i}`,
    }));
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      if (url.pathname === '/v2/source/2') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id: '2', name: 'World Development Indicators' }],
        ]);
      }
      if (url.pathname === '/v2/sources/2/concepts') {
        return Response.json({
          source: [
            {
              id: '2',
              name: 'World Development Indicators',
              concept: [{ id: 'Country' }, { id: 'Series' }, { id: 'Time' }],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/2/series') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '2',
              concept: [
                {
                  id: 'series',
                  variable: [
                    { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity' },
                    { id: 'EG.ELC.ACCS.UR.ZS', value: 'Access to electricity, urban' },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/2/country') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [{ id: '2', concept: [{ id: 'country', variable: countries }] }],
        });
      }
      if (url.pathname === '/v2/sources/2/time') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [{ id: '2', concept: [{ id: 'time', variable: periods }] }],
        });
      }
      throw new Error(`unmocked: ${url}`);
    });

    // 301 countries × 2 indicators × 100 periods = 60,200 > 60,000 -> rejected pre-data-request!
    const result = await runToolContract(worldbankGetData, {
      source_id: '2',
      indicator_id: 'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS',
      countries: 'all',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'source_scope_too_large', estimatedRows: 60_200 },
      },
    });
    const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('2 indicators');
  });

  it.each<readonly [string | string[]]>([
    ['NY.GDP.PCAP.CD/bad'],
    [['NY.GDP.PCAP.CD/bad']],
    [';;;'],
    [[';;;']],
  ])(
    'emits INDICATOR_LIST_MESSAGE once (not duplicated) on invalid indicator_id: %j',
    async (indicator_id) => {
      const result = await runToolContract(worldbankGetData, {
        indicator_id,
        countries: 'NGA',
      });
      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();

      const err = (
        result.structuredContent as {
          error?: { message?: string; data?: { issues?: Array<{ message: string }> } };
        }
      ).error;
      expect(err?.data?.issues?.map((issue) => issue.message)).toEqual([INDICATOR_LIST_MESSAGE]);
      expect((err?.message ?? '').split(INDICATOR_LIST_MESSAGE).length - 1).toBe(1);

      const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
      expect(text.split('Pass 1–60 indicator IDs').length - 1).toBe(1);
    },
  );

  it('checks a bounded homogeneous series once, then serves filtered pages from cache', async () => {
    const dataUrls: URL[] = [];
    const pageRows = (indId: string, indName: string, year: number, count: number) =>
      Array.from({ length: count }, (_, i) => {
        const monthIndex = year * 12 + 7 - i;
        const y = Math.floor(monthIndex / 12);
        const m = String((monthIndex % 12) + 1).padStart(2, '0');
        return {
          indicator: { id: indId, value: indName },
          country: { id: 'USA', value: 'United States' },
          countryiso3code: '',
          date: `${y}M${m}`,
          value: i === 0 ? null : 150 + i,
          obs_status: '',
        };
      });

    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      if (url.pathname === '/v2/indicator/CPTOTSAXN') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [
            {
              id: 'CPTOTSAXN',
              name: 'CPI Price, seas. adj.,,,',
              source: { id: '15', value: 'Global Economic Monitor' },
            },
          ],
        ]);
      }
      if (url.pathname === '/v2/indicator/NYGDPMKTPSAKD') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [
            {
              id: 'NYGDPMKTPSAKD',
              name: 'GDP,constant 2010 US$,millions,seas. adj.,',
              source: { id: '15', value: 'Global Economic Monitor' },
            },
          ],
        ]);
      }
      if (url.pathname === '/v2/sources/15/country') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '15',
              concept: [{ id: 'country', variable: [{ id: 'USA', value: 'United States' }] }],
            },
          ],
        });
      }
      if (url.pathname.includes('/country/USA/indicator/CPTOTSAXN%3BNYGDPMKTPSAKD')) {
        dataUrls.push(url);
        const page = Number(url.searchParams.get('page') ?? 1);
        const perPage = Number(url.searchParams.get('per_page') ?? 50);
        return Response.json([
          {
            page,
            pages: Math.ceil(952 / perPage),
            per_page: perPage,
            total: 952,
            sourceid: null,
            lastupdated: '2026-12-09',
          },
          [
            ...pageRows('CPTOTSAXN', 'CPI', 2026, 476),
            ...pageRows('NYGDPMKTPSAKD', 'GDP', 2026, 476),
          ].slice((page - 1) * perPage, page * perPage),
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    for (const page of [1, 2]) {
      dataUrls.length = 0;
      const res = await runToolContract(worldbankGetData, {
        indicator_id: 'CPTOTSAXN;NYGDPMKTPSAKD',
        countries: 'USA',
        frequency: 'monthly',
        page,
        per_page: 50,
      });
      expect(res.isError).toBeFalsy();
      expect(
        dataUrls.map((url) => [
          url.searchParams.get('date'),
          url.searchParams.get('page'),
          url.searchParams.get('per_page'),
        ]),
      ).toEqual(
        page === 1
          ? [
              ['1900M01:2100M12', '1', '50'],
              ['1900M01:2100M12', '1', '20000'],
            ]
          : [],
      );
      const sc = res.structuredContent as {
        sourceId?: string;
        totalCount: number;
        totalPages: number;
        data: Array<{ indicatorId?: string; date: string }>;
        notice?: string;
      };
      expect(sc).toMatchObject({ sourceId: '15', totalCount: 952, totalPages: 20 });
      expect(sc.data).toHaveLength(50);
      expect(sc.data.every((r) => /^\d{4}M\d{2}$/.test(r.date))).toBe(true);
      expect(sc.notice).toBeUndefined();
      const text = res.content.map((b) => ('text' in b ? b.text : '')).join('\n');
      expect(text).toContain('CPTOTSAXN');
      expect(text).toContain('NYGDPMKTPSAKD');
    }
  });

  it('filters single-page mixed-frequency servePage reads in place with zero extra requests and per-indicator missing notices', async () => {
    const dataUrls: URL[] = [];
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) {
        const id = decodeURIComponent(indMatch[1]!);
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id, name: `Series ${id}`, source: { id: '15', value: 'Global Economic Monitor' } }],
        ]);
      }
      if (url.pathname.includes('/indicator/MIX.MONTH%3BMIX.ANNUAL')) {
        dataUrls.push(url);
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 4, sourceid: null, lastupdated: '2026-12-09' },
          [
            {
              indicator: { id: 'MIX.ANNUAL', value: 'Series MIX.ANNUAL' },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: '2024',
              value: 999,
              obs_status: '',
            },
            {
              indicator: { id: 'MIX.ANNUAL', value: 'Series MIX.ANNUAL' },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: '2023',
              value: 998,
              obs_status: '',
            },
            {
              indicator: { id: 'MIX.MONTH', value: 'Series MIX.MONTH' },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: '2024M02',
              value: 101,
              obs_status: '',
            },
            {
              indicator: { id: 'MIX.MONTH', value: 'Series MIX.MONTH' },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: '2024M01',
              value: 100,
              obs_status: '',
            },
          ],
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const named = await runToolContract(worldbankGetData, {
      indicator_id: 'MIX.MONTH;MIX.ANNUAL',
      countries: 'USA',
      frequency: 'monthly',
    });
    expect(named.isError).toBeFalsy();
    expect(dataUrls).toHaveLength(1);
    const sc = named.structuredContent as {
      totalCount: number;
      totalPages: number;
      data: Array<{ indicatorId?: string; date: string; value: number | null }>;
      notice?: string;
    };
    expect(sc).toMatchObject({ totalCount: 2, totalPages: 1 });
    expect(sc.data.map((r) => `${r.indicatorId}:${r.date}=${r.value}`)).toEqual([
      'MIX.MONTH:2024M02=101',
      'MIX.MONTH:2024M01=100',
    ]);
    expect(sc.notice).toContain('No observations returned for USA in MIX.ANNUAL.');
    const text = named.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('2024M02');
    expect(text).not.toContain('**2024:**');
    expect(text).toContain('No observations returned for USA in MIX.ANNUAL.');

    // countries: "all" single-page mixed-frequency read reports missing indicator without a country list.
    dataUrls.length = 0;
    const allCountries = await runToolContract(worldbankGetData, {
      indicator_id: 'MIX.MONTH;MIX.ANNUAL',
      countries: 'all',
      frequency: 'monthly',
    });
    expect(allCountries.isError).toBeFalsy();
    expect(dataUrls).toHaveLength(1);
    expect(allCountries.structuredContent).toMatchObject({
      totalCount: 2,
      totalPages: 1,
      notice: expect.stringContaining('No observations returned for MIX.ANNUAL.'),
    });
  });

  it('re-reads and re-pages mixed multi-page servePage reads when total <= DATA_PAGE_SIZE, including past-end, all-mismatched, and error envelopes', async () => {
    const annualRows = Array.from({ length: 60 }, (_, i) => ({
      indicator: { id: 'MIX.ANNUAL', value: 'Series MIX.ANNUAL' },
      country: { id: 'US', value: 'United States' },
      countryiso3code: 'USA',
      date: String(2024 - i),
      value: 1000 + i,
      obs_status: '',
    }));
    const monthlyRows = Array.from({ length: 60 }, (_, i) => {
      const mIdx = 2024 * 12 + 11 - i;
      const y = Math.floor(mIdx / 12);
      const m = String((mIdx % 12) + 1).padStart(2, '0');
      return {
        indicator: { id: 'MIX.MONTH', value: 'Series MIX.MONTH' },
        country: { id: 'US', value: 'United States' },
        countryiso3code: 'USA',
        date: `${y}M${m}`,
        value: 200 + i,
        obs_status: '',
      };
    });
    const combined = [...annualRows, ...monthlyRows]; // 120 rows: page 1 is purely MIX.ANNUAL!
    const dataUrls: URL[] = [];
    let failFullRead = false;

    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) {
        const id = decodeURIComponent(indMatch[1]!);
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id, name: `Series ${id}`, source: { id: '15', value: 'Global Economic Monitor' } }],
        ]);
      }
      if (url.pathname.includes('/indicator/MIX.ANNUAL%3BMIX.MONTH')) {
        dataUrls.push(url);
        const page = Number(url.searchParams.get('page') ?? 1);
        const perPage = Number(url.searchParams.get('per_page') ?? 50);
        if (perPage >= 20_000 && failFullRead) {
          return Response.json([
            { message: [{ id: '120', key: 'Invalid value', value: 'Temporary upstream fault' }] },
          ]);
        }
        const slice = combined.slice((page - 1) * perPage, page * perPage);
        return Response.json([
          {
            page,
            pages: Math.ceil(combined.length / perPage),
            per_page: perPage,
            total: combined.length,
            sourceid: null,
            lastupdated: '2026-12-09',
          },
          slice,
        ]);
      }
      if (url.pathname.includes('/indicator/ANN.A%3BANN.B')) {
        dataUrls.push(url);
        const page = Number(url.searchParams.get('page') ?? 1);
        const perPage = Number(url.searchParams.get('per_page') ?? 50);
        const bothAnnual = [
          ...annualRows.map((r) => ({ ...r, indicator: { id: 'ANN.A', value: 'Series ANN.A' } })),
          ...annualRows.map((r) => ({ ...r, indicator: { id: 'ANN.B', value: 'Series ANN.B' } })),
        ];
        const slice = bothAnnual.slice((page - 1) * perPage, page * perPage);
        return Response.json([
          {
            page,
            pages: Math.ceil(bothAnnual.length / perPage),
            per_page: perPage,
            total: bothAnnual.length,
            sourceid: null,
            lastupdated: '2026-12-09',
          },
          slice,
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    // Page 1 holds only MIX.ANNUAL on upstream; full re-read discovers all 60 monthly rows of MIX.MONTH.
    const page1 = await runToolContract(worldbankGetData, {
      indicator_id: 'MIX.ANNUAL;MIX.MONTH',
      countries: 'USA',
      frequency: 'monthly',
      page: 1,
      per_page: 50,
    });
    expect(page1.isError).toBeFalsy();
    expect(dataUrls.map((u) => u.searchParams.get('per_page'))).toEqual(['50', '20000']);
    const sc1 = page1.structuredContent as {
      totalCount: number;
      totalPages: number;
      data: Array<{ indicatorId?: string; date: string }>;
      notice?: string;
    };
    expect(sc1).toMatchObject({ totalCount: 60, totalPages: 2 });
    expect(sc1.data).toHaveLength(50);
    expect(sc1.data.every((r) => r.indicatorId === 'MIX.MONTH' && r.date.includes('M'))).toBe(true);
    expect(sc1.notice).toContain('No observations returned for USA in MIX.ANNUAL.');
    const text1 = page1.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text1).toContain('MIX.MONTH');
    expect(text1).toContain('No observations returned for USA in MIX.ANNUAL.');

    // Page 2 gets the exact remaining 10 monthly rows.
    dataUrls.length = 0;
    const page2 = await runToolContract(worldbankGetData, {
      indicator_id: 'MIX.ANNUAL;MIX.MONTH',
      countries: 'USA',
      frequency: 'monthly',
      page: 2,
      per_page: 50,
    });
    expect(page2.isError).toBeFalsy();
    const sc2 = page2.structuredContent as {
      totalCount: number;
      totalPages: number;
      data: Array<{ indicatorId?: string; date: string }>;
    };
    expect(sc2).toMatchObject({ totalCount: 60, totalPages: 2 });
    expect(sc2.data).toHaveLength(10);
    expect(sc2.data.every((r) => r.indicatorId === 'MIX.MONTH' && r.date.includes('M'))).toBe(true);
    expect(new Set([...sc1.data, ...sc2.data].map((r) => r.date)).size).toBe(60);

    // Page 4 is past the end of both upstream (3 pages) and filtered (2 pages); reports filtered totals.
    dataUrls.length = 0;
    const page4 = await runToolContract(worldbankGetData, {
      indicator_id: 'MIX.ANNUAL;MIX.MONTH',
      countries: 'USA',
      frequency: 'monthly',
      page: 4,
      per_page: 50,
    });
    expect(page4.isError).toBeFalsy();
    const sc4 = page4.structuredContent as {
      totalCount: number;
      totalPages: number;
      data: unknown[];
      notice?: string;
    };
    expect(sc4).toMatchObject({ totalCount: 60, totalPages: 2, data: [] });
    expect(sc4.notice).toContain(
      'Page 4 is past the end of the results — 60 observations span 2 pages (1–2) at per_page=50.',
    );

    // Both indicators annual-only across multiple pages: full re-read confirms 0 monthly rows, names BOTH IDs.
    dataUrls.length = 0;
    const allAnnual = await runToolContract(worldbankGetData, {
      indicator_id: 'ANN.A;ANN.B',
      countries: 'USA',
      frequency: 'monthly',
      page: 1,
      per_page: 50,
    });
    expect(allAnnual.isError).toBeFalsy();
    const scAnn = allAnnual.structuredContent as {
      totalCount: number;
      totalPages: number;
      data: unknown[];
      notice?: string;
    };
    expect(scAnn).toMatchObject({ totalCount: 0, totalPages: 1, data: [] });
    expect(scAnn.notice).toBe(
      '"ANN.A", "ANN.B" publish no monthly periods — only annual ones — so frequency "monthly" has nothing to return. Use frequency "annual", or omit frequency.',
    );
    const textAnn = allAnnual.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(textAnn).toContain('"ANN.A", "ANN.B" publish no monthly periods — only annual ones');

    // Error envelope on the full re-read surfaces as ServiceUnavailable cleanly (cold instance).
    initWorldBankApiService({} as never, createInMemoryStorage());
    failFullRead = true;
    const errRes = await runToolContract(
      worldbankGetData,
      {
        indicator_id: 'MIX.ANNUAL;MIX.MONTH',
        countries: 'USA',
        frequency: 'monthly',
        page: 1,
        per_page: 50,
      },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(errRes.isError).toBe(true);
    expect(errRes.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ServiceUnavailable },
    });
  });

  it('strictly filters servePage without wide reads when total > DATA_PAGE_SIZE and suppresses bogus past-end notices', async () => {
    const dataUrls: URL[] = [];
    let page1Mode: 'only-first-annual' | 'mixed-page' | 'all-inds-annual' = 'only-first-annual';

    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) {
        const id = decodeURIComponent(indMatch[1]!);
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id, name: `Series ${id}`, source: { id: '15', value: 'Global Economic Monitor' } }],
        ]);
      }
      if (url.pathname === '/v2/sources/15/country') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '15',
              concept: [{ id: 'country', variable: [{ id: 'USA', value: 'United States' }] }],
            },
          ],
        });
      }
      if (url.pathname.includes('/indicator/BIG.A%3BBIG.B')) {
        dataUrls.push(url);
        const page = Number(url.searchParams.get('page') ?? 1);
        const perPage = Number(url.searchParams.get('per_page') ?? 50);
        if (perPage >= 20_000) throw new Error('must not issue wide read when total > 20000');
        const rows =
          page > 500
            ? []
            : page1Mode === 'only-first-annual'
              ? Array.from({ length: perPage }, (_, i) => ({
                  indicator: { id: 'BIG.A', value: 'Series BIG.A' },
                  country: { id: 'US', value: 'United States' },
                  countryiso3code: 'USA',
                  date: String(2024 - (i % 50)),
                  value: i,
                  obs_status: '',
                }))
              : page1Mode === 'mixed-page'
                ? [
                    ...Array.from({ length: 20 }, (_, i) => ({
                      indicator: { id: 'BIG.A', value: 'Series BIG.A' },
                      country: { id: 'US', value: 'United States' },
                      countryiso3code: 'USA',
                      date: `2024M${String((i % 12) + 1).padStart(2, '0')}`,
                      value: 10 + i,
                      obs_status: '',
                    })),
                    ...Array.from({ length: 30 }, (_, i) => ({
                      indicator: { id: 'BIG.B', value: 'Series BIG.B' },
                      country: { id: 'US', value: 'United States' },
                      countryiso3code: 'USA',
                      date: String(2024 - i),
                      value: 900 + i,
                      obs_status: '',
                    })),
                  ]
                : [
                    ...Array.from({ length: 25 }, (_, i) => ({
                      indicator: { id: 'BIG.A', value: 'Series BIG.A' },
                      country: { id: 'US', value: 'United States' },
                      countryiso3code: 'USA',
                      date: String(2024 - i),
                      value: i,
                      obs_status: '',
                    })),
                    ...Array.from({ length: 25 }, (_, i) => ({
                      indicator: { id: 'BIG.B', value: 'Series BIG.B' },
                      country: { id: 'US', value: 'United States' },
                      countryiso3code: 'USA',
                      date: String(2024 - i),
                      value: i,
                      obs_status: '',
                    })),
                  ];
        return Response.json([
          {
            page,
            pages: 500,
            per_page: perPage,
            total: 25_000,
            sourceid: null,
            lastupdated: '2026-12-09',
          },
          rows,
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    // Subcase A: page 1 holds only BIG.A (annual); filtered empty without wide read and WITHOUT bogus "Page 1 is past the end".
    page1Mode = 'only-first-annual';
    const onlyFirst = await runToolContract(worldbankGetData, {
      indicator_id: 'BIG.A;BIG.B',
      countries: 'USA',
      frequency: 'monthly',
      page: 1,
      per_page: 50,
    });
    expect(onlyFirst.isError).toBeFalsy();
    expect(dataUrls).toHaveLength(1);
    const scA = onlyFirst.structuredContent as {
      totalCount: number;
      totalPages: number;
      data: unknown[];
      notice?: string;
    };
    expect(scA).toMatchObject({ totalCount: 25_000, totalPages: 500, data: [] });
    expect(scA.notice).not.toContain('past the end');
    expect(scA.notice).toContain('No monthly observations appeared on page 1 of 500');
    expect(scA.notice).toContain('annual');
    const textA = onlyFirst.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(textA).not.toContain('past the end');
    expect(textA).toContain('No monthly observations appeared on page 1 of 500');

    // Genuine past-end page (> 500) still emits pagePastEndNotice.
    dataUrls.length = 0;
    const realPastEnd = await runToolContract(worldbankGetData, {
      indicator_id: 'BIG.A;BIG.B',
      countries: 'USA',
      frequency: 'monthly',
      page: 501,
      per_page: 50,
    });
    expect(realPastEnd.isError).toBeFalsy();
    expect((realPastEnd.structuredContent as { notice?: string }).notice).toContain(
      'Page 501 is past the end',
    );

    // Subcase B: mixed rows on page 1 -> filters strictly to the 20 monthly rows with 1 request.
    dataUrls.length = 0;
    page1Mode = 'mixed-page';
    const mixed = await runToolContract(worldbankGetData, {
      indicator_id: 'BIG.A;BIG.B',
      countries: 'USA',
      frequency: 'monthly',
      page: 1,
      per_page: 50,
    });
    expect(mixed.isError).toBeFalsy();
    expect(dataUrls).toHaveLength(1);
    const scB = mixed.structuredContent as {
      data: Array<{ indicatorId?: string; date: string }>;
    };
    expect(scB.data).toHaveLength(20);
    expect(scB.data.every((r) => r.indicatorId === 'BIG.A' && r.date.includes('M'))).toBe(true);

    // Even seeing every indicator on one page cannot rule out matching periods on later pages.
    dataUrls.length = 0;
    page1Mode = 'all-inds-annual';
    const allUnsupported = await runToolContract(worldbankGetData, {
      indicator_id: 'BIG.A;BIG.B',
      countries: 'USA',
      frequency: 'monthly',
      page: 1,
      per_page: 50,
    });
    expect(allUnsupported.isError).toBeFalsy();
    expect(dataUrls).toHaveLength(1);
    expect(allUnsupported.structuredContent).toMatchObject({
      totalCount: 25_000,
      totalPages: 500,
      data: [],
      notice: expect.stringContaining('No monthly observations appeared on page 1 of 500'),
    });
  });

  it('enforces explicit frequency on multi-indicator same-form date_range across standard and source-scoped paths', async () => {
    const dataUrls: URL[] = [];
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) {
        const id = decodeURIComponent(indMatch[1]!);
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [
            {
              id,
              name: `WDI ${id}`,
              source: { id: '2', value: 'World Development Indicators' },
            },
          ],
        ]);
      }
      if (url.pathname.includes('/country/USA/indicator/NY.GDP.MKTP.CD%3BSP.POP.TOTL')) {
        dataUrls.push(url);
        const date = url.searchParams.get('date');
        if (date === '2024M01') {
          return Response.json([
            { page: 0, pages: 0, per_page: 0, total: 0, sourceid: null, lastupdated: null },
            null,
          ]);
        }
        if (date === '2024M01:2024M03') {
          return Response.json([
            { page: 1, pages: 1, per_page: 20000, total: 2, sourceid: null },
            [
              {
                indicator: { id: 'NY.GDP.MKTP.CD', value: 'WDI NY.GDP.MKTP.CD' },
                country: { id: 'US', value: 'United States' },
                countryiso3code: 'USA',
                date: '2024',
                value: 29298013000000,
                obs_status: '',
              },
              {
                indicator: { id: 'SP.POP.TOTL', value: 'WDI SP.POP.TOTL' },
                country: { id: 'US', value: 'United States' },
                countryiso3code: 'USA',
                date: '2024',
                value: 340000000,
                obs_status: '',
              },
            ],
          ]);
        }
      }
      if (url.pathname === '/v2/source/20') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id: '20', name: 'Quarterly Public Sector Debt' }],
        ]);
      }
      if (url.pathname === '/v2/sources/20/concepts') {
        return Response.json({
          source: [
            {
              id: '20',
              name: 'Quarterly Public Sector Debt',
              concept: [{ id: 'Country' }, { id: 'Series' }, { id: 'Time' }],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/20/series') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '20',
              concept: [
                {
                  id: 'series',
                  variable: [
                    { id: 'DP.DOD.DECD.CR.BC.CD', value: 'Gross PSD BC' },
                    { id: 'DP.DOD.DECD.CR.CG.CD', value: 'Gross PSD CG' },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/20/country') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '20',
              concept: [{ id: 'country', variable: [{ id: 'USA', value: 'United States' }] }],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/20/time') {
        return Response.json({
          page: 1,
          pages: 1,
          source: [
            {
              id: '20',
              concept: [
                {
                  id: 'time',
                  variable: [
                    { id: 'YR2020Q1', value: '2020Q1' },
                    { id: 'YR2020Q2', value: '2020Q2' },
                    { id: 'YR2020Q3', value: '2020Q3' },
                    { id: 'YR2020Q4', value: '2020Q4' },
                  ],
                },
              ],
            },
          ],
        });
      }
      throw new Error(`unmocked: ${url}`);
    });

    // Standard multi-ID same-form range: names BOTH indicators in plural notice, suppresses missingCountries.
    const stdRange = await runToolContract(worldbankGetData, {
      indicator_id: 'NY.GDP.MKTP.CD;SP.POP.TOTL',
      countries: 'USA',
      date_range: '2024M01:2024M03',
      frequency: 'monthly',
    });
    expect(stdRange.isError).toBeFalsy();
    expect(stdRange.structuredContent).toMatchObject({
      totalCount: 0,
      data: [],
      notice:
        '"NY.GDP.MKTP.CD", "SP.POP.TOTL" publish no monthly periods — only annual ones — so frequency "monthly" has nothing to return. Use date_range "2024" with frequency "annual", or omit frequency.',
    });

    // Standard multi-ID same-form singleton: skips recovery, emits plural frequency-aware notice.
    dataUrls.length = 0;
    const stdSingleton = await runToolContract(worldbankGetData, {
      indicator_id: 'NY.GDP.MKTP.CD;SP.POP.TOTL',
      countries: 'USA',
      date_range: '2024M01',
      frequency: 'monthly',
    });
    expect(stdSingleton.isError).toBeFalsy();
    expect(dataUrls.every((u) => u.searchParams.get('date') === '2024M01')).toBe(true);
    expect(stdSingleton.structuredContent).toMatchObject({
      totalCount: 0,
      data: [],
      notice: expect.stringContaining('frequency "monthly"'),
    });
    expect((stdSingleton.structuredContent as { notice?: string }).notice).toContain(
      "mrnev=1 for each country's latest non-empty value. If these series",
    );
    expect((stdSingleton.structuredContent as { notice?: string }).notice).not.toContain(
      'No observations returned for USA',
    );

    // Source-scoped multi-ID same-form singleton: 0 data requests (would throw unmocked if sent), plural notice.
    const scoped = await runToolContract(worldbankGetData, {
      source_id: '20',
      indicator_id: 'DP.DOD.DECD.CR.BC.CD;DP.DOD.DECD.CR.CG.CD',
      countries: 'USA',
      date_range: '2020',
      frequency: 'annual',
    });
    expect(scoped.isError).toBeFalsy();
    expect(scoped.structuredContent).toMatchObject({
      totalCount: 0,
      data: [],
      notice:
        '"DP.DOD.DECD.CR.BC.CD", "DP.DOD.DECD.CR.CG.CD" publish no annual periods — only quarterly ones — so frequency "annual" has nothing to return. Use frequency "quarterly", or omit frequency.',
    });
  });

  // ─── Canonical multi-indicator missing-economy deduplication (#124) ───────

  it('keeps same-length per-indicator misses at zero /v2/country fetches on a cold past-end page', async () => {
    let countryFetches = 0;
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') {
        countryFetches++;
        return Response.json(COUNTRY_LISTING);
      }
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) return catalogResponse(decodeURIComponent(indMatch[1]!));
      if (url.pathname.includes('/indicator/')) {
        return Response.json([
          {
            page: 1,
            pages: 1,
            per_page: 20000,
            total: 4,
            sourceid: '2',
            lastupdated: '2026-12-16',
          },
          [
            {
              indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
              country: { id: 'NG', value: 'Nigeria' },
              countryiso3code: 'NGA',
              date: '2024',
              value: 62.5,
              obs_status: '',
            },
            {
              indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: '2024',
              value: 100,
              obs_status: '',
            },
            {
              indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
              country: { id: 'ER', value: 'Eritrea' },
              countryiso3code: 'ERI',
              date: '2024',
              value: 52.5,
              obs_status: '',
            },
            {
              indicator: {
                id: 'EG.ELC.ACCS.UR.ZS',
                value: 'Access to electricity, urban (% of urban population)',
              },
              country: { id: 'NG', value: 'Nigeria' },
              countryiso3code: 'NGA',
              date: '2024',
              value: 80,
              obs_status: '',
            },
          ],
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS',
      countries: 'NG;US;ER',
      mrv: 1,
      page: 2,
      per_page: 50,
    });
    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('No observations returned for US, ER in EG.ELC.ACCS.UR.ZS.');
    expect(countryFetches).toBe(0);
  });

  it('deduplicates wholeMissing and per-indicator gaps canonically without alias leaks across page 1, past-end page, mrnev, and index failure', async () => {
    const threeIndPayload = [
      { page: 1, pages: 1, per_page: 20000, total: 5, sourceid: '2', lastupdated: '2026-12-16' },
      [
        // NGA present (non-null) in all 3; USA non-null in ZS, absent in UR, null-only in RU; ERI absent from all 3.
        {
          indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
          country: { id: 'NG', value: 'Nigeria' },
          countryiso3code: 'NGA',
          date: '2024',
          value: 62.5,
          obs_status: '',
        },
        {
          indicator: { id: 'EG.ELC.ACCS.ZS', value: 'Access to electricity (% of population)' },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2024',
          value: 100,
          obs_status: '',
        },
        {
          indicator: {
            id: 'EG.ELC.ACCS.UR.ZS',
            value: 'Access to electricity, urban (% of urban population)',
          },
          country: { id: 'NG', value: 'Nigeria' },
          countryiso3code: 'NGA',
          date: '2024',
          value: 80,
          obs_status: '',
        },
        {
          indicator: {
            id: 'EG.ELC.ACCS.RU.ZS',
            value: 'Access to electricity, rural (% of rural population)',
          },
          country: { id: 'NG', value: 'Nigeria' },
          countryiso3code: 'NGA',
          date: '2024',
          value: 23.5,
          obs_status: '',
        },
        {
          indicator: {
            id: 'EG.ELC.ACCS.RU.ZS',
            value: 'Access to electricity, rural (% of rural population)',
          },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2024',
          value: null,
          obs_status: '',
        },
      ],
    ];

    const wireMock = (countryHandler: () => Response) => {
      fetchMock.mockImplementation(async (input) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname === '/v2/country') return countryHandler();
        const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
        if (indMatch) return catalogResponse(decodeURIComponent(indMatch[1]!));
        if (url.pathname.includes('/indicator/')) return Response.json(threeIndPayload);
        throw new Error(`unmocked: ${url}`);
      });
    };

    for (const pageNum of [1, 2] as const) {
      let countryFetches = 0;
      initWorldBankApiService({} as never, createInMemoryStorage());
      wireMock(() => {
        countryFetches++;
        return Response.json(COUNTRY_LISTING);
      });

      const result = await runToolContract(worldbankGetData, {
        indicator_id: 'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS;EG.ELC.ACCS.RU.ZS',
        countries: 'NGA;US;USA;er;ERI',
        mrnev: 1,
        page: pageNum,
        per_page: 50,
      });

      expect(result.isError).toBeFalsy();
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
      expect(notice).toContain('No observations returned for er.');
      expect(notice).not.toContain('er, ERI');
      expect(notice).not.toContain('ERI');
      expect(notice).toContain('No observations returned for US in EG.ELC.ACCS.UR.ZS.');
      expect(notice).not.toContain('US, USA');
      expect(notice).toContain('No non-null value selected for US in EG.ELC.ACCS.RU.ZS.');
      expect(text).toContain(notice);
      expect(countryFetches).toBe(1);
    }

    // Past-end page where missingCountries is empty: lazy /v2/country load triggers inside missingByIndicator
    // and runs at most once even when multiple indicators miss mixed-length aliases.
    let coldCountryFetches = 0;
    initWorldBankApiService({} as never, createInMemoryStorage());
    wireMock(() => {
      coldCountryFetches++;
      return Response.json(COUNTRY_LISTING);
    });
    const perIndOnly = await runToolContract(worldbankGetData, {
      indicator_id: 'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS;EG.ELC.ACCS.RU.ZS',
      countries: 'NGA;US;USA',
      mrnev: 1,
      page: 2,
      per_page: 50,
    });
    expect(perIndOnly.isError).toBeFalsy();
    const perIndNotice = (perIndOnly.structuredContent as { notice?: string }).notice ?? '';
    expect(perIndNotice).toContain('No observations returned for US in EG.ELC.ACCS.UR.ZS.');
    expect(perIndNotice).toContain('No non-null value selected for US in EG.ELC.ACCS.RU.ZS.');
    expect(perIndNotice).not.toContain('US, USA');
    expect(coldCountryFetches).toBe(1);

    // Optional /v2/country failure across 2 indicators missing mixed-length aliases: attempted ONCE, degrades cleanly.
    let failedCountryFetches = 0;
    initWorldBankApiService({} as never, createInMemoryStorage());
    wireMock(() => {
      failedCountryFetches++;
      return new Response('Server error', { status: 500 });
    });
    const degraded = await runToolContract(worldbankGetData, {
      indicator_id: 'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS;EG.ELC.ACCS.RU.ZS',
      countries: 'NGA;US;USA',
      mrnev: 1,
      page: 2,
      per_page: 50,
    });
    expect(degraded.isError).toBeFalsy();
    const degradedNotice = (degraded.structuredContent as { notice?: string }).notice ?? '';
    expect(degradedNotice).toContain('No observations returned for US, USA in EG.ELC.ACCS.UR.ZS.');
    expect(degradedNotice).toContain(
      'No non-null value selected for US, USA in EG.ELC.ACCS.RU.ZS.',
    );
    expect(failedCountryFetches).toBe(1);

    // Caller abort during optional per-indicator dedup lookup propagates.
    initWorldBankApiService({} as never, createInMemoryStorage());
    const controller = new AbortController();
    const cause = serviceUnavailable('Client disconnected');
    wireMock(() => {
      controller.abort(cause);
      return Response.json(COUNTRY_LISTING);
    });
    await expect(
      getWorldBankApiService().getData(
        {
          indicatorId: 'EG.ELC.ACCS.ZS;EG.ELC.ACCS.UR.ZS;EG.ELC.ACCS.RU.ZS',
          indicatorIds: ['EG.ELC.ACCS.ZS', 'EG.ELC.ACCS.UR.ZS', 'EG.ELC.ACCS.RU.ZS'],
          countries: 'NGA;US;USA',
          mrnev: 1,
          page: 2,
          perPage: 50,
        },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(cause);
  });

  // ─── Bounded filtered-series pagination cache on mixed servePage reads ───

  it('walks every page of mixed-form servePage series (50 annual + 60 monthly and Source-34 Target+annual) with consistent totals, zero duplicates, zero dropped rows, zero extra data requests, and mutation isolation', async () => {
    const annual50 = Array.from({ length: 50 }, (_, i) => ({
      indicator: { id: 'MIX.ANN50', value: 'Series MIX.ANN50' },
      country: { id: 'US', value: 'United States' },
      countryiso3code: 'USA',
      date: String(2024 - i),
      value: 1000 + i,
      obs_status: '',
    }));
    const monthly60 = Array.from({ length: 60 }, (_, i) => {
      const mIdx = 2024 * 12 + 11 - i;
      const y = Math.floor(mIdx / 12);
      const m = String((mIdx % 12) + 1).padStart(2, '0');
      return {
        indicator: { id: 'MIX.MON60', value: 'Series MIX.MON60' },
        country: { id: 'US', value: 'United States' },
        countryiso3code: 'USA',
        date: `${y}M${m}`,
        value: 200 + i,
        obs_status: '',
      };
    });
    // 110 rows at per_page=50: upstream page 1 is purely annual (50 rows), upstream page 2 is purely monthly (50 rows)!
    const mixed110 = [...annual50, ...monthly60];

    // Source-34 shape: 14 non-standard "Target" tokens + 18 annual years per indicator (64 rows total; 36 annual).
    // At per_page=10: page 1 & 2 carry "Target" rows, upstream page 3 (rows 20..29) is purely annual!
    const s34Ind = (id: string, name: string) => [
      ...Array.from({ length: 14 }, (_, i) => ({
        indicator: { id, value: name },
        country: { id: 'KE', value: 'Kenya' },
        countryiso3code: 'KEN',
        date: `${2030 - i} Target`,
        value: null,
        obs_status: '',
      })),
      ...Array.from({ length: 18 }, (_, i) => ({
        indicator: { id, value: name },
        country: { id: 'KE', value: 'Kenya' },
        countryiso3code: 'KEN',
        date: String(2012 - i),
        value: 50 + i,
        obs_status: '',
      })),
    ];
    const s34Rows = [
      ...s34Ind('1.1_YOUTH.LITERACY.RATE', 'Youth literacy rate'),
      ...s34Ind('2.1_PRE.PRIMARY.GER', 'Pre-primary GER'),
    ];
    const s34CountryListing = [
      { page: 1, pages: 1, per_page: '10000', total: 2 },
      [
        {
          id: 'USA',
          iso2Code: 'US',
          name: 'United States',
          region: { id: 'NAC', value: 'North America' },
          incomeLevel: { id: 'HIC', value: 'High income' },
          lendingType: { id: 'LNX', value: 'Not classified' },
          capitalCity: 'Washington D.C.',
          longitude: '-77.032',
          latitude: '38.8895',
        },
        {
          id: 'KEN',
          iso2Code: 'KE',
          name: 'Kenya',
          region: { id: 'SSF', value: 'Sub-Saharan Africa' },
          incomeLevel: { id: 'LMC', value: 'Lower middle income' },
          lendingType: { id: 'IBD', value: 'IBRD' },
          capitalCity: 'Nairobi',
          longitude: '36.8126',
          latitude: '-1.27975',
        },
      ],
    ];

    const dataUrls: URL[] = [];
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(s34CountryListing);
      const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
      if (indMatch) {
        const id = decodeURIComponent(indMatch[1]!);
        const sourceId = id.startsWith('MIX.') ? '15' : '34';
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id, name: `Series ${id}`, source: { id: sourceId, value: `Source ${sourceId}` } }],
        ]);
      }
      if (url.pathname.includes('/indicator/MIX.ANN50%3BMIX.MON60')) {
        dataUrls.push(url);
        const page = Number(url.searchParams.get('page') ?? 1);
        const perPage = Number(url.searchParams.get('per_page') ?? 50);
        return Response.json([
          {
            page,
            pages: Math.ceil(mixed110.length / perPage),
            per_page: perPage,
            total: mixed110.length,
            sourceid: '15',
            lastupdated: '2026-12-09',
          },
          mixed110.slice((page - 1) * perPage, page * perPage),
        ]);
      }
      if (url.pathname.includes('/indicator/1.1_YOUTH.LITERACY.RATE%3B2.1_PRE.PRIMARY.GER')) {
        dataUrls.push(url);
        const page = Number(url.searchParams.get('page') ?? 1);
        const perPage = Number(url.searchParams.get('per_page') ?? 50);
        return Response.json([
          {
            page,
            pages: Math.ceil(s34Rows.length / perPage),
            per_page: perPage,
            total: s34Rows.length,
            sourceid: '34',
            lastupdated: '2026-12-09',
          },
          s34Rows.slice((page - 1) * perPage, page * perPage),
        ]);
      }
      throw new Error(`unmocked: ${url}`);
    });

    // Case A: 50 annual + 60 monthly at per_page=50 (upstream page 2 is 100% monthly).
    const m1 = await runToolContract(worldbankGetData, {
      indicator_id: 'MIX.ANN50;MIX.MON60',
      countries: 'USA',
      frequency: 'monthly',
      page: 1,
      per_page: 50,
    });
    expect(m1.isError).toBeFalsy();
    expect(dataUrls.map((u) => u.searchParams.get('per_page'))).toEqual(['50', '20000']);
    const scM1 = m1.structuredContent as {
      totalCount: number;
      totalPages: number;
      indicators: Array<{ id: string; name: string }>;
      data: Array<{ indicatorId?: string; date: string; value: number | null }>;
    };
    expect(scM1).toMatchObject({ totalCount: 60, totalPages: 2 });
    expect(scM1.data).toHaveLength(50);

    // Mutate page 1's returned objects in place to verify cache isolation.
    scM1.data[0]!.value = -99999;
    scM1.indicators[0]!.name = 'MUTATED';

    dataUrls.length = 0;
    const m2 = await runToolContract(worldbankGetData, {
      indicator_id: 'MIX.ANN50;MIX.MON60',
      countries: 'USA',
      frequency: 'monthly',
      page: 2,
      per_page: 50,
    });
    expect(m2.isError).toBeFalsy();
    expect(dataUrls).toHaveLength(0);
    const scM2 = m2.structuredContent as {
      totalCount: number;
      totalPages: number;
      indicators: Array<{ id: string; name: string }>;
      data: Array<{ indicatorId?: string; date: string; value: number | null }>;
    };
    expect(scM2).toMatchObject({ totalCount: 60, totalPages: 2 });
    expect(scM2.data).toHaveLength(10);
    expect(scM2.indicators[0]?.name).toBe('Series MIX.ANN50');
    const allMonthKeys = new Set(
      [...scM1.data, ...scM2.data].map((r) => `${r.indicatorId}|${r.date}`),
    );
    expect(allMonthKeys.size).toBe(60);

    // Re-read page 1 from cache to verify row value mutation did not leak into cached data.
    dataUrls.length = 0;
    const m1Again = await runToolContract(worldbankGetData, {
      indicator_id: 'MIX.ANN50;MIX.MON60',
      countries: 'USA',
      frequency: 'monthly',
      page: 1,
      per_page: 50,
    });
    expect(dataUrls).toHaveLength(0);
    expect((m1Again.structuredContent as typeof scM1).data[0]?.value).toBe(200);

    // Past-end page 3 served from cache with 0 data requests.
    dataUrls.length = 0;
    const m3 = await runToolContract(worldbankGetData, {
      indicator_id: 'MIX.ANN50;MIX.MON60',
      countries: 'USA',
      frequency: 'monthly',
      page: 3,
      per_page: 50,
    });
    expect(m3.isError).toBeFalsy();
    expect(dataUrls).toHaveLength(0);
    expect(m3.structuredContent).toMatchObject({ totalCount: 60, totalPages: 2, data: [] });

    // Case B: Source-34-shaped ("Target" + annual) across pages 1..5 at per_page=10.
    // Upstream page 3 (rows 20..29) is purely annual — must stay on filtered cache with 0 duplicates & 0 dropped rows.
    dataUrls.length = 0;
    const seenS34 = new Set<string>();
    let totalRowsWalked = 0;
    for (const page of [1, 2, 3, 4, 5]) {
      dataUrls.length = 0;
      const res = await runToolContract(worldbankGetData, {
        indicator_id: '1.1_YOUTH.LITERACY.RATE;2.1_PRE.PRIMARY.GER',
        countries: 'KEN',
        frequency: 'annual',
        page,
        per_page: 10,
      });
      expect(res.isError, `page ${page}`).toBeFalsy();
      if (page === 1) {
        expect(dataUrls.map((u) => u.searchParams.get('per_page'))).toEqual(['10', '20000']);
      } else {
        expect(dataUrls, `page ${page} extra data requests`).toHaveLength(0);
      }
      const sc = res.structuredContent as {
        totalCount: number;
        totalPages: number;
        data: Array<{ indicatorId?: string; date: string }>;
        notice?: string;
      };
      expect(sc.totalCount, `page ${page} totalCount`).toBe(36);
      expect(sc.totalPages, `page ${page} totalPages`).toBe(4);
      const expectedLen = page <= 3 ? 10 : page === 4 ? 6 : 0;
      expect(sc.data, `page ${page} length`).toHaveLength(expectedLen);
      for (const row of sc.data) {
        expect(row.date).toMatch(/^\d{4}$/);
        const key = `${row.indicatorId}|${row.date}`;
        expect(seenS34.has(key), `duplicate ${key} on page ${page}`).toBe(false);
        seenS34.add(key);
        totalRowsWalked++;
      }
      if (page === 5) {
        expect(sc.notice).toContain('Page 5 is past the end');
      }
    }
    expect(totalRowsWalked).toBe(36);
    expect(seenS34.size).toBe(36);
    initWorldBankApiService({} as never, createInMemoryStorage());
    const cold = await runToolContract(worldbankGetData, {
      indicator_id: '1.1_YOUTH.LITERACY.RATE;2.1_PRE.PRIMARY.GER',
      countries: 'KEN',
      frequency: 'annual',
      page: 3,
      per_page: 10,
    });
    expect(cold.structuredContent).toMatchObject({ totalCount: 36, totalPages: 4 });
    expect((cold.structuredContent as { data: { date: string }[] }).data[0]?.date).toBe('2010');
  });

  it('bounds the filtered-series cache by MAX_ENTRIES (LRU), TTL expiry, and MAX_BYTES, and still rejects dimension_value', async () => {
    vi.useFakeTimers();
    try {
      const dataUrls: URL[] = [];
      let hugeObs = false;
      fetchMock.mockImplementation(async (input) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname === '/v2/country') return Response.json(COUNTRY_LISTING);
        const indMatch = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
        if (indMatch) {
          const id = decodeURIComponent(indMatch[1]!);
          return Response.json([
            { page: 1, pages: 1, per_page: 50, total: 1 },
            [{ id, name: `Series ${id}`, source: { id: '34', value: 'GPE' } }],
          ]);
        }
        const dataMatch = /^\/v2\/country\/[^/]+\/indicator\/([^/]+)$/.exec(url.pathname);
        if (dataMatch) {
          dataUrls.push(url);
          const [indA = 'A', indB = 'B'] = decodeURIComponent(dataMatch[1]!).split(';');
          const page = Number(url.searchParams.get('page') ?? 1);
          const perPage = Number(url.searchParams.get('per_page') ?? 50);
          const bigNote = hugeObs ? 'x'.repeat(250_000) : '';
          const rows = [
            ...Array.from({ length: 10 }, (_, i) => ({
              indicator: { id: indA, value: `Series ${indA}` },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: `${2030 - i} Target`,
              value: null,
              obs_status: '',
            })),
            ...Array.from({ length: 20 }, (_, i) => ({
              indicator: { id: indB, value: `Series ${indB}` },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: String(2020 - i),
              value: i + 1,
              obs_status: bigNote,
            })),
          ];
          return Response.json([
            {
              page,
              pages: Math.ceil(rows.length / perPage),
              per_page: perPage,
              total: rows.length,
              sourceid: '34',
              lastupdated: '2026-12-09',
            },
            rows.slice((page - 1) * perPage, page * perPage),
          ]);
        }
        throw new Error(`unmocked: ${url}`);
      });

      const pair = (n: number) => `CAP.${n}.A;CAP.${n}.B`;

      // Populate 8 entries (0..7).
      for (let i = 0; i < 8; i++) {
        const res = await runToolContract(worldbankGetData, {
          indicator_id: pair(i),
          countries: 'USA',
          frequency: 'annual',
          page: 1,
          per_page: 10,
        });
        expect(res.isError).toBeFalsy();
      }

      // Refresh entry 0 on hit so entry 1 becomes oldest (LRU).
      dataUrls.length = 0;
      const hit0 = await runToolContract(worldbankGetData, {
        indicator_id: pair(0),
        countries: 'USA',
        frequency: 'annual',
        page: 2,
        per_page: 10,
      });
      expect(hit0.isError).toBeFalsy();
      expect(dataUrls).toHaveLength(0);

      // Verify dimension_value still rejects with dimension_not_applicable even when pair(0) is cached!
      const dimRejected = await runToolContract(
        worldbankGetData,
        {
          indicator_id: pair(0),
          countries: 'USA',
          frequency: 'annual',
          dimension_value: '202503',
          page: 1,
          per_page: 10,
        },
        { context: { errors: worldbankGetData.errors } },
      );
      expect(dimRejected.isError).toBe(true);
      expect(dimRejected.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'dimension_not_applicable' },
        },
      });

      // Inserting a 9th entry (8) evicts LRU entry 1 while keeping entry 0 warm.
      const res8 = await runToolContract(worldbankGetData, {
        indicator_id: pair(8),
        countries: 'USA',
        frequency: 'annual',
        page: 1,
        per_page: 10,
      });
      expect(res8.isError).toBeFalsy();

      dataUrls.length = 0;
      await runToolContract(worldbankGetData, {
        indicator_id: pair(0),
        countries: 'USA',
        frequency: 'annual',
        page: 2,
        per_page: 10,
      });
      expect(dataUrls).toHaveLength(0);

      dataUrls.length = 0;
      await runToolContract(worldbankGetData, {
        indicator_id: pair(1),
        countries: 'USA',
        frequency: 'annual',
        page: 1,
        per_page: 10,
      });
      expect(dataUrls.map((u) => u.searchParams.get('per_page'))).toEqual(['10', '20000']);

      // Advance past the 60 s TTL -> entry 0 expires and re-reads upstream.
      vi.advanceTimersByTime(60_001);
      dataUrls.length = 0;
      await runToolContract(worldbankGetData, {
        indicator_id: pair(0),
        countries: 'USA',
        frequency: 'annual',
        page: 1,
        per_page: 10,
      });
      expect(dataUrls.map((u) => u.searchParams.get('per_page'))).toEqual(['10', '20000']);

      // Single entry exceeding 8 MiB (20 rows × 250k UTF-16 chars = ~10 MB) is skipped, not cached.
      hugeObs = true;
      dataUrls.length = 0;
      await runToolContract(worldbankGetData, {
        indicator_id: pair(99),
        countries: 'USA',
        frequency: 'annual',
        page: 1,
        per_page: 10,
      });
      expect(dataUrls.map((u) => u.searchParams.get('per_page'))).toEqual(['10', '20000']);

      dataUrls.length = 0;
      await runToolContract(worldbankGetData, {
        indicator_id: pair(99),
        countries: 'USA',
        frequency: 'annual',
        page: 1,
        per_page: 10,
      });
      expect(dataUrls.map((u) => u.searchParams.get('per_page'))).toEqual(['10', '20000']);
    } finally {
      vi.useRealTimers();
    }
  });
});
