/**
 * @fileoverview World Bank period arithmetic shared by both data paths: placing a
 * period (`2020`, `2020Q2`, `2020M03`) on a month axis, naming its form, testing it against a
 * requested `date_range`, ordering periods newest first, and translating the
 * time tokens the source-scoped data API uses (`YR2015`, `YR201806`,
 * `YR2027-M11`) into that same period grammar.
 * @module services/worldbank/periods
 */

/** An inclusive span of calendar months, each numbered `year * 12 + monthIndex`. */
export type MonthSpan = { start: number; end: number };

/**
 * Expand one World Bank period into the months it covers: `2020` is the whole
 * year, `2020Q2` is April–June, `2020M03` is March alone. Anything else yields
 * `undefined` — the tool's schema is the validator for the input's shape, and an
 * observation whose date can't be placed is kept rather than discarded.
 */
export function monthSpan(period: string): MonthSpan | undefined {
  const match = /^(\d{4})(?:([QMqm])(\d{1,2}))?$/.exec(period.trim());
  if (!match) return;
  const firstMonth = Number(match[1]) * 12;
  if (!match[2]) return { start: firstMonth, end: firstMonth + 11 };

  const ordinal = Number(match[3]);
  if (match[2].toUpperCase() === 'Q') {
    if (ordinal < 1 || ordinal > 4) return;
    return { start: firstMonth + (ordinal - 1) * 3, end: firstMonth + ordinal * 3 - 1 };
  }
  if (ordinal < 1 || ordinal > 12) return;
  return { start: firstMonth + ordinal - 1, end: firstMonth + ordinal - 1 };
}

/** The shape of a World Bank period: a year, a quarter, or a month. */
export type PeriodForm = 'year' | 'quarter' | 'month';

/** The form of one period (`2020`, `2020Q2`, `2020M03`), or `undefined` for one that can't be placed. */
export function periodForm(period: string): PeriodForm | undefined {
  const span = monthSpan(period);
  if (!span) return;
  const months = span.end - span.start + 1;
  return months === 12 ? 'year' : months === 3 ? 'quarter' : 'month';
}

/** Parse the requested `date` filter into the span of months it asks for. */
export function parseDateWindow(dateRange: string | undefined): MonthSpan | undefined {
  if (!dateRange) return;
  const [startPeriod, endPeriod, ...rest] = dateRange.trim().split(':');
  if (rest.length > 0 || startPeriod === undefined) return;
  const start = monthSpan(startPeriod);
  const end = endPeriod === undefined ? start : monthSpan(endPeriod);
  if (!start || !end || start.start > end.end) return;
  return { start: start.start, end: end.end };
}

/** Ordering of period forms from coarsest to finest. */
const FORM_RANK: Record<PeriodForm, number> = { year: 0, quarter: 1, month: 2 };

/** Format one calendar month index (`year * 12 + monthIndex`) at `form`. */
export function formatPeriodAtForm(monthIndex: number, form: PeriodForm): string {
  const year = String(Math.floor(monthIndex / 12)).padStart(4, '0');
  const month = monthIndex % 12;
  if (form === 'year') return year;
  if (form === 'quarter') return `${year}Q${Math.floor(month / 3) + 1}`;
  return `${year}M${String(month + 1).padStart(2, '0')}`;
}

/** Format a month span as a single period or `start:end` range at `form`. */
export function formatSpanAtForm(span: MonthSpan, form: PeriodForm): string {
  const first = formatPeriodAtForm(span.start, form);
  const last = formatPeriodAtForm(span.end, form);
  return first === last ? first : `${first}:${last}`;
}

/** How a validated, non-reversed `date_range` reconciles with an explicit `frequency`. */
export type DateRangeFrequencyResolution =
  | { kind: 'same'; dateRange: string; windowForm: PeriodForm }
  | { kind: 'finer'; dateRange: string; windowForm: PeriodForm }
  | { kind: 'coarser'; suggestedDateRange: string; windowForm: PeriodForm };

/**
 * Reconcile a validated, non-reversed `date_range` with an explicit `frequency`
 * period form. Same-form windows stay unchanged, finer frequencies rewrite the
 * span to `frequency`'s form, and coarser frequencies report the enclosing
 * window to send instead.
 */
