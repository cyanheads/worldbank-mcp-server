/**
 * @fileoverview worldbank_get_poverty end to end over its real services, with
 * only the network stubbed: how each requested code is resolved and routed —
 * ISO2 codes through the country index, aggregate codes to PIP's group
 * aggregates, model-estimate-only economies to the all-economy response — how
 * `MRV` resolves, how rows from several upstream requests merge into one
 * paginated list, and what a surveyed year returns when its gap-filled request
 * fails. The fake answers each upstream request from fixed fixtures and never
 * builds rows out of the request it was sent, and any request it does not
 * recognize fails the test.
 * @module tests/tools/worldbank-get-poverty-routing.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { worldbankGetPoverty } from '@/mcp-server/tools/definitions/worldbank-get-poverty.tool.js';
import { initPipService } from '@/services/pip/pip-service.js';
import { initWorldBankApiService } from '@/services/worldbank/worldbank-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiBaseUrl: 'https://api.worldbank.org/v2',
    pipBaseUrl: 'https://api.worldbank.org/pip/v1',
    projectsBaseUrl: 'https://search.worldbank.org/api/v3',
    defaultPerPage: 50,
    catalogCacheTtlMs: 60_000,
  }),
}));

// ─── Upstream fixtures ────────────────────────────────────────────────────────

const VERSIONS = [
  {
    version: '20260922_2021_01_02_PROD',
    release_version: '20260922',
    ppp_version: '2021',
    identity: 'PROD',
  },
  {
    version: '20260922_2017_01_02_PROD',
    release_version: '20260922',
    ppp_version: '2017',
    identity: 'PROD',
  },
];

/** `/aux?table=regions` as release 20260922 publishes it. */
const REGIONS = [
  ['AFE', 'Eastern and Southern Africa', 'africa_split'],
  ['AFW', 'Western and Central Africa', 'africa_split'],
  ['FCVN', 'Not-fragile', 'fcv'],
  ['FCVY', 'Fragile', 'fcv'],
  ['BLND', 'Blend', 'ida'],
  ['IBRD', 'IBRD', 'ida'],
  ['IDA', 'IDA', 'ida'],
  ['REST', 'Rest of the world', 'ida'],
  ['HIC', 'High income', 'incgroup'],
  ['LIC', 'Low income', 'incgroup'],
  ['LMIC', 'Lower middle income', 'incgroup'],
  ['UMIC', 'Upper middle income', 'incgroup'],
  ['EAS', 'East Asia & Pacific', 'region'],
  ['ECS', 'Europe & Central Asia', 'region'],
  ['LCN', 'Latin America & Caribbean', 'region'],
  ['MEA', 'Middle East, North Africa, Afghanistan & Pakistan', 'region'],
  ['NAC', 'North America', 'region'],
  ['SAS', 'South Asia', 'region'],
  ['SSF', 'Sub-Saharan Africa', 'region'],
  ['EAP', 'East Asia & Pacific', 'regionpcn'],
  ['ECA', 'Europe & Central Asia', 'regionpcn'],
  ['LAC', 'Latin America & Caribbean', 'regionpcn'],
  ['MNA', 'Middle East & North Africa', 'regionpcn'],
  ['OHI', 'Other High Income Countries', 'regionpcn'],
  ['SAR', 'South Asia', 'regionpcn'],
  ['SSA', 'Sub-Saharan Africa', 'regionpcn'],
  ['WLD', 'World', 'world'],
].map(([region_code, region, grouping_type]) => ({ region_code, region, grouping_type }));

/** Surveyed economies in these fixtures — the ones `/pip` accepts by code. */
const SURVEYED = ['ARG', 'BGD', 'BOL', 'CHN', 'IND', 'KEN', 'NGA', 'NPL', 'PHL', 'SSD', 'USA'];

/** Economies PIP publishes only as model estimates: in `country=all`, never accepted by code. */
const MODEL_ONLY = ['AFG', 'GUM'];

/** `country`'s accepted values in a `/pip` 404: `ALL`, every aggregate code, and the surveyed economies. */
const PIP_COUNTRY_VALUES = ['ALL', ...REGIONS.map((r) => r.region_code), ...SURVEYED];

/** `/aux?table=country_list`: every economy PIP publishes, model-estimate-only ones included. */
const COUNTRY_LIST = [...SURVEYED, ...MODEL_ONLY].map((country_code) => ({
  country_code,
  country_name: `Economy ${country_code}`,
}));

/** The World Bank country listing behind two-character code resolution. */
const WB_COUNTRIES = [
  ['BGD', 'BD', 'SAS'],
  ['NPL', 'NP', 'SAS'],
  ['IND', 'IN', 'SAS'],
  ['AFG', 'AF', 'SAS'],
  ['NGA', 'NG', 'SSF'],
  ['KEN', 'KE', 'SSF'],
  ['GUM', 'GU', 'EAS'],
  ['SSF', 'ZG', 'NA'],
  ['WLD', '1W', 'NA'],
  ['HIC', 'XD', 'NA'],
  ['LMC', 'XN', 'NA'],
  ['SSA', 'ZF', 'NA'],
  ['ARB', '1A', 'NA'],
  ['IDA', 'XG', 'NA'],
  ['IDX', 'XI', 'NA'],
  ['IDB', 'XH', 'NA'],
  ['IBD', 'XF', 'NA'],
].map(([id, iso2Code, region]) => ({
  id,
  iso2Code,
  name: `Entity ${id}`,
  region: { id: region, value: '' },
  incomeLevel: { id: region === 'NA' ? 'NA' : 'LMC', value: '' },
}));

/** A survey-derived `/pip` row: the distributional block is present. */
function surveyRow(countryCode: string, reportingYear: number, overrides = {}) {
  return {
    region_name: 'Sub-Saharan Africa',
    region_code: 'SSA',
    country_name: `Economy ${countryCode}`,
    country_code: countryCode,
    reporting_year: reportingYear,
    reporting_level: 'national',
    survey_acronym: 'LSS',
    survey_year: reportingYear,
    welfare_type: 'consumption',
    survey_comparability: 1,
    comparable_spell: String(reportingYear),
    poverty_line: 3,
    headcount: 0.3419,
    poverty_gap: 0.1,
    poverty_severity: 0.05,
    watts: 0.13,
    mean: 5.2,
    median: 3.9,
    mld: 0.23,
    gini: 0.351,
    polarization: 0.29,
    decile1: 0.03,
    decile2: 0.04,
    decile3: 0.05,
    decile4: 0.06,
    decile5: 0.07,
    decile6: 0.08,
    decile7: 0.1,
    decile8: 0.12,
    decile9: 0.16,
    decile10: 0.29,
    reporting_pop: 196_000_000,
    is_interpolated: false,
    estimation_type: 'survey',
    ...overrides,
  };
}

/** A gap-filled `/pip` row: poverty measures present, distributional block null. */
function estimateRow(countryCode: string, reportingYear: number, overrides = {}) {
  return {
    ...surveyRow(countryCode, reportingYear),
    survey_acronym: null,
    survey_year: null,
    survey_comparability: null,
    comparable_spell: null,
    median: null,
    mld: null,
    gini: null,
    polarization: null,
    decile1: null,
    decile2: null,
    decile3: null,
    decile4: null,
    decile5: null,
    decile6: null,
    decile7: null,
    decile8: null,
    decile9: null,
    decile10: null,
    headcount: 0.4,
    is_interpolated: true,
    estimation_type: 'extrapolation',
    ...overrides,
  };
}

/**
 * A surveyed year as each pass answers it: the survey row, or its gap-filled
 * twin at the same grain when `params` asks for gap-filling.
 */
function surveyedYear(params: URLSearchParams, countryCode: string, reportingYear: number) {
  return params.get('fill_gaps') === 'false'
    ? surveyRow(countryCode, reportingYear)
    : estimateRow(countryCode, reportingYear);
}

/** A `/pip-grp` row, as PIP publishes an aggregate. */
function groupRow(code: string, name: string, reportingYear: number, overrides = {}) {
  return {
    region_code: code,
    region_name: name,
    reporting_year: reportingYear,
    poverty_line: 3,
    reporting_pop: 1_229_000_000,
    headcount: 0.4562,
    poverty_gap: 0.19,
    poverty_severity: 0.1,
    watts: 0.29,
    mean: 4.8,
    spr: 0.49,
    pg: 11.2,
    pop_in_poverty: 560_000_000,
    estimate_type: 'actual',
    ...overrides,
  };
}

/** PIP's 404 body rejecting `country`, carrying its accepted values. */
const COUNTRY_REJECTION = JSON.stringify({
  error: ['Invalid query arguments have been submitted.'],
  details: {
    country: {
      msg: ['You supplied an invalid value for country. Please use one of the valid values.'],
      valid: PIP_COUNTRY_VALUES,
    },
  },
});

// ─── Network fake ─────────────────────────────────────────────────────────────

const fetchMock = vi.fn<typeof fetch>();

/** Every URL requested so far, in order. */
function requested(): URL[] {
  return fetchMock.mock.calls.map(
    ([input]) => new URL(String(input instanceof Request ? input.url : input)),
  );
}

function requestsTo(path: string): URL[] {
  return requested().filter((url) => url.pathname.endsWith(path));
}

/** `/pip` data requests, in order. */
const pipRequests = () => requestsTo('/pip/v1/pip');
/** `/pip-grp` requests, in order. */
const groupRequests = () => requestsTo('/pip/v1/pip-grp');

/** Rows to answer a request with, a whole response (an upstream failure), or `undefined` when unexpected. */
type Fixture = (params: URLSearchParams) => unknown[] | Response | undefined;

