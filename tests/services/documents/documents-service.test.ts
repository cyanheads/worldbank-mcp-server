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
} from '@/services/documents/documents-service.js';
import { normalizeProjectIds } from '@/services/project-ids.js';
import { answerAfter, held } from '../../helpers/held-fetch.js';

let documentsBaseUrlOverride: string | undefined;

vi.mock('@/config/server-config.js', async (importOriginal) => {
  const saved = process.env.WORLDBANK_DOCUMENTS_BASE_URL;
  delete process.env.WORLDBANK_DOCUMENTS_BASE_URL;
  const actual = await importOriginal<typeof import('@/config/server-config.js')>();
  const defaults = actual.getServerConfig();
  if (saved !== undefined) process.env.WORLDBANK_DOCUMENTS_BASE_URL = saved;
  return {
    ...actual,
    getServerConfig: vi.fn(() => ({
      ...defaults,
      catalogCacheTtlMs: 60_000,
      ...(documentsBaseUrlOverride !== undefined && {
        documentsBaseUrl: documentsBaseUrlOverride,
      }),
    })),
  };
});

// ─── Captured live WDS v3 JSON fixtures ──────────────────────────────────────

/** Live v3 capture: `proid=P146330&docty_exact=Project Paper` (5 rows, newest 2026-06-24). */
const CAPTURE_P146330_PROJECT_PAPERS = {
  rows: 20,
  os: 0,
  page: 1,
  total: 5,
  documents: {
    D40111842: {
      id: '40111842',
      docty: 'Project Paper',
      repnb: 'RES01914',
      docdt: '2026-06-24T04:00:00Z',
      display_title:
        'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099062426093036445/pdf/P146330-469b193b-ed57-4e02-91c5-481537b8efa1.pdf',
      projectid: 'P146330',
      guid: '099062426093036445',
      url: 'http://documents.worldbank.org/curated/en/099062426093036445',
    },
    D40025009: {
      id: '40025009',
      docty: 'Project Paper',
      repnb: 'RES01107',
      docdt: '2025-06-25T04:00:00Z',
      display_title:
        'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099062525112030059/pdf/P146330-f93183d2-fd1a-4690-b9ba-6e3c6a46fd52.pdf',
      projectid: 'P146330',
      guid: '099062525112030059',
      url: 'http://documents.worldbank.org/curated/en/099062525112030059',
    },
    D34457609: {
      id: '34457609',
      docty: 'Project Paper',
      repnb: 'RES00735',
      docdt: '2025-02-18T05:00:00Z',
      display_title:
        'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099021825165528011/pdf/P146330-19750355-9399-44b3-8983-f4e37d0adbb0.pdf',
      projectid: 'P146330',
      guid: '099021825165528011',
      url: 'http://documents.worldbank.org/curated/en/099021825165528011',
    },
    D34431023: {
      id: '34431023',
      docty: 'Project Paper',
      repnb: 'RES00503',
      docdt: '2024-12-02T05:00:00Z',
      display_title:
        'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099120224072031864/pdf/P146330-da431f5b-a512-4c51-a37a-69d96d232866.pdf',
      projectid: 'P146330',
      guid: '099120224072031864',
      url: 'http://documents.worldbank.org/curated/en/099120224072031864',
    },
    D33871851: {
      id: '33871851',
      docty: 'Project Paper',
      repnb: 'RES36160',
      docdt: '2022-07-22T04:00:00Z',
      display_title:
        'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099940007222236468/pdf/P1463300760f6d01f096120dd391dcc9c9e.pdf',
      projectid: 'P146330',
      guid: '099940007222236468',
      url: 'http://documents.worldbank.org/curated/en/099940007222236468',
    },
    facets: {},
  },
};

/**
 * Live v3 capture: `proid=P181737` (12 rows, newest 2026-11-20, oldest 2025-05-19).
 * Covers real v3 quirks: trailing `\n` / trailing space in `display_title`, omitted
 * `repnb` (`D40084791`), multi-project comma-separated `projectid` (`D40134695`),
 * slugless `http://` URLs, `T04:00:00Z` / `T05:00:00Z` timestamps, and unrequested
 * `pdfurl` / `guid` / `abstracts` fields.
 */
