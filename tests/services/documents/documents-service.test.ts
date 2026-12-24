/**
 * @fileoverview Tests for DocumentsService over the framework's real fetch,
 * status classification, retry loop, and call deadline, using captured live WDS
 * JSON payloads alongside edge-case, normalization, and linear-time checks.
 * @module tests/services/documents/documents-service.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createInMemoryStorage, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CALL_DEADLINE_MS,
  isCallDeadlineExceeded,
  withCallDeadline,
} from '@/services/call-deadline.js';
import {
  DOCUMENTS_TIMEOUT_HINT,
  DocumentsService,
  getDocumentsService,
  initDocumentsService,
  MAX_DOCUMENTS_OFFSET,
  normalizeDocumentTypes,
  normalizeProjectIds,
} from '@/services/documents/documents-service.js';
import { answerAfter, held } from '../../helpers/held-fetch.js';

const CONFIG = {
  apiBaseUrl: 'https://api.worldbank.org/v2',
  pipBaseUrl: 'https://api.worldbank.org/pip/v1',
  projectsBaseUrl: 'https://search.worldbank.org/api/v3',
  documentsBaseUrl: 'https://search.worldbank.org/api/v2',
  defaultPerPage: 50,
  clampLimits: true,
  catalogCacheTtlMs: 60_000,
};

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn(() => CONFIG),
}));

// ─── Captured live WDS JSON fixtures ─────────────────────────────────────────

/** Live capture: `proid=P146330&docty_exact=Project Paper` (`p146330_pp_fl.json`). */
const CAPTURE_P146330_PROJECT_PAPERS = {
  rows: 10,
  os: 0,
  page: 1,
  total: 3,
  documents: {
    D34457609: {
      id: '34457609',
      docna: {
        '0': {
          docna:
            'Disclosable Restructuring Paper -\n            NG-Electricity Transmission Project - P146330',
        },
      },
      docty: 'Project Paper',
      entityids: { entityid: '34457609' },
      repnb: 'RES00735',
      docdt: '2025-02-18T00:00:00Z',
      display_title:
        'Disclosable Restructuring Paper -\n            NG-Electricity Transmission Project - P146330',
      projectid: 'P146330',
      guid: '099021825165528011',
      url: 'http://documents.worldbank.org/curated/en/099021825165528011/P14633011975030b3189831f4e37d0adbb0',
    },
    D34431023: {
      id: '34431023',
      docna: {
        '0': {
          docna:
            'Disclosable Restructuring Paper -\n            NG-Electricity Transmission Project - P146330',
        },
      },
      docty: 'Project Paper',
      entityids: { entityid: '34431023' },
      repnb: 'RES00503',
      docdt: '2024-12-02T00:00:00Z',
      display_title:
        'Disclosable Restructuring Paper -\n            NG-Electricity Transmission Project - P146330',
      projectid: 'P146330',
      guid: '099120224072031864',
      url: 'http://documents.worldbank.org/curated/en/099120224072031864/P1463301da431f0511a37a169d96d232866',
    },
    D33871851: {
      id: '33871851',
      docna: {
        '0': {
          docna:
            'Disclosable Restructuring Paper -\n            NG-Electricity Transmission Project - P146330',
        },
      },
      docty: 'Project Paper',
      entityids: { entityid: '33871851' },
      repnb: 'RES36160',
      docdt: '2022-07-22T00:00:00Z',
      display_title:
        'Disclosable Restructuring Paper -\n            NG-Electricity Transmission Project - P146330',
      projectid: 'P146330',
      guid: '099940007222236468',
      url: 'http://documents.worldbank.org/curated/en/099940007222236468/P1463300760f6d01f096120dd391dcc9c9e',
    },
    facets: {},
  },
};

/** Live capture: `proid=P999999` (`proid_unknown.json`). */
const CAPTURE_UNKNOWN_PROJECT = {
  rows: 5,
  os: 0,
  page: 1,
  total: 0,
  documents: { facets: {} },
};

/** Live capture: `rows=2&os=0` (`page_0_2.json`). */
const CAPTURE_PAGE_1 = {
  rows: 2,
  os: 0,
  page: 1,
  total: 3,
  documents: {
    D34457609: CAPTURE_P146330_PROJECT_PAPERS.documents.D34457609,
    D34431023: CAPTURE_P146330_PROJECT_PAPERS.documents.D34431023,
    facets: {},
  },
};

