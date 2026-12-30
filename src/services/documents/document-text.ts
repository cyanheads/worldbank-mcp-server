/**
 * @fileoverview Trusted WDS text downloads and Unicode character paging.
 * @module services/documents/document-text
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound, serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { CALL_DEADLINE_MS, retryWithinCallDeadline } from '@/services/call-deadline.js';

function unavailable(retryable = false) {
  return serviceUnavailable('The Bank did not provide a usable plain-text document.', {
    reason: 'upstream_unavailable',
    retryable,
  });
}

/** The Bank publishes HTTP locations even inside HTTPS redirect chains. */
export async function downloadText(location: string | null, ctx: Context) {
  if (!location)
    throw notFound('The Bank has no plain-text version for this document.', {
      reason: 'document_text_unavailable',
      retryable: false,
    });
  return await retryWithinCallDeadline(
    ctx,
    'documents',
    async ({ signal }) => {
      let url = URL.parse(location);
      const seen = new Set<string>();
      while (url && seen.size < 10) {
        if (url.protocol === 'http:') url.protocol = 'https:';
        if (
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          url.port ||
          !['documents.worldbank.org', 'documents1.worldbank.org'].includes(url.hostname) ||
          seen.has(url.href)
        )
          throw unavailable();
        seen.add(url.href);
        let response: Response;
        let text: string;
        try {
          response = await fetch(url.href, { redirect: 'manual', signal });
          text = response.ok ? await response.text() : '';
        } catch (cause) {
          signal.throwIfAborted();
          throw serviceUnavailable(
            'The Bank document download failed.',
            { reason: 'upstream_unavailable', retryable: true },
            { cause },
          );
        }
        const target = response.headers.get('location');
        if (!response.ok) {
          await response.body?.cancel();
          if (target && [301, 302, 303, 307, 308].includes(response.status)) {
            url = URL.parse(target, url);
            continue;
          }
          if (response.status === 404 || response.status === 410)
            throw notFound('The published text link is unavailable.', {
              reason: 'document_text_unavailable',
              retryable: false,
            });
          throw unavailable([408, 429, 500, 502, 503, 504].includes(response.status));
        }
        text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
        if (
          response.headers.get('content-type')?.includes('html') ||
          /^\s*(?:<!doctype|<html|<body|%PDF-)/i.test(text)
        )
          throw unavailable();
        if (!text.trim())
          throw notFound('The published text version is empty.', {
            reason: 'document_text_unavailable',
            retryable: false,
          });
        return text;
      }
      throw unavailable();
    },
    { attemptTimeoutMs: CALL_DEADLINE_MS },
  );
}

/** Both the prefix table and the match ring contain offsets, including zero. */
function position(table: Uint32Array, index: number): number {
  const value = table[index];
  if (value === undefined) throw new RangeError('Document search index out of range.');
  return value;
}

/** Uppercasing after lowercase unifies final sigma and expands ligatures. Dotless i stays distinct. */
function fold(ch: string): string {
  return ch === 'ı' ? ch : ch.toLowerCase().toUpperCase();
}

/** Collapse whitespace for matching only. Keep source indices even when case conversion changes length. */
function findSpan(chars: string[], offset: number, find: string) {
  const needle = Array.from(Array.from(find.trim().replace(/\s+/g, ' '), fold).join(''));
  const prefix = new Uint32Array(needle.length);
  for (let i = 1, j = 0; i < needle.length; i++) {
    while (j && needle[j] !== needle[i]) j = position(prefix, j - 1);
    if (needle[i] === needle[j]) j++;
    prefix[i] = j;
  }
  const positions = new Uint32Array(needle.length);
  let count = 0,
    matched = 0,
    space = false;
  for (const [i, ch] of chars.entries()) {
    if (i < offset) continue;
    const blank = /\s/.test(ch);
    if (blank && space) continue;
    space = blank;
    for (const token of blank ? ' ' : fold(ch)) {
      positions[count++ % needle.length] = i;
      while (matched && needle[matched] !== token) matched = position(prefix, matched - 1);
      if (needle[matched] === token) matched++;
      if (matched === needle.length)
        return { start: position(positions, count % needle.length), end: i + 1 };
    }
  }
  return;
}

/** Offsets count Unicode code points after line-ending normalization. */
export function textPage(text: string, requested: number, limit: number, find?: string) {
  const chars = Array.from(text);
  const totalCharacters = chars.length;
  if (requested >= totalCharacters)
    throw validationError(
      `The document contains ${totalCharacters} characters. Use a smaller zero-based offset.`,
      { reason: 'offset_out_of_range', retryable: false },
    );
  let offset = requested;
  if (find?.trim()) {
    const match = findSpan(chars, requested, find);
    if (!match) return { text: '', offset, totalCharacters, nextOffset: null };
    offset = match.start;
    const earliest = Math.max(requested, match.end - limit);
    let breaks = 0;
    while (offset > earliest) {
      if (chars[offset - 1] === '\n' && ++breaks === 3) break;
      offset--;
    }
  }
  const end = Math.min(offset + limit, totalCharacters);
  return {
    text: chars.slice(offset, end).join(''),
    offset,
    totalCharacters,
    nextOffset: end < totalCharacters ? end : null,
  };
}
