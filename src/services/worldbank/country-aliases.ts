/**
 * @fileoverview Country name normalization, common aliases, and official
 * comma-containing names for World Bank country resolution and listing filters.
 * @module services/worldbank/country-aliases
 */

/** Fast ASCII check to skip NFKD work on pure-ASCII strings. */
function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

/**
 * Compatibility-decompose, strip combining marks, and lowercase `value`.
 * Folds subscript/superscript digits (`CO₂` → `co2`, `km²` → `km2`) and
 * diacritics (`Côte` → `cote`, `Türkiye` → `turkiye`) while skipping NFKD on
 * pure-ASCII inputs.
 */
export function foldText(value: string): string {
  const folded = hasNonAscii(value) ? value.normalize('NFKD').replace(/\p{M}+/gu, '') : value;
  return folded.toLowerCase();
}

/**
 * Compact alphanumeric form of a country name: NFKD-folded, lowercased, with
 * punctuation and whitespace stripped (`"Viet Nam"` and `"Vietnam"` both → `"vietnam"`).
 */
export function compactCountryName(value: string): string {
  return foldText(value).replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Unambiguous everyday names that do not match any `/v2/country` entry by
 * compact full name alone, mapped from {@link compactCountryName} to canonical
 * ISO3 code. Ambiguous names (`Congo`, `Korea`) and entities absent from
 * `/v2/country` (`Taiwan`) are intentionally omitted.
 */
export const COUNTRY_NAME_ALIASES: ReadonlyMap<string, string> = new Map([
  ['southkorea', 'KOR'],
  ['northkorea', 'PRK'],
  ['russia', 'RUS'],
  ['turkey', 'TUR'],
  ['iran', 'IRN'],
  ['egypt', 'EGY'],
  ['czechrepublic', 'CZE'],
  ['laos', 'LAO'],
  ['syria', 'SYR'],
  ['venezuela', 'VEN'],
  ['ivorycoast', 'CIV'],
  ['burma', 'MMR'],
  ['uk', 'GBR'],
  ['drc', 'COD'],
  ['drcongo', 'COD'],
  ['slovakia', 'SVK'],
  ['kyrgyzstan', 'KGZ'],
  ['brunei', 'BRN'],
  ['bahamas', 'BHS'],
  ['gambia', 'GMB'],
  ['yemen', 'YEM'],
  ['micronesia', 'FSM'],
  ['hongkong', 'HKG'],
  ['macau', 'MAC'],
  ['macao', 'MAC'],
  ['palestine', 'PSE'],
  ['swaziland', 'SWZ'],
  ['capeverde', 'CPV'],
  ['easttimor', 'TLS'],
  ['macedonia', 'MKD'],
  ['somalia', 'SOM'],
]);

/** Look up an unambiguous everyday country name alias, returning its ISO3 code if known. */
export function lookupCountryAlias(value: string): string | undefined {
  return COUNTRY_NAME_ALIASES.get(compactCountryName(value));
}

/**
 * The 14 non-aggregate `/v2/country` names that contain a comma, keyed by the
 * compact forms of their left and right halves so comma-separated lists keep
 * them intact (`"Korea, Rep."`, `"USA, Korea, Rep., Vietnam"`) without merging
 * distinct economies (`"Hong Kong, China"` stays two entries).
 */
const OFFICIAL_COMMA_COUNTRY_PAIRS: ReadonlySet<string> = new Set([
  'bahamas|the',
  'congo|demrep',
  'congo|rep',
  'egypt|arabrep',
  'micronesia|fedsts',
  'gambia|the',
  'hongkongsar|china',
  'iran|islamicrep',
  'korea|rep',
  'macaosar|china',
  'korea|dempeoplesrep',
  'somalia|fedrep',
  'venezuela|rb',
  'yemen|rep',
]);

/** True when two adjacent comma-separated tokens form one of the 14 official comma-containing country names. */
export function isOfficialCommaCountryPair(left: string, right: string): boolean {
  return OFFICIAL_COMMA_COUNTRY_PAIRS.has(
    `${compactCountryName(left)}|${compactCountryName(right)}`,
  );
}
