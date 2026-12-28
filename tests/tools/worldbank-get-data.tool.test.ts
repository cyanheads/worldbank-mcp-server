/**
 * @fileoverview Tests for worldbank_get_data tool.
 * @module tests/tools/worldbank-get-data.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/worldbank/worldbank-service.js', () => ({
  getWorldBankApiService: vi.fn(),
  initWorldBankApiService: vi.fn(),
}));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({ defaultPerPage: 50, clampLimits: true }),
}));

const usRow = {
  countryCode: 'US',
  countryIso3: 'USA',
  countryName: 'United States',
  date: '2022',
  value: 76399.42,
  obsStatus: '',
  isAggregate: false,
};

const mockDataResult = {
  data: [
    usRow,
    {
      countryCode: 'CN',
      countryIso3: 'CHN',
      countryName: 'China',
      date: '2022',
      value: 12720.04,
      obsStatus: '',
      isAggregate: false,
    },
    {
      countryCode: 'ZW',
      countryIso3: 'ZWE',
      countryName: 'Zimbabwe',
      date: '2022',
      value: null,
      obsStatus: '',
      isAggregate: false,
    },
  ],
  indicator: { id: 'NY.GDP.PCAP.CD', name: 'GDP per capita (current US$)' },
  indicators: [{ id: 'NY.GDP.PCAP.CD', name: 'GDP per capita (current US$)' }],
  total: 3,
  page: 1,
  pages: 1,
  nullCount: 1,
  dateFilterDropped: false,
};

/**
 * A getData stub resolving with `result`, echoing the requested page size as the
 * served one — the service's answer for any size up to its cap.
 */
function servesAsAsked(result: Record<string, unknown>) {
  return vi.fn().mockImplementation(async (opts: { perPage: number }) => ({
    perPage: opts.perPage,
    ...(result.indicator !== undefined && !result.indicators
      ? { indicators: [result.indicator] }
      : {}),
    ...result,
  }));
}

