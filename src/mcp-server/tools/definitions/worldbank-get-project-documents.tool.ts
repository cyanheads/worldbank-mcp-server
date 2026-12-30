/**
 * @fileoverview List disclosed World Bank project documents (restructuring
 * papers, ISRs, procurement plans, appraisals, audits) for 1–100 project IDs
 * from the World Bank Documents & Reports (WDS) API.
 * @module mcp-server/tools/definitions/worldbank-get-project-documents.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { documentLines, documentRow } from '@/mcp-server/tools/document-row.js';
import { pagePastEndNotice } from '@/mcp-server/tools/page-past-end-notice.js';
import { pageSizeReducedNotice } from '@/mcp-server/tools/page-size-reduced-notice.js';
import { perPageInput, resolvePerPage } from '@/mcp-server/tools/per-page.js';
import { withCallDeadline } from '@/services/call-deadline.js';
import {
  DOCUMENTS_TIMEOUT_HINT,
  getDocumentsService,
  normalizeDocumentTypes,
} from '@/services/documents/documents-service.js';
import { dateRange } from '@/services/documents/search-filters.js';
import { MAX_PROJECT_IDS, normalizeProjectIds } from '@/services/project-ids.js';
import { MAX_PROJECT_DOCUMENTS_PER_PAGE } from '@/services/response-budget.js';

/** Matches a World Bank project ID (`P` + 6 digits) with optional surrounding whitespace; no `/i` flag. */
const PROJECT_ID_INPUT = /^\s*[Pp][0-9]{6}\s*$/;

