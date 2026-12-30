/**
 * @fileoverview Resolve only name tokens. Codes belong to each API's own namespace.
 * @module services/worldbank/resolve-country-names
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { lookupCountryAlias } from './country-aliases.js';
import { COUNTRY_CODE } from './identifiers.js';
import { getWorldBankApiService } from './worldbank-service.js';

/** Keep PIP group ids out of the Indicators name index, including in mixed lists. */
const pipGroups = new Set(['LMIC', 'UMIC', 'FCVY', 'FCVN', 'IBRD', 'BLND', 'REST']);

/** Retain input positions, including equivalent names and codes, for downstream missing-row notices. */
export async function resolveCountryNames(
  tokens: readonly string[],
  ctx: Context,
  space: 'pip' | 'portfolio' | 'country',
) {
  const names = tokens.filter(
    (token) =>
      (!COUNTRY_CODE.test(token) && !(space === 'pip' && pipGroups.has(token.toUpperCase()))) ||
      lookupCountryAlias(token) !== undefined,
  );
  if (!names.length) return { codes: [...tokens], notices: [] };
  const { resolvedCountries } = await getWorldBankApiService().resolveStandardCountryTokens(
    names,
    undefined,
    ctx,
  );
  const byName = new Map(resolvedCountries.map(({ input, code }) => [input, code]));
  return {
    codes: tokens.map((token) => byName.get(token) ?? token),
    notices: [...byName].map(([input, code]) => `"${input}" resolved as ${code}.`),
  };
}