/** Live capture: `rows=2&os=2` (`page_2_2.json`). */
const CAPTURE_PAGE_2 = {
  rows: 2,
  os: 2,
  page: 2,
  total: 3,
  documents: {
    D33871851: CAPTURE_P146330_PROJECT_PAPERS.documents.D33871851,
    facets: {},
  },
};

/** Live capture: `rows=2&os=4` (`page_4_2.json`) — past end. */
const CAPTURE_PAGE_3_PAST_END = {
  rows: 2,
  os: 4,
  page: 3,
  total: 3,
  documents: { facets: {} },
};

/** Live capture excerpt: `docty_exact=Project Paper^Procurement Plan` (`docty_two.json`). */
const CAPTURE_TWO_TYPES = {
  rows: 20,
  os: 0,
  page: 1,
  total: 67,
  documents: {
    D34461733: {
      id: '34461733',
      docty: 'Procurement Plan',
      repnb: 'STEP109848',
      docdt: '2025-03-03T00:00:00Z',
      display_title:
        'Nigeria - WESTERN AND CENTRAL\n            AFRICA- P146330- NG-Electricity Transmission Project -\n            Procurement Plan',
      projectid: 'P146330',
      url: 'http://documents.worldbank.org/curated/en/099030325053090273/P1463301228cd204f1b811167ac176f590c',
    },
    D34457609: CAPTURE_P146330_PROJECT_PAPERS.documents.D34457609,
    facets: {},
  },
};

