/**
 * @fileoverview Read one validated page from the World Bank Finances One datasets.
 * @module services/finances/finances-one
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { CALL_DEADLINE_MS, retryWithinCallDeadline } from '@/services/call-deadline.js';

const resources = {
  IDA: { datasetId: 'DS00001', resourceId: 'RS00001' },
  IBRD: { datasetId: 'DS00047', resourceId: 'RS00049' },
  awards: { datasetId: 'DS00005', resourceId: 'RS00005' },
} as const;

const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const calendar = z.iso.date();

/** Finances One publishes English day-month-year dates, independent of local time zone. */
export const financeDate = z
  .string()
  .nullish()
  .transform((value) => {
    if (!value) return null;
    const [day, month, year] = value.trim().split('-');
    if (!day || !month || !year) return null;
    const ordinal = months.indexOf(month) + 1;
    return (
      calendar.safeParse(`${year}-${String(ordinal).padStart(2, '0')}-${day.padStart(2, '0')}`)
        .data ?? null
    );
  });

/** SQL-style string literal inside the fixed filter expressions of Finances One. */
export function quoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Only transient failures retry. A malformed page cannot prove the absence of records. */
export function financePage<T extends z.ZodType>(
  dataset: keyof typeof resources,
  row: T,
  filter: string,
  top: number,
  skip: number,
  ctx: Context,
) {
  const params = new URLSearchParams({
    ...resources[dataset],
    filter,
    top: String(top),
    skip: String(skip),
  });
  const url = `https://datacatalogapi.worldbank.org/dexapps/fone/api/apiservice?${params}`;
  const schema = z.object({ count: z.number().int().nonnegative(), data: z.array(row) });
  return retryWithinCallDeadline(
    ctx,
    'finances',
    async ({ signal, timeoutMs }) => {
      let text: string;
      try {
        const response = await fetchWithTimeout(
          url,
          timeoutMs,
          ctx as Context & Record<string, unknown>,
          { signal },
        );
        text = await response.text();
      } catch (err) {
        ctx.signal.throwIfAborted();
        if (err instanceof Error && err.name === 'AbortError') throw err;
        if (
          !(
            err instanceof McpError ||
            err instanceof TypeError ||
            (err instanceof Error && err.name === 'TimeoutError')
          )
        )
          throw err;
        const status =
          err instanceof McpError ? Number(err.data?.status ?? err.data?.statusCode) : NaN;
        const retryAfter = err instanceof McpError ? err.data?.retryAfter : undefined;
        throw serviceUnavailable(
          'Finances One could not return this page.',
          {
            reason: 'upstream_unavailable',
            retryable: !Number.isFinite(status) || [408, 429, 500, 502, 503, 504].includes(status),
            ...(Number.isFinite(status) && { status }),
            ...(typeof retryAfter === 'number' && { retryAfter }),
          },
          { cause: err },
        );
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch (err) {
        throw serviceUnavailable(
          'Finances One returned a non-JSON page.',
          { reason: 'upstream_unavailable', retryable: text.trimStart().startsWith('<') },
          { cause: err },
        );
      }
      const page = schema.safeParse(raw);
      if (
        !page.success ||
        page.data.data.length > top ||
        page.data.data.length > Math.max(0, page.data.count - skip) ||
        (skip < page.data.count && !page.data.data.length)
      ) {
        throw serviceUnavailable('Finances One returned an inconsistent page.', {
          reason: 'upstream_unavailable',
          retryable: false,
        });
      }
      return page.data;
    },
    { attemptTimeoutMs: CALL_DEADLINE_MS, baseDelayMs: 1000 },
  );
}
