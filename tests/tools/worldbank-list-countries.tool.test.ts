/**
 * @fileoverview Tests for worldbank_list_countries tool.
 * @module tests/tools/worldbank-list-countries.tool.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/worldbank/worldbank-service.js', () => ({
  getWorldBankApiService: vi.fn(),
  initWorldBankApiService: vi.fn(),
}));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({ defaultPerPage: 50, clampLimits: true }),
}));

const mockCountriesResult = {
  countries: [
    {
      id: 'US',
      iso2: 'US',
      name: 'United States',
      region: { id: 'NAC', name: 'North America' },
      incomeLevel: { id: 'HIC', name: 'High income' },
      lendingType: 'Not classified',
      capitalCity: 'Washington D.C.',
      longitude: '-77.032',
      latitude: '38.8895',
      isAggregate: false,
    },
    {
      id: 'EAS',
      iso2: 'Z4',
      name: 'East Asia & Pacific',
      region: { id: 'NA', name: 'Aggregates' },
      incomeLevel: { id: 'NA', name: 'Aggregates' },
      lendingType: '',
      capitalCity: '',
      longitude: '',
      latitude: '',
      isAggregate: true,
    },
  ],
  total: 2,
  page: 1,
  pages: 1,
};

/**
 * A listCountries stub resolving with `result`, echoing the requested page size
 * as the served one — the service's answer for any size up to its cap.
 */
function servesAsAsked(result: object) {
  return vi.fn().mockImplementation(async (opts: { perPage: number }) => ({
    perPage: opts.perPage,
    ...result,
  }));
}

/**
 * The text a CommonMark parse reads back from inline Markdown built only from
 * what `escapeMarkdownInline` emits: backslash escapes of ASCII punctuation,
 * backslash hard breaks, and decimal numeric references.
 */
