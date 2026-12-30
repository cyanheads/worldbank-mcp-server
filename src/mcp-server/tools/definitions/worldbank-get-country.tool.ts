/**
 * @fileoverview Fetch full metadata for a specific country or aggregate entity.
 * @module mcp-server/tools/definitions/worldbank-get-country.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { withCallDeadline } from '@/services/call-deadline.js';
import {
  classificationNotes,
  classifications,
  historySpans,
} from '@/services/worldbank/classification-history.js';
import {
  COUNTRY_CODE,
  COUNTRY_CODE_MESSAGE,
  isAllSelector,
  splitCountryCodes,
} from '@/services/worldbank/identifiers.js';
import { resolveCountryNames } from '@/services/worldbank/resolve-country-names.js';
import { getWorldBankApiService } from '@/services/worldbank/worldbank-service.js';

export const worldbankGetCountry = tool('worldbank_get_country', {
  title: 'Get World Bank Country',
  description:
    'Fetch metadata for one country or aggregate: ISO codes, region, income level, lending type, capital, and coordinates. Browse codes with worldbank_list_countries.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { country: 'country_code' },
  input: z.object({
    include_history: z
      .boolean()
      .optional()
      .describe(
        'Include fiscal-year spans of income, lending and fragile status where published. For workbook-only IDs, current metadata is null.',
      ),
    country_code: z
      .string()
      .trim()
      .min(1)
      .refine(
        (value) =>
          !/[;|/%?]/.test(value) &&
          splitCountryCodes(value).length === 1 &&
          (COUNTRY_CODE.test(value) || value.replace(/[^\p{L}]/gu, '').length >= 4),
        COUNTRY_CODE_MESSAGE,
      )
      .describe(
        'One country name (Kenya), ISO2 (US), ISO3 (USA), or World Bank aggregate code (EAS, HIC, WLD). Excludes "all" and lists.',
      ),
  }),
  output: z.object({
    classificationHistory: z
      .array(
        z
          .object({
            fromFiscalYear: z.number().describe('First fiscal year, inclusive.'),
            toFiscalYear: z.number().describe('Last fiscal year, inclusive.'),
            incomeLevel: z.string().nullable().describe('Published income group or null if blank.'),
            lendingCategory: z.string().nullable().describe('IDA, IBRD, Blend or null if blank.'),
            fragile: z.boolean().nullable().describe('Listed as fragile, or null if unavailable.'),
          })
          .describe('Adjacent fiscal years with identical classifications.'),
      )
      .optional()
      .describe('Published classifications when include_history is true. Empty if absent.'),
    id: z.string().describe('Country or aggregate ID.'),
    iso2: z.string().nullable().describe('ISO2 code.'),
    name: z.string().describe('Country or aggregate name.'),
    region: z
      .object({
        id: z.string().describe('Region code.'),
        name: z.string().describe('Region name.'),
      })
      .nullable()
      .describe('World Bank region.'),
    incomeLevel: z
      .object({
        id: z.string().describe('Income level code.'),
        name: z.string().describe('Income level name.'),
      })
      .nullable()
      .describe('World Bank income classification.'),
    lendingType: z.string().nullable().describe('World Bank lending type.'),
    capitalCity: z.string().nullable().describe('Capital city.'),
    longitude: z.string().nullable().describe('Capital longitude.'),
    latitude: z.string().nullable().describe('Capital latitude.'),
    isAggregate: z
      .boolean()
      .describe(
        'True for a regional or income-group aggregate, whose capitalCity, longitude, and latitude are empty.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Name resolution or unavailable classification information.'),
  },
  errors: [
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: true,
      thrownBy: 'service',
      when: 'The classification workbook is unavailable.',
      recovery: 'Retry later or omit include_history for current metadata.',
    },
    {
      reason: 'country_not_found',
      severity: 'notice',
      code: JsonRpcErrorCode.NotFound,
      when: 'No country or aggregate has this code.',
      recovery: 'Use worldbank_list_countries to browse valid ISO2, ISO3, and aggregate codes.',
    },
    {
      reason: 'multiple_countries',
      severity: 'notice',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The code selects more than one country, as "all" does.',
      recovery:
        'Pass a single country code, or use worldbank_list_countries to list several countries.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      retryable: true,
      thrownBy: 'service',
      when: "The World Bank Indicators API did not answer within the call's 50-second budget.",
      recovery:
        'The request is valid. Repeat the same call unchanged after about a minute: the World Bank Indicators API finishes a request after this server stops waiting and caches the answer, so the repeat is usually served from that cache. A changed call starts a new computation.',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('Fetching country', { countryCode: input.country_code });
    if (isAllSelector(input.country_code)) {
      throw ctx.fail(
        'multiple_countries',
        `Country code "${input.country_code}" selects every country rather than one.`,
        { countryCode: input.country_code },
      );
    }
    const call = withCallDeadline(ctx);
    try {
      const { codes, notices } = await resolveCountryNames([input.country_code], call, 'country');
      const code = codes[0];
      if (!code || !COUNTRY_CODE.test(code))
        throw ctx.fail(
          'country_not_found',
          'Use one country name or code from worldbank_list_countries.',
        );
      const country = await getWorldBankApiService().getCountry(code, call);
      if (input.include_history) {
        const classificationHistory = historySpans(await classifications(call), country.id);
        notices.push(
          classificationHistory.length
            ? classificationNotes
            : `No classification history is published for ${country.id}. Current metadata does not establish past classifications.`,
        );
        ctx.enrich.notice(notices.join(' '));
        return { ...country, classificationHistory };
      }
      if (notices.length) ctx.enrich.notice(notices.join(' '));
      return country;
    } catch (err) {
      if (err instanceof McpError && err.data?.reason === 'country_not_found') {
        if (input.include_history && COUNTRY_CODE.test(input.country_code)) {
          const id = input.country_code.toUpperCase();
          const years = await classifications(call);
          const classificationHistory = historySpans(years, id);
          const last = classificationHistory.at(-1);
          const entry = last && years.get(last.toFiscalYear)?.get(id);
          if (entry) {
            ctx.enrich.notice(
              `${id} appears in the historical workbook. The Indicators API supplied no current metadata. ${classificationNotes}`,
            );
            return {
              id,
              name: entry.name,
              iso2: null,
              region: null,
              incomeLevel: null,
              lendingType: null,
              capitalCity: null,
              longitude: null,
              latitude: null,
              isAggregate: false,
              classificationHistory,
            };
          }
        }
        throw ctx.fail('country_not_found', err.message, {
          ...err.data,
          countryCode: input.country_code,
        });
      }
      if (err instanceof McpError && err.data?.reason === 'multiple_countries') {
        throw ctx.fail('multiple_countries', err.message, {
          ...err.data,
          countryCode: input.country_code,
        });
      }
      throw err;
    }
  },

  format: (result) => {
    const lines: string[] = [
      `${escapeMarkdownInline(result.name)} (${escapeMarkdownInline(result.id)})`,
    ];
    if (result.region === null || result.incomeLevel === null) {
      lines.push(
        '**Current metadata:** ISO2, region, income level, lending type, capital, longitude and latitude are null.',
      );
    } else {
      lines.push(`**ISO2:** ${escapeMarkdownInline(result.iso2 || 'N/A')}`);
      lines.push(
        `**Region:** ${escapeMarkdownInline(result.region.name || result.region.id || 'N/A')} (${escapeMarkdownInline(result.region.id)})`,
      );
      lines.push(
        `**Income Level:** ${escapeMarkdownInline(result.incomeLevel.name || result.incomeLevel.id || 'N/A')} (${escapeMarkdownInline(result.incomeLevel.id)})`,
      );
      lines.push(`**Lending Type:** ${escapeMarkdownInline(result.lendingType || 'N/A')}`);
      if (result.capitalCity)
        lines.push(`**Capital:** ${escapeMarkdownInline(result.capitalCity)}`);
      if (result.longitude && result.latitude) {
        lines.push(
          `**Coordinates:** ${escapeMarkdownInline(result.latitude)}, ${escapeMarkdownInline(result.longitude)}`,
        );
      }
    }
    lines.push(`**Is Aggregate:** ${result.isAggregate ? 'Yes' : 'No'}`);
    if (result.classificationHistory) {
      lines.push('**Classification history**');
      for (const span of result.classificationHistory)
        lines.push(
          `FY${span.fromFiscalYear}–${span.toFiscalYear} | Income: ${escapeMarkdownInline(span.incomeLevel ?? 'null')} | Lending: ${escapeMarkdownInline(span.lendingCategory ?? 'null')} | Fragile: ${span.fragile}`,
        );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
