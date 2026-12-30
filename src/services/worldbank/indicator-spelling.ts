/**
 * @fileoverview Whole-word spelling alternatives for indicator keywords.
 * @module services/worldbank/indicator-spelling
 */

const alternatives = new Map<string, string>();
function pair(uk: string, us: string) {
  alternatives.set(uk, us);
  alternatives.set(us, uk);
}

for (const [uk, us] of [
  ['enrolment', 'enrollment'],
  ['metre', 'meter'],
  ['sulphur', 'sulfur'],
  ['labour', 'labor'],
  ['behaviour', 'behavior'],
  ['neighbour', 'neighbor'],
  ['programme', 'program'],
  ['centre', 'center'],
  ['kilometre', 'kilometer'],
  ['litre', 'liter'],
  ['fibre', 'fiber'],
  ['defence', 'defense'],
  ['modelling', 'modeling'],
  ['modelled', 'modeled'],
  ['haemoglobin', 'hemoglobin'],
  ['anaemia', 'anemia'],
  ['anaemic', 'anemic'],
  ['paediatric', 'pediatric'],
  ['diarrhoea', 'diarrhea'],
  ['aluminium', 'aluminum'],
] as const)
  pair(uk, us);

// Restrict -ise/-ize substitutions to inflections, leaving analysis and specialist alone.
for (const root of [
  'analy',
  'categori',
  'characteri',
  'mobili',
  'prioriti',
  'speciali',
  'fertili',
  'organi',
  'urbani',
  'immuni',
  'privati',
  'standardi',
  'harmoni',
  'recogni',
  'utili',
  'industriali',
  'formali',
]) {
  for (const ending of ['e', 'ed', 'ing', 'er', 'ation', 'ational']) {
    pair(`${root}s${ending}`, `${root}z${ending}`);
  }
}

/** Keep literal substring matching. Only alternate spellings require word boundaries. */
export function indicatorSpelling(tokens: readonly string[]) {
  const rewrites = new Map<string, string>();
  const terms = [...new Set(tokens)].map((token) => {
    const plural = token.endsWith('s');
    const alternate = alternatives.get(plural ? token.slice(0, -1) : token);
    if (!alternate) return (text: string) => text.includes(token);
    const word = plural ? `${alternate}s` : alternate;
    rewrites.set(word, token);
    if (!plural) rewrites.set(`${word}s`, `${token}s`);
    // The pattern consists only of fixed dictionary words, never user-provided text.
    const pattern = new RegExp(
      `(?:^|[^\\p{L}\\p{N}])${word}${plural ? '' : 's?'}(?:$|[^\\p{L}\\p{N}])`,
      'u',
    );
    return (text: string) => text.includes(token) || (text.includes(word) && pattern.test(text));
  });
  return {
    matches: (text: string, note?: string) =>
      terms.every((match) => match(text) || (note !== undefined && match(note))),
    forRanking: (normalized: string) =>
      rewrites.size === 0
        ? normalized
        : normalized
            .split(' ')
            .map((word) => rewrites.get(word) ?? word)
            .join(' '),
  };
}
