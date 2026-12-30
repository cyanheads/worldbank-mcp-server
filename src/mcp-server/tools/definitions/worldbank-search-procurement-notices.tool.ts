/**
 * @fileoverview Search World Bank procurement notices by deadline and project.
 * @module mcp-server/tools/definitions/worldbank-search-procurement-notices.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { pagePastEndNotice } from '@/mcp-server/tools/page-past-end-notice.js';
import { pageSizeReducedNotice } from '@/mcp-server/tools/page-size-reduced-notice.js';
import { perPageInput, resolvePerPage } from '@/mcp-server/tools/per-page.js';
import { renderAppliedFilters } from '@/mcp-server/tools/render-applied-filters.js';
import { withCallDeadline } from '@/services/call-deadline.js';
import { dateRange, searchOffset, searchQuery } from '@/services/documents/search-filters.js';
import { noticeTypes, procurementNotices } from '@/services/procurement/procurement-notices.js';
import { MAX_PROJECT_IDS, normalizeProjectIds } from '@/services/project-ids.js';
import { resolvePortfolioCountries } from '@/services/projects/resolve-portfolio-countries.js';
import { isExclusionOnlyQuery } from '@/services/projects/search-query.js';

const cap = 1000;
const field = (label: string) => z.string().nullable().describe(label);
const literal = (value: string | null) => escapeMarkdownInline(value ?? 'null');

/** Search upcoming deadlines or published project history, including contract awards. */
export const worldbankSearchProcurementNotices = tool('worldbank_search_procurement_notices', {
  title: 'Search World Bank Procurement Notices',
  description:
    'Find tenders by deadline, soonest first. Defaults to today (UTC) onward. Check the notice for local time and eligibility. Project IDs without dates include awards and past notices, newest publication first.',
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
    project_ids: z
      .array(z.string().regex(/^\s*[Pp][0-9]{6}\s*$/))
      .max(MAX_PROJECT_IDS)
      .optional()
      .describe('Project IDs from worldbank_search_projects (OR).'),
    notice_types: z
      .array(z.enum(noticeTypes))
      .optional()
      .describe(
        'Notice types (OR). Awards have no deadline, so supply project_ids to include them.',
      ),
    deadline_from: z.string().optional().describe('Earliest deadline, inclusive YYYY-MM-DD.'),
    deadline_to: z
      .string()
      .optional()
      .describe('Latest deadline, inclusive YYYY-MM-DD. A past date alone searches history.'),
    include_details: z.boolean().default(false).describe('Include notice text and contacts.'),
  }),
  output: z.object({
    notices: z
      .array(
        z
          .object({
            id: z.string().describe('Notice ID.'),
            type: field('Notice type.'),
            description: field('Bid description.'),
            referenceNumber: field('Bid reference.'),
            procurementMethod: field('Procurement method.'),
            projectId: field('Project ID.'),
            projectName: field('Project name.'),
            country: field('Project country.'),
            publishedDate: field('Published YYYY-MM-DD.'),
            deadlineDate: field('Deadline YYYY-MM-DD.'),
            deadlineTime: field('Published time, zone unspecified.'),
            language: field('Notice language.'),
            url: z.string().describe('Notice link.'),
            text: field('Bidder instructions.').optional(),
            contact: z
              .object({
                organization: field('Organization.'),
                name: field('Contact.'),
                address: field('Address.'),
                email: field('Email.'),
                phone: field('Phone.'),
                website: field('Website.'),
              })
              .optional()
              .describe('Published contacts.'),
          })
          .describe('Procurement notice.'),
      )
      .describe('Matching notices.'),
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
        projectIds: z.array(z.string()).optional().describe('Projects.'),
        noticeTypes: z.array(z.string()).optional().describe('Notice types.'),
        deadlineFrom: z.string().optional().describe('Earliest deadline.'),
        deadlineTo: z.string().optional().describe('Latest deadline.'),
        includeDetails: z.boolean().describe('Details requested.'),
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
  ],
  async handler(input, ctx) {
    const call = withCallDeadline(ctx);
    const dates = dateRange(input.deadline_from, input.deadline_to);
    const query = searchQuery(input.query);
    const projectIds = input.project_ids?.length ? normalizeProjectIds(input.project_ids) : [];
    const types = [...new Set(input.notice_types)];
    const today = new Date().toISOString().slice(0, 10);
    if (!dates.dateFrom && !projectIds.length && (!dates.dateTo || dates.dateTo >= today))
      dates.dateFrom = today;
    const upcoming = !!dates.dateFrom && dates.dateFrom >= today;
    const size = resolvePerPage(
      { tool: 'worldbank_search_procurement_notices', cap, perPage: input.per_page },
      ctx,
    );
    const offset = searchOffset(input.page, size.served);
    const { codes, notices: messages } = await resolvePortfolioCountries(
      input.countries ?? [],
      call,
    );
    const { notices, total } = await procurementNotices(
      {
        ...dates,
        ...(query && { query }),
        countries: codes,
        types,
        projectIds,
        upcoming,
        includeDetails: input.include_details,
        offset,
        rows: size.served,
      },
      call,
    );
    const pages = Math.max(1, Math.ceil(total / size.served));
    if (!total)
      messages.push(
        query && isExclusionOnlyQuery(query)
          ? 'Include a positive term or omit query.'
          : 'No matching notices. Widen the filters. For awards without deadlines, supply a project ID and omit dates.',
      );
    else if (input.page > pages)
      messages.push(
        pagePastEndNotice({
          noun: ['notice', 'notices'],
          page: input.page,
          pages,
          perPage: size.served,
          total,
        }),
      );
    const reduced = pageSizeReducedNotice({ ...size, page: input.page, pages });
    if (reduced) messages.push(reduced);
    ctx.enrich({
      totalCount: total,
      currentPage: input.page,
      totalPages: pages,
      appliedFilters: {
        ...(dates.dateFrom && { deadlineFrom: dates.dateFrom }),
        ...(dates.dateTo && { deadlineTo: dates.dateTo }),
        ...(query && { query }),
        ...(codes.length && { countries: codes }),
        ...(projectIds.length && { projectIds }),
        ...(types.length && { noticeTypes: types }),
        includeDetails: input.include_details,
        page: input.page,
        perPage: size.served,
        ...(reduced && { requestedPerPage: size.requested }),
      },
    });
    if (messages.length) ctx.enrich.notice(messages.join(' '));
    return { notices };
  },
  format: (r) => {
    const lines = ['# World Bank Procurement Notices'];
    for (const row of r.notices) {
      lines.push(
        `\n## ${literal(row.id)} · ${literal(row.type)}`,
        `- Description: ${literal(row.description)}`,
        `- Reference: ${literal(row.referenceNumber)} | Method: ${literal(row.procurementMethod)}`,
        `- Project: ${literal(row.projectId)} · ${literal(row.projectName)} | Country: ${literal(row.country)}`,
        `- Published: ${literal(row.publishedDate)} | Deadline: ${literal(row.deadlineDate)} ${literal(row.deadlineTime)} | Language: ${literal(row.language)}`,
        `- Notice: ${markdownLink(row.url, row.url)}`,
      );
      if (row.contact)
        for (const [key, value] of Object.entries(row.contact)) {
          lines.push(
            `- ${key}: ${key === 'website' && value && /^https?:\/\//i.test(value) ? markdownLink(value, value) : literal(value)}`,
          );
        }
      if (row.text !== undefined) lines.push(`\n${literal(row.text)}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
