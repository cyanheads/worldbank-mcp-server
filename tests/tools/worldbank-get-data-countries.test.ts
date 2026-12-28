/**
 * @fileoverview worldbank_get_data country handling as a client receives it: the
 * tool runs against the real WorldBankApiService with only `fetch` stubbed, so
 * the split, the request path, the country-index lookups, and the error assembly
 * all execute before anything is asserted. Covers the `|` separator, blame placed
 * on the codes the country index lacks, the ISO3 fill for rows upstream leaves
 * without one, and the path that keeps Lesotho clear of the edge firewall.
 * @module tests/tools/worldbank-get-data-countries.test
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
  COUNTRY_NAME_ALIASES,
  compactCountryName,
  foldText,
  lookupCountryAlias,
} from '@/services/worldbank/country-aliases.js';
import { splitCountryCodes } from '@/services/worldbank/identifiers.js';
import {
  getWorldBankApiService,
  initWorldBankApiService,
} from '@/services/worldbank/worldbank-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiBaseUrl: 'https://api.worldbank.org/v2',
    defaultPerPage: 50,
    catalogCacheTtlMs: 60_000,
  }),
}));

// ─── Fixtures ─────────────────────────────────────────────────────────────────

/** A country-listing entry. Aggregates carry region.id = incomeLevel.id = "NA". */
function entity(id: string, iso2Code: string, name: string, aggregate = false) {
  return {
    id,
    iso2Code,
    name,
    region: aggregate ? { id: 'NA', value: 'Aggregates' } : { id: 'SSF', value: 'Region' },
    incomeLevel: aggregate ? { id: 'NA', value: 'Aggregates' } : { id: 'LIC', value: 'Low' },
    lendingType: {},
    capitalCity: '',
    longitude: '',
    latitude: '',
  };
}

/** The `/v2/country` listing, cut to the entities these tests name (identifiers as captured 2026-09-25). */
const ENTITIES = [
  entity('KEN', 'KE', 'Kenya'),
  entity('BRA', 'BR', 'Brazil'),
  entity('BEN', 'BJ', 'Benin'),
  entity('BFA', 'BF', 'Burkina Faso'),
  entity('ZAF', 'ZA', 'South Africa'),
  entity('LSO', 'LS', 'Lesotho'),
  entity('SDN', 'SD', 'Sudan'),
  entity('USA', 'US', 'United States'),
  entity('IND', 'IN', 'India'),
  entity('XKX', 'XK', 'Kosovo'),
  entity('NRU', 'NR', 'Nauru'),
  entity('GIB', 'GI', 'Gibraltar'),
  entity('VGB', 'VG', 'British Virgin Islands'),
  entity('VNM', 'VN', 'Viet Nam'),
  entity('KOR', 'KR', 'Korea, Rep.'),
  entity('PRK', 'KP', "Korea, Dem. People's Rep."),
  entity('COD', 'CD', 'Congo, Dem. Rep.'),
  entity('COG', 'CG', 'Congo, Rep.'),
  entity('GBR', 'GB', 'United Kingdom'),
  entity('TUR', 'TR', 'Turkiye'),
  entity('CIV', 'CI', "Cote d'Ivoire"),
  entity('EGY', 'EG', 'Egypt, Arab Rep.'),
  entity('HKG', 'HK', 'Hong Kong SAR, China'),
  entity('CHN', 'CN', 'China'),
  entity('HIC', 'XD', 'High income', true),
  entity('LIC', 'XM', 'Low income', true),
  entity('INX', 'XY', 'Not classified', true),
  entity('SSF', 'ZG', 'Sub-Saharan Africa', true),
  entity('WLD', '1W', 'World', true),
];
const LISTING = [{ page: 1, pages: 1, per_page: '10000', total: ENTITIES.length }, ENTITIES];

const INVALID_VALUE = {
  id: '120',
  key: 'Invalid value',
  value: 'The provided parameter value is not valid',
};

/** One data-endpoint row, as the standard endpoint shapes it. */
function row(countryId: string, iso3: string, name: string, value: number | null = 1) {
  return {
    indicator: { id: 'SP.POP.TOTL', value: 'Population, total' },
    country: { id: countryId, value: name },
    countryiso3code: iso3,
    date: '2025',
    value,
    unit: '',
    obs_status: '',
    decimal: 0,
  };
}

function page(rows: unknown[]) {
  return [{ page: 1, pages: 1, per_page: 50, total: rows.length, sourceid: '2' }, rows];
}

// ─── Network stub ─────────────────────────────────────────────────────────────

const fetchMock = vi.fn<typeof fetch>();

/** The URL of every request, in order. */
function urls(): string[] {
  return fetchMock.mock.calls.map(([input]) =>
    String(input instanceof Request ? input.url : input),
  );
}

/** The decoded `{codes}` segment of every `/v2/country/{codes}/indicator/{id}` request. */
function countrySegments(): string[] {
  return urls().flatMap((url) => {
    const match = /^\/v2\/country\/([^/]+)\/indicator\//.exec(new URL(url).pathname);
    return match?.[1] ? [decodeURIComponent(match[1])] : [];
  });
}

/**
 * Fake upstream. The country listing is served from {@link LISTING}, a catalog
 * lookup from `catalog` (the population series by default), and a data request by
 * `data` with its decoded codes. A country segment carrying `;LS` gets the edge
 * firewall's HTTP 403 page, as the live API answers it.
 */
function serve(options: {
  data: (codes: string[], indicatorId: string, url: URL) => unknown;
  catalog?: (indicatorId: string) => unknown;
  listing?: () => Response;
  sourceCountries?: (sourceId: string) => Response | unknown;
}) {
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname === '/v2/country') {
      return options.listing?.() ?? Response.json(LISTING);
    }
    const sourceCountryPath = /^\/v2\/sources\/([^/]+)\/country$/.exec(url.pathname);
    if (sourceCountryPath?.[1] && options.sourceCountries) {
      const response = options.sourceCountries(decodeURIComponent(sourceCountryPath[1]));
      return response instanceof Response ? response : Response.json(response);
    }
    const dataPath = /^\/v2\/country\/([^/]+)\/indicator\/([^/]+)$/.exec(url.pathname);
    if (dataPath?.[1] && dataPath[2]) {
      const segment = decodeURIComponent(dataPath[1]);
      if (/;ls(?:;|$)/i.test(segment)) {
        return new Response('<!doctype html><html><body>Request Blocked by WAF</body></html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        });
      }
      return Response.json(options.data(segment.split(';'), decodeURIComponent(dataPath[2]), url));
    }
    const catalogPath = /^\/v2\/indicator\/([^/]+)$/.exec(url.pathname);
    if (catalogPath?.[1]) {
      return Response.json(
        options.catalog?.(decodeURIComponent(catalogPath[1])) ?? POPULATION_CATALOG,
      );
    }
    throw new Error(`unmocked fetch: ${url.href}`);
  });
}

/** A data endpoint that serves the listed economies and rejects any code the listing lacks. */
function servesKnownCodes(codes: string[]) {
  const known = new Set(ENTITIES.flatMap((e) => [e.id, e.iso2Code]));
  if (codes.some((code) => !known.has(code.toUpperCase()))) return [{ message: [INVALID_VALUE] }];
  return page(
    codes.map((code) => {
      const e = ENTITIES.find(
        (x) => x.id === code.toUpperCase() || x.iso2Code === code.toUpperCase(),
      );
      return row(e?.iso2Code ?? code, e?.id ?? '', e?.name ?? code);
    }),
  );
}

const POPULATION_CATALOG = [
  { page: 1, pages: 1, per_page: 50, total: 1 },
  [
    {
      id: 'SP.POP.TOTL',
      name: 'Population, total',
      source: { id: '2', value: 'WDI' },
      sourceNote: '',
      topics: [],
    },
  ],
];

type WireError = { code: number; message: string; data: Record<string, unknown> };

function textOf(result: Awaited<ReturnType<typeof runToolContract>>) {
  return result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
}

