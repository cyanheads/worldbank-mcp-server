/**
 * @fileoverview Markdown filter trailer for flat search parameters.
 * @module mcp-server/tools/render-applied-filters
 */
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';

/** Preserve filter names and insertion order from the structured result. */
export function renderAppliedFilters(
  filters: Record<string, string | number | boolean | string[] | undefined>,
) {
  const entries = Object.entries(filters).map(
    ([key, value]) =>
      `${key}=${escapeMarkdownInline(Array.isArray(value) ? value.join(', ') : String(value))}`,
  );
  return `**Applied Filters:** ${entries.join(', ')}`;
}
