/**
 * @fileoverview Tests for WorldBankApiService.getData's source-scoped path: an
 * indicator the standard data endpoint rejects with message id 175 is served from
 * its catalog source's `/v2/sources/{id}/...` data API. Upstream is faked per URL
 * path, since the path encodes every validated segment the service sends.
 * @module tests/services/worldbank/source-scoped-data.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createInMemoryStorage, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DimensionValue } from '@/services/worldbank/types.js';

/** One attempt, handed the attempt handle the real `withRetry` passes. */
vi.mock('@cyanheads/mcp-ts-core/utils', () => ({
  fetchWithTimeout: vi.fn(),
  withRetry: vi
    .fn()
    .mockImplementation(
      (
        fn: (attempt: { signal: AbortSignal; remainingMs: number }) => unknown,
        options?: { signal?: AbortSignal; deadlineMs?: number },
      ) =>
        fn({
          signal: options?.signal ?? new AbortController().signal,
          remainingMs: options?.deadlineMs ?? Number.POSITIVE_INFINITY,
        }),
    ),
}));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiBaseUrl: 'https://api.worldbank.org/v2',
    defaultPerPage: 50,
    catalogCacheTtlMs: 60_000,
  }),
}));

// ─── Upstream fixtures ────────────────────────────────────────────────────────

const NOT_SERVED = [
  {
    message: [
      {
        id: '175',
        key: 'Invalid format',
        value: 'The indicator was not found. It may have been deleted or archived.',
      },
    ],
  },
];

/** The body the source-scoped API answers a bad path segment with, naming none. */
const DATA_NOT_FOUND_XML =
  '<?xml version="1.0" encoding="utf-8"?><wb:error xmlns:wb="http://www.worldbank.org"><wb:message id="160" key="Data not found.">The provided parameter value is not valid or data not found.</wb:message></wb:error>';

function catalog(...rows: Array<[id: string, name: string, sourceId: string, sourceName: string]>) {
  return [
    { page: 1, pages: 1, per_page: 50, total: rows.length },
    rows.map(([id, name, sourceId, sourceName]) => ({
      id,
      name,
      source: { id: sourceId, value: sourceName },
      sourceNote: '',
      topics: [],
    })),
  ];
}

function concepts(sourceId: string, name: string, ids: string[]) {
  return {
    page: 1,
    pages: 1,
    per_page: 50,
    total: ids.length,
    source: [{ id: sourceId, name, concept: ids.map((id) => ({ id, value: id })) }],
  };
}

function listing(sourceId: string, concept: string, variables: Array<[id: string, label: string]>) {
  return {
    page: 1,
    pages: 1,
    per_page: 10_000,
    total: variables.length,
    source: [
      {
        id: sourceId,
        name: 'x',
        concept: [
          { id: concept, name: concept, variable: variables.map(([id, value]) => ({ id, value })) },
        ],
      },
    ],
  };
}

type Obs = {
  country: [string, string];
  time: string;
  dim?: [concept: string, id: string, label: string];
  value: number | null;
};

function data(
  sourceId: string,
  observations: Obs[],
  paging: { page?: number; pages?: number } = {},
) {
  return {
    page: paging.page ?? 1,
    pages: paging.pages ?? 1,
    per_page: 10_000,
    total: observations.length,
    source: {
      id: sourceId,
      name: 'x',
      data: observations.map((o) => ({
        variable: [
          ...(o.dim ? [{ concept: o.dim[0], id: o.dim[1], value: o.dim[2] }] : []),
          { concept: 'Time', id: o.time, value: o.time.slice(2) },
          { concept: 'Series', id: 'S', value: 'Series' },
          { concept: 'Country', id: o.country[0], value: o.country[1] },
        ],
        value: o.value,
      })),
    },
  };
}

/** The `/country` listing behind ISO2 mapping and aggregate classification. */
const COUNTRY_INDEX = [
  { page: 1, pages: 1, per_page: 10_000, total: 5 },
  [
    ['SDN', 'SD', false],
    ['USA', 'US', false],
    ['AGO', 'AO', false],
    ['CHL', 'CL', false],
    ['WLD', '1W', true],
  ].map(([id, iso2Code, aggregate]) => ({
    id,
    iso2Code,
    name: id,
    region: aggregate ? { id: 'NA' } : { id: 'SSF' },
    incomeLevel: aggregate ? { id: 'NA' } : { id: 'LIC' },
  })),
];

const VERSIONS = listing('57', 'version', [
  ['202407', '2024 Jul'],
  ['202503', '2025 Mar'],
  ['202601', '2026 Jan'],
]);

const REFUGEES = catalog([
  'SM.POP.REFG.OR',
  'Refugee population by country or territory of origin',
  '57',
  'WDI Database Archives',
]);

// ─── Harness ──────────────────────────────────────────────────────────────────