/** Live capture: `os=100001` HTTP 400 body (`os_100001.json`) exposing Azure Search internals. */
const CAPTURE_OS_400_BODY = JSON.stringify({
  Debug: true,
  error:
    '400 - {"error":{"code":"InvalidRequestParameter","message":"Value must be between 0 and 100000.\\r\\nParameter name: $skip"}}',
  RequestUrl:
    'https://itsdt-externalsearchapi-prod.search.windows.net/indexes/wds/docs/search?api-version=2020-06-30-Preview',
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

const fetchMock = vi.fn<typeof fetch>();

function requestedUrl(index = 0): URL {
  return new URL(String(fetchMock.mock.calls[index]?.[0]));
}

function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  promise.then(
    (value) => Object.assign(state, { settled: true, value }),
    (error: unknown) => Object.assign(state, { settled: true, error }),
  );
  return state;
}

async function runToRejection(
  service: DocumentsService,
  opts: Parameters<DocumentsService['getProjectDocuments']>[0],
) {
  let settled = false;
  const outcome = service.getProjectDocuments(opts, createMockContext()).then(
    () => {
      settled = true;
      throw new Error('expected request to fail');
    },
    (error: unknown) => {
      settled = true;
      return error as { code: number; message: string; data: Record<string, unknown> };
    },
  );
  while (!settled) await vi.advanceTimersByTimeAsync(500);
  return outcome;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('DocumentsService', () => {
  beforeEach(() => {
    CONFIG.documentsBaseUrl = 'https://search.worldbank.org/api/v2';
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // ─── Normalization & captured payloads ─────────────────────────────────────

  it('normalizes the live P146330 Project Paper capture newest-first and skips facets', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_P146330_PROJECT_PAPERS));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    const result = await service.getProjectDocuments(
      {
        projectIds: [' p146330 ', 'P146330'],
        documentTypes: ['Project Paper'],
        page: 1,
        perPage: 10,
      },
      createMockContext(),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = requestedUrl();
    expect(url.origin + url.pathname).toBe('https://search.worldbank.org/api/v2/wds');
    expect(url.searchParams.get('format')).toBe('json');
    expect(url.searchParams.get('proid')).toBe('P146330');
    expect(url.searchParams.get('docty_exact')).toBe('Project Paper');
    expect(url.searchParams.get('srt')).toBe('docdt');
    expect(url.searchParams.get('order')).toBe('desc');
    expect(url.searchParams.get('fl')).toBe('id,projectid,docdt,docty,repnb,display_title,url');
    expect(url.searchParams.get('rows')).toBe('10');
    expect(url.searchParams.get('os')).toBe('0');

    expect(result).toEqual({
      total: 3,
      page: 1,
      pages: 1,
      perPage: 10,
      documents: [
        {
          projectIds: ['P146330'],
          date: '2025-02-18',
          type: 'Project Paper',
          reportNumber: 'RES00735',
          title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
          url: 'https://documents.worldbank.org/curated/en/099021825165528011/P14633011975030b3189831f4e37d0adbb0',
        },
        {
          projectIds: ['P146330'],
          date: '2024-12-02',
          type: 'Project Paper',
          reportNumber: 'RES00503',
          title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
          url: 'https://documents.worldbank.org/curated/en/099120224072031864/P1463301da431f0511a37a169d96d232866',
        },
        {
          projectIds: ['P146330'],
          date: '2022-07-22',
          type: 'Project Paper',
          reportNumber: 'RES36160',
          title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
          url: 'https://documents.worldbank.org/curated/en/099940007222236468/P1463300760f6d01f096120dd391dcc9c9e',
        },
      ],
    });
  });

  it('returns zero rows and never emits a facets row on an unknown project capture', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_UNKNOWN_PROJECT));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    const result = await service.getProjectDocuments(
      { projectIds: ['P999999'], page: 1, perPage: 5 },
      createMockContext(),
    );

    expect(requestedUrl().searchParams.has('docty_exact')).toBe(false);
    expect(result).toEqual({
      documents: [],
      total: 0,
      page: 1,
      pages: 1,
      perPage: 5,
    });
  });

  it('pages across captured slices (page 1, page 2, and past-end page 3 without facets)', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(CAPTURE_PAGE_1))
      .mockResolvedValueOnce(Response.json(CAPTURE_PAGE_2))
      .mockResolvedValueOnce(Response.json(CAPTURE_PAGE_3_PAST_END));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    const page1 = await service.getProjectDocuments(
      { projectIds: ['P146330'], documentTypes: ['Project Paper'], page: 1, perPage: 2 },
      createMockContext(),
    );
    const page2 = await service.getProjectDocuments(
      { projectIds: ['P146330'], documentTypes: ['Project Paper'], page: 2, perPage: 2 },
      createMockContext(),
    );
    const page3 = await service.getProjectDocuments(
      { projectIds: ['P146330'], documentTypes: ['Project Paper'], page: 3, perPage: 2 },
      createMockContext(),
    );

    expect(requestedUrl(0).searchParams.get('os')).toBe('0');
    expect(requestedUrl(1).searchParams.get('os')).toBe('2');
    expect(requestedUrl(2).searchParams.get('os')).toBe('4');

    expect(page1.documents.map((d) => d.reportNumber)).toEqual(['RES00735', 'RES00503']);
    expect(page1).toMatchObject({ total: 3, page: 1, pages: 2, perPage: 2 });
    expect(page2.documents.map((d) => d.reportNumber)).toEqual(['RES36160']);
    expect(page2).toMatchObject({ total: 3, page: 2, pages: 2, perPage: 2 });
    expect(page3.documents).toEqual([]);
    expect(page3).toMatchObject({ total: 3, page: 3, pages: 2, perPage: 2 });
  });

  it('joins multiple project_ids and document_types with ^ in first-seen order', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_TWO_TYPES));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    const result = await service.getProjectDocuments(
      {
        projectIds: ['p146330', ' P161885 ', 'P146330'],
        documentTypes: ['Project Paper', ' Procurement Plan ', 'Project Paper'],
        page: 1,
        perPage: 20,
      },
      createMockContext(),
    );

    const params = requestedUrl().searchParams;
    expect(params.get('proid')).toBe('P146330^P161885');
    expect(params.get('docty_exact')).toBe('Project Paper^Procurement Plan');
    expect(result.total).toBe(67);
    expect(result.documents.map((d) => d.type)).toEqual(['Procurement Plan', 'Project Paper']);
    expect(result.documents[0]?.title).toBe(
      'Nigeria - WESTERN AND CENTRAL AFRICA- P146330- NG-Electricity Transmission Project - Procurement Plan',
    );
  });

  it('handles sparse records, multi-project projectid lists, https URLs, and non-document metadata keys', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        rows: 10,
        os: 0,
        page: 1,
        total: 4,
        documents: {
          // Multi-project comma-separated projectid with duplicate + already-https URL
          D1: {
            id: '1',
            projectid: 'P176570, P181317, P176570, ',
            docdt: '2025-01-15T12:34:56Z',
            docty: 'Project Appraisal Document',
            repnb: 'PAD1234',
            display_title: '  Regional\t\tGrid\r\n  Expansion  ',
            url: 'https://documents.worldbank.org/curated/en/12345/pad',
          },
          // Omitted projectid and repnb (real WDS sparsity: e.g. PIDC7335)
          D2: {
            id: '2',
            docdt: '2021-06-01',
            docty: 'Project Information Document',
            display_title: 'PID without projectid or repnb',
            url: 'HTTP://documents.worldbank.org/curated/en/67890/pid',
          },
          // Completely sparse record with non-ISO date and unsafe URL scheme
          D3: {
            id: '3',
            docdt: '2020',
            docty: '   ',
            repnb: '',
            display_title: '   \n\t  ',
            url: 'javascript:alert(1)',
          },
          // Non-document metadata keys: non-empty facets, empty object, primitive, array
          facets: { docty: { 'Project Paper': 3 } },
          emptyObj: {},
          metaString: 'ignored',
          metaArray: [{ id: 'nope' }],
        },
      }),
    );

    const service = new DocumentsService({} as never, createInMemoryStorage());
    const result = await service.getProjectDocuments(
      { projectIds: ['P176570'], page: 1, perPage: 10 },
      createMockContext(),
    );

    expect(result.documents).toEqual([
      {
        projectIds: ['P176570', 'P181317'],
        date: '2025-01-15',
        type: 'Project Appraisal Document',
        reportNumber: 'PAD1234',
        title: 'Regional Grid Expansion',
        url: 'https://documents.worldbank.org/curated/en/12345/pad',
      },
      {
        projectIds: [],
        date: '2021-06-01',
        type: 'Project Information Document',
        reportNumber: null,
        title: 'PID without projectid or repnb',
        url: 'https://documents.worldbank.org/curated/en/67890/pid',
      },
      {
        projectIds: [],
        date: '2020',
        type: null,
        reportNumber: null,
        title: null,
        url: null,
      },
    ]);
  });

  it('strips a trailing slash on a custom WORLDBANK_DOCUMENTS_BASE_URL', async () => {
    CONFIG.documentsBaseUrl = 'https://proxy.example.test/api/v2/';
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_UNKNOWN_PROJECT));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    await service.getProjectDocuments(
      { projectIds: ['P146330'], page: 1, perPage: 5 },
      createMockContext(),
    );
    expect(requestedUrl().origin + requestedUrl().pathname).toBe(
      'https://proxy.example.test/api/v2/wds',
    );
  });

  // ─── Input validation & paging boundaries ──────────────────────────────────

  it('accepts 100 unique project IDs and rejects 0 or 101 IDs pre-request', async () => {
    const hundred = Array.from({ length: 100 }, (_, i) => `P${String(100000 + i)}`);
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_UNKNOWN_PROJECT));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    await service.getProjectDocuments(
      { projectIds: hundred, page: 1, perPage: 10 },
      createMockContext(),
    );
    expect(requestedUrl().searchParams.get('proid')?.split('^')).toHaveLength(100);

    await expect(
      service.getProjectDocuments({ projectIds: [], page: 1, perPage: 10 }, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_project_id', retryable: false },
    });

    const hundredOne = [...hundred, 'P999999'];
    await expect(
      service.getProjectDocuments(
        { projectIds: hundredOne, page: 1, perPage: 10 },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_project_id', retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['', ' ', 'P12345', 'P1234567', 'X146330', 'P146330^P161885', '146330'])(
    'rejects malformed project ID %j pre-request',
    (badId) => {
      expect(() => normalizeProjectIds([badId])).toThrowError(
        expect.objectContaining({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_project_id', retryable: false },
        }),
      );
    },
  );

  it.each(['', '   ', 'Project Paper^Procurement Plan', '^'])(
    'rejects blank or caret-containing document type %j pre-request',
    async (badType) => {
      const service = new DocumentsService({} as never, createInMemoryStorage());
      await expect(
        service.getProjectDocuments(
          { projectIds: ['P146330'], documentTypes: [badType], page: 1, perPage: 10 },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_document_type', retryable: false },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('treats documentTypes: [] as unset and omits docty_exact', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_UNKNOWN_PROJECT));
    const service = new DocumentsService({} as never, createInMemoryStorage());
    await service.getProjectDocuments(
      { projectIds: ['P146330'], documentTypes: [], page: 1, perPage: 10 },
      createMockContext(),
    );
    expect(requestedUrl().searchParams.has('docty_exact')).toBe(false);
    expect(normalizeDocumentTypes([])).toEqual([]);
  });

  it('clamps rows at 1000, allows offset === 100,000, and rejects offset > 100,000 pre-request', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_UNKNOWN_PROJECT));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    // Exact boundary: (101 - 1) * 1000 === 100_000 (allowed)
    const atBoundary = await service.getProjectDocuments(
      { projectIds: ['P146330'], page: 101, perPage: 2500 },
      createMockContext(),
    );
    expect(atBoundary.perPage).toBe(1000);
    expect(requestedUrl().searchParams.get('rows')).toBe('1000');
    expect(requestedUrl().searchParams.get('os')).toBe(String(MAX_DOCUMENTS_OFFSET));

    // One past boundary: (100_002 - 1) * 1 === 100_001 (rejected before fetch)
    await expect(
      service.getProjectDocuments(
        { projectIds: ['P146330'], page: 100_002, perPage: 1 },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'page_out_of_range', page: 100_002, perPage: 1, retryable: false },
    });

    // Multi-row past boundary: (102 - 1) * 1000 === 101_000 (rejected before fetch)
    await expect(
      service.getProjectDocuments(
        { projectIds: ['P146330'], page: 102, perPage: 1000 },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'page_out_of_range', page: 102, perPage: 1000, retryable: false },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ─── HTTP status classification, retries, & malformed payloads ─────────────

  it.each([429, 408, 500, 502, 503, 504])(
    'retries HTTP %i as upstream_unavailable with retryable=true without leaking body',
    async (status) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      fetchMock.mockImplementation(async () => new Response(CAPTURE_OS_400_BODY, { status }));
      const service = new DocumentsService({} as never, createInMemoryStorage());
      const error = await runToRejection(service, {
        projectIds: ['P146330'],
        page: 1,
        perPage: 10,
      });

      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({
        reason: 'upstream_unavailable',
        status,
        retryable: true,
        operation: 'World Bank Documents & Reports API request',
      });
      expect(error.data).not.toHaveProperty('recovery');
      expect(error.message).not.toMatch(/search\.windows\.net|\$skip/);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    },
  );

  it('forwards Retry-After and retryable=true on HTTP 429', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fetchMock.mockImplementation(
      async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '5' } }),
    );
    const service = new DocumentsService({} as never, createInMemoryStorage());
    const error = await runToRejection(service, {
      projectIds: ['P146330'],
      page: 1,
      perPage: 10,
    });

    expect(error.data).toMatchObject({
      reason: 'upstream_unavailable',
      status: 429,
      retryable: true,
      retryAfter: '5',
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each([400, 403, 404, 501])(
    'does not retry HTTP %i, marks retryable=false with non-retry recovery hint, and hides Azure Search internals',
    async (status) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      fetchMock.mockImplementation(async () => new Response(CAPTURE_OS_400_BODY, { status }));
      const service = new DocumentsService({} as never, createInMemoryStorage());
      const error = await runToRejection(service, {
        projectIds: ['P146330'],
        page: 1,
        perPage: 10,
      });

      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({
        reason: 'upstream_unavailable',
        status,
        retryable: false,
        recovery: {
          hint: 'Check project_ids and document_types values, or verify the World Bank Documents & Reports API endpoint.',
        },
      });
      expect(error.message).not.toMatch(/search\.windows\.net|\$skip/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('retries an HTTP 200 HTML error page as upstream_unavailable with retryable=true', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fetchMock.mockImplementation(
      async () => new Response('<!DOCTYPE html><html><body>Busy</body></html>', { status: 200 }),
    );
    const service = new DocumentsService({} as never, createInMemoryStorage());
    const error = await runToRejection(service, {
      projectIds: ['P146330'],
      page: 1,
      perPage: 10,
    });

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'upstream_unavailable', retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['non-JSON', 'not json at all'],
    ['missing documents object', JSON.stringify({ total: 1 })],
    ['array documents', JSON.stringify({ total: 1, documents: [] })],
    ['non-numeric total', JSON.stringify({ total: 'undefined', documents: {} })],
    ['negative total', JSON.stringify({ total: -1, documents: {} })],
  ])('fails fast with SerializationError on %s without retrying', async (_label, body) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    await expect(
      service.getProjectDocuments(
        { projectIds: ['P146330'], page: 1, perPage: 10 },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.SerializationError });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ─── Call deadline & AbortSignal ───────────────────────────────────────────

  it('holds a stalled request to the 50 s call deadline and expires as upstream_timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let inFlight: AbortSignal | undefined;
    fetchMock.mockImplementation((_url, init) => {
      inFlight = init?.signal ?? undefined;
      return held(init);
    });

    const service = new DocumentsService({} as never, createInMemoryStorage());
    const outcome = track(
      service.getProjectDocuments(
        { projectIds: ['P146330'], page: 1, perPage: 10 },
        createMockContext(),
      ),
    );

    await vi.advanceTimersByTimeAsync(CALL_DEADLINE_MS - 1);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(outcome.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: expect.stringContaining('World Bank Documents & Reports API'),
      data: {
        reason: 'upstream_timeout',
        retryable: true,
        budgetMs: CALL_DEADLINE_MS,
        recovery: { hint: DOCUMENTS_TIMEOUT_HINT },
      },
    });
    expect(isCallDeadlineExceeded(outcome.error)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(inFlight?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares the call deadline across a slow 503 and its retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    fetchMock
      .mockImplementationOnce((_url, init) =>
        answerAfter(30_000, () => new Response('busy', { status: 503 }), init),
      )
      .mockImplementationOnce((_url, init) => held(init));

    const service = new DocumentsService({} as never, createInMemoryStorage());
    const outcome = track(
      service.getProjectDocuments(
        { projectIds: ['P146330'], page: 1, perPage: 10 },
        createMockContext(),
      ),
    );

    await vi.advanceTimersByTimeAsync(CALL_DEADLINE_MS - 1);
    expect(outcome.settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    expect(outcome.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout', budgetMs: CALL_DEADLINE_MS },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('propagates caller abort to the in-flight fetch as RequestCancelled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const caller = new AbortController();
    const reason = new Error('client cancelled');
    let inFlight: AbortSignal | undefined;
    fetchMock.mockImplementation((_url, init) => {
      inFlight = init?.signal ?? undefined;
      const pending = held(init);
      caller.abort(reason);
      return pending;
    });

    const service = new DocumentsService({} as never, createInMemoryStorage());
    const outcome = track(
      service.getProjectDocuments(
        { projectIds: ['P146330'], page: 1, perPage: 10 },
        createMockContext({ signal: caller.signal }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(inFlight?.reason).toBe(reason);
    expect(outcome.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(isCallDeadlineExceeded(outcome.error)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the call deadline already has <= 1 ms remaining', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const call = withCallDeadline(createMockContext());
    vi.advanceTimersByTime(CALL_DEADLINE_MS - 1);

    const service = new DocumentsService({} as never, createInMemoryStorage());
    await expect(
      service.getProjectDocuments({ projectIds: ['P146330'], page: 1, perPage: 10 }, call),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout', budgetMs: CALL_DEADLINE_MS },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  // ─── Init/accessor & linear-time regex guard ───────────────────────────────

  it('initializes and returns the singleton DocumentsService', () => {
    initDocumentsService({} as never, createInMemoryStorage());
    expect(getDocumentsService()).toBeInstanceOf(DocumentsService);
  });

  it('stays linear-time on pathological whitespace and line-break inputs', async () => {
    const n = 20_000;
    const shapes = [
      `${'§1 x'.repeat(n)}\ny`,
      '  \r\n'.repeat(n),
      `P123456${' '.repeat(n)}x`,
      `${' '.repeat(n)}P123456${' '.repeat(n)}`,
    ];

    const start = performance.now();
    for (const shape of shapes) {
      try {
        normalizeProjectIds([shape]);
      } catch {
        // Expected rejection on invalid shapes
      }
      try {
        normalizeDocumentTypes([shape]);
      } catch {
        // Expected rejection on blank shapes
      }
    }

    fetchMock.mockResolvedValueOnce(
      Response.json({
        total: 1,
        documents: {
          D1: {
            id: '1',
            display_title: `${'  \r\n'.repeat(n)}Title${'§1 x'.repeat(n)}\ny`,
            projectid: 'P146330',
            docdt: '2025-02-18T00:00:00Z',
            docty: 'Project Paper',
            url: 'http://documents.worldbank.org/curated/en/1/a',
          },
          facets: {},
        },
      }),
    );
    const service = new DocumentsService({} as never, createInMemoryStorage());
    const result = await service.getProjectDocuments(
      { projectIds: ['P146330'], page: 1, perPage: 10 },
      createMockContext(),
    );
    const elapsedMs = performance.now() - start;

    expect(result.documents[0]?.title).toContain('Title');
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
