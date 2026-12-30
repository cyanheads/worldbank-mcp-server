/**
 * @fileoverview Tests for worldbank_get_country tool.
 * @module tests/tools/worldbank-get-country.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createWorkerHandler } from '@cyanheads/mcp-ts-core/worker';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { worldbankGetCountry } from '@/mcp-server/tools/definitions/worldbank-get-country.tool.js';

vi.mock('@/services/worldbank/worldbank-service.js', () => ({
  getWorldBankApiService: vi.fn(),
  initWorldBankApiService: vi.fn(),
}));

const mockCountry = {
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
};

describe('worldbankGetCountry', () => {
  beforeEach(async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getCountry: vi.fn().mockResolvedValue(mockCountry),
    } as never);
  });

  it.each([
    ['country_not_found', JsonRpcErrorCode.NotFound],
    ['multiple_countries', JsonRpcErrorCode.ValidationError],
  ] as const)("forwards the service's data on a %s re-throw", async (reason, code) => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getCountry: vi.fn().mockRejectedValue(
        new McpError(code, `Rejected: ${reason}.`, {
          reason,
          countryCode: 'ZZ',
          detail: 'upstream detail',
          retryable: false,
        }),
      ),
    } as never);
    const result = await runToolContract(worldbankGetCountry, { country_code: 'ZZ' });

    expect(result.structuredContent).toMatchObject({
      error: {
        code,
        data: {
          reason,
          countryCode: 'ZZ',
          detail: 'upstream detail',
          retryable: false,
          recovery: { hint: expect.stringContaining('worldbank_list_countries') },
        },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text.trimEnd()).toMatch(new RegExp(`\\(reason ${reason} · not retryable\\)$`));
  });

  it('returns country metadata', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetCountry.errors });
    const input = worldbankGetCountry.input.parse({ country_code: 'US' });
    const result = await worldbankGetCountry.handler(input, ctx);
    expect(result).toMatchObject({
      id: 'US',
      name: 'United States',
      isAggregate: false,
    });
    expect(result.region).toMatchObject({ id: 'NAC' });
    expect(result.incomeLevel).toMatchObject({ id: 'HIC' });
  });

  it('throws country_not_found for invalid code', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getCountry: vi.fn().mockRejectedValue(
        new McpError(JsonRpcErrorCode.NotFound, 'Country code "ZZ" not found.', {
          reason: 'country_not_found',
          countryCode: 'ZZ',
        }),
      ),
    } as never);

    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetCountry.errors });
    const input = worldbankGetCountry.input.parse({ country_code: 'ZZ' });
    await expect(worldbankGetCountry.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'country_not_found' },
    });
  });

  it('populates recovery.hint via ctx.fail for country_not_found', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getCountry: vi.fn().mockRejectedValue(
        new McpError(JsonRpcErrorCode.NotFound, 'Country code "ZZ" not found.', {
          reason: 'country_not_found',
          countryCode: 'ZZ',
        }),
      ),
    } as never);

    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const result = await runToolContract(worldbankGetCountry, { country_code: 'ZZ' });
    expect((result.structuredContent as { error: { data: object } }).error.data).toMatchObject({
      reason: 'country_not_found',
      recovery: { hint: expect.stringContaining('worldbank_list_countries') },
    });
  });

  it('formats all output fields', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const blocks = worldbankGetCountry.format!(mockCountry);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('United States');
    expect(text).toContain('US');
    // region.id and region.name
    expect(text).toContain('North America');
    expect(text).toContain('NAC');
    // incomeLevel.id and incomeLevel.name
    expect(text).toContain('High income');
    expect(text).toContain('HIC');
    expect(text).toContain('Not classified');
    expect(text).toContain('Washington D.C.');
    expect(text).toContain('38.8895');
    expect(text).toContain('No'); // isAggregate: false
  });

  it('handles aggregate entries', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const aggregate = {
      ...mockCountry,
      id: 'EAS',
      name: 'East Asia & Pacific',
      region: { id: 'NA', name: 'Aggregates' },
      incomeLevel: { id: 'NA', name: 'Aggregates' },
      capitalCity: '',
      isAggregate: true,
    };
    const blocks = worldbankGetCountry.format!(aggregate);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Yes'); // isAggregate: true
    expect(text).toContain('EAS');
  });

  // ─── Zod input validation ─────────────────────────────────────────────────

  it('rejects empty country_code', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    expect(() => worldbankGetCountry.input.parse({ country_code: '' })).toThrow();
  });

  it('rejects missing country_code', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    expect(() => worldbankGetCountry.input.parse({})).toThrow();
  });

  // ─── Security ─────────────────────────────────────────────────────────────

  it('rejects an injection-shaped country code at the schema, before the service', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    expect(worldbankGetCountry.input.safeParse({ country_code: "US'; DROP TABLE--" }).success).toBe(
      false,
    );
  });

  it('forwards a valid country code to the service unmodified', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getCountryMock = vi.fn().mockResolvedValue(mockCountry);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getCountry: getCountryMock } as never);

    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const ctx = createMockContext({ errors: worldbankGetCountry.errors });
    await worldbankGetCountry.handler(worldbankGetCountry.input.parse({ country_code: 'us' }), ctx);
    expect(getCountryMock).toHaveBeenCalledWith('us', expect.anything());
  });

  // ─── Single-country lookups only ──────────────────────────────────────────

  /**
   * Every one of the 295 entities `/country` lists has a three-character ID and
   * a two-character ISO2 code, letters and digits only (`USA`/`US`, `WLD`/`1W`).
   * `all` fits that shape; it is a collection keyword, rejected in the handler
   * with a declared reason rather than by the pattern.
   */
  it.each([['US'], ['USA'], ['usa'], ['EAS'], ['WLD'], ['1W'], ['Z4']])(
    'accepts the single code %j',
    async (code) => {
      const { worldbankGetCountry } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
      );
      expect(worldbankGetCountry.input.safeParse({ country_code: code }).success).toBe(true);
    },
  );

  it.each([['USA;CAN'], ['USA,CAN'], ['U'], ['a/b']])(
    'rejects the malformed or multi-code selector %j at the schema',
    async (code) => {
      const { worldbankGetCountry } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
      );
      const parsed = worldbankGetCountry.input.safeParse({ country_code: code });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toContain('worldbank_list_countries');
    },
  );

  it('allows names and codes without advertising a code-only pattern', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const property = z.toJSONSchema(worldbankGetCountry.input).properties?.country_code;
    const pattern = typeof property === 'object' ? property.pattern : undefined;
    expect(pattern).toBeUndefined();
    expect(worldbankGetCountry.input.parse({ country_code: 'Congo, Dem. Rep.' })).toEqual({
      country_code: 'Congo, Dem. Rep.',
    });
  });

  /**
   * A schema rejection carries no declared reason, so `all` — the selector a
   * caller is most likely to try — is refused in the handler, where it reports
   * multiple_countries and the list tool, before any upstream request.
   */
  it.each([['all'], ['ALL'], ['All']])(
    'rejects %j in the handler as multiple_countries with its recovery on both surfaces',
    async (code) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      const getCountry = vi.fn().mockResolvedValue(mockCountry);
      vi.mocked(getWorldBankApiService).mockReturnValue({ getCountry } as never);

      const { worldbankGetCountry } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
      );
      const result = await runToolContract(
        worldbankGetCountry,
        { country_code: code },
        { context: { errors: worldbankGetCountry.errors } },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'multiple_countries',
            countryCode: code,
            recovery: { hint: expect.stringContaining('worldbank_list_countries') },
          },
        },
      });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain(`"${code}"`);
      expect(text).toMatch(/Recovery:.*worldbank_list_countries/);
      expect(getCountry).not.toHaveBeenCalled();
    },
  );

  it('returns a schema rejection naming the list tool for a multi-code selector', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const result = await runToolContract(
      worldbankGetCountry,
      { country_code: 'USA;CAN' },
      { context: { errors: worldbankGetCountry.errors } },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('worldbank_list_countries');
  });

  it('maps a selector the service resolves to several countries to multiple_countries', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    vi.mocked(getWorldBankApiService).mockReturnValue({
      getCountry: vi.fn().mockRejectedValue(
        validationError('Country code "XYZ" selects more than one country (CAN, USA).', {
          reason: 'multiple_countries',
          countryCode: 'XYZ',
          matchedIds: ['CAN', 'USA'],
        }),
      ),
    } as never);

    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const result = await runToolContract(
      worldbankGetCountry,
      { country_code: 'XYZ' },
      { context: { errors: worldbankGetCountry.errors } },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'multiple_countries',
          countryCode: 'XYZ',
          matchedIds: ['CAN', 'USA'],
          recovery: { hint: expect.stringContaining('worldbank_list_countries') },
        },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('(CAN, USA)');
    expect(text).toMatch(/Recovery:.*worldbank_list_countries/);
  });

  it('declares multiple_countries in the error contract', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    expect(worldbankGetCountry.errors?.map((e) => e.reason)).toEqual([
      'upstream_unavailable',
      'country_not_found',
      'multiple_countries',
      'upstream_timeout',
    ]);
  });

  it('format output never leaks env variable names or API keys', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const blocks = worldbankGetCountry.format!(mockCountry);
    const text = (blocks[0] as { text: string }).text;
    // No env variable names or patterns that look like API keys/tokens
    expect(text).not.toMatch(/WORLDBANK_API/);
    expect(text).not.toMatch(/process\.env/);
    expect(text).not.toMatch(/Authorization/i);
  });

  // ─── Format edge cases ────────────────────────────────────────────────────

  it('format omits coordinates line when longitude/latitude are empty', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const sparseCountry = { ...mockCountry, longitude: '', latitude: '' };
    const blocks = worldbankGetCountry.format!(sparseCountry);
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toContain('Coordinates');
  });

  it('format omits capital line when capitalCity is empty', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const sparseCountry = { ...mockCountry, capitalCity: '' };
    const blocks = worldbankGetCountry.format!(sparseCountry);
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toContain('Capital:');
  });

  it('format renders N/A for empty lendingType', async () => {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const sparseCountry = { ...mockCountry, lendingType: '' };
    const blocks = worldbankGetCountry.format!(sparseCountry);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('N/A');
  });

  // ─── Input handling characterization & tools/list contract ────────────────

  async function fetchServedCountryTool() {
    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const worker = createWorkerHandler({
      name: 'worldbank-mcp-server',
      title: 'worldbank-mcp-server',
      tools: [worldbankGetCountry] as never,
    });
    const response = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      }),
      {} as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = await response.text();
    const frame = body.trimStart().startsWith('{')
      ? body
      : (body
          .split('\n')
          .find((line) => line.startsWith('data:'))
          ?.slice(5) ?? '');
    const tools = (JSON.parse(frame) as { result: { tools: Array<{ inputSchema: unknown }> } })
      .result.tools;
    return tools[0]!;
  }

  it('serves country_code with optional history in tools/list', async () => {
    const served = await fetchServedCountryTool();
    expect(JSON.stringify(served.inputSchema)).toBe(
      JSON.stringify({
        type: 'object',
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        properties: {
          include_history: {
            description:
              'Include fiscal-year spans of income, lending and fragile status where published. For workbook-only IDs, current metadata is null.',
            type: 'boolean',
          },
          country_code: {
            type: 'string',
            minLength: 1,
            description:
              'One country name (Kenya), ISO2 (US), ISO3 (USA), or World Bank aggregate code (EAS, HIC, WLD). Excludes "all" and lists.',
          },
        },
        required: ['country_code'],
        additionalProperties: false,
      }),
    );
  });

  it('preserves canonical country_code handling for padded values, case-style folds, and invalid inputs', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getCountry = vi.fn().mockResolvedValue(mockCountry);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getCountry } as never);

    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );

    const padded = await runToolContract(worldbankGetCountry, { country_code: ' us ' });
    expect(padded.isError).toBeFalsy();
    expect(getCountry).toHaveBeenLastCalledWith('us', expect.anything());

    const caseFold = await runToolContract(worldbankGetCountry, { countryCode: 'US' } as never);
    expect(caseFold.isError).toBeFalsy();
    expect(getCountry).toHaveBeenLastCalledWith('US', expect.anything());

    getCountry.mockClear();
    for (const bad of ['Kenya;US', '', '   ']) {
      const rejected = await runToolContract(worldbankGetCountry, { country_code: bad });
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
    }
    expect(getCountry).not.toHaveBeenCalled();
  });

  // ─── country input alias (#126) ───────────────────────────────────────────

  const kenyaRecord = {
    id: 'KEN',
    iso2: 'KE',
    name: 'Kenya',
    region: { id: 'SSF', name: 'Sub-Saharan Africa' },
    incomeLevel: { id: 'LMC', name: 'Lower middle income' },
    lendingType: 'Blend',
    capitalCity: 'Nairobi',
    longitude: '36.8126',
    latitude: '-1.27975',
    isAggregate: false,
  };

  const worldRecord = {
    id: 'WLD',
    iso2: '1W',
    name: 'World',
    region: { id: 'NA', name: 'Aggregates' },
    incomeLevel: { id: 'NA', name: 'Aggregates' },
    lendingType: 'Aggregates',
    capitalCity: '',
    longitude: '',
    latitude: '',
    isAggregate: true,
  };

  it.each([
    ['ISO3 via country', { country: 'KEN' }, 'KEN', kenyaRecord],
    ['ISO2 via country', { country: 'KE' }, 'KE', kenyaRecord],
    ['aggregate via country', { country: 'WLD' }, 'WLD', worldRecord],
    ['padded value via country', { country: ' ken ' }, 'ken', kenyaRecord],
    ['Title-case Country alias', { Country: 'KEN' }, 'KEN', kenyaRecord],
    ['UPPERCASE COUNTRY alias', { COUNTRY: 'KEN' }, 'KEN', kenyaRecord],
  ])(
    'accepts %s and returns matching structuredContent and formatted text',
    async (_label, args, expectedForwardedCode, record) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      const getCountry = vi.fn().mockResolvedValue(record);
      vi.mocked(getWorldBankApiService).mockReturnValue({ getCountry } as never);

      const { worldbankGetCountry } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
      );
      const result = await runToolContract(worldbankGetCountry, args as never);

      expect(result.isError).toBeFalsy();
      expect(getCountry).toHaveBeenCalledWith(expectedForwardedCode, expect.anything());
      expect(result.structuredContent).toEqual(record);
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain(`${record.name} (${record.id})`);
      expect(text).toContain(`**ISO2:** ${record.iso2}`);
      expect(text).toContain(`**Is Aggregate:** ${record.isAggregate ? 'Yes' : 'No'}`);
    },
  );

  it.each([
    ['country list', { country: 'Kenya;US' }],
    ['empty string', { country: '' }],
    ['whitespace only', { country: '   ' }],
  ])(
    'rejects invalid aliased input (%s) before calling the service, noting the alias on both surfaces',
    async (_label, args) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      const getCountry = vi.fn().mockResolvedValue(mockCountry);
      vi.mocked(getWorldBankApiService).mockReturnValue({ getCountry } as never);

      const { worldbankGetCountry } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
      );
      const result = await runToolContract(worldbankGetCountry, args as never);

      expect(result.isError).toBe(true);
      expect(getCountry).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining('country_code'),
          data: {
            reason: 'invalid_arguments',
            input: { aliased: [{ alias: 'country', target: 'country_code' }] },
            recovery: { hint: expect.stringContaining('Validated country as country_code.') },
          },
        },
      });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain('worldbank_list_countries');
      expect(text).toContain('Validated country as country_code.');
    },
  );

  it.each([['all'], ['ALL']])(
    'rejects aliased %j pre-request in the handler as multiple_countries on both surfaces',
    async (code) => {
      const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
      const getCountry = vi.fn().mockResolvedValue(mockCountry);
      vi.mocked(getWorldBankApiService).mockReturnValue({ getCountry } as never);

      const { worldbankGetCountry } = await import(
        '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
      );
      const result = await runToolContract(worldbankGetCountry, { country: code } as never);

      expect(result.isError).toBe(true);
      expect(getCountry).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'multiple_countries',
            countryCode: code,
            recovery: { hint: expect.stringContaining('worldbank_list_countries') },
          },
        },
      });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain(`"${code}"`);
      expect(text).toContain('reason multiple_countries');
      expect(text).toMatch(/Recovery:.*worldbank_list_countries/);
    },
  );

  it('rejects sending both country and country_code with the collision hint on both surfaces', async () => {
    const { getWorldBankApiService } = await import('@/services/worldbank/worldbank-service.js');
    const getCountry = vi.fn().mockResolvedValue(mockCountry);
    vi.mocked(getWorldBankApiService).mockReturnValue({ getCountry } as never);

    const { worldbankGetCountry } = await import(
      '@/mcp-server/tools/definitions/worldbank-get-country.tool.js'
    );
    const result = await runToolContract(worldbankGetCountry, {
      country: 'KEN',
      country_code: 'KEN',
    } as never);

    expect(result.isError).toBe(true);
    expect(getCountry).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_arguments',
          recovery: {
            hint: 'country is an alias of country_code; send one of them, not both.',
          },
        },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('country is an alias of country_code; send one of them, not both.');
  });
});
