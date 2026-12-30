/**
 * @fileoverview Tests for WorldBankApiService — normalization, error detection,
 * and service-level behavior including HTML-error detection, WbErrorEnvelope
 * detection, no-data throws, aggregate classification, and client-side filtering.
 * @module tests/services/worldbank/worldbank-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { worldbankGetData } from '@/mcp-server/tools/definitions/worldbank-get-data.tool.js';
import { WorldBankApiService } from '@/services/worldbank/worldbank-service.js';

// ─── fetchWithTimeout mock ────────────────────────────────────────────────────
// We need to intercept HTTP calls before importing the service. The mock must
// be hoisted so it's defined before any import that resolves the dep.

/**
 * `withRetry` stand-in: one attempt, handed the attempt handle the real one
 * passes — the caller's signal, and the deadline as the time left. The call
 * deadline tests swap the real `withRetry` in.
 */
const { singleAttempt } = vi.hoisted(() => ({
  singleAttempt: (
    fn: (attempt: { signal: AbortSignal; remainingMs: number }) => unknown,
    options?: { signal?: AbortSignal; deadlineMs?: number },
  ) =>
    fn({
      signal: options?.signal ?? new AbortController().signal,
      remainingMs: options?.deadlineMs ?? Number.POSITIVE_INFINITY,
    }),
}));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  fetchWithTimeout: vi.fn(),
  withRetry: vi.fn().mockImplementation(singleAttempt),
}));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiBaseUrl: 'https://api.worldbank.org/v2',
    defaultPerPage: 50,
    catalogCacheTtlMs: 60_000,
  }),
}));

// ─── Helper to build a minimal AppConfig and StorageService ─────────────────

function makeConfig() {
  // AppConfig shape — only what WorldBankApiService's constructor receives
  return {} as ConstructorParameters<
    typeof import('@/services/worldbank/worldbank-service.js')['WorldBankApiService']
  >[0];
}

// ─── WbEnvelope response helpers ─────────────────────────────────────────────

function pagingObj(overrides = {}) {
  return { page: 1, pages: 1, per_page: 50, total: 1, ...overrides };
}

/** Minimal raw indicator; `sourceNote` defaults to empty so matching stays predictable. */
function rawIndicator(id: string, name: string, sourceNote = '') {
  return { id, name, source: { id: '2', value: 'WDI' }, sourceNote, topics: [] };
}

/**
 * Raw indicator with an explicit source. The catalog republishes dozens of
 * indicators under a second source — a live dataset and an archived copy — and
 * the two rows are identical but for this block.
 */
function rawIndicatorFrom(id: string, name: string, sourceId: string, sourceName: string) {
  return { id, name, source: { id: sourceId, value: sourceName }, sourceNote: '', topics: [] };
}

/** Minimal raw country. Aggregates carry region.id = incomeLevel.id = "NA". */
function rawCountry(id: string, name: string, aggregate = false) {
  return {
    id,
    iso2Code: id.slice(0, 2),
    name,
    region: aggregate ? { id: 'NA', value: '' } : { id: 'ECS', value: 'Europe' },
    incomeLevel: aggregate ? { id: 'NA', value: '' } : { id: 'HIC', value: 'High income' },
    lendingType: {},
    capitalCity: '',
    longitude: '',
    latitude: '',
  };
}

/**
 * Aggregate entity as the country listing returns it: an aggregate code in `id`
 * and an unrelated ISO2 in `iso2Code` (`AFE`/`ZH`), which is the pairing the data
 * endpoint splits across `countryiso3code` and `country.id`.
 */
function rawAggregate(id: string, iso2Code: string, name: string) {
  return { ...rawCountry(id, name, true), iso2Code };
}

/** One raw observation from the data endpoint. */
function rawDataPoint(
  countryId: string,
  iso3: string,
  countryName: string,
  date: string,
  value: number | null = 1,
) {
  return {
    indicator: { id: 'SP.POP.TOTL', value: 'Population, total' },
    country: { id: countryId, value: countryName },
    countryiso3code: iso3,
    date,
    value,
    obs_status: '',
  };
}

/** The XHTML page upstream answers a malformed path with, as captured into an HTTP error. */
const UPSTREAM_404_PAGE =
  '<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN"><html><body>404 - File or directory not found.</body></html>';

/**
 * The error the framework's `fetchWithTimeout` throws for a non-OK status: the
 * status-mapped code, the redacted URL in the message, and the captured body
 * under both its canonical and legacy field names.
 */
function upstreamHttpError(status: number, path: string) {
  const code = status === 404 ? JsonRpcErrorCode.NotFound : JsonRpcErrorCode.ServiceUnavailable;
  return new McpError(
    code,
    `Fetch failed for https://api.worldbank.org/v2${path}?…. Status: ${status}`,
    {
      status,
      statusText: status === 404 ? 'Not Found' : 'Service Unavailable',
      body: UPSTREAM_404_PAGE,
      statusCode: status,
      responseBody: UPSTREAM_404_PAGE,
      errorSource: 'FetchHttpError',
    },
  );
}

/** The WB "invalid parameter value" body, returned with HTTP 200. */
const WB_ERROR_BODY = [
  {
    message: [
      { id: '120', key: 'Invalid value', value: 'The provided parameter value is not valid' },
    ],
  },
];

/**
 * Fetches held open until the test calls `release`, each rejecting first if the
 * signal it was handed aborts, as the framework's fetch does. `entered` resolves
 * once `expected` held fetches are in flight, so a test acts while the load is
 * pending by construction rather than by racing a timer.
 */
function holdOpen(expected: number) {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let inFlight = 0;
  const wait = (signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new Error('fetch was aborted'));
      if (signal?.aborted) onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      released.promise.then(resolve);
      if (++inFlight === expected) entered.resolve();
    });
  return { entered: entered.promise, release: () => released.resolve(), wait };
}

