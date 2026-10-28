// Canonical key for tag names: NFKC, locale lowercase, then remove whitespace,
// hyphen-like characters, underscores, dots and the Japanese middle dot.
// A name made only of those characters keeps its trimmed form so the key is
// still stable and non-empty.
const REMOVED = /[\s\u2010\u2011\u2012\u2013\u2014\u2015\u2212_.\u30fb-]/gu;

export function tagKey(name: string): string {
  const normalized = name.normalize('NFKC').toLocaleLowerCase('ja');
  return normalized.replace(REMOVED, '') || normalized.trim();
}

export type TagNameRow = { id: string; name: string; name_key: string | null };
const isSlug = (name: string) => /^[a-z0-9_-]+$/.test(name);

// Prefer the human-readable display name: not a lowercase ASCII slug, then
// higher usage, then an uppercase letter, then id order. Pure so the one-time
// cleanup script and the Worker choose the same survivor.
export function pickTagName<T extends TagNameRow>(rows: T[], counts: Map<string, number>): T {
  return [...rows].sort((a, b) => Number(isSlug(a.name)) - Number(isSlug(b.name))
    || (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0)
    || Number(/[A-Z]/.test(b.name)) - Number(/[A-Z]/.test(a.name))
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
}
