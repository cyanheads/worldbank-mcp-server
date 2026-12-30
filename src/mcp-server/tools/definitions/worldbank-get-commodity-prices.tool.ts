/**
 * @fileoverview Search and page monthly World Bank Pink Sheet price cells.
 * @module mcp-server/tools/definitions/worldbank-get-commodity-prices.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { pagePastEndNotice } from '@/mcp-server/tools/page-past-end-notice.js';
import { pageSizeReducedNotice } from '@/mcp-server/tools/page-size-reduced-notice.js';
import { perPageInput, resolvePerPage } from '@/mcp-server/tools/per-page.js';
import { renderAppliedFilters } from '@/mcp-server/tools/render-applied-filters.js';
import { MAX_OBSERVATIONS_PER_PAGE } from '@/services/response-budget.js';
import { commodityPrices, commodityWords } from '@/services/workbooks/commodity-prices.js';

const month = z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/);
const cap = MAX_OBSERVATIONS_PER_PAGE;

/** All series in the latest published month fit on one default page. */
export const worldbankGetCommodityPrices = tool('worldbank_get_commodity_prices', {
  title: 'Get World Bank Commodity Prices',
  description:
    'Read monthly nominal prices and the natural gas index from the World Bank Pink Sheet, newest first. No dates selects the latest published month. No filters selects every series. Check units and notes before comparing. Refreshed daily on demand.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { limit: 'per_page' },
  input: z.object({
    commodities: z
      .array(z.string().trim().min(1).describe('Name or search phrase.'))
      .optional()
      .describe(
        'Match all words in a phrase in any order, ignoring case and punctuation. Phrases combine as OR, e.g. ["brent","palm oil"].',
      ),
    date_from: month.optional().describe('First month, inclusive (YYYY-MM).'),
    date_to: month.optional().describe('Last month, inclusive (YYYY-MM).'),
    page: z.number().int().min(1).default(1).describe('One-based page number.'),
    per_page: perPageInput(cap).describe(
      'Rows per page. Defaults to all selected series for one month, or the server default with explicit dates. Maximum 4,000.',
    ),
  }),
  output: z.object({
    updatedOn: z.string().describe('Workbook publication date (YYYY-MM-DD).'),
    publicationNotes: z
      .array(z.string().describe('Publisher note.'))
      .describe('Workbook-wide revisions, including notes without a specific series.'),
    prices: z
      .array(
        z
          .object({
            commodity: z.string().describe('Series name.'),
            unit: z.string().describe('Unit or index base.'),
            month: z.string().describe('Price month (YYYY-MM).'),
            price: z.number().nullable().describe('Reported value, null when unavailable.'),
            note: z.string().nullable().describe('Series footnote, if identified.'),
          })
          .describe('Published price cell.'),
      )
      .describe('Prices by month, then workbook column.'),
  }),
  enrichment: {
    totalCount: z.number().describe('Matching price cells.'),
    currentPage: z.number().describe('Requested page.'),
    totalPages: z.number().describe('Page count.'),
    appliedFilters: z
      .object({
        commodities: z
          .array(z.string().describe('Search phrase.'))
          .optional()
          .describe('Supplied phrases.'),
        dateFrom: z.string().optional().describe('Inclusive lower month.'),
        dateTo: z.string().optional().describe('Inclusive upper month.'),
        perPage: z.number().describe('Served page size.'),
        requestedPerPage: z.number().optional().describe('Size before reduction.'),
      })
      .describe('Effective filters.'),
    notice: z.string().optional().describe('Empty result, page past end or reduced page size.'),
  },
  enrichmentTrailer: {
    appliedFilters: { render: renderAppliedFilters },
    notice: { render: (v) => (v === undefined ? '' : `**Notice:** ${escapeMarkdownInline(v)}`) },
  },
  errors: [
    {
      reason: 'reversed_date_range',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'date_from follows date_to.',
      recovery: 'Set date_from no later than date_to.',
    },
    {
      reason: 'unknown_commodity',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'A phrase matches no series.',
      recovery: 'Use a series name from the list or omit commodities.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      retryable: true,
      when: 'The monthly workbook could not be read.',
      recovery: 'Retry later or check the World Bank commodity markets page.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      retryable: true,
      when: 'The workbook request timed out.',
      recovery: 'Retry shortly to load the monthly workbook.',
    },
  ],
  async handler(input, ctx) {
    if (input.date_from && input.date_to && input.date_from > input.date_to)
      throw ctx.fail('reversed_date_range', 'date_from must be no later than date_to.');
    const { columns, months, updatedOn, latest, notes } = await commodityPrices(ctx);
    const selected = new Set<number>();
    for (const query of input.commodities ?? []) {
      const words = commodityWords(query);
      const matches = columns.filter((c) => words.length && words.every((w) => c.words.has(w)));
      if (!matches.length)
        throw ctx.fail(
          'unknown_commodity',
          `No commodity matches "${query}". Available series: ${columns.map((c) => c.commodity).join('; ')}.`,
        );
      for (const m of matches) selected.add(m.index);
    }
    const series = columns
      .map((c, i) => ({ ...c, i }))
      .filter((c) => selected.size === 0 || selected.has(c.index));
    const recent = !input.date_from && !input.date_to;
    const dateFrom = recent ? latest : input.date_from;
    const dateTo = recent ? latest : input.date_to;
    const matching = months.filter(
      (m) => (!dateFrom || m.month >= dateFrom) && (!dateTo || m.month <= dateTo),
    );
    const { served, requested } = resolvePerPage(
      {
        tool: 'worldbank_get_commodity_prices',
        cap,
        perPage: input.per_page ?? (recent ? series.length : undefined),
      },
      ctx,
    );
    const total = matching.length * series.length;
    const pages = Math.max(1, Math.ceil(total / served));
    const start = (input.page - 1) * served;
    const prices = [];
    const firstMonth = Math.floor(start / series.length);
    const endMonth = Math.ceil((start + served) / series.length);
    let skip = start % series.length;
    for (const { month, values } of matching.slice(firstMonth, endMonth)) {
      for (const { commodity, unit, note, i } of series.slice(
        skip,
        skip + served - prices.length,
      )) {
        prices.push({ commodity, unit, note, month, price: values[i] ?? null });
      }
      skip = 0;
    }
    const notices = [];
    if (!total)
      notices.push(
        `No price months in ${dateFrom ?? 'the first month'} through ${dateTo ?? 'the latest month'}. Check the date range.`,
      );
    else if (!prices.length)
      notices.push(
        pagePastEndNotice({
          noun: ['price', 'prices'],
          page: input.page,
          pages,
          total,
          perPage: served,
        }),
      );
    const reduced = pageSizeReducedNotice({ served, requested, page: input.page, pages });
    if (reduced) notices.push(reduced);
    ctx.enrich({
      totalCount: total,
      totalPages: pages,
      currentPage: input.page,
      appliedFilters: {
        ...(input.commodities && { commodities: input.commodities }),
        ...(dateFrom && { dateFrom }),
        ...(dateTo && { dateTo }),
        perPage: served,
        ...(requested > served && { requestedPerPage: requested }),
      },
    });
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { prices, updatedOn, publicationNotes: [...notes] };
  },
  format: ({ prices, updatedOn, publicationNotes }) => [
    {
      type: 'text',
      text: [
        `Pink Sheet updated ${escapeMarkdownInline(updatedOn)}`,
        ...prices.map(
          ({ commodity, price, month, unit, note }) =>
            `- ${escapeMarkdownInline(month)} · ${escapeMarkdownInline(commodity)} · ${price ?? 'null'} ${escapeMarkdownInline(unit)} · ${escapeMarkdownInline(note ?? 'null')}`,
        ),
        '**Publication notes**',
        ...publicationNotes.map((note) => `- ${escapeMarkdownInline(note)}`),
      ].join('\n'),
    },
  ],
});
