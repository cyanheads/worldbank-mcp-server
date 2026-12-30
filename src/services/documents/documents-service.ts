/**
 * @fileoverview World Bank Documents & Reports (WDS) API service. Wraps `/wds`
 * to list disclosed project documents (restructuring papers, ISRs, procurement
 * plans, appraisals) for 1–100 project IDs, newest first, under the server's
 * shared call-deadline and retry discipline.
 * @module services/documents/documents-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  serializationError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { defaultIsTransient, fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  CALL_DEADLINE_MS,
  DOCUMENTS_TIMEOUT_HINT,
  retryWithinCallDeadline,
  withCallDeadline,
} from '@/services/call-deadline.js';
import { normalizeProjectIds } from '@/services/project-ids.js';
import { MAX_PROJECT_DOCUMENTS_PER_PAGE } from '@/services/response-budget.js';
import {
  applyDocumentDates,
  type DateRange,
  MAX_SEARCH_OFFSET,
  searchOffset,
} from './search-filters.js';
import { documentRecord, type ProjectDocument, type RawProjectDocument } from './types.js';

export { DOCUMENTS_TIMEOUT_HINT };

/** Minimal request-context shape that satisfies fetchWithTimeout. */
type ReqCtx = Context & Record<string, unknown>;

/**
 * Largest `os` the WDS endpoint accepts. Past it Azure Search returns HTTP 400
 * (`$skip` out of range) with internal search-cluster URLs in the body.
 */
export const MAX_DOCUMENTS_OFFSET = MAX_SEARCH_OFFSET;
const primary = 'https://search.worldbank.org/api/v3';
const legacy = 'https://search.worldbank.org/api/v2';
const facetsSchema = z.record(
  z.string(),
  z.object({ name: z.string(), count: z.number().int().nonnegative() }),
);
function readFacets(value: unknown) {
  const parsed = z
    .object({ count_exact: facetsSchema.optional(), docty_exact: facetsSchema.optional() })
    .safeParse(value ?? {});
  if (!parsed.success) throw serializationError('Invalid WDS facet counts.');
  return {
    countries: Object.values(parsed.data.count_exact ?? {}),
    documentTypes: Object.values(parsed.data.docty_exact ?? {}),
  };
}
type WdsPage = { raw: RawProjectDocument[]; total: number; facets: unknown };

/** Separator for multi-value `proid` and `docty_exact` filters. */
const MULTI_VALUE_SEPARATOR = '^';

/** Fields requested via `fl`. `id` identifies document rows apart from metadata keys. */
const DOCUMENT_FIELDS = [
  'id',
  'projectid',
  'docdt',
  'docty',
  'repnb',
  'display_title',
  'url',
  'lang',
  'pdfurl',
].join(',');

// ─── Input normalization ─────────────────────────────────────────────────────

/**
 * Trim and deduplicate exact upstream `docty` names in first-seen order,
 * preserving case (`docty_exact` is case-sensitive upstream). Rejects blank
 * entries or entries containing the `^` multi-value separator.
 */