const CAPTURE_P181737 = {
  rows: 20,
  os: 0,
  page: 1,
  total: 12,
  documents: {
    D40140198: {
      id: '40140198',
      docty: 'Implementation Status and Results Report',
      repnb: 'ISR09222',
      docdt: '2026-11-20T05:00:00Z',
      display_title:
        'Disclosable Version of the ISR - Mexico Credit Enhancement Platform for Sustainable and Resilient Transport - P181737 - Sequence No : 2',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099112026180011595/pdf/P181737-994bcc12-bc6b-4dc8-83b9-8a6bbf0d627c.pdf',
      projectid: 'P181737',
      guid: '099112026180011595',
      url: 'http://documents.worldbank.org/curated/en/099112026180011595',
    },
    D40097595: {
      id: '40097595',
      docty: 'Implementation Status and Results Report',
      repnb: 'ISR07272',
      docdt: '2026-04-15T04:00:00Z',
      display_title:
        'Disclosable Version of the ISR - Mexico Credit Enhancement Platform for Sustainable and Resilient Transport - P181737 - Sequence No : 1',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099041526112558811/pdf/P181737-8380707e-07ae-436f-afba-d53d20dbec01.pdf',
      projectid: 'P181737',
      guid: '099041526112558811',
      url: 'http://documents.worldbank.org/curated/en/099041526112558811',
    },
    D40084791: {
      id: '40084791',
      docty: 'Climate Co-Benefits Assessment',
      docdt: '2026-02-05T05:00:00Z',
      display_title: 'Climate Finance Assessment (P181737)',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099020526225226318/pdf/P181737-2f4cee85-0fd9-4992-8ddb-00402fa6144c.pdf',
      projectid: 'P181737',
      guid: '099020526225226318',
      url: 'http://documents.worldbank.org/curated/en/099020526225226318',
    },
    D40084739: {
      id: '40084739',
      docty: 'Board Summary',
      repnb: '207413',
      docdt: '2026-02-05T05:00:00Z',
      display_title:
        'Executive Directors Meeting - December 18, 2025 - Mexico - Mexico Credit Enhancement Platform for Sustainable and Resilient Transport Project - Chair Summary - Corrigendum',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099020526170025900/pdf/BOSIB-b09449ed-1f16-4165-a965-e8804d506d41.pdf',
      projectid: 'P181737',
      guid: '099020526170025900',
      url: 'http://documents.worldbank.org/curated/en/099020526170025900',
    },
    D40077733: {
      id: '40077733',
      docty: 'Board Summary',
      repnb: '207413',
      docdt: '2025-12-18T05:00:00Z',
      display_title:
        'Mexico - Credit Enhancement Platform for Sustainable and Resilient Transport Project : Chair Summary\n',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099121925122039026/pdf/BOSIB-fecfae26-74cd-42cd-a7b7-ac05ae8455c7.pdf',
      projectid: 'P181737',
      guid: '099121925122039026',
      url: 'http://documents.worldbank.org/curated/en/099121925122039026',
    },
    D40134695: {
      id: '40134695',
      docty: 'Minutes',
      repnb: '216271',
      docdt: '2025-12-18T05:00:00Z',
      abstracts: { 'cdata!': 'The meetings recorded approvals by the Executive Directors.' },
      display_title:
        'Minutes of a Meeting of the Executive Directors of IBRD held on December 18, 2025',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099102126152521995/pdf/BOSIB-1236473e-c3e3-4d21-b756-264bc998d3a5.pdf',
      projectid: 'P508348,P181737',
      guid: '099102126152521995',
      url: 'http://documents.worldbank.org/curated/en/099102126152521995',
    },
    D40071520: {
      id: '40071520',
      docty: 'Project Appraisal Document',
      repnb: 'PADHI01249',
      docdt: '2025-11-20T05:00:00Z',
      abstracts: {
        'cdata!': 'The development objective of the Credit Enhancement Platform project.',
      },
      display_title:
        'Mexico - Credit Enhancement Platform for Sustainable and Resilient Transport Project',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099112625151034037/pdf/BOSIB-1495422b-75a5-4571-9ff5-9f73997ac3c8.pdf',
      projectid: 'P181737',
      guid: '099112625151034037',
      url: 'http://documents.worldbank.org/curated/en/099112625151034037',
    },
    D40069744: {
      id: '40069744',
      docty: 'Environmental and Social Management Plan',
      repnb: '206736',
      docdt: '2025-11-19T05:00:00Z',
      display_title:
        'Mexico - Credit Enhancement Platform for Sustainable and Resilient Transport Project : Summary of Financial Intermediaries Environmental and Social Management System (ESMS) ',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099659511192529976/pdf/IDU-a4b29bd7-f82b-4f7f-a5f6-cfce0ee32da8.pdf',
      projectid: 'P181737',
      guid: '099659511192529976',
      url: 'http://documents.worldbank.org/curated/en/099659511192529976',
    },
    D40067133: {
      id: '40067133',
      docty: 'Environmental and Social Review Summary',
      repnb: '206504',
      docdt: '2025-11-07T05:00:00Z',
      abstracts: { 'cdata!': 'At the outset, the PMC will support a pipeline of sub-projects.' },
      display_title:
        'Mexico Credit Enhancement Platform for Sustainable and Resilient Transport - Environmental and Social Review Summary - Appraisal Stage\n',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099942511072536866/pdf/IDU-5ca485a6-3b1e-412c-b836-5445e08ecef5.pdf',
      projectid: 'P181737',
      guid: '099942511072536866',
      url: 'http://documents.worldbank.org/curated/en/099942511072536866',
    },
    D40066237: {
      id: '40066237',
      docty: 'Project Information Document',
      repnb: 'PIDIA01470',
      docdt: '2025-11-03T05:00:00Z',
      display_title:
        'Project Information Document (PID) - Mexico Credit Enhancement Platform for Sustainable and Resilient Transport - P181737',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099110325104517217/pdf/P181737-2e9b4812-d94c-470a-b92c-6f686a3bf19b.pdf',
      projectid: 'P181737',
      guid: '099110325104517217',
      url: 'http://documents.worldbank.org/curated/en/099110325104517217',
    },
    D40015212: {
      id: '40015212',
      docty: 'Project Information Document',
      repnb: 'PIDDC01246',
      docdt: '2025-05-22T04:00:00Z',
      display_title:
        'Concept Project Information Document (PID) - Mexico Credit Enhancement Platform for Sustainable and Resilient Transport - P181737',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099052225192546378/pdf/P181737-f5f0f149-c080-46da-b2fd-969cfbe37da9.pdf',
      projectid: 'P181737',
      guid: '099052225192546378',
      url: 'http://documents.worldbank.org/curated/en/099052225192546378',
    },
    D40014501: {
      id: '40014501',
      docty: 'Environmental and Social Review Summary',
      repnb: '201519',
      docdt: '2025-05-19T04:00:00Z',
      display_title:
        'Mexico - Credit Enhancement Platform for Sustainable and Resilient Transport Project : Concept Environmental and Social Review Summary\n',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099521105202590996/pdf/IDU-ee0c5f0c-7259-459c-865a-63dc55769485.pdf',
      projectid: 'P181737',
      guid: '099521105202590996',
      url: 'http://documents.worldbank.org/curated/en/099521105202590996',
    },
    facets: {},
  },
};