export function resolveDateRangeFrequency(
  dateRange: string,
  frequency: PeriodForm,
): DateRangeFrequencyResolution | undefined {
  const windowForm = periodForm(dateRange.split(':')[0] ?? '');
  const span = parseDateWindow(dateRange);
  if (!windowForm || !span) return;
  const delta = FORM_RANK[frequency] - FORM_RANK[windowForm];
  if (delta === 0) return { kind: 'same', dateRange, windowForm };
  if (delta > 0) return { kind: 'finer', dateRange: formatSpanAtForm(span, frequency), windowForm };
  return { kind: 'coarser', suggestedDateRange: formatSpanAtForm(span, frequency), windowForm };
}

/**
 * One alternate-form step for recovering an empty singleton `date_range`.
 * `probes` are singleton dates tried in order; when any probe yields matching
 * rows, `fullRange` (when set) reads the full enclosing span at that form,
 * otherwise the probe read itself already covers the requested period.
 */
export type SingletonRecoveryStep = {
  form: PeriodForm;
  probes: readonly string[];
  fullRange?: string;
};

/**
 * Bounded alternate-form probe plan for an empty singleton `date_range`
 * (including repeated endpoints like `2020:2020`), or `undefined` for a
 * multi-period range. Every probe is a singleton so an unmatched form or
 * out-of-coverage period answers with an 85 B empty envelope rather than
 * dumping the whole series; a multi-period range (`YYYYQ1:YYYYQ4`,
 * `YYYYM01:YYYYM12`) is gated behind a non-empty singleton probe.
 */
export function singletonRecoveryPlan(dateRange: string): SingletonRecoveryStep[] | undefined {
  const [first = '', last = first] = dateRange.trim().toUpperCase().split(':');
  if (first !== last) return;
  const span = monthSpan(first);
  const form = periodForm(first);
  if (!span || !form) return;

  const year = formatPeriodAtForm(span.start, 'year');
  if (form === 'quarter') {
    return [{ form: 'year', probes: [year] }];
  }
  if (form === 'month') {
    return [
      { form: 'year', probes: [year] },
      { form: 'quarter', probes: [formatPeriodAtForm(span.start, 'quarter')] },
    ];
  }
  return [
    { form: 'quarter', probes: [`${year}Q1`, `${year}Q4`], fullRange: `${year}Q1:${year}Q4` },
    { form: 'month', probes: [`${year}M01`, `${year}M12`], fullRange: `${year}M01:${year}M12` },
  ];
}

/** True when a period overlaps the requested window. A period that can't be placed is kept. */
export function isWithinWindow(period: string, window: MonthSpan): boolean {
  const span = monthSpan(period);
  if (!span) return true;
  return span.start <= window.end && span.end >= window.start;
}

/**
 * Translate a source-scoped time token into the period grammar the standard data
 * endpoint and the `date_range` input use. Sources spell periods three ways:
 * `YR2015` (a year), `YR201806` (a PEFA assessment month), and `YR2027-M11` (a
 * monthly projection in International Debt Statistics: DSSI). An unrecognized
 * token keeps its own spelling without the `YR` prefix.
 */
export function periodFromToken(token: string): string {
  const year = /^YR(\d{4})$/i.exec(token);
  if (year) return year[1] as string;
  const month = /^YR(\d{4})-?M?(\d{2})$/i.exec(token);
  if (month && Number(month[2]) >= 1 && Number(month[2]) <= 12) return `${month[1]}M${month[2]}`;
  const quarter = /^YR(\d{4})-?Q([1-4])$/i.exec(token);
  if (quarter) return `${quarter[1]}Q${quarter[2]}`;
  return token.replace(/^YR/i, '');
}

/**
 * Order periods newest first: by the last month each covers, then by the first,
 * so a month sorts ahead of the year that ends with it. Periods that can't be
 * placed sort after every placeable one.
 */
export function comparePeriodsDesc(a: string, b: string): number {
  const spanA = monthSpan(a);
  const spanB = monthSpan(b);
  if (!spanA || !spanB) {
    if (spanA) return -1;
    if (spanB) return 1;
    return b.localeCompare(a);
  }
  return spanB.end - spanA.end || spanB.start - spanA.start;
}