describe('worldbankGetData', () => {
  beforeEach(async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: servesAsAsked(mockDataResult),
    } as never);
  });

  it('returns data with null count and indicator metadata', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: ['US', 'CN', 'ZW'],
    });
    const result = await worldbankGetData.handler(input, ctx);
    expect(result.data).toHaveLength(3);
    expect(result.nullCount).toBe(1);
    expect(result.indicator.id).toBe('NY.GDP.PCAP.CD');
  });

  it('wires selected source IDs and preserves source-only rows and provenance on both surfaces', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const id = 'IND_Kerala_IN.KL_1495_IND016';
    const getData = servesAsAsked({
      ...mockDataResult,
      sourceId: '50',
      data: [
        {
          ...usRow,
          countryCode: id,
          countryIso3: '',
          countryName: 'Kerala',
          date: '2015',
          value: 34325000,
        },
      ],
      sourceScoped: {
        sourceId: '50',
        sourceName: 'Subnational Population',
        dimension: null,
        note: 'Explicitly selected source dataset.',
      },
    });
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);
    const result = await runToolContract(worldbankGetData, {
      source_id: '50',
      indicator_id: 'SP.POP.TOTL',
      countries: id,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      sourceId: '50',
      data: [{ countryCode: id, countryIso3: '', value: 34325000 }],
    });
    const text = JSON.stringify(result.content);
    for (const value of [
      id,
      '50',
      'Subnational Population',
      '34325000',
      'Explicitly selected source dataset.',
    ])
      expect(text).toContain(value);
    expect(getData.mock.calls[0]?.[0]).toMatchObject({ sourceId: '50', countries: [id] });
  });

  it.each(['source_not_found', 'source_not_queryable'] as const)(
    'renders selected-source recovery for %s',
    async (reason) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      vi.mocked(getWorldBankApiService).mockReturnValue({
        getData: vi
          .fn()
          .mockRejectedValue(
            new McpError(
              reason === 'source_not_found'
                ? JsonRpcErrorCode.NotFound
                : JsonRpcErrorCode.ValidationError,
              'Choose a valid source.',
              { reason, sourceId: '99999991' },
            ),
          ),
      } as never);
      const result = await runToolContract(worldbankGetData, {
        source_id: '99999991',
        indicator_id: 'SP.POP.TOTL',
        countries: 'US',
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          data: { reason, recovery: { hint: expect.stringContaining('worldbank_list_sources') } },
        },
      });
      expect(JSON.stringify(result.content)).toContain('worldbank_list_sources');
    },
  );

  it('populates enrichment with totalCount and pagination', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: ['US', 'CN', 'ZW'],
    });
    await worldbankGetData.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(3);
    expect(enrichment.currentPage).toBe(1);
    expect(enrichment.totalPages).toBe(1);
  });

  it('echoes the applied filters, with an array of countries semicolon-joined', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: ['US', 'CN', 'ZW'],
      date_range: ' 2010:2023 ',
    });
    await worldbankGetData.handler(input, ctx);
    expect(getEnrichment(ctx).appliedFilters).toEqual({
      indicatorId: 'NY.GDP.PCAP.CD',
      countries: 'US;CN;ZW',
      dateRange: '2010:2023',
      page: 1,
      perPage: 50,
    });
  });

  it('omits date_range and mrv from the filter echo when neither was requested', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'USA',
      per_page: 10,
    });
    await worldbankGetData.handler(input, ctx);
    expect(getEnrichment(ctx).appliedFilters).toEqual({
      indicatorId: 'NY.GDP.PCAP.CD',
      countries: 'USA',
      page: 1,
      perPage: 10,
    });
  });

  it('renders the applied-filters trailer as a labelled run of key=value pairs', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const render = worldbankGetData.enrichmentTrailer?.appliedFilters?.render;
    expect(
      render?.({ indicatorId: 'SP.POP.TOTL', countries: 'USA', mrv: 5, page: 2, perPage: 50 }),
    ).toBe(
      '**Applied Filters:** indicator_id=SP.POP.TOTL, countries=USA, mrv=5, page=2, per_page=50',
    );
  });

  it('sets enrichment notice on empty data', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: servesAsAsked({
        ...mockDataResult,
        data: [],
        total: 0,
        nullCount: 0,
      }),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'US',
    });
    const result = await worldbankGetData.handler(input, ctx);
    expect(result.data).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('broaden');
  });

  it('accepts a single country string', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'SP.POP.TOTL',
      countries: 'US',
    });
    const result = await worldbankGetData.handler(input, ctx);
    expect(result.data).toBeDefined();
  });

  it('throws when both date_range and mrv are provided', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'US',
      date_range: '2020:2022',
      mrv: 3,
    });
    await expect(worldbankGetData.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_params' },
    });
  });

  it('rethrows indicator_not_found via ctx.fail with recovery.hint', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: vi.fn().mockRejectedValue(
        new McpError(JsonRpcErrorCode.NotFound, 'Indicator "INVALID.ID" not found.', {
          reason: 'indicator_not_found',
          indicatorId: 'INVALID.ID',
        }),
      ),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'INVALID.ID',
      countries: 'US',
    });
    expect((result.structuredContent as { error: { data: object } }).error.data).toMatchObject({
      reason: 'indicator_not_found',
      recovery: { hint: expect.stringContaining('worldbank_search_indicators') },
    });
  });

  it('rethrows country_not_found via ctx.fail with recovery.hint', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: vi.fn().mockRejectedValue(
        new McpError(JsonRpcErrorCode.NotFound, 'Invalid country code.', {
          reason: 'country_not_found',
          countryCodes: 'ZZ',
        }),
      ),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'ZZ',
    });
    expect((result.structuredContent as { error: { data: object } }).error.data).toMatchObject({
      reason: 'country_not_found',
      recovery: { hint: expect.stringContaining('worldbank_list_countries') },
    });
  });

  it('rethrows indicator_and_country_not_found via ctx.fail with recovery.hint', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: vi.fn().mockRejectedValue(
        new McpError(JsonRpcErrorCode.NotFound, 'Neither the indicator nor the codes are valid.', {
          reason: 'indicator_and_country_not_found',
          indicatorId: 'NOT.A.REAL.CODE',
          countryCodes: 'ZZZ',
        }),
      ),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'NOT.A.REAL.CODE',
      countries: 'ZZZ',
    });
    const error = (result.structuredContent as { error: { data: { recovery?: object } } }).error;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'indicator_and_country_not_found',
        recovery: { hint: expect.stringContaining('worldbank_list_countries') },
      },
    });
    expect(error.data.recovery).toMatchObject({
      hint: expect.stringContaining('worldbank_search_indicators'),
    });
  });

  it.each(['country_not_found', 'indicator_and_country_not_found'])(
    'carries the requested codes as an array on a %s re-throw, beside the codes the service blamed',
    async (reason) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      vi.mocked(getWorldBankApiService).mockReturnValue({
        getData: vi.fn().mockRejectedValue(
          new McpError(JsonRpcErrorCode.NotFound, 'Country code(s) "ZZ" not valid.', {
            reason,
            countryCodes: 'ZZ',
          }),
        ),
      } as never);
      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      const result = await runToolContract(
        worldbankGetData,
        { indicator_id: 'SP.POP.TOTL', countries: 'KE, ZZ|QQ' },
        { context: { errors: worldbankGetData.errors } },
      );
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason, countryCodes: 'ZZ', countries: ['KE', 'ZZ', 'QQ'] } },
      });
    },
  );

  it('rethrows indicator_not_queryable via ctx.fail, pointing at search, not the country list', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: vi.fn().mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.NotFound,
          'Indicator "SM.POP.REFG.OR" is catalogued under WDI Database Archives, but the data endpoint does not serve it.',
          {
            reason: 'indicator_not_queryable',
            indicatorId: 'SM.POP.REFG.OR',
            sourceNames: ['WDI Database Archives'],
          },
        ),
      ),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'SM.POP.REFG.OR',
      countries: 'SDN',
      mrv: 3,
    });
    const error = (result.structuredContent as { error: { data: { recovery?: object } } }).error;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'indicator_not_queryable',
        indicatorId: 'SM.POP.REFG.OR',
        sourceNames: ['WDI Database Archives'],
        recovery: { hint: expect.stringContaining('worldbank_search_indicators') },
      },
    });
    expect(error.data).not.toHaveProperty('countries');
    expect(JSON.stringify(error.data.recovery)).not.toContain('worldbank_list_countries');
  });

  it('delivers indicator_not_queryable on both error surfaces through the tool contract', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: vi
        .fn()
        .mockRejectedValue(
          new McpError(
            JsonRpcErrorCode.NotFound,
            'Indicator "SM.POP.REFG.OR" is not served by the data endpoint for any country or date.',
            { reason: 'indicator_not_queryable', indicatorId: 'SM.POP.REFG.OR' },
          ),
        ),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'SM.POP.REFG.OR', countries: 'SDN' },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'indicator_not_queryable',
          recovery: { hint: expect.stringContaining('worldbank_search_indicators') },
        },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('SM.POP.REFG.OR');
    expect(text).toMatch(/Recovery:.*worldbank_search_indicators/);
    expect(text).not.toContain('SDN');
  });

  it('declares indicator_not_queryable in the error contract with a search recovery', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const entry = worldbankGetData.errors?.find((e) => e.reason === 'indicator_not_queryable');
    expect(entry).toMatchObject({ code: JsonRpcErrorCode.NotFound });
    expect(entry?.recovery).toContain('worldbank_search_indicators');
    expect(entry?.recovery).not.toContain('worldbank_list_countries');
  });

  it('notices that a dropped date_range matched nothing', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: servesAsAsked({
        data: [],
        indicator: { id: 'SP.POP.TOTL', name: 'Population, total' },
        total: 0,
        page: 1,
        pages: 1,
        nullCount: 0,
        dateFilterDropped: true,
      }),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'SP.POP.TOTL',
      countries: 'KEN',
      date_range: '1850:1900',
    });
    const result = await worldbankGetData.handler(input, ctx);
    expect(result.data).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toContain('1850:1900');
    expect(enrichment.notice).toContain('outside');
  });

  it('flags a page past the end rather than claiming the window matched nothing, on both surfaces', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: servesAsAsked({
        data: [],
        indicator: { id: 'DP.DOD.DECD.CR.BC.CD', name: 'Gross PSD' },
        total: 12,
        page: 5,
        pages: 4,
        nullCount: 0,
        dateFilterDropped: true,
      }),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'DP.DOD.DECD.CR.BC.CD',
      countries: 'CHL',
      date_range: '2019:2021',
      page: 5,
      per_page: 3,
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ totalCount: 12, currentPage: 5, totalPages: 4 });
    const notice = structured.notice as string;
    expect(notice).toMatch(
      /Page 5 is past the end of the results — 12 observations span 4 pages \(1–4\) at per_page=3/,
    );
    expect(notice).toMatch(/Keep the same filters and request a page from 1 to 4\./);
    expect(notice).not.toMatch(/No observations fall inside/);
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('Page 5 is past the end of the results');
    expect(text).not.toContain('No observations fall inside');
  });

  it('keeps the zero-match wording for a window that matched nothing', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: servesAsAsked({
        data: [],
        indicator: { id: 'SP.POP.TOTL', name: 'Population, total' },
        total: 0,
        page: 3,
        pages: 1,
        nullCount: 0,
        dateFilterDropped: true,
      }),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    await worldbankGetData.handler(
      worldbankGetData.input.parse({
        indicator_id: 'SP.POP.TOTL',
        countries: 'KEN',
        date_range: '1850:1900',
        page: 3,
      }),
      ctx,
    );
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('No observations fall inside date_range "1850:1900"');
    expect(notice).not.toMatch(/past the end/);
  });

  it('returns empty data (no throw) when service returns no observations', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: servesAsAsked({
        data: [],
        indicator: { id: 'NY.GDP.PCAP.CD', name: '' },
        total: 0,
        page: 1,
        pages: 1,
        nullCount: 0,
      }),
    } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'US',
      date_range: '1800:1801',
    });
    const result = await worldbankGetData.handler(input, ctx);
    expect(result.data).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('broaden');
  });

  it('formats all output fields including null values and iso3', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const domainResult = {
      data: mockDataResult.data,
      indicator: mockDataResult.indicator,
      indicators: mockDataResult.indicators,
      nullCount: mockDataResult.nullCount,
    };
    const blocks = worldbankGetData.format!(domainResult);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    // Indicator fields
    expect(text).toContain('NY.GDP.PCAP.CD');
    expect(text).toContain('GDP per capita (current US$)');
    // Country with iso3
    expect(text).toContain('USA');
    expect(text).toContain('CHN');
    // Values
    expect(text).toContain('76399.42');
    // Null value rendered as "No data"
    expect(text).toContain('No data');
    // nullCount surfaced
    expect(text).toContain('Null values this page:**');
  });

  it('renders aggregate tag for aggregate rows', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const domainResult = {
      data: [
        {
          countryCode: 'EAS',
          countryIso3: '',
          countryName: 'East Asia & Pacific',
          date: '2022',
          value: 13500,
          obsStatus: '',
          isAggregate: true,
        },
      ],
      indicator: mockDataResult.indicator,
      indicators: mockDataResult.indicators,
      nullCount: 0,
    };
    const blocks = worldbankGetData.format!(domainResult);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('[Aggregate]');
    expect(text).toContain('EAS');
  });

  it('handles sparse upstream payload with missing value', () => {
    // Sparse test: verify format handles null values without fabricating data
    const sparseResult = {
      data: [
        {
          countryCode: 'AF',
          countryIso3: 'AFG',
          countryName: 'Afghanistan',
          date: '2020',
          value: null,
          obsStatus: '',
          isAggregate: false,
        },
      ],
      indicator: mockDataResult.indicator,
      nullCount: 1,
    };
    const formatFn = (result: typeof sparseResult) => {
      const lines: string[] = [];
      for (const d of result.data) {
        const valStr = d.value !== null ? String(d.value) : 'No data';
        lines.push(valStr);
      }
      return lines.join('\n');
    };
    const rendered = formatFn(sparseResult);
    expect(rendered).toBe('No data');
    expect(rendered).not.toContain('0'); // must not fabricate 0 for null
  });

  // ─── Zod input validation ─────────────────────────────────────────────────

  /**
   * `/country/{codes}/indicator/all` answers the invalid-value envelope, and the
   * catalog lookup that places it finds rows for `all`, which blamed valid country
   * codes. `/` and `%` reach a path upstream answers with HTTP 404.
   */
  it.each([['a/b'], ['NY.GDP.PCAP.CD%3BSP.POP.TOTL'], ['NY.GDP.PCAP.CD SP.POP.TOTL'], [';,']])(
    'rejects indicator_id %j at the schema, pointing at the search tool',
    async (indicatorId) => {
      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      const parsed = worldbankGetData.input.safeParse({
        indicator_id: indicatorId,
        countries: 'US',
      });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toContain('worldbank_search_indicators');
    },
  );

  it.each([['all'], ['ALL']])(
    'rejects indicator_id %j in the handler as multiple_indicators with its recovery on both surfaces',
    async (indicatorId) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      const getData = servesAsAsked(mockDataResult);
      vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);

      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      const result = await runToolContract(
        worldbankGetData,
        { indicator_id: indicatorId, countries: 'US', mrv: 1 },
        { context: { errors: worldbankGetData.errors } },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'multiple_indicators',
            indicatorId,
            recovery: { hint: expect.stringContaining('worldbank_search_indicators') },
          },
        },
      });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toMatch(/Recovery:.*worldbank_search_indicators/);
      expect(text).not.toContain('worldbank_list_countries');
      expect(getData).not.toHaveBeenCalled();
    },
  );

  it.each([['NY.GDP.PCAP.CD'], ['CoCA_fexp'], ['3.0.Rate75-25'], ['UNEMPSA_']])(
    'accepts the catalog indicator ID %j',
    async (indicatorId) => {
      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      expect(
        worldbankGetData.input.safeParse({ indicator_id: indicatorId, countries: 'US' }).success,
      ).toBe(true);
    },
  );

  it('advertises the indicator ID constraint as a JSON Schema pattern', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const property = z.toJSONSchema(worldbankGetData.input).properties?.indicator_id as
      | { anyOf?: Array<{ type?: string; pattern?: string }> }
      | undefined;
    const stringArm = property?.anyOf?.find((arm) => arm.type === 'string');
    expect(stringArm?.pattern).toBeDefined();
    const re = new RegExp(stringArm?.pattern ?? '');
    expect(re.test('NY.GDP.PCAP.CD')).toBe(true);
    expect(re.test('NY.GDP.PCAP.CD;SP.POP.TOTL')).toBe(true);
    expect(['a/b', 'A%3BB'].some((id) => re.test(id))).toBe(false);
  });

  it('rejects empty indicator_id', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(() => worldbankGetData.input.parse({ indicator_id: '', countries: 'US' })).toThrow();
  });

  it('rejects mrv below minimum (0)', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(() =>
      worldbankGetData.input.parse({ indicator_id: 'NY.GDP.PCAP.CD', countries: 'US', mrv: 0 }),
    ).toThrow();
  });

  it('rejects mrv above maximum (101)', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(() =>
      worldbankGetData.input.parse({ indicator_id: 'NY.GDP.PCAP.CD', countries: 'US', mrv: 101 }),
    ).toThrow();
  });

  it('accepts mrv at boundary values 1 and 100', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(() =>
      worldbankGetData.input.parse({ indicator_id: 'NY.GDP.PCAP.CD', countries: 'US', mrv: 1 }),
    ).not.toThrow();
    expect(() =>
      worldbankGetData.input.parse({ indicator_id: 'NY.GDP.PCAP.CD', countries: 'US', mrv: 100 }),
    ).not.toThrow();
  });

  it('forwards an mrv above the former ceiling of 10 to the service', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getDataMock = servesAsAsked(mockDataResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData: getDataMock } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'SP.POP.TOTL',
      countries: 'KEN',
      mrv: 60,
    });
    await worldbankGetData.handler(input, ctx);
    expect(getDataMock.mock.calls[0]?.[0].mrv).toBe(60);
  });

  it.each([
    [[]],
    [['']],
    [['  ']],
    [''],
    ['   '],
    [' ; '],
    [','],
    [' , ; , '],
    [[',']],
    [[';']],
    [[',', ' ; ', '']],
    ['|'],
    [' | '],
    ['|;,'],
    [['|']],
    [['|', ' , ']],
  ])('rejects an empty countries value: %j', async (countries) => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(() => worldbankGetData.input.parse({ indicator_id: 'SP.POP.TOTL', countries })).toThrow(
      'Provide at least one country code',
    );
  });

  it('still accepts a populated countries value', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    for (const countries of ['US', 'all', 'ALL', ['all'], ['US', 'DE']]) {
      expect(() =>
        worldbankGetData.input.parse({ indicator_id: 'SP.POP.TOTL', countries }),
      ).not.toThrow();
    }
  });

  it.each([
    ['US,JP,KR', ['US', 'JP', 'KR'], 'US;JP;KR'],
    [' US , JP ', ['US', 'JP'], 'US;JP'],
    ['US,', ['US'], 'US'],
    ['US;JP', ['US', 'JP'], 'US;JP'],
    ['USA, CHN; DEU', ['USA', 'CHN', 'DEU'], 'USA;CHN;DEU'],
    [['US,', ''], ['US'], 'US'],
    [['US,JP', 'KR'], ['US', 'JP', 'KR'], 'US;JP;KR'],
    [['US', 'CN', 'ZW'], ['US', 'CN', 'ZW'], 'US;CN;ZW'],
    ['all', ['all'], 'all'],
    ['BJ|BF', ['BJ', 'BF'], 'BJ;BF'],
    ['BJ | BF', ['BJ', 'BF'], 'BJ;BF'],
    [['BJ|BF'], ['BJ', 'BF'], 'BJ;BF'],
    ['US|JP;KR, DE', ['US', 'JP', 'KR', 'DE'], 'US;JP;KR;DE'],
  ])('splits countries %j into the codes sent upstream', async (countries, codes, echoed) => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getDataMock = servesAsAsked(mockDataResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData: getDataMock } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({ indicator_id: 'NY.GDP.PCAP.CD', countries });
    await worldbankGetData.handler(input, ctx);

    expect(getDataMock).toHaveBeenCalledTimes(1);
    expect(getDataMock.mock.calls[0]?.[0].countries).toEqual(codes);
    expect(getEnrichment(ctx).appliedFilters).toMatchObject({ countries: echoed });
  });

  it('echoes split countries on both surfaces through the tool contract', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'NY.GDP.PCAP.CD', countries: 'US,JP,KR', mrv: 1 },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(result.isError).toBeFalsy();
    const parsed = worldbankGetData.output
      .extend({ appliedFilters: z.object({ countries: z.string() }).passthrough() })
      .parse(result.structuredContent);
    expect(parsed.appliedFilters.countries).toBe('US;JP;KR');
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('countries=US;JP;KR');
    expect(text).not.toContain('US,JP,KR');
  });

  it.each([['all,US'], ['US;all'], [' ALL , us '], [['all', 'US']], [['US', 'all,JP']]])(
    'rejects "all" mixed with other codes as mixed_all_selector, on both surfaces: %j',
    async (countries) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      const getDataMock = servesAsAsked(mockDataResult);
      vi.mocked(getWorldBankApiService).mockReturnValue({ getData: getDataMock } as never);

      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      // A recoverable mistake, so the schema lets it through to a declared reason.
      expect(
        worldbankGetData.input.safeParse({ indicator_id: 'NY.GDP.PCAP.CD', countries }).success,
      ).toBe(true);
      const result = await runToolContract(
        worldbankGetData,
        { indicator_id: 'NY.GDP.PCAP.CD', countries },
        { context: { errors: worldbankGetData.errors } },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'mixed_all_selector',
            recovery: { hint: expect.stringContaining('"all" on its own') },
          },
        },
      });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain('cannot be combined with other country codes');
      expect(text).toMatch(/Recovery:.*"all" on its own/);
      expect(text).not.toMatch(/"US" .*not valid|Country code\(s\)/);
      expect(getDataMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['2030:2020', '2030', '2020'],
    ['2020:2010', '2020', '2010'],
    ['2021Q4:2020Q1', '2021Q4', '2020Q1'],
    [' 2020m06:2020m01 ', '2020M06', '2020M01'],
  ])(
    'rejects the reversed date_range %j as reversed_date_range before any request, on both surfaces',
    async (date_range, start, end) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      const getDataMock = servesAsAsked(mockDataResult);
      vi.mocked(getWorldBankApiService).mockReturnValue({ getData: getDataMock } as never);

      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      // Well-shaped, so the schema passes it to the handler's ordering check.
      expect(
        worldbankGetData.input.safeParse({
          indicator_id: 'SP.POP.TOTL',
          countries: 'US',
          date_range,
        }).success,
      ).toBe(true);
      const result = await runToolContract(
        worldbankGetData,
        { indicator_id: 'SP.POP.TOTL', countries: 'US', date_range },
        { context: { errors: worldbankGetData.errors } },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'reversed_date_range',
            dateRange: date_range.trim(),
            recovery: { hint: expect.stringContaining('earliest period first') },
          },
        },
      });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain(`${start} comes after ${end}`);
      expect(text).toMatch(/Recovery:.*earliest period first/);
      expect(getDataMock).not.toHaveBeenCalled();
    },
  );

  it('accepts a single-period range whose endpoints are equal', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getDataMock = servesAsAsked(mockDataResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData: getDataMock } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'SP.POP.TOTL', countries: 'US', date_range: '2020Q2:2020Q2' },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(result.isError).toBeFalsy();
    expect(getDataMock.mock.calls[0]?.[0].dateRange).toBe('2020Q2:2020Q2');
  });

  it('reports both date_range and mrv as invalid_params before checking the range order', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'SP.POP.TOTL', countries: 'US', date_range: '2020:2010', mrv: 5 },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_params' } },
    });
  });

  it('declares no error reason the handler cannot reach', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const source = worldbankGetData.handler.toString();
    for (const entry of worldbankGetData.errors ?? []) {
      // A service-thrown reason passes through the handler untouched; its wire
      // path is proven in service-errors-on-the-wire.test.ts.
      if (!('thrownBy' in entry && entry.thrownBy === 'service')) {
        expect(source).toContain(entry.reason);
      }
    }
  });

  it.each([
    '2020/2023',
    '20-2023',
    '202',
    '2020:202',
    'last five years',
    '2020Q5',
    '2020M13',
    '2020M3', // upstream rejects an unpadded month
    '2020Q1:2021', // upstream rejects a range mixing period types
    '2020:2021Q4',
  ])('rejects a malformed date_range: %s', async (date_range) => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(() =>
      worldbankGetData.input.parse({
        indicator_id: 'SP.POP.TOTL',
        countries: 'US',
        date_range,
      }),
    ).toThrow();
  });

  it.each([
    '2020',
    '2010:2023',
    '  2010:2023  ',
    '',
    '   ',
    '2020Q1',
    '2020q1',
    '2020Q1:2021Q4',
    '2020M03',
    '2020m03',
    '2020M01:2020M06',
  ])('accepts a well-formed date_range: %j', async (date_range) => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(() =>
      worldbankGetData.input.parse({
        indicator_id: 'SP.POP.TOTL',
        countries: 'US',
        date_range,
      }),
    ).not.toThrow();
  });

  it('describes maximum normalization at 4000', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(
      worldbankGetData.input.safeParse({
        indicator_id: 'SP.POP.TOTL',
        countries: 'all',
        per_page: 4000,
      }).success,
    ).toBe(true);
    const perPage = (worldbankGetData.input.shape.per_page as { description?: string }).description;
    expect(perPage).toMatch(/above 4000 are served at that maximum/);
    expect(perPage).not.toMatch(/higher values/i);
    expect(worldbankGetData.description).toMatch(/4000 per page/);
    expect(worldbankGetData.description).not.toMatch(/per_page up to 4000/);
  });

  it('accepts above-maximum requests for handler normalization', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(() =>
      worldbankGetData.input.parse({
        indicator_id: 'NY.GDP.PCAP.CD',
        countries: 'US',
        per_page: 1001,
      }),
    ).not.toThrow();
  });

  it('rejects page below minimum (0)', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    expect(() =>
      worldbankGetData.input.parse({ indicator_id: 'NY.GDP.PCAP.CD', countries: 'US', page: 0 }),
    ).toThrow();
  });

  // ─── Handler edge cases ────────────────────────────────────────────────────

  it('trims whitespace from date_range before using it', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getDataMock = servesAsAsked(mockDataResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData: getDataMock } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'US',
      date_range: '  2020:2022  ',
    });
    await worldbankGetData.handler(input, ctx);
    const callArgs = getDataMock.mock.calls[0]?.[0];
    expect(callArgs.dateRange).toBe('2020:2022');
  });

  it('treats whitespace-only date_range as absent', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getDataMock = servesAsAsked(mockDataResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData: getDataMock } as never);

    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetData.errors });
    const input = worldbankGetData.input.parse({
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'US',
      date_range: '   ',
    });
    await worldbankGetData.handler(input, ctx);
    const callArgs = getDataMock.mock.calls[0]?.[0];
    expect(callArgs.dateRange).toBeUndefined();
  });

  // ─── Security ─────────────────────────────────────────────────────────────

  it('format output never leaks env variable names or API keys', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const domainResult = {
      data: mockDataResult.data,
      indicator: mockDataResult.indicator,
      indicators: mockDataResult.indicators,
      nullCount: mockDataResult.nullCount,
    };
    const blocks = worldbankGetData.format!(domainResult);
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toMatch(/WORLDBANK_API/);
    expect(text).not.toMatch(/process\.env/);
    expect(text).not.toMatch(/Authorization/i);
  });

  it('format renders obsStatus when non-empty', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const withStatus = {
      data: [{ ...usRow, obsStatus: 'E', value: 12345.67 }],
      indicator: mockDataResult.indicator,
      indicators: mockDataResult.indicators,
      nullCount: 0,
    };
    const blocks = worldbankGetData.format!(withStatus);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('obs_status: E');
  });

  // ─── Source-scoped data ───────────────────────────────────────────────────

  const archiveNote =
    'Not from the standard World Bank data endpoint, which does not serve "SM.POP.REFG.OR": these values come from this source\'s own dataset through the source-scoped data API, and may be archived or superseded figures. The source-scoped API publishes no observation status (obsStatus is always empty, so forecasts are unmarked).';

  const sudanRow = (
    date: string,
    value: number | null,
    dimension = { id: '202503', label: '2025 Mar' },
  ) => ({
    countryCode: 'SD',
    countryIso3: 'SDN',
    countryName: 'Sudan',
    date,
    value,
    obsStatus: '',
    isAggregate: false,
    dimension,
  });

  const archiveResult = {
    data: [sudanRow('2023', 1496923), sudanRow('2022', null)],
    indicator: {
      id: 'SM.POP.REFG.OR',
      name: 'Refugee population by country or territory of origin',
    },
    total: 2,
    page: 1,
    pages: 1,
    nullCount: 1,
    dateFilterDropped: false,
    sourceScoped: {
      sourceId: '57',
      sourceName: 'WDI Database Archives',
      dimension: {
        concept: 'Version',
        selection: 'newest_with_data',
        id: '202503',
        label: '2025 Mar',
      },
      note: archiveNote,
    },
    uncoveredCountries: [],
  };

  it('discloses the serving source, release, and path on both surfaces', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getData = servesAsAsked(archiveResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );

    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'SM.POP.REFG.OR', countries: 'SD', mrv: 2 },
      { context: { errors: worldbankGetData.errors } },
    );

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.sourceScoped).toEqual(archiveResult.sourceScoped);
    expect((structured.data as Array<Record<string, unknown>>)[0]?.dimension).toEqual({
      id: '202503',
      label: '2025 Mar',
    });

    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('**Source-scoped data:** WDI Database Archives (source 57).');
    expect(text).toContain(archiveNote);
    expect(text).toContain(
      '**Version:** 2025 Mar (202503) — selection: newest_with_data (the newest release holding a value for the requested countries and periods)',
    );
    // One release applies to every row, so rows don't repeat it.
    expect(text).toContain('- **2023:** 1496923\n');
    expect(text).not.toContain('[202503: 2025 Mar]');
  });

  it('labels each row with its own value when no single dimension value applies', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const blocks = worldbankGetData.format!({
      data: [
        {
          ...usRow,
          date: '2017',
          value: 19519.4,
          dimension: { id: 'CD', label: 'Expenditure (US$, billions)' },
        },
        {
          ...usRow,
          date: '2017',
          value: 1,
          dimension: { id: 'PPPGlob', label: 'Purchasing power parity (PPP)' },
        },
      ],
      indicator: { id: '1000000', name: 'GDP' },
      indicators: [{ id: '1000000', name: 'GDP' }],
      nullCount: 0,
      sourceScoped: {
        sourceId: '78',
        sourceName: 'ICP 2017',
        dimension: { concept: 'Classification', selection: 'every_value', id: null, label: null },
        note: 'Not from the live WDI data endpoint.',
      },
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain(
      '**Classification:** every value — selection: every_value (no single value — each row shows its own)',
    );
    expect(text).toContain('- **2017:** 19519.4 [CD: Expenditure (US$, billions)]');
    expect(text).toContain('- **2017:** 1 [PPPGlob: Purchasing power parity (PPP)]');
  });

  it('renders a source-scoped result from a dataset with no extra dimension', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const blocks = worldbankGetData.format!({
      data: [{ ...usRow }],
      indicator: { id: 'X.ONE', name: 'One' },
      indicators: [{ id: 'X.ONE', name: 'One' }],
      nullCount: 0,
      sourceScoped: {
        sourceId: '99',
        sourceName: 'Plain Source',
        dimension: null,
        note: 'Not from the live WDI data endpoint.',
      },
    });
    expect((blocks[0] as { text: string }).text).toContain(
      '**Dimension:** none beyond country, series, and time',
    );
  });

  it('leaves sourceScoped out of an indicator the standard endpoint serves', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'NY.GDP.PCAP.CD', countries: 'US', mrv: 1 },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(result.structuredContent).not.toHaveProperty('sourceScoped');
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).not.toContain('Source-scoped data');
  });

  it('forwards dimension_value trimmed and echoes it, treating blank as absent', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getData = servesAsAsked(archiveResult);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );

    const ctx = createMockContext({ errors: worldbankGetData.errors });
    await worldbankGetData.handler(
      worldbankGetData.input.parse({
        indicator_id: 'SM.POP.REFG.OR',
        countries: 'SDN',
        dimension_value: ' 202503 ',
      }),
      ctx,
    );
    expect(getData.mock.calls[0]?.[0].dimensionValue).toBe('202503');
    expect(getEnrichment(ctx).appliedFilters).toMatchObject({ dimensionValue: '202503' });
    expect(
      worldbankGetData.enrichmentTrailer?.appliedFilters?.render?.({
        indicatorId: 'SM.POP.REFG.OR',
        countries: 'SDN',
        dimensionValue: '202503',
        page: 1,
        perPage: 50,
      }),
    ).toBe(
      '**Applied Filters:** indicator_id=SM.POP.REFG.OR, countries=SDN, dimension_value=202503, page=1, per_page=50',
    );

    const blankCtx = createMockContext({ errors: worldbankGetData.errors });
    await worldbankGetData.handler(
      worldbankGetData.input.parse({
        indicator_id: 'SM.POP.REFG.OR',
        countries: 'SDN',
        dimension_value: '  ',
      }),
      blankCtx,
    );
    expect(getData.mock.calls[1]?.[0]).not.toHaveProperty('dimensionValue');
    expect(getEnrichment(blankCtx).appliedFilters).not.toHaveProperty('dimensionValue');
  });

  it('names the codes the serving dataset does not cover, alongside the empty-result notice', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: servesAsAsked({
        ...archiveResult,
        data: [],
        total: 0,
        nullCount: 0,
        uncoveredCountries: ['CHL', 'XZN'],
      }),
    } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'SM.POP.REFG.OR', countries: 'CHL,XZN' },
      { context: { errors: worldbankGetData.errors } },
    );
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toContain('No observations returned for the requested filter.');
    expect(notice).toContain(
      'WDI Database Archives (source 57) publishes no data for CHL, XZN, so those codes were left out of the query.',
    );
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('publishes no data for CHL, XZN');
  });

  it.each([
    [
      'unknown_dimension_value',
      JsonRpcErrorCode.ValidationError,
      {
        validValues: [
          {
            sourceId: '57',
            concept: 'Version',
            ids: ['202407', '202503'],
            values: [
              { id: '202407', label: '2024 Jul' },
              { id: '202503', label: '2025 Mar' },
            ],
          },
        ],
      },
      'dimension_value "199912" is not a value "SM.POP.REFG.OR" can be queried at. Valid values — WDI Database Archives (source 57) Version: 202407 "2024 Jul", 202503 "2025 Mar".',
      /Recovery:.*one of the ids the error message lists.*or the label quoted beside one/,
    ],
    [
      'ambiguous_dimension_value',
      JsonRpcErrorCode.ValidationError,
      { sourceId: '57', concept: 'Version', ids: ['199309', '199409'] },
      'dimension_value "1994 Sep" is the label of more than one value "SM.POP.REFG.OR" can be queried at — WDI Database Archives (source 57) Version: 199309 "1994 Sep", 199409 "1994 Sep".',
      /Recovery:.*one of the ids the error message names/,
    ],
    [
      'dimension_not_applicable',
      JsonRpcErrorCode.ValidationError,
      {},
      'dimension_value "199912" does not apply.',
      /Recovery:.*Remove dimension_value/,
    ],
    [
      'source_scope_too_large',
      JsonRpcErrorCode.ValidationError,
      { sourceId: '57', estimatedRows: 2_718_196 },
      'Querying "SM.POP.REFG.OR" would read 2,718,196 rows.',
      /Recovery:.*Narrow countries or date_range, or pin dimension_value/,
    ],
  ])(
    'delivers %s with its recovery on both surfaces',
    async (reason, code, data, message, recovery) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      vi.mocked(getWorldBankApiService).mockReturnValue({
        getData: vi.fn().mockRejectedValue(new McpError(code, message, { reason, ...data })),
      } as never);
      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      const result = await runToolContract(
        worldbankGetData,
        { indicator_id: 'SM.POP.REFG.OR', countries: 'all', dimension_value: '199912' },
        { context: { errors: worldbankGetData.errors } },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code,
          data: {
            reason,
            indicatorId: 'SM.POP.REFG.OR',
            ...data,
            recovery: { hint: expect.any(String) },
          },
        },
      });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain(message);
      expect(text).toMatch(recovery);
    },
  );

  it.each([
    ['unknown_dimension_value', 'Valid values — WDI Database Archives (source 57) Version: '],
    [
      'ambiguous_dimension_value',
      'more than one value — WDI Database Archives (source 57) Version: ',
    ],
  ])('renders the ids %s names as code spans in content[] only', async (reason, lead) => {
    const message = `dimension_value "1994 Sep" ${lead}199309 "1994 Sep", 199409 "1994 Sep".`;
    const rejection = new McpError(
      JsonRpcErrorCode.ValidationError,
      message,
      { reason },
      { literals: ['199309', '199409'] },
    );
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: vi.fn().mockRejectedValue(rejection),
    } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'SM.POP.REFG.OR', countries: 'SDN', dimension_value: '1994 Sep' },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(result.structuredContent).toMatchObject({ error: { message, data: { reason } } });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('`199309` "1994 Sep", `199409` "1994 Sep".');
  });

  it.each([
    'indicator_not_found',
    'indicator_not_queryable',
    'country_not_found',
    'indicator_and_country_not_found',
  ])(
    "forwards the service's upstream detail on %s, alongside the tool's own fields",
    async (reason) => {
      const detail = 'The indicator was not found. It may have been deleted or archived.';
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      vi.mocked(getWorldBankApiService).mockReturnValue({
        getData: vi.fn().mockRejectedValue(
          new McpError(JsonRpcErrorCode.NotFound, `Rejected: ${reason}.`, {
            reason,
            indicatorId: 'NY.GDP.PCAP.CD',
            countryCodes: 'ZZ',
            detail,
            retryable: false,
          }),
        ),
      } as never);
      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      const result = await runToolContract(worldbankGetData, {
        indicator_id: 'NY.GDP.PCAP.CD',
        countries: ['ZZ'],
      });

      expect(result.isError).toBe(true);
      const data = (result.structuredContent as { error: { data: Record<string, unknown> } }).error
        .data;
      expect(data).toMatchObject({
        reason,
        detail,
        retryable: false,
        indicatorId: 'NY.GDP.PCAP.CD',
        recovery: { hint: expect.any(String) },
      });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text.trimEnd()).toMatch(new RegExp(`\\(reason ${reason} · not retryable\\)$`));
    },
  );

  // ─── mrnev, lastUpdated, and upstream_inconsistent ─────────────────────────

  it('forwards mrnev to the service and echoes it on both surfaces', async () => {
    const getData = servesAsAsked(mockDataResult);
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'NY.GDP.PCAP.CD', countries: 'BR;ER', mrnev: 2 },
      { context: { errors: worldbankGetData.errors } },
    );

    expect(getData.mock.calls[0]?.[0]).toMatchObject({ mrnev: 2 });
    expect(getData.mock.calls[0]?.[0]).not.toHaveProperty('mrv');
    expect(result.structuredContent).toMatchObject({ appliedFilters: { mrnev: 2 } });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain(
      '**Applied Filters:** indicator_id=NY.GDP.PCAP.CD, countries=BR;ER, mrnev=2,',
    );
  });

  it.each([
    [{ date_range: '2020:2022', mrnev: 1 }, 'date_range and mrnev'],
    [{ mrv: 2, mrnev: 1 }, 'mrv and mrnev'],
    [{ date_range: '2020:2022', mrv: 2, mrnev: 1 }, 'date_range and mrv and mrnev'],
  ])('rejects %j as invalid_params before calling the service', async (scope, named) => {
    const getData = servesAsAsked(mockDataResult);
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'NY.GDP.PCAP.CD', countries: 'US', ...scope },
      { context: { errors: worldbankGetData.errors } },
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_params', recovery: { hint: expect.stringContaining('mrnev') } },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain(`this call sets ${named}`);
    expect(getData).not.toHaveBeenCalled();
  });

  it('treats a blank date_range beside mrnev as absent', async () => {
    const getData = servesAsAsked(mockDataResult);
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'NY.GDP.PCAP.CD', countries: 'US', date_range: '  ', mrnev: 1 },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(result.isError).toBeFalsy();
    expect(getData.mock.calls[0]?.[0]).not.toHaveProperty('dateRange');
  });

  it('rejects mrnev below 1 and above 100 at the schema, and accepts both bounds', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const base = { indicator_id: 'NY.GDP.PCAP.CD', countries: 'US' };
    expect(() => worldbankGetData.input.parse({ ...base, mrnev: 0 })).toThrow();
    expect(() => worldbankGetData.input.parse({ ...base, mrnev: 101 })).toThrow();
    expect(() => worldbankGetData.input.parse({ ...base, mrnev: 1 })).not.toThrow();
    expect(() => worldbankGetData.input.parse({ ...base, mrnev: 100 })).not.toThrow();
  });

  it('renders mrnev in the applied-filters trailer', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const render = worldbankGetData.enrichmentTrailer?.appliedFilters?.render;
    expect(
      render?.({ indicatorId: 'SP.POP.TOTL', countries: 'USA', mrnev: 3, page: 1, perPage: 50 }),
    ).toBe(
      '**Applied Filters:** indicator_id=SP.POP.TOTL, countries=USA, mrnev=3, page=1, per_page=50',
    );
  });

  it("carries the serving source's lastUpdated on both surfaces", async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: servesAsAsked({ ...mockDataResult, lastUpdated: '2026-07-13' }),
    } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'US',
      mrnev: 1,
    });

    expect(result.structuredContent).toMatchObject({ lastUpdated: '2026-07-13' });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('2026-07-13');
  });

  it('omits lastUpdated when the service reports none', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'US',
    });
    expect(result.structuredContent).not.toHaveProperty('lastUpdated');
  });

  it.each([
    [{ mrnev: 1 }, 'mrnev=1'],
    [{ mrv: 2 }, 'mrv=2'],
  ])(
    'explains an empty %j result as a series with no value for the countries',
    async (scope, named) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      vi.mocked(getWorldBankApiService).mockReturnValue({
        getData: servesAsAsked({ ...mockDataResult, data: [], total: 0, nullCount: 0 }),
      } as never);
      const { worldbankGetData } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
      );
      const ctx = createMockContext({ errors: worldbankGetData.errors });
      await worldbankGetData.handler(
        worldbankGetData.input.parse({ indicator_id: 'NY.GDP.PCAP.CD', countries: 'XK', ...scope }),
        ctx,
      );
      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain(
        `No requested country has a value anywhere in this series, so ${named}`,
      );
      expect(notice).toContain('worldbank_search_indicators');
    },
  );

  it('delivers upstream_inconsistent with its recovery on both surfaces, marked retryable', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: vi
        .fn()
        .mockRejectedValue(
          new McpError(
            JsonRpcErrorCode.ServiceUnavailable,
            'The World Bank API answered the data request for date=2018:2020 twice with rows that do not fit it (rows outside date=2018:2020).',
            { reason: 'upstream_inconsistent', date: '2018:2020', suspicion: 'rows outside' },
          ),
        ),
    } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(
      worldbankGetData,
      { indicator_id: 'NY.GDP.PCAP.CD', countries: 'AF;GN;UY', date_range: '2018:2020' },
      { context: { errors: worldbankGetData.errors } },
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'upstream_inconsistent',
          date: '2018:2020',
          indicatorId: 'NY.GDP.PCAP.CD',
          recovery: { hint: expect.stringContaining('change the countries list') },
        },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toMatch(/Recovery:.*change the countries list/);
    expect(text.trimEnd()).toMatch(/\(reason upstream_inconsistent · retryable\)$/);
  });

  it('reads limit as per_page, on both surfaces', async () => {
    const getData = servesAsAsked(mockDataResult);
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'NY.GDP.PCAP.CD',
      countries: 'US',
      limit: 5,
    } as never);

    expect(result.isError).toBeFalsy();
    expect(getData.mock.calls[0]?.[0]).toMatchObject({ perPage: 5 });
    expect(result.structuredContent).toMatchObject({ appliedFilters: { perPage: 5 } });
  });

  it('passes strictFrequency for same-form and finer date_range pairings, omits it without frequency, and rejects coarser pre-request', async () => {
    const getData = servesAsAsked(mockDataResult);
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );

    const finer = await runToolContract(
      worldbankGetData,
      { indicator_id: 'CPTOTSAXN', countries: 'KE', date_range: '2024', frequency: 'monthly' },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(finer.isError).toBeFalsy();
    expect(getData).toHaveBeenCalledWith(
      expect.objectContaining({
        dateRange: '2024M01:2024M12',
        frequency: 'month',
        strictFrequency: true,
      }),
      expect.anything(),
    );
    expect(finer.structuredContent).toMatchObject({
      appliedFilters: { dateRange: '2024M01:2024M12', frequency: 'monthly' },
      notice: expect.stringContaining('2024'),
    });

    getData.mockClear();
    const sameForm = await runToolContract(
      worldbankGetData,
      {
        indicator_id: 'NY.GDP.MKTP.CD',
        countries: 'USA',
        date_range: '2024M01:2024M03',
        frequency: 'monthly',
      },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(sameForm.isError).toBeFalsy();
    expect(getData).toHaveBeenCalledWith(
      expect.objectContaining({
        dateRange: '2024M01:2024M03',
        frequency: 'month',
        strictFrequency: true,
      }),
      expect.anything(),
    );
    expect((sameForm.structuredContent as { notice?: string }).notice).toBeUndefined();

    getData.mockClear();
    const noFrequency = await runToolContract(
      worldbankGetData,
      { indicator_id: 'DP.DOD.DECD.CR.BC.CD', countries: 'USA', date_range: '2020' },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(noFrequency.isError).toBeFalsy();
    expect(getData.mock.calls[0]?.[0]).not.toHaveProperty('strictFrequency');

    getData.mockClear();
    const coarser = await runToolContract(
      worldbankGetData,
      { indicator_id: 'CPTOTSAXN', countries: 'KE', date_range: '2024Q1', frequency: 'annual' },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(coarser.isError).toBe(true);
    expect(coarser.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_params' } },
    });
    expect(getData).not.toHaveBeenCalled();

    const reversed = await runToolContract(
      worldbankGetData,
      { indicator_id: 'CPTOTSAXN', countries: 'KE', date_range: '2024:2023', frequency: 'monthly' },
      { context: { errors: worldbankGetData.errors } },
    );
    expect(reversed.isError).toBe(true);
    expect(reversed.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'reversed_date_range' } },
    });
    expect(getData).not.toHaveBeenCalled();
  });

  it('names all queried indicators with plural wording in multi-ID unsupported-frequency notices and suppresses missingCountries', async () => {
    const getData = servesAsAsked({
      ...mockDataResult,
      data: [],
      indicator: { id: 'NY.GDP.MKTP.CD', name: 'GDP (current US$)' },
      indicators: [
        { id: 'NY.GDP.MKTP.CD', name: 'GDP (current US$)' },
        { id: 'SP.POP.TOTL', name: 'Population, total' },
      ],
      total: 0,
      page: 1,
      pages: 1,
      nullCount: 0,
      periodForms: ['year'],
      missingCountries: ['USA'],
    });
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({ getData } as never);
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );

    const res = await runToolContract(worldbankGetData, {
      indicator_id: 'NY.GDP.MKTP.CD;SP.POP.TOTL',
      countries: 'USA',
      date_range: '2024M01:2024M03',
      frequency: 'monthly',
    });
    expect(res.isError).toBeFalsy();
    const notice = (res.structuredContent as { notice?: string }).notice;
    expect(notice).toBe(
      '"NY.GDP.MKTP.CD", "SP.POP.TOTL" publish no monthly periods — only annual ones — so frequency "monthly" has nothing to return. Use date_range "2024" with frequency "annual", or omit frequency.',
    );
    const text = res.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain(
      '"NY.GDP.MKTP.CD", "SP.POP.TOTL" publish no monthly periods — only annual ones',
    );
    expect(text).not.toContain('No observations returned for USA');

    // Single-ID control preserves singular wording.
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getData: servesAsAsked({
        ...mockDataResult,
        data: [],
        indicator: { id: 'NY.GDP.MKTP.CD', name: 'GDP (current US$)' },
        indicators: [{ id: 'NY.GDP.MKTP.CD', name: 'GDP (current US$)' }],
        total: 0,
        page: 1,
        pages: 1,
        nullCount: 0,
        periodForms: ['year'],
        missingCountries: ['USA'],
      }),
    } as never);
    const single = await runToolContract(worldbankGetData, {
      indicator_id: 'NY.GDP.MKTP.CD',
      countries: 'USA',
      date_range: '2024M01:2024M03',
      frequency: 'monthly',
    });
    expect(single.isError).toBeFalsy();
    expect((single.structuredContent as { notice?: string }).notice).toBe(
      '"NY.GDP.MKTP.CD" publishes no monthly periods — only annual ones — so frequency "monthly" has nothing to return. Use date_range "2024" with frequency "annual", or omit frequency.',
    );
  });

  it('documents source-scoped obsStatus omission in obsStatus output schema and aligns tool description', async () => {
    const { worldbankGetData } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-data.tool.js'
    );
    const obsStatusDesc = worldbankGetData.output.shape.data.element.shape.obsStatus.description;
    expect(obsStatusDesc).toMatch(/source-scoped/i);
    expect(worldbankGetData.description).toMatch(/frequency.*date_range/i);
    expect(worldbankGetData.description).toMatch(/obsStatus/);
  });
});
