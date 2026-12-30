/**
 * @fileoverview Common World Bank Search API query, calendar and paging rules.
 * @module services/documents/search-filters
 */
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { normalizeQuery } from '@/services/projects/search-query.js';

/** A normalized pair of inclusive calendar bounds. */
export interface DateRange {
  dateFrom?: string;
  dateTo?: string;
}

/** WDS increments the upper date internally and rejects a five-digit year. */
const lastDate = '9999-12-30';
const calendar = z.iso.date();

/** Validate before country resolution or any other request. */
export function dateRange(from: string | undefined, to: string | undefined): DateRange {
  const dateFrom = from?.trim(),
    dateTo = to?.trim();
  for (const date of [dateFrom, dateTo]) {
    if (date && (!calendar.safeParse(date).success || date < '1000-01-01' || date > lastDate)) {
      throw validationError('Use real YYYY-MM-DD dates from 1000-01-01 through 9999-12-30.', {
        reason: 'invalid_date',
        retryable: false,
      });
    }
  }
  if (dateFrom && dateTo && dateFrom > dateTo)
    throw validationError('The start date must be on or before the end date.', {
      reason: 'reversed_date_range',
      retryable: false,
    });
  return { ...(dateFrom && { dateFrom }), ...(dateTo && { dateTo }) };
}

/** Avoid WDS's implicit one-year window when the caller supplies only a start. */
export function applyDocumentDates(params: URLSearchParams, range: DateRange) {
  if (range.dateFrom) params.set('strdate', range.dateFrom);
  if (range.dateTo || range.dateFrom) params.set('enddate', range.dateTo ?? lastDate);
}

/** Only originally blank text may disappear into an unfiltered search. */
export function searchQuery(raw: string | undefined) {
  if (!raw?.trim()) return;
  const query = normalizeQuery(raw);
  if (!query || query.includes('#') || !/[\p{L}\p{N}]/u.test(query))
    throw validationError('The query needs searchable terms and cannot contain #.', {
      reason: 'invalid_query',
      retryable: false,
    });
  return query;
}

/** World Bank Search permits offsets through 100,000 inclusive. */
export const MAX_SEARCH_OFFSET = 100_000;

/** Reject an inaccessible page before the first upstream call. */
export function searchOffset(page: number, perPage: number) {
  const offset = (page - 1) * perPage;
  if (offset > MAX_SEARCH_OFFSET)
    throw validationError(
      `Page ${page} at ${perPage} results per page starts past the 100,000-result offset the World Bank Search API serves.`,
      { reason: 'page_out_of_range', page, perPage, retryable: false },
    );
  return offset;
}