/** Let every pending promise chain run to completion; nothing here waits on a timer. */
function drainMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('WorldBankApiService', () => {
  let fetchWithTimeoutMock: ReturnType<typeof vi.fn>;
  let service: InstanceType<
    typeof import('@/services/worldbank/worldbank-service.js')['WorldBankApiService']
  >;

  /** Queue one upstream JSON response on the fetch mock. */
  function mockResponse(body: unknown) {
    fetchWithTimeoutMock.mockResolvedValueOnce({ text: async () => JSON.stringify(body) });
  }

  /**
   * Queue the `/country` listing `getData` consults to classify aggregates. It is
   * fetched after the data response, so queue it after the matching mockResponse.
   */
  function mockAggregateLookup() {
    mockResponse([
      pagingObj({ total: 4 }),
      [
        rawCountry('USA', 'United States'),
        rawAggregate('AFE', 'ZH', 'Africa Eastern and Southern'),
        rawAggregate('WLD', '1W', 'World'),
        rawAggregate('EUU', 'EU', 'European Union'),
      ],
    ]);
  }

  beforeEach(async () => {
    const { fetchWithTimeout } = await import('@cyanheads/mcp-ts-core/utils');
    fetchWithTimeoutMock = vi.mocked(fetchWithTimeout);
    // A request no test queued a response for fails rather than resolving to
    // nothing, and a response one test queued but never consumed stays in it.
    fetchWithTimeoutMock.mockReset();
    fetchWithTimeoutMock.mockRejectedValue(new Error('unmocked fetch'));

    // Reset the config mock every test — individual tests override it (e.g. TTL 0)
    // and vi.clearAllMocks() does not restore a mockReturnValue.
    const { getServerConfig } = await import('@/config/server-config.js');
    vi.mocked(getServerConfig).mockReturnValue({
      apiBaseUrl: 'https://api.worldbank.org/v2',
      defaultPerPage: 50,
      catalogCacheTtlMs: 60_000,
    } as never);

    const storage = createInMemoryStorage();
    service = new WorldBankApiService(makeConfig() as never, storage);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ─── HTML error detection ─────────────────────────────────────────────────

  describe('exhaustive standard pagination', () => {
    it.each([undefined, 'garbage', 'Infinity', -1, 1.5, '', null, true, 0])(
      'rejects malformed page bound %s before requesting another page',
      async (pages) => {
        mockResponse([pagingObj({ pages, total: 1 }), []]);
        await expect(
          service.getData(
            {
              indicatorId: 'SP.POP.TOTL',
              countries: 'US',
              dateRange: '2020:2021',
              page: 1,
              perPage: 50,
            },
            createMockContext(),
          ),
        ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
        expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
      },
    );
    it.each([undefined, 'garbage', 'Infinity', -1, 1.5, '', null, true, 0])(
      'rejects malformed country-list page bound %s',
      async (pages) => {
        mockResponse([pagingObj({ pages, total: 1 }), []]);
        await expect(
          service.listCountries(
            { includeAggregates: false, page: 1, perPage: 50 },
            createMockContext(),
          ),
        ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
        expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
      },
    );
    it('accepts numeric-string bounds and retains every country page', async () => {
      mockResponse([pagingObj({ pages: '2', total: '2' }), [rawCountry('USA', 'United States')]]);
      mockResponse([pagingObj({ page: 2, pages: '2', total: '2' }), [rawCountry('CAN', 'Canada')]]);
      const result = await service.listCountries(
        { includeAggregates: false, page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(result.countries.map((country) => country.id)).toEqual(['USA', 'CAN']);
    });
  });

  it('throws serviceUnavailable when upstream returns an HTML error page', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => '<!DOCTYPE html><html><body>503 Service Unavailable</body></html>',
    });
    const ctx = createMockContext();
    await expect(service.listTopics(ctx)).rejects.toThrow(/HTML error page/);
  });

  it('throws serviceUnavailable on lowercase html tag response', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => '<html><head></head><body>Error</body></html>',
    });
    const ctx = createMockContext();
    await expect(service.listTopics(ctx)).rejects.toThrow(/HTML error page/);
  });

  // ─── listTopics ───────────────────────────────────────────────────────────

  it('listTopics: normalizes raw topic array', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          pagingObj(),
          [
            { id: '3', value: 'Economy & Growth', sourceNote: 'Covers GDP and trade.' },
            { id: '10', value: 'Health', sourceNote: 'Health indicators.' },
          ],
        ]),
    });
    const ctx = createMockContext();
    const topics = await service.listTopics(ctx);
    expect(topics).toHaveLength(2);
    expect(topics[0]).toMatchObject({
      id: '3',
      name: 'Economy & Growth',
      sourceNote: 'Covers GDP and trade.',
    });
    expect(topics[1]).toMatchObject({ id: '10', name: 'Health', sourceNote: 'Health indicators.' });
  });

  it('listTopics: handles empty item array', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => JSON.stringify([pagingObj({ total: 0 }), null]),
    });
    const ctx = createMockContext();
    const topics = await service.listTopics(ctx);
    expect(topics).toHaveLength(0);
  });

  it('listTopics: normalizes sparse topic with missing fields', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => JSON.stringify([pagingObj(), [{ id: '5' }]]), // no value or sourceNote
    });
    const ctx = createMockContext();
    const topics = await service.listTopics(ctx);
    expect(topics[0]).toMatchObject({ id: '5', name: '', sourceNote: '' });
  });

  // ─── listSources ─────────────────────────────────────────────────────────

  it('listSources: normalizes source fields and coerces page/total to numbers', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          { page: '1', pages: '2', per_page: '50', total: '71' },
          [
            {
              id: '2',
              name: 'World Development Indicators',
              code: 'WDI',
              lastupdated: '2024-01-15',
              dataavailability: 'Y',
              metadataavailability: 'Y',
              concepts: '1400',
            },
          ],
        ]),
    });
    const ctx = createMockContext();
    const result = await service.listSources(1, 50, ctx);
    expect(result.total).toBe(71);
    expect(result.page).toBe(1);
    expect(result.pages).toBe(2);
    expect(result.sources[0]).toMatchObject({
      id: '2',
      name: 'World Development Indicators',
      code: 'WDI',
      lastUpdated: '2024-01-15',
      dataAvailability: 'Y',
      metadataAvailability: 'Y',
      concepts: '1400',
    });
  });

  it('listSources: normalizes sparse source with missing optional fields', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          { page: '1', pages: '1', per_page: '50', total: '1' },
          [{ id: '99', name: 'Minimal Source' }],
        ]),
    });
    const ctx = createMockContext();
    const result = await service.listSources(1, 50, ctx);
    expect(result.sources[0]).toMatchObject({
      id: '99',
      name: 'Minimal Source',
      code: '',
      lastUpdated: '',
      dataAvailability: '',
      metadataAvailability: '',
      concepts: '',
    });
  });

  // ─── getIndicator ─────────────────────────────────────────────────────────

  it('getIndicator: normalizes a full indicator', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          pagingObj(),
          [
            {
              id: 'NY.GDP.PCAP.CD',
              name: 'GDP per capita (current US$)',
              unit: 'US$',
              source: { id: '2', value: 'World Development Indicators' },
              sourceNote: 'GDP per capita is...',
              sourceOrganization: 'World Bank national accounts',
              topics: [
                { id: '3', value: 'Economy & Growth' },
                { id: '', value: 'Empty topic' }, // filtered out
              ],
            },
          ],
        ]),
    });
    fetchWithTimeoutMock.mockResolvedValueOnce({ text: async () => XML_METADATA_NOT_FOUND });
    const ctx = createMockContext();
    const result = await service.getIndicator('NY.GDP.PCAP.CD', ctx);
    expect(result.id).toBe('NY.GDP.PCAP.CD');
    expect(result.unit).toBe('US$');
    expect(result.sourceName).toBe('World Development Indicators');
    expect(result.topics).toHaveLength(1); // empty-id topic filtered out
    expect(result.topics[0]).toMatchObject({ id: '3', name: 'Economy & Growth' });
    expect(result.metadataNotice).toBeUndefined();
  });

  it('getIndicator: resolves a duplicate ID to the same row search keeps', async () => {
    // Upstream returns the archived copy first for this ID.
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicatorFrom('CoCA_fexp', 'Affordability', '93', 'FPN Datahub Archive'),
        rawIndicatorFrom('CoCA_fexp', 'Affordability', '88', 'Food Prices for Nutrition'),
      ],
    ]);
    fetchWithTimeoutMock.mockResolvedValueOnce({ text: async () => XML_METADATA_NOT_FOUND });
    const ctx = createMockContext();
    const result = await service.getIndicator('CoCA_fexp', ctx);
    expect(result).toMatchObject({ sourceId: '88', sourceName: 'Food Prices for Nutrition' });
  });

  /**
   * `/indicator/{id}` also takes collection selectors: `all` answers the first
   * page of the whole catalog. A lookup is single only when every row shares
   * one ID — row count alone would reject the dual-source IDs above.
   */
  it('getIndicator: rejects a selector that resolves to more than one indicator ID', async () => {
    mockResponse([
      pagingObj({ total: 29544, pages: 591 }),
      [
        rawIndicatorFrom('1.1_YOUTH.LITERACY.RATE', 'Literacy rate, youth', '34', 'GPE'),
        rawIndicatorFrom('1.0.HCount.1.90usd', 'Poverty Headcount ($1.90 a day)', '37', 'LAC'),
        rawIndicatorFrom('1.0.HCount.1.90usd', 'Poverty Headcount ($1.90 a day)', '99', 'Archive'),
      ],
    ]);
    const ctx = createMockContext();
    const err = await service.getIndicator('all', ctx).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'multiple_indicators',
        indicatorId: 'all',
        matchedIds: ['1.1_YOUTH.LITERACY.RATE', '1.0.HCount.1.90usd'],
      },
    });
    expect((err as McpError).message).toContain('"all"');
    expect((err as McpError).message).toContain('worldbank_search_indicators');
  });

  it('getIndicator: throws notFound when WbErrorEnvelope returned (object form)', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify({
          message: [
            {
              id: '120',
              key: 'Parameter "indicator" has an invalid value',
              value: 'The provided parameter value is not valid',
            },
          ],
        }),
    });
    const ctx = createMockContext();
    await expect(service.getIndicator('INVALID.ID', ctx)).rejects.toMatchObject({
      data: { reason: 'indicator_not_found' },
    });
  });

  it('getIndicator: throws notFound when WbErrorEnvelope returned (array-wrapped form)', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          { message: [{ id: '120', key: 'Parameter has invalid value', value: 'Invalid' }] },
        ]),
    });
    const ctx = createMockContext();
    await expect(service.getIndicator('INVALID.ID', ctx)).rejects.toMatchObject({
      data: { reason: 'indicator_not_found' },
    });
  });

  it('getIndicator: throws notFound when items array is empty', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => JSON.stringify([pagingObj({ total: 0 }), []]),
    });
    const ctx = createMockContext();
    await expect(service.getIndicator('NY.UNKNOWN.ID', ctx)).rejects.toMatchObject({
      data: { reason: 'indicator_not_found' },
    });
  });

  it('getIndicator: normalizes sparse indicator with null/missing fields', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([pagingObj(), [{ id: 'SH.MED.BEDS.ZS', name: 'Hospital beds' }]]),
    });
    const ctx = createMockContext();
    const result = await service.getIndicator('SH.MED.BEDS.ZS', ctx);
    expect(result.id).toBe('SH.MED.BEDS.ZS');
    expect(result.unit).toBe('');
    expect(result.sourceOrganization).toBe('');
    expect(result.topics).toHaveLength(0);
  });

  // ─── Provider markup in sourceNote ────────────────────────────────────────

  /** Live `/indicator/SE.PRM.INPT` source note, verbatim — a `</br>` inside a dash list. */
  const SE_PRM_INPT_NOTE =
    'School survey.  Total score is the sum of whether a school has:   , Functional blackboard    - Pens, pencils, exercise books </br> - Textbooks   - Fraction of students in class with a desk    - Used ICT in class and have access to ICT in the school.';

  /** Live `/indicator/SE.PRM.TSUP` source note, verbatim — a `<br>` before its last item. */
  const SE_PRM_TSUP_NOTE =
    'School survey.  Our teaching support indicator asks teachers about participation and the experience with several types of formal/informal training:      Pre,Service (Induction) Training:   - 0.5 Points. Had a pre-service training   - 0.5 Points.  Teacher reported receiving usable skills from training      Teacher practicum (teach a class with supervision)   - 0.5 Points. Teacher participated in a practicum   - 0.5 Points.  Practicum lasted more than 3 months and teacher spent more than one hour per day teaching to students.     In-Service Training:   - 0.5 Points. Had an in-service training   - 0.25 Points. In-service training lasted more than 2 total days   - 0.125 Points. More than 25% of the in-service training was done in the classroom.   - 0.125 Points. More than 50% of the in-service training was done in the classroom.     Opportunities for teachers to come together to share ways of improving teaching: <br>  - 1 Point if such opportunities exist.';

  function rawWithNote(id: string, sourceNote: string) {
    return { ...rawIndicatorFrom(id, 'Basic Inputs', '12', 'Education Statistics'), sourceNote };
  }

  it('getIndicator: turns a provider break tag into a line break, keeping both sides', async () => {
    mockResponse([pagingObj(), [rawWithNote('SE.PRM.INPT', SE_PRM_INPT_NOTE)]]);
    fetchWithTimeoutMock.mockResolvedValueOnce({ text: async () => XML_METADATA_NOT_FOUND });
    const ctx = createMockContext();
    const result = await service.getIndicator('SE.PRM.INPT', ctx);
    expect(result.sourceNote).toBe(
      'School survey.  Total score is the sum of whether a school has:   , Functional blackboard    - Pens, pencils, exercise books\n- Textbooks   - Fraction of students in class with a desk    - Used ICT in class and have access to ICT in the school.',
    );
  });

  it('searchIndicators: cleans the same markup on the search path', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [rawWithNote('SE.PRM.INPT', SE_PRM_INPT_NOTE), rawWithNote('SE.PRM.TSUP', SE_PRM_TSUP_NOTE)],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'school survey', page: 1, perPage: 50 },
      ctx,
    );
    const notes = result.indicators.map((i) => i.sourceNote);
    expect(notes.every((note) => !/<\/?br/i.test(note))).toBe(true);
    expect(notes[0]).toContain('exercise books\n- Textbooks');
    expect(notes[1]).toMatch(/improving teaching:\n- 1 Point if such opportunities exist\.$/);
  });

  it('getIndicator: strips other tags without their text and decodes entities', async () => {
    mockResponse([
      pagingObj(),
      [
        rawWithNote(
          'X.TEST',
          '<p>Share of <b>adults</b> &amp; youth<br/>aged &lt;15 &#8211; &#x2014; see &quot;Notes&quot;</p>',
        ),
      ],
    ]);
    fetchWithTimeoutMock.mockResolvedValueOnce({ text: async () => XML_METADATA_NOT_FOUND });
    const ctx = createMockContext();
    const result = await service.getIndicator('X.TEST', ctx);
    expect(result.sourceNote).toBe('Share of adults & youth\naged <15 – — see "Notes"');
  });

  /**
   * 29,542 of the 29,544 catalog entries carry no markup; their prose includes
   * literal angle brackets (`<$2.15 a day`, `<-2 standard deviations`) and raw
   * newline runs, all of which must come through byte-identical.
   */
  it('getIndicator: leaves a note without markup byte-identical', async () => {
    const note =
      'Share below the poverty line (<$2.15 a day).\n\n\nStunting is height <-2 standard deviations from the median; 5 > 3.';
    mockResponse([pagingObj(), [rawWithNote('SI.POV.TEST', note)]]);
    fetchWithTimeoutMock.mockResolvedValueOnce({ text: async () => XML_METADATA_NOT_FOUND });
    const ctx = createMockContext();
    const result = await service.getIndicator('SI.POV.TEST', ctx);
    expect(result.sourceNote).toBe(note);
  });

  // ─── getIndicator series metadata (#117) ──────────────────────────────────

  const XML_METADATA_NOT_FOUND =
    '<?xml version="1.0" encoding="utf-8"?><wb:error xmlns:wb="http://www.worldbank.org"><wb:message id="160" key="Data not found.">The provided parameter value is not valid or data not found.</wb:message></wb:error>';

  const SI_POV_GINI_META = {
    page: 1,
    pages: 1,
    per_page: '5000',
    total: 15,
    source: [
      {
        id: '2',
        name: 'World Development Indicators',
        concept: [
          {
            id: 'Series',
            variable: [
              {
                id: 'SI.POV.GINI',
                metatype: [
                  { id: 'Aggregationmethod', value: 'NA' },
                  { id: 'License_Type', value: 'CC BY-4.0' },
                  {
                    id: 'Limitationsandexceptions',
                    value:
                      '<p>Gini coefficients are <b>not</b> unique &amp; cannot be summed.</p><br/>See PIP.',
                  },
                  {
                    id: 'Othernotes',
                    value: 'Draws on >2000 household surveys across 169 countries.',
                  },
                  { id: 'Periodicity', value: 'Annual' },
                  { id: 'Referenceperiod', value: '1963-2025' },
                  {
                    id: 'Statisticalconceptandmethodology',
                    value:
                      'Methodology: Lorenz curve area &mdash; 0 to 100.<br/>Adjusted by household size.',
                  },
                  { id: 'Unitofmeasure', value: '%' },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  it('getIndicator: merges series metadata unit and short fields, keeping long fields null by default', async () => {
    mockResponse([
      pagingObj(),
      [
        {
          id: 'SI.POV.GINI',
          name: 'Gini index',
          unit: '',
          source: { id: '2', value: 'World Development Indicators' },
          sourceNote: 'Gini index measures income distribution.',
          sourceOrganization: 'World Bank PIP',
          topics: [{ id: '11', value: 'Poverty' }],
        },
      ],
    ]);
    mockResponse(SI_POV_GINI_META);

    const result = await service.getIndicator('SI.POV.GINI', createMockContext());
    expect(result).toMatchObject({
      id: 'SI.POV.GINI',
      unit: '%',
      aggregationMethod: 'NA',
      periodicity: 'Annual',
      referencePeriod: '1963-2025',
      license: 'CC BY-4.0',
      methodology: null,
      limitations: null,
      otherNotes: null,
    });
    expect(result.metadataNotice).toBeUndefined();
    expect(fetchWithTimeoutMock.mock.calls[1]?.[0]).toContain(
      '/sources/2/series/SI.POV.GINI/metadata',
    );
  });

  it('getIndicator: populates plainProse-cleaned methodology fields when includeMethodology is true', async () => {
    mockResponse([pagingObj(), [rawIndicatorFrom('SI.POV.GINI', 'Gini index', '2', 'WDI')]]);
    mockResponse(SI_POV_GINI_META);

    const result = await service.getIndicator('SI.POV.GINI', createMockContext(), {
      includeMethodology: true,
    });
    expect(result.methodology).toBe(
      'Methodology: Lorenz curve area &mdash; 0 to 100.\nAdjusted by household size.',
    );
    expect(result.limitations).toBe(
      'Gini coefficients are not unique & cannot be summed.\n\nSee PIP.',
    );
    expect(result.otherNotes).toBe('Draws on >2000 household surveys across 169 countries.');
  });

  it.each([
    [
      'DT.DOD.DECT.CD',
      '6',
      'International Debt Statistics',
      [
        { id: 'Aggregationmethod', value: 'Sum' },
        { id: 'Periodicity', value: 'Annual' },
      ],
      {
        unit: '',
        aggregationMethod: 'Sum',
        periodicity: 'Annual',
        referencePeriod: null,
        license: null,
        limitations: null,
      },
    ],
    [
      'CPTOTSAXN',
      '15',
      'Global Economic Monitor',
      [{ id: 'Longdefinition', value: 'CPI definition' }],
      {
        unit: '',
        aggregationMethod: null,
        periodicity: null,
        referencePeriod: null,
        license: null,
        limitations: null,
      },
    ],
    [
      'HD.HCI.OVRL',
      '63',
      'Human Capital Index',
      [{ id: 'License_Type', value: 'CC BY-4.0' }],
      {
        unit: '',
        aggregationMethod: null,
        periodicity: null,
        referencePeriod: null,
        license: 'CC BY-4.0',
        limitations: null,
      },
    ],
    [
      'NYGDPMKTPKDZ',
      '27',
      'GEP Economic Prospects',
      [
        { id: 'Aggregationmethod', value: 'GDP-weighted average' },
        { id: 'Periodicity', value: 'Semi-annual' },
        { id: 'Limitationsandexceptions', value: 'Fiscal year basis for select economies' },
      ],
      {
        unit: '',
        aggregationMethod: 'GDP-weighted average',
        periodicity: 'Semi-annual',
        referencePeriod: null,
        license: null,
        limitations: 'Fiscal year basis for select economies',
      },
    ],
  ] as const)(
    'getIndicator: handles sparse and metadataavailability=N sources (%s, source %s)',
    async (id, sourceId, sourceName, metatype, expected) => {
      mockResponse([pagingObj(), [rawIndicatorFrom(id, id, sourceId, sourceName)]]);
      mockResponse({
        page: 1,
        pages: 1,
        per_page: '5000',
        total: metatype.length,
        source: [
          {
            id: sourceId,
            name: sourceName,
            concept: [{ id: 'Series', variable: [{ id, metatype }] }],
          },
        ],
      });

      const result = await service.getIndicator(id, createMockContext(), {
        includeMethodology: true,
      });
      expect(result).toMatchObject(expected);
      expect(result.metadataNotice).toBeUndefined();
      // Metadata request is bounded to <= 5000 ms.
      expect(fetchWithTimeoutMock.mock.calls[1]?.[1]).toBeLessThanOrEqual(5_000);
    },
  );

  it('getIndicator: degrades with metadataNotice on unexpected JSON shape and names all 8 fields when includeMethodology=true', async () => {
    mockResponse([pagingObj(), [rawIndicatorFrom('SI.POV.GINI', 'Gini index', '2', 'WDI')]]);
    mockResponse({ unexpected: true });

    const result = await service.getIndicator('SI.POV.GINI', createMockContext(), {
      includeMethodology: true,
    });
    expect(result.aggregationMethod).toBeNull();
    expect(result.methodology).toBeNull();
    expect(result.metadataNotice).toMatch(
      /unit, aggregationMethod, periodicity, referencePeriod, license, methodology, limitations, and otherNotes/,
    );
  });

  it('getIndicator: treats XML id=160 metadata response as unpublished with no degradation notice', async () => {
    mockResponse([
      pagingObj(),
      [rawIndicatorFrom('SE.PRM.INPT', 'Basic Inputs', '12', 'Education Statistics')],
    ]);
    fetchWithTimeoutMock.mockResolvedValueOnce({ text: async () => XML_METADATA_NOT_FOUND });

    const result = await service.getIndicator('SE.PRM.INPT', createMockContext());
    expect(result).toMatchObject({
      unit: '',
      aggregationMethod: null,
      periodicity: null,
      referencePeriod: null,
      license: null,
      methodology: null,
      limitations: null,
      otherNotes: null,
    });
    expect(result.metadataNotice).toBeUndefined();
  });

  it('getIndicator: degrades to catalog record with metadataNotice on metadata error and never caches it', async () => {
    const catalogRow = [
      pagingObj(),
      [rawIndicatorFrom('SI.POV.GINI', 'Gini index', '2', 'World Development Indicators')],
    ];
    mockResponse(catalogRow);
    fetchWithTimeoutMock.mockRejectedValueOnce(new Error('metadata timeout'));
    mockResponse(catalogRow);
    mockResponse(SI_POV_GINI_META);

    const first = await service.getIndicator('SI.POV.GINI', createMockContext());
    expect(first.unit).toBe('');
    expect(first.aggregationMethod).toBeNull();
    expect(first.metadataNotice).toMatch(
      /unit.*aggregationMethod.*periodicity.*referencePeriod.*license/,
    );

    const second = await service.getIndicator('SI.POV.GINI', createMockContext());
    expect(second.unit).toBe('%');
    expect(second.metadataNotice).toBeUndefined();
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(4);
  });

  it('getIndicator: rethrows caller abort during metadata fetch instead of degrading', async () => {
    const controller = new AbortController();
    const abortReason = new Error('caller cancelled');
    mockResponse([pagingObj(), [rawIndicatorFrom('SI.POV.GINI', 'Gini index', '2', 'WDI')]]);
    fetchWithTimeoutMock.mockImplementationOnce(async () => {
      controller.abort(abortReason);
      throw abortReason;
    });

    await expect(
      service.getIndicator('SI.POV.GINI', createMockContext({ signal: controller.signal })),
    ).rejects.toBe(abortReason);
  });

  // ─── getCountry ───────────────────────────────────────────────────────────

  it('getCountry: normalizes a full country', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          pagingObj(),
          [
            {
              id: 'USA',
              iso2Code: 'US',
              name: 'United States',
              region: { id: 'NAC', value: 'North America' },
              incomeLevel: { id: 'HIC', value: 'High income' },
              lendingType: { value: 'Not classified' },
              capitalCity: 'Washington D.C.',
              longitude: '-77.032',
              latitude: '38.8895',
            },
          ],
        ]),
    });
    const ctx = createMockContext();
    const result = await service.getCountry('USA', ctx);
    expect(result).toMatchObject({
      id: 'USA',
      iso2: 'US',
      name: 'United States',
      region: { id: 'NAC', name: 'North America' },
      incomeLevel: { id: 'HIC', name: 'High income' },
      lendingType: 'Not classified',
      capitalCity: 'Washington D.C.',
      isAggregate: false,
    });
  });

  it('getCountry: detects aggregate when region.id = NA and incomeLevel.id = NA', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          pagingObj(),
          [
            {
              id: 'EAS',
              iso2Code: 'Z4',
              name: 'East Asia & Pacific',
              region: { id: 'NA', value: '' },
              incomeLevel: { id: 'NA', value: '' },
              lendingType: {},
              capitalCity: '',
              longitude: '',
              latitude: '',
            },
          ],
        ]),
    });
    const ctx = createMockContext();
    const result = await service.getCountry('EAS', ctx);
    expect(result.isAggregate).toBe(true);
    expect(result.id).toBe('EAS');
  });

  /**
   * `/country/{code}` resolves `USA;CAN` to both countries (Canada first) and
   * `all` to the whole listing (Aruba first). Taking the first row answered a
   * different entity than the one asked for, with no sign anything was dropped.
   */
  it.each([
    ['USA;CAN', [rawCountry('CAN', 'Canada'), rawCountry('USA', 'United States')], ['CAN', 'USA']],
    [
      'all',
      [rawCountry('ABW', 'Aruba'), rawCountry('AFE', 'Africa Eastern and Southern', true)],
      ['ABW', 'AFE'],
    ],
  ])(
    'getCountry: rejects %j, which resolves to more than one country',
    async (countryCode, rows, matchedIds) => {
      mockResponse([pagingObj({ total: rows.length }), rows]);
      const ctx = createMockContext();
      const err = await service.getCountry(countryCode, ctx).catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'multiple_countries', countryCode, matchedIds },
      });
      expect((err as McpError).message).toContain(`"${countryCode}"`);
      expect((err as McpError).message).toContain('worldbank_list_countries');
    },
  );

  it('getCountry: throws notFound on WbErrorEnvelope', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify({ message: [{ id: '120', key: 'Invalid country', value: 'Not found' }] }),
    });
    const ctx = createMockContext();
    await expect(service.getCountry('ZZ', ctx)).rejects.toMatchObject({
      data: { reason: 'country_not_found' },
    });
  });

  it('getCountry: throws notFound when items array is empty', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => JSON.stringify([pagingObj({ total: 0 }), []]),
    });
    const ctx = createMockContext();
    await expect(service.getCountry('ZZ', ctx)).rejects.toMatchObject({
      data: { reason: 'country_not_found' },
    });
  });

  it('getCountry: normalizes sparse country with null/missing fields', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          pagingObj(),
          [{ id: 'TCA', iso2Code: 'TC', name: 'Turks and Caicos Islands' }],
        ]),
    });
    const ctx = createMockContext();
    const result = await service.getCountry('TCA', ctx);
    expect(result.region).toMatchObject({ id: '', name: '' });
    expect(result.incomeLevel).toMatchObject({ id: '', name: '' });
    expect(result.lendingType).toBe('');
    expect(result.capitalCity).toBe('');
    expect(result.isAggregate).toBe(false); // neither id = "NA"
  });

  /**
   * `/v2/country` as upstream sends it (2026-11-11): four aggregate names and the
   * `LCN` and `SSF` region names on 90 country rows end in a space. No
   * income-level name does yet; ABW's is padded so the income-level trim is
   * exercised too.
   */
  const SPACED_ROWS = [
    {
      ...rawAggregate('SSF', 'ZG', 'Sub-Saharan Africa '),
      region: { id: 'NA', value: 'Aggregates' },
      incomeLevel: { id: 'NA', value: 'Aggregates' },
    },
    {
      ...rawCountry('AGO', 'Angola'),
      region: { id: 'SSF', value: 'Sub-Saharan Africa ' },
      incomeLevel: { id: 'LMC', value: 'Lower middle income' },
    },
    {
      ...rawCountry('ABW', 'Aruba'),
      region: { id: 'LCN', value: 'Latin America & Caribbean ' },
      incomeLevel: { id: 'HIC', value: 'High income ' },
    },
  ];

  it.each(SPACED_ROWS.map((row) => [row.id, row] as const))(
    'getCountry: trims the edge spaces upstream leaves on %s names',
    async (_id, row) => {
      mockResponse([pagingObj(), [row]]);
      const result = await service.getCountry(row.id, createMockContext());
      expect(result.name).toBe(row.name.trim());
      expect(result.region.name).toBe(row.region.value.trim());
      expect(result.incomeLevel.name).toBe(row.incomeLevel.value.trim());
    },
  );

  it('listCountries: trims the edge spaces upstream leaves on names', async () => {
    mockResponse([pagingObj({ total: SPACED_ROWS.length }), SPACED_ROWS]);
    const result = await service.listCountries(
      { includeAggregates: true, page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(
      result.countries.map((c) => ('region' in c ? [c.name, c.region?.name] : [c.name])),
    ).toEqual([
      ['Sub-Saharan Africa', 'Aggregates'],
      ['Angola', 'Sub-Saharan Africa'],
      ['Aruba', 'Latin America & Caribbean'],
    ]);
  });

  // ─── Catalog names: trimmed where they are normalized ─────────────────────

  describe('catalog names', () => {
    /** One `/v2/indicator` row: its ID, name, source, organization, and topics as given. */
    function catalogRow(
      id: string,
      name: string,
      source: [id: string, name: string],
      sourceOrganization: string,
      topics: Array<[id: string, name: string]>,
    ) {
      return {
        id,
        name,
        unit: '',
        source: { id: source[0], value: source[1] },
        // Not upstream's note: it lets one query reach every row.
        sourceNote: 'Padded catalog row.',
        sourceOrganization,
        topics: topics.map(([topicId, value]) => ({ id: topicId, value })),
      };
    }

    /**
     * Rows of the live catalog (2026-11-19), each padded where upstream pads it:
     * source 81's name opens with a space and source 46's ends in one, as do 13
     * topic names on indicator rows, 644 indicator names (205 at the start), and
     * 78 `sourceOrganization` values. `trimmed` is how each reads once normalized.
     */
    const PADDED = [
      {
        row: catalogRow(
          'BX.GRT.EXTA.CD.DT',
          'Grants, excluding technical cooperation (current US$)',
          ['81', ' International Debt Statistics: DSSI'],
          'World Bank, International Debt Statistics.',
          [['20', 'External Debt']],
        ),
        trimmed: {
          name: 'Grants, excluding technical cooperation (current US$)',
          sourceName: 'International Debt Statistics: DSSI',
          topics: ['External Debt'],
          sourceOrganization: 'World Bank, International Debt Statistics.',
        },
      },
      {
        row: catalogRow(
          'SI.POV.MDIM',
          'Multidimensional poverty headcount ratio (% of total population)',
          ['46', 'Sustainable Development Goals '],
          'Government statistical agencies. Data for EU countires are from the EUROSTAT',
          [['11', 'Poverty ']],
        ),
        trimmed: {
          name: 'Multidimensional poverty headcount ratio (% of total population)',
          sourceName: 'Sustainable Development Goals',
          topics: ['Poverty'],
          sourceOrganization:
            'Government statistical agencies. Data for EU countires are from the EUROSTAT',
        },
      },
      {
        row: catalogRow(
          'IC.FRM.BKWC.ZS',
          'Firms using banks to finance working capital (% of firms) ',
          ['2', 'World Development Indicators'],
          'Enterprise Surveys, World Bank (WB), uri: https://www.enterprisesurveys.org/en/data',
          [['12', 'Private Sector']],
        ),
        trimmed: {
          name: 'Firms using banks to finance working capital (% of firms)',
          sourceName: 'World Development Indicators',
          topics: ['Private Sector'],
          sourceOrganization:
            'Enterprise Surveys, World Bank (WB), uri: https://www.enterprisesurveys.org/en/data',
        },
      },
      {
        row: catalogRow(
          'SP.DYN.TFRT.Q1',
          ' Total fertility rate (TFR) (births per woman): Q1 (lowest)',
          ['39', 'Health Nutrition and Population Statistics by Wealth Quintile'],
          'Household Surveys (DHS, MICS)',
          [['8', 'Health ']],
        ),
        trimmed: {
          name: 'Total fertility rate (TFR) (births per woman): Q1 (lowest)',
          sourceName: 'Health Nutrition and Population Statistics by Wealth Quintile',
          topics: ['Health'],
          sourceOrganization: 'Household Surveys (DHS, MICS)',
        },
      },
      {
        row: catalogRow(
          'AG.AGR.TRAC.NO',
          'Agricultural machinery, tractors',
          ['57', 'WDI Database Archives'],
          'Food and Agriculture Organization, electronic files and web site.',
          [['1', 'Agriculture & Rural Development  ']],
        ),
        trimmed: {
          name: 'Agricultural machinery, tractors',
          sourceName: 'WDI Database Archives',
          topics: ['Agriculture & Rural Development'],
          sourceOrganization: 'Food and Agriculture Organization, electronic files and web site.',
        },
      },
      {
        row: catalogRow(
          '1.1_TOTAL.FINAL.ENERGY.CONSUM',
          'Total final energy consumption (TFEC)',
          ['35', 'Sustainable Energy for All'],
          'World Bank and International Energy Agency (IEA Statistics © OECD/IEA, http://www.iea.org/stats/index.asp).  ',
          [],
        ),
        trimmed: {
          name: 'Total final energy consumption (TFEC)',
          sourceName: 'Sustainable Energy for All',
          topics: [],
          sourceOrganization:
            'World Bank and International Energy Agency (IEA Statistics © OECD/IEA, http://www.iea.org/stats/index.asp).',
        },
      },
    ];

    const PADDED_ROWS = PADDED.map(({ row }) => row);

    /** Each indicator's name, source name, and topic names, by ID. */
    function namesOf(
      indicators: Array<{
        id: string;
        name: string;
        sourceName: string;
        topics: Array<{ name: string }>;
      }>,
    ) {
      return new Map(
        indicators.map((i) => [
          i.id,
          { name: i.name, sourceName: i.sourceName, topics: i.topics.map((t) => t.name) },
        ]),
      );
    }

    const TRIMMED_NAMES = new Map(
      PADDED.map(({ row, trimmed: { sourceOrganization: _, ...names } }) => [row.id, names]),
    );

    it('listSources: trims the edge spaces upstream leaves on source names', async () => {
      // `/v2/source` rows 46 and 81 as upstream sends them (2026-11-19).
      mockResponse([
        { page: '1', pages: '1', per_page: '100', total: '2' },
        [
          {
            id: '46',
            name: 'Sustainable Development Goals ',
            code: 'SDG',
            lastupdated: '2022-07-22',
          },
          {
            id: '81',
            name: ' International Debt Statistics: DSSI',
            code: 'DSI',
            lastupdated: '2026-11-05',
          },
        ],
      ]);
      const result = await service.listSources(1, 100, createMockContext());
      expect(result.sources.map((s) => [s.id, s.name])).toEqual([
        ['46', 'Sustainable Development Goals'],
        ['81', 'International Debt Statistics: DSSI'],
      ]);
    });

    it.each([
      ['the whole catalog, by keyword', { query: 'padded' }],
      ['a selected source, by keyword', { query: 'padded', sourceId: '81' }],
      ['a selected source, browsed', { sourceId: '81' }],
    ])(
      'searchIndicators: trims names, source names, and topic names over %s',
      async (_path, filters) => {
        mockResponse([pagingObj({ total: PADDED_ROWS.length }), PADDED_ROWS]);
        const result = await service.searchIndicators(
          { ...filters, page: 1, perPage: 50 },
          createMockContext(),
        );
        expect(namesOf(result.indicators)).toEqual(TRIMMED_NAMES);
      },
    );

    it('searchIndicators: matches a padded name exactly, as its trimmed form', async () => {
      mockResponse([pagingObj({ total: PADDED_ROWS.length }), PADDED_ROWS]);
      const result = await service.searchIndicators(
        {
          query: 'Firms using banks to finance working capital (% of firms)',
          page: 1,
          perPage: 50,
        },
        createMockContext(),
      );
      expect(result.indicators.map((i) => [i.id, i.name])).toEqual([
        ['IC.FRM.BKWC.ZS', 'Firms using banks to finance working capital (% of firms)'],
      ]);
    });

    it.each(PADDED.map(({ row, trimmed }) => [row.id, row, trimmed] as const))(
      'getIndicator: trims every name and the source organization of %s',
      async (id, row, trimmed) => {
        mockResponse([pagingObj(), [row]]);
        fetchWithTimeoutMock.mockResolvedValueOnce({ text: async () => XML_METADATA_NOT_FOUND });
        const result = await service.getIndicator(id, createMockContext());
        expect({
          name: result.name,
          sourceName: result.sourceName,
          topics: result.topics.map((t) => t.name),
          sourceOrganization: result.sourceOrganization,
        }).toEqual(trimmed);
      },
    );
  });

  // ─── Page counts of an empty result ───────────────────────────────────────

  describe('page count of an empty result', () => {
    it.each([
      ['the whole catalog', {}],
      ['a selected source', { sourceId: '81' }],
      ['a selected topic', { topicId: '1' }],
    ])(
      'searchIndicators: counts a keyword search of %s that matched nothing as one page',
      async (_scope, scope) => {
        mockResponse([pagingObj({ total: 1 }), [rawIndicator('SP.POP.TOTL', 'Population, total')]]);
        const result = await service.searchIndicators(
          { query: 'zzzzqqq', ...scope, page: 1, perPage: 50 },
          createMockContext(),
        );
        expect(result).toMatchObject({ indicators: [], total: 0, page: 1, pages: 1 });
      },
    );

    it('searchIndicators: counts an empty topic-and-source browse as one page, not upstream pages: 0', async () => {
      // `/v2/topic/1/indicator?source=81` as upstream answers it (2026-11-19).
      mockResponse([{ page: 1, pages: 0, per_page: '50', total: 0 }, []]);
      const result = await service.searchIndicators(
        { topicId: '1', sourceId: '81', page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(result).toMatchObject({ indicators: [], total: 0, page: 1, pages: 1 });
    });

    it('searchIndicators: keeps counting a non-empty keyword result at ceil(total / perPage)', async () => {
      mockResponse([
        pagingObj({ total: 5 }),
        ['A', 'B', 'C', 'D', 'E'].map((suffix) => rawIndicator(`SP.POP.${suffix}`, 'Population')),
      ]);
      const result = await service.searchIndicators(
        { query: 'population', page: 1, perPage: 2 },
        createMockContext(),
      );
      expect(result).toMatchObject({ total: 5, pages: 3 });
    });

    it('getData: counts an empty whole-series read as one page, not upstream pages: 0', async () => {
      mockResponse([pagingObj({ page: 1, pages: 0, total: 0 }), null]);
      const result = await service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'all', page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(result).toMatchObject({ data: [], total: 0, page: 1, pages: 1 });
    });
  });

  // ─── lookupCountry ────────────────────────────────────────────────────────

  it('lookupCountry: resolves either identifier, in any case, to both', async () => {
    mockAggregateLookup();
    const ctx = createMockContext();

    const afe = {
      id: 'AFE',
      iso2: 'ZH',
      name: 'Africa Eastern and Southern',
      isAggregate: true,
    };
    await expect(service.lookupCountry('zh', ctx)).resolves.toEqual(afe);
    await expect(service.lookupCountry('AFE', ctx)).resolves.toEqual(afe);
    await expect(service.lookupCountry(' 1w ', ctx)).resolves.toEqual({
      id: 'WLD',
      iso2: '1W',
      name: 'World',
      isAggregate: true,
    });
    // One listing request serves every lookup.
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
  });

  it('lookupCountry: reports whether the entity is an aggregate, by either identifier', async () => {
    mockAggregateLookup();
    const ctx = createMockContext();

    await expect(service.lookupCountry('USA', ctx)).resolves.toMatchObject({
      isAggregate: false,
    });
    await expect(service.lookupCountry('US', ctx)).resolves.toMatchObject({ isAggregate: false });
    await expect(service.lookupCountry('WLD', ctx)).resolves.toMatchObject({ isAggregate: true });
    await expect(service.lookupCountry('zh', ctx)).resolves.toMatchObject({ isAggregate: true });
  });

  it('lookupCountry: answers undefined for a code the listing does not carry', async () => {
    mockAggregateLookup();
    await expect(service.lookupCountry('QQ', createMockContext())).resolves.toBeUndefined();
  });

  // ─── Shared reference loads ───────────────────────────────────────────────

  /**
   * Answer every request with `body` once the returned gate is released, failing
   * early the way the framework's fetch does when the signal it was handed
   * aborts first. Each load here is a single request.
   */
  function heldResponse(body: unknown) {
    const gate = holdOpen(1);
    fetchWithTimeoutMock.mockImplementation(
      async (_url: string, _timeout: number, _ctx: unknown, options?: { signal?: AbortSignal }) => {
        await gate.wait(options?.signal);
        return { text: async () => JSON.stringify(body) };
      },
    );
    return gate;
  }

  const COUNTRY_LISTING = [
    pagingObj({ total: 2 }),
    [rawCountry('USA', 'United States'), rawAggregate('WLD', '1W', 'World')],
  ];
  const CATALOG = [pagingObj(), [rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita')]];

  it('fails only the caller that cancels while a concurrent caller shares the country index load', async () => {
    const gate = heldResponse(COUNTRY_LISTING);
    const cancelled = new AbortController();

    const first = service.lookupCountry('1W', createMockContext({ signal: cancelled.signal }));
    await gate.entered;
    const second = service.lookupCountry('1W', createMockContext());
    cancelled.abort();
    gate.release();

    const [cancelledOutcome, concurrentOutcome] = await Promise.allSettled([first, second]);

    expect(concurrentOutcome).toEqual({
      status: 'fulfilled',
      value: { id: 'WLD', iso2: '1W', name: 'World', isAggregate: true },
    });
    expect(cancelledOutcome).toEqual({ status: 'rejected', reason: cancelled.signal.reason });
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
  });

  it('fails only the caller that cancels while a concurrent caller shares the indicator catalog load', async () => {
    const gate = heldResponse(CATALOG);
    const cancelled = new AbortController();
    const search = { query: 'gdp', page: 1, perPage: 10 };

    const first = service.searchIndicators(search, createMockContext({ signal: cancelled.signal }));
    await gate.entered;
    const second = service.searchIndicators(search, createMockContext());
    cancelled.abort();
    gate.release();

    const [cancelledOutcome, concurrentOutcome] = await Promise.allSettled([first, second]);

    expect(concurrentOutcome).toMatchObject({ status: 'fulfilled', value: { total: 1 } });
    expect(cancelledOutcome).toEqual({ status: 'rejected', reason: cancelled.signal.reason });
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a reference load every caller abandoned, and serves the next caller from it', async () => {
    const gate = heldResponse(COUNTRY_LISTING);
    const cancelled = new AbortController();

    const abandoned = service.lookupCountry('1W', createMockContext({ signal: cancelled.signal }));
    await gate.entered;
    cancelled.abort();
    await expect(abandoned).rejects.toThrow();

    gate.release();
    await drainMicrotasks();
    await expect(service.lookupCountry('1W', createMockContext())).resolves.toEqual({
      id: 'WLD',
      iso2: '1W',
      name: 'World',
      isAggregate: true,
    });
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
  });

  // ─── listCountries ────────────────────────────────────────────────────────

  it('listCountries: excludes aggregates by default', async () => {
    const raw = [
      {
        id: 'US',
        iso2Code: 'US',
        name: 'United States',
        region: { id: 'NAC', value: 'North America' },
        incomeLevel: { id: 'HIC', value: 'High income' },
        lendingType: {},
        capitalCity: '',
        longitude: '',
        latitude: '',
      },
      {
        id: 'EAS',
        iso2Code: 'Z4',
        name: 'East Asia & Pacific',
        region: { id: 'NA', value: '' },
        incomeLevel: { id: 'NA', value: '' },
        lendingType: {},
        capitalCity: '',
        longitude: '',
        latitude: '',
      },
    ];
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => JSON.stringify([pagingObj({ total: 2, per_page: 300 }), raw]),
    });
    const ctx = createMockContext();
    const result = await service.listCountries(
      { includeAggregates: false, page: 1, perPage: 50 },
      ctx,
    );
    expect(result.countries).toHaveLength(1);
    expect(result.countries[0]?.id).toBe('US');
    expect(result.total).toBe(1); // re-paginated total reflects filtered count
  });

  it('listCountries: includes aggregates when requested', async () => {
    const raw = [
      {
        id: 'US',
        iso2Code: 'US',
        name: 'United States',
        region: { id: 'NAC', value: 'North America' },
        incomeLevel: { id: 'HIC', value: 'High income' },
        lendingType: {},
        capitalCity: '',
        longitude: '',
        latitude: '',
      },
      {
        id: 'EAS',
        iso2Code: 'Z4',
        name: 'East Asia & Pacific',
        region: { id: 'NA', value: '' },
        incomeLevel: { id: 'NA', value: '' },
        lendingType: {},
        capitalCity: '',
        longitude: '',
        latitude: '',
      },
    ];
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => JSON.stringify([pagingObj({ total: 2 }), raw]),
    });
    const ctx = createMockContext();
    const result = await service.listCountries(
      { includeAggregates: true, page: 1, perPage: 50 },
      ctx,
    );
    expect(result.countries).toHaveLength(2);
    expect(result.total).toBe(2);
  });

  it('listCountries: throws notFound on invalid filter (WbErrorEnvelope)', async () => {
    mockResponse([pagingObj({ total: 1 }), [{ code: 'SSF', name: 'Sub-Saharan Africa' }]]);
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify({ message: [{ id: '120', key: 'Invalid region', value: 'Bad filter' }] }),
    });
    const ctx = createMockContext();
    await expect(
      service.listCountries(
        { region: 'BOGUS', includeAggregates: false, page: 1, perPage: 50 },
        ctx,
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_filter' } });
  });

  it('listCountries: correctly paginates client-filtered results', async () => {
    // 3 non-aggregate countries, perPage=2 → page 2 returns the 3rd
    const raw = [
      {
        id: 'US',
        iso2Code: 'US',
        name: 'United States',
        region: { id: 'NAC', value: 'North America' },
        incomeLevel: { id: 'HIC', value: 'High income' },
        lendingType: {},
        capitalCity: '',
        longitude: '',
        latitude: '',
      },
      {
        id: 'DE',
        iso2Code: 'DE',
        name: 'Germany',
        region: { id: 'ECS', value: 'Europe' },
        incomeLevel: { id: 'HIC', value: 'High income' },
        lendingType: {},
        capitalCity: '',
        longitude: '',
        latitude: '',
      },
      {
        id: 'JP',
        iso2Code: 'JP',
        name: 'Japan',
        region: { id: 'EAS', value: 'East Asia' },
        incomeLevel: { id: 'HIC', value: 'High income' },
        lendingType: {},
        capitalCity: '',
        longitude: '',
        latitude: '',
      },
    ];
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => JSON.stringify([pagingObj({ total: 3, per_page: 300 }), raw]),
    });
    const ctx = createMockContext();
    const result = await service.listCountries(
      { includeAggregates: false, page: 2, perPage: 2 },
      ctx,
    );
    expect(result.countries).toHaveLength(1);
    expect(result.countries[0]?.id).toBe('JP');
    expect(result.total).toBe(3);
    expect(result.pages).toBe(2);
  });

  it('listCountries: reaches an entity on upstream page 2 when excluding aggregates', async () => {
    mockResponse([
      pagingObj({ pages: 2, total: 4 }),
      [rawCountry('US', 'United States'), rawCountry('EAS', 'East Asia & Pacific', true)],
    ]);
    mockResponse([
      pagingObj({ page: 2, pages: 2, total: 4 }),
      [rawCountry('ZW', 'Zimbabwe'), rawCountry('WLD', 'World', true)],
    ]);
    const ctx = createMockContext();
    const result = await service.listCountries(
      { includeAggregates: false, page: 1, perPage: 50 },
      ctx,
    );
    // The caller must actually receive the page-2 country, not merely trigger the fetch.
    expect(result.countries.map((c) => c.id)).toEqual(['US', 'ZW']);
    expect(result.total).toBe(2);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('listCountries: passes page/per_page straight through when including aggregates', async () => {
    mockResponse([
      pagingObj({ page: 3, pages: 4, total: 295, per_page: 100 }),
      [rawCountry('US', 'United States')],
    ]);
    const ctx = createMockContext();
    const result = await service.listCountries(
      { includeAggregates: true, page: 3, perPage: 100 },
      ctx,
    );
    const url = fetchWithTimeoutMock.mock.calls[0]?.[0] as string;
    expect(url).toContain('page=3');
    expect(url).toContain('per_page=100');
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
    expect(result.total).toBe(295);
    expect(result.page).toBe(3);
    expect(result.pages).toBe(4);
  });

  /** A listing of `countries` economies and `aggregates` aggregates, economies first. */
  function listingOf(countries: number, aggregates: number) {
    const rows = [
      ...Array.from({ length: countries }, (_, i) => rawCountry(`C${i + 1}`, `Country ${i + 1}`)),
      ...Array.from({ length: aggregates }, (_, i) =>
        rawCountry(`A${i + 1}`, `Aggregate ${i + 1}`, true),
      ),
    ];
    return [pagingObj({ total: rows.length, per_page: '10000' }), rows];
  }

  it.each([
    [100, 100],
    [150, 150],
    [300, 300],
    [301, 300],
  ])(
    'listCountries: asks upstream for per_page=%i as %i entries when including aggregates',
    async (perPage, served) => {
      mockResponse([pagingObj({ total: 295, pages: Math.ceil(295 / served) }), []]);
      const result = await service.listCountries(
        { includeAggregates: true, page: 1, perPage },
        createMockContext(),
      );
      const url = new URL(fetchWithTimeoutMock.mock.calls[0]?.[0] as string);
      expect(url.searchParams.get('per_page')).toBe(String(served));
      expect(result).toMatchObject({ perPage: served, total: 295 });
    },
  );

  it('listCountries: pages a locally filtered listing at the served size, without skipping or repeating', async () => {
    const pageAt = async (page: number) => {
      mockResponse(listingOf(217, 78));
      return service.listCountries(
        { includeAggregates: false, page, perPage: 300 },
        createMockContext(),
      );
    };
    const pages = [await pageAt(1), await pageAt(2), await pageAt(3)];

    expect(pages.map((p) => p.countries.length)).toEqual([217, 0, 0]);
    expect(pages.map((p) => [p.perPage, p.pages, p.total])).toEqual(
      Array.from({ length: 3 }, () => [300, 1, 217]),
    );
    expect(pages.flatMap((p) => p.countries.map((c) => c.id))).toEqual(
      Array.from({ length: 217 }, (_, i) => `C${i + 1}`),
    );
  });

  /**
   * `/country?lendingType=IDX` as upstream answers it: every entry twice, in
   * adjacent identical objects, and both copies counted in `paging.total`
   * (118 rows, 59 countries on 2026-09-25).
   */
  function doubledLendingListing() {
    const rows = ['AFG', 'BDI', 'BEN'].flatMap((id) => {
      const row = { ...rawCountry(id, id), lendingType: { id: 'IDX', value: 'IDA' } };
      return [row, { ...row }];
    });
    return [pagingObj({ total: rows.length, per_page: '10000' }), rows];
  }

  it.each([false, true])(
    'listCountries: sends lendingType and counts each doubled entry once (include_aggregates=%s)',
    async (includeAggregates) => {
      mockResponse(doubledLendingListing());
      const result = await service.listCountries(
        { lendingType: 'IDX', includeAggregates, page: 2, perPage: 2 },
        createMockContext(),
      );

      const url = new URL(String(fetchWithTimeoutMock.mock.calls[0]?.[0]));
      expect(url.searchParams.get('lendingType')).toBe('IDX');
      // Upstream paging double-counts, so the whole scope is fetched and paged here.
      expect(url.searchParams.get('per_page')).toBe('10000');
      expect(url.searchParams.get('page')).toBe('1');
      expect(result.countries.map((c) => c.id)).toEqual(['BEN']);
      expect(result).toMatchObject({ total: 3, page: 2, pages: 2 });
    },
  );

  it('listCountries: combines lendingType with region and incomeLevel upstream', async () => {
    mockResponse([pagingObj({ total: 0 }), []]);
    const result = await service.listCountries(
      {
        region: 'NAC',
        incomeLevel: 'LIC',
        lendingType: 'IDX',
        includeAggregates: false,
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );

    const params = new URL(String(fetchWithTimeoutMock.mock.calls[0]?.[0])).searchParams;
    expect(params.get('region')).toBe('NAC');
    expect(params.get('incomeLevel')).toBe('LIC');
    expect(params.get('lendingType')).toBe('IDX');
    expect(result).toMatchObject({ countries: [], total: 0, pages: 1 });
  });

  it.each([false, true])(
    'listCountries: sends no lendingType when none is asked for (include_aggregates=%s)',
    async (includeAggregates) => {
      mockResponse([pagingObj({ total: 1 }), [rawCountry('US', 'United States')]]);
      await service.listCountries({ includeAggregates, page: 1, perPage: 50 }, createMockContext());

      const url = new URL(String(fetchWithTimeoutMock.mock.calls[0]?.[0]));
      expect(url.searchParams.has('lendingType')).toBe(false);
    },
  );

  // ─── listCountries: source-scoped listing ─────────────────────────────────

  /** Answer each request by URL path; an unrouted path fails the test. */
  function routeByPath(routes: Record<string, unknown>) {
    fetchWithTimeoutMock.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url);
      if (!Object.hasOwn(routes, pathname)) throw new Error(`Unrouted upstream request: ${url}`);
      return { text: async () => JSON.stringify(routes[pathname]) };
    });
  }

  /** The three requests a source entity listing makes: the source, its concepts, its entities. */
  function sourceListingRoutes(sourceId: string, entities: Array<[id: string, name: string]>) {
    const source = [{ id: sourceId, name: `Source ${sourceId}` }];
    return {
      [`/v2/source/${sourceId}`]: [pagingObj(), source],
      [`/v2/sources/${sourceId}/concepts`]: {
        ...pagingObj({ total: 3 }),
        source: [
          { ...source[0], concept: ['Country', 'Series', 'Time'].map((id) => ({ id, value: id })) },
        ],
      },
      [`/v2/sources/${sourceId}/country`]: {
        ...pagingObj({ total: entities.length, per_page: 10_000 }),
        source: [
          {
            ...source[0],
            concept: [
              {
                id: 'Country',
                name: 'Country',
                variable: entities.map(([id, value]) => ({ id, value })),
              },
            ],
          },
        ],
      },
    };
  }

  /** Requests made to `pathname`, as URLs. */
  function requestsTo(pathname: string): URL[] {
    return fetchWithTimeoutMock.mock.calls
      .map(([url]) => new URL(String(url)))
      .filter((url) => url.pathname === pathname);
  }

  it('listCountries: reads a source listing whole once and pages it locally at the served size', async () => {
    const entities = Array.from(
      { length: 7 },
      (_, i) => [`E${i + 1}`, `Entity ${i + 1}`] as [string, string],
    );
    routeByPath(sourceListingRoutes('50', entities));
    const pageAt = (page: number) =>
      service.listCountries(
        { sourceId: '50', includeAggregates: false, page, perPage: 3 },
        createMockContext(),
      );
    const pages = [await pageAt(1), await pageAt(2), await pageAt(3), await pageAt(4)];

    expect(pages.map((p) => p.countries.map((c) => c.id))).toEqual([
      ['E1', 'E2', 'E3'],
      ['E4', 'E5', 'E6'],
      ['E7'],
      [],
    ]);
    expect(pages.map((p) => [p.total, p.pages, p.perPage])).toEqual(
      Array.from({ length: 4 }, () => [7, 3, 3]),
    );
    expect(pages[0]?.countries[0]).toEqual({ id: 'E1', name: 'Entity 1', sourceId: '50' });
    // One full read of the listing serves every page.
    const listing = requestsTo('/v2/sources/50/country');
    expect(listing).toHaveLength(1);
    expect(listing[0]?.searchParams.get('per_page')).toBe('10000');
  });

  // ─── listCountries: filter ────────────────────────────────────────────────

  /** Rows of `/v2/sources/50/country` (Subnational Population), 2026-11-11. */
  const KENYA_50: Array<[string, string]> = [
    ['KEN', 'Kenya'],
    ['KEN_Central_KE.CN_51325_KEN001', 'Kenya, Central'],
    ['KEN_Coast_KE.CO_51326_KEN002', 'Kenya, Coast'],
    ['KEN_Eastern_KE.EA_51327_KEN003', 'Kenya, Eastern'],
    ['KEN_Nairobi_Province_KE.NP_51328_KEN004', 'Kenya, Nairobi'],
    ['KEN_North_Eastern_KE.NE_51329_KEN005', 'Kenya, North Eastern'],
    ['KEN_Nyanza_KE.NY_51330_KEN006', 'Kenya, Nyanza'],
    ['KEN_Rift_Valley_KE.RV_51331_KEN007', 'Kenya, Rift Valley'],
    ['KEN_Western_KE.WE_51332_KEN008', 'Kenya, Western'],
  ];
  const SOURCE_50: Array<[string, string]> = [
    ['EST_Parnu_EE.PR_1219_EST008', 'Estonia, Pärnu'],
    ['IND_Kerala_IN.KL_1495_IND016', 'India, Kerala'],
    ...KENYA_50,
    ['KGZ_Naryn_KG.NA_1779_KGZ005', 'Kyrgyz Republic, Naryn'],
  ];

  /** Rows of `/v2/sources/38/country` (Subnational Poverty), 2026-11-11. */
  const ZAMBIA_38: Array<[string, string]> = [
    ['ZM', 'Zambia'],
    ['ZM.CE', 'Central'],
    ['ZM.CO', 'Copperbelt'],
    ['ZM.ES', 'Eastern'],
    ['ZM.LP', 'Luapula'],
    ['ZM.LS', 'Lusaka'],
    ['ZM.NR', 'Northern'],
    ['ZM.NW', 'North-Western'],
    ['ZM.SO', 'Southern'],
    ['ZM.WE', 'Western'],
  ];
  const SOURCE_38: Array<[string, string]> = [
    ['CR.PC_AGG_POV', 'Pacífico Central Region'],
    ['KZ.ZM', 'Jambylslkaya'],
    ['LV.ZM', 'Zemgale'],
    ['UG.WE', 'Western'],
    ...ZAMBIA_38,
  ];

  const ids = (entries: Array<[string, string]>) => entries.map(([id]) => id);

  it.each([
    ['Kenya', '50', ids(KENYA_50)],
    ['nairobi kenya', '50', ['KEN_Nairobi_Province_KE.NP_51328_KEN004']],
    ['kenya, NAIROBI', '50', ['KEN_Nairobi_Province_KE.NP_51328_KEN004']],
    ['Nair', '50', ['KEN_Nairobi_Province_KE.NP_51328_KEN004']],
    ['parnu', '50', ['EST_Parnu_EE.PR_1219_EST008']],
    ['ESTONIA PÄRNU', '50', ['EST_Parnu_EE.PR_1219_EST008']],
    ['ZM', '38', ['KZ.ZM', 'LV.ZM', ...ids(ZAMBIA_38)]],
    ['zm.', '38', ['KZ.ZM', 'LV.ZM', ...ids(ZAMBIA_38)]],
    ['pacifico', '38', ['CR.PC_AGG_POV']],
    // "North-Western" holds "western" too; Uganda's UG.WE "Western" holds no "zm".
    ['western zm', '38', ['ZM.NW', 'ZM.WE']],
  ])(
    'listCountries: source filter %j matches the id and name together',
    async (filter, sourceId, expected) => {
      routeByPath(sourceListingRoutes(sourceId, sourceId === '50' ? SOURCE_50 : SOURCE_38));
      const result = await service.listCountries(
        { sourceId, includeAggregates: false, filter, page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(result.countries.map((c) => c.id)).toEqual(expected);
      expect(result).toMatchObject({ total: expected.length, pages: 1, perPage: 50 });
    },
  );

  it('listCountries: pages filter matches at the served size, past the end included', async () => {
    routeByPath(sourceListingRoutes('50', SOURCE_50));
    const pageAt = (page: number) =>
      service.listCountries(
        { sourceId: '50', includeAggregates: false, filter: 'kenya', page, perPage: 4 },
        createMockContext(),
      );
    const pages = [await pageAt(1), await pageAt(2), await pageAt(3), await pageAt(4)];

    expect(pages.flatMap((p) => p.countries.map((c) => c.id))).toEqual(ids(KENYA_50));
    expect(pages.map((p) => p.countries.length)).toEqual([4, 4, 1, 0]);
    expect(pages.map((p) => [p.total, p.pages, p.page])).toEqual([
      [9, 3, 1],
      [9, 3, 2],
      [9, 3, 3],
      [9, 3, 4],
    ]);
  });

  it('listCountries: a filter nothing matches leaves an empty first page and a zero total', async () => {
    routeByPath(sourceListingRoutes('50', SOURCE_50));
    const result = await service.listCountries(
      { sourceId: '50', includeAggregates: false, filter: 'kenya provinces', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result).toEqual({ countries: [], total: 0, page: 1, pages: 1, perPage: 50 });
  });

  it('listCountries: a filter without letters or digits holds no word, so every entry matches', async () => {
    routeByPath(sourceListingRoutes('50', SOURCE_50));
    const result = await service.listCountries(
      { sourceId: '50', includeAggregates: false, filter: '., -', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.total).toBe(SOURCE_50.length);
  });

  it('listCountries: leaves the cached source listing whole after a filtered call', async () => {
    routeByPath(sourceListingRoutes('50', SOURCE_50));
    const list = (filter?: string) =>
      service.listCountries(
        {
          sourceId: '50',
          includeAggregates: false,
          ...(filter && { filter }),
          page: 1,
          perPage: 50,
        },
        createMockContext(),
      );
    await list('nairobi kenya');
    const whole = await list();
    expect(whole.countries.map((c) => c.id)).toEqual(ids(SOURCE_50));
    expect((await list('kenya')).total).toBe(KENYA_50.length);
  });

  it.each([
    { region: 'SSF' },
    { incomeLevel: 'LIC' },
    { lendingType: 'IDX' },
    { includeAggregates: true },
  ])(
    'listCountries: keeps rejecting %j beside filter on a source listing, before any request',
    async (classification) => {
      routeByPath(sourceListingRoutes('50', SOURCE_50));
      await expect(
        service.listCountries(
          {
            sourceId: '50',
            includeAggregates: false,
            filter: 'Kenya',
            page: 1,
            perPage: 50,
            ...classification,
          },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'unsupported_source_filter' },
      });
      expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
    },
  );

  /** `/v2/country` rows (2026-11-11): the 14 Sub-Saharan aggregates and a few economies. */
  const SUB_SAHARAN_AGGREGATES: Array<[string, string, string]> = [
    ['BSS', 'B6', 'Sub-Saharan Africa (IBRD-only countries)'],
    ['CAA', 'C9', 'Sub-Saharan Africa (IFC classification)'],
    ['DNS', 'N6', 'IDA countries in Sub-Saharan Africa not classified as fragile situations '],
    ['DSF', 'F6', 'IDA countries in Sub-Saharan Africa classified as fragile situations '],
    ['DSS', 'D6', 'Sub-Saharan Africa (IDA-eligible countries)'],
    ['FXS', '6F', 'IDA countries classified as fragile situations, excluding Sub-Saharan Africa'],
    ['NRS', '6X', 'Non-resource rich Sub-Saharan Africa countries'],
    [
      'NXS',
      '6N',
      'IDA countries not classified as fragile situations, excluding Sub-Saharan Africa',
    ],
    ['RRS', 'R6', 'Resource rich Sub-Saharan Africa countries'],
    ['SSA', 'ZF', 'Sub-Saharan Africa (excluding high income)'],
    ['SSF', 'ZG', 'Sub-Saharan Africa '],
    ['SXZ', 'A4', 'Sub-Saharan Africa excluding South Africa'],
    ['TSS', 'T6', 'Sub-Saharan Africa (IDA & IBRD countries)'],
    ['XZN', 'A5', 'Sub-Saharan Africa excluding South Africa and Nigeria'],
  ];
  const GLOBAL_ROWS = [
    ...SUB_SAHARAN_AGGREGATES.map(([id, iso2, name]) => rawAggregate(id, iso2, name)),
    { ...rawCountry('CIV', "Cote d'Ivoire"), region: { id: 'SSF', value: 'Sub-Saharan Africa ' } },
    {
      ...rawCountry('COD', 'Congo, Dem. Rep.'),
      region: { id: 'SSF', value: 'Sub-Saharan Africa ' },
    },
    { ...rawCountry('COG', 'Congo, Rep.'), region: { id: 'SSF', value: 'Sub-Saharan Africa ' } },
    rawCountry('KOR', 'Korea, Rep.'),
    rawCountry('PRK', "Korea, Dem. People's Rep."),
  ];

  it.each([
    ['Sub-Saharan', true, SUB_SAHARAN_AGGREGATES.map(([id]) => id)],
    ['Sub-Saharan', false, []],
    ['korea', false, ['KOR', 'PRK']],
    ['CONGO', true, ['COD', 'COG']],
    ['cote', false, ['CIV']],
    ['ssf', true, ['SSF']],
  ] as const)(
    'listCountries: global filter %j (include_aggregates=%s) reads the whole listing',
    async (filter, includeAggregates, expected) => {
      routeByPath({ '/v2/country': [pagingObj({ total: GLOBAL_ROWS.length }), GLOBAL_ROWS] });
      const result = await service.listCountries(
        { includeAggregates, filter, page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(result.countries.map((c) => c.id)).toEqual(expected);
      expect(result).toMatchObject({ total: expected.length, pages: 1 });
      // The one-page path would have sent page/per_page through and counted upstream's total.
      const [request, ...rest] = requestsTo('/v2/country');
      expect(rest).toEqual([]);
      expect(request?.searchParams.get('per_page')).toBe('10000');
      expect(request?.searchParams.get('page')).toBe('1');
    },
  );

  it('listCountries: pages global filter matches locally at the served size', async () => {
    routeByPath({ '/v2/country': [pagingObj({ total: GLOBAL_ROWS.length }), GLOBAL_ROWS] });
    const pageAt = (page: number) =>
      service.listCountries(
        { includeAggregates: true, filter: 'saharan', page, perPage: 5 },
        createMockContext(),
      );
    const pages = [await pageAt(1), await pageAt(2), await pageAt(3), await pageAt(4)];
    expect(pages.map((p) => p.countries.length)).toEqual([5, 5, 4, 0]);
    expect(pages.flatMap((p) => p.countries.map((c) => c.id))).toEqual(
      SUB_SAHARAN_AGGREGATES.map(([id]) => id),
    );
    expect(pages.map((p) => [p.total, p.pages])).toEqual(Array.from({ length: 4 }, () => [14, 3]));
  });

  it('listCountries: sends region, income_level and lending_type upstream and filters what comes back', async () => {
    const doubled = ['COD', 'COG', 'CIV'].flatMap((id) => {
      const row = GLOBAL_ROWS.find((r) => r.id === id);
      return [row, { ...row }];
    });
    routeByPath({ '/v2/country': [pagingObj({ total: doubled.length }), doubled] });
    const result = await service.listCountries(
      {
        region: 'SSF',
        incomeLevel: 'LIC',
        lendingType: 'IDX',
        includeAggregates: false,
        filter: 'congo',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );

    const params = requestsTo('/v2/country')[0]?.searchParams;
    expect(params?.get('region')).toBe('SSF');
    expect(params?.get('incomeLevel')).toBe('LIC');
    expect(params?.get('lendingType')).toBe('IDX');
    expect(params?.has('filter')).toBe(false);
    // Each doubled upstream entry counts once, after the filter.
    expect(result.countries.map((c) => c.id)).toEqual(['COD', 'COG']);
    expect(result.total).toBe(2);
  });

  it.each([
    ['Vietnam', ['VNM']],
    ['South Korea', ['KOR']],
  ])(
    'listCountries: global filter %j matches via compact name or alias',
    async (filter, expected) => {
      const rows = [...GLOBAL_ROWS, rawCountry('VNM', 'Viet Nam')];
      routeByPath({ '/v2/country': [pagingObj({ total: rows.length }), rows] });
      const result = await service.listCountries(
        { includeAggregates: false, filter, page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(result.countries.map((c) => c.id)).toEqual(expected);
    },
  );

  it.each([
    ['Vietnam', ['VNM']],
    ['South Korea', ['KOR']],
  ])(
    'listCountries: source filter %j matches via compact name or alias target ID',
    async (filter, expected) => {
      const entries: Array<[string, string]> = [
        ['VNM', 'Viet Nam'],
        ['KOR', 'Korea, Rep.'],
        ['PRK', "Korea, Dem. People's Rep."],
        ['USA', 'United States'],
      ];
      routeByPath(sourceListingRoutes('57', entries));
      const result = await service.listCountries(
        { sourceId: '57', includeAggregates: false, filter, page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(result.countries.map((c) => c.id)).toEqual(expected);
    },
  );

  // ─── searchIndicators ─────────────────────────────────────────────────────

  it('searchIndicators: keyword-only path filters the catalog instead of trusting searchterm', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita (current US$)'),
        rawIndicator('SP.POP.TOTL', 'Population, total'),
      ],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators({ query: 'GDP', page: 1, perPage: 50 }, ctx);
    expect(result.indicators.map((i) => i.id)).toEqual(['NY.GDP.PCAP.CD']);
    expect(result.total).toBe(1);
    // The upstream searchterm param doesn't filter, so it must not be relied on.
    expect(fetchWithTimeoutMock.mock.calls[0]?.[0] as string).not.toContain('searchterm');
  });

  it('searchIndicators: keyword-only path returns empty for a nonsense query', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita'),
        rawIndicator('SP.POP.TOTL', 'Population, total'),
      ],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'zzzz-no-such-indicator-xyz', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.indicators).toHaveLength(0);
    expect(result.total).toBe(0);
  });

  it('searchIndicators: keyword-only path reaches a match on upstream page 2', async () => {
    mockResponse([pagingObj({ pages: 2, total: 2 }), [rawIndicator('SP.POP.TOTL', 'Population')]]);
    mockResponse([
      pagingObj({ page: 2, pages: 2, total: 2 }),
      [rawIndicator('VC.IHR.PSRC.P5', 'Intentional homicides (per 100,000 people)')],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'VC.IHR.PSRC.P5', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.indicators.map((i) => i.id)).toEqual(['VC.IHR.PSRC.P5']);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
    // The catalog is ~15 MB; the single-page timeout is far too short for it.
    expect(fetchWithTimeoutMock.mock.calls.map((c) => c[1])).toEqual([60_000, 60_000]);
  });

  it('searchIndicators: keyword matching ignores word order', async () => {
    mockResponse([
      pagingObj({ total: 1 }),
      [rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita (current US$)')],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'per capita gdp', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.indicators.map((i) => i.id)).toEqual(['NY.GDP.PCAP.CD']);
  });

  it('searchIndicators: ranks id/name matches ahead of sourceNote-only matches', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicator('AG.LND.FRST.ZS', 'Forest area', 'Share of land area relative to GDP trends.'),
        rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita'),
      ],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators({ query: 'gdp', page: 1, perPage: 50 }, ctx);
    expect(result.indicators.map((i) => i.id)).toEqual(['NY.GDP.PCAP.CD', 'AG.LND.FRST.ZS']);
  });

  it('searchIndicators: matches a pasted indicator name despite its punctuation', async () => {
    // Split on whitespace, this query yields the token "(%)" — which appears in
    // no indicator name — and the search returns nothing.
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicator('SL.UEM.TOTL.FE.ZS', 'Unemployment, female (% of female labor force)'),
        rawIndicator('SP.POP.TOTL', 'Population, total'),
      ],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'Unemployment, female (%)', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.indicators.map((i) => i.id)).toEqual(['SL.UEM.TOTL.FE.ZS']);
  });

  it('searchIndicators: ranks an exact ID or name match first', async () => {
    mockResponse([
      pagingObj({ total: 3 }),
      [
        rawIndicator('NV.SRV.DISC.CD', 'Discrepancy in expenditure estimate of GDP (current US$)'),
        rawIndicator('NY.GDP.MKTP.CD.XD', 'GDP (current US$) deflator index'),
        rawIndicator('NY.GDP.MKTP.CD', 'GDP (current US$)'),
      ],
    ]);
    const ctx = createMockContext();
    const byName = await service.searchIndicators(
      { query: 'GDP (current US$)', page: 1, perPage: 50 },
      ctx,
    );
    // Exact name first, then the name starting with the phrase, then the one holding it later on.
    expect(byName.indicators.map((i) => i.id)).toEqual([
      'NY.GDP.MKTP.CD',
      'NY.GDP.MKTP.CD.XD',
      'NV.SRV.DISC.CD',
    ]);
  });

  // ─── searchIndicators: ranking within a tier ──────────────────────────────

  /**
   * Every catalog row whose ID or name holds all the terms of one of the ranking
   * queries, in catalog order, as captured 2026-09-25. ID and name alone decide
   * the tiers these queries reach, so the fixture leaves notes out.
   */
  const RANKING_CATALOG = (
    JSON.parse(
      readFileSync(
        new URL('../../fixtures/indicator-ranking-catalog.json', import.meta.url),
        'utf8',
      ),
    ) as { rows: Array<{ id: string; name: string; source: { id: string; value: string } }> }
  ).rows.map((row) => ({ ...row, sourceNote: '', topics: [] }));

  async function searchRankingCatalog(query: string, page = 1, perPage = 50) {
    mockResponse([pagingObj({ total: RANKING_CATALOG.length }), RANKING_CATALOG]);
    return service.searchIndicators({ query, page, perPage }, createMockContext());
  }

  it.each([
    ['GDP per capita', ['NY.GDP.PCAP.CD', 'NY.GDP.PCAP.CN', 'NY.GDP.PCAP.KD']],
    ['life expectancy', ['SP.DYN.LE00.IN', 'SP.DYN.LE00.FE.IN', 'SP.DYN.LE00.MA.IN']],
    ['CO2 emissions per capita', ['EN.GHG.CO2.PC.CE.AR5', 'EN.ATM.CO2E.PC', 'EN.ATM.METH.PC']],
  ])('searchIndicators: ranks the WDI series first for %j over the catalog', async (query, top) => {
    const result = await searchRankingCatalog(query);
    expect(result.indicators.slice(0, 3).map((i) => i.id)).toEqual(top);
  });

  it.each([
    ['GDP (current US$)', 'NY.GDP.MKTP.CD'],
    ['NY.GDP.MKTP.CD', 'NY.GDP.MKTP.CD'],
  ])('searchIndicators: keeps the exact match %j first over the catalog', async (query, first) => {
    const result = await searchRankingCatalog(query);
    expect(result.indicators[0]?.id).toBe(first);
  });

  it.each(['GDP per capita', 'life expectancy', 'CO2 emissions per capita'])(
    'searchIndicators: reorders %j without adding, dropping, repeating, or skipping an ID',
    async (query) => {
      const terms = query.toLowerCase().split(' ');
      const ids = new Set(
        RANKING_CATALOG.filter((row) =>
          terms.every((term) => `${row.id} ${row.name}`.toLowerCase().includes(term)),
        ).map((row) => row.id),
      );
      const whole = await searchRankingCatalog(query, 1, 100);
      expect(whole.total).toBe(ids.size);
      expect(new Set(whole.indicators.map((i) => i.id))).toEqual(ids);

      const walked: string[] = [];
      for (let page = 1; page <= Math.ceil(whole.total / 7); page++) {
        walked.push(...(await searchRankingCatalog(query, page, 7)).indicators.map((i) => i.id));
      }
      expect(walked).toEqual(whole.indicators.map((i) => i.id));
    },
  );

  it('searchIndicators: ranks a name starting with the phrase ahead of one holding it later', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicator('SE.SCH.LIFE', 'School life expectancy, primary to tertiary (years)'),
        rawIndicatorFrom('X.LE', 'Life expectancy at birth (years)', '12', 'Education Statistics'),
      ],
    ]);
    const result = await service.searchIndicators(
      { query: 'life expectancy', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.indicators.map((i) => i.id)).toEqual(['X.LE', 'SE.SCH.LIFE']);
  });

  it('searchIndicators: reads "starts with the phrase" at a word boundary, so trade does not lift Trademark', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicator('IP.TMK.NRCT', 'Trademark applications, nonresident, by count'),
        rawIndicator('NE.TRD.GNFS.ZS', 'Trade (% of GDP)'),
      ],
    ]);
    const result = await service.searchIndicators(
      { query: 'trade', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.indicators.map((i) => i.id)).toEqual(['NE.TRD.GNFS.ZS', 'IP.TMK.NRCT']);
  });

  it('searchIndicators: lets the last word of the phrase start a name in its plural', async () => {
    mockResponse([
      pagingObj({ total: 3 }),
      [
        rawIndicator('X.BAL', 'Balance of export and import values'),
        rawIndicator('BX.GSR.GNFS.CD', 'Exports of goods and services (BoP, current US$)'),
        rawIndicator('GC.TAX.EXPT.CN', 'Taxes on exports (current LCU)'),
      ],
    ]);
    const exportHits = await service.searchIndicators(
      { query: 'export', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(exportHits.indicators[0]?.id).toBe('BX.GSR.GNFS.CD');

    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicator('X.SYN', 'Syntax errors in tax filings'),
        rawIndicator('GC.TAX.EXPT.CN', 'Taxes on exports (current LCU)'),
      ],
    ]);
    const taxHits = await service.searchIndicators(
      { query: 'tax', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(taxHits.indicators[0]?.id).toBe('GC.TAX.EXPT.CN');
  });

  it('searchIndicators: ranks a whole-word match ahead of one whose term only sits inside a word', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicator(
          'EN.GHG.ALL.PC.CE.AR5',
          'Total greenhouse gas emissions excluding LULUCF per capita (t CO2e/capita)',
        ),
        rawIndicator(
          'EN.GHG.CO2.PC.CE.AR5',
          'Carbon dioxide (CO2) emissions excluding LULUCF per capita (t CO2e/capita)',
        ),
      ],
    ]);
    const result = await service.searchIndicators(
      { query: 'CO2 emissions per capita', page: 1, perPage: 50 },
      createMockContext(),
    );
    // "co2" is a whole word of the second name only; the first holds it just inside "CO2e".
    expect(result.indicators.map((i) => i.id)).toEqual([
      'EN.GHG.CO2.PC.CE.AR5',
      'EN.GHG.ALL.PC.CE.AR5',
    ]);
  });

  it('searchIndicators: orders a tier WDI first, then other live sources, then archives, then catalog order', async () => {
    mockResponse([
      pagingObj({ total: 5 }),
      [
        rawIndicatorFrom('A.ARCHIVE', 'Road density index', '57', 'WDI Database Archives'),
        rawIndicatorFrom('B.LIVE', 'Road density index', '37', 'LAC Equity Lab'),
        rawIndicatorFrom('C.WDI', 'Road density index', '2', 'World Development Indicators'),
        rawIndicatorFrom('D.LIVE', 'Road density index', '12', 'Education Statistics'),
        rawIndicatorFrom('E.WDI', 'Road density index', '2', 'World Development Indicators'),
      ],
    ]);
    const result = await service.searchIndicators(
      { query: 'road density', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.indicators.map((i) => i.id)).toEqual([
      'C.WDI',
      'E.WDI',
      'B.LIVE',
      'D.LIVE',
      'A.ARCHIVE',
    ]);
  });

  /**
   * World Bank IDs mark a breakdown with an extra segment (`.RU`, `.FE`, `.Q1`), so
   * of one series family — the same first three segments — the shorter ID is the
   * whole population. Catalog order lists the rural and urban series first, which
   * led `access to electricity` with the rural rate.
   */
  it('searchIndicators: ranks a series ahead of its disaggregated siblings, within its tier and source', async () => {
    mockResponse([
      pagingObj({ total: 6 }),
      [
        rawIndicator('EG.ELC.ACCS.RU.ZS', 'Access to electricity, rural (% of rural population)'),
        rawIndicator('EG.ELC.RNEW.ZS', 'Access to electricity from renewables (% of total)'),
        rawIndicator('EG.ELC.ACCS.UR.ZS', 'Access to electricity, urban (% of urban population)'),
        rawIndicator('EG.ELC.ACCS.ZS', 'Access to electricity (% of population)'),
        rawIndicatorFrom(
          '1.1_ACCESS.ELECTRICITY.TOT',
          'Access to electricity (% of total population)',
          '35',
          'Sustainable Energy for All',
        ),
        // Same family, but it holds the phrase only later on, so it stays in its own tier.
        rawIndicator('EG.ELC.ACCS.FE.ZS', 'Households with access to electricity, female head (%)'),
      ],
    ]);
    const result = await service.searchIndicators(
      { query: 'access to electricity', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.indicators.map((i) => i.id)).toEqual([
      'EG.ELC.ACCS.ZS',
      'EG.ELC.ACCS.RU.ZS',
      'EG.ELC.ACCS.UR.ZS',
      'EG.ELC.RNEW.ZS',
      '1.1_ACCESS.ELECTRICITY.TOT',
      'EG.ELC.ACCS.FE.ZS',
    ]);
    expect(result.total).toBe(6);
  });

  // ─── searchIndicators: the "…, total" headline within a tier ──────────────

  describe('a name continuing the phrase with ", total"', () => {
    /** Search `rows`, given as `[id, name, sourceId, sourceName]` in catalog order. */
    async function rank(query: string, rows: Array<[string, string, string, string]>) {
      mockResponse([
        pagingObj({ total: rows.length }),
        rows.map(([id, name, sourceId, sourceName]) =>
          rawIndicatorFrom(id, name, sourceId, sourceName),
        ),
      ]);
      const result = await service.searchIndicators(
        { query, page: 1, perPage: 50 },
        createMockContext(),
      );
      return result.indicators.map((i) => i.id);
    }

    const WDI = ['2', 'World Development Indicators'] as const;
    const ADI = ['11', 'Africa Development Indicators'] as const;

    /**
     * Live catalog rows (2026-11-19), in catalog order. The headline series sits
     * in a `TOTL` family of its own, behind sibling families the catalog lists
     * first; `Unemployment, youth total` continues the phrase with `, youth`, so
     * it stays a breakdown.
     */
    it.each([
      [
        'unemployment',
        [
          [
            'SL.UEM.1524.FE.ZS',
            'Unemployment, youth female (% of female labor force ages 15-24) (modeled ILO estimate)',
          ],
          [
            'SL.UEM.1524.ZS',
            'Unemployment, youth total (% of total labor force ages 15-24) (modeled ILO estimate)',
          ],
          [
            'SL.UEM.ADVN.ZS',
            'Unemployment with advanced education (% of total labor force with advanced education)',
          ],
          [
            'SL.UEM.TOTL.FE.ZS',
            'Unemployment, female (% of female labor force) (modeled ILO estimate)',
          ],
          ['SL.UEM.TOTL.NE.ZS', 'Unemployment, total (% of total labor force) (national estimate)'],
          ['SL.UEM.TOTL.ZS', 'Unemployment, total (% of total labor force) (modeled ILO estimate)'],
        ],
        [
          'SL.UEM.TOTL.ZS',
          'SL.UEM.TOTL.NE.ZS',
          'SL.UEM.TOTL.FE.ZS',
          'SL.UEM.1524.ZS',
          'SL.UEM.1524.FE.ZS',
          'SL.UEM.ADVN.ZS',
        ],
      ],
      [
        'labor force',
        [
          [
            'SL.TLF.ACTI.ZS',
            'Labor force participation rate, total (% of total population ages 15-64) (modeled ILO estimate)',
          ],
          [
            'SL.TLF.CACT.ZS',
            'Labor force participation rate, total (% of total population ages 15+) (modeled ILO estimate)',
          ],
          ['SL.TLF.TOTL.FE.ZS', 'Labor force, female (% of total labor force)'],
          ['SL.TLF.TOTL.IN', 'Labor force, total'],
        ],
        ['SL.TLF.TOTL.IN', 'SL.TLF.TOTL.FE.ZS', 'SL.TLF.ACTI.ZS', 'SL.TLF.CACT.ZS'],
      ],
    ] as const)(
      'searchIndicators: leads %j with its ", total" series, its breakdowns behind it',
      async (query, rows, expected) => {
        const ids = await rank(
          query,
          rows.map(([id, name]): [string, string, string, string] => [id, name, ...WDI]),
        );
        expect(ids).toEqual(expected);
      },
    );

    /**
     * Two exact `Population` matches from other sources keep tier 0; within
     * WDI's starts-with group `Population, total` leads and gathers its family,
     * and the other sources and the archive keep their places.
     */
    const POPULATION: Array<[string, string, string, string]> = [
      ['C1.2', 'Population', '82', 'Global Public Procurement'],
      ['EN.POP.DNST', 'Population density (people per sq. km of land area)', ...WDI],
      [
        'IN.EC.POP.TOTL',
        'Population (Thousands)',
        '41',
        'Country Partnership Strategy for India (FY2013 - 17)',
      ],
      ['Pop', 'Population', '88', 'Food Prices for Nutrition'],
      ['Pop', 'Population', '93', 'FPN Datahub Archive'],
      ['SP.POP.0014.TO.ZS', 'Population ages 0-14 (% of total population)', ...WDI],
      ['SP.POP.GROW', 'Population growth (annual %)', ...WDI],
      ['SP.POP.LAND.ZS', 'Population density (people per sq km)', '57', 'WDI Database Archives'],
      ['SP.POP.TOTL', 'Population, total', ...WDI],
      ['SP.POP.TOTL.FE.IN', 'Population, female', ...WDI],
      ['SP.POP.TOTL.FE.ZS', 'Population, female (% of total population)', ...WDI],
      ['SP.POP.TOTL.ZS', 'Population (% of total)', '50', 'Subnational Population'],
    ];

    it('searchIndicators: leads WDI\'s "population" hits with Population, total, behind the exact matches', async () => {
      expect(await rank('population', POPULATION)).toEqual([
        'C1.2',
        'Pop',
        'SP.POP.TOTL',
        'SP.POP.TOTL.FE.IN',
        'SP.POP.TOTL.FE.ZS',
        'EN.POP.DNST',
        'SP.POP.0014.TO.ZS',
        'SP.POP.GROW',
        'IN.EC.POP.TOTL',
        'SP.POP.TOTL.ZS',
        'SP.POP.LAND.ZS',
      ]);
    });

    it.each([
      ['Population, total', 'SP.POP.TOTL'],
      ['SP.POP.TOTL', 'SP.POP.TOTL'],
      ['Population', 'C1.2'],
    ])('searchIndicators: keeps the exact match first for %j', async (query, first) => {
      expect((await rank(query, POPULATION))[0]).toBe(first);
    });

    it('searchIndicators: pages "population" without repeating or skipping an ID, total unchanged', async () => {
      const whole = await rank('population', POPULATION);
      const walked: string[] = [];
      for (let page = 1; page <= 4; page++) {
        mockResponse([
          pagingObj({ total: POPULATION.length }),
          POPULATION.map(([id, name, sourceId, sourceName]) =>
            rawIndicatorFrom(id, name, sourceId, sourceName),
          ),
        ]);
        const result = await service.searchIndicators(
          { query: 'population', page, perPage: 3 },
          createMockContext(),
        );
        expect(result).toMatchObject({ total: 11, pages: 4 });
        walked.push(...result.indicators.map((i) => i.id));
      }
      expect(walked).toEqual(whole);
    });

    /**
     * `Taxes, total` is constructed: no live series carries an `es` plural before
     * `, total`. Each row sits in a series family of its own, so only the headline
     * can lift the last-listed row to the front.
     */
    it.each<[string, Array<[string, string, string, string]>, string[]]>([
      [
        'road',
        [
          ['IS.ROD.DNST.K2', 'Road density (km of road per 100 sq. km of land area)', ...ADI],
          ['IS.ROD.GOOD.MT.K6', 'Roads, goods transported (million ton-km)', ...ADI],
          ['IS.ROD.PAVE.ZS', 'Roads, paved (% of total roads)', ...ADI],
          ['IS.ROD.TOTL.KM', 'Roads, total network (km)', ...ADI],
        ],
        ['IS.ROD.TOTL.KM', 'IS.ROD.DNST.K2', 'IS.ROD.GOOD.MT.K6', 'IS.ROD.PAVE.ZS'],
      ],
      [
        'tax',
        [
          ['GC.TAX.TOTL.GD.ZS', 'Tax revenue (% of GDP)', ...WDI],
          [
            'GC.TAX.YPKG.ZS',
            'Taxes on income, profits and capital gains (% of total taxes)',
            ...WDI,
          ],
          ['GC.TAX.ALLT.CN', 'Taxes, total (current LCU)', ...WDI],
        ],
        ['GC.TAX.ALLT.CN', 'GC.TAX.TOTL.GD.ZS', 'GC.TAX.YPKG.ZS'],
      ],
    ])(
      'searchIndicators: lets the last word of %j take a plural before ", total"',
      async (query, rows, expected) => {
        expect(await rank(query, rows)).toEqual(expected);
      },
    );

    /**
     * Read with its punctuation stripped, `Internet total monthly price` would
     * continue `internet` with `total`; the comma is what marks a headline.
     */
    it('searchIndicators: needs the comma, so "Internet total monthly price" keeps its place', async () => {
      const ARCHIVE = ['57', 'WDI Database Archives'] as const;
      const rows: Array<[string, string, string, string]> = [
        ['IT.NET.HOST.P4', 'Internet hosts (per 10,000 people)', ...ARCHIVE],
        [
          'IT.NET.ISPC.CD',
          'Internet service provider access charges ($ per 30 off-peak hours)',
          ...ARCHIVE,
        ],
        [
          'IT.NET.USEC.ZS',
          'Internet total monthly price (% of monthly GNI per capita)',
          ...ARCHIVE,
        ],
        ['IT.NET.USER.P2', 'Internet users (per 100 people)', ...ARCHIVE],
      ];
      expect(await rank('internet', rows)).toEqual(rows.map(([id]) => id));
    });

    it('searchIndicators: keeps an archived ", total" series behind the live sources of its tier', async () => {
      const ARCHIVE = ['57', 'WDI Database Archives'] as const;
      expect(
        await rank('health expenditure', [
          ['SH.XPD.PCAP', 'Health expenditure per capita (current US$)', ...ARCHIVE],
          ['SH.XPD.PRIV', 'Health expenditure, private (% of total health expenditure)', ...ADI],
          ['SH.XPD.PRIV.ZS', 'Health expenditure, private (% of GDP)', ...ARCHIVE],
          ['SH.XPD.PUBL.ZS', 'Health expenditure, public (% of GDP)', ...ARCHIVE],
          ['SH.XPD.TOTL.CD', 'Health expenditure (current US$)', ...ADI],
          ['SH.XPD.TOTL.ZS', 'Health expenditure, total (% of GDP)', ...ARCHIVE],
        ]),
      ).toEqual([
        'SH.XPD.PRIV',
        'SH.XPD.TOTL.CD',
        'SH.XPD.TOTL.ZS',
        'SH.XPD.PCAP',
        'SH.XPD.PRIV.ZS',
        'SH.XPD.PUBL.ZS',
      ]);
    });
  });

  it('searchIndicators: orders the description-only tier by source too, after every ID/name hit', async () => {
    mockResponse([
      pagingObj({ total: 3 }),
      [
        {
          ...rawIndicatorFrom('A.NOTE', 'Pump price', '57', 'WDI Database Archives'),
          sourceNote: 'Price of diesel fuel.',
        },
        {
          ...rawIndicatorFrom('B.NOTE', 'Pump price', '2', 'World Development Indicators'),
          sourceNote: 'Price of diesel fuel.',
        },
        rawIndicatorFrom('C.NAME', 'Diesel stock', '57', 'WDI Database Archives'),
      ],
    ]);
    const result = await service.searchIndicators(
      { query: 'diesel', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.indicators.map((i) => i.id)).toEqual(['C.NAME', 'B.NOTE', 'A.NOTE']);
  });

  it('searchIndicators: keeps an exact match first even from an archived source', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicatorFrom('X.WDI', 'Road density index', '2', 'World Development Indicators'),
        rawIndicatorFrom('X.ARC', 'Road density', '57', 'WDI Database Archives'),
      ],
    ]);
    const result = await service.searchIndicators(
      { query: 'road density', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.indicators.map((i) => i.id)).toEqual(['X.ARC', 'X.WDI']);
  });

  it('searchIndicators: matches a term that appears only far into a description, and returns the note whole', async () => {
    const note = `${'Background on the survey design and coverage. '.repeat(8)}Includes kerosene.`;
    mockResponse([
      pagingObj({ total: 2 }),
      [
        { ...rawIndicator('EG.X', 'Household fuel use'), sourceNote: note },
        rawIndicator('SP.POP.TOTL', 'Population, total'),
      ],
    ]);
    const result = await service.searchIndicators(
      { query: 'kerosene', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(note.indexOf('kerosene')).toBeGreaterThan(150);
    expect(result.indicators.map((i) => i.id)).toEqual(['EG.X']);
    expect(result.indicators[0]?.sourceNote).toBe(note);
  });

  it('searchIndicators: topic+keyword path reaches a match on upstream page 2', async () => {
    mockResponse([
      pagingObj({ pages: 2, total: 2 }),
      [rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita')],
    ]);
    mockResponse([
      pagingObj({ page: 2, pages: 2, total: 2 }),
      [rawIndicator('VC.IHR.PSRC.P5', 'Intentional homicides')],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'VC.IHR.PSRC.P5', topicId: '4', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.indicators.map((i) => i.id)).toEqual(['VC.IHR.PSRC.P5']);
    expect(result.total).toBe(1);
    expect(fetchWithTimeoutMock.mock.calls[0]?.[0] as string).toContain('/topic/4/indicator');
  });

  it('searchIndicators: source+keyword path reaches a match on upstream page 2', async () => {
    mockResponse([
      pagingObj({ pages: 2, total: 2 }),
      [rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita')],
    ]);
    mockResponse([
      pagingObj({ page: 2, pages: 2, total: 2 }),
      [rawIndicator('VC.IHR.PSRC.P5', 'Intentional homicides')],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'homicides', sourceId: '2', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.indicators.map((i) => i.id)).toEqual(['VC.IHR.PSRC.P5']);
    expect(fetchWithTimeoutMock.mock.calls[0]?.[0] as string).toContain('source=2');
  });

  it('searchIndicators: paginates matches beyond the first result page', async () => {
    mockResponse([
      pagingObj({ total: 3 }),
      [
        rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita'),
        rawIndicator('NY.GDP.MKTP.CD', 'GDP (current US$)'),
        rawIndicator('NY.GDP.MKTP.KD.ZG', 'GDP growth'),
      ],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators({ query: 'gdp', page: 2, perPage: 2 }, ctx);
    expect(result.indicators.map((i) => i.id)).toEqual(['NY.GDP.MKTP.KD.ZG']);
    expect(result.total).toBe(3);
    expect(result.pages).toBe(2);
    expect(result.page).toBe(2);
  });

  it('searchIndicators: source-only path uses source filter param and upstream pagination', async () => {
    mockResponse([
      pagingObj({ page: 2, pages: 4, total: 190 }),
      [rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita')],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators({ sourceId: '2', page: 2, perPage: 50 }, ctx);
    const url = fetchWithTimeoutMock.mock.calls[0]?.[0] as string;
    expect(url).toContain('source=2');
    expect(url).toContain('per_page=50');
    expect(url).toContain('page=2');
    // Upstream pagination is passed through verbatim on this branch.
    expect(result.indicators.map((i) => i.id)).toEqual(['NY.GDP.PCAP.CD']);
    expect(result).toMatchObject({ total: 190, page: 2, pages: 4 });
  });

  it('searchIndicators: throws invalid_filter for an unknown topic id (no query)', async () => {
    mockResponse(WB_ERROR_BODY);
    const ctx = createMockContext();
    await expect(
      service.searchIndicators({ topicId: '999', page: 1, perPage: 50 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_filter' } });
  });

  it('searchIndicators: throws invalid_filter for an unknown source id with a keyword', async () => {
    mockResponse(WB_ERROR_BODY);
    const ctx = createMockContext();
    await expect(
      service.searchIndicators({ query: 'gdp', sourceId: '999', page: 1, perPage: 50 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_filter' } });
  });

  // ─── searchIndicators: queries with no searchable terms ───────────────────

  /**
   * Matching ignores every character that isn't a letter or digit, so a query
   * made only of punctuation has no term to match. Treated as "no filter" it
   * returned the whole scope while the response echoed the query as applied.
   */
  it.each([['!!!'], ['???'], ['...'], ['---'], ['%'], ['()'], ['$ ( ) %']])(
    'searchIndicators: rejects the punctuation-only query %j before fetching anything',
    async (query) => {
      const ctx = createMockContext();
      await expect(
        service.searchIndicators({ query, page: 1, perPage: 50 }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'empty_query', query },
      });
      expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['source', { sourceId: '2' }],
    ['topic', { topicId: '3' }],
  ])('searchIndicators: rejects a punctuation-only query scoped to a %s', async (_label, scope) => {
    const ctx = createMockContext();
    await expect(
      service.searchIndicators({ query: '!!!', ...scope, page: 1, perPage: 1 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'empty_query' } });
    expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
  });

  it.each([
    ['GDP (current US$)', ['NY.GDP.MKTP.CD']],
    ['CO2 emissions', ['EN.GHG.CO2.MT.CE.AR5']],
    // Terms "n" and "a" are loose substrings; the whole-phrase hit ranks first.
    ['N/A', ['NA.TEST.IND', 'EN.GHG.CO2.MT.CE.AR5']],
    ['123', ['TEST.123']],
  ])('searchIndicators: keeps matching the punctuated query %j', async (query, expected) => {
    mockResponse([
      pagingObj({ total: 4 }),
      [
        rawIndicator('NY.GDP.MKTP.CD', 'GDP (current US$)'),
        rawIndicator('EN.GHG.CO2.MT.CE.AR5', 'Carbon dioxide (CO2) emissions'),
        rawIndicator('NA.TEST.IND', 'Coverage (N/A where unreported)'),
        rawIndicator('TEST.123', 'Series 123'),
      ],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators({ query, page: 1, perPage: 50 }, ctx);
    expect(result.indicators.map((i) => i.id)).toEqual(expected);
  });

  // ─── searchIndicators: topic and source together ──────────────────────────

  /**
   * Upstream fake for `/topic/{id}/indicator`, which honors `source` the way
   * `/indicator` does: it intersects the two scopes and rejects an unknown
   * source ID with the id-120 envelope. Topic 3 carries rows from sources 37
   * and 6; only source 6 rows survive `source=6`.
   */
  function mockTopicEndpoint() {
    const topicRows = [
      rawIndicatorFrom('6.0.GDP_current', 'GDP (current $)', '37', 'LAC Equity Lab'),
      rawIndicatorFrom('BM.GSR.TOTL.CD', 'Imports of goods and services', '6', 'IDS'),
    ];
    fetchWithTimeoutMock.mockImplementationOnce(async (url: string) => {
      const source = new URL(url).searchParams.get('source');
      const body =
        source === '999999'
          ? WB_ERROR_BODY
          : (() => {
              const rows = source ? topicRows.filter((row) => row.source.id === source) : topicRows;
              return [pagingObj({ total: rows.length }), rows];
            })();
      return { text: async () => JSON.stringify(body) };
    });
  }

  it('searchIndicators: topic-only path sends no source param', async () => {
    mockTopicEndpoint();
    const ctx = createMockContext();
    const result = await service.searchIndicators({ topicId: '3', page: 1, perPage: 50 }, ctx);
    const url = new URL(fetchWithTimeoutMock.mock.calls[0]?.[0] as string);
    expect(url.pathname).toBe('/v2/topic/3/indicator');
    expect(url.searchParams.has('source')).toBe(false);
    expect(result.total).toBe(2);
  });

  it('searchIndicators: topic+source path applies the source on the topic endpoint', async () => {
    mockTopicEndpoint();
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { topicId: '3', sourceId: '6', page: 1, perPage: 50 },
      ctx,
    );
    const url = new URL(fetchWithTimeoutMock.mock.calls[0]?.[0] as string);
    expect(url.pathname).toBe('/v2/topic/3/indicator');
    expect(url.searchParams.get('source')).toBe('6');
    expect(result.indicators.map((i) => i.sourceId)).toEqual(['6']);
    expect(result.total).toBe(1);
  });

  it('searchIndicators: topic+source+keyword matches only within the intersection', async () => {
    mockTopicEndpoint();
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'GDP', topicId: '3', sourceId: '6', page: 1, perPage: 50 },
      ctx,
    );
    expect(
      new URL(fetchWithTimeoutMock.mock.calls[0]?.[0] as string).searchParams.get('source'),
    ).toBe('6');
    // The GDP row belongs to source 37, outside the requested source.
    expect(result.indicators).toEqual([]);
    expect(result.total).toBe(0);
  });

  it.each([
    ['without a keyword', undefined],
    ['with a keyword', 'gdp'],
  ])(
    'searchIndicators: throws invalid_filter for an unknown source alongside a valid topic (%s)',
    async (_label, query) => {
      mockTopicEndpoint();
      const ctx = createMockContext();
      await expect(
        service.searchIndicators(
          { ...(query && { query }), topicId: '3', sourceId: '999999', page: 1, perPage: 50 },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'invalid_filter', topicId: '3', sourceId: '999999' },
      });
    },
  );

  it('searchIndicators: caches the catalog across keyword-only searches', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita'),
        rawIndicator('SP.POP.TOTL', 'Population, total'),
      ],
    ]);
    const ctx = createMockContext();
    const first = await service.searchIndicators({ query: 'gdp', page: 1, perPage: 50 }, ctx);
    const second = await service.searchIndicators(
      { query: 'population', page: 1, perPage: 50 },
      ctx,
    );
    expect(first.indicators.map((i) => i.id)).toEqual(['NY.GDP.PCAP.CD']);
    expect(second.indicators.map((i) => i.id)).toEqual(['SP.POP.TOTL']);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
  });

  it('searchIndicators: concurrent keyword searches share one catalog fetch', async () => {
    mockResponse([pagingObj({ total: 1 }), [rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita')]]);
    const ctx = createMockContext();
    const [a, b] = await Promise.all([
      service.searchIndicators({ query: 'gdp', page: 1, perPage: 50 }, ctx),
      service.searchIndicators({ query: 'capita', page: 1, perPage: 50 }, ctx),
    ]);
    expect(a.indicators).toHaveLength(1);
    expect(b.indicators).toHaveLength(1);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
  });

  it('searchIndicators: refetches the catalog when the cache TTL is 0', async () => {
    const { getServerConfig } = await import('@/config/server-config.js');
    vi.mocked(getServerConfig).mockReturnValue({
      apiBaseUrl: 'https://api.worldbank.org/v2',
      defaultPerPage: 50,
      catalogCacheTtlMs: 0,
    } as never);
    const { WorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const uncached = new WorldBankApiService(makeConfig() as never, createInMemoryStorage());

    const body = [pagingObj({ total: 1 }), [rawIndicator('NY.GDP.PCAP.CD', 'GDP per capita')]];
    mockResponse(body);
    mockResponse(body);
    const ctx = createMockContext();
    await uncached.searchIndicators({ query: 'gdp', page: 1, perPage: 50 }, ctx);
    await uncached.searchIndicators({ query: 'gdp', page: 1, perPage: 50 }, ctx);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('searchIndicators: filters out topics with empty id during normalization', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          pagingObj({ total: 1 }),
          [
            {
              id: 'NY.GDP.PCAP.CD',
              name: 'GDP per capita',
              source: { id: '2', value: 'WDI' },
              sourceNote: '',
              topics: [
                { id: '3', value: 'Economy' },
                { id: '', value: 'Should be filtered' },
                { id: undefined, value: 'Also filtered' },
              ],
            },
          ],
        ]),
    });
    const ctx = createMockContext();
    const result = await service.searchIndicators({ query: 'GDP', page: 1, perPage: 50 }, ctx);
    expect(result.indicators[0]?.topics).toHaveLength(1);
    expect(result.indicators[0]?.topics[0]?.id).toBe('3');
  });

  /**
   * Upstream row order for a duplicate pair is arbitrary — the live catalog
   * returns the archived copy first for some IDs and second for others — so the
   * survivor is asserted from both orders.
   */
  it.each([
    ['archived row first', ['93', '88']],
    ['archived row second', ['88', '93']],
  ])(
    'searchIndicators: collapses a duplicate ID, dropping the archived source (%s)',
    async (_label, [first, second]) => {
      const bySourceId: Record<string, string> = {
        '88': 'Food Prices for Nutrition',
        '93': 'FPN Datahub Archive',
      };
      const name = 'Affordability of an energy sufficient diet';
      mockResponse([
        pagingObj({ total: 2 }),
        [
          rawIndicatorFrom(
            'CoCA_fexp',
            name,
            first as string,
            bySourceId[first as string] as string,
          ),
          rawIndicatorFrom(
            'CoCA_fexp',
            name,
            second as string,
            bySourceId[second as string] as string,
          ),
        ],
      ]);
      const ctx = createMockContext();
      const result = await service.searchIndicators(
        { query: 'CoCA_fexp', page: 1, perPage: 50 },
        ctx,
      );
      expect(result.indicators).toHaveLength(1);
      expect(result.indicators[0]).toMatchObject({
        id: 'CoCA_fexp',
        sourceId: '88',
        sourceName: 'Food Prices for Nutrition',
      });
      expect(result.total).toBe(1);
      expect(result.pages).toBe(1);
    },
  );

  it('searchIndicators: keeps the lower source ID when neither row is archived', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicatorFrom('SP.POP.TOTL', 'Population, total', '57', 'WDI Database Extract'),
        rawIndicatorFrom('SP.POP.TOTL', 'Population, total', '2', 'World Development Indicators'),
      ],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'population total', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.indicators).toHaveLength(1);
    expect(result.indicators[0]).toMatchObject({ sourceId: '2' });
    expect(result.total).toBe(1);
  });

  it('searchIndicators: topic-scoped keyword search collapses duplicates too', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawIndicatorFrom('CoCA_fexp', 'Affordability', '93', 'FPN Datahub Archive'),
        rawIndicatorFrom('CoCA_fexp', 'Affordability', '88', 'Food Prices for Nutrition'),
      ],
    ]);
    const ctx = createMockContext();
    const result = await service.searchIndicators(
      { query: 'affordability', topicId: '1', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.indicators).toHaveLength(1);
    expect(result.indicators[0]).toMatchObject({ sourceId: '88' });
  });

  // ─── NFKD + combining-mark folding (#112) ─────────────────────────────────

  it.each([
    ['CO₂ emissions', 'CO2 emissions', ['EN.ATM.CO2E.KT', 'EN.GHG.CO2.MT.CE.AR5']],
    ['PM₂.₅', 'PM2.5', ['EN.ATM.PM25.MC.M3']],
    ["Cote d'Ivoire", "Côte d'Ivoire", ['CI.ACCENT.NAME', 'CI.ASCII.NAME', 'CI.ACCENT.NOTE']],
    ['km2', 'km²', ['LND.TOTL.K2']],
  ] as const)(
    'searchIndicators: %j and %j return identical IDs and order',
    async (left, right, expectedIds) => {
      const catalog = [
        rawIndicator('EN.GHG.CO2.MT.CE.AR5', 'Carbon dioxide (CO2) emissions (total)'),
        rawIndicator('EN.ATM.CO2E.KT', 'CO2 emissions (kt)'),
        rawIndicator('EN.ATM.PM25.MC.M3', 'PM2.5 air pollution, mean annual exposure'),
        rawIndicator('CI.ACCENT.NAME', "Côte d'Ivoire primary enrollment"),
        rawIndicator('CI.ASCII.NAME', "Cote d'Ivoire secondary enrollment"),
        rawIndicator('CI.ACCENT.NOTE', 'West Africa trade', "Covers Côte d'Ivoire and neighbors."),
        rawIndicator('LND.TOTL.K2', 'Total Area (in Km²)'),
      ];
      mockResponse([pagingObj({ total: catalog.length }), catalog]);

      const a = await service.searchIndicators(
        { query: left, page: 1, perPage: 50 },
        createMockContext(),
      );
      const b = await service.searchIndicators(
        { query: right, page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(a.indicators.map((i) => i.id)).toEqual(expectedIds);
      expect(b.indicators.map((i) => i.id)).toEqual(a.indicators.map((i) => i.id));
    },
  );

  it('searchIndicators: combining-mark-only query fails with empty_query', async () => {
    await expect(
      service.searchIndicators({ query: '\u0301', page: 1, perPage: 50 }, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'empty_query' },
    });
  });

  // ─── getData ──────────────────────────────────────────────────────────────

  it('getData: returns normalized data points with nullCount', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          pagingObj({ total: 3 }),
          [
            {
              indicator: { id: 'NY.GDP.PCAP.CD', value: 'GDP per capita' },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: '2022',
              value: 76399.42,
              obs_status: '',
            },
            {
              indicator: { id: 'NY.GDP.PCAP.CD', value: 'GDP per capita' },
              country: { id: 'CN', value: 'China' },
              countryiso3code: 'CHN',
              date: '2022',
              value: 12720.04,
              obs_status: '',
            },
            {
              indicator: { id: 'NY.GDP.PCAP.CD', value: 'GDP per capita' },
              country: { id: 'AF', value: 'Afghanistan' },
              countryiso3code: 'AFG',
              date: '2022',
              value: null,
              obs_status: '',
            },
          ],
        ]),
    });
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'NY.GDP.PCAP.CD', countries: ['US', 'CN', 'AF'], page: 1, perPage: 50 },
      ctx,
    );
    expect(result.data).toHaveLength(3);
    expect(result.nullCount).toBe(1);
    expect(result.indicator).toMatchObject({ id: 'NY.GDP.PCAP.CD', name: 'GDP per capita' });
    expect(result.total).toBe(3);
  });

  it('getData: classifies aggregates from the country listing, not a code list', async () => {
    mockResponse([
      pagingObj({ total: 4 }),
      [
        // ISO2 in country.id, aggregate code in countryiso3code — both must resolve.
        rawDataPoint('ZH', 'AFE', 'Africa Eastern and Southern', '2022'),
        rawDataPoint('1W', 'WLD', 'World', '2022'),
        // EUU sits outside the 33 codes the service used to hardcode.
        rawDataPoint('EU', 'EUU', 'European Union', '2022'),
        rawDataPoint('US', 'USA', 'United States', '2022'),
      ],
    ]);
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      {
        indicatorId: 'SP.POP.TOTL',
        countries: ['AFE', 'WLD', 'EUU', 'US'],
        page: 1,
        perPage: 50,
      },
      ctx,
    );
    expect(result.data.map((d) => [d.countryIso3, d.isAggregate])).toEqual([
      ['AFE', true],
      ['WLD', true],
      ['EUU', true],
      ['USA', false],
    ]);
  });

  it('getData: classifies an aggregate whose data rows carry no ISO3 code, and fills the code in', async () => {
    // The income-group aggregates come back with an empty countryiso3code, so
    // their ISO2 in country.id is the only identifier available to place them.
    mockResponse([pagingObj({ total: 1 }), [rawDataPoint('XD', '', 'High income', '2022')]]);
    mockResponse([
      pagingObj({ total: 2 }),
      [rawCountry('USA', 'United States'), rawAggregate('HIC', 'XD', 'High income')],
    ]);
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'HIC', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.data[0]).toMatchObject({
      countryCode: 'XD',
      countryIso3: 'HIC',
      isAggregate: true,
    });
    // The fill reads the listing already fetched for isAggregate: no request is added.
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('getData: keeps a non-empty ISO3 as sent, and an empty one the listing cannot place', async () => {
    mockResponse([
      pagingObj({ total: 3 }),
      [
        rawDataPoint('US', 'USA', 'United States', '2022'),
        rawDataPoint('ZH', 'XYZ', 'Africa Eastern and Southern', '2022'),
        rawDataPoint('QQ', '', 'Unlisted', '2022'),
      ],
    ]);
    mockAggregateLookup();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: ['US', 'AFE', 'QQ'], page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.data.map((d) => [d.countryCode, d.countryIso3, d.isAggregate])).toEqual([
      ['US', 'USA', false],
      ['ZH', 'XYZ', true],
      ['QQ', '', false],
    ]);
  });

  it('getData: reports a row whose country.id is an ISO3 code under ISO2 and ISO3', async () => {
    // Global Economic Monitor rows (source 15) name the economy by ISO3 in
    // country.id and leave countryiso3code empty.
    mockResponse([
      pagingObj({ total: 2 }),
      [rawDataPoint('USA', '', 'United States', '2026'), rawDataPoint('WLD', '', 'World', '2026')],
    ]);
    mockAggregateLookup();
    const result = await service.getData(
      { indicatorId: 'CPTOTSAXN', countries: ['US', 'WLD'], page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.data.map((d) => [d.countryCode, d.countryIso3, d.isAggregate])).toEqual([
      ['US', 'USA', false],
      ['1W', 'WLD', true],
    ]);
  });

  it.each([undefined, '2', '27', '57', '80'])(
    'getData: marks verified cross-source aggregates true on any source (%s) while keeping unindexed economies false',
    async (sourceid) => {
      // Captures GEP source-27 shape (country.id "1E"/"EM"/"1T", countryiso3code "AME"/"EMD"/"WLT")
      // plus source-57/80/69/58/54 codes and non-aggregate controls.
      mockResponse([
        pagingObj({ total: 20, ...(sourceid && { sourceid }) }),
        [
          { ...rawDataPoint('1E', 'AME', 'Advanced economies', '2027'), obs_status: 'F' },
          {
            ...rawDataPoint('EM', 'EMD', 'Emerging market and developing economies', '2027'),
            obs_status: 'F',
          },
          { ...rawDataPoint('1T', 'WLT', 'World (WBG members)', '2027'), obs_status: 'F' },
          rawDataPoint('FCS', '', 'Fragile and conflict affected situations', '2024'),
          rawDataPoint('OEC', '', 'High income: OECD', '2024'),
          rawDataPoint('BCEAO', '', 'BCEAO', '2024'),
          rawDataPoint('XCA', '', 'Central Asia', '2024'),
          rawDataPoint('8AF', '', 'Africa', '2024'),
          rawDataPoint('TWN', '', 'Taiwan, China', '2024'),
          rawDataPoint('GLP', '', 'Guadeloupe', '2024'),
          rawDataPoint('COK', '', 'Cook Islands', '2024'),
          rawDataPoint('ANT', '', 'Netherlands Antilles', '2024'),
          rawDataPoint('YUG', '', 'Yugoslavia', '2024'),
          rawDataPoint('SUN', '', 'USSR', '2024'),
          rawDataPoint('ROM', '', 'Romania (legacy)', '2024'),
          rawDataPoint('ZAR', '', 'Zaire', '2024'),
          rawDataPoint('KSV', '', 'Kosovo (legacy)', '2024'),
          rawDataPoint('IND_DEL', '', 'Delhi', '2024'),
          rawDataPoint('NGE', '', 'Subnational', '2024'),
          rawDataPoint('QQQ', '', 'Unknown', '2024'),
        ],
      ]);
      mockAggregateLookup();
      const result = await service.getData(
        { indicatorId: 'NYGDPMKTPKDZ', countries: 'all', page: 1, perPage: 50 },
        createMockContext(),
      );
      expect(result.data.map((row) => [row.countryCode, row.countryIso3, row.isAggregate])).toEqual(
        [
          ['1E', 'AME', true],
          ['EM', 'EMD', true],
          ['1T', 'WLT', true],
          ['FCS', '', true],
          ['OEC', '', true],
          ['BCEAO', '', true],
          ['XCA', '', true],
          ['8AF', '', true],
          ['TWN', '', false],
          ['GLP', '', false],
          ['COK', '', false],
          ['ANT', '', false],
          ['YUG', '', false],
          ['SUN', '', false],
          ['ROM', '', false],
          ['ZAR', '', false],
          ['KSV', '', false],
          ['IND_DEL', '', false],
          ['NGE', '', false],
          ['QQQ', '', false],
        ],
      );
      expect(result.data.slice(0, 3).map((r) => r.obsStatus)).toEqual(['F', 'F', 'F']);
    },
  );

  it('getData: classifies all 117 verified cross-source aggregate codes regardless of casing or field position', async () => {
    const all117 = [
      'AME',
      'DEV',
      'EMD',
      'EDE',
      'EDI',
      'EDX',
      'EAA',
      'ECH',
      'LAP',
      'MNH',
      'SAP',
      'SSP',
      'HIY',
      'WLT',
      'FCS',
      'FTI',
      'LNX',
      'NOC',
      'OEC',
      'EEC',
      'EER',
      'LIX',
      'LIO',
      'LSA',
      'SXN',
      'CNI',
      'ISD',
      'CCA',
      'GCA',
      'GCN',
      'GEA',
      'GEE',
      'GEJ',
      'GEU',
      'GLC',
      'GNA',
      'GOC',
      'GSA',
      'GSE',
      'GSS',
      'GWA',
      'GWL',
      'NAR',
      'EAB',
      'ECB',
      'LCB',
      'MEB',
      'NAB',
      'SAB',
      'SSB',
      'HIB',
      'LIB',
      'LMB',
      'UMB',
      'ASP',
      'CIS',
      'EUO',
      'SAM',
      'WAS',
      '8AF',
      '8AS',
      '8EU',
      '8LC',
      '8NM',
      '8OC',
      '9CS',
      '9ES',
      '9EU',
      '9LC',
      '9NM',
      '9OC',
      '9SS',
      '9WN',
      'HAF',
      'HAM',
      'HAS',
      'HEM',
      'HEU',
      'HWP',
      'ANR',
      'LCR',
      'MCA',
      'SCE',
      'DFS',
      'DNF',
      'SID',
      'BLX',
      'BOT',
      'CPI',
      'DAC',
      'GIJ',
      'MLA',
      'PCI',
      'ROW',
      'TOT',
      'WIS',
      'BCEAO',
      'BEAC',
      'XCA',
      'XCB',
      'XCF',
      'XEA',
      'XEC',
      'XEE',
      'XEF',
      'XER',
      'XNA',
      'XNF',
      'XOC',
      'XSA',
      'XSC',
      'XSE',
      'XSM',
      'XSU',
      'XTW',
      'XWF',
      'XWS',
    ];
    expect(new Set(all117).size).toBe(117);
    mockResponse([
      pagingObj({ total: all117.length, sourceid: '99' }),
      all117.map((code, i) =>
        i % 2 === 0
          ? rawDataPoint(code.toLowerCase(), '', code, '2024')
          : rawDataPoint(`X${i}`, code.toLowerCase(), code, '2024'),
      ),
    ]);
    mockAggregateLookup();
    const result = await service.getData(
      { indicatorId: 'TEST.AGG', countries: 'all', page: 1, perPage: 200 },
      createMockContext(),
    );
    expect(result.data).toHaveLength(117);
    expect(result.data.every((row) => row.isAggregate)).toBe(true);
  });

  it.each([undefined, '2024'])(
    'getData: supplements only verified GEM aggregates on both surfaces (date %s)',
    async (dateRange) => {
      const groups = [
        'AME',
        'DEV',
        'EMD',
        'EDE',
        'EDI',
        'EDX',
        'EAA',
        'ECH',
        'LAP',
        'MNH',
        'SAP',
        'SSP',
        'HIY',
        'WLT',
      ];
      const controls = ['ANT', 'YUG', 'TWN', 'QQQ'];
      mockResponse([
        pagingObj({ sourceid: '15', total: 19 }),
        [...groups, ...controls, 'USA'].map((code) => rawDataPoint(code, '', code, '2024')),
      ]);
      mockAggregateLookup();
      const { initWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      initWorldBankApiService(makeConfig() as never, createInMemoryStorage());
      const result = await runToolContract(worldbankGetData, {
        indicator_id: 'CPTOTSAXN',
        countries: 'all',
        ...(dateRange && { date_range: dateRange }),
      });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        data: Array<{ countryCode: string; countryIso3: string; isAggregate: boolean }>;
      };
      expect(
        structured.data.filter((row) => row.isAggregate).map((row) => row.countryCode),
      ).toEqual(groups);
      expect(
        structured.data.filter((row) => !row.isAggregate).map((row) => row.countryCode),
      ).toEqual([...controls, 'US']);
      expect(structured.data.slice(0, 18).every((row) => row.countryIso3 === '')).toBe(true);
      expect(structured.data.at(-1)?.countryIso3).toBe('USA');
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      for (const code of groups) expect(text).toContain(`${code} (${code}) [Aggregate]`);
      for (const code of controls) {
        expect(text).toContain(`${code} (${code})`);
        expect(text).not.toContain(`${code} (${code}) [Aggregate]`);
      }
      expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
    },
  );

  it('getData: refetches the aggregate lookup once its TTL lapses', async () => {
    const { getServerConfig } = await import('@/config/server-config.js');
    vi.mocked(getServerConfig).mockReturnValue({
      apiBaseUrl: 'https://api.worldbank.org/v2',
      defaultPerPage: 50,
      catalogCacheTtlMs: 60_000,
    } as never);
    const { WorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const shortLived = new WorldBankApiService(makeConfig() as never, createInMemoryStorage());

    vi.useFakeTimers();
    try {
      const row = [pagingObj({ total: 1 }), [rawDataPoint('EU', 'EUU', 'European Union', '2022')]];
      mockResponse(row);
      mockAggregateLookup();
      mockResponse(row);
      mockAggregateLookup();
      const ctx = createMockContext();
      await shortLived.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'EUU', page: 1, perPage: 50 },
        ctx,
      );
      vi.setSystemTime(Date.now() + 60_001);
      const second = await shortLived.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'EUU', page: 1, perPage: 50 },
        ctx,
      );
      expect(second.data[0]?.isAggregate).toBe(true);
      // Two data requests and two country listings — the stale set was not reused.
      expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('getData: reuses the cached aggregate lookup across calls', async () => {
    mockResponse([pagingObj({ total: 1 }), [rawDataPoint('EU', 'EUU', 'European Union', '2022')]]);
    mockAggregateLookup();
    mockResponse([pagingObj({ total: 1 }), [rawDataPoint('EU', 'EUU', 'European Union', '2021')]]);
    const ctx = createMockContext();
    const first = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'EUU', page: 1, perPage: 50 },
      ctx,
    );
    const second = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'EUU', page: 1, perPage: 50 },
      ctx,
    );
    expect(first.data[0]?.isAggregate).toBe(true);
    expect(second.data[0]?.isAggregate).toBe(true);
    // Two data requests plus one country listing — the listing is not refetched.
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(3);
  });

  it('getData: waits for each whole-scope page before requesting the next', async () => {
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const requested: number[] = [];
    fetchWithTimeoutMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/country')) {
        return {
          text: async () => JSON.stringify([pagingObj(), [rawCountry('USA', 'United States')]]),
        };
      }
      const page = Number(parsed.searchParams.get('page'));
      requested.push(page);
      if (page === 2) {
        started.resolve();
        await held.promise;
      }
      return {
        text: async () =>
          JSON.stringify([
            pagingObj({ page, pages: 3, total: 3 }),
            [rawDataPoint('US', 'USA', 'United States', String(2023 - page))],
          ]),
      };
    });
    const pending = service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020:2022', page: 1, perPage: 50 },
      createMockContext(),
    );
    await started.promise;
    try {
      expect(requested).toEqual([1, 2]);
    } finally {
      held.resolve();
      await pending;
    }
    expect(requested).toEqual([1, 2, 3]);
  });

  it('getData: keeps same-code entities distinct across whole-scope pages', async () => {
    for (const [page, date] of [
      [1, '2022'],
      [2, '2021'],
    ] as const) {
      mockResponse([
        pagingObj({ page, pages: 2, total: 8 }),
        [
          rawDataPoint('CHN', 'CHN', 'China', date, page),
          rawDataPoint('CHN', 'CHN', 'Beijing', date, page + 10),
          rawDataPoint('', '', 'Codeless A', date, page + 20),
          rawDataPoint('', '', 'Codeless B', date, page + 30),
        ],
      ]);
    }
    mockAggregateLookup();
    const result = await service.getData(
      {
        indicatorId: 'SP.POP.TOTL',
        countries: 'all',
        dateRange: '2021:2022',
        page: 1,
        perPage: 50,
      },
      createMockContext(),
    );
    expect(result.data.map((row) => [row.countryName, row.date, row.value])).toEqual([
      ['China', '2022', 1],
      ['Beijing', '2022', 11],
      ['Codeless A', '2022', 21],
      ['Codeless B', '2022', 31],
      ['China', '2021', 2],
      ['Beijing', '2021', 12],
      ['Codeless A', '2021', 22],
      ['Codeless B', '2021', 32],
    ]);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const text = worldbankGetData.format!(result)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    for (const name of ['China', 'Beijing', 'Codeless A', 'Codeless B'])
      expect(text).toContain(`\n${name} (`);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(3);
  });

  it('whole-scope reads preserve sparse and delimiter-containing country identities', async () => {
    const countries = [
      undefined,
      {},
      { id: '' },
      { value: '' },
      { id: '', value: '' },
      { id: 'a|b', value: 'c' },
      { id: 'a', value: 'b|c' },
      { id: 'CHN', value: 'China' },
      { id: 'CHN', value: 'Beijing' },
    ];
    for (const page of [1, 2])
      mockResponse([
        pagingObj({ page, pages: 2, total: countries.length * 2 }),
        countries.map((country) => ({
          country,
          date: String(2023 - page),
          value: page,
          indicator: { id: 'SP.POP.TOTL', value: 'Population, total' },
          unit: 'people',
          decimal: 0,
        })),
      ]);
    const read = await service['readSeries'](
      '/country/all/indicator/SP.POP.TOTL',
      '2021:2022',
      20000,
      createMockContext(),
    );
    if (!('items' in read)) throw new Error('Expected observations');
    expect(read.indicator).toEqual({ id: 'SP.POP.TOTL', value: 'Population, total' });
    for (const row of read.items) {
      expect(row.indicator).toBe(read.indicator);
      expect(row).not.toHaveProperty('unit');
      expect(row).not.toHaveProperty('decimal');
    }
    expect(read.items.map((row) => row.country)).toEqual([...countries, ...countries]);
    expect(
      read.items.slice(0, countries.length).map((row) => row.country && Object.keys(row.country)),
    ).toEqual(countries.map((country) => country && Object.keys(country)));
    for (let index = 1; index < countries.length; index++) {
      expect(read.items[index]?.country).toBe(read.items[index + countries.length]?.country);
      for (let other = index + 1; other < countries.length; other++) {
        expect(read.items[index]?.country).not.toBe(read.items[other]?.country);
      }
    }
    mockResponse([pagingObj(), [{ country: {}, date: '2022', value: 3 }]]);
    const separate = await service['readSeries'](
      '/country/all/indicator/SP.POP.TOTL',
      '2022',
      20000,
      createMockContext(),
    );
    if (!('items' in separate)) throw new Error('Expected observations');
    expect(separate.items[0]?.country).toEqual({});
    expect(separate.items[0]?.country).not.toBe(read.items[1]?.country);
  });

  it('getData: stops sequential paging when a later page is cancelled', async () => {
    const controller = new AbortController();
    mockResponse([
      pagingObj({ pages: 3, total: 3 }),
      [rawDataPoint('US', 'USA', 'United States', '2022')],
    ]);
    const abort = abortOnNextFetch(controller);
    await expect(
      service.getData(
        {
          indicatorId: 'SP.POP.TOTL',
          countries: 'US',
          dateRange: '2020:2022',
          page: 1,
          perPage: 50,
        },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(abort);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('getData: keeps metadata from a widen when its confirmed window is empty', async () => {
    mockResponse([pagingObj({ total: 0 }), null]);
    mockResponse([pagingObj({ total: 0 }), null]);
    mockResponse([
      pagingObj({ lastupdated: '2026-10-01' }),
      [{ ...rawDataPoint('US', 'USA', 'United States', '2022', 42), obs_status: 'F' }],
    ]);
    mockAggregateLookup();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', mrnev: 1, page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result).toMatchObject({
      indicator: { name: 'Population, total' },
      lastUpdated: '2026-10-01',
    });
    expect(result.data[0]).toMatchObject({ countryIso3: 'USA', obsStatus: 'F', value: 42 });
  });

  it('getData: does not substitute later metadata for a sparse first observation', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        { country: { id: 'US', value: 'United States' }, countryiso3code: 'USA', date: '2022' },
        rawDataPoint('US', 'USA', 'United States', '2021', 42),
      ],
    ]);
    mockAggregateLookup();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2021:2022', page: 2, perPage: 1 },
      createMockContext(),
    );
    expect(result.indicator).toEqual({ id: 'SP.POP.TOTL', name: '' });
    expect(result.data[0]).toMatchObject({ date: '2021', value: 42, countryIso3: 'USA' });
  });

  it('getData: preserves whole-scope metadata and nonempty observation fields across pages', async () => {
    for (const [page, date] of [
      [1, '2022'],
      [2, '2021'],
      [3, '2020'],
    ] as const) {
      mockResponse([
        pagingObj({ page, pages: 3, total: 3, lastupdated: '2026-10-01' }),
        [{ ...rawDataPoint('US', 'USA', 'United States', date, page), obs_status: 'F' }],
      ]);
    }
    mockAggregateLookup();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020:2022', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result).toMatchObject({
      indicator: { id: 'SP.POP.TOTL', name: 'Population, total' },
      lastUpdated: '2026-10-01',
      total: 3,
      pages: 1,
      periodForms: ['year'],
    });
    expect(
      result.data.map((row) => [
        row.countryCode,
        row.countryIso3,
        row.countryName,
        row.date,
        row.value,
        row.obsStatus,
      ]),
    ).toEqual([
      ['US', 'USA', 'United States', '2022', 1, 'F'],
      ['US', 'USA', 'United States', '2021', 2, 'F'],
      ['US', 'USA', 'United States', '2020', 3, 'F'],
    ]);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const text = worldbankGetData.format!(result)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('Population, total');
    expect(text).toContain('US / USA');
    for (const date of ['2022', '2021', '2020']) expect(text).toContain(`**${date}:**`);
    expect(text).toContain('[obs_status: F]');
  });

  it('getData: returns empty data (no throw) once the re-read an empty envelope gets matches it', async () => {
    mockResponse([pagingObj({ total: 0 }), null]);
    mockResponse([pagingObj({ total: 0 }), null]);
    const ctx = createMockContext();
    const result = await service.getData(
      {
        indicatorId: 'NY.GDP.PCAP.CD',
        countries: 'US',
        dateRange: '2018:2020',
        page: 1,
        perPage: 50,
      },
      ctx,
    );
    expect(result.data).toHaveLength(0);
    expect(result.nullCount).toBe(0);
    expect(result.total).toBe(0);
    expect(result.indicator.id).toBe('NY.GDP.PCAP.CD');
    // An empty envelope is suspect until a second read at another page size agrees.
    const sizes = fetchWithTimeoutMock.mock.calls.map((c) =>
      new URL(c[0] as string).searchParams.get('per_page'),
    );
    expect(sizes).toEqual(['20000', '19999']);
  });

  /**
   * Upstream emits one message per rejected path segment and never names which,
   * so classification comes from the message count plus an indicator lookup —
   * never from the shape of the caller's own indicator_id.
   */
  it('getData: throws indicator_not_found when the indicator lookup comes back empty', async () => {
    mockResponse(WB_ERROR_BODY);
    mockResponse(WB_ERROR_BODY); // /indicator/{id} rejects it too
    const ctx = createMockContext();
    await expect(
      service.getData({ indicatorId: 'NY.INVALID.CD', countries: 'US', page: 1, perPage: 50 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'indicator_not_found' } });
  });

  it('getData: throws country_not_found when the indicator resolves', async () => {
    mockResponse(WB_ERROR_BODY);
    mockResponse([pagingObj(), [rawIndicator('SP.POP.TOTL', 'Population, total')]]);
    mockAggregateLookup();
    const ctx = createMockContext();
    await expect(
      service.getData({ indicatorId: 'SP.POP.TOTL', countries: 'ZZ', page: 1, perPage: 50 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'country_not_found' } });
  });

  it('getData: blames a malformed indicator ID regardless of its casing', async () => {
    // Casing used to decide the reason: an ID failing /^[A-Z]{2}\.[A-Z.]+$/ was
    // blamed on the country. Only the upstream lookup decides now.
    mockResponse(WB_ERROR_BODY);
    mockResponse(WB_ERROR_BODY); // /indicator/invalid_id rejects it
    const ctx = createMockContext();
    await expect(
      service.getData({ indicatorId: 'invalid_id', countries: 'US', page: 1, perPage: 50 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'indicator_not_found' } });
  });

  it('getData: throws indicator_and_country_not_found on a two-message envelope', async () => {
    mockResponse([
      {
        message: [
          { id: '120', key: 'Invalid value', value: 'The provided parameter value is not valid' },
          { id: '120', key: 'Invalid value', value: 'The provided parameter value is not valid' },
        ],
      },
    ]);
    mockAggregateLookup();
    const ctx = createMockContext();
    await expect(
      service.getData(
        { indicatorId: 'NOT.A.REAL.CODE', countries: 'ZZZ', page: 1, perPage: 50 },
        ctx,
      ),
    ).rejects.toMatchObject({ data: { reason: 'indicator_and_country_not_found' } });
    // Two bad segments are self-evident — no disambiguating catalog lookup is
    // spent; the one further request is the country listing that places the codes.
    const urls = fetchWithTimeoutMock.mock.calls.map((c) => c[0] as string);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toMatch(/^https:\/\/api\.worldbank\.org\/v2\/country\?/);
  });

  it('getData: spends exactly one catalog lookup to place a single id-120 rejection', async () => {
    mockResponse(WB_ERROR_BODY);
    mockResponse([pagingObj(), [rawIndicator('SP.POP.TOTL', 'Population, total')]]);
    mockAggregateLookup();
    const ctx = createMockContext();
    await expect(
      service.getData({ indicatorId: 'SP.POP.TOTL', countries: 'ZZ', page: 1, perPage: 50 }, ctx),
    ).rejects.toMatchObject({
      message: expect.stringContaining('"ZZ"'),
      data: { reason: 'country_not_found', countryCodes: 'ZZ' },
    });
    const urls = fetchWithTimeoutMock.mock.calls.map((c) => c[0] as string);
    expect(urls).toHaveLength(3);
    expect(urls[1]).toMatch(/^https:\/\/api\.worldbank\.org\/v2\/indicator\/SP\.POP\.TOTL\?/);
    expect(urls[2]).toMatch(/^https:\/\/api\.worldbank\.org\/v2\/country\?/);
  });

  // ─── getData: placing a country rejection on the codes at fault ───────────

  /** Queue an id-120 rejection the catalog lookup places on the country codes. */
  function mockCountryRejection() {
    mockResponse(WB_ERROR_BODY);
    mockResponse([pagingObj(), [rawIndicator('SP.POP.TOTL', 'Population, total')]]);
  }

  it.each([
    [['US', 'ZZ'], 'ZZ'],
    [['US', 'ZZ', 'QQ', 'AFE'], 'ZZ;QQ'],
    [['us', 'zz'], 'zz'],
    ['US;ZZ', 'ZZ'],
  ])(
    'getData: names only the codes of %j the country index lacks, as sent',
    async (countries, blamed) => {
      mockCountryRejection();
      mockAggregateLookup();
      const err = await service
        .getData(
          { indicatorId: 'SP.POP.TOTL', countries, page: 1, perPage: 50 },
          createMockContext(),
        )
        .catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'country_not_found', countryCodes: blamed, indicatorId: 'SP.POP.TOTL' },
      });
      expect((err as McpError).message).toContain(`Country code(s) "${blamed}" not valid`);
    },
  );

  it('getData: narrows the codes on a two-message rejection too', async () => {
    mockResponse([{ message: [WB_ERROR_BODY[0]?.message[0], WB_ERROR_BODY[0]?.message[0]] }]);
    mockAggregateLookup();
    const err = await service
      .getData(
        { indicatorId: 'NOT.A.REAL.CODE', countries: ['US', 'ZZZ'], page: 1, perPage: 50 },
        createMockContext(),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      data: { reason: 'indicator_and_country_not_found', countryCodes: 'ZZZ' },
    });
    expect((err as McpError).message).toContain('country code(s) "ZZZ"');
  });

  it('getData: names the whole list when the index knows every rejected code', async () => {
    mockCountryRejection();
    mockAggregateLookup();
    await expect(
      service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: ['US', 'WLD'], page: 1, perPage: 50 },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'country_not_found', countryCodes: 'US;WLD' } });
  });

  it('getData: keeps the rejection, naming the whole list, when the country index fails to load', async () => {
    mockCountryRejection();
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => '<!DOCTYPE html><html><body>503 Service Unavailable</body></html>',
    });
    const ctx = createMockContext();
    const err = await service
      .getData({ indicatorId: 'SP.POP.TOTL', countries: ['US', 'ZZ'], page: 1, perPage: 50 }, ctx)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'country_not_found', countryCodes: 'US;ZZ' },
    });
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(3);
  });

  it('getData: lets a cancellation during the country-index read propagate', async () => {
    const controller = new AbortController();
    mockCountryRejection();
    const abort = new Error('The operation was aborted');
    fetchWithTimeoutMock.mockImplementationOnce(async () => {
      controller.abort(abort);
      throw abort;
    });
    await expect(
      service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: ['US', 'ZZ'], page: 1, perPage: 50 },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(abort);
  });

  // ─── getData: Lesotho and the edge firewall ───────────────────────────────

  /** The decoded `{codes}` segment of each data request sent. */
  function sentCountrySegments(): string[] {
    return fetchWithTimeoutMock.mock.calls.flatMap(([url]) => {
      const match = /\/v2\/country\/([^/?]+)\/indicator\//.exec(url as string);
      return match?.[1] ? [decodeURIComponent(match[1])] : [];
    });
  }

  it.each([
    [['ZA', 'LS'], 'ZA;LSO'],
    ['ZAF;LS', 'ZAF;LSO'],
    [['LS', 'ZA'], 'LSO;ZA'],
    [['za', 'ls'], 'za;LSO'],
    ['LS', 'LSO'],
  ])('getData: sends Lesotho in %j as LSO', async (countries, sent) => {
    mockResponse([pagingObj({ total: 1 }), [rawDataPoint('LS', 'LSO', 'Lesotho', '2020')]]);
    mockAggregateLookup();
    await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries, page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(sentCountrySegments()).toEqual([sent]);
  });

  it('getData: sends Lesotho as LSO on the widened read mrv falls back to too', async () => {
    // Neither economy holds a value in the window, so mrv reads the whole list over the whole series.
    const inWindow = ['ZA', 'LS'].map((code) => rawDataPoint(code, `${code}X`, code, '2020', null));
    const whole = [
      ...inWindow,
      rawDataPoint('ZA', 'ZAX', 'ZA', '1999', 7),
      rawDataPoint('LS', 'LSX', 'LS', '1999', null),
    ];
    mockResponse([pagingObj({ total: 2 }), inWindow]);
    mockResponse([pagingObj({ total: 4 }), whole]);
    mockAggregateLookup();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: ['ZA', 'LS'], mrv: 1, page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(sentCountrySegments()).toEqual(['ZA;LSO', 'ZA;LSO']);
    expect(result.data.map((d) => `${d.countryCode} ${d.date} ${d.value}`)).toEqual([
      'ZA 1999 7',
      'LS 1999 null',
    ]);
  });

  it('getData: names a rejected list by the codes sent, not the LSO sent for Lesotho', async () => {
    mockCountryRejection();
    mockAggregateLookup();
    const err = await service
      .getData(
        { indicatorId: 'SP.POP.TOTL', countries: ['US', 'LS'], page: 1, perPage: 50 },
        createMockContext(),
      )
      .catch((e: unknown) => e);
    // The listing carries US and not Lesotho, so LS is named — as the caller spelled it.
    expect(err).toMatchObject({ data: { countryCodes: 'LS' } });
    expect((err as McpError).message).not.toContain('LSO');
  });

  it('getData: never consults the catalog on a successful data response', async () => {
    mockResponse([pagingObj({ total: 1 }), [rawDataPoint('US', 'USA', 'United States', '2022')]]);
    mockAggregateLookup();
    const ctx = createMockContext();
    await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', page: 1, perPage: 50 },
      ctx,
    );
    const urls = fetchWithTimeoutMock.mock.calls.map((c) => c[0] as string);
    expect(urls).toHaveLength(2);
    expect(urls.some((url) => url.startsWith('https://api.worldbank.org/v2/indicator/'))).toBe(
      false,
    );
  });

  /**
   * A bad country code is validated before the indicator's servability: live,
   * `/country/ZZZ/indicator/SM.POP.REFG.OR` answers the generic id-120 message,
   * not the id-175 one, so a catalog record under an archived source says
   * nothing about which segment was rejected.
   */
  it.each([
    [
      'catalogued only under an archived source',
      [rawIndicatorFrom('SM.POP.REFG.OR', 'Refugee population', '57', 'WDI Database Archives')],
    ],
    [
      'catalogued under both a live and an archived source',
      [
        rawIndicatorFrom('CoCA_fexp', 'Affordability', '93', 'FPN Datahub Archive'),
        rawIndicatorFrom('CoCA_fexp', 'Affordability', '88', 'Food Prices for Nutrition'),
      ],
    ],
  ])(
    'getData: blames the country code on an id-120 rejection of an indicator %s',
    async (_label, rows) => {
      mockResponse(WB_ERROR_BODY);
      mockResponse([pagingObj({ total: rows.length }), rows]);
      mockAggregateLookup();
      const ctx = createMockContext();
      await expect(
        service.getData(
          { indicatorId: rows[0]?.id ?? '', countries: 'ZZZ', page: 1, perPage: 50 },
          ctx,
        ),
      ).rejects.toMatchObject({ data: { reason: 'country_not_found', countryCodes: 'ZZZ' } });
    },
  );

  it('getData: surfaces a failed catalog lookup on an id-120 rejection as unavailable', async () => {
    mockResponse(WB_ERROR_BODY);
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => '<!DOCTYPE html><html><body>503 Service Unavailable</body></html>',
    });
    const ctx = createMockContext();
    const err = await service
      .getData({ indicatorId: 'SP.POP.TOTL', countries: 'ZZ', page: 1, perPage: 50 }, ctx)
      .catch((e: unknown) => e);
    // Without the lookup the one-message envelope cannot be placed, so no reason is guessed.
    expect(err).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect((err as McpError).data?.reason).toBeUndefined();
  });

  // ─── getData: indicators the data endpoint does not serve ─────────────────

  /**
   * The data endpoint answers id 175 ("The indicator was not found. It may have
   * been deleted or archived.") for an indicator the catalog still lists but the
   * endpoint will not serve for any country or date — every WDI Database
   * Archives ID, and several non-archive sources (PEFA, ICP, Food Prices for
   * Nutrition). The country codes are never the cause.
   */
  const WB_NOT_SERVED_BODY = [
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

  // A catalogued id-175 indicator is served from its catalog source rather than
  // reported; tests/services/worldbank/source-scoped-data.test.ts covers that path.
  // What stays here is the rejection when no catalog source can be resolved.

  it('getData: surfaces a failed catalog lookup on an id-175 rejection as unavailable', async () => {
    mockResponse(WB_NOT_SERVED_BODY);
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () => '<!DOCTYPE html><html><body>503 Service Unavailable</body></html>',
    });
    const ctx = createMockContext();
    const err = await service
      .getData({ indicatorId: 'SM.POP.REFG.OR', countries: 'SDN', page: 1, perPage: 50 }, ctx)
      .catch((e: unknown) => e);

    // The indicator may well be servable: a retry gets the lookup another chance.
    expect(err).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect((err as McpError).data?.reason).not.toBe('indicator_not_queryable');
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('getData: reports indicator_not_queryable on id 175 when the catalog no longer lists the ID', async () => {
    mockResponse(WB_NOT_SERVED_BODY);
    mockResponse(WB_ERROR_BODY);
    const ctx = createMockContext();
    const err = await service
      .getData({ indicatorId: 'GONE.IND', countries: 'US', page: 1, perPage: 50 }, ctx)
      .catch((e: unknown) => e);

    expect(err).toMatchObject({
      data: { reason: 'indicator_not_queryable', indicatorId: 'GONE.IND' },
    });
    expect((err as McpError).data?.sourceNames).toBeUndefined();
    expect((err as McpError).message).not.toContain('"US"');
  });

  it('getData: lets a cancellation during the id-175 catalog lookup propagate', async () => {
    const controller = new AbortController();
    mockResponse(WB_NOT_SERVED_BODY);
    const abort = new Error('The operation was aborted');
    fetchWithTimeoutMock.mockImplementationOnce(async () => {
      controller.abort();
      throw abort;
    });
    const ctx = createMockContext({ signal: controller.signal });
    await expect(
      service.getData(
        { indicatorId: 'SM.POP.REFG.OR', countries: 'SDN', page: 1, perPage: 50 },
        ctx,
      ),
    ).rejects.toBe(abort);
  });

  // ─── getData: requested date window ───────────────────────────────────────

  it('getData: reports no observations when upstream ignores a zero-overlap date_range', async () => {
    // Upstream discards a non-overlapping filter and returns the whole series.
    const series = [
      rawDataPoint('KE', 'KEN', 'Kenya', '2025', 57532493),
      rawDataPoint('KE', 'KEN', 'Kenya', '2024', 56432944),
    ];
    // Rows outside the window at its own form are suspect until a re-read at
    // another page size returns the same series.
    mockResponse([pagingObj({ total: 2, pages: 1 }), series]);
    mockResponse([pagingObj({ total: 2, pages: 1 }), series]);
    const ctx = createMockContext();
    const result = await service.getData(
      {
        indicatorId: 'SP.POP.TOTL',
        countries: 'KEN',
        dateRange: '1850:1900',
        page: 1,
        perPage: 50,
      },
      ctx,
    );
    expect(result.data).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.pages).toBe(1);
    expect(result.dateFilterDropped).toBe(true);
    expect(result.indicator).toMatchObject({ id: 'SP.POP.TOTL', name: 'Population, total' });
    // No aggregate listing is fetched for an empty result.
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('getData: returns every row of a partially-overlapping date_range', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawDataPoint('KE', 'KEN', 'Kenya', '1961', 7987770),
        rawDataPoint('KE', 'KEN', 'Kenya', '1960', 7695307),
      ],
    ]);
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      {
        indicatorId: 'SP.POP.TOTL',
        countries: 'KEN',
        dateRange: '1950:1965',
        page: 1,
        perPage: 50,
      },
      ctx,
    );
    expect(result.data.map((d) => d.date)).toEqual(['1961', '1960']);
    expect(result.total).toBe(2);
    expect(result.dateFilterDropped).toBe(false);
  });

  /**
   * A year window is finer than upstream applies to a quarterly series: it
   * discards the filter and returns the whole series newest-first, so upstream's
   * totals describe the unfiltered series.
   */
  const QUARTERS = ['2023Q1', '2022Q4', '2021Q3', '2021Q1', '2020Q2'];

  function mockDroppedQuarterlySeries() {
    const rows = QUARTERS.map((date) => rawDataPoint('US', 'USA', 'United States', date, 1));
    mockResponse([pagingObj({ total: 5, pages: 1 }), rows]);
  }

  it('getData: keeps the quarters inside a year window upstream dropped, from one request', async () => {
    mockDroppedQuarterlySeries();
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020:2021', page: 1, perPage: 2 },
      ctx,
    );
    expect(result.data.map((d) => d.date)).toEqual(['2021Q3', '2021Q1']);
    expect(result.total).toBe(3);
    expect(result.pages).toBe(2);
    expect(result.dateFilterDropped).toBe(true);
    // Quarters answering a year window are no sign of another request's body: no re-read.
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('getData: paginates the matched window, not the series upstream returned', async () => {
    mockDroppedQuarterlySeries();
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020:2021', page: 2, perPage: 2 },
      ctx,
    );
    expect(result.data.map((d) => d.date)).toEqual(['2020Q2']);
    expect(result.total).toBe(3);
    expect(result.page).toBe(2);
    expect(result.pages).toBe(2);
  });

  // ─── getData: served page size ────────────────────────────────────────────

  /** `count` one-year observations for distinct synthetic countries, `C001` onward. */
  function observations(count: number, date = '2020') {
    return Array.from({ length: count }, (_, i) => {
      const code = `C${String(i + 1).padStart(3, '0')}`;
      return rawDataPoint(code, code, `Country ${i + 1}`, date);
    });
  }

  it.each([
    [50, 50],
    [200, 200],
    [201, 201],
    [1000, 1000],
    [1001, 1001],
    [4000, 4000],
    [4001, 4000],
  ])(
    'getData: asks upstream for per_page=%i as %i rows of the whole span, one page',
    async (perPage, served) => {
      mockResponse([
        pagingObj({ total: 4500, pages: Math.ceil(4500 / served), per_page: served }),
        observations(served),
      ]);
      mockAggregateLookup();
      const result = await service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'all', page: 1, perPage },
        createMockContext(),
      );

      const url = new URL(fetchWithTimeoutMock.mock.calls[0]?.[0] as string);
      expect(url.searchParams.get('per_page')).toBe(String(served));
      expect(url.searchParams.get('date')).toBe('1900:2100');
      expect(result).toMatchObject({ perPage: served, total: 4500 });
      expect(result.data).toHaveLength(served);
    },
  );

  it('getData: reads every upstream page of a window longer than one request', async () => {
    const series = observations(3);
    mockResponse([pagingObj({ page: 1, pages: 2, total: 3 }), series.slice(0, 2)]);
    mockResponse([pagingObj({ page: 2, pages: 2, total: 3 }), series.slice(2)]);
    mockAggregateLookup();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'all', dateRange: '2020', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result.data.map((d) => d.countryCode)).toEqual(['C001', 'C002', 'C003']);
    const pagesSent = fetchWithTimeoutMock.mock.calls
      .slice(0, 2)
      .map((c) => new URL(c[0] as string).searchParams.get('page'));
    expect(pagesSent).toEqual(['1', '2']);
  });

  it('getData: slices a date window at the served size, so pages neither skip nor repeat', async () => {
    const series = observations(450);
    const pageAt = async (page: number) => {
      mockResponse([pagingObj({ total: 450, pages: 1 }), series]);
      // The country listing is read once and cached for the calls after it.
      if (page === 1) mockAggregateLookup();
      return service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'all', dateRange: '2020', page, perPage: 1000 },
        createMockContext(),
      );
    };

    const pages = [await pageAt(1), await pageAt(2), await pageAt(3), await pageAt(4)];
    expect(pages.map((p) => p.data.length)).toEqual([450, 0, 0, 0]);
    expect(pages.map((p) => [p.perPage, p.pages, p.total])).toEqual(
      Array.from({ length: 4 }, () => [1000, 1, 450]),
    );
    expect(pages.flatMap((p) => p.data.map((d) => d.countryCode))).toEqual(
      series.map((row) => row.country.id),
    );
  });

  // ─── getData: exhausted pages ─────────────────────────────────────────────

  it("getData: reports upstream's totals for a page past the end with no date window", async () => {
    mockResponse([pagingObj({ page: 9, total: 125, pages: 3 }), null]);
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'all', page: 9, perPage: 50 },
      createMockContext(),
    );
    expect(result).toMatchObject({ data: [], total: 125, pages: 3, page: 9 });
    // No country listing is read for a page with no rows on it.
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
  });

  it('getData: confirms an empty singleton and probes alternate-form singletons without widening to a range', async () => {
    // 2020 (x2 confirmed), then 2020Q1, 2020Q4, 2020M01, 2020M12 — all empty singletons
    for (let i = 0; i < 6; i++) mockResponse([pagingObj({ total: 0, pages: 0 }), null]);
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020', page: 1, perPage: 50 },
      createMockContext(),
    );
    expect(result).toMatchObject({ data: [], total: 0, dateFilterDropped: false });
    expect(
      fetchWithTimeoutMock.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('date')),
    ).toEqual(['2020', '2020', '2020Q1', '2020Q4', '2020M01', '2020M12']);
  });

  it('getData: keeps an honored window total on a page past the end', async () => {
    const rows = ['2021', '2020'].map((date) => rawDataPoint('US', 'USA', 'United States', date));
    mockResponse([pagingObj({ total: 2, pages: 1 }), rows]);
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020:2021', page: 3, perPage: 50 },
      createMockContext(),
    );
    expect(result).toMatchObject({ data: [], total: 2, pages: 1, page: 3 });
    expect(result.dateFilterDropped).toBe(false);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
  });

  it.each([3, 50])(
    'getData: reports the filtered total on page %i when upstream drops the date window',
    async (page) => {
      const series = QUARTERS.map((date) => rawDataPoint('US', 'USA', 'United States', date));
      mockResponse([pagingObj({ total: 5, pages: 1 }), series]);
      const result = await service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020:2021', page, perPage: 2 },
        createMockContext(),
      );
      // Three quarters fall inside 2020:2021 whichever page was asked for.
      expect(result).toMatchObject({ data: [], total: 3, pages: 2, page });
      expect(result.dateFilterDropped).toBe(true);
      expect(result.indicator).toMatchObject({ id: 'SP.POP.TOTL', name: 'Population, total' });
    },
  );

  it('getData: reads the whole window for page 2 of a single-page series rather than reading it as empty', async () => {
    const series = QUARTERS.map((date) => rawDataPoint('US', 'USA', 'United States', date));
    mockResponse([pagingObj({ total: 5, pages: 1 }), series]);
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020:2021', page: 2, perPage: 50 },
      createMockContext(),
    );
    expect(result).toMatchObject({ data: [], total: 3, pages: 1, page: 2 });
    const sent = new URL(fetchWithTimeoutMock.mock.calls[0]?.[0] as string).searchParams;
    expect(sent.get('page')).toBe('1');
  });

  it.each([
    // Rows at the window's own form outside it are suspect until a re-read agrees.
    ['2020Q2', ['2020Q2'], ['2020Q1', '2020Q3'], true],
    ['2020Q2:2020Q3', ['2020Q2', '2020Q3'], ['2020Q1', '2020Q4'], true],
    ['2020M04', ['2020M04'], ['2020M03', '2020M05'], true],
    ['2020M12', ['2020Q4'], ['2021Q1'], false],
    ['2020M01', ['2020Q1'], ['2019Q4'], false],
    ['2020', ['2020Q4', '2020M01'], ['2019Q4', '2021M01'], false],
  ])(
    'getData: matches window %s against its own period boundaries',
    async (dateRange, inside, outside, reread) => {
      const rows = [...inside, ...outside].map((date) =>
        rawDataPoint('US', 'USA', 'United States', date, 1),
      );
      // Upstream ignores a window it can't apply and hands back the whole series.
      mockResponse([pagingObj({ total: rows.length, pages: 1 }), rows]);
      if (reread) mockResponse([pagingObj({ total: rows.length, pages: 1 }), rows]);
      mockAggregateLookup();
      const ctx = createMockContext();
      const result = await service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange, page: 1, perPage: 50 },
        ctx,
      );
      expect(result.data.map((d) => d.date).sort()).toEqual([...inside].sort());
      expect(result.dateFilterDropped).toBe(true);
    },
  );

  it.each([
    ['2020Q1:2021Q4', ['2021Q4', '2020Q1']],
    ['2020M01:2020M06', ['2020M06', '2020M01']],
  ])('getData: leaves an honored %s window untouched', async (dateRange, dates) => {
    mockResponse([
      pagingObj({ total: 2 }),
      dates.map((date) => rawDataPoint('US', 'USA', 'United States', date, 1)),
    ]);
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange, page: 1, perPage: 50 },
      ctx,
    );
    expect(result.data.map((d) => d.date)).toEqual(dates);
    expect(result.dateFilterDropped).toBe(false);
    // Honored window on one page: the data request and the aggregate listing only.
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('getData: joins array of country codes with semicolon and returns every one', async () => {
    mockResponse([
      pagingObj({ total: 2 }),
      [
        rawDataPoint('US', 'USA', 'United States', '2022', 330000000),
        rawDataPoint('DE', 'DEU', 'Germany', '2022', 83000000),
      ],
    ]);
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: ['US', 'DE'], page: 1, perPage: 50 },
      ctx,
    );
    expect(result.data.map((d) => d.countryIso3)).toEqual(['USA', 'DEU']);
    const url = fetchWithTimeoutMock.mock.calls[0]?.[0] as string;
    expect(url).toContain('US%3BDE'); // URL-encoded semicolon
  });

  it('getData: includes date param when dateRange provided', async () => {
    mockResponse([pagingObj(), [rawDataPoint('US', 'USA', 'United States', '2020', 329000000)]]);
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020:2022', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.data.map((d) => d.date)).toEqual(['2020']);
    const url = fetchWithTimeoutMock.mock.calls[0]?.[0] as string;
    expect(url).toContain('date=2020%3A2022');
  });

  /**
   * Upstream's response cache ignores `mrv`, so a request carrying it can be
   * answered with another query's rows; `mrv` goes out as a `date` window and is
   * selected locally.
   */
  it('getData: sends mrv as a date window, never as mrv', async () => {
    mockResponse([
      pagingObj({ total: 3 }),
      ['2024', '2023', '2022'].map((date) => rawDataPoint('US', 'USA', 'United States', date, 3)),
    ]);
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'US', mrv: 3, page: 1, perPage: 50 },
      ctx,
    );
    expect(result.data.map((d) => d.date)).toEqual(['2024', '2023', '2022']);
    const sent = new URL(fetchWithTimeoutMock.mock.calls[0]?.[0] as string).searchParams;
    expect(sent.has('mrv')).toBe(false);
    expect(sent.get('date')).toBe(`${new Date().getUTCFullYear() - 10}:2100`);
  });

  it('getData: reads an mrv above 10 from a window reaching back that many years', async () => {
    const years = Array.from({ length: 60 }, (_, i) => String(2025 - i));
    mockResponse([
      pagingObj({ total: 60 }),
      years.map((date) => rawDataPoint('KE', 'KEN', 'Kenya', date, 57532493)),
    ]);
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'SP.POP.TOTL', countries: 'KEN', mrv: 60, page: 1, perPage: 50 },
      ctx,
    );
    expect(result.total).toBe(60);
    expect(result.pages).toBe(2);
    const sent = new URL(fetchWithTimeoutMock.mock.calls[0]?.[0] as string).searchParams;
    expect(sent.get('date')).toBe(`${new Date().getUTCFullYear() - 60}:2100`);
  });

  // ─── getData: cancellation through the re-read and the widen read ─────────

  /** Abort `controller` from inside the next fetch and fail that fetch with the abort, as fetch does. */
  function abortOnNextFetch(controller: AbortController) {
    const abort = new Error('The operation was aborted');
    fetchWithTimeoutMock.mockImplementationOnce(async () => {
      controller.abort(abort);
      throw abort;
    });
    return abort;
  }

  it('getData: lets a cancellation during the re-read of a suspect read propagate', async () => {
    const controller = new AbortController();
    mockResponse([pagingObj({ total: 0 }), null]); // suspect: an empty envelope
    const abort = abortOnNextFetch(controller);
    await expect(
      service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'US', dateRange: '2020', page: 1, perPage: 50 },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(abort);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('getData: lets a cancellation during the widen read propagate', async () => {
    const controller = new AbortController();
    // No value in the window, so mrnev widens to the whole series.
    mockResponse([pagingObj({ total: 1 }), [rawDataPoint('ER', 'ERI', 'Eritrea', '2025', null)]]);
    const abort = abortOnNextFetch(controller);
    await expect(
      service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'ER', mrnev: 1, page: 1, perPage: 50 },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(abort);
    const widen = new URL(fetchWithTimeoutMock.mock.calls[1]?.[0] as string);
    expect(widen.searchParams.get('date')).toBe('1900:2100');
  });

  it('getData: lets a cancellation during the re-read of a suspect widen read propagate', async () => {
    const controller = new AbortController();
    mockResponse([pagingObj({ total: 1 }), [rawDataPoint('ER', 'ERI', 'Eritrea', '2025', null)]]);
    // The widen read lacks the 2025 row the window read returned: suspect.
    mockResponse([pagingObj({ total: 1 }), [rawDataPoint('ER', 'ERI', 'Eritrea', '2011', 688)]]);
    const abort = abortOnNextFetch(controller);
    await expect(
      service.getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'ER', mrnev: 1, page: 1, perPage: 50 },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(abort);
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(3);
  });

  it('getData: preserves obsStatus in normalized data point', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce({
      text: async () =>
        JSON.stringify([
          pagingObj({ total: 1 }),
          [
            {
              indicator: { id: 'NY.GDP.PCAP.CD', value: 'GDP per capita' },
              country: { id: 'US', value: 'United States' },
              countryiso3code: 'USA',
              date: '2020',
              value: 63000,
              obs_status: 'E',
            },
          ],
        ]),
    });
    mockAggregateLookup();
    const ctx = createMockContext();
    const result = await service.getData(
      { indicatorId: 'NY.GDP.PCAP.CD', countries: 'US', page: 1, perPage: 50 },
      ctx,
    );
    expect(result.data[0]?.obsStatus).toBe('E');
  });

  // ─── Upstream HTTP errors on paths that carry a caller-supplied ID ────────

  /** What a non-OK status looks like once the framework's `fetchWithTimeout` has thrown it. */
  function mockHttpError(status: number, path: string) {
    fetchWithTimeoutMock.mockRejectedValueOnce(upstreamHttpError(status, path));
  }

  /** Leaves every status other than 404 exactly as the framework classified it. */
  it.each([
    [
      'getIndicator',
      '/indicator/NY.GDP.PCAP.CD',
      (ctx: ReturnType<typeof createMockContext>) => service.getIndicator('NY.GDP.PCAP.CD', ctx),
    ],
    [
      'getData',
      '/country/US/indicator/SP.POP.TOTL',
      (ctx: ReturnType<typeof createMockContext>) =>
        service.getData({ indicatorId: 'SP.POP.TOTL', countries: 'US', page: 1, perPage: 50 }, ctx),
    ],
    [
      'searchIndicators (topic)',
      '/topic/3/indicator',
      (ctx: ReturnType<typeof createMockContext>) =>
        service.searchIndicators({ topicId: '3', page: 1, perPage: 50 }, ctx),
    ],
  ])('%s: propagates an upstream 503 unchanged', async (_label, path, run) => {
    const upstream = upstreamHttpError(503, path);
    fetchWithTimeoutMock.mockRejectedValueOnce(upstream);
    await expect(run(createMockContext())).rejects.toBe(upstream);
  });

  it('listTopics: propagates a 404 on its fixed path unchanged', async () => {
    const upstream = upstreamHttpError(404, '/topic');
    fetchWithTimeoutMock.mockRejectedValueOnce(upstream);
    await expect(service.listTopics(createMockContext())).rejects.toBe(upstream);
  });

  it('getCountry: propagates a 404 unchanged', async () => {
    const upstream = upstreamHttpError(404, '/country/USA');
    fetchWithTimeoutMock.mockRejectedValueOnce(upstream);
    await expect(service.getCountry('USA', createMockContext())).rejects.toBe(upstream);
  });

  /**
   * An ID segment that escapes to `/` or `%` makes upstream answer HTTP 404
   * instead of its HTTP-200 invalid-value envelope. The 404 reports the reason
   * the envelope would, and the upstream error page never reaches the caller.
   */
  it('getIndicator: reports an upstream 404 as indicator_not_found without the upstream body', async () => {
    mockHttpError(404, '/indicator/a%2Fb');
    const err = await service.getIndicator('a/b', createMockContext()).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'indicator_not_found', indicatorId: 'a/b' },
    });
    expect(JSON.stringify(err)).not.toContain('XHTML');
    expect((err as McpError).data).not.toHaveProperty('body');
    // The framework logs an expected status at debug rather than error.
    expect(fetchWithTimeoutMock.mock.calls[0]?.[3]).toMatchObject({ expectedStatuses: [404] });
  });

  it('getData: reports an upstream 404 on the indicator segment as indicator_not_found', async () => {
    mockHttpError(404, '/country/US/indicator/a%2Fb');
    mockHttpError(404, '/indicator/a%2Fb'); // the disambiguating catalog lookup 404s too
    const err = await service
      .getData(
        { indicatorId: 'a/b', countries: 'US', mrv: 1, page: 1, perPage: 50 },
        createMockContext(),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'indicator_not_found', indicatorId: 'a/b' },
    });
    expect(JSON.stringify(err)).not.toContain('XHTML');
    expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('getData: reports an upstream 404 on the country segment as country_not_found', async () => {
    mockHttpError(404, '/country/U%2FS/indicator/SP.POP.TOTL');
    mockResponse([pagingObj(), [rawIndicator('SP.POP.TOTL', 'Population, total')]]);
    mockAggregateLookup();
    const err = await service
      .getData(
        { indicatorId: 'SP.POP.TOTL', countries: 'U/S', page: 1, perPage: 50 },
        createMockContext(),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      data: { reason: 'country_not_found', countryCodes: 'U/S' },
    });
    expect(JSON.stringify(err)).not.toContain('XHTML');
  });

  it.each([
    ['without a keyword', undefined],
    ['with a keyword', 'gdp'],
  ])(
    'searchIndicators: reports an upstream 404 on the topic path as invalid_filter (%s)',
    async (_label, query) => {
      mockHttpError(404, '/topic/a%2Fb/indicator');
      const err = await service
        .searchIndicators(
          { ...(query && { query }), topicId: 'a/b', page: 1, perPage: 50 },
          createMockContext(),
        )
        .catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'invalid_filter', topicId: 'a/b' },
      });
      expect(JSON.stringify(err)).not.toContain('XHTML');
    },
  );
});

