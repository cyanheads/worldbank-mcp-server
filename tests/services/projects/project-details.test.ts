/**
 * @fileoverview Project ID selection, completion, results and lender joins through both tool surfaces.
 * @module tests/services/projects/project-details.test
 */
import {
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { worldbankSearchProjects as tool } from '@/mcp-server/tools/definitions/worldbank-search-projects.tool.js';
import { CALL_DEADLINE_MS } from '@/services/call-deadline.js';
import { initProjectsService } from '@/services/projects/projects-service.js';
import { answerAfter, held } from '../../helpers/held-fetch.js';

const request = vi.fn<typeof fetch>();
const params = (n = 0) => new URL(String(request.mock.calls[n]?.[0])).searchParams;
const page = (projects: Record<string, unknown>, total = Object.keys(projects).length) =>
  Response.json({ projects, total: String(total) });
const ledger = (data: unknown[], count = data.length) => Response.json({ data, count });

beforeEach(() => {
  initProjectsService({} as never, createInMemoryStorage());
  request.mockReset();
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('matches normalized exact IDs in addition to query and status, and names only verified misses', async () => {
  request.mockResolvedValueOnce(page({ P146330: { id: 'P146330' } }));
  const result = await runToolContract(tool, {
    project_ids: [' p146330 ', 'P146330', 'P179687'],
    status: ['Closed'],
    query: 'power?',
  });
  expect(params().get('id')).toBe('P146330^P179687');
  expect(params().get('rows')).toBe('2');
  expect(params().get('status_exact')).toBe('Closed');
  expect(params().get('qterm')).toBe('power');
  expect(params().get('fl')?.split(',')).not.toContain('indicators');
  expect(result.structuredContent).toMatchObject({
    projects: [
      { id: 'P146330', results: null, loans: null, financiers: [], completionRating: null },
    ],
    appliedFilters: {
      projectIds: ['P146330', 'P179687'],
      includeLoans: false,
      includeResults: false,
    },
    notice: expect.stringContaining('P179687. Other filters'),
  });
  expect(JSON.stringify(result.content)).toContain('project_ids=P146330, P179687');
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([1, 3])('counts missing IDs without naming paged matches on page %i', async (pageNo) => {
  request.mockResolvedValueOnce(page(pageNo === 1 ? { P146330: { id: 'P146330' } } : {}, 2));
  const result = await runToolContract(tool, {
    project_ids: ['P146330', 'P161885', 'P999999'],
    page: pageNo,
    per_page: 1,
  });
  expect(params().get('os')).toBe(String(pageNo - 1));
  expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining('1 of 3') });
  expect(result.structuredContent).toMatchObject({
    notice: expect.not.stringContaining('P161885'),
  });
  if (pageNo === 3)
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringContaining('past the end'),
    });
});

it('accepts a full ID list, treats [] as unset, and skips empty lender reads', async () => {
  request.mockImplementation(() => Promise.resolve(page({})));
  const ids = Array.from({ length: 100 }, (_, i) => `P${100000 + i}`);
  await runToolContract(tool, { project_ids: ids, include_loans: true });
  await runToolContract(tool, { project_ids: [] });
  expect(params().get('rows')).toBe('100');
  expect(params(1).has('id')).toBe(false);
  for (const list of [[''], ['P100000^P100001'], [...ids, 'P999999']])
    expect(tool.input.safeParse({ project_ids: list }).success).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
});

it('keeps conflicting Bank outcomes, precision, qualitative observations, sparse names and explicit zero USD', async () => {
  request.mockResolvedValueOnce(
    page({
      P164830: {
        id: 'P164830',
        icr_ratings: [
          { outratingind: ' Substantial ', value: null },
          {
            outratingind: 'Moderately Unsatisfactory',
            overallrating: 'Satisfactory',
            value: '2022-12-22',
          },
          { outratingind: 'Substantial', value: '2020-01-01' },
          { outratingind: ' ', value: '2026-12-23' },
          { outratingind: 'Substantial', value: '2026-02-31' },
        ],
        financers: [
          { fincrname: ' Municipalities ', fincr_usd_amt: null, fincr_curr_amt: '345000' },
          { fincrname: 'Ministry', fincr_usd_amt: '0', projectfinancialtype: 'Bilateral Agency' },
        ],
        indicators: [
          {
            Name: null,
            Type: 'Intermediate',
            Subtype: 'Breakdown',
            Baseline: { Value: '0.00' },
            Current: { Value: '89.29', Date: '2017-12-31T00:00:00Z', Comment: 'A *B*' },
            Target: { Value: 'Yes' },
          },
        ],
      },
      P513080: { id: 'P513080', icr_ratings: [{ outratingind: ' ' }] },
    }),
  );
  const result = await runToolContract(tool, {
    include_results: true,
    include_abstract: true,
    include_themes: true,
  });
  expect(params().get('fl')?.split(',')).toEqual(
    expect.arrayContaining([
      'indicators',
      'theme_list',
      'project_abstract',
      'icr_ratings',
      'financers',
    ]),
  );
  expect(result.structuredContent).toMatchObject({
    appliedFilters: { includeResults: true },
    projects: [
      {
        completionRating: {
          outcome: ['Substantial', 'Moderately Unsatisfactory'],
          ratedOn: '2022-12-22',
        },
        financiers: [
          { name: 'Municipalities', amountUsd: null },
          { name: 'Ministry', amountUsd: 0 },
        ],
        results: [
          {
            name: null,
            baseline: { value: '0.00', date: null },
            current: { value: '89.29', date: '2017-12-31', comment: 'A *B*' },
            target: { value: 'Yes' },
          },
        ],
      },
      { completionRating: null, results: [] },
    ],
  });
  const text = result.content?.map((b) => (b.type === 'text' ? b.text : '')).join('');
  for (const phrase of [
    'Substantial, Moderately Unsatisfactory',
    '2022-12-22',
    'Municipalities',
    'Bilateral Agency · 0 USD',
    '0.00',
    '89.29',
    '2017-12-31',
    'A \\*B\\*',
    'Yes',
    '**results:** none',
  ])
    expect(text).toContain(phrase);
  expect(request).toHaveBeenCalledTimes(1);
});

it('reads every lender page, joins only by ID and preserves separate currencies and cents', async () => {
  request
    .mockResolvedValueOnce(
      page({ P146330: { id: 'P146330' }, P513080: { id: 'P513080' }, P999999: { id: 'P999999' } }),
    )
    .mockResolvedValueOnce(
      ledger(
        [
          {
            project_id: 'P146330',
            credit_number: 'IDA61850',
            disbursed_amount_us_: 338517606.38,
            credit_status: 'Repaying',
            currency_of_commitment: 'USD',
            end_of_period: '30-Nov-2026',
          },
        ],
        2,
      ),
    )
    .mockResolvedValueOnce(
      ledger([
        {
          project_id: 'P513080',
          loan_number: 'IBRD99650',
          original_principal_amount: 41800000,
          cancelled_amount: 0,
          currency_of_commitment: '',
          closed_date_most_recent: '19-Dec-2031',
        },
      ]),
    )
    .mockResolvedValueOnce(
      ledger(
        [{ project_id: 'P146330', credit_number: 'IDA61860', disbursed_amount_us_: 102309441.53 }],
        2,
      ),
    );
  const result = await runToolContract(tool, { include_loans: true });
  expect(params(1).get('filter')).toBe("project_id in ('P146330','P513080','P999999')");
  expect(params(2).get('resourceId')).toBe('RS00049');
  expect(params(3).get('skip')).toBe('1');
  expect(result.structuredContent).toMatchObject({
    projects: [
      {
        loans: [
          { asOf: '2026-11-30', disbursed: 338517606.38, lender: 'IDA', status: 'Repaying' },
          { disbursed: 102309441.53 },
        ],
      },
      {
        loans: [
          {
            principal: 41800000,
            cancelled: 0,
            commitmentCurrency: null,
            lender: 'IBRD',
            closingDate: '2031-12-19',
          },
        ],
      },
      { loans: [] },
    ],
  });
  for (const phrase of [
    '338517606.38',
    '102309441.53',
    '2026-11-30',
    'IBRD99650',
    '2031-12-19',
    'include_loans=true',
  ])
    expect(JSON.stringify(result.content)).toContain(phrase);
});

it('isolates an incomplete lender page to its batch', async () => {
  const rows = Object.fromEntries(
    Array.from({ length: 101 }, (_, i) => [`P${100000 + i}`, { id: `P${100000 + i}` }]),
  );
  request.mockResolvedValueOnce(page(rows)).mockImplementation((input) => {
    const p = new URL(String(input)).searchParams;
    return Promise.resolve(
      ledger([], p.get('filter')?.includes('P100100') && p.get('datasetId') === 'DS00047' ? 1 : 0),
    );
  });
  const result = await runToolContract(tool, { include_loans: true, per_page: 101 });
  expect(request).toHaveBeenCalledTimes(5);
  expect(result.structuredContent).toMatchObject({
    projects: expect.arrayContaining([expect.objectContaining({ id: 'P100100', loans: null })]),
    notice: expect.stringContaining('P100100'),
  });
  expect(result.structuredContent).toMatchObject({
    projects: expect.arrayContaining([expect.objectContaining({ id: 'P100000', loans: [] })]),
  });
});

it('retains project data when finance requests exhaust the remaining budget', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  request
    .mockImplementationOnce((_url, init) =>
      answerAfter(30000, () => page({ P146330: { id: 'P146330' } }), init),
    )
    .mockImplementation((_url, init) => held(init));
  const pending = runToolContract(tool, { include_loans: true });
  await vi.advanceTimersByTimeAsync(CALL_DEADLINE_MS);
  expect((await pending).structuredContent).toMatchObject({
    projects: [{ loans: null }],
    notice: expect.stringContaining('P146330'),
  });
});

it('does not degrade caller cancellation into a loan notice', async () => {
  const controller = new AbortController();
  request
    .mockResolvedValueOnce(page({ P146330: { id: 'P146330' } }))
    .mockImplementation((_url, init) => {
      const pending = held(init);
      controller.abort();
      return pending;
    });
  await expect(
    tool.handler(
      tool.input.parse({ include_loans: true }),
      createMockContext({ errors: tool.errors, signal: controller.signal }),
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
});