export function normalizeDocumentTypes(documentTypes: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of documentTypes) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.includes(MULTI_VALUE_SEPARATOR)) {
      throw validationError(
        'Document types must be nonblank and cannot contain the caret separator; send each type as a separate array element.',
        { reason: 'invalid_document_type', retryable: false },
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

// ─── Error classification ────────────────────────────────────────────────────

/**
 * Translate a non-2xx from WDS into a classified `upstream_unavailable` error
 * without echoing upstream error bodies (which expose Azure Search hostnames).
 */
function classifyDocumentsError(error: McpError): McpError {
  const status = Number(error.data?.status ?? error.data?.statusCode);
  if (!Number.isFinite(status)) return error;

  const transient = defaultIsTransient(error);
  const retryAfter = error.data?.retryAfter;
  return serviceUnavailable(
    `The World Bank Documents & Reports API answered HTTP ${status}.`,
    {
      reason: 'upstream_unavailable',
      status,
      retryable: transient,
      ...(!transient && {
        recovery: {
          hint: 'Check project_ids and document_types values, or verify the World Bank Documents & Reports API endpoint.',
        },
      }),
      ...(retryAfter !== undefined && { retryAfter }),
    },
    { cause: error },
  );
}

// ─── Response normalization ──────────────────────────────────────────────────

/** Narrow an ISO timestamp (`2025-02-18T00:00:00Z`) to its calendar date (`YYYY-MM-DD`). */
function toCalendarDate(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? (match[1] as string) : trimmed;
}

/** Collapse runs of whitespace (including embedded newlines/indentation) to single spaces. */
function collapseWhitespace(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\s+/g, ' ');
}

/** Trim a nullable string; empty/blank reads as null. */
function cleanString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Split comma-separated `projectid` into deduplicated non-empty IDs; empty when omitted. */
function parseProjectIds(value: string | null | undefined): string[] {
  if (typeof value !== 'string') return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  }
  return ids;
}

/** Upgrade `http://` links published by WDS to `https://`; preserve valid `https://`. */
function normalizeDocumentUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('http://')) return `https://${trimmed.slice(7)}`;
  if (lower.startsWith('https://')) return trimmed;
  return null;
}

const count = z
  .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.int().nonnegative());
const envelope = z.object({
  total: count,
  os: count.optional(),
  documents: z.record(z.string(), z.unknown()),
});

/** A short, missing or overfull page must never change which index wins the merge. */
function parsePage(text: string, url: string): WdsPage {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (cause) {
    throw serializationError('The Documents API returned invalid JSON.', {}, { cause });
  }
  const parsed = envelope.safeParse(data);
  if (!parsed.success) throw serializationError('The Documents API returned an invalid page.');
  const { total, os, documents } = parsed.data;
  const params = new URL(url).searchParams;
  const offset = Number(params.get('os'));
  const rows = Number(params.get('rows') ?? 1);
  const raw: RawProjectDocument[] = [];
  for (const [key, entry] of Object.entries(documents)) {
    if (!/^D\d+$/.test(key)) continue;
    const row = documentRecord.safeParse(entry);
    const id = key.slice(1);
    if (!row.success || (row.data.id != null && row.data.id !== id)) {
      throw serializationError('The Documents API returned an invalid document record.');
    }
    raw.push({ ...row.data, id });
  }
  if (
    (os !== undefined && os !== offset) ||
    raw.length !== Math.max(0, Math.min(rows, total - offset))
  ) {
    throw serializationError(
      'The Documents API returned records inconsistent with the requested page.',
    );
  }
  return { raw, total, facets: documents.facets };
}

function normalizeDocument(raw: RawProjectDocument): ProjectDocument {
  return {
    id: cleanString(raw.id),
    language: cleanString(raw.lang),
    pdfUrl: normalizeDocumentUrl(raw.pdfurl),
    projectIds: parseProjectIds(raw.projectid),
    date: toCalendarDate(raw.docdt),
    type: cleanString(raw.docty),
    reportNumber: cleanString(raw.repnb),
    title: collapseWhitespace(raw.display_title),
    url: normalizeDocumentUrl(raw.url),
  };
}

// ─── Service ─────────────────────────────────────────────────────────────────

export type ProjectDocumentsOptions = DateRange & {
  /** Exact upstream document type names (`docty_exact`), combined as OR; omitted or empty = all types. */
  documentTypes?: readonly string[];
  page: number;
  perPage: number;
  /** 1–100 World Bank project IDs (`P` + 6 digits), combined as OR. */
  projectIds: readonly string[];
};

export type ProjectDocumentsResult = {
  incomplete?: boolean;
  documents: ProjectDocument[];
  page: number;
  pages: number;
  /** Page size actually served, after clamping to `MAX_PROJECT_DOCUMENTS_PER_PAGE`. */
  perPage: number;
  total: number;
};

export class DocumentsService {
  private readonly baseUrl: string;

