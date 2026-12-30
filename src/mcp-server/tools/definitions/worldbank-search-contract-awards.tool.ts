/**
 * @fileoverview Browse Investment Project Financing contract awards by supplier and project.
 * @module mcp-server/tools/definitions/worldbank-search-contract-awards.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { pagePastEndNotice } from '@/mcp-server/tools/page-past-end-notice.js';
import { pageSizeReducedNotice } from '@/mcp-server/tools/page-size-reduced-notice.js';
import { perPageInput, resolvePerPage } from '@/mcp-server/tools/per-page.js';
import { withCallDeadline } from '@/services/call-deadline.js';
import { contractAwards } from '@/services/finances/contract-awards.js';
import { MAX_PROJECT_IDS, normalizeProjectIds } from '@/services/project-ids.js';
import { resolvePortfolioCountries } from '@/services/projects/resolve-portfolio-countries.js';
import { MAX_CONTRACT_AWARDS_PER_PAGE } from '@/services/response-budget.js';

const countries = z
  .union([
    z.string().describe('One or more countries.'),
    z.array(z.string()).describe('Country list.'),
  ])
  .optional();
const field = (description: string) => z.string().nullable().describe(description);
const text = (value: string | null) => escapeMarkdownInline(value ?? 'null');

/** The ledger repeats the full award for some joint venture members. Keep every supplier. */
export const worldbankSearchContractAwards = tool('worldbank_search_contract_awards', {
  title: 'Search World Bank Contract Awards',
  description:
    'Borrower-reported Investment Project Financing awards since FY2020. Supply at least one filter. Fields combine by AND, list entries by OR. Joint ventures may repeat the full USD amount for each supplier. Group by contractNumber before totaling.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { limit: 'per_page' },
  input: z.object({
    project_ids: z
      .array(
        z
          .string()
          .regex(/^\s*[Pp][0-9]{6}\s*$/)
          .describe('Project ID.'),
      )
      .max(MAX_PROJECT_IDS)
      .optional()
      .describe('Project IDs from worldbank_search_projects.'),
    countries: countries.describe(
      'Borrower country names or codes as in worldbank_search_projects.',
    ),
    supplier_countries: countries.describe('Supplier country names or codes.'),
    supplier: z
      .string()
      .optional()
      .describe('Case-insensitive name fragment without %, _, [ or ].'),
    fiscal_years: z
      .array(z.number().int().min(2020).max(9999))
      .optional()
      .describe('World Bank fiscal years.'),
    min_amount: z.number().nonnegative().optional().describe('Inclusive USD minimum.'),
    page: z.number().int().positive().default(1).describe('Page, starting at 1.'),
    per_page: perPageInput(MAX_CONTRACT_AWARDS_PER_PAGE),
  }),
  output: z.object({
    awards: z
      .array(
        z
          .object({
            contractNumber: z.string().describe('World Bank contract number.'),
            description: field('Contract scope.'),
            signingDate: field('Signing date.'),
            fiscalYear: z.number().nullable().describe('Fiscal year.'),
            category: field('Procurement category.'),
            method: field('Procurement method.'),
            reviewType: field('Review type.'),
            supplier: field('Awardee.'),
            supplierCountry: field('Supplier country.'),
            amountUsd: z.number().nullable().describe('Reported amount in USD.'),
            projectId: field('Project ID.'),
            projectName: field('Project title.'),
            asOf: field('Ledger date.'),
          })
          .describe('Supplier row.'),
      )
      .describe('Finances One awards.'),
  }),
  enrichment: {
    appliedFilters: z
      .object({
        projectIds: z.array(z.string()).optional().describe('Project IDs.'),
        countries: z.array(z.string()).optional().describe('Borrower codes.'),
        supplierCountries: z.array(z.string()).optional().describe('Supplier codes.'),
        supplier: z.string().optional().describe('Supplier substring.'),
        fiscalYears: z.array(z.number()).optional().describe('Fiscal years.'),
        minAmount: z.number().optional().describe('Minimum USD.'),
        perPage: z.number().describe('Page size.'),
        requestedPerPage: z.number().optional().describe('Before reduction.'),
      })
      .describe('Filters applied.'),
    currentPage: z.number().describe('Page.'),
    totalPages: z.number().describe('Pages.'),
    totalCount: z.number().describe('Matching supplier rows.'),
    notice: z.string().optional().describe('Coverage and paging.'),
  },
  enrichmentTrailer: {
    appliedFilters: {
      render: (f) =>
        `**Applied Filters:** ${Object.entries(f)
          .map(
            ([name, value]) =>
              `${name}=${escapeMarkdownInline(Array.isArray(value) ? value.join(', ') : String(value))}`,
          )
          .join(' · ')}`,
    },
    notice: { render: (value) => (value ? `**Notice:** ${escapeMarkdownInline(value)}` : '') },
  },
  errors: [
    {
      reason: 'missing_filter',
      severity: 'notice',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No filters remain.',
      recovery: 'Set a supplier, project, country, fiscal year or amount.',
    },
    {
      reason: 'invalid_filter',
      severity: 'notice',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Supplier contains wildcards.',
      recovery: 'Use literal text without %, _, [ or ].',
    },
    {
      reason: 'invalid_country_code',
      severity: 'notice',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'Unknown country or aggregate.',
      recovery: 'Use economy codes from worldbank_list_countries instead.',
    },
    {
      reason: 'page_out_of_range',
      severity: 'notice',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Offset exceeds the paging range.',
      recovery: 'Lower page or reduce per_page and retry.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Ledger or country listing unavailable.',
      recovery: 'Retry the lookup with fewer filters.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      retryable: true,
      when: 'The lookup timed out.',
      recovery: 'Retry with a narrower search.',
    },
  ],
  async handler(input, ctx) {
    const call = withCallDeadline(ctx);
    const size = resolvePerPage(
      {
        tool: 'worldbank_search_contract_awards',
        cap: MAX_CONTRACT_AWARDS_PER_PAGE,
        perPage: input.per_page,
      },
      ctx,
    );
    const skip = (input.page - 1) * size.served;
    if (!Number.isSafeInteger(skip) || skip > 2147483647)
      throw ctx.fail('page_out_of_range', 'Page offset exceeds the supported integer range.');
    const supplier = input.supplier?.trim() || undefined;
    if (supplier && /[%_[\]]/.test(supplier))
      throw ctx.fail('invalid_filter', 'Use a literal supplier name fragment.');
    const projectIds = input.project_ids?.length ? normalizeProjectIds(input.project_ids) : [];
    const fiscalYears = [...new Set(input.fiscal_years)];
    const [buyers, suppliers] = await Promise.all([
      resolvePortfolioCountries(input.countries ?? [], call),
      resolvePortfolioCountries(input.supplier_countries ?? [], call),
    ]);
    if (
      !projectIds.length &&
      !buyers.codes.length &&
      !suppliers.codes.length &&
      !supplier &&
      !fiscalYears.length &&
      input.min_amount === undefined
    )
      throw ctx.fail('missing_filter', 'Supply at least one awards filter.');
    const { count, data } = await contractAwards(
      {
        projectIds,
        countries: buyers.codes,
        supplierCountries: suppliers.codes,
        supplier,
        fiscalYears,
        minAmount: input.min_amount,
      },
      size.served,
      skip,
      call,
    );
    const pages = Math.max(1, Math.ceil(count / size.served));
    const notices = [...buyers.notices, ...suppliers.notices];
    if (!count)
      notices.push('No supplier rows match all filters. Broaden the search within FY2020 onward.');
    else if (input.page > pages)
      notices.push(
        pagePastEndNotice({
          noun: ['supplier row', 'supplier rows'],
          page: input.page,
          pages,
          perPage: size.served,
          total: count,
        }),
      );
    const reduced = pageSizeReducedNotice({ ...size, page: input.page, pages });
    if (reduced) notices.push(reduced);
    ctx.enrich({
      appliedFilters: {
        ...(projectIds.length && { projectIds }),
        ...(buyers.codes.length && { countries: buyers.codes }),
        ...(suppliers.codes.length && { supplierCountries: suppliers.codes }),
        ...(supplier && { supplier }),
        ...(fiscalYears.length && { fiscalYears }),
        ...(input.min_amount !== undefined && { minAmount: input.min_amount }),
        perPage: size.served,
        ...(reduced && { requestedPerPage: size.requested }),
      },
      currentPage: input.page,
      totalPages: pages,
      totalCount: count,
    });
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { awards: data };
  },
  format: ({ awards }) => [
    {
      type: 'text',
      text: [
        '# World Bank Contract Awards',
        ...awards.map(
          (a) =>
            `- **contractNumber:** ${text(a.contractNumber)} · **description:** ${text(a.description)} · **signingDate:** ${text(a.signingDate)} · **fiscalYear:** ${a.fiscalYear} · **category:** ${text(a.category)} · **method:** ${text(a.method)} · **reviewType:** ${text(a.reviewType)} · **supplier:** ${text(a.supplier)} · **supplierCountry:** ${text(a.supplierCountry)} · **amountUsd:** ${a.amountUsd} · **projectId:** ${text(a.projectId)} · **projectName:** ${text(a.projectName)} · **asOf:** ${text(a.asOf)}`,
        ),
      ].join('\n'),
    },
  ],
});
