/**
 * @fileoverview World Bank Projects API service. Wraps the `/projects` search
 * endpoint, which shares neither a host, an envelope, a pagination model, nor an
 * error convention with the Indicators v2 API or with PIP: results arrive as an
 * object keyed by project ID, paging is offset-based, and an exact-match filter
 * that matches nothing answers HTTP 200 with `total: 0` rather than an error.
 * That last one is the reason this service probes the country filter in
 * isolation whenever a search comes back empty — a zero hit that reads as "no
 * results" is otherwise indistinguishable from a country code the portfolio has
 * never heard of.
 * @module services/projects/projects-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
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
  retryWithinCallDeadline,
  withCallDeadline,
} from '@/services/call-deadline.js';
import { plainProse } from '@/services/plain-prose.js';
import { MAX_PROJECTS_PER_PAGE } from '@/services/response-budget.js';
import { normalizeSectorNames, normalizeThemeNames } from './normalize-sector-names.js';
import { toWdiIso2 } from './portfolio-country-codes.js';
import type {
  Observation,
  ProjectEvaluation,
  ProjectRatings,
  ProjectSector,
  ProjectSummary,
  ProjectTheme,
  RawProject,
  RawProjectsEnvelope,
  RawTheme,
} from './types.js';

/** Minimal request-context shape that satisfies fetchWithTimeout. */
type ReqCtx = Context & Record<string, unknown>;

/**
 * Largest `os` the endpoint accepts. Past it the request fails with an HTTP 400
 * whose body names the internal search index behind the API, so the offset is
 * bounded here instead.
 */
const MAX_OFFSET = 100_000;

/**
 * Separator for a multi-value filter. A comma reads as part of a single value
 * rather than as a list — `countrycode_exact=BR,IN` matches nothing and returns
 * HTTP 200 with `total: 0`, the same shape a genuine no-match produces. Region
 * names contain commas of their own, so the caret is the only separator that can
 * express a list here at all.
 */
const MULTI_VALUE_SEPARATOR = '^';

/**
 * Fields requested via `fl`. Without it the response carries a fixed default
 * projection that omits `status`, `countryname`, `countrycode`, and the
 * abstract. Requesting a list does not narrow the response to exactly that list:
 * `proj_id` and `project_abstract` come back whatever is asked for, while `pdo`
 * comes back only when listed. `major_sectors` carries each major sector's
 * sub-sectors nested inside it.
 *
 * `theme_list` is added only when themes are requested: on the 1,000 newest
 * active operations it adds 1.9 MB to the response (2026-11-19). An explicit `fl`
 * returns it but never `theme_exact`, the field the theme filter matches, which
 * only `fl=*` returns.
 */
const PROJECT_FIELDS = [
  'id',
  'project_name',
  'pdo',
  'status',
  'countryname',
  'countrycode',
  'borrower',
  'impagency',
  'regionname',
  'boardapprovaldate',
  'loan_effective_date',
  'closingdate',
  'curr_project_cost',
  'curr_total_commitment',
  'curr_ibrd_commitment',
  'curr_ida_commitment',
  'grantamt',
  'esrc_ovrl_risk_rate',
  'parentprojid',
  'isr_ratings',
  'ieg_ratings',
  'icr_ratings',
  'financers',
  'projectfinancialtype',
  'major_sectors',
  'project_abstract',
].join(',');

/** Canonical project page. The API publishes no link field of its own. */
const PROJECT_PAGE_BASE = 'https://projects.worldbank.org/en/projects-operations/project-detail';

// ─── Error classification ────────────────────────────────────────────────────

