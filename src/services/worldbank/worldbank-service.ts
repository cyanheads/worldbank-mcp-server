/**
 * @fileoverview World Bank Indicators API v2 service. Wraps all endpoint categories
 * (indicators, countries, data, topics, sources) with typed fetch methods,
 * retry/timeout, and sparse-payload normalization. Keyword indicator search,
 * collapse of indicators the catalog publishes twice, aggregate-free country
 * listing, aggregate classification of data rows, verification of the requested
 * date window, and the latest-value selection behind `mrv` and `mrnev` are
 * computed locally over exhaustively fetched candidate sets, since the API offers
 * none of them server-side in a form its response cache keeps apart. Every
 * windowed or latest-value data read is checked for the signs of another request's
 * cached body and re-read once before it is served; a read of the whole series
 * takes one upstream page. Indicators the standard data endpoint won't serve (message
 * id 175) are answered from their catalog source's source-scoped data API instead.
 * @module services/worldbank/worldbank-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  type CallAttempt,
  callDeadlineRemainingMs,
  retryWithinCallDeadline,
  withCallDeadline,
} from '@/services/call-deadline.js';
import { plainProse } from '@/services/plain-prose.js';
import { MAX_COUNTRIES_PER_PAGE, MAX_OBSERVATIONS_PER_PAGE } from '@/services/response-budget.js';
import { awaitSharedLoad, sharedLoadContext } from '@/services/shared-load.js';
import {
  classificationFilter,
  rejectedClassification,
  validateHistoricalIncome,
} from './classification-filters.js';
import { classifications, historicalCountries } from './classification-history.js';
import { compactCountryName, foldText, lookupCountryAlias } from './country-aliases.js';
import {
  COUNTRY_CODE,
  dedupeIndicatorIds,
  isAllSelector,
  splitCountryCodes,
  splitIndicatorIds,
} from './identifiers.js';
import { indicatorSpelling } from './indicator-spelling.js';
import {
  fullSpan,
  type LatestSelection,
  latestWindow,
  type RowReader,
  selectionForm,
  selectLatest,
  selectLatestByGroup,
} from './latest-values.js';
import {
  isWithinWindow,
  type MonthSpan,
  monthSpan,
  type PeriodForm,
  parseDateWindow,
  periodForm,
  periodFromToken,
  resolveDateRangeFrequency,
  singletonRecoveryPlan,
} from './periods.js';
import {
  countryAxis,
  defaultSelection,
  layoutFromConcepts,
  newestVersionWithData,
  readRow,
  SCOPED_ROW_READER,
  type ScopedRow,
  type SourceLayout,
  sortRows,
  timeAxis,
  valuesFromListing,
  valuesWithLabel,
} from './source-scoped.js';
import type {
  Country,
  CountryCandidate,
  DataPoint,
  DimensionSelection,
  DimensionValue,
  Indicator,
  IndicatorDetail,
  RawCountry,
  RawDataPoint,
  RawIndicator,
  RawSeriesMetadata,
  RawSource,
  RawSourceData,
  RawSourceListing,
  RawSourceObservation,
  RawTopic,
  ResolvedCountryName,
  Source,
  SourceScopedDisclosure,
  Topic,
  WbEnvelope,
  WbPage,
} from './types.js';

/** Minimal request-context shape that satisfies fetchWithTimeout. */
type ReqCtx = Context & Record<string, unknown>;

/** How one request is fetched; see `WorldBankApiService.fetchWithRetry`. */
type FetchOptions = {
  /** Per-attempt timeout inside a shared load; on a caller's path the call deadline sets it. */
  loadAttemptMs?: number;
  expectedStatuses?: number[];
  maxRetries?: number;
};

// ─── Error detection ─────────────────────────────────────────────────────────

/** Shape returned by the WB API for invalid IDs (HTTP 200, not 404). */
type WbErrorEnvelope = { message: Array<{ id: string; key: string; value: string }> };

/**
 * Message id the data endpoint returns for an indicator the catalog lists but
 * the endpoint will not serve for any country, date, or `source` parameter:
 * "The indicator was not found. It may have been deleted or archived." It covers
 * every WDI Database Archives indicator and whole non-archive sources too (PEFA,
 * ICP, Food Prices for Nutrition), so a source name can't stand in for it. A
 * bad country code on the same indicator produces the generic id 120 instead.
 */
const NOT_SERVED_MESSAGE_ID = '175';

/**
 * Per-request page size for exhaustive fetches. Not a result ceiling — the
 * fetch loop reads `pages` from the first response and keeps going, so this
 * only trades request count against response size.
 */
const BULK_PAGE_SIZE = 10_000;

/** Validate the upstream bound before an exhaustive standard-envelope read. */
function standardPageCount(paging: WbPage, itemCount: number): number {
  const raw: unknown = paging.pages;
  const pages =
    typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  const rawTotal: unknown = paging.total;
  const emptyTotal =
    (typeof rawTotal === 'number' || (typeof rawTotal === 'string' && rawTotal.trim() !== '')) &&
    Number(rawTotal) === 0;
  if (
    !Number.isSafeInteger(pages) ||
    pages < 0 ||
    (pages === 0 && (!emptyTotal || itemCount !== 0))
  ) {
    throw serviceUnavailable(
      'World Bank API returned invalid pagination metadata; retry the request.',
      {
        errorSource: 'UpstreamPagination',
      },
    );
  }
  return pages;
}

/**
 * Page size of a windowed or latest-value data read, which reads every page. It
 * holds any annual series for every entry in one request (265 entries × 66 years
 * is 17,490 rows), which matters because a read fetches page 1 before it knows
 * how many more there are. Upstream accepts up to 32,767.
 */
const DATA_PAGE_SIZE = 20_000;

/**
 * Page size of the one re-read a suspect data read gets. The origin and Cloudflare
 * both key a data response by `per_page`, so this is a separate entry in both
 * caches from the {@link DATA_PAGE_SIZE} read it checks.
 */
const REREAD_PAGE_SIZE = DATA_PAGE_SIZE - 1;

/**
 * Per-attempt timeout of an ordinary single-page request inside a shared load. A
 * request on a caller's path has no fixed cut: each attempt gets what the call
 * deadline leaves.
 */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Per-attempt timeout of an exhaustive listing inside a shared load. The full
 * indicator catalog is ~15 MB and takes seconds to transfer even on a good day,
 * so it gets far more headroom than {@link REQUEST_TIMEOUT_MS}.
 */
const BULK_TIMEOUT_MS = 60_000;

/** Per-call timeout for optional series metadata enrichment on indicator lookups. */
const SERIES_METADATA_TIMEOUT_MS = 5_000;

/** Per-call timeout for optional missing-economy reference lookups after primary data arrives. */
const OPTIONAL_COVERAGE_TIMEOUT_MS = 5_000;

/** Per-probe timeout for optional alternate-form recovery after an empty singleton read. */
const OPTIONAL_RECOVERY_TIMEOUT_MS = 10_000;

/** Maximum candidate countries displayed in a `country_not_found` error message. */
const COUNTRY_CANDIDATE_SAMPLE_SIZE = 10;

/** Bounded concurrency for cold per-ID catalog lookups on multi-indicator standard calls. */
const MULTI_INDICATOR_LOOKUP_CONCURRENCY = 6;

/** How many recent archive versions to name when multi-ID requires `dimension_value`. */
const VERSION_SAMPLE_SIZE = 5;

/** Lifetime of a filtered series shared across page requests. */
const FILTERED_SERIES_CACHE_TTL_MS = 60_000;

/** Maximum filtered series held simultaneously per service instance. */
const FILTERED_SERIES_CACHE_MAX_ENTRIES = 8;

/** Maximum combined retained bytes across all cached filtered series. */
const FILTERED_SERIES_CACHE_MAX_BYTES = 8 * 1024 * 1024;

/** Conservative per-observation object overhead in bytes beside its retained UTF-16 strings. */
const OBSERVATION_OBJECT_OVERHEAD_BYTES = 64;

/**
 * Bound on a reference load shared by concurrent callers, which runs under no
 * caller's signal or call deadline: a bulk request's own timeout across the
 * framework's default retry budget of four attempts, with room for the backoff
 * between them. A caller stops waiting at its deadline; the load runs on to this
 * bound and caches what it gets for the next call.
 */
const REFERENCE_LOAD_TIMEOUT_MS = 4 * BULK_TIMEOUT_MS + 15_000;

/**
 * Stand-in for the invalid-value envelope when upstream answers a lookup with a
 * real HTTP 404. A well-formed but unknown ID gets the HTTP-200 envelope; an ID
 * that escapes into a path the router can't match (`a%2Fb`, `%253B`) gets a 404
 * page instead, and the two mean the same thing to the caller.
 */
const PATH_NOT_FOUND_ENVELOPE: WbErrorEnvelope = {
  message: [
    { id: '404', key: 'Not Found', value: 'No World Bank API resource exists at this path' },
  ],
};

/**
 * Most rows one source-scoped request may read: the requested countries × periods
 * × unpinned dimension values, counted against the source's full listings. The
 * largest pinned scope any source serves today, PEFA 2011 for every country and
 * period, is 58,941 rows (~17 MB); an unpinned WDI Database Archives query for
 * every country across all years would be 2.7 million.
 */
const SOURCE_SCOPE_ROW_LIMIT = 60_000;

/**
 * The source-scoped data API ignores `format=json` on failure and answers
 * HTTP 200 with an XML body — `<wb:error><wb:message id="160" key="Data not
 * found.">…</wb:message></wb:error>` — whichever path segment it rejected. Read
 * into the JSON error envelope so one check covers both APIs.
 */
function parseXmlErrorEnvelope(text: string): WbErrorEnvelope | undefined {
  if (!/<wb:error\b/.test(text)) return;
  const message = [...text.matchAll(/<wb:message\b([^>]*)>([^<]*)<\/wb:message>/g)].map(
    ([, attributes = '', value = '']) => ({
      id: /\bid="([^"]*)"/.exec(attributes)?.[1] ?? '',
      key: /\bkey="([^"]*)"/.exec(attributes)?.[1] ?? '',
      value: value.trim(),
    }),
  );
  return { message };
}

/** True for the error `fetchWithTimeout` throws when upstream answers HTTP 404. */
function isUpstreamNotFound(error: unknown): boolean {
  return (
    error instanceof McpError &&
    error.data?.errorSource === 'FetchHttpError' &&
    error.data.status === 404
  );
}

/**
 * True for the HTTP 400 the Indicators API sometimes answers a well-formed request
 * with: its web server's HTML "Request Error" page, where the API's own validation
 * failures arrive as HTTP-200 envelopes. The same URL succeeds when repeated, so it
 * is an upstream fault to retry, not the caller's invalid input. Any other 400
 * keeps the framework's mapping.
 */
function isTransientRequestError(error: unknown): boolean {
  if (!(error instanceof McpError) || error.data?.errorSource !== 'FetchHttpError') return false;
  const body = error.data.body;
  return (
    error.data.status === 400 &&
    typeof body === 'string' &&
    /<html\b/i.test(body) &&
    />\s*Request Error\s*</.test(body)
  );
}

/** An optional Indicators read failed after the primary request already answered. */
function optionalReadUnavailable(error: unknown, ctx: Context): boolean {
  return (
    !ctx.signal.aborted &&
    error instanceof McpError &&
    (error.code === JsonRpcErrorCode.ServiceUnavailable ||
      error.code === JsonRpcErrorCode.Timeout ||
      error.data?.errorSource === 'FetchHttpError')
  );
}

/** True when `value` is a non-null, non-array object. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Observation counts can be decimal strings. Null and booleans must never become zero. */
function observationCount(value: unknown): number {
  const count = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw invalidObservationPage();
  }
  return count;
}

function invalidObservationPage(): McpError {
  return serviceUnavailable(
    'World Bank API returned invalid pagination metadata or observation rows. Retry the request.',
    { reason: 'upstream_inconsistent' },
  );
}

function validObservationLabel(value: unknown): boolean {
  return (
    value == null ||
    (isPlainRecord(value) &&
      (value.id == null || typeof value.id === 'string') &&
      (value.value == null || typeof value.value === 'string'))
  );
}

/** True when `body` is a well-formed `[paging, items]` standard envelope tuple for `/v2/country`. */
function isValidCountryPage(body: unknown): body is [WbPage, RawCountry[] | null | undefined] {
  return (
    Array.isArray(body) &&
    body.length >= 2 &&
    isPlainRecord(body[0]) &&
    (body[1] === null || body[1] === undefined || Array.isArray(body[1]))
  );
}

function isWbErrorEnvelope(data: unknown): data is WbErrorEnvelope {
  // Direct object: { message: [...] }
  if (
    typeof data === 'object' &&
    data !== null &&
    'message' in data &&
    Array.isArray((data as WbErrorEnvelope).message)
  )
    return true;
  // Array-wrapped: [{ message: [...] }] — returned by list endpoints like /country?region=INVALID
  if (Array.isArray(data) && data.length > 0) return isWbErrorEnvelope(data[0]);
  return false;
}

// ─── Normalization helpers ────────────────────────────────────────────────────

/**
 * Names are trimmed: upstream pads some at an edge (source 81
 * " International Debt Statistics: DSSI", topic 11 "Poverty " on indicator
 * rows, which `/topic` lists trimmed), so one name would otherwise read two ways
 * across tools.
 */
function normalizeIndicator(raw: RawIndicator): Indicator {
  return {
    id: raw.id ?? '',
    name: raw.name?.trim() ?? '',
    sourceId: raw.source?.id ?? '',
    sourceName: raw.source?.value?.trim() ?? '',
    sourceNote: plainProse(raw.sourceNote ?? ''),
    topics: (raw.topics ?? [])
      .filter((t): t is typeof t & { id: string } => typeof t.id === 'string' && t.id.length > 0)
      .map((t) => ({ id: t.id, name: t.value?.trim() ?? '' })),
  };
}

function normalizeIndicatorDetail(raw: RawIndicator): IndicatorDetail {
  return {
    ...normalizeIndicator(raw),
    unit: raw.unit ?? '',
    sourceOrganization: raw.sourceOrganization?.trim() ?? '',
    aggregationMethod: null,
    periodicity: null,
    referencePeriod: null,
    license: null,
    methodology: null,
    limitations: null,
    otherNotes: null,
  };
}

/** Notice returned when optional series metadata could not be read from upstream. */
function seriesMetadataNotice(includeMethodology: boolean): string {
  const fields = includeMethodology
    ? 'unit, aggregationMethod, periodicity, referencePeriod, license, methodology, limitations, and otherNotes'
    : 'unit, aggregationMethod, periodicity, referencePeriod, and license';
  return `Series metadata could not be read from the World Bank API; ${fields} were left at their catalog defaults.`;
}

/** Parsed fields extracted from `/v2/sources/{source}/series/{id}/metadata`. */
type SeriesMetadataResult = {
  unit?: string;
  aggregationMethod: string | null;
  periodicity: string | null;
  referencePeriod: string | null;
  license: string | null;
  methodology: string | null;
  limitations: string | null;
  otherNotes: string | null;
  notice?: string;
};

const EMPTY_SERIES_METADATA: SeriesMetadataResult = {
  aggregationMethod: null,
  periodicity: null,
  referencePeriod: null,
  license: null,
  methodology: null,
  limitations: null,
  otherNotes: null,
};

/**
 * Names are trimmed: upstream ends some in a space (`SSF` "Sub-Saharan Africa ",
 * and the `LCN` and `SSF` region names on every member country's row).
 */
function normalizeCountry(raw: RawCountry): Country {
  const regionId = raw.region?.id ?? '';
  const incomeLevelId = raw.incomeLevel?.id ?? '';
  // Aggregate entries have region.id = "NA" and incomeLevel.id = "NA"
  const isAggregate = regionId === 'NA' && incomeLevelId === 'NA';
  return {
    id: raw.id ?? '',
    iso2: raw.iso2Code ?? '',
    name: raw.name?.trim() ?? '',
    region: { id: regionId, name: raw.region?.value?.trim() ?? '' },
    incomeLevel: { id: incomeLevelId, name: raw.incomeLevel?.value?.trim() ?? '' },
    lendingType: raw.lendingType?.value ?? '',
    capitalCity: raw.capitalCity ?? '',
    longitude: raw.longitude ?? '',
    latitude: raw.latitude ?? '',
    isAggregate,
  };
}

/**
 * The entries matching `filter` by words in id and name together (in
 * {@link normalizeForMatch} form, order-free, allowing substring words), OR by
 * exact compact name (`"Vietnam"` → `"Viet Nam"`), OR by static alias target ID
 * (`"South Korea"` → `KOR`). Words are deduplicated so work stays bounded by
 * the listing whatever the filter's length.
 */
function matchingCountryEntries<T>(
  entries: T[],
  filter: string,
  describe: (entry: T) => { id: string; name: string },
): T[] {
  const words = [...new Set(normalizeForMatch(filter).split(' '))].filter(Boolean);
  if (words.length === 0) return [...entries];
  const compactFilter = compactCountryName(filter);
  const aliasCode = lookupCountryAlias(filter);
  return entries.filter((entry) => {
    const { id, name } = describe(entry);
    const haystack = normalizeForMatch(`${id} ${name}`);
    if (words.every((word) => haystack.includes(word))) return true;
    if (compactFilter && compactCountryName(name) === compactFilter) return true;
    if (aliasCode !== undefined && id.toUpperCase() === aliasCode) return true;
    return false;
  });
}

/**
 * Whole-word candidates among non-aggregate countries for one or more unresolved
 * caller tokens, deduplicated in index order. Never auto-resolves; supplies
 * actionable suggestions on `country_not_found`.
 */
function findCountryCandidates(tokens: readonly string[], index: CountryIndex): CountryCandidate[] {
  const seen = new Set<string>();
  const matches: CountryCandidate[] = [];
  for (const token of tokens) {
    const words = [...new Set(normalizeForMatch(token).split(' '))].filter(Boolean);
    if (words.length === 0) continue;
    for (const entity of index.nonAggregates) {
      if (seen.has(entity.id)) continue;
      const nameWords = new Set(normalizeForMatch(entity.name).split(' '));
      if (words.every((word) => nameWords.has(word))) {
        seen.add(entity.id);
        matches.push({ id: entity.id, name: entity.name });
      }
    }
  }
  return matches;
}

/** Format a `country_not_found` message, listing candidate `id (name)` pairs when any exist. */
function formatCountryNotFoundMessage(
  badCodes: string,
  candidates: readonly CountryCandidate[],
  detail?: string,
): string {
  const detailPart = detail ? ` Detail: ${detail}.` : '';
  let candidatePart = '';
  if (candidates.length > 0) {
    const shown = candidates
      .slice(0, COUNTRY_CANDIDATE_SAMPLE_SIZE)
      .map((c) => `${c.id} (${c.name})`)
      .join(', ');
    candidatePart = ` Matching countries: ${shown}${candidates.length > COUNTRY_CANDIDATE_SAMPLE_SIZE ? ', …' : ''}.`;
  }
  return `Country code(s) "${badCodes}" not valid.${detailPart}${candidatePart} Use worldbank_list_countries to browse valid codes.`;
}

/**
 * Verified source-defined aggregate groupings absent from `/v2/country` across
 * Indicators v2 sources (117 codes; zero collisions with individual economies,
 * former states, legacy spellings, or subnational entities).
 */
const SOURCE_AGGREGATES: ReadonlySet<string> = new Set([
  // Sources 15 (all 14); 27 (AME, EMD, WLT)
  'AME',
  'DEV',
  'EMD',
  'EDE',
  'EDI',
  'EDX',
  'EAA',
  'ECH',
  'LAP',
  'MNH',
  'SAP',
  'SSP',
  'HIY',
  'WLT',
  // Sources 12 (all 3); 19, 43, 75 (FCS); 35 (LNX)
  'FCS',
  'FTI',
  'LNX',
  // Source 57 (plus FCS above)
  'NOC',
  'OEC',
  'EEC',
  'EER',
  'LIX',
  'LIO',
  'LSA',
  'SXN',
  'CNI',
  'ISD',
  // Source 35 (plus NOC, OEC, LNX above)
  'CCA',
  'GCA',
  'GCN',
  'GEA',
  'GEE',
  'GEJ',
  'GEU',
  'GLC',
  'GNA',
  'GOC',
  'GSA',
  'GSE',
  'GSS',
  'GWA',
  'GWL',
  'NAR',
  // Sources 90 (all 11); 62, 78 (regional 7)
  'EAB',
  'ECB',
  'LCB',
  'MEB',
  'NAB',
  'SAB',
  'SSB',
  'HIB',
  'LIB',
  'LMB',
  'UMB',
  // Source 71
  'ASP',
  'CIS',
  'EUO',
  'SAM',
  'WAS',
  // Source 58
  '8AF',
  '8AS',
  '8EU',
  '8LC',
  '8NM',
  '8OC',
  '9CS',
  '9ES',
  '9EU',
  '9LC',
  '9NM',
  '9OC',
  '9SS',
  '9WN',
  'HAF',
  'HAM',
  'HAS',
  'HEM',
  'HEU',
  'HWP',
  // Source 37
  'ANR',
  'LCR',
  'MCA',
  'SCE',
  // Source 18
  'DFS',
  'DNF',
  // Source 32
  'SID',
  // Source 54
  'BLX',
  'BOT',
  'CPI',
  'DAC',
  'GIJ',
  'MLA',
  'PCI',
  'ROW',
  'TOT',
  'WIS',
  // Sources 69, 73
  'BCEAO',
  'BEAC',
  // Source 80
  'XCA',
  'XCB',
  'XCF',
  'XEA',
  'XEC',
  'XEE',
  'XEF',
  'XER',
  'XNA',
  'XNF',
  'XOC',
  'XSA',
  'XSC',
  'XSE',
  'XSM',
  'XSU',
  'XTW',
  'XWF',
  'XWS',
]);