// ─── Upstream 404 through the tool and resource contracts ─────────────────────

describe('upstream 404 on a lookup path, end to end', () => {
  beforeEach(async () => {
    const { getServerConfig } = await import('@/config/server-config.js');
    vi.mocked(getServerConfig).mockReturnValue({
      apiBaseUrl: 'https://api.worldbank.org/v2',
      defaultPerPage: 50,
      catalogCacheTtlMs: 60_000,
    } as never);
    const { initWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    initWorldBankApiService(makeConfig() as never, createInMemoryStorage());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function rejectNextFetch(status: number, path: string) {
    const { fetchWithTimeout } = await import('@cyanheads/mcp-ts-core/utils');
    vi.mocked(fetchWithTimeout).mockRejectedValueOnce(upstreamHttpError(status, path));
  }

  function textOf(result: { content: Array<{ type: string; text?: string }> }) {
    return result.content.map((block) => block.text ?? '').join('\n');
  }

  it('worldbank_get_indicator carries indicator_not_found and its recovery on both surfaces', async () => {
    await rejectNextFetch(404, '/indicator/NOPE.NOT.SERVED');
    const { worldbankGetIndicator } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-indicator.tool.js'
    );
    const result = await runToolContract(
      worldbankGetIndicator,
      { indicator_id: 'NOPE.NOT.SERVED' },
      { context: { errors: worldbankGetIndicator.errors } },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'indicator_not_found',
          recovery: { hint: expect.stringContaining('worldbank_search_indicators') },
        },
      },
    });
    const text = textOf(result);
    expect(text).toMatch(/Recovery:.*worldbank_search_indicators/);
    expect(JSON.stringify(result)).not.toMatch(/XHTML|Fetch failed/);
  });

  it('worldbank_get_data carries indicator_not_found and its recovery on both surfaces', async () => {
    await rejectNextFetch(404, '/country/US/indicator/NOPE.NOT.SERVED');
    await rejectNextFetch(404, '/indicator/NOPE.NOT.SERVED');
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'NOPE.NOT.SERVED', countries: 'US', mrv: 1 },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'indicator_not_found' } },
    });
    expect(textOf(result)).toMatch(/Recovery:.*worldbank_search_indicators/);
    expect(JSON.stringify(result)).not.toMatch(/XHTML|Fetch failed/);
  });

  it('worldbank_search_indicators carries invalid_filter and its recovery on both surfaces', async () => {
    await rejectNextFetch(404, '/topic/99/indicator');
    const { worldbankSearchIndicators } = await import(
      '@/mcp-server/tools/definitions/worldbank-search-indicators.tool.js'
    );
    const result = await runToolContract(
      worldbankSearchIndicators,
      { topic_id: '99' },
      { context: { errors: worldbankSearchIndicators.errors } },
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'invalid_filter', topicId: '99' } },
    });
    expect(textOf(result)).toMatch(/Recovery:.*worldbank_list_topics/);
    expect(JSON.stringify(result)).not.toMatch(/XHTML|Fetch failed/);
  });

  /** The framework's resource handler fills the recovery hint from the declared reason. */
  it('the worldbank://indicator resource carries indicator_not_found', async () => {
    await rejectNextFetch(404, '/indicator/NOPE.NOT.SERVED');
    const { worldbankIndicatorResource } = await import(
      '@/mcp-server/resources/definitions/worldbank-indicator.resource.js'
    );
    const ctx = createMockContext({ errors: worldbankIndicatorResource.errors });
    const err = await Promise.resolve(
      worldbankIndicatorResource.handler({ indicatorId: 'NOPE.NOT.SERVED' }, ctx),
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'indicator_not_found' },
    });
    expect(JSON.stringify(err)).not.toMatch(/XHTML|Fetch failed/);
  });
});