/**
 * Translate a non-2xx from the Projects API into a classified domain error.
 *
 * An HTTP 400 on a request carrying `qterm` is the API failing to parse the
 * free-text query — brackets, braces, an unmatched double quote, a slash between
 * words, a trailing backslash, an AND or OR at either end, or a trailing NOT —
 * and is reported as `invalid_query`: the caller's input, settled, never retried. The
 * tool validates every other filter before the request, so that is the one
 * input a 400 can blame.
 *
 * Every other status is `upstream_unavailable`, retried where the framework's
 * own classification of the status says a retry can help (429, 408, 5xx) and
 * marked not retryable where it says one cannot (403, 404, 501, a 400 with no
 * query). A `Retry-After` the upstream sent rides along so the retry honors it.
 *
 * The upstream body is deliberately never quoted into the message. A 4xx carries
 * the hostname and index name of the search cluster behind the API, and a 5xx
 * carries a Node stack trace with absolute paths from the upstream host; neither
 * helps an agent and both are the API's internals rather than this server's.
 */
function classifyProjectsError(error: McpError, query: string | undefined): McpError {
  const status = Number(error.data?.status ?? error.data?.statusCode);
  if (!Number.isFinite(status)) return error;

  if (status === 400 && query !== undefined) {
    return validationError(
      `The World Bank Projects API could not parse the query "${query}" (HTTP 400).`,
      { reason: 'invalid_query', status, retryable: false },
      { cause: error },
    );
  }

  const retryAfter = error.data?.retryAfter;
  return serviceUnavailable(
    `The World Bank Projects API answered HTTP ${status}.`,
    {
      reason: 'upstream_unavailable',
      status,
      ...(!defaultIsTransient(error) && { retryable: false }),
      ...(retryAfter !== undefined && { retryAfter }),
    },
    { cause: error },
  );
}

// ─── Normalization ───────────────────────────────────────────────────────────

/**
 * Narrow a date to its calendar day. `boardapprovaldate` arrives as a timestamp
 * (`2027-10-26T00:00:00Z`) while `closingdate` arrives bare, and the tool takes
 * its own date filters as `YYYY-MM-DD`. Anything that doesn't lead with a
 * calendar date is passed through rather than discarded.
 */
function toCalendarDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match ? (match[1] as string) : value;
}