/**
 * True when an observation's entity is an aggregate according to `/v2/country`
 * or the verified cross-source grouping set, checked against both identifiers
 * (uppercased) so source-27 (`1T`/`WLT`) and source-15/source-scoped (`WLT`/`""`)
 * classify identically.
 */
function isAggregateEntity(countryCode: string, countryIso3: string, index: CountryIndex): boolean {
  const code = countryCode.toUpperCase();
  const iso3 = countryIso3.toUpperCase();
  return (
    index.aggregateCodes.has(countryIso3) ||
    index.aggregateCodes.has(countryCode) ||
    index.aggregateCodes.has(iso3) ||
    index.aggregateCodes.has(code) ||
    SOURCE_AGGREGATES.has(iso3) ||
    SOURCE_AGGREGATES.has(code)
  );
}

/**
 * Normalize one data-endpoint row, completing its two codes from the country
 * index. `country.id` is normally ISO2 and `countryiso3code` the three-character
 * code, but upstream leaves `countryiso3code` empty on the income groups and Not
 * classified (`XD`, `XY`), and Global Economic Monitor rows put the ISO3 code in
 * `country.id` (`KEN`) with `countryiso3code` empty. An entity the index does not
 * carry keeps what upstream sent.
 */
function normalizeDataPoint(
  raw: Observation,
  index: CountryIndex,
  includeIndicatorId = false,
): DataPoint {
  const entity = index.entities.get((raw.country?.id ?? '').toUpperCase());
  const countryCode = entity?.iso2 || (raw.country?.id ?? '');
  const countryIso3 = raw.countryiso3code || entity?.id || '';
  return {
    ...(includeIndicatorId && raw.indicator?.id && { indicatorId: raw.indicator.id }),
    countryCode,
    countryIso3,
    countryName: raw.country?.value ?? '',
    date: raw.date ?? '',
    value: raw.value ?? null,
    obsStatus: raw.obs_status ?? '',
    isAggregate: isAggregateEntity(countryCode, countryIso3, index),
  };
}

function normalizeTopic(raw: RawTopic): Topic {
  return {
    id: raw.id ?? '',
    name: raw.value ?? '',
    sourceNote: raw.sourceNote ?? '',
  };
}

/** The name is trimmed, as {@link normalizeIndicator} trims the same name on indicator rows. */
function normalizeSource(raw: RawSource): Source {
  return {
    id: raw.id ?? '',
    name: raw.name?.trim() ?? '',
    code: raw.code ?? '',
    lastUpdated: raw.lastupdated ?? '',
    dataAvailability: raw.dataavailability ?? '',
    metadataAvailability: raw.metadataavailability ?? '',
    concepts: raw.concepts ?? '',
  };
}

// ─── Duplicate indicator collapse ────────────────────────────────────────────

/**
 * Whether a catalog source is an archive of another — WDI Database Archives and
 * FPN Datahub Archive, whose series are superseded copies of live ones.
 */
function isArchivedSource(sourceName: string): boolean {
  return /archive/i.test(sourceName);
}

/**
 * Pick the row to keep out of two catalog entries sharing one indicator ID.
 * Dozens of indicators are published twice, identical but for their `source`:
 * a live dataset and an archived copy of it. The archived copy loses; when
 * neither is archived the lower source ID wins, so the choice never depends on
 * the order upstream happened to return the rows in.
 */
function preferredRow<T extends { sourceId: string; sourceName: string }>(
  current: T,
  candidate: T,
): T {
  const currentArchived = isArchivedSource(current.sourceName);
  const candidateArchived = isArchivedSource(candidate.sourceName);
  if (currentArchived !== candidateArchived) return currentArchived ? candidate : current;
  return Number(candidate.sourceId) < Number(current.sourceId) ? candidate : current;
}

/**
 * Collapse rows sharing an indicator ID down to one, keeping the first
 * occurrence's position so ranking and pagination stay stable. Without this a
 * search returns the same ID more than once and counts every copy in `total`,
 * and an agent chaining the results issues duplicate data requests for one series.
 */
function dedupeIndicators(indicators: readonly Indicator[]): Indicator[] {
  const byId = new Map<string, Indicator>();
  for (const indicator of indicators) {
    const existing = byId.get(indicator.id);
    byId.set(indicator.id, existing ? preferredRow(existing, indicator) : indicator);
  }
  return [...byId.values()];
}

// ─── Single-item lookups ─────────────────────────────────────────────────────

/** How many of a rejected selector's matched IDs a lookup error names. */
const ID_SAMPLE_SIZE = 5;

/**
 * The distinct IDs across a lookup's rows, in upstream order. `/country/{code}`
 * and `/indicator/{id}` accept collection selectors (`all`, `USA;CAN`) as well
 * as single codes, so a lookup is single only when every row shares one ID. The
 * row count is no test: an indicator published under a live and an archived
 * source answers two rows for one ID.
 */
function distinctIds(rows: ReadonlyArray<{ id?: string }>): string[] {
  return [...new Set(rows.map((row) => row.id ?? ''))];
}

/** Render the first matched IDs for an error message, marking any remainder. */
function sampleIds(ids: readonly string[]): string {
  const shown = ids.slice(0, ID_SAMPLE_SIZE).join(', ');
  return ids.length > ID_SAMPLE_SIZE ? `${shown}, …` : shown;
}

// ─── Keyword matching ────────────────────────────────────────────────────────

/**
 * NFKD-fold, strip combining marks, lowercase, and collapse every run of
 * non-alphanumeric characters to a single space. Handles subscript/superscript
 * digits (`CO₂` → `co2`, `PM₂.₅` → `pm2 5`, `Km²` → `km2`), diacritics
 * (`Côte` → `cote`, `Pärnu` → `parnu`), and punctuation-dense indicator names.
 */
function normalizeForMatch(value: string): string {
  return foldText(value)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Source ID of World Development Indicators, the Bank's flagship series. */
const WDI_SOURCE_ID = '2';

/**
 * Order of a hit's source within a match tier: World Development Indicators,
 * then any other live source, then an archive. A regional dataset or an archived
 * copy otherwise sorts ahead of the canonical series whenever the catalog lists
 * it first.
 */
function sourceRank(indicator: Indicator): number {
  if (indicator.sourceId === WDI_SOURCE_ID) return 0;
  return isArchivedSource(indicator.sourceName) ? 2 : 1;
}

/**
 * What may follow the phrase at the start of a name for the name to start with
 * it: the end of a word, optionally after a plural `s` or `es` on its last word.
 * `trade` starts `Trade (% of GDP)` but not `Trademark applications`, and `export`
 * still starts `Exports of goods and services`.
 */
const PHRASE_WORD_END = /^(?:e?s)?(?: |$)/;

/**
 * How specifically an ID/name hit matches the normalized query: an exact ID or
 * name (0), a name starting with the phrase as whole words (1), the phrase
 * anywhere in the ID or name (2), every term a whole word of them (3), or terms
 * found only inside longer words (4) — `co2` inside `CO2e` matches, but a series
 * whose name carries `CO2` itself is the likelier target.
 */
function matchTier(
  indicator: Indicator,
  phrase: string,
  terms: readonly string[],
  forRanking: (text: string) => string,
): number {
  const id = forRanking(normalizeForMatch(indicator.id));
  const name = forRanking(normalizeForMatch(indicator.name));
  if (phrase === id || phrase === name) return 0;
  if (name.startsWith(phrase) && PHRASE_WORD_END.test(name.slice(phrase.length))) return 1;
  const idAndName = `${id} ${name}`;
  if (idAndName.includes(phrase)) return 2;
  const words = new Set(idAndName.split(' '));
  return terms.every((term) => words.has(term)) ? 3 : 4;
}

/**
 * The series family an indicator ID belongs to: its first three segments
 * (`SP.DYN.LE00` for `SP.DYN.LE00.FE.IN`), or the whole ID when it has no more.
 * World Bank IDs mark a breakdown — by sex, area, age, or quintile — with an
 * extra segment, so the family member with the fewest segments is the series for
 * the whole population.
 */
function seriesFamily(id: string): string {
  return id.split('.').slice(0, 3).join('.');
}

/** Tier of a hit that matched only the prose in `sourceNote`, after every ID/name tier. */
const DESCRIPTION_ONLY_TIER = 5;

/**
 * Whether `name` continues the normalized `phrase` with `, total`, its last word
 * allowed the plural `s` or `es` the starts-with tier allows — how the catalog
 * names a measure's headline series (`Population, total`, `Roads, total network
 * (km)`) beside its breakdowns (`Population density`, `Unemployment, youth
 * total`). Read on the raw name, since normalizing drops the comma: the archived
 * `Internet total monthly price` does not continue `internet` this way.
 */
function continuesWithTotal(
  name: string,
  phrase: string,
  forRanking: (text: string) => string,
): boolean {
  for (let comma = name.indexOf(','); comma !== -1; comma = name.indexOf(',', comma + 1)) {
    const head = forRanking(normalizeForMatch(name.slice(0, comma)));
    if (
      (head === phrase || head === `${phrase}s` || head === `${phrase}es`) &&
      /^\s*total\b/i.test(name.slice(comma + 1))
    )
      return true;
  }
  return false;
}

/**
 * Rank the hits so a caller who typed something specific gets it first: by
 * match tier, then by source within a tier, then — among names starting with
 * the phrase — a name continuing it with `, total` ({@link continuesWithTotal}),
 * then in catalog order, except that a series family is gathered at its first
 * member's place, fewest ID segments first. Without this, `Population, total`
 * buries `SP.POP.TOTL` behind whichever loosely-related indicators happen to
 * sort earlier upstream, `population` reaches it only after `Population density`
 * and the age bands, `GDP per capita` leads with a regional dataset's copy of the
 * series, and `access to electricity` with the rural rate, which the catalog
 * lists ahead of the total. Both sorts are stable, so catalog order breaks the
 * remaining ties.
 */
function rankHits(
  hits: ReadonlyArray<{ indicator: Indicator; tier: number }>,
  phrase: string,
  forRanking: (text: string) => string,
): Indicator[] {
  const ranked = hits
    .map((hit) => ({
      ...hit,
      source: sourceRank(hit.indicator),
      headline:
        hit.tier === 1 && continuesWithTotal(hit.indicator.name, phrase, forRanking) ? 0 : 1,
    }))
    .sort((a, b) => a.tier - b.tier || a.source - b.source || a.headline - b.headline);
  const familyLead = new Map<string, number>();
  return ranked
    .map((hit, index) => {
      const family = `${hit.tier}|${hit.source}|${seriesFamily(hit.indicator.id)}`;
      let lead = familyLead.get(family);
      if (lead === undefined) {
        lead = index;
        familyLead.set(family, lead);
      }
      return { indicator: hit.indicator, lead, segments: hit.indicator.id.split('.').length };
    })
    .sort((a, b) => a.lead - b.lead || a.segments - b.segments)
    .map(({ indicator }) => indicator);
}

/**
 * Filter indicators by keyword. Every token of the normalized query must appear
 * (case-insensitive substring) in the indicator's ID, name, or source note, so
 * word order doesn't matter — "per capita GDP" and "gdp per capita" return the
 * same set. Tokens are alphanumeric-only, which lets them be matched against the
 * raw haystack directly: an alphanumeric run in the normalized text is present
 * verbatim in the original, so normalizing 29.5k source notes per query buys
 * nothing. Results matching on ID or name are ranked ahead of those that only
 * matched the prose in `sourceNote`, which keeps the useful hits on page one;
 * those description-only hits form the last tier, ranked like the others. The
 * whole note is read here, whatever excerpt of it a tool returns.
 */
function matchIndicators(indicators: readonly Indicator[], query: string): Indicator[] {
  const phrase = normalizeForMatch(query);
  const tokens = phrase.split(' ');
  const { matches, forRanking } = indicatorSpelling(tokens);

  const hits: Array<{ indicator: Indicator; tier: number }> = [];
  for (const indicator of indicators) {
    const idAndName = foldText(`${indicator.id} ${indicator.name}`);
    if (matches(idAndName)) {
      hits.push({ indicator, tier: matchTier(indicator, phrase, tokens, forRanking) });
      continue;
    }
    const note = foldText(indicator.sourceNote);
    if (matches(idAndName, note)) {
      hits.push({ indicator, tier: DESCRIPTION_ONLY_TIER });
    }
  }
  return rankHits(hits, phrase, forRanking);
}

/** Pick the preferred common source across multiple indicators: WDI first, then live before archive, then lowest source ID. */
function preferredCommonSource<T extends { sourceId: string; sourceName: string }>(
  current: T,
  candidate: T,
): T {
  const currentWdi = current.sourceId === WDI_SOURCE_ID;
  const candidateWdi = candidate.sourceId === WDI_SOURCE_ID;
  if (currentWdi !== candidateWdi) return candidateWdi ? candidate : current;
  return preferredRow(current, candidate);
}

/** Run an async mapper over `items` with a fixed concurrency ceiling, preserving output order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

// ─── Observation reads ───────────────────────────────────────────────────────

/** Fields needed for selection, cache checks, country resolution, and output. */
type Observation = Pick<
  RawDataPoint,
  'indicator' | 'country' | 'countryiso3code' | 'date' | 'value' | 'obs_status'
>;

/** One standard-endpoint read, with indicator metadata shared across its rows. */
type SeriesRead = { paging: WbPage; items: Observation[]; indicator?: RawDataPoint['indicator'] };

/** Exact `{ id, value }` identities shared only within one complete standard data read. */
type IdValuePool<T extends { id?: string; value?: string }> = Map<
  string | undefined,
  Map<string | undefined, T>
>;

/** Intern an `{ id, value }` object inside `pool` so repeated rows share one reference. */
function internIdValue<T extends { id?: string; value?: string }>(
  entry: T,
  pool: IdValuePool<T>,
): T {
  let names = pool.get(entry.id);
  if (!names) {
    names = new Map();
    pool.set(entry.id, names);
  }
  const shared = names.get(entry.value);
  if (shared) return shared;
  names.set(entry.value, entry);
  return entry;
}

/** One queried indicator's canonical ID and display name. */
type IndicatorRef = { id: string; name: string };

/** Bounded series with the requested period form, before pagination. */
type FilteredSeriesCacheEntry = {
  matching: Observation[];
  periodForms: PeriodForm[];
  lastUpdated: string | undefined;
  sourceId: string | undefined;
  indicator: IndicatorRef;
  indicators: IndicatorRef[];
  expiresAt: number;
  estimatedBytes: number;
};

/** Cache key isolating normalized country/indicator path, span, resolved source, and frequency. */
function filteredSeriesCacheKey(
  path: string,
  date: string,
  resolvedSourceId: string | undefined,
  frequency: PeriodForm,
): string {
  return `${path}\0${date}\0${resolvedSourceId ?? ''}\0${frequency}`;
}

/** Retained UTF-16 byte size of a string. */
function utf16Bytes(value: string | undefined): number {
  return value ? value.length * 2 : 0;
}

/**
 * Exact retained string bytes + per-observation overhead for a filtered-series
 * cache entry, deduplicating interned `indicator` and `country` objects shared
 * within one `readSeries` call.
 */
function estimateFilteredSeriesBytes(
  key: string,
  entry: Omit<FilteredSeriesCacheEntry, 'expiresAt' | 'estimatedBytes'>,
): number {
  let bytes =
    utf16Bytes(key) +
    utf16Bytes(entry.lastUpdated) +
    utf16Bytes(entry.sourceId) +
    utf16Bytes(entry.indicator.id) +
    utf16Bytes(entry.indicator.name);
  for (const ind of entry.indicators) {
    bytes += utf16Bytes(ind.id) + utf16Bytes(ind.name);
  }
  for (const form of entry.periodForms) {
    bytes += utf16Bytes(form);
  }
  const seenShared = new Set<object>();
  for (const raw of entry.matching) {
    bytes +=
      OBSERVATION_OBJECT_OVERHEAD_BYTES +
      utf16Bytes(raw.countryiso3code) +
      utf16Bytes(raw.date) +
      utf16Bytes(raw.obs_status);
    if (raw.indicator && !seenShared.has(raw.indicator)) {
      seenShared.add(raw.indicator);
      bytes += utf16Bytes(raw.indicator.id) + utf16Bytes(raw.indicator.value);
    }
    if (raw.country && !seenShared.has(raw.country)) {
      seenShared.add(raw.country);
      bytes += utf16Bytes(raw.country.id) + utf16Bytes(raw.country.value);
    }
  }
  return bytes;
}

/** Non-empty source ID from an upstream paging envelope, falling back to `resolvedSourceId`. */
function pagingSourceId(paging: WbPage, resolvedSourceId: string | undefined): string | undefined {
  return (
    (typeof paging.sourceid === 'string' && paging.sourceid.trim() !== ''
      ? paging.sourceid.trim()
      : undefined) ?? resolvedSourceId
  );
}

/**
 * Build the response's `indicator` + `indicators` summary from catalog-resolved
 * indicators (filling any blank names from returned rows) or the single-indicator
 * envelope fallback.
 */
function buildIndicatorSummary(
  rows: readonly Observation[],
  resolvedIndicators: readonly IndicatorRef[] | undefined,
  fallbackMeta: RawDataPoint['indicator'],
  fallbackId: string,
): { indicator: IndicatorRef; indicators: IndicatorRef[] } {
  if (!resolvedIndicators?.length) {
    const primary: IndicatorRef = {
      id: fallbackMeta?.id ?? fallbackId,
      name: fallbackMeta?.value ?? '',
    };
    return { indicator: primary, indicators: [primary] };
  }
  const rowNames = new Map<string, string>();
  for (const raw of rows) {
    if (raw.indicator?.id && raw.indicator.value) {
      rowNames.set(raw.indicator.id.toLowerCase(), raw.indicator.value);
    }
  }
  const indicators = resolvedIndicators.map((ind) => ({
    id: ind.id,
    name: ind.name || rowNames.get(ind.id.toLowerCase()) || '',
  }));
  const [first] = indicators;
  return { indicator: first ?? { id: fallbackId, name: '' }, indicators };
}

/** Group observed period strings by case-normalized indicator key. */
function periodsByIndicator(rows: readonly Observation[]): Map<string, Set<string>> {
  const byInd = new Map<string, Set<string>>();
  for (const raw of rows) {
    const indKey = observationIndicatorKey(raw);
    let set = byInd.get(indKey);
    if (!set) {
      set = new Set();
      byInd.set(indKey, set);
    }
    set.add(OBSERVATION_READER.period(raw));
  }
  return byInd;
}

/** Case-normalized indicator key of an observation, empty when absent. */
function observationIndicatorKey(raw: Observation): string {
  return (raw.indicator?.id ?? '').toLowerCase();
}

/**
 * The code a request path names a data row's entity by: the three-character
 * code, or `country.id` where upstream leaves that empty (the income groups by
 * ISO2, Global Economic Monitor rows by ISO3). Empty for an entity upstream sends
 * with neither, such as Gibraltar in Human Capital Index or "IDA total" in Global
 * Financial Development.
 */
function observationCode(raw: Observation): string {
  return raw.countryiso3code || raw.country?.id || '';
}

/**
 * The series a data row belongs to: its indicator (when present), code, and name.
 * A code alone does not identify an entity — Doing Business answers `CHN` for
 * China, Beijing, and Shanghai alike, and multi-indicator reads carry several
 * indicators for each country.
 */
function observationSeries(raw: Observation): string {
  const entity = `${observationCode(raw)}|${raw.country?.value ?? ''}`;
  return raw.indicator?.id ? `${raw.indicator.id.toLowerCase()}|${entity}` : entity;
}

/** Stable-sort observations into requested indicator order while preserving within-indicator order. */
function sortObservationsByIndicators(
  rows: readonly Observation[],
  indicatorIds: readonly string[],
): Observation[] {
  if (indicatorIds.length <= 1 || rows.length <= 1) return [...rows];
  const order = new Map(indicatorIds.map((id, index) => [id.toLowerCase(), index]));
  const rank = (raw: Observation) => order.get(observationIndicatorKey(raw)) ?? order.size;
  return rows.toSorted((a, b) => rank(a) - rank(b));
}

/** How the latest-value selection reads a standard-endpoint row. */
const OBSERVATION_READER: RowReader<Observation> = {
  series: observationSeries,
  period: (raw) => raw.date ?? '',
  hasValue: (raw) => raw.value !== null && raw.value !== undefined,
};

/**
 * Why a data read looks like the answer to another request, or `undefined` when
 * it doesn't. The origin keys a data response by country path, `per_page`, and
 * `date` alone, so a request adding `mrv`, `mrnev`, or `frequency` to the same
 * three can answer this one, and Cloudflare then serves that body for the URL for
 * up to a day. An honest read is a rectangular grid per indicator — every entity
 * ({@link observationSeries}) within each indicator at the same periods,
 * null-filled — inside its window at the window's own form. A read is suspect
 * when:
 * - its envelope is empty;
 * - within any indicator, its entities sit at different periods, as an `mrnev`
 *   body's countries do;
 * - it holds rows outside `date` at `date`'s own form, as an `mrv` body answering
 *   a window does;
 * - it lacks a period in `required`: the periods the first read returned (globally
 *   or per indicator), when this read widens it to the whole series.
 *
 * An honest result can look suspect too — an empty scope, or a window upstream
 * drops and answers with the whole series — and its re-read then matches it.
 */
function suspectRead(
  items: readonly Observation[],
  date: string,
  required?: ReadonlySet<string> | ReadonlyMap<string, ReadonlySet<string>>,
): string | undefined {
  if (items.length === 0) return 'an empty envelope';

  const byIndicator = Map.groupBy(items, observationIndicatorKey);
  for (const groupRows of byIndicator.values()) {
    const grids = new Set(
      [...Map.groupBy(groupRows, observationSeries).values()].map((rows) =>
        rows.map(OBSERVATION_READER.period).sort().join(','),
      ),
    );
    if (grids.size > 1) return 'countries at different periods';
  }

  const window = parseDateWindow(date);
  const windowForm = periodForm(date.split(':')[0] ?? '');
  const outside =
    window !== undefined &&
    items.some((raw) => {
      const period = raw.date ?? '';
      return periodForm(period) === windowForm && !isWithinWindow(period, window);
    });
  if (outside) return `rows outside date=${date}`;

  if (required && 'get' in required) {
    for (const [indKey, reqPeriods] of required) {
      const periods = new Set((byIndicator.get(indKey) ?? []).map((raw) => raw.date ?? ''));
      const missing = [...reqPeriods].find((period) => !periods.has(period));
      if (missing) return `no ${missing} row, which the first read returned`;
    }
  } else if (required) {
    const periods = new Set(items.map((raw) => raw.date ?? ''));
    const missing = [...required].find((period) => !periods.has(period));
    if (missing) return `no ${missing} row, which the first read returned`;
  }
  return;
}

/** The period forms among `periods`, in first-seen order; an unplaceable period has none. */
function formsOf(periods: readonly string[]): PeriodForm[] {
  return [...new Set(periods.map(periodForm).filter((form) => form !== undefined))];
}

/** Whether two reads carry the same rows, in any order. */
function sameRows(a: readonly Observation[], b: readonly Observation[]): boolean {
  const cells = (items: readonly Observation[]) =>
    items
      .map((raw) => `${observationSeries(raw)}|${raw.date}|${raw.value}`)
      .sort()
      .join('\n');
  return a.length === b.length && cells(a) === cells(b);
}

// ─── Service ─────────────────────────────────────────────────────────────────

/** Deduplicate caller-supplied codes case-insensitively while preserving first spelling and order. */
function dedupeCodes(codes: readonly string[]): string[] {
  return dedupeCodesByEconomy(codes, undefined);
}

/** Canonical economy key for a code: its `/v2/country` ID when indexed, else uppercased raw code. */
function canonicalEconomyKey(code: string, index: CountryIndex | undefined): string {
  const upper = code.toUpperCase();
  return index?.entities.get(upper)?.id.toUpperCase() ?? upper;
}

/**
 * Deduplicate caller-supplied codes by canonical economy while preserving first
 * spelling and order. Falls back to case-insensitive raw deduplication when
 * `index` is absent or a code is not in `/v2/country` (e.g. opaque source IDs).
 */
function dedupeCodesByEconomy(codes: readonly string[], index: CountryIndex | undefined): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const code of codes) {
    const key = canonicalEconomyKey(code, index);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(code);
  }
  return unique;
}

