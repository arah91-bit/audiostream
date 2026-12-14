import { DatabaseSync } from 'node:sqlite';
import type { CatalogBook } from '@audiostream/shared';
import { ebookMatch } from './ebook-releases.js';
import { normalizeKey } from './grouping.js';

function releaseTitle(label: string, matchesAuthor: (name: string) => boolean) {
  if (label.length > 512 || !/\bepub\b/i.test(label) ||
      /\b(?:abridged|summary|workbook|omnibus|box\s*set|audiobook|mp3|m4b)\b/i.test(label)) return;
  const clean = label.replace(/(?:\s*\[[^\]]*\]|\s*\(epub\)|\.epub)+$/i, '').trim();
  const parts = clean.split(/\s+by\s+|[ .]+[-–—][ .]+/i);
  if (parts.length !== 2) return;
  if (matchesAuthor(parts[1])) return parts[0].trim();
  if (matchesAuthor(parts[0])) return parts[1].trim();
}

function phrase(text: string) {
  return (text.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).map(normalizeKey).join(' ');
}

// Indexers frequently omit the collection's subtitle. Expand only observed
// author/title pairs using the local title index. Even a named story still
// needs its own section and transcript verification before import.
export function collectionBooks(dbPath: string, book: CatalogBook, releaseTitles: string[]): CatalogBook[] {
  const story = normalizeKey(book.title);
  if (!dbPath || !story || book.authors.length !== 1 || !book.authors[0].trim()) return [];
  const { matchesAuthor } = ebookMatch(book, book.defaultEdition);
  const series = book.series.slice(0, 20).map(s => phrase(s.title).replace(/^the /, ''))
    .filter(name => name.length >= 6);
  const candidates = new Map<string, CatalogBook>();
  for (const label of releaseTitles.slice(0, 500)) {
    const title = releaseTitle(label, matchesAuthor);
    if (!title) continue;
    const key = normalizeKey(title);
    if (key.length < 4 || key === story || candidates.has(key)) continue;
    const candidate = { ...book, title, subtitle: null, series: [] };
    const match = ebookMatch(candidate, book.defaultEdition);
    if (match.release(label)?.format === 'epub' || match.forSpeechCheck(label)) candidates.set(key, candidate);
    if (candidates.size >= 64) break;
  }
  if (!candidates.size) return [];

  let db: DatabaseSync | undefined;
  const ranked: { candidate: CatalogBook; score: number }[] = [];
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const query = db.prepare('SELECT title, author FROM books WHERE title_key GLOB ? LIMIT 100');
    for (const [key, candidate] of candidates) {
      let score = 0;
      const prefix = phrase(candidate.title);
      for (const { title, author } of query.all(key + '*')) {
        if (typeof title !== 'string' || title.length > 1024 || typeof author !== 'string' || !matchesAuthor(author)) continue;
        const full = phrase(title);
        if (full !== prefix && !full.startsWith(prefix + ' ')) continue;
        if (title.split(/[();:|]/).some(part => normalizeKey(part) === story)) {
          score = 2;
          break;
        }
        if (/\b(?:stories|anthology|novellas|tales|collection)\b/.test(full) &&
            series.some(name => (' ' + full + ' ').includes(' ' + name + ' '))) score = 1;
      }
      if (score) ranked.push({ candidate, score });
    }
  } catch {
    // Missing or incompatible optional local metadata provides no evidence.
    return [];
  } finally {
    db?.close();
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, 2).map(row => row.candidate);
}
