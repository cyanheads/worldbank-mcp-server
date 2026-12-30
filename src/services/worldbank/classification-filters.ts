/**
 * @fileoverview Resolve complete World Bank classification names and isolate rejected list members.
 * @module services/worldbank/classification-filters
 */
import { notFound } from '@cyanheads/mcp-ts-core/errors';

type Field = 'region' | 'incomeLevel';
const shortIncome = new Map([
  ['low', 'LIC'],
  ['lower middle', 'LMC'],
  ['upper middle', 'UMC'],
  ['high', 'HIC'],
  ['unclassified', 'INX'],
]);
const codes = {
  region: 'EAS, ECS, LCN, MEA, NAC, SAS, SSF',
  incomeLevel: 'HIC, INX, LIC, LMC, LMY, MIC, UMC',
};
const key = (s: string) => s.trim().toLowerCase().replaceAll('&', ' and ').replace(/\s+/gu, ' ');

/** Look up names once per field, leaving unknown members to the API. */
export async function classificationFilter(
  field: Field,
  input: string | undefined,
  load: () => Promise<[string, string][]>,
) {
  if (!input) return;
  const parts = input.split(';').map((value) => value.trim());
  const names = new Map(field === 'incomeLevel' ? shortIncome : []);
  if (parts.some((value) => value.length > 3 && !names.has(key(value)))) {
    for (const [name, id] of await load()) names.set(key(name), id);
  }
  return parts
    .map(
      (value) => names.get(key(value)) ?? (/^[a-z]{3}$/i.test(value) ? value.toUpperCase() : value),
    )
    .join(';');
}

/** Report only a rejected member, with the codes for its own parameter. */
function invalidClassification(field: Field, value: string): never {
  const parameter = field === 'region' ? 'region' : 'income_level';
  throw notFound(`Invalid ${parameter} value "${value}".`, {
    reason: 'invalid_filter',
    field: parameter,
    value,
    recovery: { hint: `Use a full name or one of these ${parameter} codes: ${codes[field]}.` },
  });
}

/** On generic upstream rejection, bisect lists and confirm the rejected part in isolation. */
export async function rejectedClassification(
  filters: { region?: string; incomeLevel?: string },
  rejected: (field: Field, value: string) => Promise<boolean>,
): Promise<never> {
  const fields = (['region', 'incomeLevel'] as const).filter((field) => filters[field]);
  for (const field of fields) {
    const value = filters[field];
    if (!value || (fields.length > 1 && !(await rejected(field, value)))) continue;
    let parts = value.split(';');
    if (parts.includes('')) invalidClassification(field, '');
    while (parts.length > 1) {
      const mid = Math.floor(parts.length / 2);
      const left = parts.slice(0, mid),
        right = parts.slice(mid);
      if (await rejected(field, left.join(';'))) parts = left;
      else if (await rejected(field, right.join(';'))) parts = right;
      else break;
    }
    invalidClassification(field, parts.join(';'));
  }
  throw notFound('The World Bank rejected this combination of country filters.', {
    reason: 'invalid_filter',
  });
}

/** Historical income groups are applied locally, so unknown codes cannot go to /country. */
export function validateHistoricalIncome(value: string | undefined) {
  for (const part of value?.split(';') ?? [])
    if (!codes.incomeLevel.split(', ').includes(part)) invalidClassification('incomeLevel', part);
}
