/**
 * @fileoverview Project listings through the real WDS service and tool contract.
 * @module tests/tools/worldbank-documents.integration.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { worldbankGetDocumentText as read } from '@/mcp-server/tools/definitions/worldbank-get-document-text.tool.js';
import { worldbankGetProjectDocuments as list } from '@/mcp-server/tools/definitions/worldbank-get-project-documents.tool.js';
import { worldbankSearchDocuments as search } from '@/mcp-server/tools/definitions/worldbank-search-documents.tool.js';
import { initDocumentsService } from '@/services/documents/documents-service.js';

const request = { project_ids: ['P120116'], document_types: ['Grant or Trust Fund Agreement'] };
const grant = {
  id: '13482653',
  projectid: 'P120116',
  docdt: '2010-12-14T00:00:00Z',
  display_title: 'Grant Agreement',
  lang: 'English',
};
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  initDocumentsService({} as never, createInMemoryStorage());
  vi.stubGlobal('fetch', fetchMock.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it('preserves a v3-only document and its sparse project list', async () => {
  fetchMock.mockImplementation(async (url) =>
    String(url).includes('/v3/')
      ? Response.json({ total: 1, documents: { D40111842: { id: '40111842', repnb: 'RES01914' } } })
      : Response.json({ total: 0, documents: {} }),
  );
  const result = await runToolContract(list, { project_ids: ['P146330'] });
  expect(result.structuredContent).toMatchObject({
    documents: [{ projectIds: [], reportNumber: 'RES01914' }],
    totalCount: 1,
  });
  expect(JSON.stringify(result.content)).toContain('RES01914');
});

it('recovers an older agreement when only v2 links it to the project', async () => {
  fetchMock.mockImplementation(async (url) =>
    String(url).includes('/v2/')
      ? Response.json({ total: 1, documents: { D13482653: grant } })
      : Response.json({ total: 0, documents: { facets: {} } }),
  );
  const result = await runToolContract(list, request);
  expect(result.structuredContent).toMatchObject({
    documents: [{ projectIds: ['P120116'], title: 'Grant Agreement' }],
    totalCount: 1,
  });
  expect(JSON.stringify(result.content)).toContain('Grant Agreement');
});

it('merges every page by ID with v3 precedence, preserving other project links and deterministic ties', async () => {
  fetchMock.mockImplementation(async (url) => {
    const u = new URL(String(url));
    const offset = Number(u.searchParams.get('os'));
    const rows = Number(u.searchParams.get('rows'));
    const primary = u.pathname.includes('/v3/');
    const docs = primary
      ? [
          { id: '9001', docdt: '2026-01-02', display_title: 'Current' },
          { id: '9000', docdt: '2026-01-01' },
        ]
      : [
          { id: '9001', docdt: '2026-01-02', display_title: 'Old' },
          { id: '9002', docdt: '2026-01-01', projectid: 'P157078' },
          ...Array.from({ length: 999 }, (_, i) => ({ id: String(1000 + i), docdt: '2010-01-01' })),
        ];
    return Response.json({
      total: docs.length,
      documents: Object.fromEntries(
        docs.slice(offset, offset + rows).map((doc) => [`D${doc.id}`, doc]),
      ),
    });
  });
  const call = (page: number) =>
    runToolContract(list, { project_ids: ['P130091'], per_page: 2, page });
  expect((await call(1)).structuredContent).toMatchObject({
    documents: [
      { id: '9001', title: 'Current' },
      { id: '9002', projectIds: ['P157078'] },
    ],
    totalCount: 1002,
    totalPages: 501,
  });
  expect((await call(2)).structuredContent).toMatchObject({
    documents: [{ id: '9000' }, { id: '1998' }],
  });
  expect((await call(501)).structuredContent).toMatchObject({
    documents: [{ id: '1001' }, { id: '1000' }],
  });
  expect((await call(502)).structuredContent).toMatchObject({
    documents: [],
    notice: expect.stringContaining('past the end'),
  });
});

it.each([0, 1])(
  'discloses incomplete historical coverage with %i current matches',
  async (total) => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('/v2/')
        ? new Response(null, { status: 404 })
        : Response.json({ total, documents: total ? { D13482653: grant } : {} }),
    );
    const result = await runToolContract(list, request);
    expect(result.structuredContent).toMatchObject({
      totalCount: total,
      notice: expect.stringContaining('older agreements'),
    });
    expect(JSON.stringify(result.content)).toContain('older agreements');
    expect(JSON.stringify(result.content)).not.toContain('Verify the project');
  },
);

it('applies open bounds on both sources without exposing the internal end', async () => {
  fetchMock.mockImplementation(async () => Response.json({ total: 0, documents: { facets: {} } }));
  const result = await runToolContract(list, { ...request, date_from: '2025-01-01', date_to: ' ' });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [url] of fetchMock.mock.calls) {
    const qs = new URL(String(url)).searchParams;
    expect(qs.get('strdate')).toBe('2025-01-01');
    expect(qs.get('enddate')).toBe('9999-12-30');
    expect(qs.get('docty_exact')).toBe('Grant or Trust Fund Agreement');
  }
  expect(result.structuredContent).toMatchObject({
    appliedFilters: { dateFrom: '2025-01-01' },
    notice: expect.stringContaining('2025-01-01'),
  });
  expect(JSON.stringify(result.content)).toContain('date_from=2025-01-01');
  expect(JSON.stringify(result)).not.toContain('9999-12-30');
});

it.each([
  [{ date_from: '2025-02-29' }, 'invalid_date'],
  [{ date_to: '9999-12-31' }, 'invalid_date'],
  [{ date_from: '0999-12-31' }, 'invalid_date'],
  [{ date_from: '2025-01-01', date_to: '2024-12-31' }, 'reversed_date_range'],
] as const)('rejects bad date range %j before I/O', async (range, reason) => {
  const result = await runToolContract(list, { ...request, ...range });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  expect(JSON.stringify(result.content)).toContain(reason);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('retains archive names independently from codes, complete authors, abstract and facets', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      total: 1,
      documents: {
        D123: {
          id: '123',
          count: 'Uganda,Congo, Democratic Republic of',
          countrycode: 'ZR,UG',
          authors: { 0: { author: 'Baron, Juan' }, 1: { author: 'Mola, José' } },
          abstracts: { 'cdata!': 'Full abstract' },
          pdfurl: 'http://documents.worldbank.org/example.pdf',
        },
        facets: {
          docty_exact: { 0: { name: 'Project Paper', count: 1 } },
          count_exact: { 0: { name: 'Uganda', count: 1 } },
        },
      },
    }),
  );
  const result = await runToolContract(search, {
    query: 'solar?',
    languages: ['English', 'French'],
    include_abstract: true,
    date_from: '2024-02-29',
    date_to: '2025-12-31',
    per_page: 1001,
  });
  const qs = new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams;
  expect(qs.get('qterm')).toBe('solar');
  expect(qs.has('srt')).toBe(false);
  expect(qs.get('fl')).toBe('*');
  expect(qs.get('lang_exact')).toBe('English^French');
  expect(qs.get('strdate')).toBe('2024-02-29');
  expect(qs.get('enddate')).toBe('2025-12-31');
  expect(result.structuredContent).toMatchObject({
    documents: [
      {
        id: '123',
        authors: ['Baron, Juan', 'Mola, José'],
        countries: 'Uganda,Congo, Democratic Republic of',
        countryCodes: ['ZR', 'UG'],
        abstract: 'Full abstract',
      },
    ],
    facets: { documentTypes: [{ name: 'Project Paper', count: 1 }] },
    appliedFilters: { query: 'solar', perPage: 1000 },
  });
  for (const term of [
    'Baron, Juan',
    'Mola, José',
    'Full abstract',
    'Project Paper',
    'https://documents.worldbank.org/example.pdf',
    'query=solar',
    'reduced',
  ])
    expect(JSON.stringify(result.content)).toContain(term);
});

it.each([
  [{}, 'missing_filter'],
  [{ query: '???' }, 'invalid_query'],
  [{ languages: ['a^b'] }, 'invalid_language'],
  [{ document_types: [' '] }, 'invalid_document_type'],
  [{ query: 'x', page: 100002, per_page: 1 }, 'page_out_of_range'],
  [{ countries: ['^'] }, 'invalid_country_code'],
])('rejects invalid archive filters %j', async (input, reason) => {
  const result = await runToolContract(search, { ...input });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  expect(JSON.stringify(result.content)).toContain(reason);
  expect(fetchMock).not.toHaveBeenCalled();
});

const brokenPages = [
  null,
  [],
  { documents: {} },
  { total: null, documents: { D13482653: grant } },
  { total: false, documents: {} },
  { total: ' ', documents: {} },
  { total: 0, documents: { D13482653: grant } },
  { total: 1, documents: { facets: {} } },
  { total: 2, documents: { D13482653: grant } },
  { total: 1, documents: { D13482653: { ...grant, lang: [] } } },
];
it.each(brokenPages)('rejects inconsistent primary WDS page %j', async (page) => {
  fetchMock.mockImplementation(async () => Response.json(page));
  const result = await runToolContract(list, request);
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.SerializationError },
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each(brokenPages)('keeps current records on invalid legacy WDS page %j', async (page) => {
  fetchMock.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(Response.json(page));
  const result = await runToolContract(list, request);
  expect(result.structuredContent).toMatchObject({
    totalCount: 1,
    documents: [{ id: '13482653' }],
    notice: expect.stringContaining('older agreements'),
  });
  expect(JSON.stringify(result.content)).toContain('older agreements');
});

it('accepts facets-only archive pages past the end but rejects missing rows within range', async () => {
  fetchMock.mockImplementation(async () =>
    Response.json({ total: '1', documents: { facets: {} } }),
  );
  const past = await runToolContract(search, { query: 'solar', page: 2 });
  expect(past.structuredContent).toMatchObject({ documents: [], totalCount: 1 });
  const first = await runToolContract(search, { query: 'solar' });
  expect(first.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.SerializationError },
  });
});

const link = 'http://documents.worldbank.org/curated/en/123/text/test.txt';
function metadata(txturl: string | null = link) {
  return Response.json({ total: 1, documents: { D13482653: { ...grant, txturl } } });
}
it('upgrades each text redirect, normalizes Unicode pages and fences embedded markdown', async () => {
  fetchMock
    .mockResolvedValueOnce(metadata())
    .mockResolvedValueOnce(
      new Response(null, {
        status: 301,
        headers: { location: 'https://documents1.worldbank.org/text/test.txt' },
      }),
    )
    .mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'http://documents1.worldbank.org/txt/test.txt' },
      }),
    )
    .mockResolvedValueOnce(new Response('\uFEFF🌿\r\nA  B\r\n```\nend'));
  const result = await runToolContract(read, { document_id: '13482653', offset: 1, limit: 10 });
  expect(result.structuredContent).toMatchObject({
    text: '\nA  B\n```\n',
    offset: 1,
    nextOffset: 11,
    totalCharacters: 14,
  });
  expect(JSON.stringify(result.content)).toContain('````');
  for (const [url, init] of fetchMock.mock.calls.slice(1)) {
    expect(String(url)).toMatch(/^https:/);
    expect(init?.redirect).toBe('manual');
  }
});
it('finds across line breaks from offset and advances even with a tight limit', async () => {
  fetchMock.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response('a b\n   A\nB!'));
  const result = await runToolContract(read, {
    document_id: '13482653',
    find: 'a b',
    offset: 4,
    limit: 3,
  });
  expect(result.structuredContent).toMatchObject({ text: 'A\nB', offset: 7, nextOffset: 10 });
  expect(JSON.stringify(result.content)).toContain('A\\nB');
});
it.each([
  ['ΟΣ', 'ος'],
  ['ος', 'οσ'],
  ['ſ', 's'],
  ['µ', 'Μ'],
  ['Straße', 'STRASSE'],
  ['ﬀ', 'ff'],
])('matches %s against %s without changing offsets', async (word, find) => {
  fetchMock.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response(`😀 ${word}!`));
  const result = await runToolContract(read, { document_id: '13482653', find, limit: word.length });
  expect(result.structuredContent).toMatchObject({
    text: word,
    offset: 2,
    nextOffset: word.length + 2,
  });
  expect(JSON.stringify(result.content)).toContain(word);
});

it('classifies a disconnected text body after retries', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    fetchMock.mockResolvedValueOnce(metadata()).mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.error(new Error('disconnected'));
            },
          }),
        ),
    );
    const call = runToolContract(read, { document_id: '13482653' });
    await vi.advanceTimersByTimeAsync(50_000);
    const result = await call;
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_unavailable', retryable: true } },
    });
    expect(JSON.stringify(result.content)).toContain('upstream_unavailable');
    expect(fetchMock.mock.calls.length).toBeGreaterThan(2);
  } finally {
    vi.useRealTimers();
  }
});

it('reports a search miss and limit reduction on both surfaces', async () => {
  fetchMock.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response('No match here'));
  const result = await runToolContract(read, {
    document_id: '13482653',
    find: 'zzzz',
    limit: 1000001,
  });
  expect(result.structuredContent).toMatchObject({
    text: '',
    nextOffset: null,
    notice: expect.stringMatching(/No matching.*reduced/),
  });
  expect(JSON.stringify(result.content)).toContain('1000000');
});
it.each([
  ['document_not_found', () => [Response.json({ total: 0, documents: { facets: {} } })]],
  ['document_text_unavailable', () => [metadata(null)]],
  ['offset_out_of_range', () => [metadata(), new Response('abc')]],
  ['upstream_unavailable', () => [metadata('https://documents.worldbank.org.example.com/x')]],
  [
    'upstream_unavailable',
    () => [metadata(), new Response(null, { status: 302, headers: { location: link } })],
  ],
  [
    'upstream_unavailable',
    () => [
      metadata(),
      new Response(null, { status: 301, headers: { location: 'https://example.org/' } }),
    ],
  ],
  ['upstream_unavailable', () => [metadata(), new Response('<html>Oops</html>')]],
] as const)('handles text error %s', async (reason, responses) => {
  const payloads = responses();
  for (const r of payloads) fetchMock.mockResolvedValueOnce(r);
  const result = await runToolContract(read, { document_id: '13482653', offset: 3 });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  expect(JSON.stringify(result.content)).toContain(reason);
  expect(fetchMock).toHaveBeenCalledTimes(payloads.length);
});
