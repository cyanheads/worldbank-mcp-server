/**
 * @fileoverview Concurrent callers, publication failures and expiration of a shared workbook.
 * @module tests/services/workbooks/workbook.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { dailyWorkbook, workbookBytes } from '@/services/workbooks/workbook.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('shares a download, lets one waiter cancel and expires after a day', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const gate = Promise.withResolvers<string>();
  const load = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue('second');
  const read = dailyWorkbook(load);
  const controller = new AbortController();
  const first = read({ ...createMockContext(), signal: controller.signal });
  const second = read(createMockContext());
  controller.abort();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  gate.resolve('first');
  expect(await second).toBe('first');
  const start = Date.now();
  vi.setSystemTime(start + 86_399_999);
  expect(await read(createMockContext())).toBe('first');
  vi.setSystemTime(start + 86_400_000);
  expect(await read(createMockContext())).toBe('second');
  expect(load).toHaveBeenCalledTimes(2);
});
it('discards a failed refresh and never reuses a rejected promise', async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error('bad sheet')).mockResolvedValueOnce('ok');
  const read = dailyWorkbook(load);
  await expect(read(createMockContext())).rejects.toMatchObject({
    data: { reason: 'upstream_unavailable' },
  });
  expect(await read(createMockContext())).toBe('ok');
});
it('rejects links to an unexpected origin before fetching', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  for (const u of [
    'https://invalid.example/sheet.xlsx',
    'http://thedocs.worldbank.org/sheet.xlsx',
    'https://x@thedocs.worldbank.org/sheet.xlsx',
  ]) {
    await expect(
      workbookBytes(u, 'https://thedocs.worldbank.org', createMockContext()),
    ).rejects.toThrow('Unexpected');
  }
  expect(request).not.toHaveBeenCalled();
});