describe('WorldBankApiService.getData — source-scoped path', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let service: InstanceType<
    typeof import('@/services/worldbank/worldbank-service.js')['WorldBankApiService']
  >;
  let routes: Map<string, unknown>;

  /**
   * Answer every request by URL path; an unrouted path fails the test loudly. An
   * `Error` entry is thrown, as `fetchWithTimeout` throws a failed status.
   */
  function route(entries: Record<string, unknown>) {
    routes = new Map(Object.entries(entries));
    fetchMock.mockImplementation(async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      const key = routes.has(`${pathname}?page=${searchParams.get('page')}`)
        ? `${pathname}?page=${searchParams.get('page')}`
        : pathname;
      if (!routes.has(key)) throw new Error(`Unrouted upstream request: ${url}`);
      const body = routes.get(key);
      if (body instanceof Error) throw body;
      return { text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
    });
  }

  /** The error `fetchWithTimeout` throws for a non-2xx status. */
  function httpError(status: number, code: JsonRpcErrorCode) {
    return new McpError(code, `Fetch failed. Status: ${status}`, {
      status,
      errorSource: 'FetchHttpError',
    });
  }

  /** Paths requested, in order, without the query string. */
  function requestedPaths(): string[] {
    return fetchMock.mock.calls.map((call) => new URL(call[0] as string).pathname);
  }

  /** The standard rejection, catalog lookup, and WDI Database Archives discovery. */
  function archiveRoutes(extra: Record<string, unknown>) {
    return {
      '/v2/country/SDN/indicator/SM.POP.REFG.OR': NOT_SERVED,
      '/v2/indicator/SM.POP.REFG.OR': REFUGEES,
      '/v2/sources/57/concepts': concepts('57', 'WDI Database Archives', [
        'Country',
        'Series',
        'Time',
        'Version',
      ]),
      '/v2/sources/57/version': VERSIONS,
      '/v2/sources/57/country': listing('57', 'country', [
        ['SDN', 'Sudan'],
        ['USA', 'United States'],
        ['ADO', 'Andorra (legacy)'],
      ]),
      '/v2/sources/57/time': listing('57', 'time', [
        ['YR2014', '2014'],
        ['YR2015', '2015'],
        ['YR2016', '2016'],
      ]),
      '/v2/country': COUNTRY_INDEX,
      ...extra,
    };
  }

  const sdn = (time: string, version: string, value: number | null): Obs => ({
    country: ['SDN', 'Sudan'],
    time,
    dim: ['Version', version, `${version} label`],
    value,
  });

  beforeEach(async () => {
    const { fetchWithTimeout } = await import('@cyanheads/mcp-ts-core/utils');
    fetchMock = vi.mocked(fetchWithTimeout);
    const { getServerConfig } = await import('@/config/server-config.js');
    vi.mocked(getServerConfig).mockReturnValue({
      apiBaseUrl: 'https://api.worldbank.org/v2',
      defaultPerPage: 50,
      catalogCacheTtlMs: 60_000,
    } as never);
    const { WorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    service = new WorldBankApiService({} as never, createInMemoryStorage());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ─── Routing and the default release ──────────────────────────────────────

  describe('explicit source validation and discovery', () => {
    const id = 'IND_Kerala_IN.KL_1495_IND016';
    const options = {
      sourceId: '50',
      indicatorId: 'SP.POP.TOTL',
      countries: id,
      page: 1,
      perPage: 1,
    };
    function selectedRoutes() {
      return {
        '/v2/source/50': [
          { page: 1, pages: 1, total: 1 },
          [{ id: '50', name: 'Subnational Population' }],
        ],
        '/v2/source/50/indicator/SP.POP.TOTL': catalog([
          'SP.POP.TOTL',
          'Population, total',
          '50',
          'Subnational Population',
        ]),
        '/v2/sources/50/concepts': concepts('50', 'Subnational Population', [
          'Country',
          'Series',
          'Time',
        ]),
        '/v2/sources/50/country': listing('50', 'Country', [[id, 'Kerala']]),
        '/v2/sources/50/time': listing('50', 'Time', [
          ['YR2010', '2010'],
          ['YR2015', '2015'],
        ]),
        '/v2/country': COUNTRY_INDEX,
        [`/v2/sources/50/country/${id}/series/SP.POP.TOTL`]: data('50', [
          { country: [id, 'Kerala'], time: 'YR2010', value: 34213000 },
          { country: [id, 'Kerala'], time: 'YR2015', value: 34325000 },
        ]),
      };
    }
    it('discovers opaque IDs unchanged and paginates past the end', async () => {
      route(selectedRoutes());
      const first = await service.listCountries(
        { sourceId: '50', includeAggregates: false, page: 1, perPage: 1 },
        createMockContext(),
      );
      expect(first.countries).toEqual([{ id, name: 'Kerala', sourceId: '50' }]);
      const past = await service.listCountries(
        { sourceId: '50', includeAggregates: false, page: 2, perPage: 1 },
        createMockContext(),
      );
      expect(past).toMatchObject({ countries: [], total: 1, pages: 1 });
      const data = await service.getData(
        { ...options, countries: first.countries[0]!.id },
        createMockContext(),
      );
      expect(data).toMatchObject({
        total: 2,
        pages: 2,
        sourceId: '50',
        data: [{ countryCode: id, countryIso3: '', value: 34325000 }],
      });
      expect((await service.getData({ ...options, page: 3 }, createMockContext())).data).toEqual(
        [],
      );
    });
    it.each([
      { region: 'SAS' },
      { incomeLevel: 'LMC' },
      { lendingType: 'IDX' },
      { includeAggregates: true },
    ])('rejects unsupported source filters %j', async (filter) => {
      route(selectedRoutes());
      await expect(
        service.listCountries(
          { sourceId: '50', includeAggregates: false, page: 1, perPage: 50, ...filter },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ data: { reason: 'unsupported_source_filter' } });
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it('rejects a fabricated source without switching datasets', async () => {
      route({ '/v2/source/99999991': DATA_NOT_FOUND_XML });
      await expect(
        service.getData({ ...options, sourceId: '99999991' }, createMockContext()),
      ).rejects.toMatchObject({ data: { reason: 'source_not_found' } });
      expect(requestedPaths()).toEqual(['/v2/source/99999991']);
    });
    it('rejects a fabricated series before requesting observations', async () => {
      route({ ...selectedRoutes(), '/v2/source/50/indicator/ZZ.FAKE.91017': DATA_NOT_FOUND_XML });
      await expect(
        service.getData({ ...options, indicatorId: 'ZZ.FAKE.91017' }, createMockContext()),
      ).rejects.toMatchObject({ data: { reason: 'indicator_not_found' } });
      expect(requestedPaths().some((path) => path.includes('/series/'))).toBe(false);
    });
    it('rejects a fabricated entity before accepting ambiguous id160 as empty', async () => {
      route(selectedRoutes());
      await expect(
        service.getData({ ...options, countries: 'ZZ_FAKE_91017' }, createMockContext()),
      ).rejects.toMatchObject({ data: { reason: 'country_not_found' } });
    });
    it('accepts id160 as empty only for a validated scope', async () => {
      route({
        ...selectedRoutes(),
        [`/v2/sources/50/country/${id}/series/SP.POP.TOTL`]: DATA_NOT_FOUND_XML,
      });
      expect(await service.getData(options, createMockContext())).toMatchObject({
        data: [],
        total: 0,
        sourceId: '50',
      });
    });
    it.each([{ mrv: 1 }, { mrnev: 1 }])('preserves latest selection %j', async (selection) => {
      route(selectedRoutes());
      expect(
        await service.getData({ ...options, ...selection }, createMockContext()),
      ).toMatchObject({ data: [{ date: '2015', value: 34325000 }], total: 1 });
    });
    it('rejects dimension values when the selected source has no extra dimension', async () => {
      route(selectedRoutes());
      await expect(
        service.getData({ ...options, dimensionValue: 'fake' }, createMockContext()),
      ).rejects.toMatchObject({ data: { reason: 'dimension_not_applicable' } });
    });
  });

  it('selects source 50 directly and preserves canonical subnational identifiers', async () => {
    const kerala = 'IND_Kerala_IN.KL_1495_IND016';
    const assam = 'IND_Assam_IN.AS_1487_IND004';
    route({
      '/v2/source/50': [
        { page: 1, pages: 1, total: 1 },
        [{ id: '50', name: 'Subnational Population' }],
      ],
      '/v2/source/50/indicator/SP.POP.TOTL': catalog([
        'SP.POP.TOTL',
        'Population, total',
        '50',
        'Subnational Population',
      ]),
      '/v2/sources/50/concepts': concepts('50', 'Subnational Population', [
        'Country',
        'Series',
        'Time',
      ]),
      '/v2/sources/50/country': listing('50', 'Country', [
        [kerala, 'Kerala'],
        [assam, 'Assam'],
      ]),
      '/v2/sources/50/time': listing('50', 'Time', [
        ['YR2010', '2010'],
        ['YR2015', '2015'],
      ]),
      '/v2/country': COUNTRY_INDEX,
      [`/v2/sources/50/country/${encodeURIComponent(`${kerala};${assam}`)}/series/SP.POP.TOTL`]:
        data('50', [
          { country: [kerala, 'Kerala'], time: 'YR2010', value: 34213000 },
          { country: [kerala, 'Kerala'], time: 'YR2015', value: 34325000 },
          { country: [assam, 'Assam'], time: 'YR2010', value: 31718000 },
          { country: [assam, 'Assam'], time: 'YR2015', value: 33611000 },
        ]),
    });
    const result = await service.getData(
      {
        sourceId: '50',
        indicatorId: 'SP.POP.TOTL',
        countries: [kerala.toLowerCase(), assam],
        dateRange: '2010:2015',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(
      result.data.map((row) => [row.countryCode, row.countryIso3, row.date, row.value]),
    ).toEqual([
      [assam, '', '2015', 33611000],
      [assam, '', '2010', 31718000],
      [kerala, '', '2015', 34325000],
      [kerala, '', '2010', 34213000],
    ]);
    expect(result.sourceScoped).toMatchObject({
      sourceId: '50',
      sourceName: 'Subnational Population',
      dimension: null,
    });
    expect(requestedPaths()).not.toContain('/v2/country/IND/indicator/SP.POP.TOTL');
  });

  it('serves an id-175 indicator from its catalog source at the newest release holding data', async () => {
    route(
      archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR': data('57', [
          sdn('YR2015', '202407', 600),
          sdn('YR2015', '202503', 627080),
          sdn('YR2016', '202503', null),
          sdn('YR2015', '202601', null),
          sdn('YR2016', '202601', null),
        ]),
      }),
    );
    const result = await service.getData(
      { indicatorId: 'SM.POP.REFG.OR', countries: ['SDN'], page: 1, perPage: 50 },
      createMockContext(),
    );

    expect(result.sourceScoped).toEqual({
      sourceId: '57',
      sourceName: 'WDI Database Archives',
      dimension: {
        concept: 'Version',
        selection: 'newest_with_data',
        id: '202503',
        label: '2025 Mar',
      },
      note: expect.stringMatching(
        /^Not from the standard World Bank data endpoint, which does not serve "SM\.POP\.REFG\.OR": .*source-scoped data API.*archived or superseded/,
      ),
    });
    expect(result.indicator).toEqual({
      id: 'SM.POP.REFG.OR',
      name: 'Refugee population by country or territory of origin',
    });
    expect(result.data).toEqual([
      {
        countryCode: 'SD',
        countryIso3: 'SDN',
        countryName: 'Sudan',
        date: '2016',
        value: null,
        obsStatus: '',
        isAggregate: false,
        dimension: { id: '202503', label: '202503 label' },
      },
      expect.objectContaining({
        date: '2015',
        value: 627080,
        dimension: { id: '202503', label: '202503 label' },
      }),
    ]);
    expect(result).toMatchObject({
      total: 2,
      page: 1,
      pages: 1,
      nullCount: 1,
      dateFilterDropped: false,
    });
    // The release is resolved from one unpinned read — no version segment, no second data request.
    expect(requestedPaths().filter((p) => p.includes('/series/'))).toEqual([
      '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR',
    ]);
  });

  it('falls back to the newest release when no release holds a value in scope', async () => {
    route(
      archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR': data('57', [
          sdn('YR2015', '202407', null),
          sdn('YR2015', '202601', null),
        ]),
      }),
    );
    const result = await service.getData(
      { indicatorId: 'SM.POP.REFG.OR', countries: ['SDN'], page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.sourceScoped?.dimension).toEqual({
      concept: 'Version',
      selection: 'newest',
      id: '202601',
      label: '2026 Jan',
    });
    expect(result.data.map((d) => d.dimension?.id)).toEqual(['202601']);
  });

  it('pins a requested release case-insensitively, maps ISO2 codes, and joins the list with an encoded semicolon', async () => {
    route(
      archiveRoutes({
        '/v2/country/sd%3BUS%3BSDN/indicator/SM.POP.REFG.OR': NOT_SERVED,
        '/v2/sources/57/country/SDN%3BUSA/series/SM.POP.REFG.OR/version/202407': data('57', [
          sdn('YR2015', '202407', 600),
          {
            country: ['USA', 'United States'],
            time: 'YR2015',
            dim: ['Version', '202407', '2024 Jul'],
            value: 7,
          },
        ]),
      }),
    );
    const result = await service.getData(
      {
        indicatorId: 'SM.POP.REFG.OR',
        countries: ['sd', 'US', 'SDN'],
        dimensionValue: '202407',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result.sourceScoped?.dimension).toMatchObject({
      selection: 'requested',
      id: '202407',
      label: '2024 Jul',
    });
    expect(result.data.map((d) => d.countryName)).toEqual(['Sudan', 'United States']);
    expect(requestedPaths().some((p) => p.includes(','))).toBe(false);
  });

  it('accepts a code only the source lists, such as a legacy country code', async () => {
    route(
      archiveRoutes({
        '/v2/country/ADO/indicator/SM.POP.REFG.OR': NOT_SERVED,
        '/v2/sources/57/country/ADO/series/SM.POP.REFG.OR/version/202503': data('57', [
          {
            country: ['ADO', 'Andorra'],
            time: 'YR2015',
            dim: ['Version', '202503', '2025 Mar'],
            value: 1,
          },
        ]),
      }),
    );
    const result = await service.getData(
      {
        indicatorId: 'SM.POP.REFG.OR',
        countries: ['ADO'],
        dimensionValue: '202503',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result.data[0]).toMatchObject({ countryCode: 'ADO', countryIso3: 'ADO', value: 1 });
  });

  // ─── dimension_value errors ───────────────────────────────────────────────

  it('rejects a release the source does not list as unknown_dimension_value, naming every valid id, before any data request', async () => {
    route(archiveRoutes({}));
    const err = (await service
      .getData(
        {
          indicatorId: 'SM.POP.REFG.OR',
          countries: ['SDN'],
          dimensionValue: '199912',
          page: 1,
          perPage: 50,
        },
        createMockContext(),
      )
      .catch((e: unknown) => e)) as McpError;

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'unknown_dimension_value',
        dimensionValue: '199912',
        validValues: [
          {
            sourceId: '57',
            concept: 'Version',
            ids: ['202407', '202503', '202601'],
            values: [
              { id: '202407', label: '2024 Jul' },
              { id: '202503', label: '2025 Mar' },
              { id: '202601', label: '2026 Jan' },
            ],
          },
        ],
      },
    });
    expect(err.message).toBe(
      'dimension_value "199912" is not a value "SM.POP.REFG.OR" can be queried at. Valid values — WDI Database Archives (source 57) Version: 202407 "2024 Jul", 202503 "2025 Mar", 202601 "2026 Jan".',
    );
    expect(err.literals).toEqual(['202407', '202503', '202601']);
    expect(requestedPaths().some((p) => p.includes('/series/'))).toBe(false);
  });

  it('rejects dimension_value for a source with no extra dimension as dimension_not_applicable', async () => {
    route({
      '/v2/country/SDN/indicator/X.ONE': NOT_SERVED,
      '/v2/indicator/X.ONE': catalog(['X.ONE', 'One', '99', 'Plain Source']),
      '/v2/sources/99/concepts': concepts('99', 'Plain Source', ['Country', 'Series', 'Time']),
    });
    await expect(
      service.getData(
        {
          indicatorId: 'X.ONE',
          countries: ['SDN'],
          dimensionValue: 'anything',
          page: 1,
          perPage: 50,
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      data: { reason: 'dimension_not_applicable', dimensionValue: 'anything' },
    });
  });

  it('rejects dimension_value when the standard endpoint serves the indicator, without extra requests', async () => {
    route({
      '/v2/country/US/indicator/NY.GDP.PCAP.CD': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [
          {
            indicator: { id: 'NY.GDP.PCAP.CD', value: 'GDP' },
            country: { id: 'US', value: 'United States' },
            countryiso3code: 'USA',
            date: '2024',
            value: 1,
          },
        ],
      ],
    });
    await expect(
      service.getData(
        {
          indicatorId: 'NY.GDP.PCAP.CD',
          countries: ['US'],
          dimensionValue: '202503',
          page: 1,
          perPage: 50,
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'dimension_not_applicable' },
    });
    expect(requestedPaths()).toEqual(['/v2/country/US/indicator/NY.GDP.PCAP.CD']);
  });

  // ─── Sources with other dimensions ────────────────────────────────────────

  it('pins the only classification a source lists and translates monthly assessment tokens', async () => {
    route({
      '/v2/country/ALB/indicator/PI-01': NOT_SERVED,
      '/v2/indicator/PI-01': catalog([
        'PI-01',
        'PI-1 Aggregate expenditure out-turn',
        '68',
        'PEFA 2016',
      ]),
      '/v2/sources/68/concepts': concepts('68', 'PEFA 2016', [
        'Country',
        'Classification',
        'Series',
        'Time',
      ]),
      '/v2/sources/68/classification': listing('68', 'classification', [['PUB', 'Public']]),
      '/v2/sources/68/country': listing('68', 'country', [['ALB', 'Albania']]),
      '/v2/sources/68/time': listing('68', 'time', [
        ['YR201712', 'Dec.17'],
        ['YR201806', 'Jun.18'],
        ['YR202505', 'May.25'],
      ]),
      '/v2/country': COUNTRY_INDEX,
      '/v2/sources/68/country/ALB/series/PI-01/time/YR201712%3BYR201806/classification/PUB': data(
        '68',
        [
          {
            country: ['ALB', 'Albania'],
            time: 'YR201712',
            dim: ['Classification', 'PUB', 'Public'],
            value: 4,
          },
          {
            country: ['ALB', 'Albania'],
            time: 'YR201806',
            dim: ['Classification', 'PUB', 'Public'],
            value: null,
          },
        ],
      ),
    });
    const result = await service.getData(
      { indicatorId: 'PI-01', countries: ['ALB'], dateRange: '2017:2018', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.sourceScoped?.dimension).toEqual({
      concept: 'Classification',
      selection: 'only_value',
      id: 'PUB',
      label: 'Public',
    });
    expect(result.data.map((d) => d.date)).toEqual(['2018M06', '2017M12']);
    // ALB is absent from the fixture country index, so its code stands in for the ISO2.
    expect(result.data[0]?.countryCode).toBe('ALB');
  });

  it('pins the World counterpart area and emulates mrv over the full series', async () => {
    const ago = (time: string, value: number | null): Obs => ({
      country: ['AGO', 'Angola'],
      time,
      dim: ['Counterpart-Area', 'WLD', 'World'],
      value,
    });
    route({
      '/v2/country/AO/indicator/DT.AMT.BLAT.CB.CD': NOT_SERVED,
      '/v2/indicator/DT.AMT.BLAT.CB.CD': catalog([
        'DT.AMT.BLAT.CB.CD',
        'CB, bilateral',
        '81',
        ' International Debt Statistics: DSSI',
      ]),
      '/v2/sources/81/concepts': concepts('81', ' International Debt Statistics: DSSI', [
        'Country',
        'Counterpart-Area',
        'Series',
        'Time',
      ]),
      '/v2/sources/81/counterpart-area': listing('81', 'counterpart-area', [
        ['265', 'Zimbabwe'],
        ['WLD', 'World'],
      ]),
      '/v2/sources/81/country': listing('81', 'country', [['AGO', 'Angola']]),
      '/v2/sources/81/time': listing('81', 'time', [
        ['YR2018', '2018'],
        ['YR2019', '2019'],
        ['YR2020', '2020'],
        ['YR2027-M11', '2027 M11'],
      ]),
      '/v2/country': COUNTRY_INDEX,
      '/v2/sources/81/country/AGO/series/DT.AMT.BLAT.CB.CD/counterpart-area/WLD': data('81', [
        ago('YR2018', 4),
        ago('YR2019', 10),
        ago('YR2020', null),
        ago('YR2027-M11', null),
      ]),
    });
    const result = await service.getData(
      { indicatorId: 'DT.AMT.BLAT.CB.CD', countries: ['AO'], mrv: 1, page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.sourceScoped).toMatchObject({
      sourceName: 'International Debt Statistics: DSSI',
      dimension: {
        concept: 'Counterpart-Area',
        selection: 'world_total',
        id: 'WLD',
        label: 'World',
      },
    });
    expect(result.data).toEqual([expect.objectContaining({ date: '2019', value: 10 })]);
    expect(result.total).toBe(1);
  });

  it("answers mrnev from the release it resolves, with the envelope's lastUpdated, from one data request", async () => {
    route(
      archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR': {
          ...data('57', [
            sdn('YR2014', '202503', 580000),
            sdn('YR2015', '202503', 627080),
            sdn('YR2016', '202503', null),
            sdn('YR2016', '202601', null),
          ]),
          lastupdated: '2025-10-29',
        },
      }),
    );
    const result = await service.getData(
      { indicatorId: 'SM.POP.REFG.OR', countries: ['SDN'], mrnev: 1, page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.sourceScoped?.dimension).toMatchObject({
      selection: 'newest_with_data',
      id: '202503',
    });
    expect(result.data.map((d) => `${d.date} ${d.value}`)).toEqual(['2015 627080']);
    expect(result.lastUpdated).toBe('2025-10-29');
    expect(requestedPaths().filter((p) => p.includes('/series/'))).toHaveLength(1);
  });

  it('selects mrv and mrnev among annual periods on a source that also carries monthly ones', async () => {
    const ago = (time: string, value: number | null): Obs => ({
      country: ['AGO', 'Angola'],
      time,
      dim: ['Counterpart-Area', 'WLD', 'World'],
      value,
    });
    const dssi = (mode: 'mrv' | 'mrnev') => {
      route({
        '/v2/country/AO/indicator/DT.AMT.BLAT.CB.CD': NOT_SERVED,
        '/v2/indicator/DT.AMT.BLAT.CB.CD': catalog([
          'DT.AMT.BLAT.CB.CD',
          'CB, bilateral',
          '81',
          'International Debt Statistics: DSSI',
        ]),
        '/v2/sources/81/concepts': concepts('81', 'International Debt Statistics: DSSI', [
          'Country',
          'Counterpart-Area',
          'Series',
          'Time',
        ]),
        '/v2/sources/81/counterpart-area': listing('81', 'counterpart-area', [['WLD', 'World']]),
        '/v2/sources/81/country': listing('81', 'country', [['AGO', 'Angola']]),
        '/v2/sources/81/time': listing('81', 'time', [
          ['YR2018', '2018'],
          ['YR2019', '2019'],
          ['YR2027-M11', '2027 M11'],
        ]),
        '/v2/country': COUNTRY_INDEX,
        '/v2/sources/81/country/AGO/series/DT.AMT.BLAT.CB.CD/counterpart-area/WLD': data('81', [
          ago('YR2018', 4),
          ago('YR2019', 10),
          ago('YR2027-M11', 7),
        ]),
      });
      return service.getData(
        { indicatorId: 'DT.AMT.BLAT.CB.CD', countries: ['AO'], [mode]: 2, page: 1, perPage: 50 },
        createMockContext(),
      );
    };
    for (const mode of ['mrv', 'mrnev'] as const) {
      const result = await dssi(mode);
      expect(result.data.map((d) => `${d.date} ${d.value}`)).toEqual(['2019 10', '2018 4']);
      // This fixture's envelope carries no last update, so none is reported.
      expect(result.lastUpdated).toBeUndefined();
    }
  });

  describe('frequency on a source whose periods come at all three forms', () => {
    const SERIES_PATH = '/v2/sources/81/country/AGO/series/DT.AMT.BLAT.CB.CD';
    const ago = (time: string, value: number | null): Obs => ({
      country: ['AGO', 'Angola'],
      time,
      dim: ['Counterpart-Area', 'WLD', 'World'],
      value,
    });
    const TOKENS: Array<[string, number | null]> = [
      ['YR2018', 4],
      ['YR2019', 10],
      ['YR2019Q3', 3],
      ['YR2019Q4', null],
      ['YR2027-M10', 6],
      ['YR2027-M11', 7],
    ];

    /** DSSI discovery, with a data route answering only the listed tokens at `timeSegment`. */
    function dssiRoutes(timeSegment: string | undefined, tokens = TOKENS) {
      const kept = timeSegment ? timeSegment.split('%3B') : tokens.map(([id]) => id);
      const time = timeSegment ? `/time/${timeSegment}` : '';
      route({
        '/v2/country/AO/indicator/DT.AMT.BLAT.CB.CD': NOT_SERVED,
        '/v2/indicator/DT.AMT.BLAT.CB.CD': catalog([
          'DT.AMT.BLAT.CB.CD',
          'CB, bilateral',
          '81',
          'International Debt Statistics: DSSI',
        ]),
        '/v2/sources/81/concepts': concepts('81', 'International Debt Statistics: DSSI', [
          'Country',
          'Counterpart-Area',
          'Series',
          'Time',
        ]),
        '/v2/sources/81/counterpart-area': listing('81', 'counterpart-area', [['WLD', 'World']]),
        '/v2/sources/81/country': listing('81', 'country', [['AGO', 'Angola']]),
        '/v2/sources/81/time': listing(
          '81',
          'time',
          tokens.map(([id]) => [id, id.slice(2)]),
        ),
        '/v2/country': COUNTRY_INDEX,
        [`${SERIES_PATH}${time}/counterpart-area/WLD`]: data(
          '81',
          tokens.filter(([id]) => kept.includes(id)).map(([id, value]) => ago(id, value)),
        ),
      });
    }

    const getData = (options: Record<string, unknown>) =>
      service.getData(
        { indicatorId: 'DT.AMT.BLAT.CB.CD', countries: ['AO'], page: 1, perPage: 50, ...options },
        createMockContext(),
      );
    const cellsOf = (result: { data: Array<{ date: string; value: number | null }> }) =>
      result.data.map((d) => `${d.date} ${d.value}`);
    const dataPaths = () => requestedPaths().filter((p) => p.includes('/series/'));

    it('requests only the tokens at the frequency, and selects mrv among them', async () => {
      dssiRoutes('YR2027-M10%3BYR2027-M11');
      const result = await getData({ frequency: 'month', mrv: 1 });

      expect(cellsOf(result)).toEqual(['2027M11 7']);
      expect(dataPaths()).toEqual([
        `${SERIES_PATH}/time/YR2027-M10%3BYR2027-M11/counterpart-area/WLD`,
      ]);
      expect(result.periodForms).toEqual(['year', 'quarter', 'month']);
    });

    it('answers mrnev at a quarterly frequency from its own quarters', async () => {
      dssiRoutes('YR2019Q3%3BYR2019Q4');
      expect(cellsOf(await getData({ frequency: 'quarter', mrnev: 1 }))).toEqual(['2019Q3 3']);
    });

    it('returns the whole series at the frequency with neither mrv nor mrnev', async () => {
      dssiRoutes('YR2018%3BYR2019');
      expect(cellsOf(await getData({ frequency: 'year' }))).toEqual(['2019 10', '2018 4']);
    });

    it('keeps its annual default without frequency, reading every token', async () => {
      dssiRoutes(undefined);
      expect(cellsOf(await getData({ mrv: 1 }))).toEqual(['2019 10']);
    });

    it('sends no data request for a frequency the source does not publish, and reports the forms it does', async () => {
      const noQuarters = TOKENS.filter(([id]) => !id.includes('Q'));
      dssiRoutes(undefined, noQuarters);
      const result = await getData({ frequency: 'quarter', mrv: 1 });

      expect(result).toMatchObject({ data: [], total: 0 });
      expect(result.periodForms).toEqual(['year', 'month']);
      expect(dataPaths()).toEqual([]);
    });

    it('keeps only matching-frequency tokens when dateRange and frequency both target a mixed-frequency source', async () => {
      dssiRoutes('YR2019');
      const annual = await getData({ dateRange: '2019', frequency: 'year' });
      expect(cellsOf(annual)).toEqual(['2019 10']);
      expect(dataPaths()).toEqual([`${SERIES_PATH}/time/YR2019/counterpart-area/WLD`]);

      dssiRoutes('YR2027-M10%3BYR2027-M11');
      const finer = await getData({ dateRange: '2027', frequency: 'month' });
      expect(cellsOf(finer)).toEqual(['2027M11 7', '2027M10 6']);
    });
  });

  it('returns every multi-valued classification unpinned, each row labelled, in listing order', async () => {
    const usa = (id: string, value: number): Obs => ({
      country: ['USA', 'United States'],
      time: 'YR2017',
      dim: ['Classification', id, `${id} label`],
      value,
    });
    route({
      '/v2/country/US/indicator/1000000': NOT_SERVED,
      '/v2/indicator/1000000': catalog(['1000000', 'GDP', '78', 'ICP 2017']),
      '/v2/sources/78/concepts': concepts('78', 'ICP 2017', [
        'Classification',
        'Country',
        'Series',
        'Time',
      ]),
      '/v2/sources/78/classification': listing('78', 'classification', [
        ['CD', 'Expenditure'],
        ['PPPGlob', 'PPP'],
      ]),
      '/v2/sources/78/country': listing('78', 'country', [['USA', 'United States']]),
      '/v2/sources/78/time': listing('78', 'time', [['YR2017', '2017']]),
      '/v2/country': COUNTRY_INDEX,
      '/v2/sources/78/country/USA/series/1000000': data('78', [
        usa('PPPGlob', 1),
        usa('CD', 19519),
      ]),
    });
    const result = await service.getData(
      { indicatorId: '1000000', countries: ['US'], dateRange: '2017', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.sourceScoped?.dimension).toEqual({
      concept: 'Classification',
      selection: 'every_value',
      id: null,
      label: null,
    });
    expect(result.data.map((d) => d.dimension)).toEqual([
      { id: 'CD', label: 'CD label' },
      { id: 'PPPGlob', label: 'PPPGlob label' },
    ]);
  });

  // ─── An ID under a live and an archived source ────────────────────────────

  describe('an ID catalogued under both Food Prices for Nutrition and FPN Datahub Archive', () => {
    const fpnRoutes = (extra: Record<string, unknown>) => ({
      '/v2/country/USA/indicator/CoCA_fexp': NOT_SERVED,
      '/v2/indicator/CoCA_fexp': catalog(
        ['CoCA_fexp', 'Affordability', '93', 'FPN Datahub Archive'],
        ['CoCA_fexp', 'Affordability', '88', 'Food Prices for Nutrition'],
      ),
      '/v2/sources/88/concepts': concepts('88', 'Food Prices for Nutrition', [
        'Country',
        'Classification',
        'Series',
        'Time',
      ]),
      '/v2/sources/88/classification': listing('88', 'classification', [
        ['FPN 5.0', 'Food Prices for Nutrition 5.0'],
      ]),
      '/v2/sources/88/country': listing('88', 'country', [['USA', 'United States']]),
      '/v2/sources/88/time': listing('88', 'time', [['YR2021', '2021']]),
      '/v2/sources/93/concepts': concepts('93', 'FPN Datahub Archive', [
        'Country',
        'Classification',
        'Series',
        'Time',
      ]),
      '/v2/sources/93/classification': listing('93', 'classification', [
        ['FPN 1.0', 'Food Prices for Nutrition 1.0'],
        ['FPN 4.1', 'Food Prices for Nutrition 4.1'],
      ]),
      '/v2/sources/93/country': listing('93', 'country', [['USA', 'United States']]),
      '/v2/sources/93/time': listing('93', 'time', [['YR2021', '2021']]),
      '/v2/country': COUNTRY_INDEX,
      ...extra,
    });
    const fpn = (id: string, value: number): Obs => ({
      country: ['USA', 'United States'],
      time: 'YR2021',
      dim: ['Classification', id, id],
      value,
    });
    const fpnAsk = (dimensionValue: string) => ({
      indicatorId: 'CoCA_fexp',
      countries: ['USA'],
      dimensionValue,
      page: 1,
      perPage: 50,
    });

    it('routes to the live source by default, without discovering the archive', async () => {
      route(
        fpnRoutes({
          '/v2/sources/88/country/USA/series/CoCA_fexp/classification/FPN%205.0': data('88', [
            fpn('FPN 5.0', 0.06),
          ]),
        }),
      );
      const result = await service.getData(
        { indicatorId: 'CoCA_fexp', countries: ['USA'], page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(result.sourceScoped).toMatchObject({
        sourceId: '88',
        sourceName: 'Food Prices for Nutrition',
      });
      expect(requestedPaths().some((p) => p.startsWith('/v2/sources/93/'))).toBe(false);
    });

    it('routes a value only the archive lists to the archive', async () => {
      route(
        fpnRoutes({
          '/v2/sources/93/country/USA/series/CoCA_fexp/classification/FPN%204.1': data('93', [
            fpn('FPN 4.1', 0.07),
          ]),
        }),
      );
      const result = await service.getData(
        {
          indicatorId: 'CoCA_fexp',
          countries: ['USA'],
          dimensionValue: 'fpn 4.1',
          page: 1,
          perPage: 50,
        },
        createMockContext(),
      );
      expect(result.sourceScoped).toMatchObject({
        sourceId: '93',
        sourceName: 'FPN Datahub Archive',
        dimension: { selection: 'requested', id: 'FPN 4.1' },
      });
      expect(result.data[0]?.value).toBe(0.07);
    });

    it('routes a value that is an id in the archive to the archive, even when the live source labels a value with it', async () => {
      route(
        fpnRoutes({
          '/v2/sources/88/classification': listing('88', 'classification', [
            ['FPN 5.0', 'Food Prices for Nutrition 5.0'],
            ['LIVE', 'FPN 4.1'],
          ]),
          '/v2/sources/93/country/USA/series/CoCA_fexp/classification/FPN%204.1': data('93', [
            fpn('FPN 4.1', 0.07),
          ]),
        }),
      );
      const result = await service.getData(fpnAsk('FPN 4.1'), createMockContext());
      expect(result.sourceScoped).toMatchObject({
        sourceId: '93',
        dimension: { selection: 'requested', id: 'FPN 4.1' },
      });
    });

    it('lists both sources’ values when neither carries the requested one', async () => {
      route(fpnRoutes({}));
      const err = (await service
        .getData(
          {
            indicatorId: 'CoCA_fexp',
            countries: ['USA'],
            dimensionValue: 'FPN 9.9',
            page: 1,
            perPage: 50,
          },
          createMockContext(),
        )
        .catch((e: unknown) => e)) as McpError;
      expect(err.data?.reason).toBe('unknown_dimension_value');
      expect(err.message).toContain(
        'Valid values — Food Prices for Nutrition (source 88) Classification: FPN 5.0 "Food Prices for Nutrition 5.0"; FPN Datahub Archive (source 93) Classification: FPN 1.0 "Food Prices for Nutrition 1.0", FPN 4.1 "Food Prices for Nutrition 4.1".',
      );
      expect(err.data?.validValues).toEqual([
        {
          sourceId: '88',
          concept: 'Classification',
          ids: ['FPN 5.0'],
          values: [{ id: 'FPN 5.0', label: 'Food Prices for Nutrition 5.0' }],
        },
        {
          sourceId: '93',
          concept: 'Classification',
          ids: ['FPN 1.0', 'FPN 4.1'],
          values: [
            { id: 'FPN 1.0', label: 'Food Prices for Nutrition 1.0' },
            { id: 'FPN 4.1', label: 'Food Prices for Nutrition 4.1' },
          ],
        },
      ]);
      expect(err.literals).toEqual(['FPN 5.0', 'FPN 1.0', 'FPN 4.1']);
    });

    it('routes a label only the archive lists to the archive, with the requests its id makes', async () => {
      const archived = {
        '/v2/sources/93/country/USA/series/CoCA_fexp/classification/FPN%204.1': data('93', [
          fpn('FPN 4.1', 0.07),
        ]),
      };
      route(fpnRoutes(archived));
      const byLabel = await service.getData(
        fpnAsk('food prices for nutrition 4.1'),
        createMockContext(),
      );
      expect(byLabel.sourceScoped).toMatchObject({
        sourceId: '93',
        dimension: {
          selection: 'requested',
          id: 'FPN 4.1',
          label: 'Food Prices for Nutrition 4.1',
        },
      });
      expect(byLabel.data[0]?.value).toBe(0.07);
      const labelPaths = requestedPaths();

      fetchMock.mockClear();
      const { WorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      await new WorldBankApiService({} as never, createInMemoryStorage()).getData(
        fpnAsk('FPN 4.1'),
        createMockContext(),
      );
      expect(labelPaths).toEqual(requestedPaths());
    });

    it('routes a label both sources list to the first candidate, the live source', async () => {
      route(
        fpnRoutes({
          '/v2/sources/88/classification': listing('88', 'classification', [['FPN 5.0', 'Shared']]),
          '/v2/sources/93/classification': listing('93', 'classification', [
            ['FPN 1.0', 'Shared'],
            ['FPN 4.1', 'Shared'],
          ]),
          '/v2/sources/88/country/USA/series/CoCA_fexp/classification/FPN%205.0': data('88', [
            fpn('FPN 5.0', 0.06),
          ]),
        }),
      );
      const result = await service.getData(fpnAsk('shared'), createMockContext());
      expect(result.sourceScoped).toMatchObject({
        sourceId: '88',
        dimension: { selection: 'requested', id: 'FPN 5.0', label: 'Shared' },
      });
    });

    it('fails a label the deciding candidate lists twice, naming only its ids', async () => {
      route(
        fpnRoutes({
          '/v2/sources/88/classification': listing('88', 'classification', [
            ['FPN 5.0', 'Shared'],
            ['FPN 5.1', 'shared'],
          ]),
          '/v2/sources/93/classification': listing('93', 'classification', [['FPN 1.0', 'Shared']]),
        }),
      );
      const err = (await service
        .getData(fpnAsk('SHARED'), createMockContext())
        .catch((e: unknown) => e)) as McpError;
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'ambiguous_dimension_value',
          dimensionValue: 'SHARED',
          sourceId: '88',
          concept: 'Classification',
          ids: ['FPN 5.0', 'FPN 5.1'],
        },
      });
      expect(requestedPaths().some((p) => p.includes('/series/'))).toBe(false);
    });
  });

  // ─── dimension_value by label ─────────────────────────────────────────────

  describe('a dimension value named by its label', () => {
    const IDA = `World Bank-IDA${' '.repeat(25)}`;
    const zmb = (id: string, label: string, value: number): Obs => ({
      country: ['ZMB', 'Zambia'],
      time: 'YR2023',
      dim: ['Counterpart-Area', id, label],
      value,
    });
    const series = '/v2/sources/6/country/ZMB/series/DT.DOD.DPPG.CD/time/YR2023/counterpart-area';
    const idsRoutes = () => ({
      '/v2/source/6': [
        { page: 1, pages: 1, total: 1 },
        [{ id: '6', name: 'International Debt Statistics' }],
      ],
      '/v2/source/6/indicator/DT.DOD.DPPG.CD': catalog([
        'DT.DOD.DPPG.CD',
        'PPG, total (DOD, current US$)',
        '6',
        'International Debt Statistics',
      ]),
      '/v2/sources/6/concepts': concepts('6', 'International Debt Statistics', [
        'Country',
        'Counterpart-Area',
        'Series',
        'Time',
      ]),
      '/v2/sources/6/counterpart-area': listing('6', 'counterpart-area', [
        ['005', 'Germany, Fed. Rep. of'],
        ['730', 'China'],
        ['905', IDA],
        ['WLD', 'World'],
      ]),
      '/v2/sources/6/country': listing('6', 'country', [['ZMB', 'Zambia']]),
      '/v2/sources/6/time': listing('6', 'time', [
        ['YR2022', '2022'],
        ['YR2023', '2023'],
      ]),
      '/v2/country': COUNTRY_INDEX,
      [`${series}/730`]: data('6', [zmb('730', 'China', 5386396180.7)]),
      [`${series}/905`]: data('6', [zmb('905', IDA, 1)]),
    });
    const ask = (dimensionValue: string) => ({
      sourceId: '6',
      indicatorId: 'DT.DOD.DPPG.CD',
      countries: ['ZMB'],
      dateRange: '2023',
      dimensionValue,
      page: 1,
      perPage: 50,
    });

    it.each(['China', 'cHINA'])(
      'serves %j as the value its label names, with the rows and requests its id gets',
      async (label) => {
        route(idsRoutes());
        const byLabel = await service.getData(ask(label), createMockContext());
        const labelPaths = requestedPaths();

        fetchMock.mockClear();
        const { WorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
        const byId = await new WorldBankApiService({} as never, createInMemoryStorage()).getData(
          ask('730'),
          createMockContext(),
        );

        expect(byLabel.sourceScoped?.dimension).toEqual({
          concept: 'Counterpart-Area',
          selection: 'requested',
          id: '730',
          label: 'China',
        });
        expect(byLabel.data).toEqual(byId.data);
        expect(byLabel.data).toEqual([
          expect.objectContaining({ countryCode: 'ZMB', date: '2023', value: 5386396180.7 }),
        ]);
        expect(labelPaths).toEqual(requestedPaths());
      },
    );

    it.each(['905', 'World Bank-IDA', ' world  bank-ida'])(
      'reports the label upstream pads with non-breaking spaces trimmed, on the pinned value and every row, for %j',
      async (value) => {
        route(idsRoutes());
        const result = await service.getData(ask(value), createMockContext());
        expect(result.sourceScoped?.dimension).toMatchObject({
          id: '905',
          label: 'World Bank-IDA',
        });
        expect(result.data.map((row) => row.dimension)).toEqual([
          { id: '905', label: 'World Bank-IDA' },
        ]);
      },
    );

    it('pairs every id with its quoted label in the message, as validValues.values carries them', async () => {
      route(idsRoutes());
      const err = (await service
        .getData(ask('PRC'), createMockContext())
        .catch((e: unknown) => e)) as McpError;
      expect(err.data?.reason).toBe('unknown_dimension_value');
      const [entry] = (
        err.data as { validValues: Array<{ ids: string[]; values: DimensionValue[] }> }
      ).validValues;
      expect(entry?.ids).toEqual(['005', '730', '905', 'WLD']);
      expect(entry?.values).toEqual([
        { id: '005', label: 'Germany, Fed. Rep. of' },
        { id: '730', label: 'China' },
        { id: '905', label: 'World Bank-IDA' },
        { id: 'WLD', label: 'World' },
      ]);
      const listed = err.message.split('Counterpart-Area: ')[1]?.replace(/\.$/, '') ?? '';
      const pairs = [...listed.matchAll(/(.+?) "([^"]*)"(?:, |$)/g)].map(([, id, label]) => ({
        id,
        label,
      }));
      expect(pairs).toEqual(entry?.values);
      expect(err.literals).toEqual(entry?.ids);
      expect(requestedPaths().some((p) => p.includes('/series/'))).toBe(false);
    });

    it('validates the next call against the listing it read, whatever was done to the error it threw', async () => {
      route(idsRoutes());
      const err = (await service
        .getData(ask('PRC'), createMockContext())
        .catch((e: unknown) => e)) as McpError;
      const [entry] = (err.data as { validValues: Array<{ values: DimensionValue[] }> })
        .validValues;
      for (const value of entry?.values ?? []) value.label = 'edited';
      entry?.values.splice(0);

      const result = await service.getData(ask('China'), createMockContext());
      expect(result.sourceScoped?.dimension).toMatchObject({ id: '730', label: 'China' });
    });
  });

  it('rejects a label several releases share as ambiguous_dimension_value, naming each, before any data request', async () => {
    route(
      archiveRoutes({
        '/v2/sources/57/version': listing('57', 'version', [
          ['199309', '1994 Sep'],
          ['199409', '1994 Sep'],
          ['202503', '2025 Mar'],
        ]),
      }),
    );
    const err = (await service
      .getData(
        {
          indicatorId: 'SM.POP.REFG.OR',
          countries: ['SDN'],
          dimensionValue: '1994 Sep',
          page: 1,
          perPage: 50,
        },
        createMockContext(),
      )
      .catch((e: unknown) => e)) as McpError;
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'ambiguous_dimension_value',
        indicatorId: 'SM.POP.REFG.OR',
        dimensionValue: '1994 Sep',
        sourceId: '57',
        concept: 'Version',
        ids: ['199309', '199409'],
      },
    });
    expect(err.message).toBe(
      'dimension_value "1994 Sep" is the label of more than one value "SM.POP.REFG.OR" can be queried at — WDI Database Archives (source 57) Version: 199309 "1994 Sep", 199409 "1994 Sep".',
    );
    expect(err.literals).toEqual(['199309', '199409']);
    expect(requestedPaths()).toEqual([
      '/v2/country/SDN/indicator/SM.POP.REFG.OR',
      '/v2/indicator/SM.POP.REFG.OR',
      '/v2/sources/57/concepts',
      '/v2/sources/57/version',
    ]);
  });

  // ─── Countries ────────────────────────────────────────────────────────────

  /**
   * The standard endpoint validates country codes before servability, so a code
   * reaching this path has passed it; the source-scoped listings are checked
   * anyway, since upstream silently drops an unknown member of a `;` list.
   */
  it('reports a code no listing knows as country_not_found, before any data request', async () => {
    route({ ...archiveRoutes({}), '/v2/country/SDN%3BZZZ/indicator/SM.POP.REFG.OR': NOT_SERVED });
    await expect(
      service.getData(
        { indicatorId: 'SM.POP.REFG.OR', countries: ['SDN', 'ZZZ'], page: 1, perPage: 50 },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'country_not_found', countryCodes: 'ZZZ' },
    });
    expect(requestedPaths().some((p) => p.includes('/series/'))).toBe(false);
  });

  it('leaves out a valid code the source does not cover and reports it', async () => {
    route({
      ...archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR/version/202503': data('57', [
          sdn('YR2015', '202503', 1),
        ]),
      }),
      '/v2/country/SDN%3BCHL/indicator/SM.POP.REFG.OR': NOT_SERVED,
    });
    const result = await service.getData(
      {
        indicatorId: 'SM.POP.REFG.OR',
        countries: ['SDN', 'CHL'],
        dimensionValue: '202503',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result.uncoveredCountries).toEqual(['CHL']);
    expect(result.total).toBe(1);
  });

  it('makes no data request when the source covers none of the codes', async () => {
    route({ ...archiveRoutes({}), '/v2/country/CHL/indicator/SM.POP.REFG.OR': NOT_SERVED });
    const result = await service.getData(
      { indicatorId: 'SM.POP.REFG.OR', countries: ['CHL'], page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result).toMatchObject({ data: [], total: 0, uncoveredCountries: ['CHL'] });
    expect(result.sourceScoped?.dimension).toMatchObject({ selection: 'newest', id: '202601' });
    expect(requestedPaths().some((p) => p.includes('/series/'))).toBe(false);
  });

  it('sends "all" as the country segment', async () => {
    route({
      ...archiveRoutes({
        '/v2/sources/57/country/all/series/SM.POP.REFG.OR/time/YR2015/version/202503': data('57', [
          sdn('YR2015', '202503', 1),
        ]),
      }),
      '/v2/country/all/indicator/SM.POP.REFG.OR': NOT_SERVED,
    });
    const result = await service.getData(
      {
        indicatorId: 'SM.POP.REFG.OR',
        countries: ['all'],
        dateRange: '2015',
        dimensionValue: '202503',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result.total).toBe(1);
  });

  // ─── Periods, pagination, empty results ───────────────────────────────────

  it('sends no time segment for a window covering every period, and no request for one covering none', async () => {
    route(
      archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR/version/202503': data('57', [
          sdn('YR2015', '202503', 1),
        ]),
      }),
    );
    const ctx = createMockContext();
    await service.getData(
      {
        indicatorId: 'SM.POP.REFG.OR',
        countries: ['SDN'],
        dateRange: '2010:2020',
        dimensionValue: '202503',
        page: 1,
        perPage: 50,
      },
      ctx,
    );
    const before = fetchMock.mock.calls.length;
    const none = await service.getData(
      {
        indicatorId: 'SM.POP.REFG.OR',
        countries: ['SDN'],
        dateRange: '1850:1900',
        dimensionValue: '202503',
        page: 1,
        perPage: 50,
      },
      ctx,
    );
    expect(none).toMatchObject({ data: [], total: 0, pages: 1, dateFilterDropped: false });
    // Second call: the standard rejection and the catalog lookup only — discovery is cached.
    expect(requestedPaths().slice(before)).toEqual([
      '/v2/country/SDN/indicator/SM.POP.REFG.OR',
      '/v2/indicator/SM.POP.REFG.OR',
    ]);
  });

  it('keeps total and pages invariant across pages, and reports a page past the end with the same totals', async () => {
    const rows = ['YR2014', 'YR2015', 'YR2016'].map((t) => sdn(t, '202503', 1));
    route(
      archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR/version/202503': data('57', rows),
      }),
    );
    const ctx = createMockContext();
    const call = (page: number) =>
      service.getData(
        {
          indicatorId: 'SM.POP.REFG.OR',
          countries: ['SDN'],
          dimensionValue: '202503',
          page,
          perPage: 2,
        },
        ctx,
      );
    const [first, second, past] = [await call(1), await call(2), await call(9)];
    expect(first).toMatchObject({ total: 3, pages: 2, page: 1 });
    expect(first.data.map((d) => d.date)).toEqual(['2016', '2015']);
    expect(second).toMatchObject({ total: 3, pages: 2, page: 2 });
    expect(second.data.map((d) => d.date)).toEqual(['2014']);
    expect(past).toMatchObject({ total: 3, pages: 2, page: 9, data: [] });
  });

  it('pages a scope above the former cap at 201 rows, contiguously', async () => {
    const years = Array.from({ length: 450 }, (_, i) => 2025 - i);
    route(
      archiveRoutes({
        '/v2/sources/57/time': listing(
          '57',
          'time',
          years.map((year): [string, string] => [`YR${year}`, String(year)]),
        ),
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR/version/202503': data(
          '57',
          years.map((year) => sdn(`YR${year}`, '202503', year)),
        ),
      }),
    );
    const ctx = createMockContext();
    const call = (page: number) =>
      service.getData(
        {
          indicatorId: 'SM.POP.REFG.OR',
          countries: ['SDN'],
          dimensionValue: '202503',
          page,
          perPage: 201,
        },
        ctx,
      );
    const pages = [await call(1), await call(2), await call(3), await call(4)];

    expect(pages.map((p) => p.data.length)).toEqual([201, 201, 48, 0]);
    expect(pages.map((p) => [p.perPage, p.pages, p.total])).toEqual(
      Array.from({ length: 4 }, () => [201, 3, 450]),
    );
    expect(pages.flatMap((p) => p.data.map((d) => d.value))).toEqual(years);
  });

  it('reads every upstream page of a large scope', async () => {
    route(
      archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR/version/202503?page=1': data(
          '57',
          [sdn('YR2016', '202503', 1)],
          { page: 1, pages: 2 },
        ),
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR/version/202503?page=2': data(
          '57',
          [sdn('YR2015', '202503', 2)],
          { page: 2, pages: 2 },
        ),
      }),
    );
    const result = await service.getData(
      {
        indicatorId: 'SM.POP.REFG.OR',
        countries: ['SDN'],
        dimensionValue: '202503',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result.data.map((d) => d.value)).toEqual([1, 2]);
  });

  it('reads the id-160 XML envelope on a validated request as an empty result', async () => {
    route(
      archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR/version/202503': DATA_NOT_FOUND_XML,
      }),
    );
    const result = await service.getData(
      {
        indicatorId: 'SM.POP.REFG.OR',
        countries: ['SDN'],
        dimensionValue: '202503',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result).toMatchObject({ data: [], total: 0, sourceScoped: { sourceId: '57' } });
  });

  it('refuses a scope past the row limit as source_scope_too_large before any data request', async () => {
    const countries = listing(
      '57',
      'country',
      Array.from({ length: 300 }, (_, i): [string, string] => [
        `C${String(i).padStart(2, '0')}`,
        `Country ${i}`,
      ]),
    );
    const times = listing(
      '57',
      'time',
      Array.from({ length: 67 }, (_, i): [string, string] => [`YR${1960 + i}`, `${1960 + i}`]),
    );
    route({
      ...archiveRoutes({ '/v2/sources/57/country': countries, '/v2/sources/57/time': times }),
      '/v2/country/all/indicator/SM.POP.REFG.OR': NOT_SERVED,
    });
    const err = (await service
      .getData(
        { indicatorId: 'SM.POP.REFG.OR', countries: ['all'], mrv: 1, page: 1, perPage: 50 },
        createMockContext(),
      )
      .catch((e: unknown) => e)) as McpError;
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'source_scope_too_large', sourceId: '57', estimatedRows: 300 * 67 * 3 },
    });
    expect(err.message).toContain('300 countries × 67 periods × 3 Version values');
    expect(requestedPaths().some((p) => p.includes('/series/'))).toBe(false);
  });

  // ─── What still cannot be served ──────────────────────────────────────────

  it.each([
    [
      'the catalog no longer lists the ID',
      [{ message: [{ id: '120', key: 'Invalid value', value: 'x' }] }],
    ],
    ['the catalog lookup answers HTTP 404', httpError(404, JsonRpcErrorCode.NotFound)],
  ])('keeps indicator_not_queryable when %s', async (_label, catalogBody) => {
    route({
      '/v2/country/SDN/indicator/SM.POP.REFG.OR': NOT_SERVED,
      '/v2/indicator/SM.POP.REFG.OR': catalogBody,
    });
    const err = (await service
      .getData(
        { indicatorId: 'SM.POP.REFG.OR', countries: ['SDN'], page: 1, perPage: 50 },
        createMockContext(),
      )
      .catch((e: unknown) => e)) as McpError;
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'indicator_not_queryable' },
    });
    expect(err.message).toContain('no catalog source could be resolved');
    expect(err.message).not.toContain('SDN');
  });

  it.each([
    ['an HTML error page', '<!DOCTYPE html><html><body>503</body></html>'],
    ['HTTP 500', httpError(500, JsonRpcErrorCode.ServiceUnavailable)],
  ])(
    'reports a catalog lookup that fails with %s as unavailable, not as unqueryable',
    async (_label, catalogBody) => {
      route({
        '/v2/country/SDN/indicator/SM.POP.REFG.OR': NOT_SERVED,
        '/v2/indicator/SM.POP.REFG.OR': catalogBody,
      });
      const err = (await service
        .getData(
          { indicatorId: 'SM.POP.REFG.OR', countries: ['SDN'], page: 1, perPage: 50 },
          createMockContext(),
        )
        .catch((e: unknown) => e)) as McpError;
      expect(err).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
      expect(err.data?.reason).not.toBe('indicator_not_queryable');
      expect(requestedPaths()).toEqual([
        '/v2/country/SDN/indicator/SM.POP.REFG.OR',
        '/v2/indicator/SM.POP.REFG.OR',
      ]);
    },
  );

  it('keeps indicator_not_queryable, naming the source, when its layout cannot be addressed', async () => {
    route({
      '/v2/country/SDN/indicator/X.SUB': NOT_SERVED,
      '/v2/indicator/X.SUB': catalog(['X.SUB', 'Subnational', '45', 'Subnational Poverty']),
      '/v2/sources/45/concepts': concepts('45', 'Subnational Poverty', [
        'Provinces',
        'Series',
        'Time',
      ]),
    });
    const err = (await service
      .getData(
        { indicatorId: 'X.SUB', countries: ['SDN'], page: 1, perPage: 50 },
        createMockContext(),
      )
      .catch((e: unknown) => e)) as McpError;
    expect(err).toMatchObject({
      data: { reason: 'indicator_not_queryable', sourceNames: ['Subnational Poverty'] },
    });
    expect(err.message).toContain('catalogued under Subnational Poverty, but neither');
  });

  // ─── Caching and the standard path ────────────────────────────────────────

  it('caches source discovery across calls and refetches it when the TTL is 0', async () => {
    const observations = data('57', [sdn('YR2015', '202503', 1)]);
    route(
      archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR/version/202503': observations,
      }),
    );
    const input = {
      indicatorId: 'SM.POP.REFG.OR',
      countries: ['SDN'],
      dimensionValue: '202503',
      page: 1,
      perPage: 50,
    };
    await service.getData(input, createMockContext());
    const before = fetchMock.mock.calls.length;
    await service.getData(input, createMockContext());
    expect(requestedPaths().slice(before)).toEqual([
      '/v2/country/SDN/indicator/SM.POP.REFG.OR',
      '/v2/indicator/SM.POP.REFG.OR',
      '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR/version/202503',
    ]);

    const { getServerConfig } = await import('@/config/server-config.js');
    vi.mocked(getServerConfig).mockReturnValue({
      apiBaseUrl: 'https://api.worldbank.org/v2',
      catalogCacheTtlMs: 0,
    } as never);
    const { WorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const uncached = new WorldBankApiService({} as never, createInMemoryStorage());
    await uncached.getData(input, createMockContext());
    const afterFirst = fetchMock.mock.calls.length;
    await uncached.getData(input, createMockContext());
    expect(
      requestedPaths()
        .slice(afterFirst)
        .filter((p) => p === '/v2/sources/57/concepts'),
    ).toHaveLength(1);
  });

  it('adds no request to an indicator the standard endpoint serves', async () => {
    route({
      '/v2/country/US/indicator/NY.GDP.PCAP.CD': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [
          {
            indicator: { id: 'NY.GDP.PCAP.CD', value: 'GDP' },
            country: { id: 'US', value: 'United States' },
            countryiso3code: 'USA',
            date: '2024',
            value: 1,
          },
        ],
      ],
      '/v2/country': COUNTRY_INDEX,
    });
    const result = await service.getData(
      { indicatorId: 'NY.GDP.PCAP.CD', countries: ['US'], page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.sourceScoped).toBeUndefined();
    expect(result.data[0]).not.toHaveProperty('dimension');
    expect(requestedPaths()).toEqual(['/v2/country/US/indicator/NY.GDP.PCAP.CD', '/v2/country']);
  });

  it('keeps overlap when frequency is omitted and enforces explicit frequency on same-form and finer dateRange with zero data requests when lacking', async () => {
    const qObs = (time: string, value: number): Obs => ({
      country: ['CHL', 'Chile'],
      time,
      value,
    });
    route({
      '/v2/source/20': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [{ id: '20', name: 'QPSD' }],
      ],
      '/v2/source/20/indicator/DP.DOD.DECD.CR.BC.CD': catalog([
        'DP.DOD.DECD.CR.BC.CD',
        'Quarterly debt',
        '20',
        'QPSD',
      ]),
      '/v2/sources/20/concepts': concepts('20', 'QPSD', ['Country', 'Series', 'Time']),
      '/v2/sources/20/country': listing('20', 'country', [['CHL', 'Chile']]),
      '/v2/sources/20/time': listing('20', 'time', [
        ['YR2020Q1', '2020Q1'],
        ['YR2020Q2', '2020Q2'],
        ['YR2020Q3', '2020Q3'],
        ['YR2020Q4', '2020Q4'],
      ]),
      '/v2/country': COUNTRY_INDEX,
      '/v2/sources/20/country/CHL/series/DP.DOD.DECD.CR.BC.CD': data('20', [
        qObs('YR2020Q1', 1),
        qObs('YR2020Q2', 2),
        qObs('YR2020Q3', 3),
        qObs('YR2020Q4', 4),
      ]),
    });

    const noFrequencyOverlap = await service.getData(
      {
        sourceId: '20',
        indicatorId: 'DP.DOD.DECD.CR.BC.CD',
        countries: ['CHL'],
        dateRange: '2020',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(noFrequencyOverlap.data.map((d) => d.date)).toEqual([
      '2020Q4',
      '2020Q3',
      '2020Q2',
      '2020Q1',
    ]);

    const matchingQuarter = await service.getData(
      {
        sourceId: '20',
        indicatorId: 'DP.DOD.DECD.CR.BC.CD',
        countries: ['CHL'],
        dateRange: '2020Q1:2020Q4',
        frequency: 'quarter',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(matchingQuarter.data.map((d) => d.date)).toEqual([
      '2020Q4',
      '2020Q3',
      '2020Q2',
      '2020Q1',
    ]);

    const beforeSameForm = requestedPaths().length;
    const sameFormSingleton = await service.getData(
      {
        sourceId: '20',
        indicatorId: 'DP.DOD.DECD.CR.BC.CD',
        countries: ['CHL'],
        dateRange: '2020',
        frequency: 'year',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(sameFormSingleton).toMatchObject({ data: [], total: 0, periodForms: ['quarter'] });
    expect(
      requestedPaths()
        .slice(beforeSameForm)
        .filter((p) => p.includes('/series/')),
    ).toEqual([]);

    const beforeSameFormRange = requestedPaths().length;
    const sameFormRange = await service.getData(
      {
        sourceId: '20',
        indicatorId: 'DP.DOD.DECD.CR.BC.CD',
        countries: ['CHL'],
        dateRange: '2020:2021',
        frequency: 'year',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(sameFormRange).toMatchObject({ data: [], total: 0, periodForms: ['quarter'] });
    expect(
      requestedPaths()
        .slice(beforeSameFormRange)
        .filter((p) => p.includes('/series/')),
    ).toEqual([]);

    const beforeFiner = requestedPaths().length;
    const stricter = await service.getData(
      {
        sourceId: '20',
        indicatorId: 'DP.DOD.DECD.CR.BC.CD',
        countries: ['CHL'],
        dateRange: '2020',
        frequency: 'month',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(stricter).toMatchObject({ data: [], total: 0, periodForms: ['quarter'] });
    expect(
      requestedPaths()
        .slice(beforeFiner)
        .filter((p) => p.includes('/series/')),
    ).toEqual([]);
  });

  it('classifies source-defined aggregates on source-scoped reads across sources 15, 27, and 57 while keeping controls false', async () => {
    const row = (id: string, name: string, value: number): Obs => ({
      country: [id, name],
      time: 'YR2015',
      value,
    });
    route({
      '/v2/source/57': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [{ id: '57', name: 'WDI Database Archives' }],
      ],
      '/v2/source/57/indicator/SP.POP.TOTL': catalog([
        'SP.POP.TOTL',
        'Population, total',
        '57',
        'WDI Database Archives',
      ]),
      '/v2/sources/57/concepts': concepts('57', 'WDI Database Archives', [
        'Country',
        'Series',
        'Time',
      ]),
      '/v2/sources/57/country': listing('57', 'country', [
        ['FCS', 'Fragile situations'],
        ['OEC', 'High income: OECD'],
        ['DEV', 'Developing economies'],
        ['WLT', 'World (WBG members)'],
        ['EMD', 'Emerging markets'],
        ['TWN', 'Taiwan, China'],
        ['ANT', 'Netherlands Antilles'],
        ['IND_DEL', 'Delhi'],
        ['USA', 'United States'],
      ]),
      '/v2/sources/57/time': listing('57', 'time', [['YR2015', '2015']]),
      '/v2/country': COUNTRY_INDEX,
      '/v2/sources/57/country/FCS%3BOEC%3BDEV%3BWLT%3BEMD%3BTWN%3BANT%3BIND_DEL%3BUSA/series/SP.POP.TOTL':
        data('57', [
          row('FCS', 'Fragile situations', 1),
          row('OEC', 'High income: OECD', 2),
          row('DEV', 'Developing economies', 3),
          row('WLT', 'World (WBG members)', 4),
          row('EMD', 'Emerging markets', 5),
          row('TWN', 'Taiwan, China', 6),
          row('ANT', 'Netherlands Antilles', 7),
          row('IND_DEL', 'Delhi', 8),
          row('USA', 'United States', 9),
        ]),
    });

    const result = await service.getData(
      {
        sourceId: '57',
        indicatorId: 'SP.POP.TOTL',
        countries: ['FCS', 'OEC', 'DEV', 'WLT', 'EMD', 'TWN', 'ANT', 'IND_DEL', 'USA'],
        dateRange: '2015',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result.data.map((d) => [d.countryCode, d.isAggregate])).toEqual([
      ['IND_DEL', false],
      ['DEV', true],
      ['EMD', true],
      ['FCS', true],
      ['OEC', true],
      ['ANT', false],
      ['TWN', false],
      ['US', false],
      ['WLT', true],
    ]);
  });

  it('discloses omitted obsStatus on all source-scoped reads, omit source_id on explicit reads, and archived only for archive sources', async () => {
    const gepObs = (id: string, name: string, time: string, value: number): Obs => ({
      country: [id, name],
      time,
      value,
    });
    route({
      '/v2/source/27': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [{ id: '27', name: 'Global Economic Prospects' }],
      ],
      '/v2/source/27/indicator/NYGDPMKTPKDZ': catalog([
        'NYGDPMKTPKDZ',
        'GDP growth, constant',
        '27',
        'Global Economic Prospects',
      ]),
      '/v2/sources/27/concepts': concepts('27', 'Global Economic Prospects', [
        'Country',
        'Series',
        'Time',
      ]),
      '/v2/sources/27/country': listing('27', 'country', [
        ['USA', 'United States'],
        ['WLT', 'World (WBG members)'],
      ]),
      '/v2/sources/27/time': listing('27', 'time', [
        ['2025', '2025'],
        ['2027', '2027'],
      ]),
      '/v2/country': COUNTRY_INDEX,
      '/v2/sources/27/country/USA%3BWLT/series/NYGDPMKTPKDZ': data('27', [
        gepObs('USA', 'United States', '2027', 2.1),
        gepObs('WLT', 'World (WBG members)', '2027', 2.8),
      ]),
    });

    const explicitLive = await service.getData(
      {
        sourceId: '27',
        indicatorId: 'NYGDPMKTPKDZ',
        countries: ['USA', 'WLT'],
        dateRange: '2025:2027',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(explicitLive.sourceScoped?.note).toMatch(/no observation status/i);
    expect(explicitLive.sourceScoped?.note).toMatch(/forecasts are unmarked/i);
    expect(explicitLive.sourceScoped?.note).toMatch(/omit source_id/i);
    expect(explicitLive.sourceScoped?.note).toContain('"F"');
    expect(explicitLive.sourceScoped?.note).not.toContain('archived or superseded');

    // Archived source (57): includes both archived/superseded and no-obsStatus clauses.
    route(
      archiveRoutes({
        '/v2/sources/57/country/SDN/series/SM.POP.REFG.OR': data('57', [
          sdn('YR2015', '202503', 10),
        ]),
      }),
    );
    const fallbackArchived = await service.getData(
      { indicatorId: 'SM.POP.REFG.OR', countries: ['SDN'], page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(fallbackArchived.sourceScoped?.note).toContain('archived or superseded');
    expect(fallbackArchived.sourceScoped?.note).toMatch(/no observation status/i);
    expect(fallbackArchived.sourceScoped?.note).not.toMatch(/omit source_id/i);

    // Non-archived fallback (source 81 DSSI): includes no-obsStatus, omits archived/superseded and omit-source_id.
    route({
      '/v2/country/SD/indicator/DT.TEST': NOT_SERVED,
      '/v2/indicator/DT.TEST': catalog([
        'DT.TEST',
        'Debt test',
        '81',
        'International Debt Statistics: DSSI',
      ]),
      '/v2/sources/81/concepts': concepts('81', 'International Debt Statistics: DSSI', [
        'Country',
        'Series',
        'Time',
      ]),
      '/v2/sources/81/country': listing('81', 'country', [['SDN', 'Sudan']]),
      '/v2/sources/81/time': listing('81', 'time', [['YR2020', '2020']]),
      '/v2/country': COUNTRY_INDEX,
      '/v2/sources/81/country/SDN/series/DT.TEST': data('81', [
        { country: ['SDN', 'Sudan'], time: 'YR2020', value: 5 },
      ]),
    });
    const fallbackLive = await service.getData(
      { indicatorId: 'DT.TEST', countries: ['SD'], page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(fallbackLive.sourceScoped?.note).toMatch(/no observation status/i);
    expect(fallbackLive.sourceScoped?.note).not.toContain('archived or superseded');
    expect(fallbackLive.sourceScoped?.note).not.toMatch(/omit source_id/i);
  });

  // ─── Explicit source_id uncovered globally-valid codes (#111) ────────────

  it('drops and names globally valid codes absent from an explicit source_id, serving covered ones', async () => {
    route({
      '/v2/source/63': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [{ id: '63', name: 'Human Capital Index' }],
      ],
      '/v2/source/63/indicator/HD.HCI.OVRL': catalog([
        'HD.HCI.OVRL',
        'Human Capital Index (HCI) (scale 0-1)',
        '63',
        'Human Capital Index',
      ]),
      '/v2/sources/63/concepts': concepts('63', 'Human Capital Index', [
        'Country',
        'Series',
        'Time',
      ]),
      '/v2/sources/63/country': listing('63', 'country', [
        ['USA', 'United States'],
        ['IND', 'India'],
      ]),
      '/v2/sources/63/time': listing('63', 'time', [['YR2020', '2020']]),
      '/v2/country': [
        { page: 1, pages: 1, per_page: '10000', total: 3 },
        [
          {
            id: 'USA',
            iso2Code: 'US',
            name: 'United States',
            region: { id: 'NAC', value: 'North America' },
            incomeLevel: { id: 'HIC', value: 'High income' },
          },
          {
            id: 'IND',
            iso2Code: 'IN',
            name: 'India',
            region: { id: 'SAS', value: 'South Asia' },
            incomeLevel: { id: 'LMC', value: 'Lower middle income' },
          },
          {
            id: 'WLD',
            iso2Code: '1W',
            name: 'World',
            region: { id: 'NA', value: 'Aggregates' },
            incomeLevel: { id: 'NA', value: 'Aggregates' },
          },
        ],
      ],
      '/v2/sources/63/country/USA/series/HD.HCI.OVRL': data('63', [
        { country: ['USA', 'United States'], time: 'YR2020', value: 0.7018 },
      ]),
    });

    const partial = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL',
        countries: ['USA', 'WLD'],
        dateRange: '2020',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(partial.data).toHaveLength(1);
    expect(partial.data[0]?.countryIso3).toBe('USA');
    expect(partial.uncoveredCountries).toEqual(['WLD']);
    expect(partial.missingCountries).toBeUndefined();

    // All-uncovered on explicit source_id: empty + notice with 0 data reads.
    fetchMock.mockClear();
    const allUncovered = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL',
        countries: ['WLD'],
        dateRange: '2020',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(allUncovered).toMatchObject({
      data: [],
      total: 0,
      uncoveredCountries: ['WLD'],
    });
    expect(allUncovered.missingCountries).toBeUndefined();
    expect(requestedPaths().some((p) => p.includes('/series/'))).toBe(false);

    // Unknown code still throws country_not_found.
    await expect(
      service.getData(
        {
          sourceId: '63',
          indicatorId: 'HD.HCI.OVRL',
          countries: ['USA', 'ZZZ'],
          dateRange: '2020',
          page: 1,
          perPage: 50,
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'country_not_found', countryCodes: 'ZZZ' },
    });
  });

  it('names covered codes that return no rows on source_id date_range without double-naming uncovered ones', async () => {
    route({
      '/v2/source/63': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [{ id: '63', name: 'Human Capital Index' }],
      ],
      '/v2/source/63/indicator/HD.HCI.OVRL': catalog([
        'HD.HCI.OVRL',
        'Human Capital Index (HCI) (scale 0-1)',
        '63',
        'Human Capital Index',
      ]),
      '/v2/sources/63/concepts': concepts('63', 'Human Capital Index', [
        'Country',
        'Series',
        'Time',
      ]),
      '/v2/sources/63/country': listing('63', 'country', [
        ['USA', 'United States'],
        ['IND', 'India'],
      ]),
      '/v2/sources/63/time': listing('63', 'time', [['YR2020', '2020']]),
      '/v2/country': [
        { page: 1, pages: 1, per_page: '10000', total: 3 },
        [
          {
            id: 'USA',
            iso2Code: 'US',
            name: 'United States',
            region: { id: 'NAC', value: 'North America' },
            incomeLevel: { id: 'HIC', value: 'High income' },
          },
          {
            id: 'IND',
            iso2Code: 'IN',
            name: 'India',
            region: { id: 'SAS', value: 'South Asia' },
            incomeLevel: { id: 'LMC', value: 'Lower middle income' },
          },
          {
            id: 'WLD',
            iso2Code: '1W',
            name: 'World',
            region: { id: 'NA', value: 'Aggregates' },
            incomeLevel: { id: 'NA', value: 'Aggregates' },
          },
        ],
      ],
      '/v2/sources/63/country/USA%3BIND/series/HD.HCI.OVRL': data('63', [
        { country: ['USA', 'United States'], time: 'YR2020', value: 0.7018 },
      ]),
    });

    const result = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL',
        countries: ['USA', 'in', 'WLD'],
        dateRange: '2020',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result.uncoveredCountries).toEqual(['WLD']);
    expect(result.missingCountries).toEqual(['in']);
  });

  // ─── Canonical missing/uncovered-economy deduplication (#124) ─────────────

  it('preserves distinct opaque 4+ char source-only codes and distinct uncovered economies', async () => {
    route({
      '/v2/source/63': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [{ id: '63', name: 'Human Capital Index' }],
      ],
      '/v2/source/63/indicator/HD.HCI.OVRL': catalog([
        'HD.HCI.OVRL',
        'Human Capital Index (HCI) (scale 0-1)',
        '63',
        'Human Capital Index',
      ]),
      '/v2/sources/63/concepts': concepts('63', 'Human Capital Index', [
        'Country',
        'Series',
        'Time',
      ]),
      '/v2/sources/63/country': listing('63', 'country', [
        ['BCEAO', 'West African Monetary Union'],
        ['BEAC', 'Central African Monetary Union'],
        ['USA', 'United States'],
      ]),
      '/v2/sources/63/time': listing('63', 'time', [['YR2020', '2020']]),
      '/v2/country': [
        { page: 1, pages: 1, per_page: '10000', total: 3 },
        [
          {
            id: 'USA',
            iso2Code: 'US',
            name: 'United States',
            region: { id: 'NAC', value: 'North America' },
            incomeLevel: { id: 'HIC', value: 'High income' },
          },
          {
            id: 'WLD',
            iso2Code: '1W',
            name: 'World',
            region: { id: 'NA', value: 'Aggregates' },
            incomeLevel: { id: 'NA', value: 'Aggregates' },
          },
          {
            id: 'HIC',
            iso2Code: 'XD',
            name: 'High income',
            region: { id: 'NA', value: 'Aggregates' },
            incomeLevel: { id: 'NA', value: 'Aggregates' },
          },
        ],
      ],
      '/v2/sources/63/country/BCEAO%3BBEAC/series/HD.HCI.OVRL': data('63', []),
    });

    const result = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL',
        countries: ['BCEAO', 'BEAC', 'WLD', 'HIC'],
        dateRange: '2020',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result.uncoveredCountries).toEqual(['WLD', 'HIC']);
    expect(result.missingCountries).toEqual(['BCEAO', 'BEAC']);
  });

  it('deduplicates uncoveredCountries, missingCountries, missingLatestCodes, and multi-indicator missingByIndicator by canonical economy', async () => {
    const countryListing = [
      { page: 1, pages: 1, per_page: '10000', total: 4 },
      [
        {
          id: 'USA',
          iso2Code: 'US',
          name: 'United States',
          region: { id: 'NAC', value: 'North America' },
          incomeLevel: { id: 'HIC', value: 'High income' },
        },
        {
          id: 'IND',
          iso2Code: 'IN',
          name: 'India',
          region: { id: 'SAS', value: 'South Asia' },
          incomeLevel: { id: 'LMC', value: 'Lower middle income' },
        },
        {
          id: 'WLD',
          iso2Code: '1W',
          name: 'World',
          region: { id: 'NA', value: 'Aggregates' },
          incomeLevel: { id: 'NA', value: 'Aggregates' },
        },
        {
          id: 'HIC',
          iso2Code: 'XD',
          name: 'High income',
          region: { id: 'NA', value: 'Aggregates' },
          incomeLevel: { id: 'NA', value: 'Aggregates' },
        },
      ],
    ];

    route({
      '/v2/source/63': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [{ id: '63', name: 'Human Capital Index' }],
      ],
      '/v2/source/63/indicator/HD.HCI.OVRL': catalog([
        'HD.HCI.OVRL',
        'Human Capital Index (HCI) (scale 0-1)',
        '63',
        'Human Capital Index',
      ]),
      '/v2/sources/63/concepts': concepts('63', 'Human Capital Index', [
        'Country',
        'Series',
        'Time',
      ]),
      '/v2/sources/63/series': listing('63', 'series', [
        ['HD.HCI.OVRL', 'Human Capital Index'],
        ['HD.HCI.HLTH', 'HCI Health'],
        ['HD.HCI.EYRS', 'Expected Years of School'],
      ]),
      '/v2/sources/63/country': listing('63', 'country', [
        ['USA', 'United States'],
        ['IND', 'India'],
        ['BCEAO', 'West African Monetary Union'],
        ['BEAC', 'Central African Monetary Union'],
      ]),
      '/v2/sources/63/time': listing('63', 'time', [['YR2020', '2020']]),
      '/v2/country': countryListing,
      '/v2/sources/63/country/USA/series/HD.HCI.OVRL': data('63', []),
      '/v2/sources/63/country/IND/series/HD.HCI.OVRL': data('63', [
        { country: ['IND', 'India'], time: 'YR2020', value: null },
      ]),
      '/v2/sources/63/country/BCEAO%3BBEAC/series/HD.HCI.OVRL': data('63', []),
      '/v2/sources/63/country/USA%3BIND/series/HD.HCI.OVRL%3BHD.HCI.HLTH%3BHD.HCI.EYRS': {
        page: 1,
        pages: 1,
        per_page: 10_000,
        total: 2,
        source: {
          id: '63',
          name: 'Human Capital Index',
          data: [
            // IND has a non-null row in OVRL, absent in HLTH, null-only in EYRS; USA absent from all 3.
            {
              variable: [
                { concept: 'Time', id: 'YR2020', value: '2020' },
                { concept: 'Series', id: 'HD.HCI.OVRL', value: 'Human Capital Index' },
                { concept: 'Country', id: 'IND', value: 'India' },
              ],
              value: 0.49,
            },
            {
              variable: [
                { concept: 'Time', id: 'YR2020', value: '2020' },
                { concept: 'Series', id: 'HD.HCI.EYRS', value: 'Expected Years of School' },
                { concept: 'Country', id: 'IND', value: 'India' },
              ],
              value: null,
            },
          ],
        },
      },
    });

    // uncoveredCountries: ISO3+ISO2, lowercase ISO2+ISO3, and mixed uncovered + distinct
    const uncoveredWld = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL',
        countries: ['WLD', '1W', 'USA'],
        dateRange: '2020',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(uncoveredWld.uncoveredCountries).toEqual(['WLD']);
    expect(uncoveredWld.missingCountries).toEqual(['USA']);

    const uncoveredLower = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL',
        countries: ['1w', 'WLD', 'HIC', 'XD'],
        dateRange: '2020',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(uncoveredLower.uncoveredCountries).toEqual(['1w', 'HIC']);

    // Covered missingCountries across ISO2/ISO3, casing, name-resolved, and opaque source-only IDs
    for (const [countries, expected] of [
      [['US', 'USA'], ['US']],
      [['USA', 'US'], ['USA']],
      [['us', 'USA'], ['us']],
      [['US', 'United States'], ['US']],
      [['United States', 'US'], ['USA']],
      [
        ['BCEAO', 'bceao', 'BEAC'],
        ['BCEAO', 'BEAC'],
      ],
    ] as const) {
      const res = await service.getData(
        {
          sourceId: '63',
          indicatorId: 'HD.HCI.OVRL',
          countries: [...countries],
          dateRange: '2020',
          page: 1,
          perPage: 50,
        },
        createMockContext(),
      );
      expect(res.missingCountries).toEqual(expected);
    }

    // mrnev missingLatestCodes deduplicates IN;IND to first caller spelling
    const nullOnly = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL',
        countries: ['in', 'IND'],
        mrnev: 1,
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(nullOnly.missingCountries).toBeUndefined();
    expect(nullOnly.missingLatestCodes).toEqual(['in']);

    // Multi-indicator wholeMissing keyed by canonical economy: USA alias never leaks into missingByIndicator
    const multi = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL;HD.HCI.HLTH;HD.HCI.EYRS',
        indicatorIds: ['HD.HCI.OVRL', 'HD.HCI.HLTH', 'HD.HCI.EYRS'],
        countries: ['US', 'USA', 'in', 'IND', 'WLD', '1W'],
        mrnev: 1,
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(multi.uncoveredCountries).toEqual(['WLD']);
    expect(multi.missingCountries).toEqual(['US']);
    expect(multi.missingLatestCodes).toBeUndefined();
    expect(multi.missingByIndicator).toEqual([
      { indicatorId: 'HD.HCI.HLTH', missingCountries: ['in'] },
      { indicatorId: 'HD.HCI.EYRS', missingLatestCodes: ['in'] },
    ]);
  });

  it('deduplicates name-resolved uncovered economies on a source that omits that country', async () => {
    route({
      '/v2/source/63': [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [{ id: '63', name: 'Regional Subset' }],
      ],
      '/v2/source/63/indicator/HD.HCI.OVRL': catalog([
        'HD.HCI.OVRL',
        'Human Capital Index',
        '63',
        'Regional Subset',
      ]),
      '/v2/sources/63/concepts': concepts('63', 'Regional Subset', ['Country', 'Series', 'Time']),
      '/v2/sources/63/country': listing('63', 'country', [['IND', 'India']]),
      '/v2/sources/63/time': listing('63', 'time', [['YR2020', '2020']]),
      '/v2/country': [
        { page: 1, pages: 1, per_page: '10000', total: 2 },
        [
          {
            id: 'USA',
            iso2Code: 'US',
            name: 'United States',
            region: { id: 'NAC', value: 'North America' },
            incomeLevel: { id: 'HIC', value: 'High income' },
          },
          {
            id: 'IND',
            iso2Code: 'IN',
            name: 'India',
            region: { id: 'SAS', value: 'South Asia' },
            incomeLevel: { id: 'LMC', value: 'Lower middle income' },
          },
        ],
      ],
    });

    const codeFirst = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL',
        countries: ['US', 'United States'],
        dateRange: '2020',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(codeFirst.uncoveredCountries).toEqual(['US']);

    const nameFirst = await service.getData(
      {
        sourceId: '63',
        indicatorId: 'HD.HCI.OVRL',
        countries: ['United States', 'US'],
        dateRange: '2020',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(nameFirst.uncoveredCountries).toEqual(['USA']);
  });
});