  constructor(_config: AppConfig, _storage: StorageService) {
    this.baseUrl = getServerConfig().documentsBaseUrl.replace(/\/$/, '');
  }

  /** Exact lookups use the same authority as the configured listing. */
  async documentById(id: string, ctx: Context) {
    const params = new URLSearchParams({ format: 'json', id, fl: `${DOCUMENT_FIELDS},txturl` });
    const { raw, total } = await this.fetchPage(`${this.baseUrl}/wds?${params}`, ctx);
    if (!total && !raw.length)
      throw notFound('No document matched this ID.', {
        reason: 'document_not_found',
        retryable: false,
      });
    const record = raw[0];
    if (total !== 1 || raw.length !== 1 || record?.id !== id)
      throw serializationError('The document lookup did not return the requested ID.');
    return { document: normalizeDocument(record), textUrl: cleanString(record.txturl) };
  }

  /** Archive search needs the full projection because an explicit authors field drops the names. */
  async searchDocuments(
    opts: DateRange & {
      query?: string;
      countries: string[];
      languages: string[];
      documentTypes: string[];
      sort: 'newest' | 'relevance';
      includeAbstract: boolean;
      offset: number;
      rows: number;
    },
    ctx: Context,
  ) {
    const params = new URLSearchParams({
      format: 'json',
      fl: '*',
      fct: 'count_exact,docty_exact',
      os: String(opts.offset),
      rows: String(opts.rows),
    });
    if (opts.query) params.set('qterm', opts.query);
    if (opts.countries.length) params.set('countrycode_exact', opts.countries.join('^'));
    if (opts.languages.length) params.set('lang_exact', opts.languages.join('^'));
    if (opts.documentTypes.length) params.set('docty_exact', opts.documentTypes.join('^'));
    if (opts.sort === 'newest') {
      params.set('srt', 'docdt');
      params.set('order', 'desc');
    }
    applyDocumentDates(params, opts);
    const { raw, total, facets } = await this.fetchPage(`${this.baseUrl}/wds?${params}`, ctx);
    return {
      total,
      facets: readFacets(facets),
      documents: raw.map((row) => ({
        ...normalizeDocument(row),
        countries: cleanString(row.count),
        countryCodes: parseProjectIds(row.countrycode),
        authors: Object.values(row.authors ?? {}).flatMap((item) =>
          item.author?.trim() ? [item.author.trim()] : [],
        ),
        ...(opts.includeAbstract && { abstract: cleanString(row.abstracts?.['cdata!']) }),
      })),
    };
  }

