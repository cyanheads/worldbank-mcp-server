/**
 * @fileoverview Shared economy and regional filters for World Bank portfolio datasets.
 * @module services/projects/resolve-portfolio-countries
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import {
  McpError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  CALL_DEADLINE_MS,
  isCallDeadlineExceeded,
  withCallDeadline,
} from '@/services/call-deadline.js';
import { COUNTRY_CODE, splitCountryCodes } from '@/services/worldbank/identifiers.js';
import { resolveCountryNames } from '@/services/worldbank/resolve-country-names.js';
import { getWorldBankApiService } from '@/services/worldbank/worldbank-service.js';
import { toPortfolioCode } from './portfolio-country-codes.js';

/** A regional two-character code is valid, while an aggregate's three-character ID means a different population. */
export async function resolvePortfolioCountries(
  input: string | readonly string[],
  ctx: Context,
): Promise<{ codes: string[]; notices: string[] }> {
  const tokens = splitCountryCodes(input);
  const nonBlank = [input].flat().filter((v) => v.trim());
  if (!tokens.length && nonBlank.length)
    throw validationError(
      `countries ${nonBlank.map((v) => `"${v}"`).join(', ')} names no country code, only separators (commas, semicolons, or pipes).`,
      {
        reason: 'invalid_country_code',
        invalidCodes: nonBlank,
        recovery: {
          hint: 'List at least one economy or regional code, or omit countries to search every country.',
        },
      },
    );
  const malformed = tokens.filter(
    (t) => t.length < 2 || /[/%?^]/.test(t) || !/[\p{L}\d][^\p{L}\d]*[\p{L}\d]/u.test(t),
  );
  if (malformed.length)
    throw validationError(
      `Invalid country input "${malformed.join(', ')}". Use an economy name or a code of two or three letters or digits.`,
      { reason: 'invalid_country_code', invalidCodes: malformed },
    );
  const call = withCallDeadline(ctx);
  try {
    const { codes, notices } = await resolveCountryNames(tokens, call, 'portfolio');
    const lookups = await Promise.all(
      codes.map((code) =>
        code.length === 3 ? getWorldBankApiService().lookupCountry(code, call) : undefined,
      ),
    );
    const unknown = codes.filter(
      (code, i) => !COUNTRY_CODE.test(code) || (code.length === 3 && !lookups[i]),
    );
    const aggregates = codes.filter((_, i) => lookups[i]?.isAggregate);
    if (unknown.length || aggregates.length) {
      const causes = [];
      if (unknown.length)
        causes.push(
          `No economy in the World Bank country index has the code(s) "${unknown.join(', ')}".`,
        );
      if (aggregates.length)
        causes.push(
          `"${aggregates.join(', ')}" ${aggregates.length === 1 ? 'is a WDI aggregate, not an economy' : 'are WDI aggregates, not economies'}: the lending portfolio lists operations by economy, with a regional code only for multi-country operations.`,
        );
      throw validationError(causes.join(' '), {
        reason: 'invalid_country_code',
        invalidCodes: [...unknown, ...aggregates],
      });
    }
    return {
      codes: [
        ...new Set(
          codes.map((code, i) => toPortfolioCode((lookups[i]?.iso2 ?? code).toUpperCase())),
        ),
      ],
      notices,
    };
  } catch (err) {
    ctx.signal.throwIfAborted();
    if (err instanceof McpError && err.data?.reason === 'invalid_country_code') throw err;
    if (err instanceof McpError && err.data?.reason === 'country_not_found') {
      throw validationError(
        err.message,
        {
          ...err.data,
          reason: 'invalid_country_code',
          invalidCodes: String(err.data.countryCodes).split(';'),
        },
        { cause: err },
      );
    }
    if (isCallDeadlineExceeded(err)) {
      const hint = (err.data?.recovery as { hint?: string } | undefined)?.hint;
      throw timeout(
        `The World Bank Indicators API country listing, which resolves an ISO3 code to the code the portfolio keys on, did not load within the call's ${CALL_DEADLINE_MS / 1000} s deadline.`,
        {
          ...err.data,
          recovery: {
            hint: `${hint ? `${hint} ` : ''}Passing each economy by its ISO2 code needs no country-listing lookup.`,
          },
        },
        { cause: err },
      );
    }
    throw serviceUnavailable(
      'The World Bank Indicators API country listing, which resolves an ISO3 code to the code the portfolio keys on, could not be loaded.',
      {
        reason: 'upstream_unavailable',
        ...(err instanceof McpError &&
          err.data?.status !== undefined && { status: err.data.status }),
        recovery: {
          hint: 'Retry the same search once. If it keeps failing, pass each economy by its ISO2 code, which needs no country-listing lookup.',
        },
      },
      { cause: err },
    );
  }
}
