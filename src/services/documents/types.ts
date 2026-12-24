/**
 * @fileoverview Types for the World Bank Documents & Reports (WDS) API: the raw
 * document record as `/wds` returns it inside its ID-keyed `documents` map (which
 * also carries a non-document `facets` entry), and the normalized row the service
 * hands to the tool layer.
 * @module services/documents/types
 */

/**
 * One document record as the WDS `/wds` endpoint returns it under the requested
 * `fl` field list. Every field is optional because upstream coverage varies:
 * `projectid` is absent on some matching records and comma-separated on
 * multi-project documents, `repnb` is absent on ~5–20% of records, and
 * `display_title` commonly carries embedded line breaks and indentation.
 */
export interface RawProjectDocument {
  display_title?: string | null;
  docdt?: string | null;
  docty?: string | null;
  id?: string | null;
  projectid?: string | null;
  repnb?: string | null;
  url?: string | null;
}

/**
 * The WDS `/wds` response envelope. `documents` is keyed by `"D<id>"` and always
 * includes a `"facets"` object alongside document records — even on empty or
 * past-end pages.
 */
export interface RawDocumentsEnvelope {
  documents?: Record<string, unknown>;
  os?: number | string;
  page?: number | string;
  rows?: number | string;
  total?: number | string;
}

/** One normalized project document row as the tool layer consumes it. */
export interface ProjectDocument {
  /** Calendar date (`YYYY-MM-DD`) narrowed from `docdt`; null when absent. */
  date: string | null;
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
