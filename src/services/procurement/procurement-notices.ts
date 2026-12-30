/**
 * @fileoverview World Bank procurement notices, including optional bidder instructions.
 * @module services/procurement/procurement-notices
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import {
  McpError,
  serializationError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient, fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { type DefaultTreeAdapterTypes, parseFragment } from 'parse5';
import { CALL_DEADLINE_MS, retryWithinCallDeadline } from '@/services/call-deadline.js';
import type { DateRange } from '@/services/documents/search-filters.js';

/** Exact values of the notice_type_exact facet. */
export const noticeTypes = [
  'Invitation for Bids',
  'Request for Expression of Interest',
  'Invitation for Prequalification',
  'General Procurement Notice',
  'Contract Award',
  'Goods and Works Award',
  'Small Contracts Award',
] as const;

const value = z
  .string()
  .nullish()
  .transform((s) => s?.trim() || null);
const notice = z.object({
  id: z.string().regex(/^OP\d+$/),
  notice_type: value,
  noticedate: value,
  notice_lang_name: value,
  project_ctry_name: value,
  project_id: value,
  project_name: value,
  bid_reference_no: value,
  bid_description: value,
  procurement_method_name: value,
  submission_deadline_date: value,
  submission_deadline_time: value,
  contact_organization: value,
  contact_name: value,
  contact_address: value,
  contact_email: value,
  contact_phone_no: value,
  contact_web_url: value,
  notice_text: value,
});
const envelope = z.object({
  total: z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]),
  procnotices: z.array(notice),
});

const blocks = new Set([
  'p',
  'div',
  'tr',
  'li',
  'br',
  'table',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'ul',
  'ol',
  'blockquote',
  'pre',
]);

/** Retain bidder instructions, paragraph breaks, table cells and link destinations. */
function noticeText(html: string | null) {
  if (!html) return null;
  const parts: string[] = [];
  const stack: (DefaultTreeAdapterTypes.ChildNode | string)[] =
    parseFragment(html).childNodes.reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (typeof node === 'string') {
      parts.push(node);
      continue;
    }
    if ('value' in node) {
      parts.push(node.value);
      continue;
    }
    if (!('tagName' in node) || ['style', 'script', 'template'].includes(node.tagName)) continue;
    const separator = blocks.has(node.tagName)
      ? '\n'
      : ['td', 'th'].includes(node.tagName)
        ? '\t'
        : '';
    if (separator) {
      parts.push(separator);
      stack.push(separator);
    }
    if (node.tagName === 'a') {
      const href = node.attrs.find((a) => a.name === 'href')?.value;
      if (href) stack.push(` (${href})`);
    }
    for (const child of node.childNodes.reverse()) stack.push(child);
  }
  return (
    parts
      .join('')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n') || null
  );
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function publicationDate(date: string | null) {
  if (!date) return null;
  const [day, month, year] = date.split('-');
  if (!day || !month || !year) return null;
  const iso = `${year}-${String(months.indexOf(month) + 1).padStart(2, '0')}-${day.padStart(2, '0')}`;
  return z.iso.date().safeParse(iso).success ? iso : null;
}

/** Search the v2 notice feed. v3 serves the project catalogue but has no notices endpoint. */
export async function procurementNotices(
  opts: DateRange & {
    countries: string[];
    projectIds: string[];
    types: string[];
    query?: string;
    upcoming: boolean;
    includeDetails: boolean;
    rows: number;
    offset: number;
  },
  ctx: Context,
) {
  const params = new URLSearchParams({
    format: 'json',
    rows: String(opts.rows),
    os: String(opts.offset),
    srt: opts.upcoming ? 'submission_deadline_date' : 'noticedate',
    order: opts.upcoming ? 'asc' : 'desc',
  });
  if (!opts.includeDetails)
    params.set(
      'fl',
      Object.keys(notice.shape)
        .filter((key) => key !== 'notice_text' && !key.startsWith('contact_'))
        .join(','),
    );
  if (opts.query) params.set('qterm', opts.query);
  if (opts.projectIds.length) params.set('project_id', opts.projectIds.join('^'));
  if (opts.countries.length) params.set('project_ctry_code_exact', opts.countries.join('^'));
  if (opts.types.length) params.set('notice_type_exact', opts.types.join('^'));
  if (opts.dateFrom) params.set('deadline_strdate', opts.dateFrom);
  if (opts.dateTo) params.set('deadline_enddate', opts.dateTo);
  const url = `https://search.worldbank.org/api/v2/procnotices?${params}`;
  const data = await retryWithinCallDeadline(
    ctx,
    'procurement',
    async ({ signal, timeoutMs }) => {
      let response: Response;
      try {
        response = await fetchWithTimeout(
          url,
          timeoutMs,
          ctx as Context & Record<string, unknown>,
          { signal },
        );
      } catch (error) {
        if (!(error instanceof McpError)) throw error;
        const status = Number(error.data?.status ?? error.data?.statusCode);
        if (!Number.isFinite(status)) throw error;
        if (status === 400 && opts.query)
          throw validationError(
            'The notices API could not parse this search.',
            { reason: 'invalid_query', retryable: false },
            { cause: error },
          );
        throw serviceUnavailable(
          `The notices API answered HTTP ${status}.`,
          {
            reason: 'upstream_unavailable',
            status,
            retryable: defaultIsTransient(error),
            ...(error.data?.retryAfter !== undefined && { retryAfter: error.data.retryAfter }),
          },
          { cause: error },
        );
      }
      const body = await response.text();
      if (body.trimStart().startsWith('<'))
        throw serviceUnavailable('The notices API returned HTML.', {
          reason: 'upstream_unavailable',
          retryable: true,
        });
      try {
        return envelope.parse(JSON.parse(body));
      } catch (cause) {
        throw serializationError('The notices API returned an invalid response.', {}, { cause });
      }
    },
    { attemptTimeoutMs: CALL_DEADLINE_MS },
  );
  return {
    total: Number(data.total),
    notices: data.procnotices.map((row) => ({
      id: row.id,
      type: row.notice_type,
      description: row.bid_description,
      referenceNumber: row.bid_reference_no,
      procurementMethod: row.procurement_method_name,
      projectId: row.project_id,
      projectName: row.project_name,
      country: row.project_ctry_name,
      publishedDate: publicationDate(row.noticedate),
      deadlineDate: row.submission_deadline_date?.slice(0, 10) ?? null,
      deadlineTime: row.submission_deadline_time,
      language: row.notice_lang_name,
      url: `https://projects.worldbank.org/en/projects-operations/procurement-detail/${row.id}`,
      ...(opts.includeDetails && {
        text: noticeText(row.notice_text),
        contact: {
          organization: row.contact_organization,
          name: row.contact_name,
          address: row.contact_address,
          email: row.contact_email,
          phone: row.contact_phone_no,
          website: row.contact_web_url,
        },
      }),
    })),
  };
}