// ─── Catalog names and empty searches through the tool and resource contracts ──

describe('catalog names and empty indicator searches, end to end', () => {
  beforeEach(async () => {
    const { fetchWithTimeout } = await import('@cyanheads/mcp-ts-core/utils');
    vi.mocked(fetchWithTimeout).mockReset();
    vi.mocked(fetchWithTimeout).mockRejectedValue(new Error('unmocked fetch'));
    const { getServerConfig } = await import('@/config/server-config.js');
    vi.mocked(getServerConfig).mockReturnValue({
      apiBaseUrl: 'https://api.worldbank.org/v2',
      defaultPerPage: 50,
      catalogCacheTtlMs: 60_000,
    } as never);
    const { initWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    initWorldBankApiService(makeConfig() as never, createInMemoryStorage());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  /** Queue one upstream JSON response. */
  async function respond(body: unknown) {
    const { fetchWithTimeout } = await import('@cyanheads/mcp-ts-core/utils');
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce({
      text: async () => JSON.stringify(body),
    } as never);
  }

  function textOf(result: { content: Array<{ type: string; text?: string }> }) {
    return result.content.map((block) => block.text ?? '').join('\n');
  }

  /**
   * `content[]` escapes a space at the edge of an inline value as `&#32;`, so a
   * name that kept its padding would show one there.
   */
  it('worldbank_list_sources names sources 46 and 81 without their padding on both surfaces', async () => {
    await respond([
      { page: '1', pages: '1', per_page: '100', total: '2' },
      [
        {
          id: '46',
          name: 'Sustainable Development Goals ',
          code: 'SDG',
          lastupdated: '2022-07-22',
        },
        {
          id: '81',
          name: ' International Debt Statistics: DSSI',
          code: 'DSI',
          lastupdated: '2026-11-05',
        },
      ],
    ]);
    const { worldbankListSources } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-sources.tool.js'
    );
    const result = await runToolContract(worldbankListSources, { per_page: 100 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      sources: [
        { id: '46', name: 'Sustainable Development Goals' },
        { id: '81', name: 'International Debt Statistics: DSSI' },
      ],
    });
    const text = textOf(result);
    expect(text).toContain('Sustainable Development Goals (ID: 46, Code: SDG)');
    expect(text).toContain('\nInternational Debt Statistics: DSSI (ID: 81, Code: DSI)');
    expect(text).not.toContain('&#32;');
  });

  it('worldbank_search_indicators carries the trimmed source and topic names on both surfaces', async () => {
    await respond([
      { page: 1, pages: 266, per_page: '2', total: 532 },
      [
        {
          id: 'BX.GRT.EXTA.CD.DT',
          name: 'Grants, excluding technical cooperation (current US$)',
          source: { id: '81', value: ' International Debt Statistics: DSSI' },
          sourceNote: '',
          topics: [{ id: '20', value: 'External Debt' }],
        },
        {
          id: 'SI.POV.MDIM',
          name: 'Multidimensional poverty headcount ratio (% of total population)',
          source: { id: '46', value: 'Sustainable Development Goals ' },
          sourceNote: '',
          topics: [{ id: '11', value: 'Poverty ' }],
        },
      ],
    ]);
    const { worldbankSearchIndicators } = await import(
      '@/mcp-server/tools/definitions/worldbank-search-indicators.tool.js'
    );
    const result = await runToolContract(
      worldbankSearchIndicators,
      { source_id: '81', per_page: 2 },
      { context: { errors: worldbankSearchIndicators.errors } },
    );
    expect(result.structuredContent).toMatchObject({
      indicators: [
        { sourceName: 'International Debt Statistics: DSSI' },
        { sourceName: 'Sustainable Development Goals', topics: [{ id: '11', name: 'Poverty' }] },
      ],
    });
    const text = textOf(result);
    expect(text).toContain('**Source:** International Debt Statistics: DSSI (ID: 81)');
    expect(text).toContain('**Source:** Sustainable Development Goals (ID: 46)');
    expect(text).toContain('**Topics:** Poverty (11)');
    expect(text).not.toContain('&#32;');
  });

  it('worldbank_get_indicator carries one trimmed name and organization on both surfaces', async () => {
    // `/v2/indicator/IC.FRM.BKWC.ZS` (2026-11-19), with an organization padded as 78 are.
    await respond([
      pagingObj(),
      [
        {
          id: 'IC.FRM.BKWC.ZS',
          name: 'Firms using banks to finance working capital (% of firms) ',
          unit: '',
          source: { id: '2', value: 'World Development Indicators' },
          sourceNote: '',
          sourceOrganization: 'Enterprise Surveys, World Bank (WB) ',
          topics: [{ id: '12', value: 'Private Sector' }],
        },
      ],
    ]);
    await respond({ source: [] });
    const { worldbankGetIndicator } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-indicator.tool.js'
    );
    const result = await runToolContract(
      worldbankGetIndicator,
      { indicator_id: 'IC.FRM.BKWC.ZS' },
      { context: { errors: worldbankGetIndicator.errors } },
    );
    expect(result.structuredContent).toMatchObject({
      name: 'Firms using banks to finance working capital (% of firms)',
      sourceOrganization: 'Enterprise Surveys, World Bank (WB)',
    });
    const text = textOf(result);
    expect(text.split('\n')[0]).toBe('Firms using banks to finance working capital (% of firms)');
    expect(text).toContain('**Organization:** Enterprise Surveys, World Bank (WB)\n');
    expect(text).not.toContain('&#32;');
  });

  it('the worldbank://indicator resource carries the trimmed source and topic names', async () => {
    await respond([
      pagingObj(),
      [
        {
          id: 'SI.POV.MDIM',
          name: 'Multidimensional poverty headcount ratio (% of total population)',
          unit: '',
          source: { id: '46', value: 'Sustainable Development Goals ' },
          sourceNote: '',
          sourceOrganization: 'Government statistical agencies.',
          topics: [{ id: '11', value: 'Poverty ' }],
        },
      ],
    ]);
    await respond({ source: [] });
    const { worldbankIndicatorResource } = await import(
      '@/mcp-server/resources/definitions/worldbank-indicator.resource.js'
    );
    const ctx = createMockContext({ errors: worldbankIndicatorResource.errors });
    await expect(
      Promise.resolve(worldbankIndicatorResource.handler({ indicatorId: 'SI.POV.MDIM' }, ctx)),
    ).resolves.toMatchObject({
      sourceName: 'Sustainable Development Goals',
      topics: [{ id: '11', name: 'Poverty' }],
    });
  });

  it.each([
    [
      'a keyword nothing matches',
      { query: 'zzzzqqq' },
      [pagingObj({ total: 1 }), [rawIndicator('SP.POP.TOTL', 'Population, total')]],
      'No indicators matched "zzzzqqq"',
    ],
    [
      'a topic and source with no indicator in common',
      { topic_id: '1', source_id: '81' },
      // `/v2/topic/1/indicator?source=81` as upstream answers it (2026-11-19).
      [{ page: 1, pages: 0, per_page: '50', total: 0 }, []],
      'No indicators found for the specified filter',
    ],
  ])(
    'worldbank_search_indicators counts %s as one page on both surfaces',
    async (_case, args, body, notice) => {
      await respond(body);
      const { worldbankSearchIndicators } = await import(
        '@/mcp-server/tools/definitions/worldbank-search-indicators.tool.js'
      );
      const result = await runToolContract(worldbankSearchIndicators, args, {
        context: { errors: worldbankSearchIndicators.errors },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        indicators: [],
        totalCount: 0,
        currentPage: 1,
        totalPages: 1,
        notice: expect.stringContaining(notice),
      });
      const text = textOf(result);
      expect(text).toContain('**totalPages:** 1');
      expect(text).toContain(`**Notice:** ${notice}`);
    },
  );
});

// ─── Call deadline ────────────────────────────────────────────────────────────

/**
 * Every request a call makes — each attempt, backoff, chained read, and wait on a
 * shared load — spends one 50 s deadline. These run the framework's real
 * `withRetry` and `fetchWithTimeout` over a stubbed global `fetch` that answers by
 * URL path or holds a request until its signal aborts, under fake `setTimeout` and
 * `Date`. The fake has no stall timeout of its own, so whatever settles a held call
 * is the service's.
 */
describe('call deadline', () => {
  const GDP = 'NY.GDP.MKTP.CD';
  const DEBT = 'DT.DOD.DECT.CD.CG';
  const DATA = `/v2/country/BRA/indicator/${GDP}`;
  const ROWS = [
    { page: 1, pages: 1, per_page: 20_000, total: 2 },
    ['2021', '2020'].map((date) => rawDataPoint('BR', 'BRA', 'Brazil', date, 1)),
  ];
  const EMPTY = [{ page: 1, pages: 0, per_page: 20_000, total: 0 }, null];
  const INDEX = [
    { page: 1, pages: 1, per_page: 10_000, total: 2 },
    [rawCountry('BRA', 'Brazil'), rawCountry('KEN', 'Kenya')],
  ];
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
  const DEBT_CATALOG = [
    pagingObj(),
    [rawIndicatorFrom(DEBT, 'External debt stocks', '81', 'International Debt Statistics: DSSI')],
  ];
  const sourceListing = (concept: string, variables: Array<[string, string]>) => ({
    page: 1,
    pages: 1,
    total: variables.length,
    source: [
      {
        id: '81',
        name: 'DSSI',
        concept: [{ id: concept, variable: variables.map(([id, value]) => ({ id, value })) }],
      },
    ],
  });
  /** The id-175 route to source 81 with every discovery read answering. */
  const DSSI_ROUTES = {
    [`/v2/country/BRA/indicator/${DEBT}`]: NOT_SERVED,
    [`/v2/indicator/${DEBT}`]: DEBT_CATALOG,
    '/v2/sources/81/concepts': {
      page: 1,
      pages: 1,
      total: 3,
      source: [
        { id: '81', name: 'DSSI', concept: ['Country', 'Series', 'Time'].map((id) => ({ id })) },
      ],
    },
    '/v2/sources/81/country': sourceListing('Country', [['BRA', 'Brazil']]),
    '/v2/sources/81/time': sourceListing('Time', [
      ['YR2020', '2020'],
      ['YR2021', '2021'],
    ]),
    '/v2/country': INDEX,
  };

  type Reply = unknown | ((init: RequestInit | undefined) => Promise<Response>);
  const HOLD = (init: RequestInit | undefined): Promise<Response> =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const answerAfter =
    (ms: number, body: unknown) =>
    (init: RequestInit | undefined): Promise<Response> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(body)), ms);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal?.reason);
        });
      });

  const fetchMock = vi.fn<typeof fetch>();
  let service: InstanceType<
    typeof import('@/services/worldbank/worldbank-service.js')['WorldBankApiService']
  >;

  /**
   * Answer by `<path>?per_page=<n>`, then `<path>?date=<window>`, then the path
   * alone. A function reply decides itself; anything else is served as JSON.
   */
  function route(entries: Record<string, Reply>) {
    const routes = new Map(Object.entries(entries));
    fetchMock.mockImplementation(async (input, init) => {
      const { pathname, searchParams } = new URL(String(input));
      const key = [
        `${pathname}?per_page=${searchParams.get('per_page')}`,
        `${pathname}?date=${searchParams.get('date')}`,
        pathname,
      ].find((k) => routes.has(k));
      if (key === undefined) throw new Error(`Unrouted upstream request: ${String(input)}`);
      const reply = routes.get(key);
      return typeof reply === 'function' ? reply(init) : Response.json(reply);
    });
  }

  /** Paths requested, in order, without the query string. */
  function requestedPaths(): string[] {
    return fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
  }

  /** Track a promise's settlement without letting a rejection go unobserved. */
  function track<T>(promise: Promise<T>) {
    const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
    promise.then(
      (value) => Object.assign(state, { settled: true, value }),
      (error: unknown) => Object.assign(state, { settled: true, error }),
    );
    return state;
  }

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    const utils = await import('@cyanheads/mcp-ts-core/utils');
    vi.mocked(utils.withRetry).mockImplementation(actual.withRetry);
    vi.mocked(utils.fetchWithTimeout).mockImplementation(actual.fetchWithTimeout);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    // Jitter off: each backoff is exactly 1 s × 2^attempt.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    const { getServerConfig } = await import('@/config/server-config.js');
    vi.mocked(getServerConfig).mockReturnValue({
      apiBaseUrl: 'https://api.worldbank.org/v2',
      defaultPerPage: 50,
      catalogCacheTtlMs: 60_000,
    } as never);
    const { WorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    service = new WorldBankApiService(makeConfig() as never, createInMemoryStorage());
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    const utils = await import('@cyanheads/mcp-ts-core/utils');
    vi.mocked(utils.withRetry).mockImplementation(singleAttempt as never);
    vi.mocked(utils.fetchWithTimeout).mockReset();
  });

  type Service = typeof service;
  type Ctx = ReturnType<typeof createMockContext>;
  const listed = { indicatorId: GDP, countries: 'BRA', page: 1, perPage: 50 };

  it.each<[string, (s: Service, ctx: Ctx) => Promise<unknown>, Record<string, Reply>, string]>([
    [
      'the data read of listed countries',
      (s, ctx) => s.getData({ ...listed, dateRange: '2020:2021' }, ctx),
      { [DATA]: HOLD },
      DATA,
    ],
    [
      'the data read of every country',
      (s, ctx) => s.getData({ ...listed, countries: 'all', dateRange: '2020:2021' }, ctx),
      { [`/v2/country/all/indicator/${GDP}`]: HOLD },
      `/v2/country/all/indicator/${GDP}`,
    ],
    ['one page of the whole series', (s, ctx) => s.getData(listed, ctx), { [DATA]: HOLD }, DATA],
    [
      'the re-read of a suspect read',
      (s, ctx) => s.getData({ ...listed, dateRange: '2020:2021' }, ctx),
      { [DATA]: EMPTY, [`${DATA}?per_page=19999`]: HOLD },
      DATA,
    ],
    [
      'the widen read of mrnev',
      (s, ctx) => s.getData({ ...listed, mrnev: 1 }, ctx),
      {
        [DATA]: [pagingObj({ total: 1 }), [rawDataPoint('BR', 'BRA', 'Brazil', '2025', null)]],
        [`${DATA}?date=1900:2100`]: HOLD,
      },
      DATA,
    ],
    [
      'the country index the data rows are classified by',
      (s, ctx) => s.getData({ ...listed, dateRange: '2020:2021' }, ctx),
      { [DATA]: ROWS, '/v2/country': HOLD },
      '/v2/country',
    ],
    [
      'the catalog lookup behind an id-175 rejection',
      (s, ctx) => s.getData({ ...listed, indicatorId: DEBT, dateRange: '2020:2021' }, ctx),
      { [`/v2/country/BRA/indicator/${DEBT}`]: NOT_SERVED, [`/v2/indicator/${DEBT}`]: HOLD },
      `/v2/indicator/${DEBT}`,
    ],
    [
      "the catalog source's concepts listing",
      (s, ctx) => s.getData({ ...listed, indicatorId: DEBT, dateRange: '2020:2021' }, ctx),
      { ...DSSI_ROUTES, '/v2/sources/81/concepts': HOLD },
      '/v2/sources/81/concepts',
    ],
    [
      "the catalog source's time listing",
      (s, ctx) => s.getData({ ...listed, indicatorId: DEBT, dateRange: '2020:2021' }, ctx),
      { ...DSSI_ROUTES, '/v2/sources/81/time': HOLD },
      '/v2/sources/81/time',
    ],
    [
      'the source-scoped data read',
      (s, ctx) => s.getData({ ...listed, indicatorId: DEBT, dateRange: '2020:2021' }, ctx),
      { ...DSSI_ROUTES, [`/v2/sources/81/country/BRA/series/${DEBT}`]: HOLD },
      `/v2/sources/81/country/BRA/series/${DEBT}`,
    ],
    [
      'an explicitly selected source',
      (s, ctx) => s.getData({ ...listed, sourceId: '2', dateRange: '2020:2021' }, ctx),
      { '/v2/source/2': HOLD },
      '/v2/source/2',
    ],
    [
      "an explicitly selected source's country listing",
      (s, ctx) =>
        s.listCountries({ sourceId: '50', includeAggregates: false, page: 1, perPage: 50 }, ctx),
      { '/v2/source/50': HOLD },
      '/v2/source/50',
    ],
    [
      'a country listing without aggregates',
      (s, ctx) => s.listCountries({ includeAggregates: false, page: 1, perPage: 50 }, ctx),
      { '/v2/country': HOLD },
      '/v2/country',
    ],
    [
      'a country listing with aggregates',
      (s, ctx) => s.listCountries({ includeAggregates: true, page: 1, perPage: 50 }, ctx),
      { '/v2/country': HOLD },
      '/v2/country',
    ],
    [
      'the country index a lookup reads',
      (s, ctx) => s.lookupCountry('KE', ctx),
      { '/v2/country': HOLD },
      '/v2/country',
    ],
    [
      'one country',
      (s, ctx) => s.getCountry('KEN', ctx),
      { '/v2/country/KEN': HOLD },
      '/v2/country/KEN',
    ],
    [
      'one indicator',
      (s, ctx) => s.getIndicator(GDP, ctx),
      { [`/v2/indicator/${GDP}`]: HOLD },
      `/v2/indicator/${GDP}`,
    ],
    ['the topic list', (s, ctx) => s.listTopics(ctx), { '/v2/topic': HOLD }, '/v2/topic'],
    [
      'the source list',
      (s, ctx) => s.listSources(1, 50, ctx),
      { '/v2/source': HOLD },
      '/v2/source',
    ],
    [
      'the indicator catalog a keyword search loads',
      (s, ctx) => s.searchIndicators({ query: 'population', page: 1, perPage: 10 }, ctx),
      { '/v2/indicator': HOLD },
      '/v2/indicator',
    ],
    [
      'the scope a topic-filtered keyword search reads',
      (s, ctx) =>
        s.searchIndicators({ query: 'population', topicId: '8', page: 1, perPage: 10 }, ctx),
      { '/v2/topic/8/indicator': HOLD },
      '/v2/topic/8/indicator',
    ],
    [
      'an unfiltered indicator listing page',
      (s, ctx) => s.searchIndicators({ page: 1, perPage: 10 }, ctx),
      { '/v2/indicator': HOLD },
      '/v2/indicator',
    ],
  ])('settles at 50 s as upstream_timeout when %s is held', async (_label, call, routes, held) => {
    route(routes);
    const outcome = track(call(service, createMockContext()));

    await vi.advanceTimersByTimeAsync(49_999);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(outcome.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: expect.stringContaining('World Bank Indicators API'),
      data: { reason: 'upstream_timeout', retryable: true, budgetMs: 50_000 },
    });
    expect((outcome.error as McpError).data?.recovery).toMatchObject({
      hint: expect.stringContaining('Repeat the same call unchanged'),
    });
    expect(requestedPaths()).toContain(held);
  });

  it.each([
    ['a held re-read', { [DATA]: answerAfter(30_000, EMPTY), [`${DATA}?per_page=19999`]: HOLD }],
    ['a held country index', { [DATA]: answerAfter(30_000, ROWS), '/v2/country': HOLD }],
  ])(
    'spends one deadline across chained reads: 30 s on the first, then %s',
    async (_label, routes) => {
      route(routes);
      const outcome = track(
        service.getData({ ...listed, dateRange: '2020:2021' }, createMockContext()),
      );

      await vi.advanceTimersByTimeAsync(49_999);
      expect(outcome.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(outcome.error).toMatchObject({ data: { reason: 'upstream_timeout' } });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('serves a first attempt that answers after 40 s, in one request', async () => {
    route({ [DATA]: answerAfter(40_000, ROWS), '/v2/country': INDEX });
    const outcome = track(
      service.getData({ ...listed, dateRange: '2020:2021' }, createMockContext()),
    );

    await vi.advanceTimersByTimeAsync(40_000);

    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({ total: 2, data: [{ date: '2021' }, { date: '2020' }] });
    expect(requestedPaths()).toEqual([DATA, '/v2/country']);
  });

  it('serves a source-scoped read whose time listing takes 20 s on every request, from one listing request', async () => {
    const TIME = '/v2/sources/81/time';
    route({
      ...DSSI_ROUTES,
      [TIME]: answerAfter(20_000, DSSI_ROUTES[TIME]),
      [`/v2/sources/81/country/BRA/series/${DEBT}`]: {
        page: 1,
        pages: 1,
        total: 2,
        source: {
          id: '81',
          name: 'DSSI',
          data: ['YR2021', 'YR2020'].map((time) => ({
            variable: [
              { concept: 'Time', id: time, value: time.slice(2) },
              { concept: 'Series', id: DEBT, value: 'External debt stocks' },
              { concept: 'Country', id: 'BRA', value: 'Brazil' },
            ],
            value: 1,
          })),
        },
      },
    });
    const outcome = track(
      service.getData(
        { ...listed, indicatorId: DEBT, dateRange: '2020:2021' },
        createMockContext(),
      ),
    );

    await vi.advanceTimersByTimeAsync(20_000);

    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({ total: 2, data: [{ date: '2021' }, { date: '2020' }] });
    expect(requestedPaths().filter((path) => path === TIME)).toHaveLength(1);
  });

  it.each([
    ['HTTP 500', () => new Response('error', { status: 500 })],
    [
      'the HTML "Request Error" page',
      () =>
        new Response('<html><body><h2>Request Error</h2></body></html>', {
          status: 400,
          headers: { 'content-type': 'text/html' },
        }),
    ],
  ])('retries %s inside the deadline and serves the retry', async (_label, failure) => {
    let calls = 0;
    route({
      [DATA]: async () => (++calls === 1 ? failure() : Response.json(ROWS)),
      '/v2/country': INDEX,
    });
    const outcome = track(
      service.getData({ ...listed, dateRange: '2020:2021' }, createMockContext()),
    );

    await vi.advanceTimersByTimeAsync(1_000);

    expect(outcome.value).toMatchObject({ total: 2 });
    expect(requestedPaths()).toEqual([DATA, DATA, '/v2/country']);
  });

  it('lets a shared load its waiting call abandoned at the deadline complete and cache', async () => {
    const gate = Promise.withResolvers<void>();
    route({
      '/v2/country': async () => {
        await gate.promise;
        return Response.json(INDEX);
      },
    });
    const first = track(service.lookupCountry('KE', createMockContext()));
    await vi.advanceTimersByTimeAsync(50_000);
    expect(first.error).toMatchObject({ data: { reason: 'upstream_timeout' } });

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    await expect(service.lookupCountry('KE', createMockContext())).resolves.toMatchObject({
      id: 'KEN',
    });
    expect(requestedPaths()).toEqual(['/v2/country']);
  });

  it('settles a read whose every answer is immediate without a timer left behind', async () => {
    route({ [DATA]: ROWS, '/v2/country': INDEX });
    await expect(
      service.getData({ ...listed, dateRange: '2020:2021' }, createMockContext()),
    ).resolves.toMatchObject({ total: 2 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('surfaces a caller abort during an attempt as cancellation, reaching the in-flight request', async () => {
    const caller = new AbortController();
    const reason = new Error('client went away');
    let inFlight: AbortSignal | undefined;
    route({
      [DATA]: (init: RequestInit | undefined) => {
        inFlight = init?.signal ?? undefined;
        const pending = HOLD(init);
        caller.abort(reason);
        return pending;
      },
    });
    const outcome = track(
      service.getData(
        { ...listed, dateRange: '2020:2021' },
        createMockContext({ signal: caller.signal }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(inFlight?.reason).toBe(reason);
    expect(outcome.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    await vi.advanceTimersByTimeAsync(50_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces a caller abort during a backoff as cancellation', async () => {
    const caller = new AbortController();
    const reason = new Error('client went away');
    route({ [DATA]: async () => new Response('error', { status: 503 }) });
    const outcome = track(
      service.getData(
        { ...listed, dateRange: '2020:2021' },
        createMockContext({ signal: caller.signal }),
      ),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(outcome.settled).toBe(false);
    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces a caller abort during a shared-load wait as cancellation, leaving the load running', async () => {
    const caller = new AbortController();
    const reason = new Error('client went away');
    let inFlight: AbortSignal | undefined;
    route({
      [DATA]: ROWS,
      '/v2/country': (init: RequestInit | undefined) => {
        inFlight = init?.signal ?? undefined;
        const pending = HOLD(init);
        caller.abort(reason);
        return pending;
      },
    });
    const outcome = track(
      service.getData(
        { ...listed, dateRange: '2020:2021' },
        createMockContext({ signal: caller.signal }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBe(reason);
    expect(inFlight?.aborted).toBe(false);
  });

  /** HTTP 200 headers delivered immediately, body stream never closes until signal aborts. */
  const STALLED_BODY = (init: RequestInit | undefined): Promise<Response> =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            const signal = init?.signal;
            if (signal?.aborted) {
              controller.error(signal.reason);
              return;
            }
            signal?.addEventListener('abort', () => controller.error(signal.reason), {
              once: true,
            });
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

  it('degrades cleanly when optional /v2/sources/{s}/country stalls its body after primary data (#111)', async () => {
    const hciPath = '/v2/country/USA%3BWLD%3BIND/indicator/HD.HCI.OVRL';
    route({
      [hciPath]: [
        { page: 1, pages: 5, per_page: 5, total: 22, sourceid: '63', lastupdated: '2020-09-21' },
        [rawDataPoint('IN', 'IND', 'India', '2020', 0.49)],
      ],
      '/v2/country': [
        { page: 1, pages: 1, per_page: 10_000, total: 2 },
        [rawCountry('IND', 'India'), rawCountry('USA', 'United States')],
      ],
      '/v2/sources/63/country': STALLED_BODY,
    });

    const outcome = track(
      service.getData(
        { indicatorId: 'HD.HCI.OVRL', countries: 'USA;WLD;IND', page: 1, perPage: 5 },
        createMockContext(),
      ),
    );

    await vi.advanceTimersByTimeAsync(4_999);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({
      total: 22,
      data: [{ countryIso3: 'IND', value: 0.49 }],
    });
    expect(outcome.value?.missingCountries).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rethrows genuine caller abort during stalled optional /v2/sources/{s}/country body (#111)', async () => {
    const hciPath = '/v2/country/USA%3BWLD%3BIND/indicator/HD.HCI.OVRL';
    const caller = new AbortController();
    const reason = new Error('client disconnected');
    route({
      [hciPath]: [
        { page: 1, pages: 5, per_page: 5, total: 22, sourceid: '63', lastupdated: '2020-09-21' },
        [rawDataPoint('IN', 'IND', 'India', '2020', 0.49)],
      ],
      '/v2/country': [
        { page: 1, pages: 1, per_page: 10_000, total: 2 },
        [rawCountry('IND', 'India'), rawCountry('USA', 'United States')],
      ],
      '/v2/sources/63/country': STALLED_BODY,
    });

    const outcome = track(
      service.getData(
        { indicatorId: 'HD.HCI.OVRL', countries: 'USA;WLD;IND', page: 1, perPage: 5 },
        createMockContext({ signal: caller.signal }),
      ),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome.settled).toBe(false);
    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('degrades cleanly when optional series metadata stalls its body (#117)', async () => {
    route({
      '/v2/indicator/SI.POV.GINI': [
        pagingObj(),
        [rawIndicatorFrom('SI.POV.GINI', 'Gini index', '2', 'World Development Indicators')],
      ],
      '/v2/sources/2/series/SI.POV.GINI/metadata': STALLED_BODY,
    });

    const outcome = track(service.getIndicator('SI.POV.GINI', createMockContext()));

    await vi.advanceTimersByTimeAsync(4_999);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({
      id: 'SI.POV.GINI',
      aggregationMethod: null,
      metadataNotice: expect.stringContaining('Series metadata could not be read'),
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rethrows genuine caller abort during stalled series metadata body (#117)', async () => {
    const caller = new AbortController();
    route({
      '/v2/indicator/SI.POV.GINI': [
        pagingObj(),
        [rawIndicatorFrom('SI.POV.GINI', 'Gini index', '2', 'World Development Indicators')],
      ],
      '/v2/sources/2/series/SI.POV.GINI/metadata': STALLED_BODY,
    });

    const outcome = track(
      service.getIndicator('SI.POV.GINI', createMockContext({ signal: caller.signal })),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome.settled).toBe(false);
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.settled).toBe(true);
    expect(outcome.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<[string, Reply]>([
    ['hanging', HOLD],
    ['stalled-body', STALLED_BODY],
  ])(
    'bounds optional singleton recovery probe (%s) under 10 s sub-timeout and degrades to overlapCheckUnavailable (#105)',
    async (_mode, probeReply) => {
      route({
        [`${DATA}?date=1900`]: EMPTY,
        [`${DATA}?date=1900Q1`]: probeReply,
      });

      const outcome = track(service.getData({ ...listed, dateRange: '1900' }, createMockContext()));

      await vi.advanceTimersByTimeAsync(9_999);
      expect(outcome.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(outcome.settled).toBe(true);
      expect(outcome.error).toBeUndefined();
      expect(outcome.value).toMatchObject({
        data: [],
        total: 0,
        overlapCheckUnavailable: true,
      });
      // Two confirmed empty reads for 1900 + one bounded probe for 1900Q1.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('caps optional singleton recovery probe to at most 1 retry on transient 503 (#105)', async () => {
    route({
      [`${DATA}?date=1900`]: EMPTY,
      [`${DATA}?date=1900Q1`]: async () => new Response('error', { status: 503 }),
    });

    const outcome = track(service.getData({ ...listed, dateRange: '1900' }, createMockContext()));

    await vi.advanceTimersByTimeAsync(1_000);

    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({
      data: [],
      total: 0,
      overlapCheckUnavailable: true,
    });
    // Two confirmed empty reads for 1900 + initial 1900Q1 attempt + 1 retry.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rethrows genuine caller abort during stalled singleton recovery probe (#105)', async () => {
    const caller = new AbortController();
    route({
      [`${DATA}?date=1900`]: EMPTY,
      [`${DATA}?date=1900Q1`]: STALLED_BODY,
    });

    const outcome = track(
      service.getData(
        { ...listed, dateRange: '1900' },
        createMockContext({ signal: caller.signal }),
      ),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome.settled).toBe(false);
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.settled).toBe(true);
    expect(outcome.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ─── Accessor guard ───────────────────────────────────────────────────────────

describe('getWorldBankApiService — not initialized guard', () => {
  it('throws when called before initWorldBankApiService', async () => {
    // Use isolated module to avoid contamination with the global _service
    vi.resetModules();
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    expect(() => getWorldBankApiService()).toThrow('not initialized');
  });
});
