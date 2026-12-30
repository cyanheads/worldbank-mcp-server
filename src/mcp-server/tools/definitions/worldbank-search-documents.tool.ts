/**
 * @fileoverview Search the World Bank Documents & Reports archive.
 * @module mcp-server/tools/definitions/worldbank-search-documents.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { documentLines, documentRow } from '@/mcp-server/tools/document-row.js';
import { pagePastEndNotice } from '@/mcp-server/tools/page-past-end-notice.js';
import { pageSizeReducedNotice } from '@/mcp-server/tools/page-size-reduced-notice.js';
import { perPageInput, resolvePerPage } from '@/mcp-server/tools/per-page.js';
import { renderAppliedFilters } from '@/mcp-server/tools/render-applied-filters.js';
import { withCallDeadline } from '@/services/call-deadline.js';
import {
  getDocumentsService,
  normalizeDocumentTypes,
} from '@/services/documents/documents-service.js';
import { dateRange, searchOffset, searchQuery } from '@/services/documents/search-filters.js';
import { resolvePortfolioCountries } from '@/services/projects/resolve-portfolio-countries.js';
import { isExclusionOnlyQuery } from '@/services/projects/search-query.js';
import { MAX_PROJECT_DOCUMENTS_PER_PAGE as cap } from '@/services/response-budget.js';

const sort = z.enum(['relevance', 'newest']);
const facets = z.array(
  z
    .object({ name: z.string().describe('Exact name.'), count: z.number().describe('Matches.') })
    .describe('Facet count.'),
);

/** Search across all document types, including those unrelated to projects. */
export const worldbankSearchDocuments = tool('worldbank_search_documents', {
  title: 'Search World Bank Documents',
  description:
    'Search reports, country strategies, project papers and research. Supply at least one filter. Filters combine by AND, values within each by OR. Read a result with worldbank_get_document_text.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { limit: 'per_page' },
  input: z.object({
    query: z.string().optional().describe('Keywords or a quoted phrase.'),
    countries: z
      .union([
        z.string().describe('Economy or code.'),
        z.array(z.string()).describe('Economies or codes.'),
      ])
      .optional()
      .describe('Economy names, ISO2, ISO3 or regional codes (OR).'),
    page: z.number().int().positive().default(1).describe('Page number, 1-based.'),
    per_page: perPageInput(cap),
    document_types: z
      .array(z.string())
      .optional()
      .describe('Exact names from documentTypes facets.'),
    languages: z.array(z.string()).optional().describe('Exact language names, e.g. English.'),
    date_from: z.string().optional().describe('Earliest document date, inclusive YYYY-MM-DD.'),
    date_to: z.string().optional().describe('Latest document date, inclusive YYYY-MM-DD.'),
    sort: sort.optional().describe('Defaults to relevance with query, newest otherwise.'),
    include_abstract: z.boolean().default(false).describe('Return available abstracts.'),
  }),
  output: z.object({
    documents: z
      .array(
        documentRow
          .extend({
            countries: z
              .string()
              .nullable()
              .describe('Country display text, independent of code order.'),
            countryCodes: z.array(z.string()).describe('Bank codes.'),
            authors: z.array(z.string()).describe('Listed authors.'),
            abstract: z.string().nullable().optional().describe('Abstract if requested.'),
          })
          .describe('Archive record.'),
      )
      .describe('Matching records.'),
    facets: z
      .object({
        countries: facets.describe('Leading country names.'),
        documentTypes: facets.describe('Leading document types.'),
      })
      .describe('Counts across all matches.'),
  }),
  enrichment: {
    totalCount: z.number().describe('Matching records.'),
    currentPage: z.number().describe('Requested page.'),
    totalPages: z.number().describe('Pages at this size.'),
    notice: z.string().optional().describe('Filter and paging guidance.'),
    appliedFilters: z
      .object({
        query: z.string().optional().describe('Normalized query.'),
        countries: z.array(z.string()).optional().describe('Codes applied.'),
        page: z.number().describe('Page requested.'),
        perPage: z.number().describe('Page size served.'),
        requestedPerPage: z.number().optional().describe('Original size if reduced.'),
        documentTypes: z.array(z.string()).optional().describe('Exact document types.'),
        languages: z.array(z.string()).optional().describe('Languages.'),
        dateFrom: z.string().optional().describe('Earliest date.'),
        dateTo: z.string().optional().describe('Latest date.'),
        sort: sort.describe('Ordering.'),
        includeAbstract: z.boolean().describe('Abstracts requested.'),
      })
      .describe('Effective search.'),
  },
  enrichmentTrailer: {
    appliedFilters: { render: renderAppliedFilters },
  },
  errors: [
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'Invalid calendar date.',
      recovery: 'Use YYYY-MM-DD from 1000-01-01 through 9999-12-30.',
      thrownBy: 'service',
    },
    {
      reason: 'reversed_date_range',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'Reversed dates.',
      recovery: 'Put the earlier date first or omit a bound.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_country_code',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'Invalid country.',
      recovery: 'Use an economy name, ISO2 or ISO3 code.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'Invalid search syntax.',
      recovery: 'Use plain words or a balanced quoted phrase.',
      thrownBy: 'service',
    },
    {
      reason: 'page_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'Offset exceeds 100,000.',
      recovery: 'Lower page or narrow the filters.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Search unavailable.',
      recovery: 'Retry shortly or simplify the search.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'Search timed out.',
      recovery: 'Narrow the search and retry shortly.',
      thrownBy: 'service',
      retryable: true,
    },
    {
      reason: 'invalid_document_type',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'Invalid type.',
      recovery: 'Supply nonblank names individually without carets.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'Invalid language.',
      recovery: 'Supply nonblank language names individually without carets.',
    },
    {
      reason: 'missing_filter',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'No filter.',
      recovery: 'Supply keywords, a country, dates, type or language.',
    },
  ],
  async handler(input, ctx) {
    const call = withCallDeadline(ctx);
    const dates = dateRange(input.date_from, input.date_to);
    const query = searchQuery(input.query);
    const documentTypes = normalizeDocumentTypes(input.document_types ?? []);
    const languages = [...new Set(input.languages?.map((x) => x.trim()))];
    if (languages.some((x) => !x || x.includes('^')))
      throw ctx.fail('invalid_language', 'A language is blank or contains a caret.');
    const size = resolvePerPage(
      { tool: 'worldbank_search_documents', cap, perPage: input.per_page },
      ctx,
    );
    const offset = searchOffset(input.page, size.served);
    const { codes, notices } = await resolvePortfolioCountries(input.countries ?? [], call);
    if (
      !query &&
      !documentTypes.length &&
      !languages.length &&
      !codes.length &&
      !dates.dateFrom &&
      !dates.dateTo
    )
      throw ctx.fail('missing_filter', 'Provide at least one search filter.');
    const order = input.sort ?? (query ? 'relevance' : 'newest');
    const { documents, total, facets } = await getDocumentsService().searchDocuments(
      {
        ...dates,
        ...(query && { query }),
        countries: codes,
        documentTypes,
        languages,
        sort: order,
        includeAbstract: input.include_abstract,
        offset,
        rows: size.served,
      },
      call,
    );
    const pages = Math.max(1, Math.ceil(total / size.served));
    if (!total)
      notices.push(
        query && isExclusionOnlyQuery(query)
          ? 'Include a positive term or omit query.'
          : 'No documents matched. Use exact case-sensitive language and document type names from a broader search’s facets, or widen the date range.',
      );
    else if (input.page > pages)
      notices.push(
        pagePastEndNotice({
          noun: ['document', 'documents'],
          page: input.page,
          pages,
          perPage: size.served,
          total,
        }),
      );
    const reduced = pageSizeReducedNotice({ ...size, page: input.page, pages });
    if (reduced) notices.push(reduced);
    ctx.enrich({
      totalCount: total,
      currentPage: input.page,
      totalPages: pages,
      appliedFilters: {
        ...dates,
        ...(query && { query }),
        ...(codes.length && { countries: codes }),
        ...(documentTypes.length && { documentTypes }),
        ...(languages.length && { languages }),
        sort: order,
        includeAbstract: input.include_abstract,
        page: input.page,
        perPage: size.served,
        ...(reduced && { requestedPerPage: size.requested }),
      },
    });
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { documents, facets };
  },
  format: (r) => {
    const lines = ['# World Bank Documents'];
    for (const doc of r.documents) {
      lines.push(
        ...documentLines(doc),
        `- Countries: ${escapeMarkdownInline(doc.countries ?? 'null')} | Codes: ${doc.countryCodes.map(escapeMarkdownInline).join(', ')}`,
        `- Authors: ${doc.authors.map(escapeMarkdownInline).join(' · ')}`,
      );
      if (doc.abstract !== undefined)
        lines.push(`- Abstract: ${escapeMarkdownInline(doc.abstract ?? 'null')}`);
    }
    for (const [label, items] of Object.entries(r.facets))
      lines.push(
        `\n**${label}:** ${items.map((item) => `${escapeMarkdownInline(item.name)} (${item.count})`).join(' · ') || 'none'}`,
      );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