/**
 * Answer the reference endpoints from the fixtures above, `/pip` from `pip`,
 * and `/pip-grp` from `groups`. `/pip` rejects any code outside its accepted
 * list with the 404 PIP sends, and `/pip-grp` rejects an economy code with the
 * 400 PIP sends. A fixture returning `undefined` means the test did not expect
 * that request. With `regionsDown`, the regions table answers HTTP 503.
 */
function serve(
  pip: Fixture,
  groups: Fixture = () => undefined,
  { regionsDown = false }: { regionsDown?: boolean } = {},
) {
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const params = url.searchParams;
    const path = url.pathname;

    if (path === '/v2/country') {
      return Response.json([
        { page: 1, pages: 1, per_page: 10_000, total: WB_COUNTRIES.length },
        WB_COUNTRIES,
      ]);
    }
    if (path === '/pip/v1/versions') return Response.json(VERSIONS);
    if (path === '/pip/v1/aux' && params.get('table') === 'regions') {
      return regionsDown
        ? new Response('{"error":["Internal Server Error"]}', { status: 503 })
        : Response.json(REGIONS);
    }
    if (path === '/pip/v1/aux' && params.get('table') === 'country_list') {
      return Response.json(COUNTRY_LIST);
    }
    if (path === '/pip/v1/pip') {
      const codes = (params.get('country') ?? '').split(',');
      if (codes.some((code) => !PIP_COUNTRY_VALUES.includes(code.toUpperCase()))) {
        return new Response(COUNTRY_REJECTION, { status: 404 });
      }
      const rows = pip(params);
      if (rows instanceof Response) return rows;
      if (rows) return Response.json(rows);
    }
    if (path === '/pip/v1/pip-grp') {
      const codes = (params.get('country') ?? '').split(',');
      if (codes.some((code) => !REGIONS.some((r) => r.region_code === code))) {
        return new Response('{"error":["Invalid query arguments have been submitted."]}', {
          status: 400,
        });
      }
      const rows = groups(params);
      if (rows instanceof Response) return rows;
      if (rows) return Response.json(rows);
    }
    throw new Error(`unmocked fetch: ${url}`);
  });
}

type Structured = {
  estimates: Array<Record<string, unknown>>;
  appliedFilters: Record<string, unknown>;
  totalCount: number;
  totalPages: number;
  currentPage: number;
  notice?: string;
};

/** The structured result and the whole content[] text of a successful call. */
async function call(input: Record<string, unknown>) {
  const result = await runToolContract(worldbankGetPoverty, input as never);
  const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
  if (result.isError) throw new Error(`tool failed: ${text}`);
  return { structured: result.structuredContent as Structured, text };
}

/** The error envelope and the whole content[] text of a failed call. */
async function failure(input: Record<string, unknown>) {
  const result = await runToolContract(worldbankGetPoverty, input as never);
  expect(result.isError).toBe(true);
  const error = (
    result.structuredContent as {
      error: { code: number; message: string; data: Record<string, unknown> };
    }
  ).error;
  const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
  return { error, text };
}

/** `[code, year, estimationType]` per estimate — the shape most assertions compare. */
const summary = (structured: Structured) =>
  structured.estimates.map((row) => [row.countryCode, row.reportingYear, row.estimationType]);