export const worldbankGetProjectDocuments = tool('worldbank_get_project_documents', {
  title: 'Get World Bank Project Documents',
  description:
    'List disclosed documents for 1–100 project IDs, newest first, including restructuring papers, ISRs and procurement plans. Discover IDs with worldbank_search_projects. Search the archive with worldbank_search_documents and read text with worldbank_get_document_text.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { limit: 'per_page' },
  input: z.object({
    project_ids: z
      .array(
        z
          .string()
          .regex(
            PROJECT_ID_INPUT,
            'Each project ID must be P followed by 6 digits, such as P146330.',
          )
          .describe('World Bank project ID (P + 6 digits).'),
      )
      .min(1)
      .max(MAX_PROJECT_IDS)
      .describe('1–100 World Bank project IDs (P + 6 digits, case-insensitive), combined as OR.'),
    document_types: z
      .array(z.string().describe('Exact upstream document type name.'))
      .optional()
      .describe(
        'Optional exact, case-sensitive document types combined as OR (empty array = unset). Common values: Project Paper, Implementation Status and Results Report, Procurement Plan, Environmental Assessment, Auditing Document, Project Appraisal Document.',
      ),
    date_from: z.string().optional().describe('Earliest document date, inclusive YYYY-MM-DD.'),
    date_to: z.string().optional().describe('Latest document date, inclusive YYYY-MM-DD.'),
    page: z.number().int().min(1).default(1).describe('Page number, 1-based.'),
    per_page: perPageInput(MAX_PROJECT_DOCUMENTS_PER_PAGE),
  }),
  output: z.object({
    documents: z
      .array(documentRow.describe('A disclosed project document.'))
      .describe('Documents on this page, newest first.'),
  }),

  enrichment: {
    appliedFilters: z
      .object({
        projectIds: z.array(z.string()).describe('Normalized project IDs applied.'),
        documentTypes: z.array(z.string()).optional().describe('Document types applied.'),
        dateFrom: z.string().optional().describe('Earliest document date.'),
        dateTo: z.string().optional().describe('Latest document date.'),
        page: z.number().describe('Page requested.'),
        perPage: z.number().describe('Page size served, after any cap reduction.'),
        requestedPerPage: z
          .number()
          .optional()
          .describe('Page size requested or default; present only when reduced.'),
      })
      .describe('Filters sent upstream; omitted filters were not applied.'),
    totalCount: z.number().describe('Matching documents before pagination.'),
    currentPage: z.number().describe('Page number; past totalPages when past the end.'),
    totalPages: z.number().describe('Total pages at perPage.'),
    notice: z
      .string()
      .optional()
      .describe('Explains an empty result, a page past the end, or a reduced page size.'),
  },

  enrichmentTrailer: {
    notice: {
      render: (notice) =>
        notice === undefined ? '' : `**Notice:** ${escapeMarkdownInline(notice)}`,
    },
    appliedFilters: {
      render: (filters) =>
        `**Applied Filters:** ${[
          `project_ids=${filters.projectIds.map(escapeMarkdownInline).join(', ')}`,
          ...(filters.documentTypes === undefined
            ? []
            : [`document_types=${filters.documentTypes.map(escapeMarkdownInline).join(', ')}`]),
          ...(filters.dateFrom ? [`date_from=${filters.dateFrom}`] : []),
          ...(filters.dateTo ? [`date_to=${filters.dateTo}`] : []),
          `page=${filters.page}`,
          `per_page=${filters.perPage}${filters.requestedPerPage === undefined ? '' : ` (requested ${filters.requestedPerPage})`}`,
        ].join(', ')}`,
    },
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
      reason: 'invalid_document_type',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'A document_types entry is blank or contains a caret.',
      recovery:
        'Send each nonblank document type in its own array element, without caret separators.',
      thrownBy: 'service',
    },
    {
      reason: 'page_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'The page starts past the 100,000-result offset the Documents API serves.',
      recovery:
        'Lower the page number, or filter by document_types or fewer project_ids so matches fit inside the paged range.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The Documents API failed (rate limit, 408, 5xx, or HTML error page).',
      recovery:
        'Retry the same request once; if it keeps failing, the Documents & Reports API is unavailable.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      retryable: true,
      thrownBy: 'service',
      when: "The call's 50-second budget ran out before the Documents API answered.",
      recovery: DOCUMENTS_TIMEOUT_HINT,
    },
  ],

  async handler(input, ctx) {
    const call = withCallDeadline(ctx);
    const dates = dateRange(input.date_from, input.date_to);
    const projectIds = normalizeProjectIds(input.project_ids);
    const documentTypes = normalizeDocumentTypes(input.document_types ?? []);

    ctx.log.info('Listing World Bank project documents', {
      projectIds,
      documentTypes,
      page: input.page,
    });

    const pageSize = resolvePerPage(
      {
        tool: 'worldbank_get_project_documents',
        cap: MAX_PROJECT_DOCUMENTS_PER_PAGE,
        perPage: input.per_page,
      },
      ctx,
    );

    let result: Awaited<ReturnType<ReturnType<typeof getDocumentsService>['getProjectDocuments']>>;
    try {
      result = await getDocumentsService().getProjectDocuments(
        {
          projectIds,
          ...dates,
          ...(documentTypes.length > 0 && { documentTypes }),
          page: input.page,
          perPage: pageSize.served,
        },
        call,
      );
    } catch (err) {
      if (err instanceof McpError) {
        const reason = err.data?.reason;
        if (reason === 'page_out_of_range' || reason === 'upstream_unavailable') {
          throw ctx.fail(reason, err.message, { ...err.data });
        }
      }
      throw err;
    }

    ctx.enrich({
      appliedFilters: {
        ...dates,
        projectIds,
        ...(documentTypes.length > 0 && { documentTypes }),
        page: input.page,
        perPage: result.perPage,
        ...(result.perPage < pageSize.requested && { requestedPerPage: pageSize.requested }),
      },
      totalCount: result.total,
      currentPage: result.page,
      totalPages: result.pages,
    });

    const notices: string[] = [];
    if (result.incomplete)
      notices.push(
        'Historical coverage is incomplete. Results and totals use only the current index and may omit older agreements.',
      );
    if (result.total === 0) {
      if (dates.dateFrom || dates.dateTo) {
        notices.push(
          `No matching documents in the available records for ${dates.dateFrom ?? 'any start'} through ${dates.dateTo ?? 'any end'}. Widen the document date range.`,
        );
      } else if (result.incomplete) {
        notices.push(
          'No matching documents in the current index. Retry to check older agreements.',
        );
      } else if (documentTypes.length > 0) {
        notices.push(
          `No documents matched project_ids (${projectIds.join(', ')}) with document_types (${documentTypes.join(', ')}). Document type matching is exact and case-sensitive; omit document_types to list all disclosed documents for these projects.`,
        );
      } else {
        notices.push(
          `No disclosed documents found for project_ids (${projectIds.join(', ')}). Verify the project IDs with worldbank_search_projects.`,
        );
      }
    } else if (result.documents.length === 0) {
      notices.push(
        pagePastEndNotice({
          noun: ['document', 'documents'],
          page: result.page,
          pages: result.pages,
          perPage: result.perPage,
          total: result.total,
        }),
      );
    }

    const reduced = pageSizeReducedNotice({
      requested: pageSize.requested,
      served: result.perPage,
      page: result.page,
      pages: result.pages,
    });
    if (reduced) notices.push(reduced);
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return { documents: result.documents };
  },

  format: (result) => {
    if (result.documents.length === 0) {
      return [{ type: 'text', text: '# World Bank Project Documents\n\nNo documents returned.' }];
    }

    const lines: string[] = ['# World Bank Project Documents'];
    for (const doc of result.documents) {
      lines.push(...documentLines(doc));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
