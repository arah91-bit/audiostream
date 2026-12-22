import { normalizeKey } from '../services/grouping.js';

// Some translated editions have a bilingual title in the bibliographic record.
export async function bilingualTitle(title: string, authors: string[]): Promise<string | null> {
  const url = new URL('https://openlibrary.org/search.json');
  url.search = new URLSearchParams({ title, author: authors[0], fields: 'title,author_name', limit: '5' }).toString();
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(4000),
    headers: { 'User-Agent': 'AudioStream (audiobook catalog lookup)' } });
  if (!response.ok) return null;
  const { docs } = await response.json();
  if (!Array.isArray(docs)) return null;
  const expected = authors.map(normalizeKey).sort().join('|');
  const alternatives = new Map<string, string>();
  for (const row of docs) {
    if (typeof row?.title !== 'string' || !Array.isArray(row.author_name) ||
        !row.author_name.every((name: unknown) => typeof name === 'string') ||
        row.author_name.map(normalizeKey).sort().join('|') !== expected) continue;
    const parts = row.title.split(/\s+\/\s+/);
    if (parts.length !== 2 || normalizeKey(parts[0]) !== normalizeKey(title) ||
        !parts[1] || parts[1].length > 256 || normalizeKey(parts[1]) === normalizeKey(title)) continue;
    alternatives.set(normalizeKey(parts[1]), parts[1]);
  }
  return alternatives.size === 1 ? [...alternatives.values()][0] : null;
}
