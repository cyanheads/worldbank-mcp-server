/**
 * @fileoverview Pure logic behind worldbank_get_data's source-scoped path — the
 * `/v2/sources/{id}/...` data API that serves the indicators the standard data
 * endpoint rejects with message id 175. Reads a source's concept layout, picks
 * the default value of its extra dimension, normalizes the concept/id/value rows
 * the API returns, and orders them locally, since upstream's row order changes
 * with the shape of the request. `mrv` and `mrnev` are selected locally from the
 * rows through {@link SCOPED_ROW_READER}, after the default WDI Database Archives
 * release is resolved from them.
 * @module services/worldbank/source-scoped
 */

import type { RowReader } from './latest-values.js';
import { comparePeriodsDesc, periodFromToken } from './periods.js';
import type {
  DimensionValue,
  RawSourceListing,
  RawSourceObservation,
  RawSourceVariable,
} from './types.js';

/** Source 77 requires the final encoded space even on its value listing. */
export function countryAxis(sourceId: string): string {
  return sourceId === '77' ? 'receiving countries ' : 'country';
}

/** Source 16 calls its annual period axis Year. */
export function timeAxis(sourceId: string): string {
  return sourceId === '16' ? 'year' : 'time';
}

/**
 * How a source's data is addressed: its display name and, when it has one, the
 * concept beyond Country/Series/Time (`Version`, `Classification`, `Sector`,
 * `Counterpart-Area`), spelled as upstream reports it.
 */
export type SourceLayout = { sourceId: string; sourceName: string; dimension: string | undefined };

/**
 * Read `/sources/{id}/concepts` into a layout. A source is routable when it
 * carries Country, Series, and Time plus at most one further concept; anything
 * else — a subnational geography, two extra dimensions — has no
 * mapping onto the tool's inputs and yields `undefined`.
 */
export function layoutFromConcepts(
  sourceId: string,
  listing: RawSourceListing,
): SourceLayout | undefined {
  const source = listing.source?.[0];
  const concepts = (source?.concept ?? []).map((c) => c.id ?? '').filter(Boolean);
  const lowered = new Set(concepts.map((c) => c.toLowerCase()));
  const axes = [countryAxis(sourceId), 'series', timeAxis(sourceId)];
  if (!axes.every((axis) => lowered.has(axis))) return;
  const extra = concepts.filter((c) => !axes.includes(c.toLowerCase()));
  if (extra.length > 1) return;
  return { sourceId, sourceName: (source?.name ?? '').trim(), dimension: extra[0] };
}

/**
 * Trim a label and collapse each whitespace run to one space. Upstream pads some
 * labels — International Debt Statistics' `905` "World Bank-IDA" carries 25
 * non-breaking spaces — and doubles spaces inside others; `\s` covers U+00A0.
 */
export function normalizeLabel(label: string): string {
  return label.replace(/\s+/g, ' ').trim();
}

/** Flatten a value listing (`/sources/{id}/{concept}`) into id/label pairs, labels normalized. */
export function valuesFromListing(listing: RawSourceListing): DimensionValue[] {
  return (listing.source?.[0]?.concept?.[0]?.variable ?? [])
    .filter((v): v is RawSourceVariable & { id: string } => typeof v.id === 'string' && v.id !== '')
    .map((v) => ({ id: v.id, label: normalizeLabel(v.value ?? '') }));
}

/**
 * The values whose label is `text`, compared exactly but case-insensitively once
 * `text` is normalized the way {@link valuesFromListing} normalizes labels. More
 * than one match means the label is shared (WDI Database Archives labels both
 * `199309` and `199409` "1994 Sep").
 */
export function valuesWithLabel(values: readonly DimensionValue[], text: string): DimensionValue[] {
  const wanted = normalizeLabel(text).toLowerCase();
  return values.filter((v) => v.label.toLowerCase() === wanted);
}

/**
 * The value to pin when the caller names none, or how to resolve one:
 *
 * - a dimension with a single value pins it;
 * - `Counterpart-Area` pins `WLD`, the World total across counterparts — the
 *   counterpart the standard endpoint reports for International Debt Statistics
 *   series;
 * - `Version` is resolved from the data (`resolve_version`), because a series an
 *   archive retired carries only nulls in every later version;
 * - any other dimension — ICP measures, GDLD sectors, FPN methodology releases —
 *   is left unpinned, and every value comes back with each row labelled.
 */
