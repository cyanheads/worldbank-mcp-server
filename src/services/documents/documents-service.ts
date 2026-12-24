/**
 * @fileoverview World Bank Documents & Reports (WDS) API service. Wraps `/wds`
 * to list disclosed project documents (restructuring papers, ISRs, procurement
 * plans, appraisals) for 1–100 project IDs, newest first, under the server's
 * shared call-deadline and retry discipline.
 * @module services/documents/documents-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  McpError,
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
import { MAX_PROJECT_DOCUMENTS_PER_PAGE } from '@/services/response-budget.js';
import type { ProjectDocument, RawDocumentsEnvelope, RawProjectDocument } from './types.js';

export { DOCUMENTS_TIMEOUT_HINT };

/** Minimal request-context shape that satisfies fetchWithTimeout. */
type ReqCtx = Context & Record<string, unknown>;

/**
 * Largest `os` the WDS endpoint accepts. Past it Azure Search returns HTTP 400
 * (`$skip` out of range) with internal search-cluster URLs in the body.
 */
export const MAX_DOCUMENTS_OFFSET = 100_000;

/** Largest number of project IDs one `proid` query accepts. */
export const MAX_PROJECT_IDS = 100;

/** Separator for multi-value `proid` and `docty_exact` filters. */
const MULTI_VALUE_SEPARATOR = '^';

/** A single World Bank project ID (`P` + 6 digits), case-insensitive without `/i`. */
const PROJECT_ID_PATTERN = /^[Pp][0-9]{6}$/;

/** Fields requested via `fl`. `id` identifies document rows apart from metadata keys. */
const DOCUMENT_FIELDS = ['id', 'projectid', 'docdt', 'docty', 'repnb', 'display_title', 'url'].join(
  ',',
);

// ─── Input normalization ─────────────────────────────────────────────────────

/**
 * Trim, uppercase, validate (`P` + 6 digits), and deduplicate project IDs in
 * first-seen order. Rejects empty, >100, or malformed inputs before any request.
 */
export function normalizeProjectIds(projectIds: readonly string[]): string[] {
  if (projectIds.length === 0 || projectIds.length > MAX_PROJECT_IDS) {
    throw validationError(
      `project_ids must contain between 1 and ${MAX_PROJECT_IDS} project IDs (received ${projectIds.length}).`,
      { reason: 'invalid_project_id', retryable: false },
    );
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of projectIds) {
    const trimmed = raw.trim();
    if (!PROJECT_ID_PATTERN.test(trimmed)) {
      throw validationError(
        `Project ID "${raw}" must be P followed by 6 digits, such as P146330.`,
        { reason: 'invalid_project_id', retryable: false },
      );
    }
    const upper = trimmed.toUpperCase();
    if (!seen.has(upper)) {
      seen.add(upper);
      normalized.push(upper);
    }
  }
  return normalized;
}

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

/**
 * Whether an entry inside `documents` is a document record rather than metadata
 * such as `"facets": {}`. Requires a plain object with at least one expected
 * string field.
 */
function isRawDocumentRecord(key: string, value: unknown): value is RawProjectDocument {
  if (key === 'facets') return false;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' ||
    typeof record.docdt === 'string' ||
    typeof record.docty === 'string' ||
    typeof record.repnb === 'string' ||
    typeof record.display_title === 'string' ||
    typeof record.projectid === 'string' ||
    typeof record.url === 'string'
  );
}

function normalizeDocument(raw: RawProjectDocument): ProjectDocument {
  return {
    projectIds: parseProjectIds(raw.projectid),
    date: toCalendarDate(raw.docdt),
    type: cleanString(raw.docty),
    reportNumber: cleanString(raw.repnb),
    title: collapseWhitespace(raw.display_title),
    url: normalizeDocumentUrl(raw.url),
  };
}

// ─── Service ─────────────────────────────────────────────────────────────────

export type ProjectDocumentsOptions = {
  /** Exact upstream document type names (`docty_exact`), combined as OR; omitted or empty = all types. */
  documentTypes?: readonly string[];
  page: number;
  perPage: number;
  /** 1–100 World Bank project IDs (`P` + 6 digits), combined as OR. */
  projectIds: readonly string[];
};

export type ProjectDocumentsResult = {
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

  private buildUrl(opts: {
    documentTypes: readonly string[];
    offset: number;
    projectIds: readonly string[];
    rows: number;
  }): string {
    const qs = new URLSearchParams({
      format: 'json',
      proid: opts.projectIds.join(MULTI_VALUE_SEPARATOR),
      srt: 'docdt',
      order: 'desc',
      fl: DOCUMENT_FIELDS,
      rows: String(opts.rows),
      os: String(opts.offset),
    });
    if (opts.documentTypes.length > 0) {
      qs.set('docty_exact', opts.documentTypes.join(MULTI_VALUE_SEPARATOR));
    }
    return `${this.baseUrl}/wds?${qs.toString()}`;
  }

  private fetchPage(
    url: string,
    ctx: Context,
  ): Promise<{ raw: RawProjectDocument[]; total: number }> {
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
          if (error instanceof McpError) throw classifyDocumentsError(error);
          throw error;
        }

        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable(
            'The World Bank Documents & Reports API returned an HTML error page — likely rate-limited or temporarily unavailable.',
            { reason: 'upstream_unavailable', retryable: true },
          );
        }

        let parsed: RawDocumentsEnvelope;
        try {
          parsed = JSON.parse(text) as RawDocumentsEnvelope;
        } catch (error) {
          throw serializationError(
            'The World Bank Documents & Reports API returned a response that is not JSON.',
            { url },
            { cause: error },
          );
        }

        const documents = parsed.documents;
        if (typeof documents !== 'object' || documents === null || Array.isArray(documents)) {
          throw serializationError(
            'The World Bank Documents & Reports API returned a response without the expected documents object.',
            { url },
          );
        }

        const total = Number(parsed.total ?? 0);
        if (!Number.isFinite(total) || total < 0) {
          throw serializationError(
            'The World Bank Documents & Reports API returned a response whose total is not a valid count.',
            { url },
          );
        }

        const raw: RawProjectDocument[] = [];
        for (const [key, value] of Object.entries(documents)) {
          if (isRawDocumentRecord(key, value)) {
            raw.push(value);
          }
        }

        return { raw, total };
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
    const offset = (opts.page - 1) * rows;
    if (offset > MAX_DOCUMENTS_OFFSET) {
      throw validationError(
        `Page ${opts.page} at ${rows} results per page starts past the ${MAX_DOCUMENTS_OFFSET.toLocaleString('en-US')}-result offset the World Bank Documents & Reports API serves.`,
        { reason: 'page_out_of_range', page: opts.page, perPage: rows, retryable: false },
      );
    }

    const url = this.buildUrl({ projectIds, documentTypes, offset, rows });
    const { raw, total } = await this.fetchPage(url, ctx);

    return {
      documents: raw.map(normalizeDocument),
      total,
      page: opts.page,
      pages: Math.max(1, Math.ceil(total / rows)),
      perPage: rows,
    };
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