/** Amounts and sector and theme shares arrive as strings; an absent value is absent, not zero. */
function toAmount(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

/**
 * `curr_project_cost` uses `"0"` as an unpublished-cost sentinel (107 of 113
 * active `"0"` rows and 289 of 290 closed `"0"` rows carry positive
 * commitments), so zero maps to null while commitment and grant fields preserve
 * real published zeros as `0`.
 */
function toProjectCost(value: string | number | null | undefined): number | null {
  const amount = toAmount(value);
  return amount === 0 ? null : amount;
}

/**
 * Extract World Bank supervision ratings (ISR) for code `"10"` (Overall
 * Implementation Progress) and code `"5"` (Progress towards achievement of PDO),
 * deduplicated in upstream order. Returns null when neither code is present.
 */
function projectRatings(raw: RawProject): ProjectRatings | null {
  const entries = raw.isr_ratings;
  if (!entries?.length) return null;

  const implementationProgress: string[] = [];
  const developmentObjective: string[] = [];
  const ipSeen = new Set<string>();
  const pdoSeen = new Set<string>();
  let ratedOn: string | null = null;

  for (const entry of entries) {
    if (!entry || (entry.code !== '10' && entry.code !== '5')) continue;
    const value = entry.value?.trim();
    if (!value) continue;

    if (entry.code === '10' && !ipSeen.has(value)) {
      ipSeen.add(value);
      implementationProgress.push(value);
    } else if (entry.code === '5' && !pdoSeen.has(value)) {
      pdoSeen.add(value);
      developmentObjective.push(value);
    }

    const date = toCalendarDate(entry.isr_date?.trim());
    if (date && (ratedOn === null || date > ratedOn)) {
      ratedOn = date;
    }
  }

  if (implementationProgress.length === 0 && developmentObjective.length === 0) return null;
  return { implementationProgress, developmentObjective, ratedOn };
}

/**
 * Select the Independent Evaluation Group (IEG) closing evaluation with the
 * latest `evaldate` (last entry on tie), so a superseding PAR wins over an
 * earlier ES review. Returns null when no evaluation is published.
 */
function projectEvaluation(raw: RawProject): ProjectEvaluation | null {
  const entries = raw.ieg_ratings;
  if (!entries?.length) return null;

  let best: ProjectEvaluation | null = null;
  for (const entry of entries) {
    if (!entry) continue;
    const outcome = entry.outcome?.trim() || null;
    const evaluatedOn = toCalendarDate(entry.evaldate?.trim());
    if (outcome === null && evaluatedOn === null) continue;

    if (
      best === null ||
      (evaluatedOn !== null && (best.evaluatedOn === null || evaluatedOn >= best.evaluatedOn)) ||
      (evaluatedOn === null && best.evaluatedOn === null)
    ) {
      best = { outcome, evaluatedOn };
    }
  }
  return best;
}

/**
 * Major sector names, deduplicated in upstream order. A project can list the
 * same major sector twice when two of its sectors roll up to it.
 */
function majorSectorNames(raw: RawProject): string[] {
  const names = (raw.major_sectors ?? []).flatMap((entry) => {
    const name = entry.major_sector?.major_sector_name;
    return name ? [name] : [];
  });
  return [...new Set(names)];
}

/**
 * Sub-sectors flattened out of their major sectors, in upstream order, each
 * keeping the major sector it sits under. Names are trimmed: eight are stored
 * with a trailing space, which carries no meaning, and the `sector` filter
 * sends that spelling back for every name. A project whose shares are all zero
 * publishes no split — 6,227 of 23,377 sectored projects, mostly pre-1990
 * records and the pipeline — so its shares are null rather than zero, which a
 * caller weighting a commitment by share would read as nothing committed.
 */
function projectSectors(raw: RawProject): ProjectSector[] {
  const sectors = (raw.major_sectors ?? []).flatMap(({ major_sector }) =>
    (major_sector?.sectors ?? []).map((sector) => ({
      name: (sector.sector_name ?? '').trim(),
      code: sector.sector_code ?? '',
      majorSector: major_sector?.major_sector_name ?? '',
      percent: toAmount(sector.sector_percent),
    })),
  );
  if (sectors.every((sector) => !sector.percent)) {
    for (const sector of sectors) sector.percent = null;
  }
  return sectors;
}

/**
 * The three-level `theme_list` flattened depth-first in upstream order, each
 * entry naming its parent so a name listed at two levels stays two entries.
 * Names and parents are trimmed — 23 current names are stored with a leading
 * space, which the `theme` filter sends back — and keep any `FY17 - ` prefix.
 * Shares follow the sector rule: a project whose shares are all zero or absent
 * publishes no split, so every entry reports null rather than zero.
 */
function projectThemes(raw: RawProject): ProjectTheme[] {
  const entry = (theme: RawTheme, parent: string | null): ProjectTheme => ({
    name: (theme.name ?? '').trim(),
    code: theme.code ?? '',
    parent,
    percent: toAmount(theme.percent),
  });
  const themes = (raw.theme_list ?? []).flatMap((level1) => {
    const first = entry(level1, null);
    return [
      first,
      ...(level1.theme2 ?? []).flatMap((level2) => {
        const second = entry(level2, first.name);
        return [second, ...(level2.theme3 ?? []).map((level3) => entry(level3, second.name))];
      }),
    ];
  });
  if (themes.every((theme) => !theme.percent)) {
    for (const theme of themes) theme.percent = null;
  }
  return themes;
}

/** Upstream prose as trimmed plain text; null when the project publishes none. */
function plainText(value: string | null | undefined): string | null {
  const text = plainProse(value ?? '').trim();
  return text === '' ? null : text;
}

const calendar = z.iso.date();

function projectDate(value: string | null | undefined): string | null {
  if (!value) return null;
  return calendar.safeParse(toCalendarDate(value.trim())).data ?? null;
}

/** Completion can disagree with both supervision and the later IEG evaluation. */
function completionRating(raw: RawProject): ProjectSummary['completionRating'] {
  const outcomes = new Set<string>();
  let ratedOn: string | null = null;
  for (const entry of raw.icr_ratings ?? []) {
    const outcome = entry.outratingind?.trim();
    if (!outcome) continue;
    outcomes.add(outcome);
    const date = projectDate(entry.value);
    if (date && (!ratedOn || date > ratedOn)) ratedOn = date;
  }
  return outcomes.size ? { outcome: [...outcomes], ratedOn } : null;
}

function observation(
  point: NonNullable<RawProject['indicators']>[number]['Baseline'],
): Observation {
  return {
    value: point?.Value ?? null,
    date: projectDate(point?.Date),
    comment: point?.Comment ?? null,
  };
}

function normalizeProject(
  raw: RawProject,
  {
    includeAbstract,
    includeThemes,
    includeResults,
  }: Pick<ProjectSearchOptions, 'includeAbstract' | 'includeThemes' | 'includeResults'>,
): ProjectSummary {
  const id = raw.id ?? '';
  return {
    id,
    name: raw.project_name ?? '',
    objective: plainText(raw.pdo),
    status: raw.status ?? '',
    countryCodes: (raw.countrycode ?? []).map(toWdiIso2),
    countryName: raw.countryname ?? '',
    regionName: raw.regionname ?? '',
    borrower: raw.borrower ?? null,
    implementingAgency: raw.impagency ?? null,
    boardApprovalDate: toCalendarDate(raw.boardapprovaldate),
    effectiveDate: toCalendarDate(raw.loan_effective_date?.trim()),
    closingDate: toCalendarDate(raw.closingdate),
    projectCost: toProjectCost(raw.curr_project_cost),
    totalCommitment: toAmount(raw.curr_total_commitment),
    ibrdCommitment: toAmount(raw.curr_ibrd_commitment),
    idaCommitment: toAmount(raw.curr_ida_commitment),
    grantAmount: toAmount(raw.grantamt),
    // Upstream repeats a financing window once per instrument drawn on it.
    financialTypes: [...new Set(raw.projectfinancialtype ?? [])],
    esRiskRating: raw.esrc_ovrl_risk_rate ?? null,
    parentProjectId: raw.parentprojid ?? null,
    ratings: projectRatings(raw),
    evaluation: projectEvaluation(raw),
    completionRating: completionRating(raw),
    financiers: (raw.financers ?? []).map((source) => ({
      name: source.fincrname?.trim() || null,
      type: source.projectfinancialtype?.trim() || null,
      amountUsd: toAmount(source.fincr_usd_amt),
    })),
    loans: null,
    results: includeResults
      ? (raw.indicators ?? []).map((indicator) => ({
          name: indicator.Name ?? null,
          type: indicator.Type ?? null,
          subtype: indicator.Subtype ?? null,
          baseline: observation(indicator.Baseline),
          current: observation(indicator.Current),
          target: observation(indicator.Target),
        }))
      : null,
    majorSectors: majorSectorNames(raw),
    sectors: projectSectors(raw),
    themes: includeThemes ? projectThemes(raw) : null,
    abstract: includeAbstract ? plainText(raw.project_abstract) : null,
    url: `${PROJECT_PAGE_BASE}/${id}`,
  };
}

// ─── Service ─────────────────────────────────────────────────────────────────

/** Query parameters the `/projects` endpoint filters on, already joined for multi-value. */
type ProjectsFilters = {
  countrycode_exact?: string;
  id?: string;
  enddate?: string;
  esrc_ovrl_risk_rate_exact?: string;
  parentprojid_exact?: string;
  projectfinancialtype_exact?: string;
  qterm?: string;
  regionname_exact?: string;
  sector_exact?: string;
  status_exact?: string;
  strdate?: string;
  theme_exact?: string;
};

/** One `/projects` request: what it filters on, which fields it returns, and which slice. */
type ProjectsRequest = {
  /** The comma-joined `fl` field list. */
  fields: string;
  filters: ProjectsFilters;
  offset: number;
  rows: number;
};

export type ProjectSearchOptions = {
  approvedFrom?: string;
  approvedTo?: string;
  countryCodes: string[];
  /** Overall environmental and social risk codes, combined as OR. */
  esRiskRatings?: readonly string[];
  /** Financing windows (`IBRD`, `IDA`, `Grants`, `Other`), combined as OR. */
  financialTypes: string[];
  includeAbstract: boolean;
  includeResults?: boolean;
  projectIds?: readonly string[];
  /** Read each project's `theme_list` into `themes`; null on every row otherwise. */
  includeThemes: boolean;
  page: number;
  parentProjectId?: string;
  perPage: number;
  query?: string;
  regions: string[];
  /** Sector names, combined as OR across the bare, trailing-space, and FY17 spellings. */
  sectors?: string[];
  statuses: string[];
  /** Theme names, combined as OR across the bare, leading-space, and FY17 spellings. */
  themes?: string[];
};

export type ProjectSearchResult = {
  /**
   * Projects matching the country filter on its own, measured only when the
   * search itself returned nothing and a country filter was in force. Zero means
   * no project in the portfolio carries any of those codes; a positive number
   * means the codes match as a set — the OR of them, not each individually — and
   * the other filters are what emptied the result. Null when no probe ran, or
   * when it ran and failed.
   */
  countryOnlyTotal: number | null;
  page: number;
  pages: number;
  /** Page size actually served: the requested size, reduced to the page cap when larger. */
  perPage: number;
  projects: ProjectSummary[];
  total: number;
};

export class ProjectsService {
  private readonly baseUrl: string;

  constructor(_config: AppConfig, _storage: StorageService) {
    this.baseUrl = getServerConfig().projectsBaseUrl.replace(/\/$/, '');
  }

  /**
   * Every request is sorted by board approval date, newest first, so the order
   * is this server's choice rather than an upstream default. It has to be:
   * without `qterm` that is already what upstream returns, but with `qterm` its
   * own order is descending project ID, which leaves the newest approvals pages
   * deep. The sort lives here, not in the filters, so no filter can drop it.
   */
  private buildUrl({ fields, filters, offset, rows }: ProjectsRequest): string {
    const qs = new URLSearchParams({
      format: 'json',
      fl: fields,
      rows: String(rows),
      os: String(offset),
      srt: 'boardapprovaldate',
      order: 'desc',
    });
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined) qs.set(key, value);
    }
    return `${this.baseUrl}/projects?${qs.toString()}`;
  }

  /**
   * Fetch one `/projects` response and normalize its envelope into rows plus a
   * count, under the call deadline `ctx` carries: one attempt can hold until the
   * deadline, an early failure is retried in what it leaves, and expiry is the
   * typed `upstream_timeout`. The body is read inside the attempt, so the
   * attempt's timeout bounds it too.
   */
  private fetchPage(
    request: ProjectsRequest,
    ctx: Context,
  ): Promise<{ raw: RawProject[]; total: number }> {
    const url = this.buildUrl(request);
    ctx.log.debug('Searching World Bank projects', { url });

    return retryWithinCallDeadline(
      ctx,
      'projects',
      async ({ signal, timeoutMs }) => {
        let text: string;
        try {
          const response = await fetchWithTimeout(url, timeoutMs, ctx as ReqCtx, { signal });
          text = await response.text();
        } catch (error) {
          if (error instanceof McpError) throw classifyProjectsError(error, request.filters.qterm);
          throw error;
        }

        // A 2xx carrying HTML is the shared Cloudflare front answering instead
        // of the API. A non-2xx HTML page never reaches here — fetchWithTimeout
        // throws on the status first.
        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable(
            'The World Bank Projects API returned an HTML error page — likely rate-limited or temporarily unavailable.',
            { reason: 'upstream_unavailable' },
          );
        }

        let parsed: RawProjectsEnvelope;
        try {
          parsed = JSON.parse(text) as RawProjectsEnvelope;
        } catch (error) {
          throw serializationError(
            'The World Bank Projects API returned a response that is not JSON.',
            { url },
            { cause: error },
          );
        }

        const projects = parsed.projects;
        if (typeof projects !== 'object' || projects === null || Array.isArray(projects)) {
          throw serializationError(
            'The World Bank Projects API returned a response without the expected projects object.',
            { url },
          );
        }

        /**
         * `total` arrives as a string, and not always a number: a `#` in `qterm`
         * gets HTTP 200 with `"total": "undefined"` and rows unrelated to the
         * search. A count that is not a number is a malformed response.
         */
        const total = Number(parsed.total ?? 0);
        if (!Number.isFinite(total)) {
          throw serializationError(
            'The World Bank Projects API returned a response whose total is not a number.',
            { url },
          );
        }

        return {
          // Results are keyed by project ID rather than listed, so the values
          // have to be collected before anything downstream can treat them as rows.
          raw: Object.values(projects),
          total,
        };
      },
      // attemptTimeoutMs applies only without a call deadline, which searchProjects always starts.
      { attemptTimeoutMs: CALL_DEADLINE_MS, baseDelayMs: 1000 },
    );
  }

  /**
   * Search the World Bank lending portfolio.
   *
   * Every filter this accepts is an exact match upstream, and an exact match on a
   * value the index does not hold returns HTTP 200 with `total: 0` — the same
   * response a real no-match produces. Enum-backed filters cannot reach that
   * state because the schema rejects an unknown value before the request, but a
   * country code cannot be checked that way: it is well-formed at two characters
   * and only the index knows whether the portfolio has ever used it. So an empty
   * result with a country filter in force costs one extra `rows=0` request that
   * asks the country filter alone, which separates "that code matches nothing at
   * all" from "the codes are fine, the combination is what is empty". The probe
   * asks the codes as one OR-set, so a positive count settles the set rather
   * than each code, and a probe that fails leaves the empty result untouched.
   *
   * The search and the probe spend one call deadline — the caller's when it
   * started one, so a tool that resolved country codes first shares its budget.
   */
  async searchProjects(opts: ProjectSearchOptions, ctx: Context): Promise<ProjectSearchResult> {
    ctx = withCallDeadline(ctx);
    const { countryCodes, includeThemes, page, perPage } = opts;
    const sectors = normalizeSectorNames(opts.sectors ?? []);
    const themes = normalizeThemeNames(opts.themes ?? []);

    // The endpoint silently returns at most 1,000 rows, abstracts included.
    const rows = Math.min(perPage, MAX_PROJECTS_PER_PAGE);
    const offset = (page - 1) * rows;
    if (offset > MAX_OFFSET) {
      throw validationError(
        `Page ${page} at ${rows} results per page starts past the ${MAX_OFFSET.toLocaleString('en-US')}-result offset the World Bank Projects API serves.`,
        { reason: 'page_out_of_range', page, perPage: rows, retryable: false },
      );
    }

    const countryFilter =
      countryCodes.length > 0
        ? countryCodes.map((code) => code.trim().toUpperCase()).join(MULTI_VALUE_SEPARATOR)
        : undefined;

    const filters: ProjectsFilters = {
      ...(opts.projectIds?.length && { id: opts.projectIds.join(MULTI_VALUE_SEPARATOR) }),
      ...(opts.query !== undefined && { qterm: opts.query }),
      ...(countryFilter !== undefined && { countrycode_exact: countryFilter }),
      ...(opts.statuses.length > 0 && {
        status_exact: opts.statuses.join(MULTI_VALUE_SEPARATOR),
      }),
      ...(opts.regions.length > 0 && {
        regionname_exact: opts.regions.join(MULTI_VALUE_SEPARATOR),
      }),
      /**
       * `sector_exact` matches case and whitespace exactly, and upstream stores a
       * name three ways: bare, FY17-prefixed, and — for eight current names — with
       * a trailing space, which only that spelling matches. No FY17 name carries
       * one, so the three spellings cover every stored form of a name.
       */
      ...(sectors.length > 0 && {
        sector_exact: [
          ...new Set(sectors.flatMap((name) => [name, `${name} `, `FY17 - ${name}`])),
        ].join(MULTI_VALUE_SEPARATOR),
      }),
      /**
       * `theme_exact` matches a name at any of the three theme levels, case and
       * whitespace exactly. 23 current names are stored only with a leading
       * space, and the FY17 taxonomy prefixes its names, so a name is sent bare,
       * with the leading space, and FY17-prefixed; no FY17 name carries the
       * space, so the three spellings cover every stored form. Case is sent as
       * given: the two taxonomies share some names only up to case (`Climate
       * Change`, `FY17 - Climate change`), and no rule maps one onto the other.
       */
      ...(themes.length > 0 && {
        theme_exact: [
          ...new Set(themes.flatMap((name) => [name, ` ${name}`, `FY17 - ${name}`])),
        ].join(MULTI_VALUE_SEPARATOR),
      }),
      ...(opts.financialTypes.length > 0 && {
        projectfinancialtype_exact: opts.financialTypes.join(MULTI_VALUE_SEPARATOR),
      }),
      ...(opts.esRiskRatings?.length && {
        esrc_ovrl_risk_rate_exact: opts.esRiskRatings.join(MULTI_VALUE_SEPARATOR),
      }),
      ...(opts.parentProjectId?.trim() && {
        parentprojid_exact: opts.parentProjectId.trim().toUpperCase(),
      }),
      ...(opts.approvedFrom !== undefined && { strdate: opts.approvedFrom }),
      ...(opts.approvedTo !== undefined && { enddate: opts.approvedTo }),
    };

    const { raw, total } = await this.fetchPage(
      {
        fields: `${PROJECT_FIELDS}${includeThemes ? ',theme_list' : ''}${opts.includeResults ? ',indicators' : ''}`,
        filters,
        offset,
        rows,
      },
      ctx,
    );

    let countryOnlyTotal: number | null = null;
    if (total === 0 && countryFilter !== undefined) {
      try {
        const probe = await this.fetchPage(
          {
            fields: PROJECT_FIELDS,
            filters: { countrycode_exact: countryFilter },
            offset: 0,
            rows: 0,
          },
          ctx,
        );
        countryOnlyTotal = probe.total;
      } catch (error) {
        /**
         * The search itself succeeded — an empty result is a valid answer, and a
         * failed diagnostic must not turn it into an error — a probe the call
         * deadline cut off included, since the answer in hand still arrives by
         * the deadline. Leaving the count null drops the caller back to the
         * generic empty-result notice. A cancellation still propagates, so it
         * isn't answered as a success.
         */
        if (ctx.signal.aborted) throw error;
        ctx.log.debug('Country-filter probe failed; reporting the empty result without it', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      projects: raw.map((project) => normalizeProject(project, opts)),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / rows)),
      perPage: rows,
      countryOnlyTotal,
    };
  }
}

// ─── Init/accessor pattern ─────────────────────────────────────────────────

let _service: ProjectsService | undefined;

export function initProjectsService(config: AppConfig, storage: StorageService): void {
  _service = new ProjectsService(config, storage);
}

export function getProjectsService(): ProjectsService {
  if (!_service) {
    throw new Error('ProjectsService not initialized — call initProjectsService() in setup()');
  }
  return _service;
}
