/**
 * @fileoverview Procurement notice filters, date handling and bidder detail parity.
 * @module tests/tools/worldbank-search-procurement-notices.tool.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { worldbankSearchProcurementNotices as tool } from '@/mcp-server/tools/definitions/worldbank-search-procurement-notices.tool.js';

const fetchMock = vi.fn<typeof fetch>();
const sample = {
  id: 'OP00485153',
  project_id: 'P161477',
  notice_type: 'Invitation for Bids',
  noticedate: '02-Dec-2026',
  submission_deadline_date: '2026-12-29T00:00:00Z',
  submission_deadline_time: '10:00',
  contact_email: 'bid@example.org',
  notice_text: '<p>Submit &amp; verify</p><p>bid@example.org<br>by 10:00</p>',
};
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-29T05:00Z'));
  vi.stubGlobal('fetch', fetchMock.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function params() {
  const u = new URL(String(fetchMock.mock.calls[0]?.[0]));
  expect(u.pathname).toBe('/api/v2/procnotices');
  return u.searchParams;
}

it('defaults to UTC today, leaves time in the published form and omits detail fields', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ total: '1', procnotices: [sample] }));
  const result = await runToolContract(tool, { query: 'solar?', per_page: 1001 });
  expect(params().get('deadline_strdate')).toBe('2026-12-29');
  expect(params().get('srt')).toBe('submission_deadline_date');
  expect(params().get('order')).toBe('asc');
  expect(params().get('qterm')).toBe('solar');
  expect(params().get('rows')).toBe('1000');
  expect(params().get('fl')).not.toContain('notice_text');
  expect(result.structuredContent).toMatchObject({
    appliedFilters: { deadlineFrom: '2026-12-29', perPage: 1000 },
    notices: [
      {
        id: 'OP00485153',
        publishedDate: '2026-12-02',
        deadlineDate: '2026-12-29',
        deadlineTime: '10:00',
      },
    ],
  });
  expect(JSON.stringify(result)).not.toContain('bid@example.org');
  for (const part of ['OP00485153', '2026-12-02', '10:00', 'deadlineFrom=2026-12-29', 'reduced'])
    expect(JSON.stringify(result.content)).toContain(part);
});
it('includes sparse awards in project history and renders contacts and detail independently', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      total: '2',
      procnotices: [sample, { id: 'OP00487808', notice_type: 'Contract Award' }],
    }),
  );
  const result = await runToolContract(tool, {
    project_ids: [' p161477 ', 'P503369'],
    countries: ['CD', 'KE'],
    notice_types: ['Contract Award', 'Invitation for Bids'],
    include_details: true,
  });
  expect(params().has('deadline_strdate')).toBe(false);
  expect(params().get('srt')).toBe('noticedate');
  expect(params().get('project_id')).toBe('P161477^P503369');
  expect(params().get('notice_type_exact')).toBe('Contract Award^Invitation for Bids');
  expect(params().get('project_ctry_code_exact')).toBe('ZR^KE');
  expect(result.structuredContent).toMatchObject({
    notices: [
      { text: 'Submit & verify\nbid@example.org\nby 10:00', contact: { email: 'bid@example.org' } },
      { type: 'Contract Award', deadlineDate: null, text: null },
    ],
  });
  expect(JSON.stringify(result.content).split('bid@example.org')).toHaveLength(3);
});
it('uses past upper bounds alone, distinguishing empty and past-end pages', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ total: '0', procnotices: [] }))
    .mockResolvedValueOnce(Response.json({ total: '2', procnotices: [] }));
  const empty = await runToolContract(tool, { deadline_to: '2024-02-29' });
  expect(params().has('deadline_strdate')).toBe(false);
  expect(params().get('deadline_enddate')).toBe('2024-02-29');
  expect(JSON.stringify(empty.content)).toContain('No matching notices');
  const past = await runToolContract(tool, { page: 3, per_page: 1 });
  expect(past.structuredContent).toMatchObject({
    totalCount: 2,
    totalPages: 2,
    currentPage: 3,
    notice: expect.stringContaining('past the end'),
  });
});
it.each([
  [{ query: '???' }, 'invalid_query'],
  [{ deadline_from: '2024-02-30' }, 'invalid_date'],
  [{ deadline_from: '2026-02-01', deadline_to: '2026-01-01' }, 'reversed_date_range'],
  [{ countries: ['^'] }, 'invalid_country_code'],
  [{ page: 100002, per_page: 1 }, 'page_out_of_range'],
])('refuses invalid inputs %j before requests', async (input, reason) => {
  const result = await runToolContract(tool, input);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  expect(JSON.stringify(result.content)).toContain(reason);
  expect(fetchMock).not.toHaveBeenCalled();
});
it('classifies upstream failures on both surfaces', async () => {
  fetchMock.mockResolvedValueOnce(new Response('hidden', { status: 403 }));
  const result = await runToolContract(tool, {});
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'upstream_unavailable', retryable: false } },
  });
  expect(JSON.stringify(result.content)).toContain('Retry shortly');
  expect(JSON.stringify(result)).not.toContain('hidden');
});
