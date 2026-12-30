/**
 * @fileoverview Tool error severity and severity-only wire parity.
 * @module tests/tools/error-severity.test
 */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core/tools';
import { describe, expect, it } from 'vitest';
import { worldbankGetCommodityPrices } from '@/mcp-server/tools/definitions/worldbank-get-commodity-prices.tool.js';
import { worldbankGetCountry } from '@/mcp-server/tools/definitions/worldbank-get-country.tool.js';
import { worldbankGetData } from '@/mcp-server/tools/definitions/worldbank-get-data.tool.js';
import { worldbankGetDocumentText } from '@/mcp-server/tools/definitions/worldbank-get-document-text.tool.js';
import { worldbankGetIndicator } from '@/mcp-server/tools/definitions/worldbank-get-indicator.tool.js';
import { worldbankGetPoverty } from '@/mcp-server/tools/definitions/worldbank-get-poverty.tool.js';
import { worldbankGetProjectDocuments } from '@/mcp-server/tools/definitions/worldbank-get-project-documents.tool.js';
import { worldbankListCountries } from '@/mcp-server/tools/definitions/worldbank-list-countries.tool.js';
import { worldbankListSources } from '@/mcp-server/tools/definitions/worldbank-list-sources.tool.js';
import { worldbankListTopics } from '@/mcp-server/tools/definitions/worldbank-list-topics.tool.js';
import { worldbankSearchContractAwards } from '@/mcp-server/tools/definitions/worldbank-search-contract-awards.tool.js';
import { worldbankSearchDocuments } from '@/mcp-server/tools/definitions/worldbank-search-documents.tool.js';
import { worldbankSearchIndicators } from '@/mcp-server/tools/definitions/worldbank-search-indicators.tool.js';
import { worldbankSearchProcurementNotices } from '@/mcp-server/tools/definitions/worldbank-search-procurement-notices.tool.js';
import { worldbankSearchProjects } from '@/mcp-server/tools/definitions/worldbank-search-projects.tool.js';

const cases: Array<[AnyToolDefinition, string[], string[]]> = [
  [
    worldbankGetData,
    [
      'invalid_params',
      'mixed_all_selector',
      'reversed_date_range',
      'multiple_indicators',
      'too_many_indicators',
      'multiple_sources',
      'indicator_not_found',
      'indicator_not_queryable',
      'dimension_value_required',
      'source_not_found',
      'source_not_queryable',
      'unknown_dimension_value',
      'ambiguous_dimension_value',
      'dimension_not_applicable',
      'source_scope_too_large',
      'country_not_found',
      'indicator_and_country_not_found',
    ],
    ['upstream_inconsistent', 'upstream_timeout'],
  ],
  [
    worldbankGetPoverty,
    [
      'country_not_found',
      'ambiguous_aggregate',
      'unserved_aggregate',
      'aggregate_filter_conflict',
      'invalid_params',
      'invalid_parameter',
      'ppp_version_unavailable',
    ],
    ['upstream_unavailable', 'upstream_timeout'],
  ],
  [
    worldbankGetCountry,
    ['country_not_found', 'multiple_countries'],
    ['upstream_timeout', 'upstream_unavailable'],
  ],
  [worldbankGetIndicator, ['indicator_not_found', 'multiple_indicators'], ['upstream_timeout']],
  [
    worldbankSearchProjects,
    [
      'invalid_country_code',
      'invalid_date',
      'reversed_date_range',
      'invalid_query',
      'invalid_sector_name',
      'invalid_theme_name',
      'page_out_of_range',
    ],
    ['upstream_unavailable', 'upstream_timeout'],
  ],
  [
    worldbankGetProjectDocuments,
    ['invalid_document_type', 'page_out_of_range', 'invalid_date', 'reversed_date_range'],
    ['upstream_unavailable', 'upstream_timeout'],
  ],
  [
    worldbankSearchIndicators,
    ['missing_filter', 'invalid_filter', 'empty_query'],
    ['upstream_timeout'],
  ],
  [
    worldbankListCountries,
    [
      'invalid_filter',
      'source_not_found',
      'source_not_queryable',
      'unsupported_source_filter',
      'invalid_fiscal_year',
    ],
    ['upstream_timeout', 'upstream_unavailable'],
  ],
  [
    worldbankGetCommodityPrices,
    ['unknown_commodity', 'reversed_date_range'],
    ['upstream_unavailable', 'upstream_timeout'],
  ],
  [
    worldbankGetDocumentText,
    ['document_not_found', 'document_text_unavailable', 'offset_out_of_range'],
    ['upstream_unavailable', 'upstream_timeout'],
  ],
  [
    worldbankSearchDocuments,
    [
      'invalid_date',
      'reversed_date_range',
      'invalid_country_code',
      'invalid_query',
      'page_out_of_range',
      'invalid_document_type',
      'invalid_language',
      'missing_filter',
    ],
    ['upstream_unavailable', 'upstream_timeout'],
  ],
  [
    worldbankSearchProcurementNotices,
    [
      'invalid_date',
      'reversed_date_range',
      'invalid_country_code',
      'invalid_query',
      'page_out_of_range',
    ],
    ['upstream_unavailable', 'upstream_timeout'],
  ],
  [
    worldbankSearchContractAwards,
    ['missing_filter', 'invalid_filter', 'invalid_country_code', 'page_out_of_range'],
    ['upstream_unavailable', 'upstream_timeout'],
  ],
  [worldbankListSources, [], ['upstream_timeout']],
  [worldbankListTopics, [], ['upstream_timeout']],
];