/** Live v3 capture: `proid=P999999`. */
const CAPTURE_UNKNOWN_PROJECT = {
  rows: 5,
  os: 0,
  page: 1,
  total: 0,
  documents: { facets: {} },
};

/** Live v3 capture: `rows=2&os=0` on `P146330` `Project Paper`. */
const CAPTURE_PAGE_1 = {
  rows: 2,
  os: 0,
  page: 1,
  total: 5,
  documents: {
    D40111842: CAPTURE_P146330_PROJECT_PAPERS.documents.D40111842,
    D40025009: CAPTURE_P146330_PROJECT_PAPERS.documents.D40025009,
    facets: {},
  },
};

/** Live v3 capture: `rows=2&os=2` on `P146330` `Project Paper`. */
const CAPTURE_PAGE_2 = {
  rows: 2,
  os: 2,
  page: 2,
  total: 5,
  documents: {
    D34457609: CAPTURE_P146330_PROJECT_PAPERS.documents.D34457609,
    D34431023: CAPTURE_P146330_PROJECT_PAPERS.documents.D34431023,
    facets: {},
  },
};

/** Live v3 capture: `rows=2&os=10` (page 6) — past end of 5-row result. */
const CAPTURE_PAGE_6_PAST_END = {
  rows: 2,
  os: 10,
  page: 6,
  total: 5,
  documents: { facets: {} },
};

