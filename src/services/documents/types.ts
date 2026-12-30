/**
 * @fileoverview Types for the World Bank Documents & Reports (WDS) API: the raw
 * document record as `/wds` returns it inside its ID-keyed `documents` map (which
 * also carries a non-document `facets` entry), and the normalized row the service
 * hands to the tool layer.
 * @module services/documents/types
 */

import { z } from '@cyanheads/mcp-ts-core';

const field = z.string().nullish();

/** Only the fields used by document tools are required to have a known shape. */
export const documentRecord = z.object({
  abstracts: z.object({ 'cdata!': field }).nullish(),
  authors: z.record(z.string(), z.object({ author: field })).nullish(),
  count: field,
  countrycode: field,
  display_title: field,
  docdt: field,
  docty: field,
  id: field,
  lang: field,
  pdfurl: field,
  projectid: field,
  repnb: field,
  txturl: field,
  url: field,
});

/** Record after validation, before metadata normalization. */
export type RawProjectDocument = z.infer<typeof documentRecord>;

/** One normalized project document row as the tool layer consumes it. */
export interface ProjectDocument {
  /** Calendar date (`YYYY-MM-DD`) narrowed from `docdt`; null when absent. */
  date: string | null;
  id: string | null;
  language: string | null;
  pdfUrl: string | null;
  /** Project IDs listed on `projectid`, split on commas; empty when omitted. */
  projectIds: string[];
  /** Report number (`repnb`); null when absent. */
  reportNumber: string | null;
  /** Document title (`display_title`) with whitespace collapsed; null when absent. */
  title: string | null;
  /** Document type (`docty`), e.g. `Project Paper`; null when absent. */
  type: string | null;
  /** Canonical document page URL on `documents.worldbank.org`, upgraded to `https://`; null when absent. */
  url: string | null;
}
