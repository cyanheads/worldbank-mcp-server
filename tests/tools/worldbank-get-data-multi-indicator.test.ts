/**
 * @fileoverview Wire-level tests for multi-indicator worldbank_get_data (#119):
 * input parsing/deduplication/cap, standard common-source routing, source-scoped
 * pre-validation/ordering/row-limit/Version-dimension requirement, per-indicator
 * confirmRead/mrv/mrnev isolation, cross-issue interactions, and output parity.
 * @module tests/tools/worldbank-get-data-multi-indicator.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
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
});