  private fetchPage(url: string, ctx: Context): Promise<WdsPage> {
    ctx.log.debug('Fetching World Bank project documents', { url });

    return retryWithinCallDeadline(
      ctx,
      'documents',
      async ({ signal, timeoutMs }) => {
        let text: string;
        try {
          const response = await fetchWithTimeout(url, timeoutMs, ctx as ReqCtx, { signal });
          text = await response.text();
        } catch (error) {
          if (
            error instanceof McpError &&
            (error.data?.status ?? error.data?.statusCode) === 400 &&
            new URL(url).searchParams.has('qterm')
          )
            throw validationError(
              'The Documents API could not parse this search.',
              { reason: 'invalid_query', retryable: false },
              { cause: error },
            );
          if (error instanceof McpError) throw classifyDocumentsError(error);
          signal.throwIfAborted();
          throw serviceUnavailable(
            'The Documents API request was interrupted.',
            {
              reason: 'upstream_unavailable',
              retryable: true,
            },
            { cause: error },
          );
        }

        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable(
            'The World Bank Documents & Reports API returned an HTML error page — likely rate-limited or temporarily unavailable.',
            { reason: 'upstream_unavailable', retryable: true },
          );
        }

        return parsePage(text, url);
      },
      // attemptTimeoutMs applies only without a call deadline, which getProjectDocuments always starts.
      { attemptTimeoutMs: CALL_DEADLINE_MS, baseDelayMs: 1000 },
    );
  }

  /**
   * List disclosed World Bank project documents for 1–100 project IDs, ordered
   * newest first (`docdt` descending).
   */
  async getProjectDocuments(
    opts: ProjectDocumentsOptions,
    ctx: Context,
  ): Promise<ProjectDocumentsResult> {
    ctx = withCallDeadline(ctx);
    const projectIds = normalizeProjectIds(opts.projectIds);
    const documentTypes = normalizeDocumentTypes(opts.documentTypes ?? []);

    // Upstream silently caps rows at 1,000 while echoing larger values.
    const rows = Math.min(opts.perPage, MAX_PROJECT_DOCUMENTS_PER_PAGE);
    const offset = searchOffset(opts.page, rows);
    const params = new URLSearchParams({
      format: 'json',
      proid: projectIds.join('^'),
      srt: 'docdt',
      order: 'desc',
      fl: DOCUMENT_FIELDS,
    });
    if (documentTypes.length) params.set('docty_exact', documentTypes.join('^'));
    applyDocumentDates(params, opts);
    const read = (base: string, start: number, size: number) =>
      this.fetchPage(`${base}/wds?${params}&os=${start}&rows=${size}`, ctx);
    const page = await read(this.baseUrl, offset, rows);
    const result = (raw: RawProjectDocument[], total: number): ProjectDocumentsResult => ({
      documents: raw.map(normalizeDocument),
      total,
      page: opts.page,
      pages: Math.max(1, Math.ceil(total / rows)),
      perPage: rows,
    });
    if (this.baseUrl !== primary) return result(page.raw, page.total);

    /** The two indexes have different membership. Only a complete ID union can give a stable page and total. */
    const collect = async (base: string, initial?: WdsPage) => {
      const size = MAX_PROJECT_DOCUMENTS_PER_PAGE;
      const first =
        initial && initial.raw.length === initial.total ? initial : await read(base, 0, size);
      const byId = new Map<string, RawProjectDocument>();
      if (first.total > MAX_SEARCH_OFFSET + size) return;
      for (let start = 0; start < first.total; start += size) {
        const current = start === 0 ? first : await read(base, start, size);
        if (
          current.total !== first.total ||
          current.raw.length !== Math.min(size, first.total - start)
        )
          return;
        for (const doc of current.raw) {
          if (!doc.id || byId.has(doc.id)) return;
          byId.set(doc.id, doc);
        }
      }
      return byId;
    };
    const partial = () => ({ ...result(page.raw, page.total), incomplete: true });
    let older: Awaited<ReturnType<typeof collect>>;
    try {
      older = await collect(legacy);
    } catch (error) {
      if (
        ctx.signal.aborted ||
        !(error instanceof McpError) ||
        error.code === JsonRpcErrorCode.RequestCancelled
      )
        throw error;
      return partial();
    }
    if (!older) return partial();
    if (!older.size) return result(page.raw, page.total);
    if (page.total > MAX_SEARCH_OFFSET + MAX_PROJECT_DOCUMENTS_PER_PAGE) return partial();
    const all = await collect(primary, page);
    if (!all || all.size !== page.total) {
      throw serializationError(
        'The current document index changed while paging. Repeat the search.',
      );
    }
    for (const [id, doc] of older) if (!all.has(id)) all.set(id, doc);
    const ordered = [...all.values()].sort(
      (a, b) =>
        (b.docdt?.slice(0, 10) ?? '').localeCompare(a.docdt?.slice(0, 10) ?? '') ||
        (b.id ?? '').localeCompare(a.id ?? ''),
    );
    return result(ordered.slice(offset, offset + rows), ordered.length);
  }
}

// ─── Init/accessor pattern ───────────────────────────────────────────────────

let _service: DocumentsService | undefined;

export function initDocumentsService(config: AppConfig, storage: StorageService): void {
  _service = new DocumentsService(config, storage);
}

export function getDocumentsService(): DocumentsService {
  if (!_service) {
    throw new Error('DocumentsService not initialized — call initDocumentsService() in setup()');
  }
  return _service;
}