function failure(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.isError).toBe(true);
  return { error: (result.structuredContent as { error: WireError }).error, text: textOf(result) };
}

/** Call the tool through the contract runner, population series and `mrv: 1` unless overridden. */
function call(args: {
  countries: unknown;
  indicator_id?: string;
  date_range?: string;
  mrv?: number;
  mrnev?: number;
  noScope?: boolean;
  page?: number;
  per_page?: number;
}) {
  const { noScope, ...rest } = args;
  const defaultScope =
    !noScope && rest.mrnev === undefined && rest.date_range === undefined && rest.mrv === undefined
      ? { mrv: 1 }
      : {};
  return runToolContract(
    worldbankGetData,
    { indicator_id: 'SP.POP.TOTL', ...defaultScope, ...rest } as never,
    { context: { errors: worldbankGetData.errors } },
  );
}

describe('worldbank_get_data country handling, end to end', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', fetchMock);
    initWorldBankApiService({} as never, createInMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([{ country: 'KE' }, { country_codes: ['KE'] }])(
    'resolves the declared aliases %j before dispatch',
    async (alias) => {
      serve({ data: servesKnownCodes });
      const result = await runToolContract(worldbankGetData, {
        ...alias,
        indicator: 'SP.POP.TOTL',
        date: '2025',
        limit: 1,
      } as never);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        data: [{ countryIso3: 'KEN' }],
        appliedFilters: {
          countries: 'KE',
          indicatorId: 'SP.POP.TOTL',
          dateRange: '2025',
          perPage: 1,
        },
      });
      expect(textOf(result)).toContain('Kenya (KE / KEN)');
      expect(textOf(result)).toContain('date_range=2025');
      expect(countrySegments()).toEqual(['KE']);
    },
  );

  it.each([
    { countries: 'KE', country: 'KE' },
    { country_codes: 'KE', country: 'KE' },
    { countries: 'KE', date: '2025/02' },
  ])(
    'rejects colliding aliases and invalid aliased values %j before sending requests',
    async (args) => {
      const result = await runToolContract(worldbankGetData, {
        indicator_id: 'SP.POP.TOTL',
        ...args,
      } as never);
      const { error, text } = failure(result);

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      if (Object.hasOwn(args, 'date')) {
        expect(error.message).toContain('date_range');
        expect(text).toContain('date_range');
      } else {
        expect(error.data.recovery).toMatchObject({
          hint: expect.stringMatching(/alias(?:es)? of countries/),
        });
        expect(text).toMatch(/alias(?:es)? of countries/);
      }
      expect(urls()).toEqual([]);
    },
  );

  it.each([1, 2, 3])(
    'reports absent mrnev codes from the selection on page %i',
    async (pageNumber) => {
      serve({
        data: () =>
          page([
            row('BR', 'BRA', 'Brazil'),
            row('KE', 'KEN', 'Kenya'),
            row('1W', 'WLD', 'World', null),
          ]),
      });
      const result = await call({
        countries: ['Bra|ke', 'WLD;ZA'],
        mrnev: 2,
        per_page: 1,
        page: pageNumber,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { notice?: string; data: unknown[] };
      expect(structured).toMatchObject({ totalCount: 2, totalPages: 2 });
      expect(structured.notice).toContain('No observations returned for ZA.');
      expect(structured.notice).toContain('No non-null value selected for WLD.');
      expect(textOf(result)).toContain(structured.notice);
      if (pageNumber === 3) {
        expect(structured.data).toEqual([]);
        expect(structured.notice).toContain('Page 3 is past the end');
        expect(urls().some((url) => new URL(url).pathname === '/v2/country')).toBe(false);
      }
    },
  );

  it.each([false, true, 403, 404, 422])(
    'resolves incomplete row IDs on a past-end page (index failure: %s)',
    async (indexFails) => {
      serve({
        data: () => page([row('KEN', '', 'Kenya')]),
        ...(indexFails && {
          listing: () =>
            typeof indexFails === 'number'
              ? new Response(null, { status: indexFails })
              : Response.json([{ message: [INVALID_VALUE] }]),
        }),
      });
      const result = await call({ countries: 'ke;ZA;BRA', mrnev: 1, page: 2 });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ data: [], totalCount: 1 });
      const expected = indexFails ? 'BRA' : 'ZA, BRA';
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining(`No observations returned for ${expected}.`),
      });
      expect(textOf(result)).toContain(`No observations returned for ${expected}.`);
      if (indexFails) {
        expect(result.structuredContent).toMatchObject({
          notice: expect.stringContaining('Could not check ke, ZA against the selected values'),
        });
        expect(textOf(result)).toContain('Could not check ke, ZA against the selected values');
      }
      expect(urls().filter((url) => new URL(url).pathname === '/v2/country')).toHaveLength(1);
    },
  );

  it('resolves a requested ISO3 against a selected row carrying only ISO2 on a cold past-end page', async () => {
    serve({ data: () => page([row('XD', '', 'High income')]) });
    const result = await call({ countries: 'HIC;ZA', mrnev: 1, page: 2 });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain('No observations returned for ZA.');
    expect(textOf(result)).toContain(notice);
    expect(urls().filter((url) => new URL(url).pathname === '/v2/country')).toHaveLength(1);
  });

  it('propagates a caller abort whose reason resembles an optional index failure', async () => {
    const controller = new AbortController();
    const cause = serviceUnavailable('Client disconnected');
    serve({
      data: () => page([row('XD', '', 'High income')]),
      listing: () => {
        controller.abort(cause);
        return Response.json(LISTING);
      },
    });
    const pending = getWorldBankApiService().getData(
      { countries: 'HIC;ZA', indicatorId: 'SP.POP.TOTL', mrnev: 1, page: 2, perPage: 50 },
      createMockContext({ signal: controller.signal }),
    );
    await expect(pending).rejects.toBe(cause);
  });

  it('reports explicitly requested codes when the whole mrnev selection is empty', async () => {
    serve({ data: () => page([row('KE', 'KEN', 'Kenya', null)]) });
    const result = await call({ countries: 'ke;ZA', mrnev: 1 });

    expect(result.structuredContent).toMatchObject({
      data: [],
      totalCount: 0,
      notice: expect.stringContaining('No observations returned for ZA.'),
    });
    expect((result.structuredContent as { notice: string }).notice).toContain(
      'No non-null value selected for ke.',
    );
    expect(textOf(result)).toContain('No observations returned for ZA.');
    expect(textOf(result)).toContain('No non-null value selected for ke.');
    expect(urls().some((url) => new URL(url).pathname === '/v2/country')).toBe(false);
  });

  // ─── Separators ───────────────────────────────────────────────────────────

  it.each([['BJ;BF'], ['BJ,BF'], [['BJ', 'BF']]])(
    'sends %j as the semicolon list the data endpoint takes',
    async (countries) => {
      serve({ data: servesKnownCodes });
      const result = await call({ countries });

      expect(result.isError).toBeFalsy();
      expect(countrySegments()).toEqual(['BJ;BF']);
      expect(result.structuredContent).toMatchObject({ appliedFilters: { countries: 'BJ;BF' } });
    },
  );

  it.each([['BJ|BF'], ['BJ | BF'], [['BJ|BF']], [['BJ', ' | BF']]])(
    'splits the pipe-joined countries %j and returns both economies, on both surfaces',
    async (countries) => {
      serve({ data: servesKnownCodes });
      const result = await call({ countries });

      expect(result.isError).toBeFalsy();
      expect(countrySegments()).toEqual(['BJ;BF']);
      const structured = result.structuredContent as {
        data: Array<{ countryCode: string }>;
        appliedFilters: { countries: string };
      };
      expect(structured.data.map((d) => d.countryCode)).toEqual(['BJ', 'BF']);
      expect(structured.appliedFilters.countries).toBe('BJ;BF');
      const text = textOf(result);
      expect(text).toContain('Benin (BJ / BEN)');
      expect(text).toContain('Burkina Faso (BF / BFA)');
      expect(text).toContain('countries=BJ;BF');
    },
  );

  it.each([['|'], [' | '], [['|']], ['|;,'], [[' , ', '|']]])(
    'rejects %j, which splits to no code, at the schema before any request',
    async (countries) => {
      serve({ data: servesKnownCodes });
      const { error, text } = failure(await call({ countries }));

      expect(fetchMock).not.toHaveBeenCalled();
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(text).toContain('Provide at least one country code');
    },
  );

  // ─── Blame placed on the codes the country index lacks ────────────────────

  it('names only the code the country index lacks, on both surfaces', async () => {
    serve({ data: servesKnownCodes });
    const { error, text } = failure(await call({ countries: ['KE', 'ZZ'] }));

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toContain('Country code(s) "ZZ" not valid');
    expect(error.message).not.toContain('KE');
    expect(error.data).toMatchObject({
      reason: 'country_not_found',
      countryCodes: 'ZZ',
      countries: ['KE', 'ZZ'],
      recovery: { hint: expect.stringContaining('worldbank_list_countries') },
    });
    expect(text).toContain('Country code(s) "ZZ" not valid');
    expect(text).not.toContain('KE;ZZ');
    expect(text.trimEnd()).toMatch(/\(reason country_not_found\)$/);
  });

  it('names every code the index lacks, in the order sent', async () => {
    serve({ data: servesKnownCodes });
    const { error } = failure(await call({ countries: ['KE', 'ZZ', 'QQ', 'BR'] }));

    expect(error.message).toContain('"ZZ;QQ"');
    expect(error.data).toMatchObject({
      countryCodes: 'ZZ;QQ',
      countries: ['KE', 'ZZ', 'QQ', 'BR'],
    });
  });

  it('looks codes up case-insensitively and names them as sent', async () => {
    serve({ data: servesKnownCodes });
    const { error } = failure(await call({ countries: ['ke', 'zz'] }));

    expect(error.message).toContain('"zz"');
    expect(error.data).toMatchObject({ countryCodes: 'zz', countries: ['ke', 'zz'] });
  });

  it('narrows the codes on a rejection of both the indicator and the countries', async () => {
    serve({ data: () => [{ message: [INVALID_VALUE, INVALID_VALUE] }] });
    const { error, text } = failure(
      await call({ indicator_id: 'NOT.AN.INDICATOR', countries: ['KE', 'ZZ'] }),
    );

    expect(error.data).toMatchObject({
      reason: 'indicator_and_country_not_found',
      indicatorId: 'NOT.AN.INDICATOR',
      countryCodes: 'ZZ',
      countries: ['KE', 'ZZ'],
    });
    expect(text).toContain('country code(s) "ZZ"');
    expect(text).not.toContain('KE;ZZ');
  });

  it('places the blame on a source-scoped indicator the standard endpoint rejects over a bad code', async () => {
    serve({
      data: servesKnownCodes,
      catalog: () => [
        { page: 1, pages: 1, per_page: 50, total: 1 },
        [
          {
            id: 'SM.POP.REFG.OR',
            name: 'Refugee population by country or territory of origin',
            source: { id: '57', value: 'WDI Database Archives' },
            sourceNote: '',
            topics: [],
          },
        ],
      ],
    });
    const { error } = failure(
      await call({ indicator_id: 'SM.POP.REFG.OR', countries: ['SDN', 'ZZZ'] }),
    );

    expect(error.data).toMatchObject({
      reason: 'country_not_found',
      countryCodes: 'ZZZ',
      countries: ['SDN', 'ZZZ'],
    });
  });

  it('names the whole list when the index knows every code upstream rejected', async () => {
    serve({ data: () => [{ message: [INVALID_VALUE] }] });
    const { error } = failure(await call({ countries: ['KE', 'BR'] }));

    expect(error.data).toMatchObject({
      reason: 'country_not_found',
      countryCodes: 'KE;BR',
      countries: ['KE', 'BR'],
    });
    expect(error.message).toContain('"KE;BR"');
  });

  it('keeps the rejection, naming the whole list, when the country index fails to load', async () => {
    serve({
      data: servesKnownCodes,
      listing: () => Response.json([{ message: [INVALID_VALUE] }]),
    });
    const { error } = failure(await call({ countries: ['KE', 'ZZ'] }));

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({
      reason: 'country_not_found',
      countryCodes: 'KE;ZZ',
      countries: ['KE', 'ZZ'],
    });
    expect(error.message).not.toMatch(/country listing/);
  });

  it('reads the country index only after upstream has rejected the request', async () => {
    serve({ data: servesKnownCodes });
    failure(await call({ countries: ['KE', 'ZZ'] }));

    const paths = urls().map((url) => new URL(url).pathname);
    expect(paths).toEqual([
      '/v2/country/KE%3BZZ/indicator/SP.POP.TOTL',
      '/v2/indicator/SP.POP.TOTL',
      '/v2/country',
    ]);
  });

  // ─── ISO3 filled from the country index ───────────────────────────────────

  it('fills countryIso3 on the income-group rows upstream leaves without one, on both surfaces', async () => {
    serve({
      data: () =>
        page([
          row('XD', '', 'High income', 1_423_739_902),
          row('XY', '', 'Not classified', null),
          row('XM', '', 'Low income', 767_490_169),
          row('ZG', 'SSF', 'Sub-Saharan Africa', 1_321_654_217),
          row('1W', 'WLD', 'World', 8_215_424_893),
        ]),
    });
    const result = await call({ countries: ['HIC', 'LIC', 'WLD', 'SSF', 'INX'] });

    expect(result.isError).toBeFalsy();
    const data = (result.structuredContent as { data: Array<Record<string, unknown>> }).data;
    expect(data.map((d) => [d.countryCode, d.countryIso3, d.isAggregate])).toEqual([
      ['XD', 'HIC', true],
      ['XY', 'INX', true],
      ['XM', 'LIC', true],
      ['ZG', 'SSF', true],
      ['1W', 'WLD', true],
    ]);
    const text = textOf(result);
    expect(text).toContain('High income (XD / HIC) [Aggregate]');
    expect(text).toContain('Not classified (XY / INX) [Aggregate]');
    expect(text).toContain('Low income (XM / LIC) [Aggregate]');
    // The data request and the one country listing — the fill costs no request.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports a Global Economic Monitor row under its ISO2 and ISO3 codes, on both surfaces', async () => {
    // Source 15 names the economy by ISO3 in country.id and leaves countryiso3code empty.
    serve({ data: () => page([row('BRA', '', 'Brazil', 248.47), row('KEN', '', 'Kenya', 283.9)]) });
    const result = await call({ indicator_id: 'CPTOTSAXN', countries: ['KE', 'BR'] });

    const data = (result.structuredContent as { data: Array<Record<string, unknown>> }).data;
    expect(data.map((d) => [d.countryCode, d.countryIso3, d.isAggregate])).toEqual([
      ['BR', 'BRA', false],
      ['KE', 'KEN', false],
    ]);
    const text = textOf(result);
    expect(text).toContain('Brazil (BR / BRA)');
    expect(text).toContain('Kenya (KE / KEN)');
  });

  it('keeps a row the index does not carry as upstream sent it', async () => {
    serve({ data: () => page([row('QQ', '', 'Somewhere'), row('XD', 'ODD', 'High income')]) });
    const result = await call({ countries: ['QQ', 'HIC'] });

    const data = (result.structuredContent as { data: Array<Record<string, unknown>> }).data;
    expect(data.map((d) => [d.countryCode, d.countryIso3])).toEqual([
      ['QQ', ''],
      ['XD', 'ODD'],
    ]);
    expect(textOf(result)).toContain('Somewhere (QQ)\n');
  });

  // ─── Lesotho and the edge firewall ────────────────────────────────────────

  it.each([
    [['ZA', 'LS'], 'ZA;LSO', 'ZA;LS'],
    ['ZAF;LS', 'ZAF;LSO', 'ZAF;LS'],
    [['LS', 'ZA'], 'LSO;ZA', 'LS;ZA'],
    ['za, ls', 'za;LSO', 'za;ls'],
  ])(
    'sends Lesotho in %j as LSO and returns both economies under their own codes',
    async (countries, sent, echoed) => {
      serve({ data: servesKnownCodes });
      const result = await call({ countries });

      expect(result.isError).toBeFalsy();
      expect(countrySegments()).toEqual([sent]);
      const structured = result.structuredContent as {
        data: Array<{ countryCode: string; countryIso3: string }>;
        appliedFilters: { countries: string };
      };
      expect(structured.data.map((d) => [d.countryCode, d.countryIso3]).sort()).toEqual([
        ['LS', 'LSO'],
        ['ZA', 'ZAF'],
      ]);
      expect(structured.appliedFilters.countries).toBe(echoed);
      expect(textOf(result)).toContain('Lesotho (LS / LSO)');
    },
  );

  it('sends a list without Lesotho unchanged', async () => {
    serve({ data: servesKnownCodes });
    await call({ countries: ['ZA', 'KE', 'SD'] });

    expect(countrySegments()).toEqual(['ZA;KE;SD']);
  });

  it('names a rejected list by the codes the caller sent, not the LSO sent for Lesotho', async () => {
    serve({ data: () => [{ message: [INVALID_VALUE] }] });
    const { error, text } = failure(await call({ countries: ['ZA', 'LS'] }));

    expect(countrySegments()).toEqual(['ZA;LSO']);
    expect(error.data).toMatchObject({ countryCodes: 'ZA;LS', countries: ['ZA', 'LS'] });
    expect(text).not.toContain('LSO');
  });

  // ─── Country name resolution (#106) ───────────────────────────────────────

  it.each([
    ['Vietnam', 'VNM', '"Vietnam" resolved as VNM'],
    ['viet nam', 'VNM', '"viet nam" resolved as VNM'],
    ['USA,Vietnam', 'USA;VNM', '"Vietnam" resolved as VNM'],
    ['Korea, Rep.', 'KOR', '"Korea, Rep." resolved as KOR'],
    [['Congo, Dem. Rep.'], 'COD', '"Congo, Dem. Rep." resolved as COD'],
    ['South Korea', 'KOR', '"South Korea" resolved as KOR'],
    ['UK', 'GBR', '"UK" resolved as GBR'],
    ['Türkiye', 'TUR', '"Türkiye" resolved as TUR'],
    ["Côte d'Ivoire", 'CIV', '"Côte d\'Ivoire" resolved as CIV'],
    ['USA, Korea, Rep., Vietnam', 'USA;KOR;VNM', '"Korea, Rep." resolved as KOR'],
  ] as const)(
    'resolves %j to %s with a response notice on both surfaces',
    async (countries, expectedSegment, expectedNotice) => {
      serve({ data: servesKnownCodes });
      const result = await call({ countries });

      expect(result.isError).toBeFalsy();
      expect(countrySegments()).toEqual([expectedSegment]);
      const structured = result.structuredContent as { notice?: string };
      expect(structured.notice).toContain(expectedNotice);
      expect(textOf(result)).toContain(expectedNotice);
    },
  );

  it.each([
    [
      'Congo',
      [
        { id: 'COD', name: 'Congo, Dem. Rep.' },
        { id: 'COG', name: 'Congo, Rep.' },
      ],
    ],
    [
      'Korea',
      [
        { id: 'KOR', name: 'Korea, Rep.' },
        { id: 'PRK', name: "Korea, Dem. People's Rep." },
      ],
    ],
  ])('rejects ambiguous name %j with country_not_found and candidates', async (name, expected) => {
    serve({ data: servesKnownCodes });
    const { error, text } = failure(await call({ countries: name }));

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({
      reason: 'country_not_found',
      countryCodes: name,
      candidates: expected,
    });
    for (const candidate of expected) {
      expect(text).toContain(candidate.id);
      expect(text).toContain(candidate.name);
    }
  });

  it.each(['Sub-Saharan Africa', 'Taiwan'])(
    'never auto-resolves aggregate or unlisted name %j',
    async (name) => {
      serve({ data: servesKnownCodes });
      const { error } = failure(await call({ countries: name }));

      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data).toMatchObject({ reason: 'country_not_found', countryCodes: name });
    },
  );

  it('preserves all 14 official comma-containing names while still splitting distinct economies', () => {
    const officialCommaNames = [
      'Bahamas, The',
      'Congo, Dem. Rep.',
      'Congo, Rep.',
      'Egypt, Arab Rep.',
      'Micronesia, Fed. Sts.',
      'Gambia, The',
      'Hong Kong SAR, China',
      'Iran, Islamic Rep.',
      'Korea, Rep.',
      'Macao SAR, China',
      "Korea, Dem. People's Rep.",
      'Somalia, Fed. Rep.',
      'Venezuela, RB',
      'Yemen, Rep.',
    ];
    for (const name of officialCommaNames) {
      expect(splitCountryCodes(name), name).toEqual([name]);
      expect(splitCountryCodes([name]), `[${name}]`).toEqual([name]);
      expect(splitCountryCodes(`USA;${name}|VNM`), `delimited ${name}`).toEqual([
        'USA',
        name,
        'VNM',
      ]);
      expect(splitCountryCodes(`USA, ${name}, Vietnam`), `comma-list ${name}`).toEqual([
        'USA',
        name,
        'Vietnam',
      ]);
    }
    expect(splitCountryCodes('Hong Kong, China')).toEqual(['Hong Kong', 'China']);
    expect(splitCountryCodes('USA,BRA')).toEqual(['USA', 'BRA']);
    expect(splitCountryCodes(['Bra|ke', 'WLD;ZA'])).toEqual(['Bra', 'ke', 'WLD', 'ZA']);
  });

  it('covers every verified everyday alias and excludes Taiwan, Congo, and Korea', () => {
    const expectedAliases: Array<[string, string]> = [
      ['South Korea', 'KOR'],
      ['North Korea', 'PRK'],
      ['Russia', 'RUS'],
      ['Turkey', 'TUR'],
      ['Iran', 'IRN'],
      ['Egypt', 'EGY'],
      ['Czech Republic', 'CZE'],
      ['Laos', 'LAO'],
      ['Syria', 'SYR'],
      ['Venezuela', 'VEN'],
      ['Ivory Coast', 'CIV'],
      ['Burma', 'MMR'],
      ['UK', 'GBR'],
      ['DRC', 'COD'],
      ['DR Congo', 'COD'],
      ['Slovakia', 'SVK'],
      ['Kyrgyzstan', 'KGZ'],
      ['Brunei', 'BRN'],
      ['Bahamas', 'BHS'],
      ['Gambia', 'GMB'],
      ['Yemen', 'YEM'],
      ['Micronesia', 'FSM'],
      ['Hong Kong', 'HKG'],
      ['Macau', 'MAC'],
      ['Macao', 'MAC'],
      ['Palestine', 'PSE'],
      ['Swaziland', 'SWZ'],
      ['Cape Verde', 'CPV'],
      ['East Timor', 'TLS'],
      ['Macedonia', 'MKD'],
      ['Somalia', 'SOM'],
    ];
    expect(COUNTRY_NAME_ALIASES.size).toBe(expectedAliases.length);
    for (const [alias, code] of expectedAliases) {
      expect(lookupCountryAlias(alias), alias).toBe(code);
    }
    for (const excluded of ['Taiwan', 'Congo', 'Korea']) {
      expect(lookupCountryAlias(excluded), excluded).toBeUndefined();
    }
  });

  it('keeps foldText, compactCountryName, and splitCountryCodes linear across worst-case inputs', () => {
    const measureCpuMs = (fn: () => void) => {
      const start = process.cpuUsage();
      fn();
      const delta = process.cpuUsage(start);
      return (delta.user + delta.system) / 1000;
    };
    for (const shape of [
      (n: number) => `${'§1 x'.repeat(n)}\ny`,
      (n: number) => '  \r\n'.repeat(n),
      (n: number) => 'Korea, '.repeat(n),
    ]) {
      const input = shape(20_000);
      const ms = measureCpuMs(() => {
        foldText(input);
        compactCountryName(input);
        splitCountryCodes(input);
      });
      expect(ms).toBeLessThan(500);
    }
  });

  it('resolves country names and preserves explicit source entity IDs on source_id queries', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(LISTING);
      if (url.pathname === '/v2/source/50') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id: '50', name: 'Subnational Population' }],
        ]);
      }
      if (url.pathname === '/v2/source/50/indicator/SP.POP.TOTL') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [
            {
              id: 'SP.POP.TOTL',
              name: 'Population, total',
              source: { id: '50', value: 'Subnational Population' },
            },
          ],
        ]);
      }
      if (url.pathname === '/v2/sources/50/concepts') {
        return Response.json({
          source: [
            {
              id: '50',
              name: 'Subnational Population',
              concept: [{ id: 'Country' }, { id: 'Series' }, { id: 'Time' }],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/50/country') {
        return Response.json({
          pages: 1,
          source: [
            {
              concept: [
                {
                  variable: [
                    { id: 'IND_Kerala_IN.KL_1495_IND016', value: 'India, Kerala' },
                    { id: 'VNM', value: 'Viet Nam' },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/50/time') {
        return Response.json({
          pages: 1,
          source: [{ concept: [{ variable: [{ id: 'YR2024', value: '2024' }] }] }],
        });
      }
      if (url.pathname.startsWith('/v2/sources/50/country/')) {
        return Response.json({
          pages: 1,
          source: {
            id: '50',
            name: 'Subnational Population',
            data: [
              {
                variable: [
                  {
                    concept: 'Country',
                    id: 'IND_Kerala_IN.KL_1495_IND016',
                    value: 'India, Kerala',
                  },
                  { concept: 'Series', id: 'SP.POP.TOTL', value: 'Population, total' },
                  { concept: 'Time', id: 'YR2024', value: '2024' },
                ],
                value: 35_000_000,
              },
              {
                variable: [
                  { concept: 'Country', id: 'VNM', value: 'Viet Nam' },
                  { concept: 'Series', id: 'SP.POP.TOTL', value: 'Population, total' },
                  { concept: 'Time', id: 'YR2024', value: '2024' },
                ],
                value: 100_000_000,
              },
            ],
          },
        });
      }
      throw new Error(`unmocked fetch: ${url.href}`);
    });

    const result = await runToolContract(
      worldbankGetData,
      {
        source_id: '50',
        indicator_id: 'SP.POP.TOTL',
        countries: ['IND_Kerala_IN.KL_1495_IND016', 'Vietnam'],
        date_range: '2024',
      },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      notice?: string;
      data: Array<{ countryCode: string }>;
    };
    expect(structured.data.map((d) => d.countryCode)).toEqual([
      'IND_Kerala_IN.KL_1495_IND016',
      'VN',
    ]);
    expect(structured.notice).toContain('"Vietnam" resolved as VNM.');
    expect(textOf(result)).toContain('"Vietnam" resolved as VNM.');
  });

  // ─── Missing-economy disclosure & entity matching (#111) ──────────────────

  it.each([1, 2, 3])(
    'names missing requested economies on date_range across every page (page %i)',
    async (pageNumber) => {
      const hciRow = (
        id: string,
        iso3: string,
        name: string,
        date: string,
        value: number | null,
      ) => ({
        indicator: { id: 'HD.HCI.OVRL', value: 'Human Capital Index (HCI) (scale 0-1)' },
        country: { id, value: name },
        countryiso3code: iso3,
        date,
        value,
        unit: '',
        obs_status: '',
        decimal: 1,
      });
      serve({
        data: () => [
          {
            page: 1,
            pages: 1,
            per_page: 20000,
            total: 4,
            sourceid: '63',
            lastupdated: '2020-09-21',
          },
          [
            hciRow('IN', 'IND', 'India', '2020', 0.4935),
            hciRow('IN', 'IND', 'India', '2018', 0.4848),
            hciRow('US', 'USA', 'United States', '2020', 0.7018),
            hciRow('US', 'USA', 'United States', '2018', 0.7137),
          ],
        ],
      });

      const result = await call({
        indicator_id: 'HD.HCI.OVRL',
        countries: 'USA;wld;IND',
        date_range: '2017:2020',
        per_page: 2,
        page: pageNumber,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { notice?: string; totalCount: number };
      expect(structured.totalCount).toBe(4);
      expect(structured.notice).toContain('No observations returned for wld.');
      expect(structured.notice).not.toContain('USA');
      expect(structured.notice).not.toContain('IND');
      expect(textOf(result)).toContain('No observations returned for wld.');
      if (pageNumber === 3) {
        expect(structured.notice).toContain('Page 3 is past the end');
      }
    },
  );

  it('names missing requested economies on mrv and composes with country-name resolution', async () => {
    serve({
      data: () => [
        { page: 1, pages: 1, per_page: 20000, total: 2, sourceid: '63', lastupdated: '2020-09-21' },
        [row('VN', 'VNM', 'Viet Nam', 0.69), row('US', 'USA', 'United States', 0.7)],
      ],
    });

    const result = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'USA;Vietnam;1W',
      mrv: 1,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { notice?: string };
    expect(structured.notice).toContain('"Vietnam" resolved as VNM.');
    expect(structured.notice).toContain('No observations returned for 1W.');
    expect(structured.notice).not.toContain('No observations returned for VNM');
    expect(textOf(result)).toContain('No observations returned for 1W.');
  });

  it('checks single-page no-date reads directly without fetching the source country listing', async () => {
    serve({
      data: () => [
        { page: 1, pages: 1, per_page: 50, total: 2, sourceid: '63', lastupdated: '2020-09-21' },
        [row('IN', 'IND', 'India', 0.49), row('US', 'USA', 'United States', 0.7)],
      ],
    });

    const result = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'USA;WLD;IND',
      noScope: true,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { notice?: string };
    expect(structured.notice).toContain('No observations returned for WLD.');
    expect(textOf(result)).toContain('No observations returned for WLD.');
    expect(urls().some((u) => new URL(u).pathname === '/v2/sources/63/country')).toBe(false);
  });

  it('checks multi-page and past-end no-date reads via cached /v2/sources/{s}/country with no extra data read', async () => {
    serve({
      data: (_codes, _id, url) => {
        const p = Number(url.searchParams.get('page') ?? '1');
        return [
          { page: p, pages: 5, per_page: 5, total: 22, sourceid: '63', lastupdated: '2020-09-21' },
          p === 1 ? [row('IN', 'IND', 'India', 0.49)] : [],
        ];
      },
      sourceCountries: (sourceId) => ({
        pages: 1,
        source: [
          {
            id: sourceId,
            concept: [
              {
                id: 'Country',
                variable: [
                  { id: 'IND', value: 'India' },
                  { id: 'USA', value: 'United States' },
                ],
              },
            ],
          },
        ],
      }),
    });

    const page1 = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'us;WLD;in',
      noScope: true,
      per_page: 5,
      page: 1,
    });
    const page10 = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'us;WLD;in',
      noScope: true,
      per_page: 5,
      page: 10,
    });

    for (const res of [page1, page10]) {
      expect(res.isError).toBeFalsy();
      const structured = res.structuredContent as { notice?: string };
      expect(structured.notice).toContain('No observations returned for WLD.');
      expect(structured.notice).not.toContain('us');
      expect(structured.notice).not.toContain('in');
      expect(textOf(res)).toContain('No observations returned for WLD.');
    }
    expect((page10.structuredContent as { notice?: string }).notice).toContain(
      'Page 10 is past the end',
    );
    // 1 data read per call (no extra data read) + 1 cached /v2/sources/63/country total.
    expect(urls().filter((u) => new URL(u).pathname.includes('/indicator/'))).toHaveLength(2);
    expect(urls().filter((u) => new URL(u).pathname === '/v2/sources/63/country')).toHaveLength(1);
  });

  it('degrades cleanly when the optional source country listing fails on a multi-page no-date read', async () => {
    serve({
      data: () => [
        { page: 1, pages: 5, per_page: 5, total: 22, sourceid: '63', lastupdated: '2020-09-21' },
        [row('IN', 'IND', 'India', 0.49)],
      ],
      sourceCountries: () => new Response('Server error', { status: 500 }),
    });

    const result = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'USA;WLD;IND',
      noScope: true,
      per_page: 5,
      page: 1,
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();

    // Propagates caller abort during the optional multi-page source listing lookup.
    const controller = new AbortController();
    const cause = serviceUnavailable('Client disconnected');
    serve({
      data: () => [
        { page: 1, pages: 5, per_page: 5, total: 22, sourceid: '63', lastupdated: '2020-09-21' },
        [row('IN', 'IND', 'India', 0.49)],
      ],
      sourceCountries: () => {
        controller.abort(cause);
        return new Response('Server error', { status: 500 });
      },
    });
    await expect(
      getWorldBankApiService().getData(
        { indicatorId: 'HD.HCI.OVRL', countries: 'USA;WLD;IND', page: 1, perPage: 5 },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(cause);
  });

  it('matches Kosovo (KV/""), Nauru (""/""), Gibraltar (""/""), and source-only TWN/JEY by entity name without false mrnev omissions', async () => {
    // Capture 5a: HCI with Kosovo (KV/"") + Nauru (""/"" non-null) + Gibraltar (""/"" null) + WLD (absent)
    serve({
      data: () => [
        { page: 1, pages: 1, per_page: 20000, total: 4, sourceid: '63', lastupdated: '2020-09-21' },
        [
          row('US', 'USA', 'United States', 0.7018),
          row('KV', '', 'Kosovo', 0.5673),
          row('', '', 'Nauru', 0.5084),
          row('', '', 'Gibraltar', null),
        ],
      ],
    });

    const hci = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'USA,XKX,NRU,GIB,WLD',
      mrnev: 1,
    });
    expect(hci.isError).toBeFalsy();
    const hciNotice = (hci.structuredContent as { notice?: string }).notice ?? '';
    expect(hciNotice).toContain('No non-null value selected for GIB.');
    expect(hciNotice).toContain('No observations returned for WLD.');
    expect(hciNotice).not.toContain('XKX');
    expect(hciNotice).not.toContain('NRU');
    expect(textOf(hci)).toContain(hciNotice);

    // Also works when caller passes ISO2 XK on past-end page.
    const hciIso2 = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'USA,XK,WLD',
      mrnev: 1,
      page: 2,
    });
    const hciIso2Notice = (hciIso2.structuredContent as { notice?: string }).notice ?? '';
    expect(hciIso2Notice).toContain('No observations returned for WLD.');
    expect(hciIso2Notice).not.toContain('XK');

    // Capture 5b: WGI (source 3) with Taiwan, China (""/"") and Jersey (""/"") absent from /v2/country.
    serve({
      data: () => [
        { page: 1, pages: 1, per_page: 20000, total: 3, sourceid: '3', lastupdated: '2026-09-25' },
        [
          row('US', 'USA', 'United States', 1.1254),
          row('', '', 'Taiwan, China', 1.2226),
          row('', '', 'Jersey', 1.025),
        ],
      ],
      sourceCountries: () => ({
        pages: 1,
        source: [
          {
            id: '3',
            concept: [
              {
                id: 'Country',
                variable: [
                  { id: 'USA', value: 'United States' },
                  { id: 'TWN', value: 'Taiwan, China' },
                  { id: 'JEY', value: 'Jersey' },
                ],
              },
            ],
          },
        ],
      }),
    });

    const wgi = await call({
      indicator_id: 'GOV_WGI_CC.EST',
      countries: 'USA,TWN,JEY',
      mrnev: 1,
    });
    expect(wgi.isError).toBeFalsy();
    expect((wgi.structuredContent as { notice?: string }).notice).toBeUndefined();

    const wgiWithMissing = await call({
      indicator_id: 'GOV_WGI_CC.EST',
      countries: 'USA,TWN,JEY,WLD',
      mrnev: 1,
    });
    const wgiNotice = (wgiWithMissing.structuredContent as { notice?: string }).notice ?? '';
    expect(wgiNotice).toContain('No observations returned for WLD.');
    expect(wgiNotice).not.toContain('TWN');
    expect(wgiNotice).not.toContain('JEY');
  });

  it('leaves countries="all" without a missing-economy notice and degrades on XML id-160 source listings', async () => {
    serve({
      data: () => [
        { page: 1, pages: 1, per_page: 20000, total: 1, sourceid: '63', lastupdated: '2020-09-21' },
        [row('US', 'USA', 'United States', 0.7018)],
      ],
    });
    const allRes = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'all',
      date_range: '2025',
    });
    expect(allRes.isError).toBeFalsy();
    expect((allRes.structuredContent as { notice?: string }).notice).toBeUndefined();

    serve({
      data: () => [
        { page: 1, pages: 5, per_page: 5, total: 22, sourceid: '63', lastupdated: '2020-09-21' },
        [row('IN', 'IND', 'India', 0.49)],
      ],
      sourceCountries: () =>
        new Response(
          '<wb:error xmlns:wb="http://www.worldbank.org"><wb:message id="160" key="Data not found.">The requested data was not found.</wb:message></wb:error>',
          { status: 200, headers: { 'content-type': 'application/xml' } },
        ),
    });
    const xmlDegraded = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'USA;WLD;IND',
      noScope: true,
      per_page: 5,
      page: 1,
    });
    expect(xmlDegraded.isError).toBeFalsy();
    expect((xmlDegraded.structuredContent as { notice?: string }).notice).toBeUndefined();
  });

  // ─── Canonical missing/uncovered-economy deduplication (#124) ─────────────

  it('keeps single-code and same-length missing lists at zero /v2/country fetches and preserves distinct mixed-length codes', async () => {
    const droppedAnnualUsa = [
      { page: 1, pages: 1, per_page: 20000, total: 2, sourceid: '2', lastupdated: '2026-12-16' },
      [
        {
          indicator: { id: 'NY.GDP.MKTP.CD', value: 'GDP (current US$)' },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2025',
          value: 30_769_700_000_000,
          unit: '',
          obs_status: '',
          decimal: 0,
        },
        {
          indicator: { id: 'NY.GDP.MKTP.CD', value: 'GDP (current US$)' },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2024',
          value: 29_298_013_000_000,
          unit: '',
          obs_status: '',
          decimal: 0,
        },
      ],
    ];
    serve({ data: () => droppedAnnualUsa });

    for (const [countries, expected] of [
      ['US', 'No observations returned for US.'],
      ['US;GB', 'No observations returned for US, GB.'],
      ['USA;GBR', 'No observations returned for USA, GBR.'],
    ] as const) {
      fetchMock.mockClear();
      initWorldBankApiService({} as never, createInMemoryStorage());
      const res = await call({
        indicator_id: 'NY.GDP.MKTP.CD',
        countries,
        date_range: '1800:1805',
      });
      expect(res.isError).toBeFalsy();
      const notice = (res.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain(expected);
      expect(textOf(res)).toContain(expected);
      expect(urls().some((u) => new URL(u).pathname === '/v2/country')).toBe(false);
    }

    // Distinct mixed-length codes must never collapse.
    fetchMock.mockClear();
    initWorldBankApiService({} as never, createInMemoryStorage());
    const distinctMixed = await call({
      indicator_id: 'NY.GDP.MKTP.CD',
      countries: 'US;GBR',
      date_range: '1800:1805',
    });
    expect(distinctMixed.isError).toBeFalsy();
    const distinctNotice = (distinctMixed.structuredContent as { notice?: string }).notice ?? '';
    expect(distinctNotice).toContain('No observations returned for US, GBR.');
    expect(textOf(distinctMixed)).toContain('No observations returned for US, GBR.');
  });

  it.each([
    { countries: 'US;USA', expectedMissing: 'US' },
    { countries: 'USA;US', expectedMissing: 'USA' },
    { countries: 'us;USA', expectedMissing: 'us' },
    {
      countries: 'US;United States',
      expectedMissing: 'US',
      expectedResolved: '"United States" resolved as USA.',
    },
    {
      countries: 'United States;US',
      expectedMissing: 'USA',
      expectedResolved: '"United States" resolved as USA.',
    },
    {
      countries: 'KR;KOR;South Korea',
      expectedMissing: 'KR',
      expectedResolved: '"South Korea" resolved as KOR.',
    },
    {
      countries: 'GB;UK',
      expectedMissing: 'GB',
      expectedResolved: '"UK" resolved as GBR.',
    },
    { countries: 'LS;LSO', expectedMissing: 'LS' },
    { countries: 'HIC;XD', expectedMissing: 'HIC' },
    { countries: 'SSF;ZG', expectedMissing: 'SSF' },
  ])(
    'deduplicates canonical missing economy for $countries on empty date_range ($expectedMissing)',
    async ({ countries, expectedMissing, expectedResolved }) => {
      serve({
        data: () => [
          {
            page: 1,
            pages: 1,
            per_page: 20000,
            total: 1,
            sourceid: '2',
            lastupdated: '2026-12-16',
          },
          [
            {
              indicator: { id: 'NY.GDP.MKTP.CD', value: 'GDP (current US$)' },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: '2025',
              value: 30_769_700_000_000,
              unit: '',
              obs_status: '',
              decimal: 0,
            },
          ],
        ],
      });

      const res = await call({
        indicator_id: 'NY.GDP.MKTP.CD',
        countries,
        date_range: '1800:1805',
      });
      expect(res.isError).toBeFalsy();
      const notice = (res.structuredContent as { notice?: string }).notice ?? '';
      const expectedSentence = `No observations returned for ${expectedMissing}.`;
      expect(notice).toContain(expectedSentence);
      expect(notice).not.toContain(`No observations returned for ${expectedMissing},`);
      if (expectedResolved) expect(notice).toContain(expectedResolved);
      expect(textOf(res)).toContain(expectedSentence);
      expect(urls().filter((u) => new URL(u).pathname === '/v2/country')).toHaveLength(1);
    },
  );

  it('deduplicates WLD;1W on standard HD.HCI.OVRL across page 1, past-end page, mrv, and mrnev', async () => {
    // Live-captured 4-row HD.HCI.OVRL fixture for WLD;1W;USA (2017:2020).
    const hci2017To2020 = [
      { page: 1, pages: 1, per_page: 20000, total: 4, sourceid: '63', lastupdated: '2020-09-21' },
      [
        {
          indicator: { id: 'HD.HCI.OVRL', value: 'Human Capital Index (HCI) (scale 0-1)' },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2020',
          value: 0.701764345169067,
          unit: '',
          obs_status: '',
          decimal: 1,
        },
        {
          indicator: { id: 'HD.HCI.OVRL', value: 'Human Capital Index (HCI) (scale 0-1)' },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2019',
          value: null,
          unit: '',
          obs_status: '',
          decimal: 1,
        },
        {
          indicator: { id: 'HD.HCI.OVRL', value: 'Human Capital Index (HCI) (scale 0-1)' },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2018',
          value: 0.713683247566223,
          unit: '',
          obs_status: '',
          decimal: 1,
        },
        {
          indicator: { id: 'HD.HCI.OVRL', value: 'Human Capital Index (HCI) (scale 0-1)' },
          country: { id: 'US', value: 'United States' },
          countryiso3code: 'USA',
          date: '2017',
          value: 0.762,
          unit: '',
          obs_status: '',
          decimal: 1,
        },
      ],
    ];
    serve({ data: () => hci2017To2020 });

    const page1 = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'WLD;1W;USA',
      date_range: '2017:2020',
      page: 1,
    });
    expect(page1.isError).toBeFalsy();
    const page1Notice = (page1.structuredContent as { notice?: string }).notice ?? '';
    expect(page1Notice).toBe('No observations returned for WLD.');
    expect(textOf(page1)).toContain('No observations returned for WLD.');

    const lowerFirst = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: '1w;WLD;USA',
      date_range: '2017:2020',
      page: 1,
    });
    expect((lowerFirst.structuredContent as { notice?: string }).notice).toBe(
      'No observations returned for 1w.',
    );

    // Cold past-end page: pageRows is empty, so checkDataCoverage lazily loads /v2/country once.
    fetchMock.mockClear();
    initWorldBankApiService({} as never, createInMemoryStorage());
    const pastEnd = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'WLD;1W;USA',
      date_range: '2017:2020',
      page: 2,
    });
    expect(pastEnd.isError).toBeFalsy();
    const pastEndNotice = (pastEnd.structuredContent as { notice?: string }).notice ?? '';
    expect(pastEndNotice).toContain('Page 2 is past the end');
    expect(pastEndNotice).toContain('No observations returned for WLD.');
    expect(pastEndNotice).not.toContain('WLD, 1W');
    expect(textOf(pastEnd)).toContain('No observations returned for WLD.');
    expect(urls().filter((u) => new URL(u).pathname === '/v2/country')).toHaveLength(1);

    // mrv with mixed ISO3+ISO2 aggregate pair
    const mrvRes = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'WLD;1W;USA',
      mrv: 1,
    });
    expect((mrvRes.structuredContent as { notice?: string }).notice).toBe(
      'No observations returned for WLD.',
    );

    // mrnev missingLatestCodes when WLD/1W has only null rows (cold empty selection)
    fetchMock.mockClear();
    initWorldBankApiService({} as never, createInMemoryStorage());
    serve({
      data: () => page([row('1W', 'WLD', 'World', null)]),
    });
    const mrnevNullOnly = await call({
      countries: 'WLD;1W',
      mrnev: 1,
    });
    expect(mrnevNullOnly.isError).toBeFalsy();
    const mrnevNotice = (mrnevNullOnly.structuredContent as { notice?: string }).notice ?? '';
    expect(mrnevNotice).toContain('No non-null value selected for WLD.');
    expect(mrnevNotice).not.toContain('WLD, 1W');
    expect(textOf(mrnevNullOnly)).toContain('No non-null value selected for WLD.');
    expect(urls().filter((u) => new URL(u).pathname === '/v2/country')).toHaveLength(1);
  });

  it('deduplicates uncoveredCountries on source_id 63 with singular wording for one canonical economy and plural for two', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/v2/country') return Response.json(LISTING);
      if (url.pathname === '/v2/source/63') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [{ id: '63', name: 'Human Capital Index' }],
        ]);
      }
      if (url.pathname === '/v2/source/63/indicator/HD.HCI.OVRL') {
        return Response.json([
          { page: 1, pages: 1, per_page: 50, total: 1 },
          [
            {
              id: 'HD.HCI.OVRL',
              name: 'Human Capital Index (HCI) (scale 0-1)',
              source: { id: '63', value: 'Human Capital Index' },
            },
          ],
        ]);
      }
      if (url.pathname === '/v2/sources/63/concepts') {
        return Response.json({
          source: [
            {
              id: '63',
              name: 'Human Capital Index',
              concept: [{ id: 'Country' }, { id: 'Series' }, { id: 'Time' }],
            },
          ],
        });
      }
      if (url.pathname === '/v2/sources/63/country') {
        return Response.json({
          pages: 1,
          source: [{ concept: [{ variable: [{ id: 'USA', value: 'United States' }] }] }],
        });
      }
      if (url.pathname === '/v2/sources/63/time') {
        return Response.json({
          pages: 1,
          source: [{ concept: [{ variable: [{ id: 'YR2020', value: '2020' }] }] }],
        });
      }
      if (url.pathname.startsWith('/v2/sources/63/country/USA/series/HD.HCI.OVRL')) {
        return Response.json({
          pages: 1,
          source: {
            id: '63',
            name: 'Human Capital Index',
            data: [
              {
                variable: [
                  { concept: 'Country', id: 'USA', value: 'United States' },
                  { concept: 'Series', id: 'HD.HCI.OVRL', value: 'Human Capital Index' },
                  { concept: 'Time', id: 'YR2020', value: '2020' },
                ],
                value: 0.701764345169067,
              },
            ],
          },
        });
      }
      throw new Error(`unmocked fetch: ${url.href}`);
    });

    const singleCanonical = await runToolContract(
      worldbankGetData,
      {
        source_id: '63',
        indicator_id: 'HD.HCI.OVRL',
        countries: 'WLD;1W;USA',
        date_range: '2017:2020',
      },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(singleCanonical.isError).toBeFalsy();
    const singularExpected =
      'Human Capital Index (source 63) publishes no data for WLD, so that code was left out of the query.';
    expect((singleCanonical.structuredContent as { notice?: string }).notice).toBe(
      singularExpected,
    );
    expect(textOf(singleCanonical)).toContain(singularExpected);

    // Other side of pluralization rule: two distinct canonical uncovered economies keep plural wording.
    const twoCanonical = await runToolContract(
      worldbankGetData,
      {
        source_id: '63',
        indicator_id: 'HD.HCI.OVRL',
        countries: 'WLD;1W;HIC;USA',
        date_range: '2017:2020',
      },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(twoCanonical.isError).toBeFalsy();
    const pluralExpected =
      'Human Capital Index (source 63) publishes no data for WLD, HIC, so those codes were left out of the query.';
    expect((twoCanonical.structuredContent as { notice?: string }).notice).toBe(pluralExpected);
    expect(textOf(twoCanonical)).toContain(pluralExpected);
  });

  it('deduplicates WLD;1W on multi-page and past-end no-date reads (missingCodesFromSource) with zero extra requests', async () => {
    serve({
      data: (_codes, _id, url) => {
        const p = Number(url.searchParams.get('page') ?? '1');
        return [
          { page: p, pages: 4, per_page: 2, total: 8, sourceid: '63', lastupdated: '2020-09-21' },
          p === 1 ? [row('IN', 'IND', 'India', 0.49), row('US', 'USA', 'United States', 0.7)] : [],
        ];
      },
      sourceCountries: (sourceId) => ({
        pages: 1,
        source: [
          {
            id: sourceId,
            concept: [
              {
                id: 'Country',
                variable: [
                  { id: 'IND', value: 'India' },
                  { id: 'USA', value: 'United States' },
                ],
              },
            ],
          },
        ],
      }),
    });

    const page1 = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'USA;WLD;1W;IND',
      noScope: true,
      per_page: 2,
      page: 1,
    });
    const page10 = await call({
      indicator_id: 'HD.HCI.OVRL',
      countries: 'USA;1w;WLD;IND',
      noScope: true,
      per_page: 2,
      page: 10,
    });

    expect(page1.isError).toBeFalsy();
    expect((page1.structuredContent as { notice?: string }).notice).toBe(
      'No observations returned for WLD.',
    );
    expect(textOf(page1)).toContain('No observations returned for WLD.');

    expect(page10.isError).toBeFalsy();
    const p10Notice = (page10.structuredContent as { notice?: string }).notice ?? '';
    expect(p10Notice).toContain('Page 10 is past the end');
    expect(p10Notice).toContain('No observations returned for 1w.');
    expect(p10Notice).not.toContain('1w, WLD');
    expect(textOf(page10)).toContain('No observations returned for 1w.');

    expect(urls().filter((u) => new URL(u).pathname.includes('/indicator/'))).toHaveLength(2);
    expect(urls().filter((u) => new URL(u).pathname === '/v2/sources/63/country')).toHaveLength(1);
    expect(urls().filter((u) => new URL(u).pathname === '/v2/country')).toHaveLength(1);
  });

  it('degrades cleanly to raw dedup when optional /v2/country fails for mixed-length missing codes and propagates caller abort', async () => {
    for (const listingResponse of [
      () => new Response('Server error', { status: 500 }),
      () => Response.json([{ message: [INVALID_VALUE] }]),
      () => Response.json([{ page: 0, pages: 0, per_page: 0, total: 0 }, []]),
      () => Response.json({}),
      () => Response.json([]),
      () => Response.json(null),
      () => Response.json('oops'),
      () => Response.json([null, []]),
      () => Response.json([{ page: 1, pages: 1, per_page: 10000, total: 1 }, {}]),
    ]) {
      fetchMock.mockClear();
      initWorldBankApiService({} as never, createInMemoryStorage());
      serve({
        data: () => [
          {
            page: 1,
            pages: 1,
            per_page: 20000,
            total: 1,
            sourceid: '2',
            lastupdated: '2026-12-16',
          },
          [row('US', 'USA', 'United States', 100)],
        ],
        listing: listingResponse,
      });

      const degraded = await call({
        indicator_id: 'NY.GDP.MKTP.CD',
        countries: 'US;USA',
        date_range: '1800:1805',
      });
      expect(degraded.isError).toBeFalsy();
      const notice = (degraded.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('No observations returned for US, USA.');
      expect(textOf(degraded)).toContain('No observations returned for US, USA.');
      expect(urls().filter((u) => new URL(u).pathname === '/v2/country')).toHaveLength(1);
    }

    // Malformed page 2 on multi-page optional /v2/country degrades cleanly.
    fetchMock.mockClear();
    initWorldBankApiService({} as never, createInMemoryStorage());
    let countryPageCalls = 0;
    serve({
      data: () => [
        { page: 1, pages: 1, per_page: 20000, total: 1, sourceid: '2', lastupdated: '2026-12-16' },
        [row('US', 'USA', 'United States', 100)],
      ],
      listing: () => {
        countryPageCalls++;
        return countryPageCalls === 1
          ? Response.json([{ page: 1, pages: 2, per_page: 10000, total: 2 }, [ENTITIES[0]]])
          : Response.json({});
      },
    });
    const badPage2 = await call({
      indicator_id: 'NY.GDP.MKTP.CD',
      countries: 'US;USA',
      date_range: '1800:1805',
    });
    expect(badPage2.isError).toBeFalsy();
    expect((badPage2.structuredContent as { notice?: string }).notice).toContain(
      'No observations returned for US, USA.',
    );

    // Malformed JSON 200 payloads on optional /v2/sources/{s}/country degrade cleanly (0 TypeError).
    for (const sourcePayload of [
      {},
      [],
      null,
      'oops',
      { pages: 'bad', source: [] },
      { pages: -1, source: [] },
    ]) {
      fetchMock.mockClear();
      initWorldBankApiService({} as never, createInMemoryStorage());
      serve({
        data: () => [
          { page: 1, pages: 5, per_page: 5, total: 22, sourceid: '63', lastupdated: '2020-09-21' },
          [row('IN', 'IND', 'India', 0.49)],
        ],
        sourceCountries: () => Response.json(sourcePayload),
      });
      const sourceDegraded = await call({
        indicator_id: 'HD.HCI.OVRL',
        countries: 'USA;WLD;IND',
        noScope: true,
        per_page: 5,
        page: 1,
      });
      expect(sourceDegraded.isError).toBeFalsy();
      expect((sourceDegraded.structuredContent as { notice?: string }).notice).toBeUndefined();
    }

    // Caller abort during optional dedup lookup always propagates.
    fetchMock.mockClear();
    initWorldBankApiService({} as never, createInMemoryStorage());
    const controller = new AbortController();
    const cause = serviceUnavailable('Client disconnected');
    serve({
      data: () => [
        { page: 1, pages: 1, per_page: 20000, total: 1, sourceid: '2', lastupdated: '2026-12-16' },
        [row('US', 'USA', 'United States', 100)],
      ],
      listing: () => {
        controller.abort(cause);
        return Response.json(LISTING);
      },
    });
    await expect(
      getWorldBankApiService().getData(
        {
          indicatorId: 'NY.GDP.MKTP.CD',
          countries: 'US;USA',
          dateRange: '1800:1805',
          page: 1,
          perPage: 50,
        },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(cause);
  });
});