describe('tool error severity', () => {
  it('keeps the invalid_params code, message and recovery on both surfaces', async () => {
    const result = await runToolContract(worldbankGetData, {
      indicator_id: 'SP.POP.TOTL',
      countries: 'USA',
      mrv: 1,
      date_range: '2024',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message:
          'Provide at most one of date_range, mrv, and mrnev; this call sets date_range and mrv.',
        data: {
          reason: 'invalid_params',
          recovery: { hint: expect.stringContaining('Keep one of date_range') },
        },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain(
      'Provide at most one of date_range, mrv, and mrnev; this call sets date_range and mrv.',
    );
    expect(text).toContain('reason invalid_params');
    expect(text).toContain('Recovery: Keep one of date_range');
  });

  it.each(
    cases.map(([definition, notice, error]) => ({
      name: definition.name,
      definition,
      notice,
      error,
    })),
  )('$name declares the complete intended severity map', ({ definition, notice, error }) => {
    const entries = definition.errors ?? [];
    expect(entries.map((entry) => entry.reason).sort()).toEqual([...notice, ...error].sort());
    for (const entry of entries)
      expect(entry.severity).toBe(notice.includes(entry.reason) ? 'notice' : undefined);
  });

  it.each(
    cases
      .filter(([definition]) => (definition.errors?.length ?? 0) > 0)
      .map(([definition]) => ({ name: definition.name, definition })),
  )(
    '$name preserves every modeled wire failure when severity alone changes',
    async ({ definition }) => {
      for (const entry of definition.errors ?? []) {
        const fixture = {
          ...definition,
          handler: async () => {
            throw new McpError(entry.code, `Rejected ${entry.reason}`, {
              reason: entry.reason,
              retryable: false,
            });
          },
        };
        // The parsed input is valid for the actual definition; only the throw is supplied here.
        const input =
          definition === worldbankGetCountry
            ? { country_code: 'USA' }
            : definition === worldbankGetData
              ? { indicator_id: 'SP.POP.TOTL', countries: 'USA' }
              : definition === worldbankGetIndicator
                ? { indicator_id: 'SP.POP.TOTL' }
                : definition === worldbankGetPoverty
                  ? { countries: 'USA' }
                  : definition === worldbankGetProjectDocuments
                    ? { project_ids: ['P146330'] }
                    : definition === worldbankGetDocumentText
                      ? { document_id: '40111842' }
                      : {};
        const before = await runToolContract(
          {
            ...fixture,
            errors: definition.errors?.map(({ severity: _severity, ...rest }) => rest),
          },
          input,
        );
        const after = await runToolContract(fixture, input);
        expect(after.isError).toBe(true);
        expect(after).toEqual(before);
        expect(after.structuredContent).toMatchObject({
          error: {
            code: entry.code,
            message: `Rejected ${entry.reason}`,
            data: { reason: entry.reason, recovery: { hint: entry.recovery } },
          },
        });
      }
    },
  );
});
