/**
 * @fileoverview Tests for worldbank_get_project_documents — schema constraints
 * (1–100 IDs, no `/i` flag, flat root), normalization, error/recovery contracts
 * on both surfaces, empty/past-end/clamped notices, sparse rendering, and
 * hostile markdown escaping.
 * @module tests/tools/worldbank-get-project-documents.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { worldbankGetProjectDocuments } from '@/mcp-server/tools/definitions/worldbank-get-project-documents.tool.js';
import { DOCUMENTS_TIMEOUT_HINT } from '@/services/documents/documents-service.js';
import type { ProjectDocument } from '@/services/documents/types.js';

vi.mock('@/services/documents/documents-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/documents/documents-service.js')>()),
  getDocumentsService: vi.fn(),
  initDocumentsService: vi.fn(),
}));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiBaseUrl: 'https://api.worldbank.org/v2',
    pipBaseUrl: 'https://api.worldbank.org/pip/v1',
    projectsBaseUrl: 'https://search.worldbank.org/api/v3',
    documentsBaseUrl: 'https://search.worldbank.org/api/v3',
    defaultPerPage: 50,
    clampLimits: true,
    catalogCacheTtlMs: 60_000,
  }),
}));

const sampleDocs: ProjectDocument[] = [
  {
    id: null,
    language: null,
    pdfUrl: null,
    projectIds: ['P146330'],
    date: '2025-02-18',
    type: 'Project Paper',
    reportNumber: 'RES00735',
    title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
    url: 'https://documents.worldbank.org/curated/en/099021825165528011/P14633011975030b3189831f4e37d0adbb0',
  },
  {
    id: null,
    language: null,
    pdfUrl: null,
    projectIds: ['P146330', 'P166075'],
    date: '2024-12-02',
    type: 'Project Paper',
    reportNumber: null,
    title: 'Multi-Project Paper without report number',
    url: 'https://documents.worldbank.org/curated/en/099120224072031864/P1463301da431f0511a37a169d96d232866',
  },
];

const sparseDoc: ProjectDocument = {
  id: null,
  language: null,
  pdfUrl: null,
  projectIds: [],
  date: null,
  type: null,
  reportNumber: null,
  title: null,
  url: null,
};

async function stubService(result: Record<string, unknown> = {}) {
  const { getDocumentsService } = await import('@/services/documents/documents-service.js');
  const getProjectDocuments = vi.fn().mockImplementation(async (opts: { perPage: number }) => ({
    documents: [],
    total: 0,
    page: 1,
    pages: 1,
    perPage: opts.perPage,
    ...result,
  }));
  vi.mocked(getDocumentsService).mockReturnValue({ getProjectDocuments } as never);
  return getProjectDocuments;
}

async function stubServiceError(
  code: JsonRpcErrorCode,
  message: string,
  reason: string,
  data: Record<string, unknown> = {},
) {
  const { getDocumentsService } = await import('@/services/documents/documents-service.js');
  vi.mocked(getDocumentsService).mockReturnValue({
    getProjectDocuments: vi
      .fn()
      .mockRejectedValue(new McpError(code, message, { reason, ...data })),
  } as never);
}

function textOf(result: { content: Array<{ type: string; text?: string }> }) {
  return result.content.map((block) => block.text ?? '').join('\n');
}

describe('worldbankGetProjectDocuments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ─── Schema shape ──────────────────────────────────────────────────────────

  it('publishes a flat input root and a flagless case-insensitive project_ids pattern', () => {
    const schema = z.toJSONSchema(worldbankGetProjectDocuments.input) as {
      type?: string;
      anyOf?: unknown;
      oneOf?: unknown;
      allOf?: unknown;
      properties?: {
        project_ids?: { minItems?: number; maxItems?: number; items?: { pattern?: string } };
      };
    };
    expect(schema.type).toBe('object');
    expect(schema.anyOf).toBeUndefined();
    expect(schema.oneOf).toBeUndefined();
    expect(schema.allOf).toBeUndefined();
    expect(schema.properties?.project_ids?.minItems).toBe(1);
    expect(schema.properties?.project_ids?.maxItems).toBe(100);
    expect(schema.properties?.project_ids?.items?.pattern).toBe('^\\s*[Pp][0-9]{6}\\s*$');
  });

  // ─── Happy path & normalization ────────────────────────────────────────────

  it('normalizes project_ids and document_types and renders all fields on both surfaces', async () => {
    const fetchDocs = await stubService({ documents: sampleDocs, total: 3, page: 1, pages: 2 });
    const result = await runToolContract(worldbankGetProjectDocuments, {
      project_ids: [' p146330 ', 'P166075', 'P146330'],
      document_types: ['Project Paper', ' Project Paper '],
      page: 1,
      per_page: 2,
    });

    expect(result.isError).toBeFalsy();
    expect(fetchDocs.mock.calls[0]?.[0]).toEqual({
      projectIds: ['P146330', 'P166075'],
      documentTypes: ['Project Paper'],
      page: 1,
      perPage: 2,
    });
    expect(result.structuredContent).toEqual({
      documents: sampleDocs,
      appliedFilters: {
        projectIds: ['P146330', 'P166075'],
        documentTypes: ['Project Paper'],
        page: 1,
        perPage: 2,
      },
      totalCount: 3,
      currentPage: 1,
      totalPages: 2,
    });

    const text = textOf(result);
    expect(text).toContain('# World Bank Project Documents');
    expect(text).toContain(
      '- **title:** Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
    );
    expect(text).toContain(
      '- **projectIds:** P146330 | **date:** 2025-02-18 | **type:** Project Paper | **reportNumber:** RES00735',
    );
    expect(text).toContain(
      '- **url:** [https://documents.worldbank.org/curated/en/099021825165528011/P14633011975030b3189831f4e37d0adbb0](<https://documents.worldbank.org/curated/en/099021825165528011/P14633011975030b3189831f4e37d0adbb0>)',
    );
    expect(text).toContain('**projectIds:** P146330, P166075');
    expect(text).toContain('**reportNumber:** null');
    expect(text).toContain(
      '**Applied Filters:** project_ids=P146330, P166075, document_types=Project Paper, page=1, per_page=2',
    );
  });

  it('treats document_types: [] as unset and supports the limit alias for per_page', async () => {
    const fetchDocs = await stubService({ documents: [sampleDocs[0]!], total: 1 });
    const result = await runToolContract(worldbankGetProjectDocuments, {
      project_ids: ['P146330'],
      document_types: [],
      limit: 15,
    } as never);

    expect(result.isError).toBeFalsy();
    expect(fetchDocs.mock.calls[0]?.[0]).toEqual({
      projectIds: ['P146330'],
      page: 1,
      perPage: 15,
    });
    expect(result.structuredContent).not.toHaveProperty('appliedFilters.documentTypes');
    expect(textOf(result)).not.toContain('document_types=');
    expect(textOf(result)).toContain('per_page=15');
  });

  it('renders sparse documents explicitly without fabricating missing values', async () => {
    await stubService({ documents: [sparseDoc], total: 1 });
    const result = await runToolContract(worldbankGetProjectDocuments, {
      project_ids: ['P146330'],
    });

    expect(result.structuredContent).toMatchObject({ documents: [sparseDoc] });
    const text = textOf(result);
    expect(text).toContain('- **title:** null');
    expect(text).toContain(
      '- **projectIds:** none | **date:** null | **type:** null | **reportNumber:** null',
    );
    expect(text).toContain('- **url:** null');
  });

  it('renders slugless v3 https:// document URLs cleanly on both surfaces', async () => {
    const v3Doc: ProjectDocument = {
      id: '40111842',
      language: null,
      pdfUrl: null,
      projectIds: ['P146330'],
      date: '2026-06-24',
      type: 'Project Paper',
      reportNumber: 'RES01914',
      title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
      url: 'https://documents.worldbank.org/curated/en/099062426093036445',
    };
    await stubService({ documents: [v3Doc], total: 1 });
    const result = await runToolContract(worldbankGetProjectDocuments, {
      project_ids: ['P146330'],
      document_types: ['Project Paper'],
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ documents: [v3Doc], totalCount: 1 });
    expect(textOf(result)).toContain(
      '- **url:** [https://documents.worldbank.org/curated/en/099062426093036445](<https://documents.worldbank.org/curated/en/099062426093036445>)',
    );
  });

  // ─── Notices: empty, past-end, clamped ─────────────────────────────────────

  it('emits a type-specific empty notice when document_types matched nothing', async () => {
    await stubService({ documents: [], total: 0 });
    const result = await runToolContract(worldbankGetProjectDocuments, {
      project_ids: ['P146330'],
      document_types: ['project paper'],
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      documents: [],
      totalCount: 0,
      notice: expect.stringContaining('exact and case-sensitive'),
    });
    const text = textOf(result);
    expect(text).toContain('No documents returned.');
    expect(text).toContain('**Notice:** No documents matched project_ids (P146330)');
  });

  it('emits an unfiltered empty notice when no documents exist for the project IDs', async () => {
    await stubService({ documents: [], total: 0 });
    const result = await runToolContract(worldbankGetProjectDocuments, {
      project_ids: ['P999999'],
    });

    expect(result.structuredContent).toMatchObject({
      documents: [],
      totalCount: 0,
      notice:
        'No disclosed documents found for project_ids (P999999). Verify the project IDs with worldbank_search_projects.',
    });
    expect(textOf(result)).toContain('Verify the project IDs with worldbank_search_projects.');
  });

  it('emits a past-end notice combined with a clamp notice when both apply', async () => {
    await stubService({ documents: [], total: 3, page: 3, pages: 1, perPage: 1000 });
    const result = await runToolContract(worldbankGetProjectDocuments, {
      project_ids: ['P146330'],
      page: 3,
      per_page: 2000,
    });

    expect(result.structuredContent).toMatchObject({
      documents: [],
      totalCount: 3,
      currentPage: 3,
      totalPages: 1,
      appliedFilters: { projectIds: ['P146330'], page: 3, perPage: 1000, requestedPerPage: 2000 },
      notice:
        'Page 3 is past the end of the results — 3 documents span 1 page at per_page=1000. Keep the same filters and request page 1. per_page=2000 was reduced to 1000, the maximum page size. totalPages counts pages of 1000.',
    });
    const text = textOf(result);
    expect(text).toContain('Page 3 is past the end of the results');
    expect(text).toContain('per_page=1000 (requested 2000)');
  });

  // ─── Pre-request validation & domain error contracts ───────────────────────

  it.each([
    ['empty project_ids', { project_ids: [] }],
    ['101 project_ids', { project_ids: Array.from({ length: 101 }, (_, i) => `P${100000 + i}`) }],
    ['malformed project_id', { project_ids: ['BAD123'] }],
    ['caret-joined project_id', { project_ids: ['P146330^P161885'] }],
    ['5-digit project_id', { project_ids: ['P14633'] }],
    ['7-digit project_id', { project_ids: ['P1463300'] }],
    ['page 0', { project_ids: ['P146330'], page: 0 }],
    ['per_page 0', { project_ids: ['P146330'], per_page: 0 }],
  ])('rejects invalid input (%s) before calling the service', async (_label, input) => {
    const fetchDocs = await stubService();
    const result = await runToolContract(worldbankGetProjectDocuments, input as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(fetchDocs).not.toHaveBeenCalled();
  });

  it.each(['', '   ', 'Project Paper^Procurement Plan'])(
    'reports invalid_document_type for %j with recovery on both surfaces',
    async (badType) => {
      const fetchDocs = await stubService();
      const result = await runToolContract(worldbankGetProjectDocuments, {
        project_ids: ['P146330'],
        document_types: [badType],
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_document_type',
            retryable: false,
            recovery: {
              hint: 'Send each nonblank document type in its own array element, without caret separators.',
            },
          },
        },
      });
      const text = textOf(result);
      expect(text).toContain('reason invalid_document_type');
      expect(text).toContain('Send each nonblank document type');
      expect(fetchDocs).not.toHaveBeenCalled();
    },
  );

  it('forwards page_out_of_range from the service with its contract recovery on both surfaces', async () => {
    await stubServiceError(
      JsonRpcErrorCode.ValidationError,
      'Page 102 at 1000 results per page starts past the 100,000-result offset.',
      'page_out_of_range',
      { page: 102, perPage: 1000, retryable: false },
    );

    const result = await runToolContract(worldbankGetProjectDocuments, {
      project_ids: ['P146330'],
      page: 102,
      per_page: 1000,
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'page_out_of_range',
          page: 102,
          perPage: 1000,
          retryable: false,
          recovery: { hint: expect.stringContaining('Lower the page number') },
        },
      },
    });
    expect(textOf(result)).toContain('reason page_out_of_range · not retryable');
  });

  it.each([
    [
      'HTTP 429',
      'The World Bank Documents & Reports API answered HTTP 429.',
      { status: 429, retryable: true },
    ],
    [
      'HTTP 500',
      'The World Bank Documents & Reports API answered HTTP 500.',
      { status: 500, retryable: true },
    ],
    [
      'HTML-200',
      'The World Bank Documents & Reports API returned an HTML error page — likely rate-limited or temporarily unavailable.',
      { retryable: true },
    ],
  ])(
    'forwards transient upstream_unavailable (%s) with retryable=true and contract retry recovery on both surfaces',
    async (_label, message, data) => {
      await stubServiceError(
        JsonRpcErrorCode.ServiceUnavailable,
        message,
        'upstream_unavailable',
        data,
      );

      const result = await runToolContract(worldbankGetProjectDocuments, {
        project_ids: ['P146330'],
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_unavailable',
            ...data,
            recovery: { hint: expect.stringContaining('Retry the same request once') },
          },
        },
      });
      expect(textOf(result)).toContain('reason upstream_unavailable · retryable');
    },
  );

  it.each([400, 404])(
    'forwards non-transient HTTP %i upstream_unavailable with retryable=false and preserves its non-retry recovery hint',
    async (status) => {
      const nonRetryHint =
        'Check project_ids and document_types values, or verify the World Bank Documents & Reports API endpoint.';
      await stubServiceError(
        JsonRpcErrorCode.ServiceUnavailable,
        `The World Bank Documents & Reports API answered HTTP ${status}.`,
        'upstream_unavailable',
        { status, retryable: false, recovery: { hint: nonRetryHint } },
      );

      const result = await runToolContract(worldbankGetProjectDocuments, {
        project_ids: ['P146330'],
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_unavailable',
            status,
            retryable: false,
            recovery: { hint: nonRetryHint },
          },
        },
      });
      const text = textOf(result);
      expect(text).toContain(`Recovery: ${nonRetryHint}`);
      expect(text).not.toContain('Retry the same request once');
      expect(text).toContain('reason upstream_unavailable · not retryable');
    },
  );

  it('bubbles upstream_timeout from the service with retryable flag and recovery on both surfaces', async () => {
    await stubServiceError(
      JsonRpcErrorCode.Timeout,
      "The World Bank Documents & Reports API did not complete the request within the call's 50 s deadline.",
      'upstream_timeout',
      { retryable: true, budgetMs: 50_000, recovery: { hint: DOCUMENTS_TIMEOUT_HINT } },
    );

    const result = await runToolContract(worldbankGetProjectDocuments, {
      project_ids: ['P146330'],
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'upstream_timeout',
          retryable: true,
          recovery: { hint: DOCUMENTS_TIMEOUT_HINT },
        },
      },
    });
    expect(textOf(result)).toContain('reason upstream_timeout · retryable');
  });

  // ─── Hostile markdown escaping ─────────────────────────────────────────────

  it('escapes hostile markdown in format() and custom enrichment trailers', () => {
    const raw = 'name | #\n`code` <b>x</b>\n[ref]: /target\n[ref]';
    const escaped = 'name \\| \\#\\\n\\`code\\` \\<b>x\\</b>\\\n\\[ref\\]: /target\\\n\\[ref\\]';

    const formatted = worldbankGetProjectDocuments.format!({
      documents: [
        {
          id: null,
          language: null,
          pdfUrl: null,
          projectIds: [raw],
          date: raw,
          type: raw,
          reportNumber: raw,
          title: raw,
          url: 'https://example.com/[doc]?q=<x>&literal=&copy;',
        },
      ],
    })
      .map((b) => ('text' in b ? b.text : ''))
      .join('\n');

    expect(formatted.split(escaped).length - 1).toBe(5);
    expect(formatted).toContain(
      '- **url:** [https://example.com/\\[doc\\]?q=\\<x>&literal=\\&copy;](<https://example.com/[doc]?q=\\<x\\>&literal=\\&copy;>)',
    );
    expect(worldbankGetProjectDocuments.enrichmentTrailer?.notice?.render?.(raw)).toBe(
      `**Notice:** ${escaped}`,
    );
    const renderedFilters = worldbankGetProjectDocuments.enrichmentTrailer!.appliedFilters!.render!(
      {
        projectIds: [raw],
        documentTypes: [raw],
        page: 1,
        perPage: 1000,
        requestedPerPage: 2000,
      },
    );
    expect(renderedFilters).toContain(`project_ids=${escaped}, document_types=${escaped}`);
    expect(renderedFilters).toMatch(/per_page=1000 \(requested 2000\)$/);
  });
});
