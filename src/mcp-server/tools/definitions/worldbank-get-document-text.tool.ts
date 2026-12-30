/**
 * @fileoverview Read a plain-text page from a World Bank document.
 * @module mcp-server/tools/definitions/worldbank-get-document-text.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { documentRow } from '@/mcp-server/tools/document-row.js';
import { DOCUMENTS_TIMEOUT_HINT, withCallDeadline } from '@/services/call-deadline.js';
import { downloadText, textPage } from '@/services/documents/document-text.js';
import { getDocumentsService } from '@/services/documents/documents-service.js';

const cap = 1_000_000;

/** Read text by numeric WDS ID, with optional in-document search. */
export const worldbankGetDocumentText = tool('worldbank_get_document_text', {
  title: 'Read World Bank Document Text',
  description:
    'Read a document by ID from worldbank_search_documents or worldbank_get_project_documents. Check OCR against pdfUrl. Continue at nextOffset without find.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    document_id: z.string().regex(/^\d+$/).describe('Numeric WDS ID, e.g. 40111842.'),
    offset: z.number().int().min(0).default(0).describe('Zero-based Unicode character offset.'),
    limit: z.number().int().positive().default(20_000).describe('Characters, capped at 1,000,000.'),
    find: z
      .string()
      .optional()
      .describe('First occurrence from offset, ignoring case and whitespace differences.'),
  }),
  output: documentRow
    .pick({ title: true, date: true, type: true, language: true, url: true, pdfUrl: true })
    .extend({
      id: z.string().describe('WDS ID.'),
      text: z.string().describe('Page with normalized line endings.'),
      offset: z.number().describe('Page start.'),
      totalCharacters: z.number().describe('Document length.'),
      nextOffset: z.number().nullable().describe('Next page start, null at end or on a miss.'),
    }),
  enrichment: { notice: z.string().optional().describe('Search miss or reduced limit.') },
  errors: [
    {
      reason: 'document_not_found',
      code: JsonRpcErrorCode.NotFound,
      severity: 'notice',
      when: 'Unknown ID.',
      recovery: 'Use an ID returned by worldbank_search_documents.',
      thrownBy: 'service',
    },
    {
      reason: 'document_text_unavailable',
      code: JsonRpcErrorCode.NotFound,
      severity: 'notice',
      when: 'Missing text.',
      recovery: 'Open the PDF linked from the document listing.',
      thrownBy: 'service',
    },
    {
      reason: 'offset_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'Offset past text.',
      recovery: 'Use zero or an earlier character offset.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Document source unavailable.',
      recovery: 'Retry shortly or read the linked PDF.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'Document request timed out.',
      recovery: DOCUMENTS_TIMEOUT_HINT,
      thrownBy: 'service',
      retryable: true,
    },
  ],
  async handler(input, ctx) {
    const call = withCallDeadline(ctx);
    const { document, textUrl } = await getDocumentsService().documentById(input.document_id, call);
    const { title, date, type, language, url, pdfUrl } = document;
    const page = textPage(
      await downloadText(textUrl, call),
      input.offset,
      Math.min(cap, input.limit),
      input.find,
    );
    const notices = [];
    if (!page.text)
      notices.push(
        'No matching text at or after this offset. Try fewer words or an earlier offset.',
      );
    if (input.limit > cap) notices.push(`limit=${input.limit} was reduced to ${cap} characters.`);
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { id: input.document_id, title, date, type, language, url, pdfUrl, ...page };
  },
  format: (r) => [
    {
      type: 'text',
      text: [
        `# ${escapeMarkdownInline(r.title ?? 'null')}`,
        `ID: ${escapeMarkdownInline(r.id)} | Date: ${escapeMarkdownInline(r.date ?? 'null')} | Type: ${escapeMarkdownInline(r.type ?? 'null')} | Language: ${escapeMarkdownInline(r.language ?? 'null')}`,
        `URL: ${r.url ? markdownLink(r.url, r.url) : 'null'} | PDF: ${r.pdfUrl ? markdownLink(r.pdfUrl, r.pdfUrl) : 'null'}`,
        `Offset: ${r.offset} | Total characters: ${r.totalCharacters} | Next offset: ${r.nextOffset}`,
        markdown().codeBlock(r.text).build(),
      ].join('\n\n'),
    },
  ],
});