/**
 * True when `codes` contains both a 2-char and a 3-char token — the only case
 * where raw case-insensitive dedup can still hold two spellings of one
 * `/v2/country` entity (every listing entry has a 3-char `id` and 2-char `iso2Code`).
 */
function hasMixedIsoLengths(codes: readonly string[]): boolean {
  let has2 = false;
  let has3 = false;
  for (const code of codes) {
    if (code.length === 2) has2 = true;
    else if (code.length === 3) has3 = true;
    if (has2 && has3) return true;
  }
  return false;
}

/** Observed row identifiers and whether incomplete codes require index or source-listing lookup. */
type RowIdentitySet = {
  codes: Set<string>;
  names: Set<string>;
  emptyCodeNames: Set<string>;
  maybeIso2: boolean;
  maybeIso3: boolean;
  maybeByName: boolean;
};

/** Collect direct codes, normalized names, and code-completeness flags across observations. */
function collectRowIdentities(rows: readonly Observation[]): RowIdentitySet {
  const codes = new Set<string>();
  const names = new Set<string>();
  const emptyCodeNames = new Set<string>();
  let maybeIso2 = false;
  let maybeIso3 = false;
  let maybeByName = false;
  for (const row of rows) {
    const iso3 = row.countryiso3code?.toUpperCase() ?? '';
    const code = row.country?.id?.toUpperCase() ?? '';
    const name = compactCountryName(row.country?.value ?? '');
    if (iso3) codes.add(iso3);
    if (code) codes.add(code);
    if (name) names.add(name);
    if (!iso3 && !code) {
      if (name) emptyCodeNames.add(name);
      maybeIso2 = true;
      maybeIso3 = true;
      maybeByName = true;
    } else if (!iso3) {
      maybeIso2 = true;
      if (code.length !== 3) {
        maybeIso3 = true;
        maybeByName = true;
      }
    } else if (code.length !== 2) {
      maybeIso2 = true;
    }
  }
  return { codes, names, emptyCodeNames, maybeIso2, maybeIso3, maybeByName };
}

/** True when `code` could match an incomplete row in `set` once the country index loads. */
function mightMatchIndex(code: string, set: RowIdentitySet): boolean {
  return (
    set.maybeByName || (code.length === 2 && set.maybeIso2) || (code.length === 3 && set.maybeIso3)
  );
}

/** Match a requested code against `set` by direct code, country-index alias/name, or source listing name. */
function matchesRowSet(
  code: string,
  set: RowIdentitySet,
  index: CountryIndex | undefined,
  sourceNamesByCode: ReadonlyMap<string, string> | undefined,
): boolean {
  const upper = code.toUpperCase();
  if (set.codes.has(upper)) return true;
  const entity = index?.entities.get(upper);
  if (entity) {
    if (set.codes.has(entity.id.toUpperCase()) || set.codes.has(entity.iso2.toUpperCase())) {
      return true;
    }
    const entityName = compactCountryName(entity.name);
    if (entityName && set.names.has(entityName)) return true;
    const sourceNameByIso3 = sourceNamesByCode?.get(entity.id.toUpperCase());
    if (sourceNameByIso3 && set.names.has(sourceNameByIso3)) return true;
  }
  const sourceName = sourceNamesByCode?.get(upper);
  return Boolean(sourceName && set.names.has(sourceName));
}

/** True when `set` contains an empty-code row whose name no requested code matched through `/v2/country`. */
function hasUnmatchedEmptyCodeRow(
  set: RowIdentitySet,
  requestedCodes: readonly string[],
  index: CountryIndex | undefined,
): boolean {
  if (set.emptyCodeNames.size === 0) return false;
  const matchedByIndex = new Set<string>();
  if (index) {
    for (const code of requestedCodes) {
      const entity = index.entities.get(code.toUpperCase());
      if (!entity) continue;
      const name = compactCountryName(entity.name);
      if (name) matchedByIndex.add(name);
    }
  }
  for (const name of set.emptyCodeNames) {
    if (!matchedByIndex.has(name)) return true;
  }
  return false;
}

/** Build the {@link CountryIndex} lookup tables from raw `/v2/country` rows. */
function buildCountryIndex(raw: readonly RawCountry[]): CountryIndex {
  const index: CountryIndex = {
    aggregateCodes: new Set(),
    entities: new Map(),
    nonAggregates: [],
    nonAggregatesByCompact: new Map(),
  };
  const seenNonAgg = new Set<string>();
  for (const country of raw) {
    const normalized = normalizeCountry(country);
    const entity: CountryEntity = {
      id: normalized.id,
      iso2: normalized.iso2,
      name: normalized.name,
      isAggregate: normalized.isAggregate,
    };
    if (entity.id) index.entities.set(entity.id.toUpperCase(), entity);
    if (entity.iso2) index.entities.set(entity.iso2.toUpperCase(), entity);
    if (entity.isAggregate) {
      if (entity.id) index.aggregateCodes.add(entity.id);
      if (entity.iso2) index.aggregateCodes.add(entity.iso2);
      continue;
    }
    if (entity.id && !seenNonAgg.has(entity.id.toUpperCase())) {
      seenNonAgg.add(entity.id.toUpperCase());
      index.nonAggregates.push(entity);
      const compact = compactCountryName(entity.name);
      if (compact) index.nonAggregatesByCompact.set(compact, entity);
    }
  }
  return index;
}

/** One entity of the country listing: both identifiers, its trimmed name, and whether it is an aggregate. */
export type CountryEntity = { id: string; iso2: string; name: string; isAggregate: boolean };

/** Every entity in the country listing, by either identifier, plus aggregates and non-aggregate name indexes. */
type CountryIndex = {
  aggregateCodes: Set<string>;
  entities: Map<string, CountryEntity>;
  nonAggregates: CountryEntity[];
  nonAggregatesByCompact: Map<string, CountryEntity>;
};

/** Per-indicator missing economies on a multi-indicator read where an economy has rows in other indicators. */
export type MissingIndicatorCoverage = {
  indicatorId: string;
  missingCountries?: string[];
  missingLatestCodes?: string[];
};

/** Options for {@link WorldBankApiService.getData}. */
type GetDataOptions = {
  sourceId?: string;
  indicatorId: string;
  /** Deduplicated indicator IDs in requested order; defaults to splitting `indicatorId`. */
  indicatorIds?: string[];
  countries: string | string[];
  dateRange?: string;
  /** The N most recent periods holding a value for any requested country. */
  mrv?: number;
  /** Each requested country's N most recent periods holding a value. */
  mrnev?: number;
  /**
   * The period form to return: the form `mrv` and `mrnev` select within, a
   * matching or finer form paired with `date_range`, or with neither, the whole
   * series at that form. Absent, a selection is annual unless the series has no
   * annual periods, and a read keeps every form upstream returns.
   */
  frequency?: PeriodForm;
  /**
   * True when an explicit `frequency` is paired with a valid non-coarser
   * `date_range` (same form or finer): filters rows strictly to `frequency`
   * and skips cross-form singleton recovery instead of falling back to another
   * period form.
   */
  strictFrequency?: boolean;
  /** A value of the serving source's extra dimension; applies to source-scoped data only. */
  dimensionValue?: string;
  page: number;
  perPage: number;
};

/** One page of observations from either data path. */
export type DataResult = {
  /** Serving source ID, only when the upstream envelope or selected source establishes it. */
  sourceId?: string;
  data: DataPoint[];
  indicator: { id: string; name: string };
  /** All queried indicators in requested order (always length >= 1). */
  indicators: Array<{ id: string; name: string }>;
  total: number;
  page: number;
  pages: number;
  /** Page size actually served: the requested size, reduced to the page cap when larger. */
  perPage: number;
  nullCount: number;
  dateFilterDropped: boolean;
  /** The original singleton was confirmed empty but its overlap check could not finish. */
  overlapCheckUnavailable?: true;
  /** Present when the source-scoped data API served the result instead of the standard endpoint. */
  sourceScoped?: SourceScopedDisclosure;
  /** Valid codes the serving source publishes no data for, left out of the request. */
  uncoveredCountries?: string[];
  /** Requested codes with no row in the complete result (or absent from the serving source on multi-page no-date reads). */
  missingCountries?: string[];
  /** Requested codes that had rows in the series, all null, so `mrnev` selected none. */
  missingLatestCodes?: string[];
  /** Per-indicator gaps for multi-indicator reads when an economy (or `all`) has rows elsewhere. */
  missingByIndicator?: MissingIndicatorCoverage[];
  /** Unmatched requested codes that could alias a returned row when its index was unavailable. */
  unresolvedLatestCodes?: string[];
  /** The serving source's last update date (`2026-07-13`); absent when its envelope carries none. */
  lastUpdated?: string;
  /**
   * The period forms the series answered with, before any selection — what tells
   * a `frequency` the series does not publish from one no requested country has a
   * value at. A source that null-fills a form it lacks answers with that form too.
   */
  periodForms?: PeriodForm[];
  /** True when the result holds rows and every one of them, on every page, is null. */
  allNull?: boolean;
  /** Caller-supplied country names resolved to canonical ISO3 codes for this query. */
  resolvedCountries?: ResolvedCountryName[];
};

/** The latest-value selection `mrv` or `mrnev` asks for, if either does. */
function latestSelection({ mrv, mrnev }: GetDataOptions): LatestSelection | undefined {
  if (mrnev !== undefined) return { mode: 'mrnev', count: mrnev };
  if (mrv !== undefined) return { mode: 'mrv', count: mrv };
  return;
}

export class WorldBankApiService {
  private readonly baseUrl: string;
  private readonly catalogCacheTtlMs: number;

  /**
   * TTL'd reference data — the indicator catalog, the country index, and each
   * source's concepts and value listings — keyed by what was fetched. Held on the
   * instance rather than in module scope so tests (and multiple service
   * instances) can't leak state into each other.
   */
  private readonly referenceCache = new Map<string, { value: unknown; expiresAt: number }>();

  /** In-flight reference fetches, shared so concurrent callers trigger one request per key. */
  private readonly referenceInFlight = new Map<string, Promise<unknown>>();

  /** Avoid repeating bounded full reads during a page walk. Correctness never requires a hit. */
  private readonly filteredSeriesCache = new Map<string, FilteredSeriesCacheEntry>();

  constructor(_config: AppConfig, _storage: StorageService) {
    const serverConfig = getServerConfig();
    this.baseUrl = serverConfig.apiBaseUrl.replace(/\/$/, '');
    this.catalogCacheTtlMs = serverConfig.catalogCacheTtlMs;
  }

  /**
   * Serve `key` from the reference cache, loading it once per TTL window. A TTL
   * of 0 disables retention, though concurrent callers still share one load.
   *
   * `load` receives the context to fetch with: a signal and bound of its own
   * ({@link sharedLoadContext}) and no call deadline, not the first caller's,
   * because every concurrent caller waits on the same load. Each caller waits
   * only until its own signal aborts or its call deadline passes, so one caller
   * cancelling or running out of time fails that caller alone, and a load every
   * caller abandoned still completes and caches for the next one.
   */
  private cachedReference<T>(
    key: string,
    ctx: Context,
    load: (shared: Context) => Promise<T>,
  ): Promise<T> {
    const cached = this.referenceCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value as T);

