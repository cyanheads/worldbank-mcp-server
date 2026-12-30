/**
 * @fileoverview Awards API filters, supplier rows, paging and wire errors.
 * @module tests/tools/worldbank-search-contract-awards.tool.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { worldbankSearchContractAwards as tool } from '@/mcp-server/tools/definitions/worldbank-search-contract-awards.tool.js';
import { CALL_DEADLINE_MS } from '@/services/call-deadline.js';
import { held } from '../helpers/held-fetch.js';

const request = vi.fn<typeof fetch>();
const params = () => new URL(String(request.mock.calls[0]?.[0])).searchParams;
beforeEach(() => {
  request.mockReset();
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('encodes literal filters, preserves repeated awards and does not invent a country or review', async () => {
  const row = {
    wb_contract_number: '1599991',
    contract_signing_date: '15-Jan-2020',
    project_id: 'P156634',
    supplier_contract_amount_usd: 362979.64,
    contract_description: 'Water *works*',
    as_of_date: '29-Dec-2026',
  };
  request.mockResolvedValueOnce(
    Response.json({
      count: 2,
      data: [
        { ...row, supplier: "O'DWYER" },
        { ...row, supplier: 'CONSULTING' },
      ],
    }),
  );
  const result = await runToolContract(tool, {
    project_ids: [' p156634 ', 'P156634'],
    countries: ['CD', 'YE'],
    supplier_countries: 'TL,PS',
    supplier: " O'Dwyer ",
    fiscal_years: [2020, 2026],
    min_amount: 362979.64,
    per_page: 1001,
  });
  expect(params().get('filter')).toBe(
    "project_id in ('P156634') and borrower_country_code in ('ZR','RY') and supplier_country_code in ('TP','GZ') and supplier like '%O''Dwyer%' and fiscal_year in (2020,2026) and supplier_contract_amount_usd >= 362979.64",
  );
  expect(params().get('datasetId')).toBe('DS00005');
  expect(params().get('resourceId')).toBe('RS00005');
  expect(params().get('top')).toBe('1000');
  expect(result.structuredContent).toMatchObject({
    totalCount: 2,
    notice: expect.stringContaining('reduced'),
    awards: [
      {
        contractNumber: '1599991',
        supplier: "O'DWYER",
        reviewType: null,
        supplierCountry: null,
        amountUsd: 362979.64,
        signingDate: '2020-01-15',
        asOf: '2026-12-29',
      },
      { contractNumber: '1599991', supplier: 'CONSULTING', amountUsd: 362979.64 },
    ],
  });
  const text = result.content?.map((b) => (b.type === 'text' ? b.text : '')).join('');
  for (const phrase of [
    'Water \\*works\\*',
    '2020-01-15',
    '2026-12-29',
    'CONSULTING',
    '362979.64',
    '**reviewType:** null',
    'requestedPerPage=1001',
  ])
    expect(text).toContain(phrase);
});

it.each([0, 3])('distinguishes no matches from a page past the end of %i rows', async (count) => {
  request.mockResolvedValueOnce(Response.json({ count, data: [] }));
  const result = await runToolContract(tool, { min_amount: 0, page: 3, per_page: 2 });
  expect(params().get('skip')).toBe('4');
  expect(params().get('filter')).toBe('supplier_contract_amount_usd >= 0');
  expect(result.structuredContent).toMatchObject({
    awards: [],
    totalCount: count,
    notice: expect.stringContaining(count ? 'past the end' : 'No supplier rows'),
  });
});

it.each([
  [
    { supplier: '   ', project_ids: [] as string[], countries: [] as string[] },
    'missing_filter',
    'Set a supplier',
  ],
  [{ supplier: 'S%' }, 'invalid_filter', 'literal text'],
  [{ supplier: 'S_' }, 'invalid_filter', 'literal text'],
  [{ supplier: '[S]' }, 'invalid_filter', 'literal text'],
  [{ supplier_countries: '?' }, 'invalid_country_code', 'economy codes'],
  [{ min_amount: 0, page: Number.MAX_SAFE_INTEGER }, 'page_out_of_range', 'Lower page'],
] as const)('refuses %o before dispatch', async (input, reason, hint) => {
  const result = await runToolContract(tool, input);
  expect(request).not.toHaveBeenCalled();
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
  });
  expect(JSON.stringify(result.content)).toContain(hint);
});

it('rejects malformed identifiers, years and amounts', () => {
  for (const input of [{ project_ids: ['P123'] }, { fiscal_years: [2020.1] }, { min_amount: -1 }])
    expect(tool.input.safeParse(input).success).toBe(false);
});

it('retries a temporary failure and preserves a real zero', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  request.mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(
    Response.json({
      count: 1,
      data: [{ wb_contract_number: '1', supplier_contract_amount_usd: 0 }],
    }),
  );
  const pending = runToolContract(tool, { supplier: 'x' });
  await vi.advanceTimersByTimeAsync(10000);
  expect((await pending).structuredContent).toMatchObject({ awards: [{ amountUsd: 0 }] });
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([
  () => new Response('private response', { status: 404 }),
  () => Response.json({ count: 1, data: [{}] }),
])('classifies an unusable page without retrying or exposing the response', async (response) => {
  request.mockResolvedValueOnce(response());
  const result = await runToolContract(tool, { supplier: 'x' });
  expect(result.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'upstream_unavailable',
        recovery: { hint: expect.stringContaining('Retry') },
      },
    },
  });
  expect(JSON.stringify(result.content)).not.toContain('private response');
  expect(request).toHaveBeenCalledTimes(1);
});

it('reports a held page as an upstream timeout', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  request.mockImplementation((_input, init) => held(init));
  const pending = runToolContract(tool, { supplier: 'x' });
  await vi.advanceTimersByTimeAsync(CALL_DEADLINE_MS);
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    error: {
      data: { reason: 'upstream_timeout', recovery: { hint: expect.stringContaining('Retry') } },
    },
  });
  expect(JSON.stringify(result.content)).toContain('Retry');
});
