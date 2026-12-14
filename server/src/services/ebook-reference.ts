import { DatabaseSync } from 'node:sqlite';
import type { CatalogBook } from '@audiostream/shared';
import { languageKey } from './ebook-language.js';
import { partBook, type AudioPart } from './ebook-parts.js';
import { normalizeKey } from './grouping.js';

// A comma between two full names is a contributor separator. In "Last,
// First" it describes the order of one name. Keep initials and diacritics.
function credits(value: string) {
  if (value.length > 250) return [];
  const names = value.replace(/\s+/g, ' ').replace(/ \[[^\[\]]+\]$/, '').trim()
    .split(/;\s*| (?:&|and) /i).flatMap(group => {
      const parts = group.split(/,\s*/);
      if (parts.length !== 2 || parts.every(s => s.includes(' '))) return parts;
      return [parts[1] + ' ' + parts[0]];
    });
  return names.filter(name => /^\p{L}[\p{L}.'’-]*(?: \p{L}[\p{L}.'’-]*){1,4}$/u.test(name) &&
    !/\b(?:unknown|author|various|anonymous|press|publishers?)\b/i.test(name));
}

function sameWriter(artist: string, author: string, exact: boolean) {
  if (normalizeKey(artist) === normalizeKey(author)) return true;
  if (exact) return false;
  const a = artist.split(' ').map(normalizeKey);
  const b = author.split(' ').map(normalizeKey);
  return (a.length === 2 || b.length === 2) && a[0].length > 1 && a[0] === b[0] && a.at(-1) === b.at(-1);
}

function omittedLetter(topic: string, candidate: string) {
  if (candidate.length !== topic.length + 1) return false;
  let i = 0;
  while (i < topic.length && topic[i] === candidate[i]) i++;
  return i >= 5 && i < topic.length && /[a-z]/.test(candidate[i]) && topic.slice(i) === candidate.slice(i + 1);
}

// Called only for separately bounded works. Ordinary collections keep the
// catalog byline. A numbered reference series instead needs the title AND
// the byline of each work, even if the whole set is filed under one author.
export function referenceVolume(book: CatalogBook, part: AudioPart, path?: string): CatalogBook | undefined {
  if (!/^[\p{L}][\p{L}.'’ -]{1,70} Introductions$/iu.test(book.title)) return partBook(book, part);
  const topic = part.title.replace(/\s+&\s+/g, ' and ').trim();
  const key = normalizeKey(topic);
  const artists = part.artist ? credits(part.artist) : [];
  if (!path?.trim() || key.length < 2 || topic.length > 160 || (part.artist && !artists.length)) return;
  const singular = book.title.slice(0, -1);
  const endings = ['A ' + singular, 'An ' + singular, singular];
  const language = languageKey(book.defaultEdition?.language) || 'en';
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path.trim(), { readOnly: true });
    const select = 'SELECT title, author, language, volume FROM books INDEXED BY by_title WHERE title_key ';
    let rows = db.prepare(select + 'IN (?, ?, ?) LIMIT 41').all(...endings.map(s => key + normalizeKey(s)));
    // One missing letter in a long filename is recoverable only if an exact
    // artist and a unique, fully qualified title independently agree.
    const correction = !rows.length && artists.length > 0 && key.length >= 12;
    if (correction) {
      rows = db.prepare(select + 'GLOB ? LIMIT 41').all(key.slice(0, 5) + '*' + normalizeKey(singular));
    }
    if (rows.length > 40) return;
    let found: { subject: string; suffix: string; authors: string[] } | undefined;
    for (const row of rows) {
      if (typeof row.title !== 'string' || row.title.length > 240 || typeof row.author !== 'string' ||
          languageKey(String(row.language ?? '')) !== language ||
          (row.volume && Number(row.volume) !== part.number)) continue;
      const title = row.title.replace(/\s+/g, ' ').trim();
      const suffix = endings.find(s => title.toLowerCase().endsWith(s.toLowerCase()));
      if (!suffix) continue;
      const subject = title.slice(0, -suffix.length).replace(/[ .,:_–—-]+$/, '');
      const observed = normalizeKey(subject);
      if (correction ? !omittedLetter(key, observed) : key !== observed) continue;
      const authors = credits(row.author);
      if (!authors.length) continue;
      const writers = artists.length
        ? artists.map(a => authors.find(b => sameWriter(a, b, correction))).filter((s): s is string => !!s)
        : authors;
      if (artists.length && writers.length !== artists.length) continue;
      if (found) {
        const previous = found.authors;
        if (normalizeKey(found.subject) !== observed || previous.length !== writers.length ||
            writers.some(w => !previous.some(a => sameWriter(w, a, !artists.length)))) return;
        // The same work may also be indexed without the indefinite article.
        if (found.suffix === singular) found.suffix = suffix;
        else if (suffix !== singular && suffix !== found.suffix) return;
        if (artists.length && writers.every((w, i) => sameWriter(artists[i], w, true))) found.authors = writers;
      } else {
        found = { subject, suffix, authors: writers };
      }
    }
    if (!found) return;
    const title = (correction ? found.subject : topic) + ': ' + found.suffix;
    return { ...partBook(book, { ...part, title }), authors: found.authors };
  } catch {
    // Missing or incompatible local metadata never triggers a topic-only query.
  } finally {
    db?.close();
  }
}