    let pending = this.referenceInFlight.get(key) as Promise<T> | undefined;
    if (!pending) {
      pending = load(sharedLoadContext(ctx, REFERENCE_LOAD_TIMEOUT_MS))
        .then((value) => {
          if (this.catalogCacheTtlMs > 0) {
            this.referenceCache.set(key, { value, expiresAt: Date.now() + this.catalogCacheTtlMs });
          }
          return value;
        })
        .finally(() => this.referenceInFlight.delete(key));
      this.referenceInFlight.set(key, pending);
    }
    return awaitSharedLoad(pending, ctx, 'indicators');
  }

  /** Build a fully-qualified URL with format=json always appended. */
  private buildUrl(path: string, params: Record<string, string | number | undefined> = {}): string {
    const qs = new URLSearchParams();
    qs.set('format', 'json');
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) qs.set(k, String(v));
    }
    return `${this.baseUrl}${path}?${qs.toString()}`;
  }

  /**
   * Fetch a URL in one attempt, detect HTML error pages, and return the parsed
   * JSON. The attempt's timeout bounds the body read too.
   */
  private async fetchJson<T>(
    url: string,
    ctx: Context,
    { signal, timeoutMs }: CallAttempt,
    expectedStatuses?: number[],
  ): Promise<T> {
    const reqCtx = ctx as ReqCtx;
    const response = await fetchWithTimeout(url, timeoutMs, reqCtx, {
      signal,
      ...(expectedStatuses && { expectedStatuses }),
    }).catch((err: unknown) => {
      throw isTransientRequestError(err)
        ? serviceUnavailable(
            'World Bank API answered HTTP 400 with its "Request Error" page, which it returns intermittently for requests that succeed when repeated.',
            { status: 400, errorSource: 'UpstreamRequestErrorPage' },
            { cause: err },
          )
        : err;
    });
    const text = await response.text();

    // Detect HTML error pages (upstream returns HTML on some gateway errors)
    if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
      throw serviceUnavailable(
        'World Bank API returned an HTML error page — likely rate-limited or temporarily unavailable.',
      );
    }

    try {
      return (parseXmlErrorEnvelope(text) ?? JSON.parse(text)) as T;
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      throw serviceUnavailable(
        'World Bank API returned malformed JSON; retry the request later.',
        { errorSource: 'UpstreamJson', retryable: false },
        { cause },
      );
    }
  }

  /**
   * Fetch JSON with retry wrapping the full pipeline, under the call deadline
   * `ctx` carries: each attempt gets what the deadline leaves, and expiry is the
   * typed `upstream_timeout`. Inside a shared load, which carries no deadline,
   * each attempt gets `loadAttemptMs` instead.
   *
   * @param expectedStatuses - Non-OK statuses the caller handles itself, which
   *   the framework then logs at debug rather than error. Still thrown.
   */
  private fetchWithRetry<T>(
    url: string,
    ctx: Context,
    { loadAttemptMs = REQUEST_TIMEOUT_MS, expectedStatuses, maxRetries }: FetchOptions = {},
  ): Promise<T> {
    return retryWithinCallDeadline(
      ctx,
      'indicators',
      (attempt) => this.fetchJson<T>(url, ctx, attempt, expectedStatuses),
      {
        attemptTimeoutMs: loadAttemptMs,
        baseDelayMs: 1000,
        ...(maxRetries !== undefined && { maxRetries }),
      },
    );
  }

  /**
   * Fetch a request whose path carries a caller-supplied ID. An upstream 404 comes
   * back as {@link PATH_NOT_FOUND_ENVELOPE}, so the caller's existing invalid-ID
   * handling reports it with its own contract reason, and the upstream error page
   * the framework captured is dropped. Every other status keeps the framework's
   * classification.
   */
  private async fetchLookup<T>(
    url: string,
    ctx: Context,
    fetchOpts?: FetchOptions,
  ): Promise<WbEnvelope<T> | WbErrorEnvelope> {
    try {
      return await this.fetchWithRetry<WbEnvelope<T> | WbErrorEnvelope>(url, ctx, {
        ...fetchOpts,
        expectedStatuses: [404],
      });
    } catch (err) {
      if (isUpstreamNotFound(err)) return PATH_NOT_FOUND_ENVELOPE;
      throw err;
    }
  }

  /**
   * Fetch every upstream page for a scope: the first page's envelope and the
   * concatenated raw items, or the HTTP-200 error envelope when any page is one.
   *
   * `pages` from the first response is the loop bound; the accumulated item
   * count — not `paging.total` — is what callers paginate against, since only
   * the rows actually in hand can be served and local filtering changes the
   * count anyway.
   *
   * @param perPage - Rows per request; a larger page trades request count
   *   against response size, never what is read.
   * @param idInPath - The path carries a caller-supplied ID, so an upstream 404
   *   comes back as the error envelope too (see {@link fetchLookup}).
   */
  private async readAllPages<T>(
    path: string,
    params: Record<string, string | number | undefined>,
    ctx: Context,
    { perPage = BULK_PAGE_SIZE, idInPath = false } = {},
  ): Promise<{ paging: WbPage; items: T[] } | WbErrorEnvelope> {
    const requestPage = (page: number) => {
      const url = this.buildUrl(path, { ...params, page, per_page: perPage });
      ctx.log.debug('Fetching upstream page', { url });
      return idInPath
        ? this.fetchLookup<T>(url, ctx)
        : this.fetchWithRetry<WbEnvelope<T> | WbErrorEnvelope>(url, ctx, {
            loadAttemptMs: BULK_TIMEOUT_MS,
          });
    };

    const first = await requestPage(1);
    if (isWbErrorEnvelope(first)) return first;
    const [paging, items] = first;
    const pages = standardPageCount(paging, items?.length ?? 0);
    if (pages <= 1) return { paging, items: items ?? [] };

    const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => requestPage(i + 2)));
    const failed = rest.find(isWbErrorEnvelope);
    if (failed) return failed;
    return {
      paging,
      items: [items ?? [], ...rest.map((page) => (page as WbEnvelope<T>)[1] ?? [])].flat(),
    };
  }

  /**
   * Every upstream item for a scope, through {@link readAllPages}.
   *
   * @param onErrorEnvelope - Throws the caller's domain error when the World
   *   Bank returns its HTTP-200 error envelope for an invalid filter value.
   */
  private async fetchAllPages<T>(
    path: string,
    params: Record<string, string | number | undefined>,
    ctx: Context,
    onErrorEnvelope: () => never,
    idInPath = false,
  ): Promise<T[]> {
    const read = await this.readAllPages<T>(path, params, ctx, { idInPath });
    if (isWbErrorEnvelope(read)) onErrorEnvelope();
    return read.items;
  }

  // ─── Topics ──────────────────────────────────────────────────────────────

  async listTopics(ctx: Context): Promise<Topic[]> {
    ctx = withCallDeadline(ctx);
    const url = this.buildUrl('/topic');
    ctx.log.debug('Fetching topics', { url });

    const data = await this.fetchWithRetry<WbEnvelope<RawTopic>>(url, ctx);
    const [, items] = data;
    return (items ?? []).map(normalizeTopic);
  }

  // ─── Sources ─────────────────────────────────────────────────────────────

  async listSources(
    page: number,
    perPage: number,
    ctx: Context,
  ): Promise<{ sources: Source[]; total: number; page: number; pages: number }> {
    ctx = withCallDeadline(ctx);
    const url = this.buildUrl('/source', { page, per_page: perPage });
    ctx.log.debug('Fetching sources', { url });

    const data = await this.fetchWithRetry<WbEnvelope<RawSource>>(url, ctx);
    const [paging, items] = data;
    return {
      sources: (items ?? []).map(normalizeSource),
      // /source returns page/pages/total as strings — coerce to number
      total: Number(paging.total),
      page: Number(paging.page),
      pages: Number(paging.pages),
    };
  }

  // ─── Indicators ──────────────────────────────────────────────────────────

  /**
   * Load and cache the full indicator catalog. Keyword-only search has no
   * server-side counterpart — the upstream `searchterm` parameter returns the
   * unfiltered catalog — so matching happens locally over the whole set.
   * Concurrent callers share one in-flight fetch instead of each pulling ~15 MB.
   */
  private loadIndicatorCatalog(ctx: Context): Promise<Indicator[]> {
    return this.cachedReference('indicator-catalog', ctx, async (shared) => {
      const raw = await this.fetchAllPages<RawIndicator>('/indicator', {}, shared, () => {
        throw serviceUnavailable(
          'World Bank returned an error response for the indicator catalog listing.',
        );
      });
      const indicators = raw.map(normalizeIndicator);
      shared.log.debug('Indicator catalog loaded', { count: indicators.length });
      return indicators;
    });
  }

  async searchIndicators(
    opts: {
      query?: string;
      topicId?: string;
      sourceId?: string;
      page: number;
      perPage: number;
    },
    ctx: Context,
  ): Promise<{ indicators: Indicator[]; total: number; page: number; pages: number }> {
    ctx = withCallDeadline(ctx);
    const { query, topicId, sourceId, page, perPage } = opts;

    // Matching ignores everything but letters and digits, so a query made only
    // of punctuation has no term to match — rejected rather than read as "no
    // filter", which would return the whole scope under an echoed query.
    if (query !== undefined && !normalizeForMatch(query)) {
      throw validationError(
        `Query "${query}" has no letters or digits to search for; punctuation is ignored when matching.`,
        { reason: 'empty_query', query },
      );
    }

    // /topic/{id}/indicator honors `source` exactly as /indicator does — it
    // intersects the two scopes and rejects an unknown source ID — so both
    // filters go upstream together.
    const path = topicId ? `/topic/${encodeURIComponent(topicId)}/indicator` : '/indicator';
    const scopeParams: Record<string, string | number | undefined> = { source: sourceId };

    const invalidScope: () => never = () => {
      throw notFound(
        'Invalid topic_id or source_id. Use worldbank_list_topics or worldbank_list_sources to browse valid IDs.',
        { reason: 'invalid_filter', topicId, sourceId },
      );
    };

    if (!query) {
      // No keyword: upstream pagination is authoritative, one request per page.
      const url = this.buildUrl(path, { ...scopeParams, page, per_page: perPage });
      ctx.log.debug('Listing indicators', { url });
      const data = await this.fetchLookup<RawIndicator>(url, ctx);
      if (isWbErrorEnvelope(data)) invalidScope();

      const [paging, items] = data as WbEnvelope<RawIndicator>;
      return {
        indicators: (items ?? []).map(normalizeIndicator),
        total: paging.total,
        page: paging.page,
        // Upstream counts an empty scope as 0 pages; every paged tool counts it as 1.
        pages: Math.max(1, paging.pages),
      };
    }

    // Keyword matching is entirely client-side, so every candidate in scope has
    // to be in hand before filtering — otherwise matches past the first upstream
    // page are unreachable through any tool input.
    const pool =
      topicId || sourceId
        ? (
            await this.fetchAllPages<RawIndicator>(path, scopeParams, ctx, invalidScope, !!topicId)
          ).map(normalizeIndicator)
        : await this.loadIndicatorCatalog(ctx);

    const matches = matchIndicators(dedupeIndicators(pool), query);
    const start = (page - 1) * perPage;
    return {
      indicators: matches.slice(start, start + perPage),
      total: matches.length,
      page,
      pages: Math.max(1, Math.ceil(matches.length / perPage)),
    };
  }

  /**
   * Fetch series-level metadata from `/v2/sources/{source}/series/{id}/metadata`
   * per call (never cached in `referenceCache`), bounded by a 5 s timeout inside
   * the call deadline. XML `id="160"` is unpublished metadata (no notice); any
   * transport, HTTP, timeout, or parse error degrades to catalog defaults with a
   * notice while caller cancellation rethrows untouched.
   */
  private async fetchSeriesMetadata(
    sourceId: string,
    indicatorId: string,
    includeMethodology: boolean,
    ctx: Context,
  ): Promise<SeriesMetadataResult> {
    const url = this.buildUrl(
      `/sources/${encodeURIComponent(sourceId)}/series/${encodeURIComponent(indicatorId)}/metadata`,
    );
    ctx.log.debug('Fetching series metadata', { sourceId, indicatorId, url });

    try {
      const body = await this.withOptionalTimeout(
        ctx,
        SERIES_METADATA_TIMEOUT_MS,
        'Series metadata lookup timed out.',
        (optCtx, timeoutMs) =>
          this.fetchJson<RawSeriesMetadata | WbErrorEnvelope>(url, optCtx, {
            signal: optCtx.signal,
            timeoutMs,
          }),
      );
      if (body === undefined) {
        return { ...EMPTY_SERIES_METADATA, notice: seriesMetadataNotice(includeMethodology) };
      }

      if (isWbErrorEnvelope(body)) {
        const envelope = (Array.isArray(body) ? body[0] : body) as WbErrorEnvelope;
        if (envelope.message.some((m) => m.id === '160')) return EMPTY_SERIES_METADATA;
        ctx.log.warning('Unexpected error envelope from series metadata endpoint', {
          sourceId,
          indicatorId,
          message: envelope.message,
        });
        return { ...EMPTY_SERIES_METADATA, notice: seriesMetadataNotice(includeMethodology) };
      }

      if (typeof body !== 'object' || body === null || !Array.isArray(body.source)) {
        ctx.log.warning('Unexpected shape from series metadata endpoint', {
          sourceId,
          indicatorId,
        });
        return { ...EMPTY_SERIES_METADATA, notice: seriesMetadataNotice(includeMethodology) };
      }

      const metatypes = body.source[0]?.concept?.[0]?.variable?.[0]?.metatype;
      if (metatypes !== undefined && !Array.isArray(metatypes)) {
        ctx.log.warning('Unexpected metatype shape from series metadata endpoint', {
          sourceId,
          indicatorId,
        });
        return { ...EMPTY_SERIES_METADATA, notice: seriesMetadataNotice(includeMethodology) };
      }

      const fields = new Map<string, string>();
      for (const entry of metatypes ?? []) {
        if (typeof entry.id === 'string' && typeof entry.value === 'string') {
          const trimmed = entry.value.trim();
          if (trimmed) fields.set(entry.id, trimmed);
        }
      }

      const readLong = (id: string): string | null => {
        if (!includeMethodology) return null;
        const raw = fields.get(id);
        if (!raw) return null;
        const cleaned = plainProse(raw).trim();
        return cleaned || null;
      };

      const unit = fields.get('Unitofmeasure');
      return {
        ...(unit !== undefined && { unit }),
        aggregationMethod: fields.get('Aggregationmethod') ?? null,
        periodicity: fields.get('Periodicity') ?? null,
        referencePeriod: fields.get('Referenceperiod') ?? null,
        license: fields.get('License_Type') ?? null,
        methodology: readLong('Statisticalconceptandmethodology'),
        limitations: readLong('Limitationsandexceptions'),
        otherNotes: readLong('Othernotes'),
      };
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      ctx.log.warning('Series metadata fetch failed; returning catalog record', {
        sourceId,
        indicatorId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ...EMPTY_SERIES_METADATA, notice: seriesMetadataNotice(includeMethodology) };
    }
  }

  async getIndicator(
    indicatorId: string,
    ctx: Context,
    opts?: { includeMethodology?: boolean },
  ): Promise<IndicatorDetail> {
    ctx = withCallDeadline(ctx);
    const url = this.buildUrl(`/indicator/${encodeURIComponent(indicatorId)}`);
    ctx.log.debug('Fetching indicator', { indicatorId, url });

    const data = await this.fetchLookup<RawIndicator>(url, ctx);

    if (isWbErrorEnvelope(data)) {
      throw notFound(
        `Indicator "${indicatorId}" not found. Use worldbank_search_indicators to find valid IDs.`,
        { reason: 'indicator_not_found', indicatorId },
      );
    }

    const [, items] = data as WbEnvelope<RawIndicator>;
    if (!items?.length) {
      throw notFound(
        `Indicator "${indicatorId}" not found. Use worldbank_search_indicators to find valid IDs.`,
        { reason: 'indicator_not_found', indicatorId },
      );
    }

    const ids = distinctIds(items);
    if (ids.length > 1) {
      throw validationError(
        `Indicator ID "${indicatorId}" selects more than one indicator (${sampleIds(ids)}). ` +
          'Pass a single indicator ID, or use worldbank_search_indicators to list indicators.',
        { reason: 'multiple_indicators', indicatorId, matchedIds: ids.slice(0, ID_SAMPLE_SIZE) },
      );
    }

    // An ID published under both a live and an archived source resolves to two
    // rows here, in upstream's arbitrary order. Same tie-break as the catalog
    // search, so both report the same source for the same ID.
    const base = items.map(normalizeIndicatorDetail).reduce(preferredRow);
    if (!base.sourceId) return base;

    const meta = await this.fetchSeriesMetadata(
      base.sourceId,
      base.id || indicatorId,
      opts?.includeMethodology ?? false,
      ctx,
    );
    return {
      ...base,
      unit: meta.unit ?? base.unit,
      aggregationMethod: meta.aggregationMethod,
      periodicity: meta.periodicity,
      referencePeriod: meta.referencePeriod,
      license: meta.license,
      methodology: meta.methodology,
      limitations: meta.limitations,
      otherNotes: meta.otherNotes,
      ...(meta.notice !== undefined && { metadataNotice: meta.notice }),
    };
  }

  /**
   * Fetch every catalog row for an indicator ID — empty when the catalog doesn't
   * list it (its invalid-value envelope, or an HTTP 404). Called only from the
   * data endpoint's error path: its envelope never names the rejected path
   * segment, and `/indicator/{id}` is unambiguous by construction. A lookup that
   * fails keeps its own classification, a retryable timeout or unavailability,
   * since it settles nothing about the indicator.
   */
  private async lookupCatalogRows(indicatorId: string, ctx: Context): Promise<Indicator[]> {
    const url = this.buildUrl(`/indicator/${encodeURIComponent(indicatorId)}`);
    ctx.log.debug('Looking up the catalog record behind a data rejection', { indicatorId, url });

    const data = await this.fetchLookup<RawIndicator>(url, ctx);
    if (isWbErrorEnvelope(data)) return [];

    const [, items] = data as WbEnvelope<RawIndicator>;
    return (items ?? []).map(normalizeIndicator);
  }

  /**
   * Resolve a list of >1 indicator IDs against the catalog to find a single
   * preferred common source (`WDI` > other live > archive > lower source ID).
   * Reuses a warm `indicator-catalog` cache when available; otherwise fetches
   * each ID with bounded concurrency. Fails pre-data-request if any ID is
   * unknown or if the IDs share no common source.
   */
  private async resolveMultiIndicatorSource(
    indicatorIds: readonly string[],
    ctx: Context,
  ): Promise<{
    sourceId: string;
    sourceName: string;
    indicators: Array<{ id: string; name: string }>;
  }> {
    const cachedCatalog = this.referenceCache.get('indicator-catalog');
    const rowsById = new Map<string, Indicator[]>();

    if (cachedCatalog && cachedCatalog.expiresAt > Date.now()) {
      const catalog = cachedCatalog.value as Indicator[];
      const wanted = new Set(indicatorIds.map((id) => id.toLowerCase()));
      const byLower = new Map<string, Indicator[]>();
      for (const row of catalog) {
        const key = row.id.toLowerCase();
        if (!wanted.has(key)) continue;
        const bucket = byLower.get(key);
        if (bucket) bucket.push(row);
        else byLower.set(key, [row]);
      }
      for (const id of indicatorIds) {
        rowsById.set(id, byLower.get(id.toLowerCase()) ?? []);
      }
    } else {
      const looked = await mapWithConcurrency(
        indicatorIds,
        MULTI_INDICATOR_LOOKUP_CONCURRENCY,
        (id) => this.lookupCatalogRows(id, ctx),
      );
      for (let i = 0; i < indicatorIds.length; i++) {
        rowsById.set(indicatorIds[i] as string, looked[i] ?? []);
      }
    }

    const unknownIndicatorIds = indicatorIds.filter((id) => (rowsById.get(id)?.length ?? 0) === 0);
    if (unknownIndicatorIds.length > 0) {
      const formatted = unknownIndicatorIds.map((id) => `"${id}"`).join(', ');
      throw notFound(
        `Indicator(s) ${formatted} not found. Use worldbank_search_indicators to find valid IDs.`,
        {
          reason: 'indicator_not_found',
          indicatorId: indicatorIds.join(';'),
          unknownIndicatorIds,
        },
      );
    }

    // Intersect available sources across all requested IDs.
    let commonSources: Map<string, string> | undefined;
    for (const id of indicatorIds) {
      const idSources = new Map<string, string>();
      for (const row of rowsById.get(id) ?? []) {
        if (row.sourceId) idSources.set(row.sourceId, row.sourceName);
      }
      if (commonSources === undefined) {
        commonSources = idSources;
      } else {
        for (const sid of [...commonSources.keys()]) {
          if (!idSources.has(sid)) commonSources.delete(sid);
        }
      }
    }

    const shared = [...(commonSources?.entries() ?? [])].map(([sourceId, sourceName]) => ({
      sourceId,
      sourceName,
    }));
    if (shared.length === 0) {
      const breakdown = indicatorIds.map((id) => {
        const rows = rowsById.get(id) ?? [];
        const uniqueSources = [
          ...new Map(rows.map((r) => [r.sourceId, r.sourceName || r.sourceId])).entries(),
        ];
        const formattedSources = uniqueSources
          .map(([sid, sname]) => `${sname} (source ${sid})`)
          .join(', ');
        return `${id}: ${formattedSources || 'no source'}`;
      });
      throw validationError(
        `Indicators share no common World Bank source and cannot be read in one call: ${breakdown.join('; ')}. Group indicators by source or query them in separate calls.`,
        {
          reason: 'multiple_sources',
          indicatorId: indicatorIds.join(';'),
          sourcesByIndicator: Object.fromEntries(
            indicatorIds.map((id) => [
              id,
              (rowsById.get(id) ?? []).map((r) => ({
                sourceId: r.sourceId,
                sourceName: r.sourceName,
              })),
            ]),
          ),
        },
      );
    }

    const chosen = shared.reduce(preferredCommonSource);
    const indicators = indicatorIds.map((id) => {
      const rows = rowsById.get(id) ?? [];
      const row = rows.find((r) => r.sourceId === chosen.sourceId) ?? rows[0];
      return { id: row?.id || id, name: row?.name ?? '' };
    });
    return { sourceId: chosen.sourceId, sourceName: chosen.sourceName, indicators };
  }

  /**
   * The error for an indicator neither data path can serve: the standard endpoint
   * rejected it with id 175, and no catalog source resolved to a source-scoped
   * layout the tool can address.
   */
  private indicatorNotQueryable(indicatorId: string, rows: Indicator[], detail: string): McpError {
    const sourceNames = [...new Set(rows.map((row) => row.sourceName).filter(Boolean))];
    const name = rows[0]?.name;
    const label = name ? `"${indicatorId}" (${name})` : `"${indicatorId}"`;
    const cause =
      sourceNames.length > 0
        ? ` is catalogued under ${new Intl.ListFormat('en', { type: 'conjunction' }).format(sourceNames)}, but neither the World Bank data endpoint nor the source-scoped data API can serve it`
        : ' is not served by the World Bank data endpoint for any country or date, and no catalog source could be resolved to query its source-scoped data API instead';

    return notFound(
      `Indicator ${label}${cause}. Detail: ${detail.replace(/\.$/, '')}. ` +
        'Use worldbank_search_indicators to find another indicator for the same measure.',
      {
        reason: 'indicator_not_queryable',
        indicatorId,
        detail,
        ...(sourceNames.length > 0 && { sourceNames }),
      },
    );
  }

  // ─── Source-scoped data API ──────────────────────────────────────────────

  /**
   * Fetch every page of a `/sources/...` request and return the items `pick`
   * selects from each. The id-160 envelope names no segment — callers validate the
   * segments first — so it reads as no items.
   */
  private async fetchSourcePages<TBody, TItem>(
    path: string,
    ctx: Context,
    pick: (body: TBody) => TItem[] | undefined,
  ): Promise<TItem[]> {
    const requestPage = (page: number) => {
      const url = this.buildUrl(path, { page, per_page: BULK_PAGE_SIZE });
      ctx.log.debug('Fetching source-scoped page', { url });
      return this.fetchWithRetry<(TBody & { pages?: number | string }) | WbErrorEnvelope>(
        url,
        ctx,
        { loadAttemptMs: BULK_TIMEOUT_MS },
      );
    };

    const first = await requestPage(1);
    if (isWbErrorEnvelope(first)) return [];
    const pages = Number(first.pages ?? 1);
    const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => requestPage(i + 2)));
    return [first, ...rest].flatMap((body) => (isWbErrorEnvelope(body) ? [] : (pick(body) ?? [])));
  }

  /** A source's concept layout, or `undefined` when the tool can't address its data. */
  private sourceLayout(sourceId: string, ctx: Context): Promise<SourceLayout | undefined> {
    return this.cachedReference(`source/${sourceId}/concepts`, ctx, async (shared) => {
      const url = this.buildUrl(`/sources/${encodeURIComponent(sourceId)}/concepts`);
      const listing = await this.fetchWithRetry<RawSourceListing | WbErrorEnvelope>(url, shared);
      return isWbErrorEnvelope(listing) ? undefined : layoutFromConcepts(sourceId, listing);
    });
  }

  /** Validate an explicitly selected source without substituting another dataset. */
  private async selectedSource(sourceId: string, ctx: Context): Promise<SourceLayout> {
    const body = await this.fetchLookup<RawSource>(
      this.buildUrl(`/source/${encodeURIComponent(sourceId)}`),
      ctx,
    );
    if (isWbErrorEnvelope(body) || !body[1]?.some((source) => source.id === sourceId)) {
      throw notFound(
        `Source "${sourceId}" not found. Use worldbank_list_sources to find valid IDs.`,
        { reason: 'source_not_found', sourceId },
      );
    }
    const layout = await this.sourceLayout(sourceId, ctx);
    if (!layout)
      throw validationError(
        `Source "${sourceId}" cannot be addressed by country, series, time and at most one extra dimension. Choose another source with worldbank_list_sources.`,
        { reason: 'source_not_queryable', sourceId },
      );
    return layout;
  }

  /** One of a source's value listings: `country`, `time`, or its extra dimension. */
  private sourceValues(sourceId: string, concept: string, ctx: Context): Promise<DimensionValue[]> {
    const path = `/sources/${encodeURIComponent(sourceId)}/${encodeURIComponent(concept.toLowerCase())}`;
    return this.cachedReference(`source/${sourceId}/${concept.toLowerCase()}`, ctx, (shared) =>
      this.fetchSourcePages<RawSourceListing, DimensionValue>(path, shared, valuesFromListing),
    );
  }

  /**
   * Choose the catalog source to query and the dimension value the caller named.
   * Candidates run live source first, the order `preferredRow` ranks them in. A
   * named value routes to the first candidate whose listing carries it as an id,
   * which is how an ID published under a live and an archived source reaches the
   * archive (`FPN 4.1` is listed only by FPN Datahub Archive). Only when no
   * candidate lists it as an id is it read as a label, against the listings the id
   * pass already loaded: the first candidate whose labels carry it decides, and a
   * label that candidate gives several values is refused before any data request.
   * With no value named, the first addressable candidate is used.
   */
  private async routeSource(
    indicatorId: string,
    rows: Indicator[],
    dimensionValue: string | undefined,
    detail: string,
    ctx: Context,
  ): Promise<{
    row: Indicator;
    layout: SourceLayout;
    values: DimensionValue[];
    requested?: DimensionValue;
  }> {
    // `/indicator/{id}` answers one row per catalog source.
    const preferred = rows.reduce(preferredRow);
    const candidates = [preferred, ...rows.filter((row) => row.sourceId !== preferred.sourceId)];

    const addressable: Array<{ row: Indicator; layout: SourceLayout; values: DimensionValue[] }> =
      [];
    for (const row of candidates) {
      const layout = await this.sourceLayout(row.sourceId, ctx);
      if (!layout) continue;
      const values = layout.dimension
        ? await this.sourceValues(row.sourceId, layout.dimension, ctx)
        : [];
      if (dimensionValue === undefined) return { row, layout, values };
      const requested = values.find((v) => v.id.toLowerCase() === dimensionValue.toLowerCase());
      if (requested) return { row, layout, values, requested };
      addressable.push({ row, layout, values });
    }

    // Falling out of the loop with no value named means no candidate was addressable.
    if (dimensionValue === undefined || addressable.length === 0)
      throw this.indicatorNotQueryable(indicatorId, rows, detail);

    /** Labels can carry commas (`005` "Germany, Fed. Rep. of"), so each is quoted. */
    const pairs = (values: readonly DimensionValue[]) =>
      values.map((v) => `${v.id} "${v.label}"`).join(', ');

    for (const candidate of addressable) {
      const matches = valuesWithLabel(candidate.values, dimensionValue);
      const [match] = matches;
      if (!match) continue;
      if (matches.length === 1) return { ...candidate, requested: match };
      const { layout } = candidate;
      const ids = matches.map((v) => v.id);
      throw validationError(
        `dimension_value "${dimensionValue}" is the label of more than one value "${indicatorId}" can be queried at — ${layout.sourceName} (source ${layout.sourceId}) ${layout.dimension}: ${pairs(matches)}.`,
        {
          reason: 'ambiguous_dimension_value',
          indicatorId,
          dimensionValue,
          sourceId: layout.sourceId,
          concept: layout.dimension,
          ids,
        },
        { literals: ids },
      );
    }

    const withDimension = addressable.filter((a) => a.layout.dimension);
    if (withDimension.length === 0) {
      throw validationError(
        `dimension_value "${dimensionValue}" does not apply: ${addressable[0]?.layout.sourceName} (source ${addressable[0]?.layout.sourceId}), which serves "${indicatorId}", has no dimension beyond country, series, and time.`,
        { reason: 'dimension_not_applicable', indicatorId, dimensionValue },
      );
    }

    const listings = withDimension.map(
      ({ layout, values }) =>
        `${layout.sourceName} (source ${layout.sourceId}) ${layout.dimension}: ${pairs(values)}`,
    );
    throw validationError(
      `dimension_value "${dimensionValue}" is not a value "${indicatorId}" can be queried at. Valid values — ${listings.join('; ')}.`,
      {
        reason: 'unknown_dimension_value',
        indicatorId,
        dimensionValue,
        validValues: withDimension.map(({ layout, values }) => ({
          sourceId: layout.sourceId,
          concept: layout.dimension,
          ids: values.map((v) => v.id),
          // Copies: `values` is the cached listing every later call validates against.
          values: values.map((v) => ({ ...v })),
        })),
      },
      { literals: withDimension.flatMap(({ values }) => values.map((v) => v.id)) },
    );
  }

  /**
   * Serve an indicator the standard endpoint rejected with id 175 from its catalog
   * source's source-scoped data API. Every path segment is validated before the
   * request — upstream silently drops an unknown member of a `;` list and answers
   * any other bad segment with an id-160 envelope that names none — so a response
   * with no rows is reported as an empty result. The full scope is read
   * and paginated locally: `mrv`, `mrnev`, and the default version are computed
   * from it, and upstream's row order changes with the shape of the request.
   * `frequency` narrows the source's own time tokens to that form before the request.
   */
  private async serveFromSource(
    opts: GetDataOptions,
    detail: string,
    ctx: Context,
    preResolvedCountries: readonly ResolvedCountryName[] = [],
  ): Promise<DataResult> {
    const { indicatorId, countries, dateRange, dimensionValue, frequency, page, perPage } = opts;
    const requestedIds = opts.indicatorIds?.length ? opts.indicatorIds : [indicatorId];
    const isMulti = requestedIds.length > 1;
    let catalogRows: Indicator[];
    let resolvedIndicators: Array<{ id: string; name: string }>;

    if (opts.sourceId !== undefined && isMulti) {
      const selectedLayout = await this.selectedSource(opts.sourceId, ctx);
      const sourceSeries = await this.sourceValues(opts.sourceId, 'series', ctx);
      const byLower = new Map(sourceSeries.map((entry) => [entry.id.toLowerCase(), entry]));
      const unknownIndicatorIds: string[] = [];
      resolvedIndicators = [];
      for (const id of requestedIds) {
        const entry = byLower.get(id.toLowerCase());
        if (entry) resolvedIndicators.push({ id: entry.id, name: entry.label });
        else unknownIndicatorIds.push(id);
      }
      if (unknownIndicatorIds.length > 0) {
        const formatted = unknownIndicatorIds.map((id) => `"${id}"`).join(', ');
        throw notFound(
          `Indicator(s) ${formatted} not listed in source ${opts.sourceId}. Use worldbank_search_indicators with source_id="${opts.sourceId}" to find valid IDs.`,
          {
            reason: 'indicator_not_found',
            indicatorId,
            unknownIndicatorIds,
            sourceId: opts.sourceId,
          },
        );
      }
      const [firstIndicator] = resolvedIndicators;
      catalogRows = firstIndicator
        ? [
            {
              id: firstIndicator.id,
              name: firstIndicator.name,
              sourceId: opts.sourceId,
              sourceName: selectedLayout.sourceName,
              sourceNote: '',
              topics: [],
            },
          ]
        : [];
    } else if (opts.sourceId !== undefined) {
      await this.selectedSource(opts.sourceId, ctx);
      const body = await this.readAllPages<RawIndicator>(
        `/source/${encodeURIComponent(opts.sourceId)}/indicator/${encodeURIComponent(indicatorId)}`,
        {},
        ctx,
        { idInPath: true },
      );
      catalogRows = isWbErrorEnvelope(body)
        ? []
        : body.items
            .filter(
              (item) =>
                item.id?.toLowerCase() === indicatorId.toLowerCase() &&
                item.source?.id === opts.sourceId,
            )
            .map(normalizeIndicator);
      const [firstRow] = catalogRows;
      if (!firstRow)
        throw notFound(
          `Indicator "${indicatorId}" is not listed in source ${opts.sourceId}. Use worldbank_search_indicators with source_id="${opts.sourceId}" to find valid IDs.`,
          { reason: 'indicator_not_found', indicatorId, sourceId: opts.sourceId },
        );
      resolvedIndicators = [{ id: firstRow.id, name: firstRow.name }];
    } else {
      catalogRows = await this.lookupCatalogRows(indicatorId, ctx);
      const [firstRow] = catalogRows;
      resolvedIndicators = firstRow ? [{ id: firstRow.id, name: firstRow.name }] : [];
    }
    if (catalogRows.length === 0)
      throw this.indicatorNotQueryable(indicatorId, catalogRows, detail);

    const { row, layout, values, requested } = await this.routeSource(
      indicatorId,
      catalogRows,
      dimensionValue,
      detail,
      ctx,
    );
    if (!isMulti) resolvedIndicators = [{ id: row.id, name: row.name }];
    const { sourceId } = layout;

    // ── Dimension value ──
    const concept = layout.dimension;
    let selection: DimensionSelection | 'resolve_version' | undefined;
    let pinned: DimensionValue | undefined;
    if (concept && requested) {
      selection = 'requested';
      pinned = requested;
    } else if (concept) {
      const choice = defaultSelection(concept, values);
      if (isMulti && choice.selection === 'resolve_version') {
        const recent = values.slice(-VERSION_SAMPLE_SIZE).reverse();
        const recentPairs = recent.map((v) => `${v.id} "${v.label}"`).join(', ');
        const recentIds = recent.map((v) => v.id);
        throw validationError(
          `dimension_value is required when querying multiple indicators from ${layout.sourceName} (source ${sourceId}), because each series can have a different newest ${concept} with data. Recent ${concept} values: ${recentPairs}.`,
          {
            reason: 'dimension_value_required',
            indicatorId,
            sourceId,
            concept,
            recentValues: recent.map((v) => ({ ...v })),
          },
          { literals: recentIds },
        );
      }
      selection = choice.selection;
      if ('value' in choice) pinned = choice.value;
    }

    const [index, sourceCountries, timeTokens] = await Promise.all([
      this.loadCountryIndex(ctx),
      this.sourceValues(sourceId, countryAxis(sourceId), ctx),
      this.sourceValues(sourceId, timeAxis(sourceId), ctx),
    ]);

    // ── Countries: source IDs retain their canonical spelling, including opaque geography IDs ──
    const codes = Array.isArray(countries) ? countries : splitCountryCodes(countries);
    const isAll = codes.length === 1 && codes[0]?.toLowerCase() === 'all';
    const listed = new Map(sourceCountries.map((c) => [c.id.toUpperCase(), c.id]));
    const resolvedCodes = new Map<string, string>();
    const resolvedNames: ResolvedCountryName[] = [...preResolvedCountries];
    const uncovered: string[] = [];
    const invalid: string[] = [];
    if (!isAll) {
      for (const code of codes) {
        const upper = code.toUpperCase();
        const directSourceId = listed.get(upper);
        if (directSourceId) {
          resolvedCodes.set(code, directSourceId);
          continue;
        }
        const indexedEntity = index.entities.get(upper);
        if (indexedEntity) {
          const canonical = listed.get(indexedEntity.id.toUpperCase());
          if (canonical) resolvedCodes.set(code, canonical);
          else uncovered.push(code);
          continue;
        }
        const matchedCode =
          index.nonAggregatesByCompact.get(compactCountryName(code))?.id ??
          lookupCountryAlias(code);
        if (matchedCode) {
          resolvedNames.push({ input: code, code: matchedCode });
          const canonical = listed.get(matchedCode.toUpperCase());
          if (canonical) resolvedCodes.set(matchedCode, canonical);
          else uncovered.push(matchedCode);
          continue;
        }
        invalid.push(code);
      }
    }
    const uniqueUncovered = dedupeCodesByEconomy(uncovered, index);
    if (invalid.length > 0) {
      const allCandidates = findCountryCandidates(invalid, index);
      const candidates =
        opts.sourceId !== undefined
          ? allCandidates.filter((c) => listed.has(c.id.toUpperCase()))
          : allCandidates;
      throw notFound(formatCountryNotFoundMessage(invalid.join(';'), candidates), {
        reason: 'country_not_found',
        countryCodes: invalid.join(';'),
        indicatorId,
        ...(candidates.length > 0 && { candidates }),
      });
    }
    const countryIds = [...new Set(resolvedCodes.values())];

    // ── Periods: explicit tokens, since the API has no range syntax ──
    const resolvedDate =
      dateRange && frequency ? resolveDateRangeFrequency(dateRange, frequency) : undefined;
    const effectiveDateRange = resolvedDate?.kind === 'finer' ? resolvedDate.dateRange : dateRange;
    const strictFrequency =
      Boolean(opts.strictFrequency) ||
      resolvedDate?.kind === 'finer' ||
      resolvedDate?.kind === 'same';
    const window = parseDateWindow(effectiveDateRange);
    const sourceForms = formsOf(timeTokens.map((token) => periodFromToken(token.id)));
    const enforceForm =
      frequency !== undefined &&
      (window === undefined || strictFrequency || sourceForms.length > 1);
    const periodTokens = timeTokens.filter((token) => {
      const period = periodFromToken(token.id);
      if (enforceForm && periodForm(period) !== frequency) return false;
      return !window || (monthSpan(period) !== undefined && isWithinWindow(period, window));
    });

    const countryCount = isAll ? sourceCountries.length : countryIds.length;
    const indicatorCount = resolvedIndicators.length;
    const valueCount = concept && !pinned ? Math.max(values.length, 1) : 1;
    const estimatedRows = countryCount * indicatorCount * periodTokens.length * valueCount;
    if (estimatedRows > SOURCE_SCOPE_ROW_LIMIT) {
      const subject = isMulti
        ? `${indicatorCount} indicators (${sampleIds(resolvedIndicators.map((i) => i.id))})`
        : `"${row.id}"`;
      throw validationError(
        `Querying ${subject} from ${layout.sourceName} for ${countryCount} countries` +
          `${indicatorCount > 1 ? ` × ${indicatorCount} indicators` : ''} × ${periodTokens.length} periods` +
          `${valueCount > 1 ? ` × ${valueCount} ${concept} values` : ''} would read ${estimatedRows.toLocaleString('en')} rows, ` +
          `over the ${SOURCE_SCOPE_ROW_LIMIT.toLocaleString('en')}-row limit for one source-scoped request.`,
        { reason: 'source_scope_too_large', indicatorId, sourceId, estimatedRows },
      );
    }

    // A scope that selects no country or no period has no rows to request.
    let rows: ScopedRow[] = [];
    let lastUpdated: string | undefined;
    const seriesSegment = resolvedIndicators.map((ind) => ind.id).join(';');
    if ((isAll || countryIds.length > 0) && periodTokens.length > 0) {
      let path = `/sources/${encodeURIComponent(sourceId)}/${encodeURIComponent(countryAxis(sourceId))}/${encodeURIComponent(isAll ? 'all' : countryIds.join(';'))}/series/${encodeURIComponent(seriesSegment)}`;
      if (periodTokens.length < timeTokens.length) {
        path += `/${timeAxis(sourceId)}/${encodeURIComponent(periodTokens.map((t) => t.id).join(';'))}`;
      }
      if (concept && pinned) {
        path += `/${encodeURIComponent(concept.toLowerCase())}/${encodeURIComponent(pinned.id)}`;
      }
      const raw = await this.fetchSourcePages<RawSourceData, RawSourceObservation>(
        path,
        ctx,
        (body) => {
          lastUpdated ||= body.lastupdated;
          return body.source?.data;
        },
      );
      rows = raw.flatMap((item) => readRow(item, layout) ?? []);
    }

    if (selection === 'resolve_version') {
      const newest = newestVersionWithData(rows, values);
      selection = newest ? 'newest_with_data' : 'newest';
      pinned = newest ?? values.at(-1);
      rows = rows.filter((r) => r.dimension?.id.toLowerCase() === pinned?.id.toLowerCase());
    }
    const latest = latestSelection(opts);
    const presentRows = rows;
    const presentIds = new Set(presentRows.map((r) => r.countryId.toUpperCase()));
    if (latest) {
      if (isMulti) {
        rows = selectLatestByGroup(
          rows,
          latest,
          frequency,
          SCOPED_ROW_READER,
          (r) => (r.indicatorId ?? '').toLowerCase(),
          resolvedIndicators.map((ind) => ind.id.toLowerCase()),
        ).rows;
      } else {
        const form = frequency ?? selectionForm(rows.map((r) => r.period));
        rows = selectLatest(rows, latest, form, SCOPED_ROW_READER).rows;
      }
    }
    let missingCountries: string[] | undefined;
    let missingLatestCodes: string[] | undefined;
    let missingByIndicator: MissingIndicatorCoverage[] | undefined;
    if (!isAll && resolvedCodes.size > 0) {
      const selectedIds = new Set(rows.map((r) => r.countryId.toUpperCase()));
      const noRow: string[] = [];
      const nullOnly: string[] = [];
      const wholeMissing = new Set<string>();
      for (const [callerCode, canonical] of resolvedCodes) {
        const key = canonical.toUpperCase();
        if (selectedIds.has(key) || wholeMissing.has(key)) continue;
        wholeMissing.add(key);
        if (latest?.mode === 'mrnev' && presentIds.has(key)) nullOnly.push(callerCode);
        else noRow.push(callerCode);
      }
      if (noRow.length > 0) missingCountries = noRow;
      if (nullOnly.length > 0) missingLatestCodes = nullOnly;

      if (isMulti) {
        const byIndRows = Map.groupBy(rows, (r) => (r.indicatorId ?? '').toLowerCase());
        const byIndPresent = Map.groupBy(presentRows, (r) => (r.indicatorId ?? '').toLowerCase());
        const perInd: MissingIndicatorCoverage[] = [];
        for (const ind of resolvedIndicators) {
          const indKey = ind.id.toLowerCase();
          const indSelectedIds = new Set(
            (byIndRows.get(indKey) ?? []).map((r) => r.countryId.toUpperCase()),
          );
          const indPresentIds = new Set(
            (byIndPresent.get(indKey) ?? []).map((r) => r.countryId.toUpperCase()),
          );
          const indNoRow: string[] = [];
          const indNullOnly: string[] = [];
          const seenInd = new Set<string>();
          for (const [callerCode, canonical] of resolvedCodes) {
            const key = canonical.toUpperCase();
            if (wholeMissing.has(key) || indSelectedIds.has(key) || seenInd.has(key)) continue;
            seenInd.add(key);
            if (latest?.mode === 'mrnev' && indPresentIds.has(key)) indNullOnly.push(callerCode);
            else indNoRow.push(callerCode);
          }
          if (indNoRow.length > 0 || indNullOnly.length > 0) {
            perInd.push({
              indicatorId: ind.id,
              ...(indNoRow.length > 0 && { missingCountries: indNoRow }),
              ...(indNullOnly.length > 0 && { missingLatestCodes: indNullOnly }),
            });
          }
        }
        if (perInd.length > 0) missingByIndicator = perInd;
      }
    } else if (isAll && isMulti && rows.length > 0) {
      const presentIndKeys = new Set(rows.map((r) => (r.indicatorId ?? '').toLowerCase()));
      const emptyInds = resolvedIndicators
        .filter((ind) => !presentIndKeys.has(ind.id.toLowerCase()))
        .map((ind): MissingIndicatorCoverage => ({ indicatorId: ind.id }));
      if (emptyInds.length > 0) missingByIndicator = emptyInds;
    }

    rows = sortRows(rows, values, isMulti ? resolvedIndicators.map((ind) => ind.id) : []);

    const start = (page - 1) * perPage;
    const data = rows.slice(start, start + perPage).map((r): DataPoint => {
      const entity = index.entities.get(r.countryId.toUpperCase());
      const countryCode = entity?.iso2 || r.countryId;
      const countryIso3 = opts.sourceId !== undefined && !entity ? '' : r.countryId;
      return {
        ...(isMulti && r.indicatorId && { indicatorId: r.indicatorId }),
        countryCode,
        countryIso3,
        countryName: r.countryName,
        date: r.period,
        value: r.value,
        obsStatus: '',
        isAggregate: isAggregateEntity(countryCode, countryIso3, index),
        ...(r.dimension && { dimension: r.dimension }),
      };
    });

    const archivedClause = isArchivedSource(layout.sourceName)
      ? ', and may be archived or superseded figures'
      : '';
    const obsStatusClause =
      opts.sourceId !== undefined
        ? 'The source-scoped API publishes no observation status (obsStatus is always empty, so forecasts are unmarked); omit source_id to read obsStatus (e.g. "F") where the standard endpoint serves this source.'
        : 'The source-scoped API publishes no observation status (obsStatus is always empty, so forecasts are unmarked).';
    const provenancePrefix =
      opts.sourceId !== undefined
        ? `These values come from the explicitly selected source's own dataset through the source-scoped data API${archivedClause}.`
        : `Not from the standard World Bank data endpoint, which does not serve "${row.id}": these values come from this source's own dataset through the source-scoped data API${archivedClause}.`;

    const primaryIndicator = resolvedIndicators[0] ?? { id: row.id, name: row.name };

    return {
      data,
      indicator: primaryIndicator,
      indicators: resolvedIndicators,
      total: rows.length,
      page,
      pages: Math.max(1, Math.ceil(rows.length / perPage)),
      perPage,
      nullCount: data.filter((d) => d.value === null).length,
      dateFilterDropped: false,
      sourceId,
      sourceScoped: {
        sourceId,
        sourceName: layout.sourceName,
        dimension:
          concept && selection
            ? { concept, selection, id: pinned?.id ?? null, label: pinned?.label ?? null }
            : null,
        note: `${provenancePrefix} ${obsStatusClause}`,
      },
      uncoveredCountries: uniqueUncovered,
      ...(missingCountries?.length && { missingCountries }),
      ...(missingLatestCodes?.length && { missingLatestCodes }),
      ...(missingByIndicator?.length && { missingByIndicator }),
      ...(lastUpdated && { lastUpdated }),
      periodForms: sourceForms,
      allNull: rows.length > 0 && rows.every((r) => r.value === null),
      ...(resolvedNames.length > 0 && { resolvedCountries: resolvedNames }),
    };
  }

  // ─── Countries ───────────────────────────────────────────────────────────

  private classificationNames(
    field: 'region' | 'incomeLevel',
    ctx: Context,
  ): Promise<[string, string][]> {
    return this.cachedReference<[string, string][]>(field, ctx, async (shared) => {
      const unavailable = (): never => {
        throw serviceUnavailable(`Could not read the World Bank ${field} catalog. Retry shortly.`, {
          reason: 'upstream_unavailable',
          retryable: true,
        });
      };
      const entries: [string, string][] = [];
      let pages = 1;
      for (let page = 1; page <= pages; page++) {
        const url = this.buildUrl(`/${field}`, page === 1 ? {} : { page });
        const result = await this.fetchWithRetry<
          | WbEnvelope<{ code?: string; name?: string; id?: string; value?: string }>
          | WbErrorEnvelope
        >(url, shared);
        if (isWbErrorEnvelope(result)) return unavailable();
        const [paging, items] = result;
        if (!items?.length) return unavailable();
        if (page === 1) pages = standardPageCount(paging, items.length);
        for (const item of items) {
          const [label, code] = field === 'region' ? [item.name, item.code] : [item.value, item.id];
          if (!label || !code) return unavailable();
          entries.push([label, code]);
        }
      }
      return entries;
    });
  }

  /**
   * One page of the country listing, at most {@link MAX_COUNTRIES_PER_PAGE}
   * entries, with pages counted at the size served on either path. `filter`
   * narrows either listing after its other filters and before the page is cut,
   * so `total` and `pages` count matches.
   */
  async listCountries(
    opts: {
      sourceId?: string;
      fiscalYear?: number;
      region?: string;
      incomeLevel?: string;
      /** A `/v2/lendingType` id: `IBD`, `IDB`, `IDX`, or `LNX`. */
      lendingType?: string;
      includeAggregates: boolean;
      /** Words every entry's id and name must contain, matched by {@link matchingCountryEntries}. */
      filter?: string;
      page: number;
      perPage: number;
    },
    ctx: Context,
  ): Promise<{
    countries: Array<
      | Country
      | ReturnType<typeof historicalCountries>[number]
      | { id: string; name: string; sourceId: string }
    >;
    region?: string;
    incomeLevel?: string;
    total: number;
    page: number;
    pages: number;
    /** Page size actually served: the requested size, reduced to the page cap when larger. */
    perPage: number;
  }> {
    ctx = withCallDeadline(ctx);
    const { fiscalYear, lendingType, includeAggregates, filter, page } = opts;
    const perPage = Math.min(opts.perPage, MAX_COUNTRIES_PER_PAGE);
    if (opts.sourceId !== undefined) {
      if (
        opts.region ||
        opts.incomeLevel ||
        lendingType ||
        includeAggregates ||
        fiscalYear !== undefined
      )
        throw validationError(
          'Source entity listings do not establish global classifications. Remove region, income_level, lending_type, fiscal_year and include_aggregates=true when source_id is set.',
          { reason: 'unsupported_source_filter', sourceId: opts.sourceId },
        );
      await this.selectedSource(opts.sourceId, ctx);
      const sourceId = opts.sourceId;
      const listed = await this.sourceValues(sourceId, countryAxis(sourceId), ctx);
      const entities =
        filter === undefined
          ? listed
          : matchingCountryEntries(listed, filter, (entity) => ({
              id: entity.id,
              name: entity.label,
            }));
      const start = (page - 1) * perPage;
      return {
        countries: entities
          .slice(start, start + perPage)
          .map((entity) => ({ id: entity.id, name: entity.label, sourceId })),
        total: entities.length,
        page,
        pages: Math.max(1, Math.ceil(entities.length / perPage)),
        perPage,
      };
    }

    const [region, incomeLevel] = await Promise.all([
      classificationFilter('region', opts.region, () => this.classificationNames('region', ctx)),
      classificationFilter('incomeLevel', opts.incomeLevel, () =>
        this.classificationNames('incomeLevel', ctx),
      ),
    ]);
    const filters = { ...(region && { region }), ...(incomeLevel && { incomeLevel }) };
    if (fiscalYear !== undefined) validateHistoricalIncome(incomeLevel);
    const filterParams = fiscalYear === undefined ? { ...filters, lendingType } : { region };
    const invalidFilter = () =>
      rejectedClassification(
        fiscalYear === undefined ? filters : region ? { region } : {},
        async (field, value) => {
          const url = this.buildUrl('/country', { [field]: value });
          return isWbErrorEnvelope(await this.fetchWithRetry(url, ctx));
        },
      );

    /**
     * The WB API has no server-side aggregate filter, so excluding aggregates
     * means fetching every entity in scope before dropping them and paginating
     * the remainder — otherwise entities past the first upstream page are
     * unreachable and total/pages under-report. `lendingType` takes the same
     * path whatever `includeAggregates` says: upstream answers `IBD`, `IDB`, and
     * `IDX` with every entry twice and counts both copies in `paging.total`
     * (118 rows for 59 `IDX` countries), so only a deduplicated local page is
     * right. No aggregate carries a lending type, so none survive that filter.
     * `filter` matches locally — `/country` ignores `searchterm` — so it takes
     * this path too.
     */
    if (!includeAggregates || lendingType || filter !== undefined || fiscalYear !== undefined) {
      const [read, years] = await Promise.all([
        this.readAllPages<RawCountry>('/country', filterParams, ctx),
        fiscalYear === undefined ? undefined : classifications(ctx),
      ]);
      if (isWbErrorEnvelope(read)) return invalidFilter();
      const unique = new Map(read.items.map((country) => [country.id ?? '', country]));
      const current = [...unique.values()]
        .map(normalizeCountry)
        .filter((c) => includeAggregates || !c.isAggregate);
      const kept =
        years && fiscalYear !== undefined
          ? historicalCountries(years, fiscalYear, current, {
              ...filters,
              ...(lendingType && { lendingType }),
            })
          : current;
      const countries =
        filter === undefined
          ? kept
          : matchingCountryEntries<(typeof kept)[number]>(kept, filter, (country) => ({
              id: country.id,
              name: country.name,
            }));
      const start = (page - 1) * perPage;
      return {
        ...filters,
        countries: countries.slice(start, start + perPage),
        total: countries.length,
        page,
        pages: Math.max(1, Math.ceil(countries.length / perPage)),
        perPage,
      };
    }

    const url = this.buildUrl('/country', { ...filterParams, page, per_page: perPage });
    ctx.log.debug('Listing countries', { url });

    const data = await this.fetchWithRetry<WbEnvelope<RawCountry> | WbErrorEnvelope>(url, ctx);
    if (isWbErrorEnvelope(data)) return invalidFilter();

    const [paging, items] = data as WbEnvelope<RawCountry>;
    return {
      ...filters,
      countries: (items ?? []).map(normalizeCountry),
      total: paging.total,
      page: paging.page,
      pages: paging.pages,
      perPage,
    };
  }

  async getCountry(countryCode: string, ctx: Context): Promise<Country> {
    ctx = withCallDeadline(ctx);
    const url = this.buildUrl(`/country/${encodeURIComponent(countryCode)}`);
    ctx.log.debug('Fetching country', { countryCode, url });

    const data = await this.fetchWithRetry<WbEnvelope<RawCountry> | WbErrorEnvelope>(url, ctx);

    if (isWbErrorEnvelope(data)) {
      throw notFound(
        `Country code "${countryCode}" not found. Use worldbank_list_countries to browse valid codes.`,
        { reason: 'country_not_found', countryCode },
      );
    }

    const [, items] = data as WbEnvelope<RawCountry>;
    if (!items?.length) {
      throw notFound(
        `Country code "${countryCode}" not found. Use worldbank_list_countries to browse valid codes.`,
        { reason: 'country_not_found', countryCode },
      );
    }

    const ids = distinctIds(items);
    if (ids.length > 1) {
      throw validationError(
        `Country code "${countryCode}" selects more than one country (${sampleIds(ids)}). ` +
          'Pass a single ISO2, ISO3, or aggregate code, or use worldbank_list_countries to list countries.',
        { reason: 'multiple_countries', countryCode, matchedIds: ids.slice(0, ID_SAMPLE_SIZE) },
      );
    }

    return normalizeCountry(items[0] as RawCountry);
  }

  /**
   * Load and cache an index of every entity in the country listing. The data
   * endpoint's rows carry no `region`/`incomeLevel` field, so an observation can
   * only be classified by looking its code up here — the same `region.id === "NA"`
   * rule {@link normalizeCountry} applies, which keeps the data tool in agreement
   * with the country tools by construction.
   *
   * Both identifiers go in `aggregateCodes`: a data row names an aggregate by ISO2
   * in `country.id` (`ZH`) and by its aggregate code in `countryiso3code` (`AFE`).
   * `entities` maps either identifier, uppercased, to both — the source-scoped
   * API and PIP take only the three-character code, where callers may pass ISO2.
   */
  private loadCountryIndex(ctx: Context): Promise<CountryIndex> {
    return this.cachedReference('country-index', ctx, async (shared) => {
      const raw = await this.fetchAllPages<RawCountry>('/country', {}, shared, () => {
        throw serviceUnavailable(
          'World Bank returned an error response for the country listing used to classify aggregates.',
        );
      });
      const index = buildCountryIndex(raw);
      shared.log.debug('Country index loaded', { aggregates: index.aggregateCodes.size });
      return index;
    });
  }

  /**
   * Look a country or aggregate up by either identifier, case-insensitively, and
   * return both — the three-character ID and the ISO2 code — with whether it is
   * an aggregate, or `undefined` when the country listing carries no entity
   * under that code. Served from the cached country index.
   */
  async lookupCountry(code: string, ctx: Context): Promise<CountryEntity | undefined> {
    const { entities } = await this.loadCountryIndex(withCallDeadline(ctx));
    return entities.get(code.trim().toUpperCase());
  }

  // ─── Data ─────────────────────────────────────────────────────────────────

  /**
   * Place a rejection of the country segment on the requested codes the country
   * index lacks — upstream's envelope never names the codes at fault. Read only
   * once upstream has rejected the request, so the index never gates a call
   * upstream would accept. It places the blame and never decides it: when it
   * knows every code, or fails to load, every requested code is named.
   */
  private async blamedCountryCodes(
    codes: string[],
    ctx: Context,
  ): Promise<{ countryCodes: string; candidates: CountryCandidate[] }> {
    try {
      const index = await this.loadCountryIndex(ctx);
      const unknown = codes.filter((code) => !index.entities.has(code.toUpperCase()));
      const blamed = unknown.length > 0 ? unknown : codes;
      const candidates = unknown.length > 0 ? findCountryCandidates(unknown, index) : [];
      return { countryCodes: blamed.join(';'), candidates };
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      ctx.log.warning('Country index unavailable; naming every requested country code', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { countryCodes: codes.join(';'), candidates: [] };
    }
  }

  /**
   * Resolve caller-supplied country names or aliases on the standard data path
   * before sending the upstream request. Pure code lists hitting no alias return
   * immediately without loading `/v2/country` so the zero-extra-fetch fast path
   * holds; non-code tokens and static aliases resolve against non-aggregate
   * entries (exact compact name or static alias), and unresolved names fail
   * `country_not_found` with words-in-name candidates when any exist.
   */
  async resolveStandardCountryTokens(
    codes: readonly string[],
    indicatorId: string | undefined,
    ctx: Context,
  ): Promise<{
    effectiveCodes: string[];
    resolvedCountries: ResolvedCountryName[];
    countryIndex?: CountryIndex;
  }> {
    const isNameCandidate = (token: string) =>
      !isAllSelector(token) &&
      !/[/%?]/.test(token) &&
      (!COUNTRY_CODE.test(token) || lookupCountryAlias(token) !== undefined);
    const needsResolution = codes.some(isNameCandidate);
    if (!needsResolution) return { effectiveCodes: [...codes], resolvedCountries: [] };

    const needsIndex = codes.some(
      (token) =>
        isNameCandidate(token) &&
        !COUNTRY_CODE.test(token) &&
        lookupCountryAlias(token) === undefined,
    );
    const index = needsIndex ? await this.loadCountryIndex(ctx) : undefined;

    const effectiveCodes: string[] = [];
    const resolvedCountries: ResolvedCountryName[] = [];
    const unresolvedNames: string[] = [];

    for (const token of codes) {
      if (isAllSelector(token) || /[/%?]/.test(token)) {
        effectiveCodes.push(token);
        continue;
      }
      if (COUNTRY_CODE.test(token)) {
        const alias = lookupCountryAlias(token);
        if (alias !== undefined) {
          effectiveCodes.push(alias);
          resolvedCountries.push({ input: token, code: alias });
        } else {
          effectiveCodes.push(token);
        }
        continue;
      }
      const exactCode = index?.entities.get(token.toUpperCase());
      if (exactCode) {
        effectiveCodes.push(exactCode.id);
        continue;
      }
      const compactMatch = index?.nonAggregatesByCompact.get(compactCountryName(token));
      if (compactMatch) {
        effectiveCodes.push(compactMatch.id);
        resolvedCountries.push({ input: token, code: compactMatch.id });
        continue;
      }
      const alias = lookupCountryAlias(token);
      if (alias !== undefined) {
        effectiveCodes.push(alias);
        resolvedCountries.push({ input: token, code: alias });
        continue;
      }
      unresolvedNames.push(token);
    }

    if (unresolvedNames.length > 0) {
      const candidates = index ? findCountryCandidates(unresolvedNames, index) : [];
      throw notFound(formatCountryNotFoundMessage(unresolvedNames.join(';'), candidates), {
        reason: 'country_not_found',
        countryCodes: unresolvedNames.join(';'),
        ...(indicatorId !== undefined && { indicatorId }),
        ...(candidates.length > 0 && { candidates }),
      });
    }

    return { effectiveCodes, resolvedCountries, ...(index && { countryIndex: index }) };
  }

  /**
   * The standard endpoint's path for a data request.
   *
   * The API's edge firewall answers HTTP 403 to any country segment carrying
   * `;LS` — Lesotho after another code — which reads as a shell command. `LS`
   * is the only one of the 295 codes the listing carries that it blocks, and
   * `LSO` names the same economy, so the path sends that. Rows still name
   * Lesotho `LS` / `LSO`.
   */
  private dataPath(codes: readonly string[], indicatorId: string): string {
    const pathCodes = codes.map((code) => (code.toUpperCase() === 'LS' ? 'LSO' : code)).join(';');
    return `/country/${encodeURIComponent(pathCodes)}/indicator/${encodeURIComponent(indicatorId)}`;
  }

  /**
   * Every page of one data request over `date`, at `perPage` rows a page. Each
   * request is bounded by the call deadline alone, with no shorter per-attempt cut:
   * the API computes a never-requested read once (seconds to over a minute) and
   * caches it whether or not anyone waits, so an attempt held open collects that
   * computation the moment it completes, where an attempt abandoned early leaves
   * the next one to start over or catch the cache. Pages are fetched sequentially
   * and each is reduced to observations before the next request; repeated
   * indicator, unit, and decimal fields do not accumulate with the scope.
   */
  private async readSeries(
    path: string,
    date: string,
    perPage: number,
    ctx: Context,
    sourceId?: string,
    fetchOpts?: FetchOptions,
  ): Promise<SeriesRead | WbErrorEnvelope> {
    const items: Observation[] = [];
    const countries: IdValuePool<NonNullable<RawDataPoint['country']>> = new Map();
    const indicators: IdValuePool<NonNullable<RawDataPoint['indicator']>> = new Map();
    let paging: WbPage | undefined;
    let indicator: RawDataPoint['indicator'];
    let page = 1;
    let pages: number | undefined;
    while (true) {
      const next = await this.readSeriesPage(
        path,
        date,
        page,
        perPage,
        ctx,
        countries,
        sourceId,
        indicators,
        fetchOpts,
      );
      if (isWbErrorEnvelope(next)) return next;
      paging ??= next.paging;
      pages ??= standardPageCount(paging, next.items.length);
      if (items.length === 0) indicator = next.indicator;
      for (const row of next.items) items.push(row);
      if (page >= pages) return { paging, items, indicator };
      page++;
    }
  }

  /** Upstream page `page` of one data request over `date`, at `perPage` rows a page. */
  private async readSeriesPage(
    path: string,
    date: string,
    page: number,
    perPage: number,
    ctx: Context,
    countries?: IdValuePool<NonNullable<RawDataPoint['country']>>,
    sourceId?: string,
    indicators?: IdValuePool<NonNullable<RawDataPoint['indicator']>>,
    fetchOpts?: FetchOptions,
  ): Promise<SeriesRead | WbErrorEnvelope> {
    const url = this.buildUrl(path, {
      date,
      page,
      per_page: perPage,
      ...(sourceId !== undefined && { source: sourceId }),
    });
    ctx.log.debug('Fetching upstream page', { url });
    const body = await this.fetchLookup<RawDataPoint>(url, ctx, fetchOpts);
    if (isWbErrorEnvelope(body)) return body;
    if (!Array.isArray(body) || body.length !== 2 || !isPlainRecord(body[0])) {
      throw invalidObservationPage();
    }
    const [paging, items] = body;
    const total = observationCount(paging.total);
    const pages = observationCount(paging.pages);
    if (
      (items !== null && !Array.isArray(items)) ||
      (paging.lastupdated != null && typeof paging.lastupdated !== 'string') ||
      (total > 0 && (pages === 0 || (page <= pages && !items?.length))) ||
      (items?.length ?? 0) > total
    ) {
      throw invalidObservationPage();
    }
    const indicator = items?.[0]?.indicator;
    const observations = items ?? [];
    for (const raw of observations) {
      if (
        !isPlainRecord(raw) ||
        typeof raw.date !== 'string' ||
        !raw.date.trim() ||
        (raw.value != null && !Number.isFinite(raw.value)) ||
        (raw.countryiso3code != null && typeof raw.countryiso3code !== 'string') ||
        (raw.obs_status != null && typeof raw.obs_status !== 'string') ||
        !validObservationLabel(raw.country) ||
        !validObservationLabel(raw.indicator)
      ) {
        throw invalidObservationPage();
      }
      if (raw.country && countries) raw.country = internIdValue(raw.country, countries);
      if (raw.indicator && indicators) raw.indicator = internIdValue(raw.indicator, indicators);
      // Parsed rows belong to this read; compact them without allocating replacement rows.
      delete raw.unit;
      delete raw.decimal;
    }
    return { paging, items: observations, indicator };
  }

  /** Run an optional lookup within a bounded sub-timeout inside the call deadline. */
  private async withOptionalTimeout<T>(
    ctx: Context,
    capMs: number,
    timeoutMessage: string,
    fn: (optCtx: Context, timeoutMs: number) => Promise<T>,
  ): Promise<T | undefined> {
    if (ctx.signal.aborted) {
      throw ctx.signal.reason ?? new DOMException('Request aborted', 'AbortError');
    }
    const remaining = callDeadlineRemainingMs(ctx);
    const timeoutMs = remaining !== undefined ? Math.min(capMs, remaining) : capMs;
    if (timeoutMs <= 1) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(timeout(timeoutMessage)), timeoutMs);
    const optCtx: Context = { ...ctx, signal: AbortSignal.any([ctx.signal, controller.signal]) };
    try {
      const result = await fn(optCtx, timeoutMs);
      if (ctx.signal.aborted) {
        throw ctx.signal.reason ?? new DOMException('Request aborted', 'AbortError');
      }
      return result;
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      if (controller.signal.aborted) {
        throw controller.signal.reason ?? timeout(timeoutMessage);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Optional cached reference lookup bounded by {@link OPTIONAL_COVERAGE_TIMEOUT_MS}:
   * serves a warm cache hit directly, joins an in-flight shared load within the
   * sub-timeout, or runs a single-attempt `load` on a cold miss and stores the
   * result when `shouldCache` approves.
   */
  private fetchOptionalReference<T>(
    key: string,
    ctx: Context,
    load: (optCtx: Context, attempt: CallAttempt) => Promise<T | undefined>,
    shouldCache: (value: T) => boolean,
  ): Promise<T | undefined> {
    const cached = this.referenceCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return Promise.resolve(cached.value as T);
    }

    const inFlight = this.referenceInFlight.get(key) as Promise<T> | undefined;
    return this.withOptionalTimeout(
      ctx,
      OPTIONAL_COVERAGE_TIMEOUT_MS,
      'Optional coverage lookup timed out.',
      async (optCtx, timeoutMs) => {
        if (inFlight) return awaitSharedLoad(inFlight, optCtx, 'indicators');
        const value = await load(optCtx, { signal: optCtx.signal, timeoutMs });
        if (value !== undefined && shouldCache(value) && this.catalogCacheTtlMs > 0) {
          this.referenceCache.set(key, {
            value,
            expiresAt: Date.now() + this.catalogCacheTtlMs,
          });
        }
        return value;
      },
    );
  }

  /**
   * Optional cached lookup of `/v2/country` used only for post-data coverage
   * checks and ISO2/ISO3 missing-economy deduplication. Reuses the
   * `country-index` cache entry when warm or in flight; on a cold miss it makes
   * a single bounded attempt per page (no multi-second retry backoff) so an
   * unavailable listing degrades quickly without stalling the response or
   * spending the call deadline.
   */
  private fetchOptionalCountryIndex(ctx: Context): Promise<CountryIndex | undefined> {
    return this.fetchOptionalReference(
      'country-index',
      ctx,
      async (optCtx, attempt) => {
        const firstUrl = this.buildUrl('/country', { page: 1, per_page: BULK_PAGE_SIZE });
        const first = await this.fetchJson<unknown>(firstUrl, optCtx, attempt);
        if (isWbErrorEnvelope(first) || !isValidCountryPage(first)) return;
        const [paging, items] = first;
        const pages = standardPageCount(paging, items?.length ?? 0);
        const rest =
          pages > 1
            ? await Promise.all(
                Array.from({ length: pages - 1 }, (_, i) =>
                  this.fetchJson<unknown>(
                    this.buildUrl('/country', { page: i + 2, per_page: BULK_PAGE_SIZE }),
                    optCtx,
                    attempt,
                  ),
                ),
              )
            : [];
        if (rest.some((page) => isWbErrorEnvelope(page) || !isValidCountryPage(page))) return;
        const raw = [
          items ?? [],
          ...rest.map((page) => (page as [WbPage, RawCountry[] | null | undefined])[1] ?? []),
        ]
          .flat()
          .filter((item): item is RawCountry => isPlainRecord(item));
        const index = buildCountryIndex(raw);
        if (index.entities.size === 0) return;
        optCtx.log.debug('Country index loaded (optional)', {
          aggregates: index.aggregateCodes.size,
        });
        return index;
      },
      (index) => index.entities.size > 0,
    );
  }

  /**
   * Optional cached lookup of `/v2/sources/{sourceId}/country` used only for
   * post-data missing-economy disclosure and empty-code entity name matching.
   * Reuses the `source/{sourceId}/country` reference cache entry when warm or
   * in flight; on a cold miss it makes a single bounded attempt per page (no
   * multi-second retry backoff) so an unavailable listing degrades quickly
   * without blocking the response or spending the call deadline.
   */
  private fetchOptionalSourceCountries(
    sourceId: string,
    ctx: Context,
  ): Promise<DimensionValue[] | undefined> {
    const axis = countryAxis(sourceId);
    return this.fetchOptionalReference(
      `source/${sourceId}/${axis}`,
      ctx,
      async (optCtx, attempt) => {
        const path = `/sources/${encodeURIComponent(sourceId)}/${encodeURIComponent(axis)}`;
        const firstUrl = this.buildUrl(path, { page: 1, per_page: BULK_PAGE_SIZE });
        const first = await this.fetchJson<unknown>(firstUrl, optCtx, attempt);
        if (!isPlainRecord(first) || isWbErrorEnvelope(first) || !Array.isArray(first.source)) {
          return;
        }
        const rawPages = first.pages;
        const pages =
          rawPages === undefined || rawPages === null
            ? 1
            : typeof rawPages === 'number' ||
                (typeof rawPages === 'string' && rawPages.trim() !== '')
              ? Number(rawPages)
              : NaN;
        if (!Number.isSafeInteger(pages) || pages <= 0) return;
        const rest =
          pages > 1
            ? await Promise.all(
                Array.from({ length: pages - 1 }, (_, i) =>
                  this.fetchJson<unknown>(
                    this.buildUrl(path, { page: i + 2, per_page: BULK_PAGE_SIZE }),
                    optCtx,
                    attempt,
                  ),
                ),
              )
            : [];
        if (
          rest.some(
            (body) =>
              !isPlainRecord(body) || isWbErrorEnvelope(body) || !Array.isArray(body.source),
          )
        ) {
          return;
        }
        const values = [first, ...rest].flatMap((body) =>
          valuesFromListing(body as RawSourceListing),
        );
        if (values.length === 0) return;
        return values;
      },
      (values) => values.length > 0,
    );
  }

  /**
   * Check requested codes against cached `/v2/sources/{sourceId}/country` on a
   * multi-page or past-end no-date read without issuing an extra data read.
   * Unavailable listings degrade cleanly by omitting the notice; caller
   * cancellation always rethrows.
   */
  private async missingCodesFromSource(
    codes: readonly string[],
    sourceId: string | undefined,
    index: CountryIndex | undefined,
    ctx: Context,
  ): Promise<Pick<DataResult, 'missingCountries'>> {
    if (!sourceId || (codes.length === 1 && isAllSelector(codes[0] ?? ''))) return {};
    const uniqueCodes = dedupeCodes(codes);
    try {
      const sourceCountries = await this.fetchOptionalSourceCountries(sourceId, ctx);
      if (!sourceCountries || sourceCountries.length === 0) return {};
      const listed = new Set(sourceCountries.map((c) => c.id.toUpperCase()));
      const directMisses = uniqueCodes.filter((code) => !listed.has(code.toUpperCase()));
      if (directMisses.length === 0) return {};
      const resolvedIndex = index ?? (await this.fetchOptionalCountryIndex(ctx));
      if (!resolvedIndex) return {};
      const missing = dedupeCodesByEconomy(
        directMisses.filter((code) => {
          const entity = resolvedIndex.entities.get(code.toUpperCase());
          return !entity || !listed.has(entity.id.toUpperCase());
        }),
        resolvedIndex,
      );
      return missing.length > 0 ? { missingCountries: missing } : {};
    } catch (error) {
      if (ctx.signal.aborted) throw ctx.signal.reason ?? error;
      if (!optionalReadUnavailable(error, ctx)) throw error;
      ctx.log.warning(
        'Source country listing unavailable; omitting missing-economy notice on multi-page read',
        { sourceId, error: error instanceof Error ? error.message : String(error) },
      );
      return {};
    }
  }

  /** Read a fresh entry from `filteredSeriesCache`, refreshing its LRU position. */
  private getFilteredSeries(key: string): FilteredSeriesCacheEntry | undefined {
    const entry = this.filteredSeriesCache.get(key);
    if (!entry) return;
    if (entry.expiresAt <= Date.now()) {
      this.filteredSeriesCache.delete(key);
      return;
    }
    this.filteredSeriesCache.delete(key);
    this.filteredSeriesCache.set(key, entry);
    return entry;
  }

  /**
   * Store `entry` in `filteredSeriesCache`, skipping any entry that alone
   * exceeds {@link FILTERED_SERIES_CACHE_MAX_BYTES} and evicting expired then
   * LRU entries until count and byte limits fit.
   */
  private setFilteredSeries(key: string, entry: FilteredSeriesCacheEntry): void {
    const now = Date.now();
    if (entry.estimatedBytes > FILTERED_SERIES_CACHE_MAX_BYTES) {
      this.filteredSeriesCache.delete(key);
      return;
    }
    for (const [k, v] of this.filteredSeriesCache) {
      if (v.expiresAt <= now) this.filteredSeriesCache.delete(k);
    }
    this.filteredSeriesCache.delete(key);
    let totalBytes = 0;
    for (const v of this.filteredSeriesCache.values()) totalBytes += v.estimatedBytes;
    while (
      this.filteredSeriesCache.size >= FILTERED_SERIES_CACHE_MAX_ENTRIES ||
      totalBytes + entry.estimatedBytes > FILTERED_SERIES_CACHE_MAX_BYTES
    ) {
      const oldest = this.filteredSeriesCache.entries().next().value;
      if (!oldest) break;
      this.filteredSeriesCache.delete(oldest[0]);
      totalBytes -= oldest[1].estimatedBytes;
    }
    this.filteredSeriesCache.set(key, entry);
  }

  /** Slice the same filtered sequence on cold and warm reads, returning fresh copies. */
  private async serveFilteredPage(
    cached: Omit<FilteredSeriesCacheEntry, 'expiresAt' | 'estimatedBytes'>,
    codes: readonly string[],
    page: number,
    perPage: number,
    ctx: Context,
    resolvedCountries: readonly ResolvedCountryName[],
    preloadedIndex?: CountryIndex,
  ): Promise<DataResult> {
    const total = cached.matching.length;
    const pages = Math.max(1, Math.ceil(total / perPage));
    const start = (page - 1) * perPage;
    const pageRows = cached.matching.slice(start, start + perPage);
    const index =
      preloadedIndex ?? (pageRows.length > 0 ? await this.loadCountryIndex(ctx) : undefined);
    const data = index
      ? pageRows.map((raw) => normalizeDataPoint(raw, index, cached.indicators.length > 1))
      : [];
    const indicator = { ...cached.indicator };
    const indicators = cached.indicators.map((ind) => ({ ...ind }));
    const coverage =
      total === 0
        ? {}
        : await this.checkDataCoverage(
            codes,
            cached.matching,
            undefined,
            index,
            cached.sourceId,
            ctx,
            indicators,
          );
    return {
      data,
      indicator,
      indicators,
      total,
      page,
      pages,
      perPage,
      nullCount: data.filter((d) => d.value === null).length,
      dateFilterDropped: false,
      ...coverage,
      ...(cached.sourceId !== undefined && { sourceId: cached.sourceId }),
      ...(cached.lastUpdated && { lastUpdated: cached.lastUpdated }),
      periodForms: [...cached.periodForms],
      ...(resolvedCountries.length > 0 && { resolvedCountries: [...resolvedCountries] }),
    };
  }

  /**
   * Page boundaries can hide other period forms. For explicit frequency, filter
   * the complete series before slicing if it fits in one bounded read. Larger
   * series retain upstream page numbers and totals, even on a page with no hits.
   */
  private async servePage(
    path: string,
    date: string,
    read: SeriesRead,
    opts: GetDataOptions,
    codes: readonly string[],
    ctx: Context,
    resolvedCountries: readonly ResolvedCountryName[] = [],
    resolvedIndicators?: ReadonlyArray<{ id: string; name: string }>,
    resolvedSourceId?: string,
    preloadedIndex?: CountryIndex,
  ): Promise<DataResult> {
    const { indicatorId, frequency, page, perPage } = opts;
    const isMulti = (resolvedIndicators?.length ?? 1) > 1;
    const total = Number(read.paging.total ?? 0);
    const pages = Math.max(1, Number(read.paging.pages ?? 0));
    const complete = page === 1 && pages === 1 && total === read.items.length;
    const sourceId = pagingSourceId(read.paging, resolvedSourceId);
    const lastUpdated = read.paging.lastupdated;
    const matches = (raw: Observation) => periodForm(raw.date ?? '') === frequency;

    if (frequency && total > 0 && total <= DATA_PAGE_SIZE) {
      const full = complete
        ? read
        : await this.readSeriesPage(
            path,
            date,
            1,
            DATA_PAGE_SIZE,
            ctx,
            new Map(),
            resolvedSourceId,
            new Map(),
          );
      if (isWbErrorEnvelope(full)) {
        throw serviceUnavailable(
          'World Bank returned an error response for the observation series.',
        );
      }
      if (
        standardPageCount(full.paging, full.items.length) !== 1 ||
        Number(full.paging.total) !== total ||
        full.items.length !== total
      ) {
        throw serviceUnavailable(
          'World Bank returned inconsistent observation totals. Retry the request.',
          { reason: 'upstream_inconsistent' },
        );
      }
      const matching = full.items.filter(matches);
      const filtered = {
        matching:
          isMulti && resolvedIndicators
            ? sortObservationsByIndicators(
                matching,
                resolvedIndicators.map((ind) => ind.id),
              )
            : matching,
        periodForms: formsOf(full.items.map(OBSERVATION_READER.period)),
        ...buildIndicatorSummary(full.items, resolvedIndicators, full.indicator, indicatorId),
        sourceId: pagingSourceId(full.paging, sourceId),
        lastUpdated: full.paging.lastupdated || lastUpdated,
      };
      if (!complete) {
        const key = filteredSeriesCacheKey(path, date, resolvedSourceId, frequency);
        this.setFilteredSeries(key, {
          ...filtered,
          expiresAt: Date.now() + FILTERED_SERIES_CACHE_TTL_MS,
          estimatedBytes: estimateFilteredSeriesBytes(key, filtered),
        });
      }
      return this.serveFilteredPage(
        filtered,
        codes,
        page,
        perPage,
        ctx,
        resolvedCountries,
        preloadedIndex,
      );
    }

    let items = frequency ? read.items.filter(matches) : read.items;
    const periodForms = formsOf(read.items.map(OBSERVATION_READER.period));
    if (isMulti && complete && resolvedIndicators) {
      items = sortObservationsByIndicators(
        items,
        resolvedIndicators.map((ind) => ind.id),
      );
    }
    const index =
      preloadedIndex ?? (items.length > 0 ? await this.loadCountryIndex(ctx) : undefined);
    const data = index ? items.map((raw) => normalizeDataPoint(raw, index, isMulti)) : [];
    const { indicator, indicators } = buildIndicatorSummary(
      read.items,
      resolvedIndicators,
      read.indicator,
      indicatorId,
    );
    const coverage = complete
      ? await this.checkDataCoverage(codes, items, undefined, index, sourceId, ctx, indicators)
      : await this.missingCodesFromSource(codes, sourceId, index, ctx);

    return {
      data,
      indicator,
      indicators,
      total,
      page,
      pages,
      perPage,
      nullCount: data.filter((d) => d.value === null).length,
      dateFilterDropped: false,
      ...coverage,
      ...(sourceId !== undefined && { sourceId }),
      ...(lastUpdated && { lastUpdated }),
      periodForms,
      ...(resolvedCountries.length > 0 && { resolvedCountries: [...resolvedCountries] }),
    };
  }

  /**
   * `read`, once it passes {@link suspectRead}; a suspect read is requested once
   * more at {@link REREAD_PAGE_SIZE}. The re-read is served when it passes, or
   * when it matches the first read, which makes the suspect shape the honest
   * answer. Otherwise neither is served and the call fails as
   * `upstream_inconsistent`.
   */
  private async confirmRead(
    path: string,
    date: string,
    read: SeriesRead,
    ctx: Context,
    required?: ReadonlySet<string> | ReadonlyMap<string, ReadonlySet<string>>,
    sourceId?: string,
    fetchOpts?: FetchOptions,
  ): Promise<SeriesRead> {
    const suspicion = suspectRead(read.items, date, required);
    if (!suspicion) return read;

    ctx.log.warning('Data read looks like the answer to another request; re-reading it', {
      path,
      date,
      suspicion,
    });
    const again = await this.readSeries(path, date, REREAD_PAGE_SIZE, ctx, sourceId, fetchOpts);
    if (
      !isWbErrorEnvelope(again) &&
      (!suspectRead(again.items, date, required) || sameRows(read.items, again.items))
    ) {
      return again;
    }
    throw serviceUnavailable(
      `The World Bank API answered the data request for date=${date} twice with rows that do not fit it (${suspicion}); ` +
        'its response cache can answer one query with the rows computed for another, so neither answer is served.',
      { reason: 'upstream_inconsistent', date, suspicion },
    );
  }

  /**
   * Read one optional recovery date within {@link OPTIONAL_RECOVERY_TIMEOUT_MS}
   * (capped by the call deadline) and at most one retry, failing as
   * `upstream_inconsistent` if rejected. Non-empty reads and required-period
   * range reads pass through {@link confirmRead}; an empty singleton gate probe
   * skips the second `per_page=19999` re-read so out-of-coverage years don't
   * double cold-cache origin hits inside the call deadline.
   */
  private async readRecoveryDate(
    path: string,
    date: string,
    ctx: Context,
    required?: ReadonlySet<string> | ReadonlyMap<string, ReadonlySet<string>>,
    sourceId?: string,
  ): Promise<SeriesRead> {
    const recoveryOpts: FetchOptions = { maxRetries: 1 };
    const result = await this.withOptionalTimeout(
      ctx,
      OPTIONAL_RECOVERY_TIMEOUT_MS,
      'Optional period recovery timed out.',
      async (optCtx) => {
        const first = await this.readSeries(
          path,
          date,
          DATA_PAGE_SIZE,
          optCtx,
          sourceId,
          recoveryOpts,
        );
        if (isWbErrorEnvelope(first)) {
          throw serviceUnavailable(
            `The World Bank API accepted the original date window but rejected the recovery read for date=${date}.`,
            { reason: 'upstream_inconsistent', date },
          );
        }
        if (first.items.length === 0 && !required) return first;
        return this.confirmRead(path, date, first, optCtx, required, sourceId, recoveryOpts);
      },
    );
    if (!result) throw timeout('Optional period recovery timed out.');
    return result;
  }

  /**
   * A singleton at a form the series lacks can be honestly empty upstream even
   * when another form overlaps it. Probe alternate forms with singleton dates
   * first (unmatched singletons answer with an 85 B empty envelope while
   * unmatched ranges dump the whole series), and only read an enclosing
   * multi-period range (`YYYYQ1:YYYYQ4`, `YYYYM01:YYYYM12`) after a non-empty
   * singleton confirms coverage at that form.
   */
  private async recoverSingleton(
    path: string,
    originalDate: string,
    originalWindow: MonthSpan,
    ctx: Context,
    sourceId?: string,
  ): Promise<{ read: SeriesRead; rows: Observation[]; dateFilterDropped: boolean } | undefined> {
    const plan = singletonRecoveryPlan(originalDate);
    if (!plan) return;
    const requestedForm = periodForm(originalDate.split(':')[0] ?? '');

    const keepOverlapping = (items: readonly Observation[]): Observation[] => {
      const formsByInd = new Map<string, PeriodForm[]>();
      for (const [indKey, groupRows] of Map.groupBy(items, observationIndicatorKey)) {
        formsByInd.set(indKey, formsOf(groupRows.map(OBSERVATION_READER.period)));
      }
      return items.filter((raw) => {
        const period = OBSERVATION_READER.period(raw);
        const form = periodForm(period);
        const forms = formsByInd.get(observationIndicatorKey(raw)) ?? [];
        return (
          form !== undefined &&
          (forms.length === 1 || form === requestedForm) &&
          isWithinWindow(period, originalWindow)
        );
      });
    };

    for (const step of plan) {
      for (const probeDate of step.probes) {
        const probeRead = await this.readRecoveryDate(path, probeDate, ctx, undefined, sourceId);
        if (probeRead.items.length === 0) continue;

        const probeForms = formsOf(probeRead.items.map(OBSERVATION_READER.period));
        const probeRows = keepOverlapping(probeRead.items);
        if (probeRows.length === 0) {
          if (probeForms.length > 1 || (requestedForm && probeForms.includes(requestedForm))) {
            return;
          }
          continue;
        }

        if (!step.fullRange) {
          return {
            read: probeRead,
            rows: probeRows,
            dateFilterDropped: probeRows.length < probeRead.items.length,
          };
        }

        const rangeRead = await this.readRecoveryDate(
          path,
          step.fullRange,
          ctx,
          periodsByIndicator(probeRows),
          sourceId,
        );
        const rangeRows = keepOverlapping(rangeRead.items);
        if (rangeRows.length === 0) return;
        return {
          read: rangeRead,
          rows: rangeRows,
          dateFilterDropped: rangeRows.length < rangeRead.items.length,
        };
      }
    }
    return;
  }

  /**
   * Compare requested codes against the complete result before pagination.
   * Matches rows by ISO3, ISO2, or alias, falling back to entity name from
   * `/v2/country` and (when an empty-code row remains unmatched, such as
   * source-only `TWN`/`JEY`) cached `/v2/sources/{sourceId}/country`. Under
   * `mrnev`, `presentRows` distinguishes codes with all-null rows
   * (`missingLatestCodes`) from codes with no rows at all (`missingCountries`).
   * For multi-indicator calls, economies covered in at least one indicator but
   * absent from another are disclosed per-indicator in `missingByIndicator`
   * rather than falsely flagged as missing overall.
   */
  private async checkDataCoverage(
    codes: readonly string[],
    selectedRows: readonly Observation[],
    presentRows: readonly Observation[] | undefined,
    index: CountryIndex | undefined,
    sourceId: string | undefined,
    ctx: Context,
    indicators?: ReadonlyArray<{ id: string; name: string }>,
  ): Promise<
    Pick<
      DataResult,
      'missingCountries' | 'missingLatestCodes' | 'missingByIndicator' | 'unresolvedLatestCodes'
    >
  > {
    const isMulti = (indicators?.length ?? 1) > 1;
    if (codes.length === 1 && isAllSelector(codes[0] ?? '')) {
      if (isMulti && indicators && selectedRows.length > 0) {
        const presentIndKeys = new Set(selectedRows.map(observationIndicatorKey));
        const emptyInds = indicators
          .filter((ind) => !presentIndKeys.has(ind.id.toLowerCase()))
          .map((ind): MissingIndicatorCoverage => ({ indicatorId: ind.id }));
        return emptyInds.length > 0 ? { missingByIndicator: emptyInds } : {};
      }
      return {};
    }

    const uniqueCodes = dedupeCodes(codes);
    const selected = collectRowIdentities(selectedRows);
    const present = presentRows ? collectRowIdentities(presentRows) : undefined;

    const unmatched = uniqueCodes.filter((code) => !selected.codes.has(code.toUpperCase()));

    let indexLoadAttempted = false;
    const loadOptionalIndex = async (warningMessage: string): Promise<CountryIndex | undefined> => {
      if (index || indexLoadAttempted) return index;
      indexLoadAttempted = true;
      try {
        index = await this.fetchOptionalCountryIndex(ctx);
      } catch (error) {
        if (ctx.signal.aborted) throw ctx.signal.reason ?? error;
        if (!optionalReadUnavailable(error, ctx)) throw error;
        ctx.log.warning(warningMessage);
      }
      return index;
    };

    const needsIndex = (code: string) =>
      mightMatchIndex(code, selected) || (present !== undefined && mightMatchIndex(code, present));
    if (!index && (unmatched.some(needsIndex) || (isMulti && uniqueCodes.some(needsIndex)))) {
      await loadOptionalIndex('Country index unavailable; omitting unresolved coverage codes');
      if (!index && unmatched.length > 0) {
        const missingCountries: string[] = [];
        const missingLatestCodes: string[] = [];
        const unresolvedLatestCodes: string[] = [];
        for (const code of unmatched) {
          if (needsIndex(code)) unresolvedLatestCodes.push(code);
          else if (present?.codes.has(code.toUpperCase())) missingLatestCodes.push(code);
          else missingCountries.push(code);
        }
        return {
          ...(missingCountries.length > 0 && { missingCountries }),
          ...(missingLatestCodes.length > 0 && { missingLatestCodes }),
          ...(unresolvedLatestCodes.length > 0 && { unresolvedLatestCodes }),
        };
      }
    }

    let stillUnmatched = unmatched.filter(
      (code) => !matchesRowSet(code, selected, index, undefined),
    );

    let sourceNamesByCode: Map<string, string> | undefined;
    let sourceLookupFailed = false;
    const needsSourceNames =
      Boolean(sourceId) &&
      (stillUnmatched.length > 0 || isMulti) &&
      (hasUnmatchedEmptyCodeRow(selected, uniqueCodes, index) ||
        (present !== undefined && hasUnmatchedEmptyCodeRow(present, uniqueCodes, index)));
    if (needsSourceNames && sourceId) {
      try {
        const sourceCountries = await this.fetchOptionalSourceCountries(sourceId, ctx);
        if (sourceCountries && sourceCountries.length > 0) {
          sourceNamesByCode = new Map();
          for (const entry of sourceCountries) {
            const compact = compactCountryName(entry.label);
            if (compact) sourceNamesByCode.set(entry.id.toUpperCase(), compact);
          }
          stillUnmatched = stillUnmatched.filter(
            (code) => !matchesRowSet(code, selected, index, sourceNamesByCode),
          );
        } else {
          sourceLookupFailed = true;
        }
      } catch (error) {
        if (ctx.signal.aborted) throw ctx.signal.reason ?? error;
        if (!optionalReadUnavailable(error, ctx)) throw error;
        ctx.log.warning('Source country listing unavailable; skipping empty-code name fallback', {
          sourceId,
          error: error instanceof Error ? error.message : String(error),
        });
        sourceLookupFailed = true;
      }
    }

    const rawMissingCountries: string[] = [];
    const rawMissingLatestCodes: string[] = [];
    for (const code of stillUnmatched) {
      // Avoid false omission when an empty-code row could belong to a source-only entity whose listing failed.
      if (sourceLookupFailed && !index?.entities.has(code.toUpperCase())) continue;
      if (present && matchesRowSet(code, present, index, sourceNamesByCode)) {
        rawMissingLatestCodes.push(code);
      } else {
        rawMissingCountries.push(code);
      }
    }

    const dedupeMissingList = async (list: readonly string[]): Promise<string[]> => {
      if (list.length < 2) return [...list];
      if (!index && hasMixedIsoLengths(list)) {
        await loadOptionalIndex(
          'Country index unavailable; keeping raw missing-economy spelling without ISO2/ISO3 deduplication',
        );
      }
      return dedupeCodesByEconomy(list, index);
    };

    const missingCountries = await dedupeMissingList(rawMissingCountries);
    const missingLatestCodes = await dedupeMissingList(rawMissingLatestCodes);

    let missingByIndicator: MissingIndicatorCoverage[] | undefined;
    if (isMulti && indicators) {
      const wholeMissing = new Set(
        [...missingCountries, ...missingLatestCodes].map((c) => canonicalEconomyKey(c, index)),
      );
      const coveredCodes = uniqueCodes.filter(
        (c) => !wholeMissing.has(canonicalEconomyKey(c, index)),
      );
      if (coveredCodes.length > 0) {
        const selectedByInd = Map.groupBy(selectedRows, observationIndicatorKey);
        const presentByInd = presentRows
          ? Map.groupBy(presentRows, observationIndicatorKey)
          : undefined;
        const perInd: MissingIndicatorCoverage[] = [];
        for (const ind of indicators) {
          const indKey = ind.id.toLowerCase();
          const indSelected = collectRowIdentities(selectedByInd.get(indKey) ?? []);
          const indPresent = presentByInd
            ? collectRowIdentities(presentByInd.get(indKey) ?? [])
            : undefined;
          const rawIndNoRow: string[] = [];
          const rawIndNullOnly: string[] = [];
          for (const code of coveredCodes) {
            if (matchesRowSet(code, indSelected, index, sourceNamesByCode)) continue;
            if (sourceLookupFailed && !index?.entities.has(code.toUpperCase())) continue;
            if (indPresent && matchesRowSet(code, indPresent, index, sourceNamesByCode)) {
              rawIndNullOnly.push(code);
            } else {
              rawIndNoRow.push(code);
            }
          }
          const indNoRow = await dedupeMissingList(rawIndNoRow);
          const indNullOnly = await dedupeMissingList(rawIndNullOnly);
          if (indNoRow.length > 0 || indNullOnly.length > 0) {
            perInd.push({
              indicatorId: ind.id,
              ...(indNoRow.length > 0 && { missingCountries: indNoRow }),
              ...(indNullOnly.length > 0 && { missingLatestCodes: indNullOnly }),
            });
          }
        }
        if (perInd.length > 0) missingByIndicator = perInd;
      }
    }

    return {
      ...(missingCountries.length > 0 && { missingCountries }),
      ...(missingLatestCodes.length > 0 && { missingLatestCodes }),
      ...(missingByIndicator?.length && { missingByIndicator }),
    };
  }

  /**
   * The rows `latest` selects at `frequency` (by default annual, or the series'
   * own form when it has no annual periods), the last update of the envelope
   * serving them, and the period forms the reads carried. The window read answers
   * nearly every call; when it falls short, one read over the {@link fullSpan} at
   * the same form follows — of the whole list for `mrv`, when every country (or
   * the window read itself) came up short, when any requested indicator had no
   * rows in the window, or when a short one has no code of its own to request it
   * by (none, or one it shares: Doing Business sends Beijing as `CHN`, which the
   * country path reads as China alone), and otherwise of the codes of only the
   * countries short of `count` values, whose rows then take their place in the
   * window read's order. The widened read must hold every period the window read
   * did, per indicator.
   */
  private async latestRows(
    path: string,
    indicatorSegment: string,
    indicatorIds: readonly string[],
    read: SeriesRead,
    latest: LatestSelection,
    frequency: PeriodForm | undefined,
    ctx: Context,
    sourceId?: string,
  ): Promise<{
    rows: Observation[];
    presentRows: Observation[];
    lastUpdated: string | undefined;
    periodForms: PeriodForm[];
    indicator?: RawDataPoint['indicator'];
  }> {
    const isMulti = indicatorIds.length > 1;
    const expectedIndKeys = isMulti ? indicatorIds.map((id) => id.toLowerCase()) : undefined;
    const select = (items: readonly Observation[]) =>
      isMulti
        ? selectLatestByGroup(
            items,
            latest,
            frequency,
            OBSERVATION_READER,
            observationIndicatorKey,
            expectedIndKeys,
          )
        : selectLatest(
            items,
            latest,
            frequency ?? selectionForm(items.map(OBSERVATION_READER.period)),
            OBSERVATION_READER,
          );
    const inWindow = select(read.items);
    if (inWindow.complete) {
      return {
        rows: inWindow.rows,
        presentRows: read.items,
        lastUpdated: read.paging.lastupdated,
        periodForms: formsOf(read.items.map(OBSERVATION_READER.period)),
      };
    }

    const span = fullSpan(frequency ?? 'year');
    const codes = new Map(read.items.map((raw) => [observationSeries(raw), observationCode(raw)]));
    const seriesIndKey = new Map(
      read.items.map((raw) => [observationSeries(raw), observationIndicatorKey(raw)]),
    );
    // Count distinct entities per (indicator, countryCode) so distinct indicators never collide.
    const entitiesByIndCode = new Map<string, Set<string>>();
    const seenIndicators = new Set<string>();
    for (const raw of read.items) {
      const indKey = observationIndicatorKey(raw);
      seenIndicators.add(indKey);
      const code = observationCode(raw);
      const bucketKey = `${indKey}|${code}`;
      let names = entitiesByIndCode.get(bucketKey);
      if (!names) {
        names = new Set();
        entitiesByIndCode.set(bucketKey, names);
      }
      names.add(raw.country?.value ?? '');
    }
    const shortCodes = [...new Set(inWindow.short.map((series) => codes.get(series) ?? ''))];
    const hasAmbiguousShortCode = inWindow.short.some((series) => {
      const code = codes.get(series) ?? '';
      if (!code) return true;
      const indKey = seriesIndKey.get(series) ?? '';
      return (entitiesByIndCode.get(`${indKey}|${code}`)?.size ?? 0) > 1;
    });
    const missingIndicatorInWindow = Boolean(expectedIndKeys?.some((k) => !seenIndicators.has(k)));
    let everyCountry =
      latest.mode === 'mrv' ||
      missingIndicatorInWindow ||
      inWindow.short.length === codes.size ||
      hasAmbiguousShortCode;
    let widenPath = everyCountry ? path : this.dataPath(shortCodes, indicatorSegment);
    let widened = await this.readSeries(widenPath, span, DATA_PAGE_SIZE, ctx, sourceId);
    if (isWbErrorEnvelope(widened) && !everyCountry) {
      ctx.log.debug('Upstream rejected the short countries by code; widening the whole list', {
        path: widenPath,
      });
      everyCountry = true;
      widenPath = path;
      widened = await this.readSeries(path, span, DATA_PAGE_SIZE, ctx, sourceId);
    }
    if (isWbErrorEnvelope(widened)) {
      throw serviceUnavailable('World Bank returned an error response for the observation series.');
    }
    const windowPeriods = isMulti
      ? periodsByIndicator(read.items)
      : new Set(read.items.map(OBSERVATION_READER.period));
    const whole = await this.confirmRead(widenPath, span, widened, ctx, windowPeriods, sourceId);
    const selected = select(whole.items).rows;
    const lastUpdated = read.paging.lastupdated || whole.paging.lastupdated;
    const presentRows = [...read.items, ...whole.items];
    const periodForms = formsOf(presentRows.map(OBSERVATION_READER.period));
    if (everyCountry)
      return {
        rows: selected,
        presentRows,
        lastUpdated,
        periodForms,
        indicator: selected.length > 0 ? whole.indicator : undefined,
      };

    const short = new Set(inWindow.short);
    const order = new Map([...codes.keys()].map((s, i) => [s, i]));
    const position = (raw: Observation) => order.get(observationSeries(raw)) ?? order.size;
    const widenedForShort = selected.filter((raw) => short.has(observationSeries(raw)));
    const rows = [
      ...inWindow.rows.filter((raw) => !short.has(observationSeries(raw))),
      ...widenedForShort,
    ].sort((a, b) => position(a) - position(b));
    return { rows, presentRows, lastUpdated, periodForms };
  }

  async getData(requested: GetDataOptions, ctx: Context): Promise<DataResult> {
    ctx = withCallDeadline(ctx);
    const opts = { ...requested, perPage: Math.min(requested.perPage, MAX_OBSERVATIONS_PER_PAGE) };
    const { countries, dateRange, dimensionValue, frequency, page, perPage } = opts;
    const parsedIds = dedupeIndicatorIds(splitIndicatorIds(opts.indicatorIds ?? opts.indicatorId));
    const indicatorIds = parsedIds.length > 0 ? parsedIds : [opts.indicatorId];
    const isMulti = indicatorIds.length > 1;
    const indicatorId = indicatorIds.join(';');
    const latest = latestSelection(opts);
    if (opts.sourceId !== undefined)
      return this.serveFromSource(
        { ...opts, indicatorId, indicatorIds },
        'Explicitly selected source',
        ctx,
      );

    let resolvedSourceId: string | undefined;
    let resolvedSourceName: string | undefined;
    let resolvedIndicators: Array<{ id: string; name: string }> | undefined;
    let requestIndicatorSegment = indicatorId;
    if (isMulti) {
      const resolved = await this.resolveMultiIndicatorSource(indicatorIds, ctx);
      resolvedSourceId = resolved.sourceId;
      resolvedSourceName = resolved.sourceName;
      resolvedIndicators = resolved.indicators;
      requestIndicatorSegment = resolved.indicators.map((ind) => ind.id).join(';');
    }

    const rawCodes = Array.isArray(countries) ? countries : splitCountryCodes(countries);
    const {
      effectiveCodes: codes,
      resolvedCountries,
      countryIndex: resolvedIndex,
    } = await this.resolveStandardCountryTokens(rawCodes, indicatorId, ctx);
    const resolvedDate =
      dateRange && frequency ? resolveDateRangeFrequency(dateRange, frequency) : undefined;
    const effectiveDateRange = resolvedDate?.kind === 'finer' ? resolvedDate.dateRange : dateRange;
    const strictFrequency =
      Boolean(opts.strictFrequency) ||
      resolvedDate?.kind === 'finer' ||
      resolvedDate?.kind === 'same';
    const path = this.dataPath(codes, requestIndicatorSegment);
    const date =
      effectiveDateRange ??
      (latest
        ? latestWindow(latest.count, new Date().getUTCFullYear(), frequency)
        : fullSpan(frequency ?? 'year'));
    ctx.log.debug('Fetching data', {
      indicatorId: requestIndicatorSegment,
      sourceId: resolvedSourceId,
      countries: codes,
      date,
    });

    const paged = effectiveDateRange === undefined && !latest;
    if (paged && frequency !== undefined && dimensionValue === undefined) {
      const cached = this.getFilteredSeries(
        filteredSeriesCacheKey(path, date, resolvedSourceId, frequency),
      );
      if (cached) {
        return this.serveFilteredPage(
          cached,
          codes,
          page,
          perPage,
          ctx,
          resolvedCountries,
          resolvedIndex,
        );
      }
    }
    const first = paged
      ? await this.readSeriesPage(path, date, page, perPage, ctx, undefined, resolvedSourceId)
      : await this.readSeries(path, date, DATA_PAGE_SIZE, ctx, resolvedSourceId);

    if (isWbErrorEnvelope(first)) {
      const envelope = (Array.isArray(first) ? first[0] : first) as WbErrorEnvelope;
      const detail = envelope.message[0]?.value ?? 'Invalid value';

      if (envelope.message.length > 1) {
        const { countryCodes, candidates } = await this.blamedCountryCodes(codes, ctx);
        throw notFound(
          `Neither indicator "${indicatorId}" nor country code(s) "${countryCodes}" are valid. Detail: ${detail}. Use worldbank_search_indicators and worldbank_list_countries.`,
          {
            reason: 'indicator_and_country_not_found',
            indicatorId,
            countryCodes,
            detail,
            ...(candidates.length > 0 && { candidates }),
          },
        );
      }
      if (envelope.message[0]?.id === NOT_SERVED_MESSAGE_ID) {
        if (isMulti && resolvedIndicators && resolvedSourceId) {
          const canonicalIds = resolvedIndicators.map((ind) => ind.id);
          const formattedIds = canonicalIds.map((id) => `"${id}"`).join(', ');
          const sourceLabel = resolvedSourceName
            ? `${resolvedSourceName} (source ${resolvedSourceId})`
            : `source ${resolvedSourceId}`;
          throw notFound(
            `The standard World Bank data endpoint does not serve ${formattedIds} from ${sourceLabel} (no automatic source-scoped fallback for multi-indicator calls). Pass source_id="${resolvedSourceId}" (with dimension_value if the source has a Version dimension) or query one indicator at a time. Detail: ${detail.replace(/\.$/, '')}.`,
            {
              reason: 'indicator_not_queryable',
              indicatorId: requestIndicatorSegment,
              indicatorIds: canonicalIds,
              sourceId: resolvedSourceId,
              ...(resolvedSourceName && { sourceName: resolvedSourceName }),
              detail,
            },
          );
        }
        return this.serveFromSource(
          { ...opts, indicatorId, indicatorIds, countries: codes },
          detail,
          ctx,
          resolvedCountries,
        );
      }
      if (!isMulti && (await this.lookupCatalogRows(indicatorId, ctx)).length === 0) {
        throw notFound(
          `Indicator "${indicatorId}" not found. Use worldbank_search_indicators to find valid IDs.`,
          { reason: 'indicator_not_found', indicatorId, detail },
        );
      }
      const { countryCodes, candidates } = await this.blamedCountryCodes(codes, ctx);
      throw notFound(formatCountryNotFoundMessage(countryCodes, candidates, detail), {
        reason: 'country_not_found',
        countryCodes,
        indicatorId,
        detail,
        ...(candidates.length > 0 && { candidates }),
      });
    }

    // The standard endpoint has no dimension beyond country, indicator, and date,
    // so a dimension value can't have been applied — reported, not ignored.
    if (dimensionValue !== undefined) {
      throw validationError(
        `dimension_value "${dimensionValue}" does not apply: "${indicatorId}" is served by the standard World Bank data endpoint, which has no dimension beyond country, indicator, and date.`,
        { reason: 'dimension_not_applicable', indicatorId, dimensionValue },
      );
    }

    if (paged)
      return this.servePage(
        path,
        date,
        first,
        { ...opts, indicatorId, indicatorIds },
        codes,
        ctx,
        resolvedCountries,
        resolvedIndicators,
        resolvedSourceId,
        resolvedIndex,
      );

    const confirmed = await this.confirmRead(path, date, first, ctx, undefined, resolvedSourceId);
    const dateWindow = parseDateWindow(effectiveDateRange);
    let recovery: Awaited<ReturnType<typeof this.recoverSingleton>>;
    let overlapCheckUnavailable = false;
    if (effectiveDateRange && dateWindow && confirmed.items.length === 0 && !strictFrequency) {
      try {
        recovery = await this.recoverSingleton(
          path,
          effectiveDateRange,
          dateWindow,
          ctx,
          resolvedSourceId,
        );
      } catch (error) {
        if (!optionalReadUnavailable(error, ctx)) throw error;
        overlapCheckUnavailable = true;
      }
    }
    const read = recovery?.read ?? confirmed;

    let rows = recovery?.rows ?? read.items;
    let presentRows: Observation[] | undefined;
    let selectedIndicator: RawDataPoint['indicator'];
    let lastUpdated = read.paging.lastupdated;
    let periodForms = formsOf(read.items.map(OBSERVATION_READER.period));
    let dateFilterDropped = recovery?.dateFilterDropped ?? false;
    const canonicalIds = resolvedIndicators
      ? resolvedIndicators.map((ind) => ind.id)
      : indicatorIds;
    if (latest) {
      ({
        rows,
        presentRows,
        lastUpdated,
        periodForms,
        indicator: selectedIndicator,
      } = await this.latestRows(
        path,
        requestIndicatorSegment,
        canonicalIds,
        read,
        latest,
        frequency,
        ctx,
        resolvedSourceId,
      ));
    } else if (dateWindow && !recovery) {
      const formsByInd = isMulti
        ? new Map(
            [...Map.groupBy(read.items, observationIndicatorKey).entries()].map(
              ([indKey, groupRows]) => [indKey, formsOf(groupRows.map(OBSERVATION_READER.period))],
            ),
          )
        : undefined;
      rows = read.items.filter((raw) => {
        const period = OBSERVATION_READER.period(raw);
        const indForms = formsByInd?.get(observationIndicatorKey(raw)) ?? periodForms;
        const enforceForm = frequency !== undefined && (strictFrequency || indForms.length > 1);
        if (enforceForm && periodForm(period) !== frequency) return false;
        return isWithinWindow(period, dateWindow);
      });
      dateFilterDropped = rows.length < read.items.length;
    }

    if (isMulti) rows = sortObservationsByIndicators(rows, canonicalIds);

    const indicatorMeta = read.items.length > 0 ? read.indicator : selectedIndicator;
    const { indicator, indicators } = buildIndicatorSummary(
      rows,
      resolvedIndicators,
      indicatorMeta,
      indicatorId,
    );

    const start = (page - 1) * perPage;
    const pageRows = rows.slice(start, start + perPage);
    const index =
      resolvedIndex ?? (pageRows.length > 0 ? await this.loadCountryIndex(ctx) : undefined);
    const sourceId = pagingSourceId(read.paging, resolvedSourceId);
    const coverage = await this.checkDataCoverage(
      codes,
      rows,
      latest?.mode === 'mrnev' ? presentRows : undefined,
      index,
      sourceId,
      ctx,
      indicators,
    );
    const data = index ? pageRows.map((raw) => normalizeDataPoint(raw, index, isMulti)) : [];

    return {
      data,
      indicator,
      indicators,
      total: rows.length,
      page,
      pages: Math.max(1, Math.ceil(rows.length / perPage)),
      perPage,
      nullCount: data.filter((d) => d.value === null).length,
      dateFilterDropped,
      ...(overlapCheckUnavailable && { overlapCheckUnavailable }),
      ...coverage,
      ...(sourceId !== undefined && { sourceId }),
      ...(lastUpdated && { lastUpdated }),
      periodForms,
      allNull: rows.length > 0 && rows.every((raw) => !OBSERVATION_READER.hasValue(raw)),
      ...(resolvedCountries.length > 0 && { resolvedCountries }),
    };
  }
}

// ─── Init/accessor pattern ─────────────────────────────────────────────────

let _service: WorldBankApiService | undefined;

export function initWorldBankApiService(config: AppConfig, storage: StorageService): void {
  _service = new WorldBankApiService(config, storage);
}

export function getWorldBankApiService(): WorldBankApiService {
  if (!_service) {
    throw new Error(
      'WorldBankApiService not initialized — call initWorldBankApiService() in setup()',
    );
  }
  return _service;
}