/** Live v3 capture excerpt: `docty_exact=Project Paper^Procurement Plan`. */
const CAPTURE_TWO_TYPES = {
  rows: 2,
  os: 0,
  page: 1,
  total: 76,
  documents: {
    D40111842: CAPTURE_P146330_PROJECT_PAPERS.documents.D40111842,
    D40100265: {
      id: '40100265',
      docty: 'Procurement Plan',
      docdt: '2026-04-29T04:00:00Z',
      display_title:
        'Nigeria - WESTERN AND CENTRAL AFRICA- P146330- NG-Electricity Transmission Project - Procurement Plan',
      pdfurl:
        'https://documents.worldbank.org/curated/en/099042926154011466/pdf/P146330-a90195ee-e81a-4c10-8e73-35882ea66ce2.pdf',
      projectid: 'P146330',
      guid: '099042926154011466',
      url: 'http://documents.worldbank.org/curated/en/099042926154011466',
    },
    facets: {},
  },
};

/** Live v3 capture: `os=100001` HTTP 400 body exposing Azure Search `wds-dl-index` internals. */
const CAPTURE_OS_400_BODY = JSON.stringify({
  Debug: true,
  error:
    '400 - {"error":{"code":"InvalidRequestParameter","message":"Value must be between 0 and 100000.\\r\\nParameter name: $skip","details":[{"code":"ParameterValueOutOfRange","message":"Value must be between 0 and 100000."}]}}',
  RequestUrl:
    'https://itsdt-externalsearchapi-prod.search.windows.net/indexes/wds-dl-index/docs/search?api-version=2020-06-30-Preview',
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
    documentsBaseUrlOverride = undefined;
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const { origin, pathname } = new URL(url instanceof Request ? url.url : url);
      if (
        !documentsBaseUrlOverride &&
        origin === 'https://search.worldbank.org' &&
        pathname === '/api/v2/wds'
      )
        return Promise.resolve(Response.json(CAPTURE_UNKNOWN_PROJECT));
      return fetchMock(url, init);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // ─── Normalization & captured v3 payloads ──────────────────────────────────

  it('normalizes the live v3 P146330 Project Paper capture newest-first on /api/v3/wds and skips facets', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_P146330_PROJECT_PAPERS));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    const result = await service.getProjectDocuments(
      {
        projectIds: [' p146330 ', 'P146330'],
        documentTypes: ['Project Paper'],
        page: 1,
        perPage: 20,
      },
      createMockContext(),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = requestedUrl();
    expect(url.origin + url.pathname).toBe('https://search.worldbank.org/api/v3/wds');
    expect(url.searchParams.get('format')).toBe('json');
    expect(url.searchParams.get('proid')).toBe('P146330');
    expect(url.searchParams.get('docty_exact')).toBe('Project Paper');
    expect(url.searchParams.get('srt')).toBe('docdt');
    expect(url.searchParams.get('order')).toBe('desc');
    expect(url.searchParams.get('fl')).toBe(
      'id,projectid,docdt,docty,repnb,display_title,url,lang,pdfurl',
    );
    expect(url.searchParams.get('rows')).toBe('20');
    expect(url.searchParams.get('os')).toBe('0');

    expect(result).toEqual({
      total: 5,
      page: 1,
      pages: 1,
      perPage: 20,
      documents: [
        {
          id: '40111842',
          language: null,
          pdfUrl: CAPTURE_P146330_PROJECT_PAPERS.documents.D40111842.pdfurl,
          projectIds: ['P146330'],
          date: '2026-06-24',
          type: 'Project Paper',
          reportNumber: 'RES01914',
          title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
          url: 'https://documents.worldbank.org/curated/en/099062426093036445',
        },
        {
          id: '40025009',
          language: null,
          pdfUrl: CAPTURE_P146330_PROJECT_PAPERS.documents.D40025009.pdfurl,
          projectIds: ['P146330'],
          date: '2025-06-25',
          type: 'Project Paper',
          reportNumber: 'RES01107',
          title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
          url: 'https://documents.worldbank.org/curated/en/099062525112030059',
        },
        {
          id: '34457609',
          language: null,
          pdfUrl: CAPTURE_P146330_PROJECT_PAPERS.documents.D34457609.pdfurl,
          projectIds: ['P146330'],
          date: '2025-02-18',
          type: 'Project Paper',
          reportNumber: 'RES00735',
          title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
          url: 'https://documents.worldbank.org/curated/en/099021825165528011',
        },
        {
          id: '34431023',
          language: null,
          pdfUrl: CAPTURE_P146330_PROJECT_PAPERS.documents.D34431023.pdfurl,
          projectIds: ['P146330'],
          date: '2024-12-02',
          type: 'Project Paper',
          reportNumber: 'RES00503',
          title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
          url: 'https://documents.worldbank.org/curated/en/099120224072031864',
        },
        {
          id: '33871851',
          language: null,
          pdfUrl: CAPTURE_P146330_PROJECT_PAPERS.documents.D33871851.pdfurl,
          projectIds: ['P146330'],
          date: '2022-07-22',
          type: 'Project Paper',
          reportNumber: 'RES36160',
          title: 'Disclosable Restructuring Paper - NG-Electricity Transmission Project - P146330',
          url: 'https://documents.worldbank.org/curated/en/099940007222236468',
        },
      ],
    });
  });

  it('normalizes the live v3 P181737 12-row capture (trailing newlines, multi-project IDs, omitted repnb, slugless URLs, T04/T05 dates)', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_P181737));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    const result = await service.getProjectDocuments(
      { projectIds: ['P181737'], page: 1, perPage: 20 },
      createMockContext(),
    );

    expect(requestedUrl().origin + requestedUrl().pathname).toBe(
      'https://search.worldbank.org/api/v3/wds',
    );
    expect(result.total).toBe(12);
    expect(result.documents).toHaveLength(12);
    expect(result.documents[0]).toEqual({
      id: '40140198',
      language: null,
      pdfUrl: CAPTURE_P181737.documents.D40140198.pdfurl,
      projectIds: ['P181737'],
      date: '2026-11-20',
      type: 'Implementation Status and Results Report',
      reportNumber: 'ISR09222',
      title:
        'Disclosable Version of the ISR - Mexico Credit Enhancement Platform for Sustainable and Resilient Transport - P181737 - Sequence No : 2',
      url: 'https://documents.worldbank.org/curated/en/099112026180011595',
    });
    // T04:00:00Z timestamp extracts calendar date accurately
    expect(result.documents[1]?.date).toBe('2026-04-15');
    // Omitted repnb reads as null
    expect(result.documents[2]).toEqual({
      id: '40084791',
      language: null,
      pdfUrl: CAPTURE_P181737.documents.D40084791.pdfurl,
      projectIds: ['P181737'],
      date: '2026-02-05',
      type: 'Climate Co-Benefits Assessment',
      reportNumber: null,
      title: 'Climate Finance Assessment (P181737)',
      url: 'https://documents.worldbank.org/curated/en/099020526225226318',
    });
    // Trailing \n collapsed cleanly
    expect(result.documents[4]?.title).toBe(
      'Mexico - Credit Enhancement Platform for Sustainable and Resilient Transport Project : Chair Summary',
    );
    // Multi-project comma-separated projectid split cleanly; extra abstracts/pdfurl/guid ignored
    expect(result.documents[5]).toEqual({
      id: '40134695',
      language: null,
      pdfUrl: CAPTURE_P181737.documents.D40134695.pdfurl,
      projectIds: ['P508348', 'P181737'],
      date: '2025-12-18',
      type: 'Minutes',
      reportNumber: '216271',
      title: 'Minutes of a Meeting of the Executive Directors of IBRD held on December 18, 2025',
      url: 'https://documents.worldbank.org/curated/en/099102126152521995',
    });
    // Trailing space trimmed and oldest T04:00:00Z row normalized without trailing \n
    expect(result.documents[7]?.title).toBe(
      'Mexico - Credit Enhancement Platform for Sustainable and Resilient Transport Project : Summary of Financial Intermediaries Environmental and Social Management System (ESMS)',
    );
    expect(result.documents[11]).toEqual({
      id: '40014501',
      language: null,
      pdfUrl: CAPTURE_P181737.documents.D40014501.pdfurl,
      projectIds: ['P181737'],
      date: '2025-05-19',
      type: 'Environmental and Social Review Summary',
      reportNumber: '201519',
      title:
        'Mexico - Credit Enhancement Platform for Sustainable and Resilient Transport Project : Concept Environmental and Social Review Summary',
      url: 'https://documents.worldbank.org/curated/en/099521105202590996',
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

  it('pages across captured v3 slices (page 1, page 2, and past-end page 6 without facets)', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(CAPTURE_PAGE_1))
      .mockResolvedValueOnce(Response.json(CAPTURE_PAGE_2))
      .mockResolvedValueOnce(Response.json(CAPTURE_PAGE_6_PAST_END));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    const page1 = await service.getProjectDocuments(
      { projectIds: ['P146330'], documentTypes: ['Project Paper'], page: 1, perPage: 2 },
      createMockContext(),
    );
    const page2 = await service.getProjectDocuments(
      { projectIds: ['P146330'], documentTypes: ['Project Paper'], page: 2, perPage: 2 },
      createMockContext(),
    );
    const page6 = await service.getProjectDocuments(
      { projectIds: ['P146330'], documentTypes: ['Project Paper'], page: 6, perPage: 2 },
      createMockContext(),
    );

    expect(requestedUrl(0).searchParams.get('os')).toBe('0');
    expect(requestedUrl(1).searchParams.get('os')).toBe('2');
    expect(requestedUrl(2).searchParams.get('os')).toBe('10');

    expect(page1.documents.map((d) => d.reportNumber)).toEqual(['RES01914', 'RES01107']);
    expect(page1).toMatchObject({ total: 5, page: 1, pages: 3, perPage: 2 });
    expect(page2.documents.map((d) => d.reportNumber)).toEqual(['RES00735', 'RES00503']);
    expect(page2).toMatchObject({ total: 5, page: 2, pages: 3, perPage: 2 });
    expect(page6.documents).toEqual([]);
    expect(page6).toMatchObject({ total: 5, page: 6, pages: 3, perPage: 2 });
  });

  it('joins multiple project_ids and document_types with ^ in first-seen order', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_TWO_TYPES));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    const result = await service.getProjectDocuments(
      {
        projectIds: ['p146330', ' P161885 ', 'P146330'],
        documentTypes: ['Project Paper', ' Procurement Plan ', 'Project Paper'],
        page: 1,
        perPage: 2,
      },
      createMockContext(),
    );

    const params = requestedUrl().searchParams;
    expect(params.get('proid')).toBe('P146330^P161885');
    expect(params.get('docty_exact')).toBe('Project Paper^Procurement Plan');
    expect(result.total).toBe(76);
    expect(result.documents.map((d) => d.type)).toEqual(['Project Paper', 'Procurement Plan']);
    expect(result.documents[1]?.reportNumber).toBeNull();
    expect(result.documents[1]?.title).toBe(
      'Nigeria - WESTERN AND CENTRAL AFRICA- P146330- NG-Electricity Transmission Project - Procurement Plan',
    );
  });

  it('handles sparse records, multi-project projectid lists, https URLs, and non-document metadata keys', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        rows: 10,
        os: 0,
        page: 1,
        total: 3,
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
        id: '1',
        language: null,
        pdfUrl: null,
        projectIds: ['P176570', 'P181317'],
        date: '2025-01-15',
        type: 'Project Appraisal Document',
        reportNumber: 'PAD1234',
        title: 'Regional Grid Expansion',
        url: 'https://documents.worldbank.org/curated/en/12345/pad',
      },
      {
        id: '2',
        language: null,
        pdfUrl: null,
        projectIds: [],
        date: '2021-06-01',
        type: 'Project Information Document',
        reportNumber: null,
        title: 'PID without projectid or repnb',
        url: 'https://documents.worldbank.org/curated/en/67890/pid',
      },
      {
        id: '3',
        language: null,
        pdfUrl: null,
        projectIds: [],
        date: '2020',
        type: null,
        reportNumber: null,
        title: null,
        url: null,
      },
    ]);
  });

  it.each([
    [
      'custom host with trailing slash',
      'https://proxy.example.test/api/v3/',
      'https://proxy.example.test/api/v3/wds',
    ],
    [
      'explicit legacy v2 endpoint',
      'https://search.worldbank.org/api/v2',
      'https://search.worldbank.org/api/v2/wds',
    ],
  ])('honors WORLDBANK_DOCUMENTS_BASE_URL override (%s)', async (_label, baseUrl, expectedPath) => {
    documentsBaseUrlOverride = baseUrl;
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURE_UNKNOWN_PROJECT));
    const service = new DocumentsService({} as never, createInMemoryStorage());

    await service.getProjectDocuments(
      { projectIds: ['P146330'], page: 1, perPage: 5 },
      createMockContext(),
    );
    expect(requestedUrl().origin + requestedUrl().pathname).toBe(expectedPath);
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
    fetchMock.mockResolvedValueOnce(
      Response.json({ rows: 1000, os: 100000, page: 101, total: 121, documents: { facets: {} } }),
    );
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
      expect(error.message).not.toMatch(/search\.windows\.net|wds-dl-index|\$skip/);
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
      retryAfter: 5,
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
      expect(error.message).not.toMatch(/search\.windows\.net|wds-dl-index|\$skip/);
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
