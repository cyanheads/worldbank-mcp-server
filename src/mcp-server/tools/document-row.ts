/**
 * @fileoverview Common fields and rendering for project and archive listings.
 * @module mcp-server/tools/document-row
 */
import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import type { ProjectDocument } from '@/services/documents/types.js';

/** Public document metadata shared by both listing tools. */
export const documentRow = z.object({
  id: z.string().nullable().describe('WDS ID for worldbank_get_document_text.'),
  language: z.string().nullable().describe('Document language.'),
  pdfUrl: z.string().nullable().describe('PDF download.'),
  projectIds: z
    .array(z.string())
    .describe(
      'Pass to worldbank_search_projects as project_ids for exact lookup. Empty if unknown.',
    ),
  date: z.string().nullable().describe('Document date (YYYY-MM-DD); null when absent.'),
  type: z.string().nullable().describe('Upstream document type; null when absent.'),
  reportNumber: z.string().nullable().describe('Report number; null when absent.'),
  title: z.string().nullable().describe('Disclosed title; null when absent.'),
  url: z
    .string()
    .nullable()
    .describe('HTTPS document page on documents.worldbank.org; null when absent.'),
});

/** Render every field, preserving unknowns and literal titles. */
export function documentLines(doc: ProjectDocument) {
  return [
    `\n- **title:** ${escapeMarkdownInline(doc.title ?? 'null')}`,
    `- **projectIds:** ${doc.projectIds.map(escapeMarkdownInline).join(', ') || 'none'} | **date:** ${escapeMarkdownInline(doc.date ?? 'null')} | **type:** ${escapeMarkdownInline(doc.type ?? 'null')} | **reportNumber:** ${escapeMarkdownInline(doc.reportNumber ?? 'null')}`,
    `- **url:** ${doc.url === null ? 'null' : markdownLink(doc.url, doc.url)}`,
    `- **id:** ${escapeMarkdownInline(doc.id ?? 'null')} | **language:** ${escapeMarkdownInline(doc.language ?? 'null')} | **pdfUrl:** ${doc.pdfUrl === null ? 'null' : markdownLink(doc.pdfUrl, doc.pdfUrl)}`,
  ];
}
