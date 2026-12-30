/**
 * @fileoverview World Bank workbook discovery, shared daily refreshes and bounded sheet reads.
 * @module services/workbooks/workbook
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { streamXlsxRows } from 'hucre/xlsx';
import {
  CALL_DEADLINE_MS,
  retryWithinCallDeadline,
  withCallDeadline,
} from '@/services/call-deadline.js';
import { awaitSharedLoad, sharedLoadContext } from '@/services/shared-load.js';

/** Cache only a fully parsed release. Each waiter keeps its own cancellation and deadline. */
export function dailyWorkbook<T>(load: (ctx: Context) => Promise<T>) {
  let ready: { data: T; expiresAt: number } | undefined;
  let loading: Promise<T> | undefined;
  return async (context: Context): Promise<T> => {
    context.signal.throwIfAborted();
    if (ready && Date.now() < ready.expiresAt) return ready.data;
    const ctx = withCallDeadline(context);
    if (!loading) {
      const shared = withCallDeadline(sharedLoadContext(ctx, CALL_DEADLINE_MS));
      loading = load(shared)
        .then((data) => {
          shared.signal.throwIfAborted();
          ready = { data, expiresAt: Date.now() + 86_400_000 };
          return data;
        })
        .catch((cause: unknown) => {
          if (cause instanceof McpError && cause.data?.reason === 'upstream_timeout') throw cause;
          throw serviceUnavailable(
            'The World Bank workbook could not be read. Retry later or check the source publication.',
            { reason: 'upstream_unavailable', retryable: true },
            { cause },
          );
        })
        .finally(() => {
          loading = undefined;
        });
    }
    return await awaitSharedLoad(loading, ctx, 'workbooks');
  };
}

/** Do not let links from a discovery page redirect the fetch outside the selected publication origin. */
export async function workbookBytes(
  url: string,
  expectedOrigin: string,
  ctx: Context,
): Promise<Uint8Array> {
  const target = new URL(url);
  if (target.origin !== expectedOrigin || target.username || target.password)
    throw new Error('Unexpected World Bank publication origin.');
  return await retryWithinCallDeadline(
    ctx,
    'workbooks',
    async ({ signal, timeoutMs }) => {
      const response = await fetchWithTimeout(
        target.href,
        timeoutMs,
        ctx as Context & Record<string, unknown>,
        { signal, redirect: 'error' },
      );
      return new Uint8Array(await response.arrayBuffer());
    },
    { attemptTimeoutMs: CALL_DEADLINE_MS, maxRetries: 2 },
  );
}

/** Select a worksheet by name. Source dates in these publications are text or integer years. */
export async function workbookRows(bytes: Uint8Array, sheet: string, ctx: Context) {
  const rows: unknown[][] = [];
  for await (const row of streamXlsxRows(bytes, {
    sheet,
    dates: 'serial',
    maxDecompressedBytes: 16 * 1024 * 1024,
  })) {
    ctx.signal.throwIfAborted();
    rows.push(row.values);
  }
  if (rows.length === 0) throw new Error(`No rows in ${sheet}.`);
  return rows;
}