export function defaultSelection(
  concept: string,
  values: readonly DimensionValue[],
):
  | { selection: 'only_value' | 'world_total'; value: DimensionValue }
  | { selection: 'resolve_version' | 'every_value' } {
  const [only] = values;
  if (values.length === 1 && only) return { selection: 'only_value', value: only };
  const name = concept.toLowerCase();
  if (name === 'counterpart-area') {
    const world = values.find((v) => v.id.toUpperCase() === 'WLD');
    if (world) return { selection: 'world_total', value: world };
  }
  if (name === 'version' && values.length > 1) return { selection: 'resolve_version' };
  return { selection: 'every_value' };
}

/** One source-scoped observation, normalized. */
export type ScopedRow = {
  indicatorId?: string;
  countryId: string;
  countryName: string;
  period: string;
  dimension: DimensionValue | undefined;
  value: number | null;
};

/**
 * Pick a row's country, series, time, and dimension out of its `variable[]` by
 * concept name — upstream orders the tuple differently from one request to the
 * next — with the country name and dimension label normalized as listings are. A
 * row without a country or a time can't be placed and yields `undefined`.
 */
export function readRow(
  raw: RawSourceObservation,
  { sourceId, dimension }: Pick<SourceLayout, 'sourceId' | 'dimension'>,
): ScopedRow | undefined {
  const byConcept = new Map(
    (raw.variable ?? []).map((v) => [(v.concept ?? '').toLowerCase(), v] as const),
  );
  const country = byConcept.get(countryAxis(sourceId));
  const time = byConcept.get(timeAxis(sourceId));
  if (!country?.id || !time?.id) return;
  const series = byConcept.get('series');
  const extra = dimension ? byConcept.get(dimension.toLowerCase()) : undefined;
  return {
    ...(series?.id && { indicatorId: series.id }),
    countryId: country.id,
    countryName: normalizeLabel(country.value ?? ''),
    period: periodFromToken(time.id),
    dimension: extra?.id ? { id: extra.id, label: normalizeLabel(extra.value ?? '') } : undefined,
    value: typeof raw.value === 'number' ? raw.value : null,
  };
}

/**
 * The newest version, by its position in the source's own ascending listing,
 * that holds at least one value among the rows. `undefined` when every row is null.
 */
export function newestVersionWithData(
  rows: readonly ScopedRow[],
  versions: readonly DimensionValue[],
): DimensionValue | undefined {
  const withData = new Set(
    rows.filter((row) => row.value !== null).map((row) => row.dimension?.id.toLowerCase()),
  );
  return versions.findLast((version) => withData.has(version.id.toLowerCase()));
}

/**
 * How the latest-value selection reads a source-scoped row. Each indicator,
 * country, and dimension value is its own series, so multi-indicator and
 * unpinned-dimension calls answer `mrnev` with every series' own latest periods.
 */
export const SCOPED_ROW_READER: RowReader<ScopedRow> = {
  series: (row) =>
    row.indicatorId
      ? `${row.indicatorId}|${row.countryId}|${row.dimension?.id ?? ''}`
      : `${row.countryId}|${row.dimension?.id ?? ''}`,
  period: (row) => row.period,
  hasValue: (row) => row.value !== null,
};

/**
 * Order rows by requested indicator order first (when supplied), then the way
 * the standard endpoint does — country name, newest period first — with
 * dimension values in the source's listing order. Upstream's own order changes
 * with the shape of the request and reorders multi-series queries, so it can't
 * be paginated as-is.
 */
export function sortRows(
  rows: readonly ScopedRow[],
  values: readonly DimensionValue[],
  indicatorOrder: readonly string[] = [],
): ScopedRow[] {
  const indicatorPosition = new Map(indicatorOrder.map((id, index) => [id.toLowerCase(), index]));
  const indicatorRank = (row: ScopedRow) =>
    indicatorPosition.size === 0
      ? 0
      : (indicatorPosition.get(row.indicatorId?.toLowerCase() ?? '') ?? indicatorPosition.size);
  const position = new Map(values.map((value, index) => [value.id.toLowerCase(), index]));
  const rank = (row: ScopedRow) => position.get(row.dimension?.id.toLowerCase() ?? '') ?? -1;
  return rows.toSorted(
    (a, b) =>
      indicatorRank(a) - indicatorRank(b) ||
      a.countryName.localeCompare(b.countryName, 'en') ||
      a.countryId.localeCompare(b.countryId) ||
      comparePeriodsDesc(a.period, b.period) ||
      rank(a) - rank(b),
  );
}