describe('worldbank_get_poverty routing', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', fetchMock);
    initPipService({} as never, createInMemoryStorage());
    initWorldBankApiService({} as never, createInMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ─── Surveyed economies, one year ─────────────────────────────────────────

  it.each([
    [undefined, 3, 0.4645],
    [6.953, 6.95, 0.8747],
  ])(
    'uses the default or fixed poverty line %s without a population share',
    async (line, applied, headcount) => {
      serve(() => [surveyRow('KEN', 2021, { poverty_line: applied, headcount })]);
      const { structured, text } = await call({
        countries: 'KEN',
        year: '2021',
        fill_gaps: false,
        ...(line === undefined ? {} : { poverty_line: line }),
      });

      const params = pipRequests()[0]?.searchParams;
      expect(params?.get('povline')).toBe(line === undefined ? null : String(line));
      expect(params?.has('popshare')).toBe(false);
      expect(structured.estimates[0]).toMatchObject({ povertyLine: applied, headcount });
      expect(structured.appliedFilters).not.toHaveProperty('populationShare');
      expect(text).toContain(`**povertyLine:** ${applied}/day PPP`);
      expect(text).not.toContain('population_share=');
      if (line === undefined) {
        expect(structured.appliedFilters).not.toHaveProperty('povertyLine');
        expect(text).not.toContain('poverty_line=');
      } else {
        expect(structured.appliedFilters.povertyLine).toBe(line);
        expect(text).toContain(`poverty_line=${line}`);
      }
    },
  );

  it.each([
    ['2021', 2.7459, 0.3999, 'survey', null],
    ['2024', 2.8599, 0.4, 'extrapolation', 'projection'],
  ])(
    'returns the inverse poverty threshold for %s on both surfaces',
    async (year, line, headcount, estimationType, estimateType) => {
      serve((params) => {
        if (params.get('fill_gaps') === 'true') {
          return [
            estimateRow('KEN', Number(year), {
              poverty_line: line,
              headcount: 0.4,
              estimate_type: estimateType,
            }),
          ];
        }
        return year === '2021' ? [surveyRow('KEN', 2021, { poverty_line: line, headcount })] : [];
      });
      const { structured, text } = await call({ countries: 'KEN', year, population_share: 0.4 });

      expect(
        pipRequests().map(({ searchParams }) => [
          searchParams.get('fill_gaps'),
          searchParams.get('popshare'),
          searchParams.get('povline'),
          searchParams.get('version'),
        ]),
      ).toEqual([
        ['false', '0.4', null, '20260922_2021_01_02_PROD'],
        ['true', '0.4', null, '20260922_2021_01_02_PROD'],
      ]);
      expect(structured.estimates).toEqual([
        expect.objectContaining({ povertyLine: line, headcount, estimationType, estimateType }),
      ]);
      expect(structured.appliedFilters).toMatchObject({ populationShare: 0.4 });
      expect(structured.appliedFilters).not.toHaveProperty('povertyLine');
      expect(text).toContain(`**povertyLine:** ${line}/day PPP`);
      expect(text).toContain(`**headcount:** ${headcount} |`);
      expect(text).toContain('population_share=0.4');
    },
  );

  it.each([0, 1, -0.2, 1.2, '0.4'])('rejects invalid population_share %s', async (share) => {
    const { error, text } = await failure({ countries: 'KE', population_share: share });
    expect(error.data).toMatchObject({ reason: 'invalid_arguments' });
    expect(text).toContain('population_share');
    expect(requested()).toHaveLength(0);
  });

  it('caches each population share separately on the same country and year', async () => {
    serve((params) => [
      surveyRow(
        'KEN',
        2021,
        params.get('popshare') === '0.2'
          ? { poverty_line: 2.0475, headcount: 0.1999 }
          : { poverty_line: 2.7459, headcount: 0.3999 },
      ),
    ]);
    const values = [];
    for (const share of [0.2, 0.4, 0.2]) {
      const { structured } = await call({
        countries: 'KEN',
        year: '2021',
        fill_gaps: false,
        population_share: share,
      });
      const row = structured.estimates[0];
      values.push([row?.povertyLine, row?.headcount]);
    }
    expect(values).toEqual([
      [2.0475, 0.1999],
      [2.7459, 0.3999],
      [2.0475, 0.1999],
    ]);
    expect(pipRequests().map((url) => url.searchParams.get('popshare'))).toEqual(['0.2', '0.4']);
  });

  it('rejects a population share paired with a zero poverty line before an ISO2 lookup', async () => {
    const { error, text } = await failure({
      countries: 'KE',
      population_share: 0.4,
      poverty_line: 0,
    });
    expect(error.data).toMatchObject({ reason: 'invalid_params', retryable: false });
    expect(text).toContain('Recovery:');
    expect(text).toContain('Choose population_share for a threshold or poverty_line for a share.');
    expect(requested()).toHaveLength(0);
  });

  it.each([['SSF'], [['KEN', 'SSF']], [['KEN', 'ZG']]])(
    'rejects a population share with aggregate selection %j',
    async (countries) => {
      serve(() => undefined);
      const { error, text } = await failure({ countries, population_share: 0.4 });
      expect(error.data).toMatchObject({
        reason: 'aggregate_filter_conflict',
        parameters: ['population_share'],
        countryCodes: 'SSF',
        retryable: false,
      });
      expect(text).toContain('Recovery:');
      expect(text).toContain('population_share');
      expect([...pipRequests(), ...groupRequests()]).toHaveLength(0);
    },
  );

  it('echoes a population share on an empty result, a maximum-sized page, and a page past the end', async () => {
    serve((params) =>
      params.get('year') === '2024'
        ? []
        : Array.from({ length: 1001 }, (_, index) => surveyRow('KEN', 1000 + index)),
    );
    const input = { countries: 'KEN', population_share: 0.4, fill_gaps: false };
    for (const [options, count, notice] of [
      [{ year: '2024' }, 0, 'No estimates returned.'],
      [{ per_page: 1000 }, 1000, 'per_page=1000'],
      [{ per_page: 1000, page: 3 }, 0, 'Page 3 is past the end'],
    ] as const) {
      const { structured, text } = await call({ ...input, ...options });
      expect(structured.estimates).toHaveLength(count);
      expect(structured.appliedFilters.populationShare).toBe(0.4);
      expect(text).toContain('population_share=0.4');
      expect(text).toContain(notice);
    }
  });

  it('answers a surveyed year with its survey row in place of the gap-filled twin, and no gap-filled notice', async () => {
    // Release 20260922, PPP 2021: USA 2022 is 0.014 in the survey series, 0.0132 gap-filled.
    serve((params) =>
      params.get('country') === 'USA' && params.get('year') === '2022'
        ? params.get('fill_gaps') === 'false'
          ? [surveyRow('USA', 2022, { welfare_type: 'income', headcount: 0.014, gini: 0.417 })]
          : [
              estimateRow('USA', 2022, {
                welfare_type: 'income',
                headcount: 0.0132,
                estimation_type: 'survey',
              }),
            ]
        : undefined,
    );
    const { structured, text } = await call({ countries: 'USA', year: '2022' });

    expect(structured.estimates).toEqual([
      expect.objectContaining({ headcount: 0.014, gini: 0.417, estimationType: 'survey' }),
    ]);
    expect(pipRequests().map((url) => url.searchParams.get('fill_gaps'))).toEqual([
      'false',
      'true',
    ]);
    expect(groupRequests()).toHaveLength(0);
    expect(requested().some((url) => url.searchParams.get('country') === 'all')).toBe(false);
    expect(requestsTo('/v2/country')).toHaveLength(0);
    expect(structured.appliedFilters.countries).toBe('USA');
    expect(structured.notice).toBeUndefined();
    expect(text).toContain('Economy USA (USA) — 2022, national');
    expect(text).toContain('**headcount:** 0.014 |');
    expect(text).not.toContain('0.0132');
    expect(text).not.toMatch(/gap-filled/);
  });

  it("returns a surveyed year's national estimate beside its urban-only survey row, on both surfaces", async () => {
    // Release 20260922, PPP 2021: BOL's 1990 survey covers urban areas only.
    serve((params) => {
      if (params.get('country') !== 'BOL' || params.get('year') !== '1990') return;
      return params.get('fill_gaps') === 'false'
        ? [
            surveyRow('BOL', 1990, {
              reporting_level: 'urban',
              welfare_type: 'income',
              headcount: 0.0582,
              gini: 0.4204,
            }),
          ]
        : [estimateRow('BOL', 1990, { welfare_type: 'income', headcount: 0.2204 })];
    });
    const { structured, text } = await call({ countries: 'BOL', year: '1990' });

    expect(
      structured.estimates.map((row) => [
        row.reportingLevel,
        row.welfareType,
        row.headcount,
        row.estimationType,
        row.gini,
      ]),
    ).toEqual([
      ['national', 'income', 0.2204, 'extrapolation', null],
      ['urban', 'income', 0.0582, 'survey', 0.4204],
    ]);
    expect(structured.totalCount).toBe(2);
    expect(structured.notice).toMatch(/Some rows are gap-filled/);
    expect(text).toContain('Economy BOL (BOL) — 1990, national');
    expect(text).toContain('Economy BOL (BOL) — 1990, urban');
    expect(text).toContain('**headcount:** 0.2204 |');
    expect(text).toContain('**gini:** 0.4204 |');
    expect(text).toContain('Some rows are gap-filled');
  });

  it('asks no reference table again once the regions table is cached', async () => {
    serve((params) => (params.get('country') === 'NGA' ? [surveyRow('NGA', 2018)] : undefined));
    await call({ countries: 'NGA', year: '2018' });
    const before = requested().length;
    // Another year, so the passes themselves are not answered from the held responses.
    await call({ countries: 'NGA', year: '2019' });

    // The survey request and the gap-filled one beside it, and nothing else.
    const second = requested().slice(before);
    expect(second.map((url) => url.pathname)).toEqual(['/pip/v1/pip', '/pip/v1/pip']);
  });

  // ─── The gap-filled pass failing ──────────────────────────────────────────

  /**
   * Hold every gap-filled `/pip` request open until its signal aborts — the
   * per-attempt timeout, the service abandoning it, or the caller — and reject
   * it then with the abort reason, as `fetch` does. `started` resolves when the
   * first is in flight.
   */
  function holdGapFilled() {
    const serveRest = fetchMock.getMockImplementation() as typeof fetch;
    const started = Promise.withResolvers<void>();
    fetchMock.mockImplementation((input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname !== '/pip/v1/pip' || url.searchParams.get('fill_gaps') !== 'true') {
        return serveRest(input, init);
      }
      started.resolve();
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => reject(signal?.reason), { once: true });
      });
    });
    return { started: started.promise };
  }

  /** Run `pending` to completion under fake timers, stepping past retry backoffs and timeouts. */
  async function settle<T>(pending: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let settled = false;
      const run = pending().finally(() => {
        settled = true;
      });
      while (!settled) await vi.advanceTimersByTimeAsync(500);
      return await run;
    } finally {
      vi.useRealTimers();
    }
  }

  /** KEN's 2020 survey row, and nothing else, from the survey pass. */
  const kenSurvey = (params: URLSearchParams) =>
    params.get('fill_gaps') === 'false' && params.get('country') === 'KEN'
      ? [surveyRow('KEN', 2020)]
      : undefined;

  const UNAVAILABLE_NOTICE =
    /PIP did not return its gap-filled estimates for the surveyed economies, so their rows come from surveys alone\./;

  it.each([
    [
      'an HTTP 503',
      () =>
        serve((params) =>
          params.get('fill_gaps') === 'true'
            ? new Response('{"error":["Service Unavailable"]}', { status: 503 })
            : kenSurvey(params),
        ),
      // The first attempt and its one retry, both failing.
      2,
    ],
    [
      'no answer',
      () => {
        serve(kenSurvey);
        holdGapFilled();
      },
      // Abandoned 10 s after the survey rows, inside its first attempt.
      1,
    ],
  ])(
    'answers a fully surveyed year from its survey rows, with a notice, when the gap-filled request meets %s',
    async (_failure, arrange, attempts) => {
      arrange();
      const { structured, text } = await settle(() => call({ countries: 'KEN', year: '2020' }));

      expect(summary(structured)).toEqual([['KEN', 2020, 'survey']]);
      expect(structured.estimates[0]?.gini).toBe(0.351);
      expect(
        pipRequests().filter((url) => url.searchParams.get('fill_gaps') === 'true'),
      ).toHaveLength(attempts);
      expect(structured.notice).toMatch(UNAVAILABLE_NOTICE);
      expect(structured.notice).toMatch(
        /may be missing; repeat the same request in about a minute to include it\.$/,
      );
      expect(structured.notice).not.toMatch(/Some rows are gap-filled/);
      expect(text).toMatch(UNAVAILABLE_NOTICE);
      expect(text).toContain('Economy KEN (KEN) — 2020, national');
    },
  );

  it('carries the survey-only notice beside the gap-filled one when a model-estimate economy rides along', async () => {
    serve((params) => {
      if (params.get('country') === 'all' && params.get('fill_gaps') === 'true') {
        return [
          estimateRow('AFG', 2020, { estimation_type: 'CMD estimation', is_interpolated: false }),
          estimateRow('KEN', 2020),
        ];
      }
      if (params.get('country') === 'KEN' && params.get('fill_gaps') === 'true') {
        return new Response('{"error":["Internal Server Error"]}', { status: 500 });
      }
      return kenSurvey(params);
    });
    const { structured, text } = await settle(() =>
      call({ countries: ['AFG', 'KEN'], year: '2020' }),
    );

    expect(summary(structured)).toEqual([
      ['AFG', 2020, 'CMD estimation'],
      ['KEN', 2020, 'survey'],
    ]);
    expect(structured.notice).toMatch(/Some rows are gap-filled/);
    expect(structured.notice).toMatch(UNAVAILABLE_NOTICE);
    expect(text).toMatch(/Some rows are gap-filled/);
    expect(text).toMatch(UNAVAILABLE_NOTICE);
  });

  it('still fails when an economy no survey covers that year needed the gap-filled request', async () => {
    serve((params) =>
      params.get('fill_gaps') === 'true'
        ? new Response('{"error":["Service Unavailable"]}', { status: 503 })
        : params.get('country') === 'KEN,IND'
          ? [surveyRow('KEN', 2020)]
          : undefined,
    );
    const { error, text } = await settle(() =>
      failure({ countries: ['KEN', 'IND'], year: '2020' }),
    );

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'upstream_unavailable', status: 503 });
    expect(text).not.toContain('Economy KEN');
  });

  it('settles a caller abort during the gap-filled request as the cancellation, with no rows', async () => {
    serve(kenSurvey);
    const { started } = holdGapFilled();
    const controller = new AbortController();
    const pending = runToolContract(
      worldbankGetPoverty,
      { countries: 'KEN', year: '2020' },
      { context: { signal: controller.signal } },
    );
    // A call that never asks for gap-filled estimates settles first and fails below.
    await Promise.race([started, pending]);
    controller.abort();
    const result = await pending;

    expect(result.isError).toBe(true);
    const structured = result.structuredContent as {
      error: { code: number; message: string };
      estimates?: unknown;
      notice?: unknown;
    };
    expect(structured.error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(structured.error.message).toMatch(/abort/i);
    expect(structured).not.toHaveProperty('estimates');
    expect(structured).not.toHaveProperty('notice');
    const content = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(content).not.toContain('Economy KEN');
    expect(content).not.toMatch(UNAVAILABLE_NOTICE);
  });

  it('keeps MRV at the latest survey year per economy when fill_gaps is false', async () => {
    serve((params) =>
      params.get('fill_gaps') === 'false' && params.get('year') === 'MRV'
        ? [
            surveyRow('IND', 2023, { gini: 0.23 }),
            surveyRow('SSD', 2016, { gini: 0.4405, headcount: 0.765 }),
          ]
        : undefined,
    );
    const { structured } = await call({ countries: ['SSD', 'IND'], year: 'MRV', fill_gaps: false });

    expect(summary(structured)).toEqual([
      ['IND', 2023, 'survey'],
      ['SSD', 2016, 'survey'],
    ]);
    expect(structured.estimates.map((row) => row.gini)).toEqual([0.23, 0.4405]);
    expect(pipRequests()).toHaveLength(1);
    expect(structured.notice ?? '').not.toMatch(/gap-filled/);
  });

  // ─── The call deadline ────────────────────────────────────────────────────

  /**
   * Every request `match` picks waits `ms` of fake time — or forever, when `ms`
   * is undefined — before it is served as before, rejecting with its signal's
   * reason if that aborts first, as `fetch` does. The returned list records
   * each picked request and, once it fired, when its signal aborted.
   */
  function hold(match: (url: URL) => boolean, ms?: number) {
    const serveRest = fetchMock.getMockImplementation() as typeof fetch;
    const held: Array<{ url: URL; abortedAt?: number }> = [];
    fetchMock.mockImplementation((input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (!match(url)) return serveRest(input, init);
      const entry: { url: URL; abortedAt?: number } = { url };
      held.push(entry);
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener(
          'abort',
          () => {
            entry.abortedAt = Date.now();
            reject(signal.reason);
          },
          { once: true },
        );
        if (ms !== undefined) setTimeout(() => resolve(serveRest(input, init)), ms);
      });
    });
    return held;
  }

  const isPip = (url: URL, fillGaps?: 'true' | 'false') =>
    url.pathname === '/pip/v1/pip' &&
    (fillGaps === undefined || url.searchParams.get('fill_gaps') === fillGaps);

  /** BOL 2016 and KEN 2020 surveyed, IND 2020 estimated, AFG 2020 from the all-economy response. */
  const deadlineFixture = (params: URLSearchParams) => {
    const country = params.get('country');
    const survey = params.get('fill_gaps') === 'false';
    if (country === 'BOL') return [surveyedYear(params, 'BOL', 2016)];
    if (country === 'KEN') return [surveyedYear(params, 'KEN', 2020)];
    if (country === 'KEN,IND') {
      return survey
        ? [surveyRow('KEN', 2020)]
        : [estimateRow('KEN', 2020), estimateRow('IND', 2020)];
    }
    if (country === 'all') {
      return [estimateRow('AFG', 2020, { estimation_type: 'CMD estimation' })];
    }
    return;
  };
  const deadlineGroups = (params: URLSearchParams) =>
    params.get('country') === 'SSF' ? [groupRow('SSF', 'Sub-Saharan Africa', 2022)] : undefined;

  /**
   * Step fake time forward until `pending` settles, and report when it settled.
   * Fake time only moves when the test moves it, so the instant is the one the
   * deadline timer fired at, not a measurement.
   */
  async function stepUntilSettled<T>(pending: () => Promise<T>) {
    const start = Date.now();
    let settledAt: number | undefined;
    const run = pending().finally(() => {
      settledAt = Date.now();
    });
    while (settledAt === undefined) await vi.advanceTimersByTimeAsync(250);
    return { value: await run, elapsedMs: (settledAt as number) - start };
  }

  /** Run `body` with `setTimeout` and the clock faked, restoring real time after. */
  async function underFakeTime<T>(body: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      return await body();
    } finally {
      vi.useRealTimers();
    }
  }

  /** {@link stepUntilSettled} in a fake-time session of its own. */
  const settledAfter = <T>(pending: () => Promise<T>) =>
    underFakeTime(() => stepUntilSettled(pending));

  const PIP_EXPIRY =
    "The World Bank Poverty and Inequality Platform (PIP) API did not complete the request within the call's 50 s deadline.";

  it.each([
    [
      'the versions listing',
      { countries: 'BOL', year: '2016' },
      (url: URL) => url.pathname === '/pip/v1/versions',
    ],
    [
      'the regions table',
      { countries: 'BOL', year: '2016' },
      (url: URL) => url.pathname === '/pip/v1/aux' && url.searchParams.get('table') === 'regions',
    ],
    ['the survey pass', { countries: 'BOL', year: '2016' }, (url: URL) => isPip(url, 'false')],
    [
      'the survey pass with fill_gaps off',
      { countries: 'BOL', year: '2016', fill_gaps: false },
      (url: URL) => isPip(url, 'false'),
    ],
    [
      'the gap-filled pass of a shape that needs it',
      { countries: ['KEN', 'IND'], year: '2020' },
      (url: URL) => isPip(url, 'true'),
    ],
    [
      'an aggregate',
      { countries: 'SSF', year: '2022' },
      (url: URL) => url.pathname === '/pip/v1/pip-grp',
    ],
    [
      "the model-estimate path's economy list",
      { countries: 'AFG', year: '2020' },
      (url: URL) =>
        url.pathname === '/pip/v1/aux' && url.searchParams.get('table') === 'country_list',
    ],
    [
      "the model-estimate path's all-economy pass",
      { countries: 'AFG', year: '2020' },
      (url: URL) => isPip(url) && url.searchParams.get('country') === 'all',
    ],
  ])(
    'settles a call whose wait on %s never ends as upstream_timeout at the 50 s budget',
    async (_wait, input, stalled) => {
      serve(deadlineFixture, deadlineGroups);
      const held = hold(stalled);
      const { value, elapsedMs } = await settledAfter(() => failure(input));

      // Every stall outlasts the budget on its own (each attempt 90 s), so only the budget ends the call.
      expect(held.length).toBeGreaterThan(0);
      expect(held.every((request) => request.abortedAt === undefined)).toBe(true);
      expect(elapsedMs).toBe(50_000);
      expect(value.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: PIP_EXPIRY,
        data: {
          reason: 'upstream_timeout',
          retryable: true,
          budgetMs: 50_000,
          recovery: { hint: expect.stringMatching(/^The request is valid\. Repeat the same call/) },
        },
      });
      expect(value.text).toContain(PIP_EXPIRY);
      expect(value.text).toContain('Recovery: The request is valid. Repeat the same call');
    },
  );

  it('settles a call whose ISO2 country-listing lookup never ends as upstream_timeout at the 50 s budget', async () => {
    serve(deadlineFixture);
    const held = hold((url) => url.pathname === '/v2/country');
    const { value, elapsedMs } = await settledAfter(() =>
      failure({ countries: 'KE', year: '2020' }),
    );

    expect(held.length).toBeGreaterThan(0);
    expect(elapsedMs).toBe(50_000);
    expect(pipRequests()).toHaveLength(0);
    expect(value.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message:
        "The World Bank Indicators API country listing, which resolves an ISO2 code to the three-character code PIP takes, did not load within the call's 50 s deadline.",
      data: {
        reason: 'upstream_timeout',
        retryable: true,
        budgetMs: 50_000,
        countries: ['KE'],
        recovery: {
          hint: expect.stringMatching(
            /Passing each economy by its ISO3 code needs no country-listing lookup\.$/,
          ),
        },
      },
    });
  });

  it('spends one budget across the ISO2 lookup and the PIP requests after it', async () => {
    serve(deadlineFixture);
    hold((url) => url.pathname === '/v2/country', 30_000);
    hold((url) => isPip(url, 'false'));
    const { value, elapsedMs } = await settledAfter(() =>
      failure({ countries: 'KE', year: '2020' }),
    );

    expect(requestsTo('/v2/country')).toHaveLength(1);
    expect(pipRequests().map((url) => url.searchParams.get('country'))).toEqual(['KEN', 'KEN']);
    expect(elapsedMs).toBe(50_000);
    expect(value.error).toMatchObject({
      message: PIP_EXPIRY,
      data: { reason: 'upstream_timeout', countries: ['KE'] },
    });
  });

  it('answers the same call repeated after its timeout from the request that ran on, with no new request', async () => {
    serve(deadlineFixture);
    // PIP takes 55 s over the gap-filled pass: past the budget, inside its own 90 s,
    // and inside the 60 s these fixtures hold the reference listings for.
    hold((url) => isPip(url, 'true'), 55_000);
    const input = { countries: ['KEN', 'IND'], year: '2020' };

    await underFakeTime(async () => {
      const timedOut = await stepUntilSettled(() => failure(input));
      expect(timedOut.elapsedMs).toBe(50_000);
      expect(timedOut.value.error.data.reason).toBe('upstream_timeout');
      const before = requested().length;

      await vi.advanceTimersByTimeAsync(6_000);
      const repeat = await stepUntilSettled(() => call(input));
      expect(summary(repeat.value.structured)).toEqual([
        ['IND', 2020, 'extrapolation'],
        ['KEN', 2020, 'survey'],
      ]);
      expect(repeat.elapsedMs).toBe(0);
      expect(requested().slice(before)).toEqual([]);
    });
    expect(pipRequests()).toHaveLength(2);
  });

  it("runs a timed-out call's request to its own 90 s cut, without retrying the cut attempt, and holds no failure", async () => {
    serve(deadlineFixture);
    const held = hold((url) => isPip(url, 'true'));
    const input = { countries: ['KEN', 'IND'], year: '2020' };

    await underFakeTime(async () => {
      const start = Date.now();
      const { elapsedMs } = await stepUntilSettled(() => failure(input));
      expect(elapsedMs).toBe(50_000);

      await vi.advanceTimersByTimeAsync(150_000);
      expect(held).toHaveLength(1);
      expect((held[0]?.abortedAt ?? 0) - start).toBe(90_000);

      // The cut request failed, so it is not held: the same call asks again.
      await stepUntilSettled(() => failure(input));
      expect(held).toHaveLength(2);
    });
  });

  it('settles a repeat that joined a request PIP never finished as a declared upstream_timeout at its 90 s cut', async () => {
    serve(deadlineFixture);
    const held = hold((url) => isPip(url, 'true'));
    const input = { countries: ['KEN', 'IND'], year: '2020' };

    await underFakeTime(async () => {
      await stepUntilSettled(() => failure(input));
      await vi.advanceTimersByTimeAsync(5_000);
      // The repeat joins the request still running, 55 s into its 90 s.
      const repeat = await stepUntilSettled(() => failure(input));

      expect(held).toHaveLength(1);
      expect(repeat.elapsedMs).toBe(35_000);
      expect(repeat.value.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: 'PIP did not finish the request within the 90 s this server gives it.',
        data: {
          reason: 'upstream_timeout',
          retryable: true,
          countries: ['KEN', 'IND'],
          recovery: {
            hint: expect.stringMatching(/^PIP keeps nothing for a request it did not finish/),
          },
        },
      });
      expect(repeat.value.text).toContain(
        'Recovery: PIP keeps nothing for a request it did not finish',
      );
    });
  });

  it('settles a caller abort as the cancellation and leaves a concurrent identical call its answer', async () => {
    serve(deadlineFixture);
    const leaving = new AbortController();
    const serveHeld = hold((url) => isPip(url, 'true'), 5_000);
    const serveRest = fetchMock.getMockImplementation() as typeof fetch;
    // Cancel the first caller from inside the fetch, once the gap-filled request is in flight.
    fetchMock.mockImplementation((input, init) => {
      const pending = serveRest(input, init);
      if (serveHeld.length === 1) setTimeout(() => leaving.abort(new Error('caller went away')), 0);
      return pending;
    });
    const input = { countries: ['KEN', 'IND'], year: '2020' };

    const { value } = await settledAfter(() =>
      Promise.all([
        runToolContract(worldbankGetPoverty, input as never, {
          context: { signal: leaving.signal },
        }),
        runToolContract(worldbankGetPoverty, input as never),
      ]),
    );
    const [left, stayed] = value;

    expect(left.isError).toBe(true);
    expect((left.structuredContent as { error: { code: number } }).error.code).toBe(
      JsonRpcErrorCode.RequestCancelled,
    );
    expect(stayed.isError).toBeFalsy();
    expect(summary(stayed.structuredContent as Structured)).toEqual([
      ['IND', 2020, 'extrapolation'],
      ['KEN', 2020, 'survey'],
    ]);
    // One request per pass, and the shared one never saw the caller's abort.
    expect(pipRequests()).toHaveLength(2);
    expect(serveHeld.map((request) => request.abortedAt)).toEqual([undefined]);
  });

  // ─── #53: two-character codes ─────────────────────────────────────────────

  it.each([
    ['NG', ['NGA'], 'NGA'],
    [['ng'], ['NGA'], 'NGA'],
    ['NG;KEN', ['NGA', 'KEN'], 'NGA,KEN'],
    ['NG,NGA', ['NGA'], 'NGA'],
  ])('resolves %j through the country index before querying PIP', async (countries, sent, echo) => {
    serve((params) =>
      (params.get('country') ?? '').split(',').map((code) => surveyedYear(params, code, 2018)),
    );
    const { structured } = await call({ countries, year: '2018' });

    expect(pipRequests()[0]?.searchParams.get('country')).toBe(sent.join(','));
    expect(structured.appliedFilters.countries).toBe(echo);
  });

  it('fails an unmappable two-character code as country_not_found before asking PIP', async () => {
    serve(() => undefined);
    const { error, text } = await failure({ countries: 'QQ', year: '2018' });

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({ reason: 'country_not_found', retryable: false });
    expect(error.message).toContain('"QQ"');
    expect(pipRequests()).toHaveLength(0);
    expect(text).toMatch(/\(reason country_not_found · not retryable\)/);
  });

  it('routes an aggregate reached by its two-character code the way its own code routes', async () => {
    serve(
      () => undefined,
      (params) =>
        params.get('country') === 'SSF' && params.get('group_by') === 'wb'
          ? [groupRow('SSF', 'Sub-Saharan Africa', 2022)]
          : undefined,
    );
    const { structured } = await call({ countries: 'ZG', year: '2022' });

    expect(summary(structured)).toEqual([['SSF', 2022, 'actual']]);
    expect(structured.appliedFilters.countries).toBe('SSF');
    expect(pipRequests()).toHaveLength(0);
  });

  it('never loads the country index for a request with no two-character code', async () => {
    serve((params) => (params.get('country') === 'KEN' ? [surveyRow('KEN', 2021)] : undefined));
    await call({ countries: ['KEN'], year: '2021' });
    expect(requestsTo('/v2/country')).toHaveLength(0);
  });

  // ─── #52 / #58: aggregates ────────────────────────────────────────────────

  it('answers a region from /pip-grp, flagged as an aggregate, with no /pip request', async () => {
    serve(
      () => undefined,
      (params) =>
        params.get('country') === 'SSF' && params.get('group_by') === 'wb'
          ? [groupRow('SSF', 'Sub-Saharan Africa', 2022, { poverty_line: 6.85, headcount: 0.8375 })]
          : undefined,
    );
    const { structured, text } = await call({ countries: 'SSF', year: '2022', poverty_line: 6.85 });

    expect(pipRequests()).toHaveLength(0);
    const grp = groupRequests()[0];
    expect(grp?.searchParams.get('povline')).toBe('6.85');
    expect(grp?.searchParams.get('version')).toBe('20260922_2021_01_02_PROD');
    expect(structured.estimates[0]).toMatchObject({
      countryCode: 'SSF',
      countryName: 'Sub-Saharan Africa',
      isAggregate: true,
      popInPoverty: 560_000_000,
      headcount: 0.8375,
      estimationType: 'actual',
      reportingLevel: null,
      welfareType: null,
      isInterpolated: null,
      median: null,
      gini: null,
      decileShares: null,
      surveyYear: null,
    });
    expect(structured.notice).toMatch(/aggregate/i);
    expect(text).toContain('Sub-Saharan Africa (SSF) — 2022, aggregate');
    expect(text).toContain('**popInPoverty:** 560000000');
    expect(text).toContain('**isAggregate:** true');
  });

  it('merges an economy and a region into one list at one pinned version', async () => {
    serve(
      (params) =>
        params.get('country') === 'NGA' ? [surveyedYear(params, 'NGA', 2022)] : undefined,
      (params) =>
        params.get('country') === 'SSF' ? [groupRow('SSF', 'Sub-Saharan Africa', 2022)] : undefined,
    );
    const { structured } = await call({ countries: ['NGA', 'SSF'], year: '2022' });

    expect(summary(structured)).toEqual([
      ['NGA', 2022, 'survey'],
      ['SSF', 2022, 'actual'],
    ]);
    expect(structured.estimates.map((row) => row.isAggregate)).toEqual([false, true]);
    expect(structured.estimates[0]?.popInPoverty).toBeNull();
    expect(structured.appliedFilters.countries).toBe('NGA,SSF');
    expect(structured).toMatchObject({ totalCount: 2, totalPages: 1 });
    const versions = [...pipRequests(), ...groupRequests()].map((url) =>
      url.searchParams.get('version'),
    );
    expect(new Set(versions)).toEqual(new Set(['20260922_2021_01_02_PROD']));
  });

  it('moves aggregate rows to the requested PPP vintage', async () => {
    serve(
      () => undefined,
      (params) =>
        params.get('version') === '20260922_2017_01_02_PROD'
          ? [groupRow('SSF', 'Sub-Saharan Africa', 2022, { poverty_line: 2.15, headcount: 0.3807 })]
          : undefined,
    );
    const { structured } = await call({ countries: 'SSF', year: '2022', ppp_version: '2017' });
    expect(structured.estimates[0]).toMatchObject({ povertyLine: 2.15, headcount: 0.3807 });
    expect(structured.appliedFilters.pppVersion).toBe('2017');
  });

  /**
   * `queried` is the code sent to `/pip-grp`; `emitted` is the code the caller
   * sees in the row and the echo. They differ only for PIP's IDA-only group,
   * which a caller requests as IDX because IDA on input means IDA total.
   */
  it.each([
    ['LIC', 'incgroup', 'LIC', 'LIC'],
    ['LMIC', 'incgroup', 'LMIC', 'LMIC'],
    ['LMC', 'incgroup', 'LMIC', 'LMIC'],
    ['UMC', 'incgroup', 'UMIC', 'UMIC'],
    ['XN', 'incgroup', 'LMIC', 'LMIC'],
    ['IDX', 'ida', 'IDA', 'IDX'],
    ['XI', 'ida', 'IDA', 'IDX'],
    ['IDB', 'ida', 'BLND', 'BLND'],
    ['XH', 'ida', 'BLND', 'BLND'],
    ['BLND', 'ida', 'BLND', 'BLND'],
    ['IBD', 'ida', 'IBRD', 'IBRD'],
    ['XF', 'ida', 'IBRD', 'IBRD'],
    ['IBRD', 'ida', 'IBRD', 'IBRD'],
    ['REST', 'ida', 'REST', 'REST'],
    ['WLD', 'wb', 'WLD', 'WLD'],
    ['AFE', 'wb', 'AFE', 'AFE'],
  ])(
    'routes %s to /pip-grp with group_by=%s as %s, reported as %s',
    async (code, groupBy, queried, emitted) => {
      serve(
        () => undefined,
        (params) =>
          params.get('group_by') === groupBy && params.get('country') === queried
            ? [groupRow(queried, queried, 2022)]
            : undefined,
      );
      const { structured, text } = await call({ countries: code, year: '2022' });

      expect(summary(structured)).toEqual([[emitted, 2022, 'actual']]);
      expect(structured.appliedFilters.countries).toBe(emitted);
      expect(text).toContain(`(${emitted}) — 2022, aggregate`);
      expect(text).toContain(`countries=${emitted}`);
      expect(pipRequests()).toHaveLength(0);
    },
  );

  it.each([
    ['IDX'],
    ['XI'],
    ['LMC'],
    ['XN'],
    ['UMC'],
    ['IDB'],
    ['IBD'],
    ['BLND'],
    ['IBRD'],
    ['REST'],
    ['HIC'],
    ['LIC'],
    ['WLD'],
    ['SSF'],
    ['ZG'],
    ['AFW'],
  ])('reports %s under a code that, sent back, asks for the same group', async (code) => {
    /** One fixed row per PIP aggregate code these cases reach; any other request fails. */
    const aggregates = new Map(
      ['IDA', 'LMIC', 'UMIC', 'BLND', 'IBRD', 'REST', 'HIC', 'LIC', 'WLD', 'SSF', 'AFW'].map(
        (pipCode) => [pipCode, groupRow(pipCode, `Aggregate ${pipCode}`, 2022)],
      ),
    );
    serve(
      () => undefined,
      (params) => {
        const row = aggregates.get(params.get('country') ?? '');
        return row ? [row] : undefined;
      },
    );
    const first = await call({ countries: code, year: '2022' });
    const firstRequest = groupRequests()[0];
    const emitted = new Set([
      ...first.structured.estimates.map((row) => String(row.countryCode)),
      String(first.structured.appliedFilters.countries),
    ]);

    expect(groupRequests()).toHaveLength(1);
    for (const echoed of emitted) {
      const again = await call({ countries: echoed, year: '2022' });

      // Held responses are keyed by URL: the code sent back asks for the very
      // request the first call made, so it is answered without a new one.
      expect(groupRequests()).toEqual([firstRequest]);
      expect(again.structured.estimates.map((row) => row.countryCode)).toEqual(
        first.structured.estimates.map((row) => row.countryCode),
      );
      expect(again.structured.appliedFilters.countries).toBe(echoed);
    }
  });

  it("names the IDA-only row 'IDA only', WDI's name for IDX, on both surfaces", async () => {
    // PIP publishes the group as region_code IDA, region_name IDA.
    serve(
      () => undefined,
      (params) =>
        params.get('group_by') === 'ida' && params.get('country') === 'IDA'
          ? [groupRow('IDA', 'IDA', 2022)]
          : undefined,
    );
    const { structured, text } = await call({ countries: 'IDX', year: '2022' });

    expect(structured.estimates[0]).toMatchObject({ countryCode: 'IDX', countryName: 'IDA only' });
    expect(text).toContain('IDA only (IDX) — 2022, aggregate');
    expect(text).not.toMatch(/IDA \(/);
  });

  it('names the IDA-only group as IDX when rejecting a filter beside it', async () => {
    serve(() => undefined);
    const { error } = await failure({ countries: 'IDX', year: '2022', welfare_type: 'income' });

    expect(error.data).toMatchObject({ reason: 'aggregate_filter_conflict', countryCodes: 'IDX' });
    expect(error.message).toContain('"IDX"');
    expect(error.message).not.toMatch(/\bIDA\b/);
  });

  it('names the IDA-only group as IDX when /pip-grp fails', async () => {
    serve(
      () => undefined,
      () => new Response('{"error":["Internal Server Error"]}', { status: 500 }),
    );
    const { error } = await failure({ countries: 'XI', year: '2022' });

    expect(error.data).toMatchObject({
      reason: 'upstream_unavailable',
      status: 500,
      countryCodes: 'IDX',
    });
    expect(error.message).not.toMatch(/\bIDA\b/);
  });

  it('merges a region, an income group, and an economy from three requests', async () => {
    serve(
      (params) => (params.get('country') === 'KEN' ? [surveyRow('KEN', 2021)] : undefined),
      (params) => {
        if (params.get('group_by') === 'wb' && params.get('country') === 'SSF') {
          return [groupRow('SSF', 'Sub-Saharan Africa', 2021)];
        }
        if (params.get('group_by') === 'incgroup' && params.get('country') === 'LIC') {
          return [groupRow('LIC', 'Low income', 2021)];
        }
        return;
      },
    );
    const { structured } = await call({ countries: 'SSF,LIC,KEN', year: '2021' });

    expect(summary(structured)).toEqual([
      ['KEN', 2021, 'survey'],
      ['LIC', 2021, 'actual'],
      ['SSF', 2021, 'actual'],
    ]);
    expect(groupRequests()).toHaveLength(2);
    expect(structured.appliedFilters.countries).toBe('SSF,LIC,KEN');
  });

  it.each(['FCVY', 'FCVN'])(
    'routes %s through fcv with nullable aggregate fields on both surfaces',
    async (code) => {
      serve(
        () => undefined,
        (params) =>
          params.get('group_by') === 'fcv' && params.get('country') === code
            ? [groupRow(code, code === 'FCVY' ? 'Fragile' : 'Not-fragile', 2022)]
            : undefined,
      );
      const { structured, text } = await call({ countries: code, year: '2022' });
      expect(summary(structured)).toEqual([[code, 2022, 'actual']]);
      expect(structured.estimates[0]).toMatchObject({
        isAggregate: true,
        surveyYear: null,
        welfareType: null,
        reportingLevel: null,
        gini: null,
      });
      expect(text).toContain(`(${code}) — 2022, aggregate`);
      expect(text).toContain('**surveyYear:** null');
      expect(text).toContain('**gini:** null');
      expect(pipRequests()).toHaveLength(0);
      expect(groupRequests()[0]?.searchParams.get('version')).toBe(VERSIONS[0]?.version);
    },
  );

  it('merges FCV, region and economy series at one pinned version across requested pages and MRV', async () => {
    serve(
      (params) => (params.get('fill_gaps') === 'false' ? [surveyRow('KEN', 2022)] : []),
      (params) => {
        const code = params.get('group_by') === 'fcv' ? 'FCVY' : 'SSF';
        return Array.from({ length: 40 }, (_, i) => groupRow(code, code, 1983 + i));
      },
    );
    const input = { countries: ['FCVY', 'SSF', 'KEN'], per_page: 71 };
    const first = await call(input);
    expect(first.structured).toMatchObject({ totalCount: 81, totalPages: 2 });
    expect(first.structured.estimates).toHaveLength(71);
    expect(first.text).not.toContain('was reduced');
    const last = await call({ ...input, page: 2 });
    expect(last.structured.estimates).toHaveLength(10);
    expect(last.text).toContain('(SSF)');
    const past = await call({ ...input, page: 3 });
    expect(past.structured.estimates).toEqual([]);
    expect(past.text).toContain('Page 3 is past the end');
    const latest = await call({ ...input, year: 'MRV' });
    expect(summary(latest.structured)).toEqual([
      ['FCVY', 2022, 'actual'],
      ['KEN', 2022, 'survey'],
      ['SSF', 2022, 'actual'],
    ]);
    expect(latest.text).toContain('(FCVY) — 2022, aggregate');
    expect(
      [...pipRequests(), ...groupRequests()].every(
        (url) => url.searchParams.get('version') === VERSIONS[0]?.version,
      ),
    ).toBe(true);
    expect(requestsTo('/pip/v1/versions')).toHaveLength(1);
  });

  it('returns an empty FCV result on both surfaces', async () => {
    serve(
      () => undefined,
      () => [],
    );
    const { structured, text } = await call({ countries: 'FCVN', year: '1970' });
    expect(structured).toMatchObject({ estimates: [], totalCount: 0, totalPages: 1 });
    expect(text).toContain('No estimates returned.');
  });

  it.each([{ welfare_type: 'income' }, { reporting_level: 'urban' }])(
    'rejects %j beside FCV before data requests',
    async (filter) => {
      serve(() => undefined);
      const { error, text } = await failure({ countries: ['KEN', 'FCVN'], ...filter });
      expect(error.data.reason).toBe('aggregate_filter_conflict');
      expect(text).toContain('Recovery:');
      expect([...pipRequests(), ...groupRequests()]).toHaveLength(0);
    },
  );

  it('rejects FCS with FCVY guidance before any data request without aliasing membership', async () => {
    serve(() => undefined);
    const { error, text } = await failure({ countries: ['KEN', 'FCS'], year: '2022' });
    expect(error.data).toMatchObject({
      reason: 'unserved_aggregate',
      countryCodes: 'FCS',
      retryable: false,
    });
    expect(error.message).toContain('FCVY');
    expect(text).toContain('FCVY');
    expect(pipRequests()).toHaveLength(0);
    expect(groupRequests()).toHaveLength(0);
  });

  it.each([['SSA'], ['EAP'], ['MIC'], ['LMY'], ['ZF']])(
    'rejects %s as an aggregate this tool does not serve, before any data request',
    async (code) => {
      serve(() => undefined);
      const { error, text } = await failure({ countries: ['KEN', code], year: '2022' });

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({ reason: 'unserved_aggregate', retryable: false });
      expect(error.message).toContain('SSF');
      expect(error.message).toContain('LIC');
      // The lending groups are listed under the spellings that reach them.
      expect(error.message).toContain('IDX');
      expect(error.message).not.toMatch(/\bIDA\b/);
      expect(text).toMatch(/Recovery:/);
      expect(pipRequests()).toHaveLength(0);
      expect(groupRequests()).toHaveLength(0);
    },
  );

  it.each([['IDA'], ['ida'], ['XG']])(
    "rejects WDI's IDA total (%s) before any request, naming IDX and IDB",
    async (code) => {
      serve(() => undefined);
      const { error, text } = await failure({ countries: ['KEN', code], year: '2022' });

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({ reason: 'ambiguous_aggregate', retryable: false });
      expect(error.message).toContain('IDX');
      expect(error.message).toContain('IDB');
      expect(text).toMatch(/Recovery:.*IDX/);
      expect(text).toMatch(/\(reason ambiguous_aggregate · not retryable\)/);
      expect(requested()).toHaveLength(0);
    },
  );

  // ─── Regions table outage ─────────────────────────────────────────────────

  it('still answers an economy when the regions table is down, and retries the table next time', async () => {
    serve(
      (params) =>
        params.get('country') === 'NGA' ? [surveyedYear(params, 'NGA', 2018)] : undefined,
      () => undefined,
      { regionsDown: true },
    );
    const { structured } = await call({ countries: 'NGA', year: '2018' });
    expect(summary(structured)).toEqual([['NGA', 2018, 'survey']]);

    const before = requestsTo('/pip/v1/aux').length;
    await call({ countries: 'NGA', year: '2018' });
    // The failure was not cached: the next request asks for the table again.
    expect(requestsTo('/pip/v1/aux').length).toBeGreaterThan(before);
  });

  it('sends an aggregate to /pip, as before the regions table existed, when the table is down', async () => {
    // `/pip` lists SSF as a valid country and answers it with a detail-free 500.
    serve(
      (params) =>
        params.get('country') === 'SSF'
          ? new Response('{"error":["Internal Server Error"]}', { status: 500 })
          : undefined,
      () => undefined,
      { regionsDown: true },
    );
    const { error } = await failure({ countries: 'SSF', year: '2022' });

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'upstream_unavailable', status: 500 });
    expect(groupRequests()).toHaveLength(0);
    expect(pipRequests()[0]?.searchParams.get('country')).toBe('SSF');
  });

  it.each([
    [{ welfare_type: 'income' }, 'welfare_type'],
    [{ reporting_level: 'urban' }, 'reporting_level'],
  ])('rejects %j alongside an aggregate before any data request', async (filter, name) => {
    serve(() => undefined);
    const { error } = await failure({ countries: ['NGA', 'SSF'], year: '2022', ...filter });

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({ reason: 'aggregate_filter_conflict', retryable: false });
    expect(error.message).toContain(name);
    expect(pipRequests()).toHaveLength(0);
    expect(groupRequests()).toHaveLength(0);
  });

  it('keeps a WDI aggregate PIP does not list as country_not_found, naming the aggregates it serves', async () => {
    serve(() => undefined);
    const { error } = await failure({ countries: 'ARB', year: '2022' });

    expect(error.data.reason).toBe('country_not_found');
    expect((error.data.recovery as { hint: string }).hint).toMatch(/SSF/);
    expect(requested().some((url) => url.searchParams.get('country') === 'all')).toBe(false);
  });

  it.each(['MRV', 'mrv'])(
    'resolves year %s for an aggregate locally to its newest reporting year',
    async (year) => {
      serve(
        () => undefined,
        (params) =>
          params.get('year') === null
            ? [
                groupRow('SSF', 'Sub-Saharan Africa', 2024),
                groupRow('SSF', 'Sub-Saharan Africa', 2026, { estimate_type: 'nowcast' }),
                groupRow('SSF', 'Sub-Saharan Africa', 2025, { estimate_type: 'nowcast' }),
                groupRow('WLD', 'World', 2026, { estimate_type: 'nowcast' }),
                groupRow('WLD', 'World', 2019, { estimate_type: 'projection' }),
              ]
            : [],
      );
      const { structured } = await call({ countries: ['SSF', 'WLD'], year });

      expect(summary(structured)).toEqual([
        ['SSF', 2026, 'nowcast'],
        ['WLD', 2026, 'nowcast'],
      ]);
      expect(groupRequests()[0]?.searchParams.has('year')).toBe(false);
    },
  );

  it('returns the full series for an aggregate when year is all or omitted', async () => {
    serve(
      () => undefined,
      () => [2024, 2025, 2026].map((y) => groupRow('WLD', 'World', y)),
    );
    const { structured } = await call({ countries: 'WLD' });
    expect(structured.estimates.map((row) => row.reportingYear)).toEqual([2024, 2025, 2026]);
  });

  it('reports an aggregate year PIP has no row for as an empty result', async () => {
    serve(
      () => undefined,
      () => [],
    );
    const { structured, text } = await call({ countries: 'SSF', year: '1970' });

    expect(structured.estimates).toEqual([]);
    expect(structured).toMatchObject({ totalCount: 0, totalPages: 1 });
    expect(structured.notice).toMatch(/No estimates for the requested filter/);
    expect(text).toContain('No estimates returned.');
  });

  it('names the two-character code sent when its resolved form is one PIP does not publish', async () => {
    serve(() => undefined);
    const { error } = await failure({ countries: ['KE', '1A'], year: '2022' });

    expect(error.data).toMatchObject({ reason: 'country_not_found', countryCodes: 'ARB' });
    expect(error.message).toContain('PIP does not recognize the country code(s) "ARB".');
    expect(error.message).toContain('"1A" as ARB');
  });

  // ─── Paging across merged sources ─────────────────────────────────────────

  it('serves the maximum merged page without a budget cap', async () => {
    const series = (code: string) =>
      Array.from({ length: 46 }, (_, index) => groupRow(code, code, 1981 + index));
    serve(
      () => undefined,
      () => [...series('SSF'), ...series('WLD')],
    );
    const { structured, text } = await call({ countries: ['SSF', 'WLD'], per_page: 1000 });

    expect(structured.estimates).toHaveLength(92);
    expect(structured).toMatchObject({ totalCount: 92, totalPages: 1, currentPage: 1 });
    expect(structured.appliedFilters).toMatchObject({ perPage: 1000 });
    expect(structured.estimates.at(-1)).toMatchObject({ countryCode: 'WLD', reportingYear: 2026 });
    expect(text).not.toContain('was reduced');
  });

  it('pages one merged list, the last page short', async () => {
    serve(
      (params) => [surveyedYear(params, 'KEN', 2021), surveyedYear(params, 'NGA', 2021)],
      () => [groupRow('SSF', 'Sub-Saharan Africa', 2021)],
    );
    const { structured, text } = await call({
      countries: ['KEN', 'NGA', 'SSF'],
      year: '2021',
      page: 2,
      per_page: 2,
    });

    expect(summary(structured)).toEqual([['SSF', 2021, 'actual']]);
    expect(structured).toMatchObject({ totalCount: 3, totalPages: 2, currentPage: 2 });
    expect(text).toContain('Sub-Saharan Africa (SSF)');
  });

  it('reports a page past the end of a merged list', async () => {
    serve(
      (params) => [surveyedYear(params, 'KEN', 2021)],
      () => [groupRow('SSF', 'Sub-Saharan Africa', 2021)],
    );
    const { structured, text } = await call({
      countries: ['KEN', 'SSF'],
      year: '2021',
      page: 3,
      per_page: 1,
    });

    expect(structured.estimates).toEqual([]);
    expect(structured).toMatchObject({ totalCount: 2, totalPages: 2, currentPage: 3 });
    expect(structured.notice).toMatch(/Page 3 is past the end of the results — 2 estimates span/);
    expect(text).toContain('Page 3 is past the end');
  });

  // ─── #57: model-estimate-only economies ───────────────────────────────────

  it('carries the population share through the model-only fallback and surveyed retry', async () => {
    serve((params) => {
      const country = params.get('country');
      if (country === 'KEN') return [surveyedYear(params, 'KEN', 2020)];
      if (country !== 'all' || params.get('fill_gaps') !== 'true') return;
      return [
        estimateRow('AFG', 2020, { estimation_type: 'CMD estimation' }),
        estimateRow('NGA', 2020),
      ];
    });
    const { structured, text } = await call({
      countries: ['KEN', 'AFG'],
      year: '2020',
      population_share: 0.2,
    });

    expect(summary(structured)).toEqual([
      ['AFG', 2020, 'CMD estimation'],
      ['KEN', 2020, 'survey'],
    ]);
    expect(
      pipRequests().map(({ searchParams }) => [
        searchParams.get('country'),
        searchParams.get('fill_gaps'),
        searchParams.get('popshare'),
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['KEN,AFG', 'false', '0.2'],
        ['KEN,AFG', 'true', '0.2'],
        ['KEN', 'false', '0.2'],
        ['KEN', 'true', '0.2'],
        ['all', 'true', '0.2'],
      ]),
    );
    expect(text).toContain('population_share=0.2');
    expect(text).toContain('**estimationType:** CMD estimation');
  });

  it('answers a model-estimate-only economy from the all-economy response, narrowed to it', async () => {
    serve((params) =>
      params.get('country') === 'all' &&
      params.get('fill_gaps') === 'true' &&
      params.get('year') === '2020'
        ? [
            estimateRow('AFG', 2020, { estimation_type: 'CMD estimation', is_interpolated: false }),
            estimateRow('KEN', 2020),
            estimateRow('NGA', 2020),
          ]
        : undefined,
    );
    const { structured, text } = await call({ countries: 'AFG', year: '2020' });

    expect(summary(structured)).toEqual([['AFG', 2020, 'CMD estimation']]);
    expect(structured.appliedFilters.countries).toBe('AFG');
    expect(text).toContain('**estimationType:** CMD estimation');
  });

  it('names the model-estimate-only economy, not "all", when the all-economy response fails', async () => {
    // PIP answers some whole-history shapes, at some poverty lines, with a settled 500.
    serve((params) =>
      params.get('country') === 'all'
        ? new Response('{"error":["Internal Server Error"]}', { status: 500 })
        : undefined,
    );
    const { error, text } = await failure({ countries: 'AFG', year: 'all', poverty_line: 4.2 });

    expect(error.data).toMatchObject({
      reason: 'upstream_unavailable',
      status: 500,
      countryCodes: 'AFG',
    });
    expect(error.message).toContain('"AFG"');
    expect(text).not.toMatch(/"all"/i);
  });

  it('answers a model-estimate-only economy and a surveyed one together', async () => {
    serve((params) => {
      const country = params.get('country');
      if (country === 'KEN') return [surveyedYear(params, 'KEN', 2020)];
      if (country === 'all' && params.get('fill_gaps') === 'true') {
        return [
          estimateRow('AFG', 2020, { estimation_type: 'CMD estimation', is_interpolated: false }),
          estimateRow('KEN', 2020),
        ];
      }
      return;
    });
    const { structured } = await call({ countries: ['AFG', 'KEN'], year: '2020' });

    expect(summary(structured)).toEqual([
      ['AFG', 2020, 'CMD estimation'],
      ['KEN', 2020, 'survey'],
    ]);
  });

  it('returns nothing for a model-estimate-only economy under fill_gaps false, and says why', async () => {
    serve(() => undefined);
    const { structured } = await call({ countries: 'AFG', year: '2020', fill_gaps: false });

    expect(structured.estimates).toEqual([]);
    expect(structured.notice).toMatch(/AFG/);
    expect(structured.notice).toMatch(/only as a gap-filled/);
    expect(requested().some((url) => url.searchParams.get('country') === 'all')).toBe(false);
  });

  it('serves the resolved form of a two-character code that is model-estimate-only', async () => {
    serve((params) =>
      params.get('country') === 'all'
        ? [estimateRow('GUM', 2020, { estimation_type: 'CMD estimation', is_interpolated: false })]
        : undefined,
    );
    const { structured } = await call({ countries: 'GU', year: '2020' });
    expect(summary(structured)).toEqual([['GUM', 2020, 'CMD estimation']]);
  });

  it('keeps country_not_found for a code PIP serves under neither form, without the all-economy request', async () => {
    serve(() => undefined);
    const { error, text } = await failure({ countries: ['KEN', 'ZZZ'], year: 'all' });

    expect(error.data).toMatchObject({ reason: 'country_not_found', countryCodes: 'ZZZ' });
    expect(error.message).toContain('"ZZZ"');
    expect(error.message).not.toContain('KEN');
    expect(requested().some((url) => url.searchParams.get('country') === 'all')).toBe(false);
    expect(text).toMatch(/\(reason country_not_found · not retryable\)/);
  });

  // ─── #40: MRV follows fill_gaps ───────────────────────────────────────────

  it('resolves MRV to the latest estimate year when fill_gaps is on, and says where the survey year is', async () => {
    serve((params) => {
      if (params.get('fill_gaps') === 'false') {
        return [surveyRow('IND', 2023), surveyRow('SSD', 2016, { headcount: 0.765 })];
      }
      return [estimateRow('IND', 2026, { headcount: 0.014 }), estimateRow('SSD', 2026)];
    });
    const { structured, text } = await call({ countries: ['SSD', 'IND'], year: 'MRV' });

    expect(summary(structured)).toEqual([
      ['IND', 2026, 'extrapolation'],
      ['SSD', 2026, 'extrapolation'],
    ]);
    expect(pipRequests()).toHaveLength(2);
    expect(structured.notice).toMatch(/fill_gaps.*false/);
    expect(structured.notice).toMatch(/latest survey year/);
    expect(text).toMatch(/latest survey year/);
  });

  it('falls back to the survey row when the estimate pass has nothing at that grain', async () => {
    serve((params) =>
      params.get('fill_gaps') === 'false'
        ? [surveyRow('PHL', 2023, { welfare_type: 'income' })]
        : [],
    );
    const { structured } = await call({ countries: 'PHL', year: 'MRV', welfare_type: 'income' });
    expect(summary(structured)).toEqual([['PHL', 2023, 'survey']]);
  });

  it('keeps every reporting level of an economy at its one resolved year', async () => {
    serve((params) =>
      params.get('fill_gaps') === 'false'
        ? ['national', 'rural', 'urban'].map((level) =>
            surveyRow('CHN', 2022, { reporting_level: level }),
          )
        : ['national', 'rural', 'urban'].map((level) =>
            estimateRow('CHN', 2026, { reporting_level: level }),
          ),
    );
    const { structured } = await call({ countries: 'CHN', year: 'MRV' });

    expect(structured.estimates.map((row) => [row.reportingYear, row.reportingLevel])).toEqual([
      [2026, 'national'],
      [2026, 'rural'],
      [2026, 'urban'],
    ]);
  });

  it('prefers the survey row over its gap-filled twin at the resolved year and grain', async () => {
    serve((params) =>
      params.get('fill_gaps') === 'false'
        ? [surveyRow('USA', 2026)]
        : [estimateRow('USA', 2026, { welfare_type: 'consumption' })],
    );
    const { structured } = await call({ countries: 'USA', year: 'mrv' });

    expect(summary(structured)).toEqual([['USA', 2026, 'survey']]);
    expect(structured.estimates[0]?.gini).toBe(0.351);
  });

  it('gives every economy one reporting year under countries "all"', async () => {
    serve((params) =>
      params.get('fill_gaps') === 'false'
        ? [surveyRow('IND', 2023), surveyRow('NGA', 2018)]
        : [estimateRow('IND', 2026), estimateRow('NGA', 2026), estimateRow('AFG', 2026)],
    );
    const { structured } = await call({ countries: 'all', year: 'MRV' });

    const years = new Map<unknown, Set<unknown>>();
    for (const row of structured.estimates) {
      years.set(row.countryCode, (years.get(row.countryCode) ?? new Set()).add(row.reportingYear));
    }
    expect([...years.values()].every((set) => set.size === 1)).toBe(true);
    expect(summary(structured)).toEqual([
      ['AFG', 2026, 'extrapolation'],
      ['IND', 2026, 'extrapolation'],
      ['NGA', 2026, 'extrapolation'],
    ]);
    expect(structured.appliedFilters.countries).toBe('all');
  });

  // ─── #111: missing-economy disclosure in caller spelling ──────────────────

  it('names missing economies on fill_gaps=false across pages and preserves ISO2 caller spelling', async () => {
    serve((params) =>
      params.get('fill_gaps') === 'false' && params.get('year') === '2016'
        ? [surveyRow('BGD', 2016)]
        : [],
    );

    const iso3Page1 = await call({
      countries: 'BGD,NPL,IND',
      year: '2016',
      fill_gaps: false,
      page: 1,
      per_page: 1,
    });
    expect(iso3Page1.structured.notice).toContain('No estimates returned for NPL, IND.');
    expect(iso3Page1.text).toContain('No estimates returned for NPL, IND.');

    const iso3PastEnd = await call({
      countries: 'BGD,NPL,IND',
      year: '2016',
      fill_gaps: false,
      page: 2,
      per_page: 1,
    });
    expect(iso3PastEnd.structured.notice).toContain('Page 2 is past the end');
    expect(iso3PastEnd.structured.notice).toContain('No estimates returned for NPL, IND.');
    expect(iso3PastEnd.text).toContain('No estimates returned for NPL, IND.');

    const iso2 = await call({
      countries: 'bd,np,in',
      year: '2016',
      fill_gaps: false,
    });
    expect(iso2.structured.notice).toContain('No estimates returned for np, in.');
    expect(iso2.structured.notice).not.toContain('bd');
    expect(iso2.text).toContain('No estimates returned for np, in.');
  });

  it('names missing economies under welfare_type, reporting_level, population_share, MRV, and aggregate gaps without falsely flagging IDX', async () => {
    // welfare_type=consumption omits USA
    serve(() => [surveyRow('BGD', 2016, { welfare_type: 'consumption' })]);
    const welfare = await call({
      countries: 'BGD,USA',
      year: '2016',
      welfare_type: 'consumption',
      fill_gaps: false,
    });
    expect(welfare.structured.notice).toContain('No estimates returned for USA.');
    expect(welfare.text).toContain('No estimates returned for USA.');

    // reporting_level=national omits ARG
    serve(() => [surveyRow('USA', 2019, { reporting_level: 'national' })]);
    const level = await call({
      countries: 'ARG,USA',
      year: '2019',
      reporting_level: 'national',
      fill_gaps: false,
    });
    expect(level.structured.notice).toContain('No estimates returned for ARG.');

    // population_share omits NPL, IND
    serve(() => [surveyRow('BGD', 2016)]);
    const popshare = await call({
      countries: 'BGD,NPL,IND',
      year: '2016',
      population_share: 0.4,
      fill_gaps: false,
    });
    expect(popshare.structured.notice).toContain('No estimates returned for NPL, IND.');

    // MRV omits economy with no matching survey
    serve(() => [surveyRow('BGD', 2022)]);
    const mrv = await call({
      countries: 'BGD,NPL',
      year: 'MRV',
      fill_gaps: false,
    });
    expect(mrv.structured.notice).toContain('No estimates returned for NPL.');

    // Aggregate gap preserves WDI group spellings (LMC, IDX, EAS, WLD, FCVY) and matches returned IDA -> IDX
    serve(
      () => [],
      (params) => (params.get('group_by') === 'ida' ? [groupRow('IDA', 'IDA', 2020)] : []),
    );
    const groups = await call({
      countries: 'WLD,EAS,LMC,IDX,FCVY',
      year: '2020',
    });
    expect(groups.structured.notice).toContain('No estimates returned for WLD, EAS, LMC, FCVY.');
    expect(groups.structured.notice).not.toContain('IDX');
    expect(groups.text).toContain('No estimates returned for WLD, EAS, LMC, FCVY.');
  });

  it('never double-names modelOnly economies under fill_gaps=false', async () => {
    serve((params) => (params.get('country') === 'BGD' ? [surveyRow('BGD', 2016)] : undefined));

    const afgBgd = await call({
      countries: 'AFG,BGD',
      year: '2016',
      fill_gaps: false,
    });
    expect(afgBgd.structured.notice).toContain('PIP publishes AFG only as a gap-filled');
    expect(afgBgd.structured.notice).not.toContain('No estimates returned for');

    serve((params) => (params.get('country') === 'BGD,NPL' ? [surveyRow('BGD', 2016)] : undefined));
    const afgBgdNpl = await call({
      countries: 'AFG,BGD,NPL',
      year: '2016',
      fill_gaps: false,
    });
    expect(afgBgdNpl.structured.notice).toContain('PIP publishes AFG only as a gap-filled');
    expect(afgBgdNpl.structured.notice).toContain('No estimates returned for NPL.');
    expect(afgBgdNpl.structured.notice).not.toContain('No estimates returned for AFG');
  });
});
