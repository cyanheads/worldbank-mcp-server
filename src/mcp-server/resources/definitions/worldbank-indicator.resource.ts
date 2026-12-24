/**
 * @fileoverview World Bank indicator metadata resource. Stable, addressable reference
 * for known indicator IDs.
 * @module mcp-server/resources/definitions/worldbank-indicator.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  INDICATOR_ID,
  INDICATOR_ID_MESSAGE,
  isAllSelector,
} from '@/services/worldbank/identifiers.js';
import { getWorldBankApiService } from '@/services/worldbank/worldbank-service.js';

export const worldbankIndicatorResource = resource('worldbank://indicator/{indicatorId}', {
  name: 'worldbank-indicator',
  title: 'World Bank Indicator',
  description:
    'Read metadata for one World Bank indicator by ID: name, description, unit, aggregation method, periodicity, reference period, license, source, and topics. A stable reference URI; use worldbank_search_indicators to discover indicator IDs.',
  mimeType: 'application/json',
  params: z.object({
    indicatorId: z
      .string()
      .regex(INDICATOR_ID, INDICATOR_ID_MESSAGE)
      .describe('One indicator ID (e.g. NY.GDP.PCAP.CD) — not "all" or a list of IDs.'),
  }),
  output: z.object({
    id: z.string().describe('Indicator ID.'),
    name: z.string().describe('Indicator name.'),
    unit: z.string().describe('Unit of measurement; empty when unspecified.'),
    aggregationMethod: z.string().nullable().describe('Aggregation method; null when unpublished.'),
    periodicity: z.string().nullable().describe('Data periodicity; null when unpublished.'),
    referencePeriod: z.string().nullable().describe('Reference period; null when unpublished.'),
    license: z.string().nullable().describe('Data license; null when unpublished.'),
    sourceId: z.string().describe('Source dataset ID.'),
    sourceName: z.string().describe('Source dataset name.'),
    sourceNote: z.string().describe('Detailed indicator description.'),
    sourceOrganization: z.string().describe('Organization that publishes this data.'),
    topics: z
      .array(
        z
          .object({
            id: z.string().describe('Topic ID.'),
            name: z.string().describe('Topic name.'),
          })
          .describe('A thematic topic entry.'),
      )
      .describe('Thematic topics.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Present when series metadata could not be read and catalog defaults were returned.',
      ),
  }),

  errors: [
    {
      reason: 'indicator_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The indicator ID does not exist in the World Bank API.',
      recovery: 'Use worldbank_search_indicators to find valid indicator IDs by keyword or topic.',
    },
    {
      reason: 'multiple_indicators',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The ID is "all", or another selector the World Bank resolves to more than one indicator.',
      recovery:
        'Pass a single indicator ID, or use worldbank_search_indicators to list several indicators.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      retryable: true,
      thrownBy: 'service',
      when: "The World Bank Indicators API did not answer within the read's 50-second budget, which spans every attempt and retry.",
      recovery:
        'The request is valid. Repeat the same call unchanged after about a minute: the World Bank Indicators API finishes a request after this server stops waiting and caches the answer, so the repeat is usually served from that cache. A changed call starts a new computation.',
    },
  ],

  async handler(params, ctx) {
    ctx.log.debug('Reading indicator resource', { indicatorId: params.indicatorId });
    if (isAllSelector(params.indicatorId)) {
      throw ctx.fail(
        'multiple_indicators',
        `Indicator ID "${params.indicatorId}" selects the whole catalog rather than one indicator.`,
        { indicatorId: params.indicatorId },
      );
    }
    try {
      const {
        methodology: _methodology,
        limitations: _limitations,
        otherNotes: _otherNotes,
        metadataNotice,
        ...short
      } = await getWorldBankApiService().getIndicator(params.indicatorId, ctx);
      return {
        ...short,
        ...(metadataNotice !== undefined && { notice: metadataNotice }),
      };
    } catch (err) {
      // Only an upstream miss is a not-found. Network failures, timeouts, and
      // 5xx keep their own classification so the caller retries instead of
      // concluding the indicator doesn't exist.
      if (err instanceof McpError && err.data?.reason === 'indicator_not_found') {
        throw ctx.fail('indicator_not_found', err.message, {
          ...err.data,
          indicatorId: params.indicatorId,
        });
      }
      if (err instanceof McpError && err.data?.reason === 'multiple_indicators') {
        throw ctx.fail('multiple_indicators', err.message, {
          ...err.data,
          indicatorId: params.indicatorId,
        });
      }
      throw err;
    }
  },
});
