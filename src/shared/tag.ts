// Canonical key for tag names: NFKC, locale lowercase, then remove whitespace,
// hyphen-like characters, underscores, dots and the Japanese middle dot.
// A name made only of those characters keeps its trimmed form so the key is
// still stable and non-empty.
const REMOVED = /[\s\u2010\u2011\u2012\u2013\u2014\u2015\u2212_.\u30fb-]/gu;

export function tagKey(name: string): string {
  const normalized = name.normalize('NFKC').toLocaleLowerCase('ja');
  return normalized.replace(REMOVED, '') || normalized.trim();
}