function commonMarkText(markdown: string): string {
  return markdown.replace(
    /\\\n|\\([!-/:-@[-`{-~])|&#(\d+);/g,
    (_, punctuation: string | undefined, code: string | undefined) =>
      punctuation ?? (code === undefined ? '\n' : String.fromCodePoint(Number(code))),
  );
}

function textOf(result: Awaited<ReturnType<typeof runToolContract>>) {
  return result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
}

const NO_MATCH = { countries: [], total: 0, page: 1, pages: 1 };

describe('worldbankListCountries', () => {
  beforeEach(async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: servesAsAsked(mockCountriesResult),
    } as never);
  });

  it('returns countries list', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankListCountries.errors });
    const input = worldbankListCountries.input.parse({});
    const result = await worldbankListCountries.handler(input, ctx);
    expect(result.countries).toHaveLength(2);
    expect(result.countries[0]?.id).toBe('US');
  });

  it('returns source entities without invented global metadata on both surfaces', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const entity = { id: 'IND_Kerala_IN.KL_1495_IND016', name: 'Kerala', sourceId: '50' };
    const listCountries = servesAsAsked({ countries: [entity], total: 1, page: 1, pages: 1 });
    vi.mocked(getWorldBankApiService).mockReturnValue({ listCountries } as never);
    const result = await runToolContract(worldbankListCountries, { source_id: '50' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ countries: [entity] });
    expect(JSON.stringify(result.content)).toContain(entity.id);
    expect(JSON.stringify(result.content)).toContain('50');
    expect(listCountries.mock.calls[0]?.[0]).toMatchObject({
      sourceId: '50',
      includeAggregates: false,
    });
  });

  it.each(['source_not_found', 'source_not_queryable', 'unsupported_source_filter'] as const)(
    'renders source listing recovery for %s',
    async (reason) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      const { worldbankListCountries } = await import(
        '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
      );
      vi.mocked(getWorldBankApiService).mockReturnValue({
        listCountries: vi
          .fn()
          .mockRejectedValue(
            new McpError(
              reason === 'source_not_found'
                ? JsonRpcErrorCode.NotFound
                : JsonRpcErrorCode.ValidationError,
              'Selected source cannot serve this listing.',
              { reason, sourceId: '50' },
            ),
          ),
      } as never);
      const result = await runToolContract(worldbankListCountries, { source_id: '50' });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason, recovery: { hint: expect.any(String) } } },
      });
      expect(JSON.stringify(result.content)).toContain(reason);
      expect(JSON.stringify(result.content)).toContain(
        'Selected source cannot serve this listing.',
      );
    },
  );

  it('populates enrichment with totalCount and pagination', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankListCountries.errors });
    const input = worldbankListCountries.input.parse({});
    await worldbankListCountries.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(2);
    expect(enrichment.currentPage).toBe(1);
    expect(enrichment.totalPages).toBe(1);
  });

  it('skips empty string region/income filters from form clients', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const listCountriesMock = servesAsAsked(mockCountriesResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: listCountriesMock,
    } as never);

    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankListCountries.errors });
    const input = worldbankListCountries.input.parse({ region: '', income_level: '' });
    await worldbankListCountries.handler(input, ctx);
    // Verify no region/incomeLevel keys passed (empty string = absent)
    const callArgs = listCountriesMock.mock.calls[0]?.[0];
    expect(callArgs.region).toBeUndefined();
    expect(callArgs.incomeLevel).toBeUndefined();
  });

  it('formats all fields including region.id, incomeLevel.id, lendingType', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const blocks = worldbankListCountries.format!({ countries: mockCountriesResult.countries });
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('United States');
    expect(text).toContain('NAC');
    expect(text).toContain('North America');
    expect(text).toContain('HIC');
    expect(text).toContain('High income');
    expect(text).toContain('Not classified');
    expect(text).toContain('Washington D.C.');
    // Aggregate tag
    expect(text).toContain('[Aggregate]');
  });

  // ─── Error handling ───────────────────────────────────────────────────────

  it('throws invalid_filter with recovery.hint for bad region/income_level code', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: vi
        .fn()
        .mockRejectedValue(
          new McpError(
            JsonRpcErrorCode.NotFound,
            'Invalid region or income_level code. Use worldbank_list_countries without filters to browse valid codes.',
            { reason: 'invalid_filter', region: 'BADCODE' },
          ),
        ),
    } as never);

    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const result = await runToolContract(worldbankListCountries, { region: 'BADCODE' });
    expect((result.structuredContent as { error: { data: object } }).error.data).toMatchObject({
      reason: 'invalid_filter',
      recovery: { hint: expect.stringContaining('worldbank_list_countries') },
    });
  });

  it("forwards the service's data on an invalid_filter re-throw, keeping the tool's own fields", async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: vi.fn().mockRejectedValue(
        new McpError(JsonRpcErrorCode.NotFound, 'Invalid region or income_level code.', {
          reason: 'invalid_filter',
          region: 'service-side',
          detail: 'upstream detail',
          retryable: false,
        }),
      ),
    } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const result = await runToolContract(worldbankListCountries, { region: 'BADCODE' });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'invalid_filter',
          region: 'BADCODE',
          detail: 'upstream detail',
          retryable: false,
          recovery: { hint: expect.stringContaining('worldbank_list_countries') },
        },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text.trimEnd()).toMatch(/\(reason invalid_filter · not retryable\)$/);
  });

  it('reads limit as per_page', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const listCountriesMock = servesAsAsked(mockCountriesResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: listCountriesMock,
    } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const result = await runToolContract(worldbankListCountries, { limit: 5 } as never);

    expect(result.isError).toBeFalsy();
    expect(listCountriesMock.mock.calls[0]?.[0]).toMatchObject({ perPage: 5 });
  });

  // ─── Zod input validation ─────────────────────────────────────────────────

  it('rejects page below minimum (0)', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    expect(() => worldbankListCountries.input.parse({ page: 0 })).toThrow();
  });

  it('accepts above-maximum requests for handler normalization', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    expect(() => worldbankListCountries.input.parse({ per_page: 301 })).not.toThrow();
  });

  it('describes maximum normalization at 300', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    expect(worldbankListCountries.input.safeParse({ per_page: 300 }).success).toBe(true);
    const perPage = (worldbankListCountries.input.shape.per_page as { description?: string })
      .description;
    // The cap, that a larger size is served at it rather than rejected, and the notice.
    expect(perPage).toMatch(/above 300 are served at that maximum, with a notice/);
    // The requested and served sizes are echoed in appliedFilters, described there.
    const echo = worldbankListCountries.enrichment?.appliedFilters.shape;
    expect(echo?.perPage.description).toMatch(/Page size served/);
    expect(echo?.requestedPerPage.description).toMatch(/present only when perPage was reduced/);
  });

  it('accepts include_aggregates=true', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    expect(() => worldbankListCountries.input.parse({ include_aggregates: true })).not.toThrow();
  });

  // ─── Handler: include_aggregates flag ────────────────────────────────────

  it('passes include_aggregates=true to service', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const listCountriesMock = servesAsAsked(mockCountriesResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: listCountriesMock,
    } as never);

    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankListCountries.errors });
    const input = worldbankListCountries.input.parse({ include_aggregates: true });
    await worldbankListCountries.handler(input, ctx);
    const callArgs = listCountriesMock.mock.calls[0]?.[0];
    expect(callArgs.includeAggregates).toBe(true);
  });

  it('passes include_aggregates=false with the requested page to the service', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const listCountriesMock = servesAsAsked(mockCountriesResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: listCountriesMock,
    } as never);

    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankListCountries.errors });
    const input = worldbankListCountries.input.parse({ page: 4, per_page: 100 });
    await worldbankListCountries.handler(input, ctx);
    expect(listCountriesMock.mock.calls[0]?.[0]).toMatchObject({
      includeAggregates: false,
      page: 4,
      perPage: 100,
    });
  });

  it('surfaces an entity past the 300th with a matching totalCount', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const deepCountry = {
      id: 'ZWE',
      iso2: 'ZW',
      name: 'Zimbabwe',
      region: { id: 'SSF', name: 'Sub-Saharan Africa' },
      incomeLevel: { id: 'LMC', name: 'Lower middle income' },
      lendingType: 'IDA',
      capitalCity: 'Harare',
      longitude: '31.0672',
      latitude: '-17.8312',
      isAggregate: false,
    };
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: servesAsAsked({ countries: [deepCountry], total: 320, page: 7, pages: 7 }),
    } as never);

    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankListCountries.errors });
    const input = worldbankListCountries.input.parse({ page: 7, per_page: 50 });
    const result = await worldbankListCountries.handler(input, ctx);
    expect(result.countries.map((c) => c.id)).toEqual(['ZWE']);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(320);
    expect(enrichment.totalPages).toBe(7);
  });

  // ─── Format edge cases ────────────────────────────────────────────────────

  it('format renders a neutral line for an empty page, leaving the cause to the notice', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const blocks = worldbankListCountries.format!({ countries: [] });
    const text = (blocks[0] as { text: string }).text;
    // format() sees only the page, so it cannot tell "nothing matched" from "past the end".
    expect(text).toBe('No countries returned.');
  });

  it('flags a page past the end on both surfaces without claiming nothing matched', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: servesAsAsked({ countries: [], total: 6, page: 2, pages: 1 }),
    } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const result = await runToolContract(worldbankListCountries, {
      region: 'SAS',
      page: 2,
      per_page: 10,
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      countries: [],
      totalCount: 6,
      currentPage: 2,
      totalPages: 1,
    });
    expect(structured.notice).toBe(
      'Page 2 is past the end of the results — 6 countries span 1 page at per_page=10. Keep the same filters and request page 1.',
    );
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('Page 2 is past the end of the results');
    expect(text).not.toContain('No countries matched');
  });

  it('says which filters matched nothing when the total is zero', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: servesAsAsked({ countries: [], total: 0, page: 1, pages: 1 }),
    } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankListCountries.errors });
    await worldbankListCountries.handler(
      worldbankListCountries.input.parse({ region: 'NAC', income_level: 'LIC' }),
      ctx,
    );
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toMatch(/No countries matched region=NAC, income_level=LIC/);
    expect(notice).not.toMatch(/past the end/);
  });

  // ─── lending_type ─────────────────────────────────────────────────────────

  it('passes lending_type to the service beside the other filters, and omits it when absent', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const listCountriesMock = servesAsAsked(mockCountriesResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: listCountriesMock,
    } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );

    await runToolContract(worldbankListCountries, { lending_type: 'IDX', region: 'SSF' });
    expect(listCountriesMock.mock.calls[0]?.[0]).toMatchObject({
      lendingType: 'IDX',
      region: 'SSF',
    });

    await runToolContract(worldbankListCountries, { lending_type: '' });
    await runToolContract(worldbankListCountries, {});
    expect(listCountriesMock.mock.calls[1]?.[0]).not.toHaveProperty('lendingType');
    expect(listCountriesMock.mock.calls[2]?.[0]).not.toHaveProperty('lendingType');
  });

  it('accepts exactly the four lending type codes', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    for (const code of ['IBD', 'IDB', 'IDX', 'LNX']) {
      expect(worldbankListCountries.input.safeParse({ lending_type: code }).success).toBe(true);
    }
    for (const code of ['IDA', 'IBRD', 'idx', 'Blend']) {
      expect(worldbankListCountries.input.safeParse({ lending_type: code }).success).toBe(false);
    }
  });

  it('names every filter in force when nothing matched, on both surfaces', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: servesAsAsked({ countries: [], total: 0, page: 1, pages: 1 }),
    } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );

    const pair = await runToolContract(worldbankListCountries, {
      region: 'NAC',
      lending_type: 'IDX',
    });
    const pairNotice = (pair.structuredContent as { notice: string }).notice;
    expect(pairNotice).toMatch(/No countries matched region=NAC, lending_type=IDX/);
    expect(pairNotice).toMatch(/combine by AND/);
    expect(pairNotice).not.toMatch(/The two filters/);
    expect(pair.content.map((block) => ('text' in block ? block.text : '')).join('\n')).toContain(
      'lending_type=IDX',
    );

    const three = createMockContext({ errors: worldbankListCountries.errors });
    await worldbankListCountries.handler(
      worldbankListCountries.input.parse({
        region: 'NAC',
        income_level: 'LIC',
        lending_type: 'IDX',
      }),
      three,
    );
    expect(getEnrichment(three).notice).toMatch(/region=NAC, income_level=LIC, lending_type=IDX/);
  });

  // ─── filter ───────────────────────────────────────────────────────────────

  it('passes the trimmed filter to the service and echoes it on both surfaces', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const listCountries = servesAsAsked(mockCountriesResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({ listCountries } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );

    const result = await runToolContract(worldbankListCountries, {
      source_id: '50',
      filter: '  Nairobi Kenya ',
    });
    expect(listCountries.mock.calls[0]?.[0]).toMatchObject({
      sourceId: '50',
      filter: 'Nairobi Kenya',
    });
    expect((result.structuredContent as { appliedFilters: object }).appliedFilters).toEqual({
      sourceId: '50',
      includeAggregates: false,
      filter: 'Nairobi Kenya',
      page: 1,
      perPage: 50,
    });
    expect(textOf(result)).toContain(
      '**Applied Filters:** source_id=50, filter="Nairobi Kenya", include_aggregates=false, page=1, per_page=50',
    );
  });

  const wordless = ['', '   ', '\n\t', '.', ' -- ', '—'];
  it.each(wordless)('reads a filter with no letter or digit, %j, as absent', async (filter) => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const listCountries = servesAsAsked(mockCountriesResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({ listCountries } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );

    const result = await runToolContract(worldbankListCountries, { filter });
    expect(listCountries.mock.calls[0]?.[0]).not.toHaveProperty('filter');
    expect(
      (result.structuredContent as { appliedFilters: object }).appliedFilters,
    ).not.toHaveProperty('filter');
    expect(textOf(result)).not.toContain('filter=');
  });

  it.each([
    [
      'the global listing, with the aggregates it excluded',
      { filter: 'Sub-Saharan' },
      'No countries matched filter="Sub-Saharan". Every filter word must appear in an entry\'s id or name. Aggregates are excluded under include_aggregates=false; set include_aggregates=true to match their names and codes too.',
    ],
    [
      'the global listing with aggregates included',
      { filter: 'Atlantis', include_aggregates: true },
      'No countries matched filter="Atlantis". Every filter word must appear in an entry\'s id or name.',
    ],
    [
      'the classification filters beside it, which no aggregate passes',
      { filter: 'Congo', region: 'EAS' },
      'No countries matched region=EAS, filter="Congo". The filters combine by AND, so no country matches all of them at once — drop one of them to widen the list. Every filter word must appear in an entry\'s id or name.',
    ],
    [
      'the source it searched',
      { source_id: '50', filter: 'Kenya provinces' },
      'No entities in source 50 matched filter="Kenya provinces". Every filter word must appear in an entry\'s id or name.',
    ],
  ])('names %s when the filter matches nothing', async (_case, args, notice) => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: servesAsAsked(NO_MATCH),
    } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );

    const result = await runToolContract(worldbankListCountries, args);
    expect((result.structuredContent as { notice: string }).notice).toBe(notice);
    expect(textOf(result)).toContain(`**Notice:** ${escapeMarkdownInline(notice)}`);
  });

  it('renders a filter that reads as Markdown as its own text on both surfaces', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: servesAsAsked(NO_MATCH),
    } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const filter = '*Kenya* [x](https://e.test) <b>_a_ `c`\n# h | ~d~';

    const result = await runToolContract(worldbankListCountries, { source_id: '50', filter });
    const structured = result.structuredContent as {
      notice: string;
      appliedFilters: { filter: string };
    };
    expect(structured.appliedFilters.filter).toBe(filter);
    expect(structured.notice).toContain(`matched filter="${filter}".`);

    const text = textOf(result);
    const notice = escapeMarkdownInline(structured.notice);
    const echo = `filter="${escapeMarkdownInline(filter)}"`;
    expect(text).toContain(`**Notice:** ${notice}`);
    expect(text).toContain(`, ${echo}, include_aggregates=false`);
    expect(commonMarkText(notice)).toBe(structured.notice);
    expect(commonMarkText(echo)).toBe(`filter="${filter}"`);
    // Nothing of the filter survives as live syntax.
    expect(text).not.toMatch(/(?<!\\)\[x\]\(/);
    expect(text).not.toMatch(/(?<!\\)<b>/);
    expect(text).not.toMatch(/^# h/m);
  });

  it('joins the zero-match and page-size notices into one', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      listCountries: vi.fn().mockResolvedValue({ ...NO_MATCH, perPage: 300 }),
    } as never);
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );

    const result = await runToolContract(worldbankListCountries, {
      filter: 'Atlantis',
      include_aggregates: true,
      per_page: 400,
    });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toMatch(/^No countries matched filter="Atlantis"\. /);
    expect(notice).toContain('per_page=400 was reduced to 300');
  });

  it('describes filter on both listings', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const shape = worldbankListCountries.input.shape as Record<string, { description?: string }>;
    expect(shape.filter?.description).toMatch(/every word/);
    expect(shape.filter?.description).toMatch(/Vietnam/);
    expect(shape.filter?.description).toMatch(/South Korea/);
    expect(shape.filter?.description).toMatch(/include_aggregates=true/);
    expect(shape.source_id?.description).toMatch(/filter applies/);
    expect(worldbankListCountries.description).toMatch(/source_id=50 with filter="Kenya"/);
  });

  it('describes the current MEA name and the membership region codes', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const shape = worldbankListCountries.input.shape as Record<string, { description?: string }>;
    expect(shape.region?.description).toMatch(
      /MEA \(Middle East, North Africa, Afghanistan & Pakistan\)/,
    );
    expect(shape.region?.description).toMatch(/AFE/);
    expect(shape.region?.description).toMatch(/AFW/);
    expect(shape.lending_type?.description).toMatch(/IDX/);
  });

  it('raises no notice on a page with countries', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankListCountries.errors });
    await worldbankListCountries.handler(worldbankListCountries.input.parse({}), ctx);
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('format omits capital line when capitalCity is empty', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const noCapital = mockCountriesResult.countries.filter((c) => !c.capitalCity);
    const blocks = worldbankListCountries.format!({ countries: noCapital });
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toContain('Capital:');
  });

  // ─── Security ─────────────────────────────────────────────────────────────

  it('format output never leaks env variable names or API keys', async () => {
    const { worldbankListCountries } = await import(
      '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js'
    );
    const blocks = worldbankListCountries.format!({ countries: mockCountriesResult.countries });
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toMatch(/WORLDBANK_API/);
    expect(text).not.toMatch(/process\.env/);
    expect(text).not.toMatch(/Authorization/i);
  });
});
